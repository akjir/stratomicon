// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Disposable desktop OS window position, size, and startup state (`normal`, `maximized`,
//! `minimized`) persistence with multi-monitor clamping and Windows sentinel protection.

use std::fs::{self, OpenOptions};
use std::io::{Error as IoError, ErrorKind, Read, Write};
#[cfg(all(unix, any(test, not(target_os = "android"))))]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
#[cfg(windows)]
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

#[cfg(any(test, not(target_os = "android")))]
use crate::fs_open_flags::{apply_nofollow_nonblock_open_flags, is_symlink_or_reparse_point};

/// Canonical filename for disposable device-local desktop window geometry and startup state.
#[cfg(any(test, not(target_os = "android")))]
pub(crate) const WINDOW_STATE_FILE_NAME: &str = "window_state.json";

/// Debounce interval in milliseconds between live desktop move/resize events and disk writes.
#[cfg(any(test, not(target_os = "android")))]
pub(crate) const WINDOW_STATE_DEBOUNCE_MS: u64 = 300;

/// Schema version written into `window_state.json`.
pub(crate) const WINDOW_STATE_SCHEMA_VERSION: u32 = 1;

/// Default minimum logical window height matching `tauri.conf.json` `minHeight`.
#[cfg(any(test, not(target_os = "android")))]
const DEFAULT_MIN_LOGICAL_HEIGHT: u32 = 640;

/// Default minimum logical window width matching `tauri.conf.json` `minWidth`.
#[cfg(any(test, not(target_os = "android")))]
const DEFAULT_MIN_LOGICAL_WIDTH: u32 = 420;

/// Maximum accepted `window_state.json` size in bytes.
const MAX_WINDOW_STATE_BYTES: usize = 4_096;

/// Maximum accepted normal window width or height in physical pixels.
const MAX_SAVED_PHYSICAL_DIMENSION: u32 = 16_384;

/// Maximum accepted outer window coordinate magnitude in physical pixels.
const MAX_VALID_COORDINATE: i32 = 100_000;

/// Minimum accepted normal window height in physical pixels.
const MIN_SAVED_PHYSICAL_HEIGHT: u32 = 200;

/// Minimum accepted normal window width in physical pixels.
const MIN_SAVED_PHYSICAL_WIDTH: u32 = 200;

/// Lower coordinate bound rejecting Windows minimized sentinel coordinates (`-32000`).
const MIN_VALID_COORDINATE: i32 = -30_000;

/// Minimum horizontal overlap in physical pixels required to consider a window reachable on a monitor.
#[cfg(any(test, not(target_os = "android")))]
const MIN_VISIBLE_HORIZONTAL_OVERLAP_PX: i64 = 80;

/// Minimum vertical overlap in physical pixels required to keep the window titlebar reachable.
#[cfg(any(test, not(target_os = "android")))]
const MIN_VISIBLE_VERTICAL_OVERLAP_PX: i64 = 40;

/// Grace window in milliseconds suppressing passive OS move/resize noise during startup restoration.
#[cfg(any(test, not(target_os = "android")))]
const STARTUP_RESTORE_GRACE_MS: u64 = 450;

/// Base exponential backoff delay in milliseconds between Windows atomic rename retries.
#[cfg(any(test, windows))]
const WINDOWS_RENAME_BASE_BACKOFF_MS: u64 = 10;

/// Maximum atomic rename attempts on Windows to survive brief Defender or indexer sharing locks.
#[cfg(any(test, windows))]
const WINDOWS_RENAME_MAX_ATTEMPTS: usize = 5;

/// Monotonic sequence counter preventing temporary filename collisions across rapid writes.
static TEMP_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// Persisted desktop window startup mode.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WindowStartupState {
    /// Standard floating desktop window restored to saved normal position and size.
    #[default]
    Normal,
    /// Maximized desktop window restored over saved normal bounds.
    Maximized,
    /// Minimized desktop window restored over saved normal bounds.
    Minimized,
}

impl WindowStartupState {
    /// Returns the canonical lowercase diagnostic label for this startup state.
    #[cfg(any(test, not(target_os = "android")))]
    #[must_use]
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Maximized => "maximized",
            Self::Minimized => "minimized",
        }
    }
}

/// Physical-pixel monitor rectangle and integer DPI scale percentage used for placement validation.
#[cfg(any(test, not(target_os = "android")))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct MonitorRect {
    /// Monitor height in physical pixels.
    pub(crate) height: u32,
    /// Monitor DPI scale factor expressed as an integer percentage (`100` = `1.0x`, `150` = `1.5x`).
    pub(crate) scale_percent: u32,
    /// Monitor width in physical pixels.
    pub(crate) width: u32,
    /// Monitor top-left X coordinate in physical pixels.
    pub(crate) x: i32,
    /// Monitor top-left Y coordinate in physical pixels.
    pub(crate) y: i32,
}

/// Disposable JSON payload persisted to `<app_local_data_dir>/window_state.json`.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub(crate) struct PersistedWindowState {
    /// Last known normal inner window height in physical pixels.
    pub(crate) height: u32,
    /// Desktop startup mode (`normal`, `maximized`, or `minimized`).
    pub(crate) state: WindowStartupState,
    /// Explicit schema version (`1`).
    pub(crate) version: u32,
    /// Last known normal inner window width in physical pixels.
    pub(crate) width: u32,
    /// Last known normal outer window X position in physical pixels.
    pub(crate) x: i32,
    /// Last known normal outer window Y position in physical pixels.
    pub(crate) y: i32,
}

/// Live window snapshot sampled from OS APIs on desktop move, resize, maximize, minimize, or close.
#[cfg(any(test, not(target_os = "android")))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct LiveWindowSample {
    /// Current inner window `(width, height)` in physical pixels when readable.
    pub(crate) inner_size: Option<(u32, u32)>,
    /// True when the OS reports the window is in native fullscreen mode.
    pub(crate) is_fullscreen: bool,
    /// True when the OS reports the window is maximized.
    pub(crate) is_maximized: bool,
    /// True when the OS reports the window is minimized.
    pub(crate) is_minimized: bool,
    /// Current outer window `(x, y)` position in physical pixels when readable.
    pub(crate) outer_position: Option<(i32, i32)>,
}

/// Resolved startup placement derived from a persisted state and currently attached monitors.
#[cfg(any(test, not(target_os = "android")))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct RestoredWindowPlacement {
    /// Clamped normal `(x, y, width, height)` in physical pixels, or `None` to keep centered defaults.
    pub(crate) bounds: Option<(i32, i32, u32, u32)>,
    /// Startup state (`normal`, `maximized`, or `minimized`) to apply after bounds restoration.
    pub(crate) state: WindowStartupState,
}

/// Next action returned by [`WindowStateTracker::poll_debounced_flush`] for the coalesced timer loop.
#[cfg(any(test, not(target_os = "android")))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum DebouncedFlushAction {
    /// State is still inside the debounce window; wait for the remaining duration.
    Sleep(Duration),
    /// Debounce window elapsed with dirty state; persist via [`WindowStateTracker::flush_now`].
    Flush,
    /// No pending dirty state remains (or no file attached); release schedule slot and exit.
    Done,
}

/// Internal mutex-guarded state owned by [`WindowStateTracker`].
#[derive(Default)]
struct WindowStateTrackerInner {
    current: Option<PersistedWindowState>,
    dirty: bool,
    file_path: Option<PathBuf>,
    flush_generation: u64,
    flush_scheduled: bool,
    ignore_passive_events_until: Option<Instant>,
    last_dirty_at: Option<Instant>,
    last_emitted_fullscreen: Option<bool>,
    last_emitted_maximized: Option<bool>,
    persisted_generation: u64,
}

/// Thread-safe desktop window geometry and startup state tracker with serialized atomic persistence.
pub(crate) struct WindowStateTracker {
    inner: Mutex<WindowStateTrackerInner>,
    #[cfg(any(test, not(target_os = "android")))]
    persist_lock: Mutex<()>,
}

impl WindowStateTracker {
    /// Creates an unattached desktop window state tracker.
    #[must_use]
    pub(crate) fn new() -> Self {
        Self {
            inner: Mutex::new(WindowStateTrackerInner::default()),
            #[cfg(any(test, not(target_os = "android")))]
            persist_lock: Mutex::new(()),
        }
    }

    /// Releases the debounced flush schedule slot after a failed disk write while preserving `dirty`
    /// so subsequent flushes (for example on window close or next move) can retry safely.
    #[cfg(any(test, not(target_os = "android")))]
    pub(crate) fn abort_debounced_flush(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.flush_scheduled = false;
        }
    }

    /// Attaches `<app_local_data_dir>/window_state.json` and loads any valid persisted state.
    #[cfg(any(test, not(target_os = "android")))]
    pub(crate) fn attach_and_load(&self, file_path: PathBuf) -> Option<PersistedWindowState> {
        let loaded = read_window_state_file(&file_path);
        let Ok(mut guard) = self.inner.lock() else {
            return loaded;
        };
        guard.file_path = Some(file_path);
        guard.current = loaded;
        guard.dirty = false;
        guard.persisted_generation = guard.flush_generation;
        loaded
    }

    /// Suppresses passive OS move/resize noise briefly while Tauri applies initial startup placement.
    #[cfg(any(test, not(target_os = "android")))]
    pub(crate) fn begin_startup_restore(&self, initial_maximized: bool) {
        let Ok(mut guard) = self.inner.lock() else {
            return;
        };
        guard.ignore_passive_events_until =
            Some(Instant::now() + Duration::from_millis(STARTUP_RESTORE_GRACE_MS));
        guard.last_emitted_fullscreen = Some(false);
        guard.last_emitted_maximized = Some(initial_maximized);
    }

    /// Serializes and atomically persists the latest tracked window state to disk if dirty.
    ///
    /// Acquires `persist_lock` before snapshotting `inner` so concurrent explicit and debounced
    /// flushes never overwrite newer state with older snapshots, and clears `dirty` only after
    /// persistence succeeds and no newer generation arrived during the write.
    #[cfg(any(test, not(target_os = "android")))]
    pub(crate) fn flush_now(&self) -> Result<bool, IoError> {
        let Ok(_persist_guard) = self.persist_lock.lock() else {
            return Ok(false);
        };
        let (path, snapshot, target_generation) = {
            let Ok(guard) = self.inner.lock() else {
                return Ok(false);
            };
            if !guard.dirty || guard.flush_generation <= guard.persisted_generation {
                return Ok(false);
            }
            let Some(path) = guard.file_path.clone() else {
                return Ok(false);
            };
            let Some(snapshot) = guard.current else {
                return Ok(false);
            };
            (path, snapshot, guard.flush_generation)
        };

        persist_window_state(&path, &snapshot)?;

        if let Ok(mut guard) = self.inner.lock() {
            guard.persisted_generation = guard.persisted_generation.max(target_generation);
            if guard.flush_generation <= guard.persisted_generation {
                guard.dirty = false;
            }
        }
        Ok(true)
    }

    /// Inspects debounced flush readiness at `now` for the single coalesced async debouncer task.
    ///
    /// Keeps `flush_scheduled` armed across [`DebouncedFlushAction::Flush`] and leaves `dirty` set
    /// until [`Self::flush_now`] succeeds so transient I/O errors remain retryable and concurrent
    /// writes serialize cleanly.
    #[cfg(any(test, not(target_os = "android")))]
    pub(crate) fn poll_debounced_flush(&self, now: Instant) -> DebouncedFlushAction {
        let Ok(mut guard) = self.inner.lock() else {
            return DebouncedFlushAction::Done;
        };
        if !guard.dirty {
            guard.flush_scheduled = false;
            return DebouncedFlushAction::Done;
        }
        let debounce_window = Duration::from_millis(WINDOW_STATE_DEBOUNCE_MS);
        if let Some(last_dirty_at) = guard.last_dirty_at {
            let elapsed = now.saturating_duration_since(last_dirty_at);
            if elapsed < debounce_window {
                return DebouncedFlushAction::Sleep(debounce_window.saturating_sub(elapsed));
            }
        }
        if guard.file_path.is_none() || guard.current.is_none() {
            guard.flush_scheduled = false;
            return DebouncedFlushAction::Done;
        }
        DebouncedFlushAction::Flush
    }

    /// Records an explicit startup mode transition (`normal`, `maximized`, or `minimized`)
    /// without altering the preserved normal `(x, y, width, height)` bounds.
    #[cfg(any(test, not(target_os = "android")))]
    pub(crate) fn record_explicit_mode(&self, mode: WindowStartupState) -> Option<u64> {
        let Ok(mut guard) = self.inner.lock() else {
            return None;
        };
        guard.ignore_passive_events_until = None;
        let existing = guard.current?;
        let next_state = PersistedWindowState {
            state: mode,
            ..existing
        };
        if guard.current == Some(next_state) {
            return None;
        }
        guard.current = Some(next_state);
        guard.dirty = true;
        guard.last_dirty_at = Some(Instant::now());
        guard.flush_generation = guard.flush_generation.saturating_add(1);
        Some(guard.flush_generation)
    }

    /// Records an explicit user-triggered window transition (maximize, minimize, or close)
    /// regardless of the startup grace window, returning a flush generation when state changed.
    #[cfg(any(test, not(target_os = "android")))]
    pub(crate) fn record_explicit_sample(&self, sample: LiveWindowSample) -> Option<u64> {
        let Ok(mut guard) = self.inner.lock() else {
            return None;
        };
        guard.ignore_passive_events_until = None;
        apply_live_sample(&mut guard, sample)
    }

    /// Records a passive OS move/resize event when outside the startup restoration grace window,
    /// returning a flush generation when persisted state changed.
    #[cfg(any(test, not(target_os = "android")))]
    pub(crate) fn record_passive_sample(&self, sample: LiveWindowSample) -> Option<u64> {
        let Ok(mut guard) = self.inner.lock() else {
            return None;
        };
        if guard
            .ignore_passive_events_until
            .is_some_and(|deadline| Instant::now() < deadline)
        {
            return None;
        }
        guard.ignore_passive_events_until = None;
        apply_live_sample(&mut guard, sample)
    }

    /// Seeds initial normal bounds from the window's default startup placement without marking dirty.
    #[cfg(any(test, not(target_os = "android")))]
    pub(crate) fn seed_initial_normal_bounds(
        &self,
        outer_position: Option<(i32, i32)>,
        inner_size: Option<(u32, u32)>,
        initial_maximized: bool,
    ) {
        let Ok(mut guard) = self.inner.lock() else {
            return;
        };
        guard.last_emitted_fullscreen = Some(false);
        guard.last_emitted_maximized = Some(initial_maximized);
        if guard.current.is_some() {
            return;
        }
        if let (Some((x, y)), Some((width, height))) = (outer_position, inner_size) {
            if is_valid_normal_bounds(x, y, width, height) {
                guard.current = Some(PersistedWindowState {
                    height,
                    state: if initial_maximized {
                        WindowStartupState::Maximized
                    } else {
                        WindowStartupState::Normal
                    },
                    version: WINDOW_STATE_SCHEMA_VERSION,
                    width,
                    x,
                    y,
                });
            }
        }
    }

    /// Deduplicates `stratomicon://window-state-changed` notifications when OS fullscreen state flips.
    #[cfg(any(test, not(target_os = "android")))]
    pub(crate) fn take_fullscreen_change(&self, is_fullscreen: bool) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        if guard.last_emitted_fullscreen == Some(is_fullscreen) {
            return false;
        }
        guard.last_emitted_fullscreen = Some(is_fullscreen);
        true
    }

    /// Deduplicates `stratomicon://window-state-changed` notifications when OS maximize state flips.
    #[cfg(any(test, not(target_os = "android")))]
    pub(crate) fn take_maximized_change(&self, is_maximized: bool) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        if guard.last_emitted_maximized == Some(is_maximized) {
            return false;
        }
        guard.last_emitted_maximized = Some(is_maximized);
        true
    }

    /// Deduplicates `stratomicon://window-state-changed` notifications when either maximize or fullscreen flips.
    #[cfg(any(test, not(target_os = "android")))]
    pub(crate) fn take_window_state_change(&self, is_maximized: bool, is_fullscreen: bool) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        let mut changed = false;
        if guard.last_emitted_maximized != Some(is_maximized) {
            guard.last_emitted_maximized = Some(is_maximized);
            changed = true;
        }
        if guard.last_emitted_fullscreen != Some(is_fullscreen) {
            guard.last_emitted_fullscreen = Some(is_fullscreen);
            changed = true;
        }
        changed
    }

    /// Atomically claims the single coalesced debouncer slot when dirty state is pending.
    ///
    /// Returns `true` only for the first caller in a burst so rapid OS move/resize streams reuse
    /// one async timer task instead of spawning one sleeping thread per event.
    #[cfg(any(test, not(target_os = "android")))]
    #[must_use]
    pub(crate) fn try_schedule_debounced_flush(&self) -> bool {
        let Ok(mut guard) = self.inner.lock() else {
            return false;
        };
        if !guard.dirty || guard.flush_scheduled {
            return false;
        }
        guard.flush_scheduled = true;
        true
    }
}

/// Returns true when `(x, y, width, height)` represent valid non-minimized normal window bounds.
#[must_use]
pub(crate) const fn is_valid_normal_bounds(x: i32, y: i32, width: u32, height: u32) -> bool {
    x > MIN_VALID_COORDINATE
        && x <= MAX_VALID_COORDINATE
        && y > MIN_VALID_COORDINATE
        && y <= MAX_VALID_COORDINATE
        && width >= MIN_SAVED_PHYSICAL_WIDTH
        && width <= MAX_SAVED_PHYSICAL_DIMENSION
        && height >= MIN_SAVED_PHYSICAL_HEIGHT
        && height <= MAX_SAVED_PHYSICAL_DIMENSION
}

/// Parses and validates raw `window_state.json` UTF-8 bytes, returning `None` on corruption.
#[must_use]
pub(crate) fn parse_window_state_bytes(bytes: &[u8]) -> Option<PersistedWindowState> {
    if bytes.is_empty() || bytes.len() > MAX_WINDOW_STATE_BYTES {
        return None;
    }
    let parsed: PersistedWindowState = serde_json::from_slice(bytes).ok()?;
    if parsed.version != WINDOW_STATE_SCHEMA_VERSION {
        return None;
    }
    if !is_valid_normal_bounds(parsed.x, parsed.y, parsed.width, parsed.height) {
        return None;
    }
    Some(parsed)
}

/// Validates and clamps a persisted desktop placement against the currently attached monitors.
///
/// If the saved rectangle no longer overlaps any attached monitor with enough visible area
/// (for example after disconnecting an external monitor), `bounds` returns `None` so the OS/Tauri
/// uses centered default bounds while still honoring the saved startup mode.
#[cfg(any(test, not(target_os = "android")))]
#[must_use]
pub(crate) fn resolve_restored_placement(
    saved: &PersistedWindowState,
    monitors: &[MonitorRect],
) -> RestoredWindowPlacement {
    let Some(matched_monitor) = find_best_matching_monitor(saved, monitors) else {
        return RestoredWindowPlacement {
            bounds: None,
            state: saved.state,
        };
    };

    let min_width = scale_logical_dimension(
        DEFAULT_MIN_LOGICAL_WIDTH,
        matched_monitor.scale_percent,
        matched_monitor.width,
    );
    let min_height = scale_logical_dimension(
        DEFAULT_MIN_LOGICAL_HEIGHT,
        matched_monitor.scale_percent,
        matched_monitor.height,
    );
    let clamped_width = saved
        .width
        .clamp(min_width, matched_monitor.width.max(min_width));
    let clamped_height = saved
        .height
        .clamp(min_height, matched_monitor.height.max(min_height));

    let clamped_x = clamp_horizontal_position(saved.x, clamped_width, matched_monitor);
    let clamped_y = clamp_vertical_position(saved.y, matched_monitor);

    RestoredWindowPlacement {
        bounds: Some((clamped_x, clamped_y, clamped_width, clamped_height)),
        state: saved.state,
    }
}

/// Converts a floating-point monitor DPI scale factor into a bounded integer percentage (`50..=800`).
#[cfg(any(test, not(target_os = "android")))]
#[must_use]
pub(crate) fn scale_factor_to_percent(scale_factor: f64) -> u32 {
    if !scale_factor.is_finite() || scale_factor <= 0.0 {
        return 100;
    }
    let scaled_percent = (scale_factor * 100.0).clamp(50.0, 800.0);
    let mut low = 50_u32;
    let mut high = 800_u32;
    while low < high {
        let mid = low + (high - low) / 2;
        if f64::from(mid) + 0.5 < scaled_percent {
            low = mid + 1;
        } else {
            high = mid;
        }
    }
    low
}

/// Serializes a validated [`PersistedWindowState`] into deterministic UTF-8 JSON with trailing LF.
///
/// # Errors
///
/// Returns [`serde_json::Error`] if JSON serialization fails.
pub(crate) fn serialize_window_state(
    state: &PersistedWindowState,
) -> Result<String, serde_json::Error> {
    let mut rendered = serde_json::to_string_pretty(state)?;
    rendered.push('\n');
    Ok(rendered)
}

/// Applies one live OS window sample onto `guard`, updating normal bounds only in normal mode
/// and leaving persisted normal/maximized geometry untouched while native fullscreen is active.
#[cfg(any(test, not(target_os = "android")))]
fn apply_live_sample(guard: &mut WindowStateTrackerInner, sample: LiveWindowSample) -> Option<u64> {
    if sample.is_fullscreen {
        return None;
    }
    let next_mode = if sample.is_minimized {
        WindowStartupState::Minimized
    } else if sample.is_maximized {
        WindowStartupState::Maximized
    } else {
        WindowStartupState::Normal
    };

    let next_state = match next_mode {
        WindowStartupState::Normal => {
            let (Some((x, y)), Some((width, height))) = (sample.outer_position, sample.inner_size)
            else {
                return None;
            };
            if !is_valid_normal_bounds(x, y, width, height) {
                return None;
            }
            PersistedWindowState {
                height,
                state: WindowStartupState::Normal,
                version: WINDOW_STATE_SCHEMA_VERSION,
                width,
                x,
                y,
            }
        }
        WindowStartupState::Maximized | WindowStartupState::Minimized => {
            let existing = guard.current?;
            PersistedWindowState {
                state: next_mode,
                ..existing
            }
        }
    };

    if guard.current == Some(next_state) {
        return None;
    }
    guard.current = Some(next_state);
    guard.dirty = true;
    guard.last_dirty_at = Some(Instant::now());
    guard.flush_generation = guard.flush_generation.saturating_add(1);
    Some(guard.flush_generation)
}

/// Clamps `saved_x` so at least [`MIN_VISIBLE_HORIZONTAL_OVERLAP_PX`] stays visible on `monitor`.
#[cfg(any(test, not(target_os = "android")))]
fn clamp_horizontal_position(saved_x: i32, width: u32, monitor: MonitorRect) -> i32 {
    let monitor_left = i64::from(monitor.x);
    let monitor_right = monitor_left + i64::from(monitor.width);
    let min_x = monitor_left - (i64::from(width) - MIN_VISIBLE_HORIZONTAL_OVERLAP_PX).max(0);
    let max_x = (monitor_right - MIN_VISIBLE_HORIZONTAL_OVERLAP_PX).max(monitor_left);
    let clamped = i64::from(saved_x).clamp(min_x, max_x);
    i32::try_from(clamped).unwrap_or(monitor.x)
}

/// Clamps `saved_y` so the top titlebar remains inside `monitor`'s reachable vertical band.
#[cfg(any(test, not(target_os = "android")))]
fn clamp_vertical_position(saved_y: i32, monitor: MonitorRect) -> i32 {
    let monitor_top = i64::from(monitor.y);
    let monitor_bottom = monitor_top + i64::from(monitor.height);
    let max_y = (monitor_bottom - MIN_VISIBLE_VERTICAL_OVERLAP_PX).max(monitor_top);
    let clamped = i64::from(saved_y).clamp(monitor_top, max_y);
    i32::try_from(clamped).unwrap_or(monitor.y)
}

/// Computes the physical overlap area between `saved` and `monitor`, returning `0` if unreachable.
#[cfg(any(test, not(target_os = "android")))]
fn compute_visible_overlap_area(saved: &PersistedWindowState, monitor: MonitorRect) -> i64 {
    if monitor.width == 0 || monitor.height == 0 {
        return 0;
    }
    let window_left = i64::from(saved.x);
    let window_top = i64::from(saved.y);
    let window_right = window_left + i64::from(saved.width);
    let window_bottom = window_top + i64::from(saved.height);

    let monitor_left = i64::from(monitor.x);
    let monitor_top = i64::from(monitor.y);
    let monitor_right = monitor_left + i64::from(monitor.width);
    let monitor_bottom = monitor_top + i64::from(monitor.height);

    let overlap_width = window_right.min(monitor_right) - window_left.max(monitor_left);
    let overlap_height = window_bottom.min(monitor_bottom) - window_top.max(monitor_top);
    if overlap_width < MIN_VISIBLE_HORIZONTAL_OVERLAP_PX
        || overlap_height < MIN_VISIBLE_VERTICAL_OVERLAP_PX
    {
        return 0;
    }
    overlap_width.saturating_mul(overlap_height)
}

/// Selects the connected monitor with the largest reachable overlap for `saved`.
#[cfg(any(test, not(target_os = "android")))]
fn find_best_matching_monitor(
    saved: &PersistedWindowState,
    monitors: &[MonitorRect],
) -> Option<MonitorRect> {
    let mut best_monitor: Option<MonitorRect> = None;
    let mut best_area = 0_i64;
    for &monitor in monitors {
        let area = compute_visible_overlap_area(saved, monitor);
        if area > best_area {
            best_area = area;
            best_monitor = Some(monitor);
        }
    }
    best_monitor
}

/// Returns true when a Windows atomic rename failure reflects a transient sharing/access lock.
#[cfg(any(test, windows))]
fn is_retryable_windows_rename_error(error: &IoError) -> bool {
    error.kind() == ErrorKind::PermissionDenied || matches!(error.raw_os_error(), Some(5 | 32))
}

/// Serializes and atomically writes `state` to `path` via a sibling temporary file.
///
/// # Errors
///
/// Returns [`IoError`] when serialization or atomic file replacement fails.
#[cfg(any(test, not(target_os = "android")))]
fn persist_window_state(path: &Path, state: &PersistedWindowState) -> Result<(), IoError> {
    let serialized = serialize_window_state(state)
        .map_err(|error| IoError::new(ErrorKind::InvalidData, error.to_string()))?;
    write_window_state_atomically(path, serialized.as_bytes())
}

/// Reads and validates a non-symlink regular `window_state.json` file under [`MAX_WINDOW_STATE_BYTES`].
#[cfg(any(test, not(target_os = "android")))]
fn read_window_state_file(path: &Path) -> Option<PersistedWindowState> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
        return None;
    }
    let pre_open_len = usize::try_from(metadata.len()).ok()?;
    if pre_open_len == 0 || pre_open_len > MAX_WINDOW_STATE_BYTES {
        return None;
    }

    let mut open_options = OpenOptions::new();
    open_options.read(true);
    apply_nofollow_nonblock_open_flags(&mut open_options);

    let file = open_options.open(path).ok()?;
    let open_metadata = file.metadata().ok()?;
    if is_symlink_or_reparse_point(&open_metadata) || !open_metadata.is_file() {
        return None;
    }
    #[cfg(unix)]
    if metadata.dev() != open_metadata.dev() || metadata.ino() != open_metadata.ino() {
        return None;
    }
    let open_len = usize::try_from(open_metadata.len()).ok()?;
    if open_len == 0 || open_len > MAX_WINDOW_STATE_BYTES {
        return None;
    }
    let mut bytes = Vec::with_capacity(open_len);
    let max_read = u64::try_from(MAX_WINDOW_STATE_BYTES).unwrap_or(4_096);
    file.take(max_read.saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    parse_window_state_bytes(&bytes)
}

/// Atomically replaces `target_path` with `temp_path`, retrying brief Windows sharing locks.
#[cfg(any(test, not(target_os = "android")))]
fn rename_temp_file(temp_path: &Path, target_path: &Path) -> Result<(), IoError> {
    #[cfg(windows)]
    {
        rename_with_retry_impl(
            WINDOWS_RENAME_MAX_ATTEMPTS,
            || fs::rename(temp_path, target_path),
            thread::sleep,
        )
    }
    #[cfg(not(windows))]
    {
        fs::rename(temp_path, target_path)
    }
}

/// Executes `rename_fn` with bounded exponential backoff on retryable Windows sharing locks.
#[cfg(any(test, windows))]
fn rename_with_retry_impl<F, S>(
    max_attempts: usize,
    mut rename_fn: F,
    mut sleep_fn: S,
) -> Result<(), IoError>
where
    F: FnMut() -> Result<(), IoError>,
    S: FnMut(Duration),
{
    let total_attempts = max_attempts.max(1);
    let mut attempt = 0_usize;
    loop {
        match rename_fn() {
            Ok(()) => return Ok(()),
            Err(error) => {
                attempt += 1;
                if attempt >= total_attempts || !is_retryable_windows_rename_error(&error) {
                    return Err(error);
                }
                let shift = u32::try_from(attempt.saturating_sub(1)).unwrap_or(4).min(4);
                let delay_ms = WINDOWS_RENAME_BASE_BACKOFF_MS.saturating_mul(1_u64 << shift);
                sleep_fn(Duration::from_millis(delay_ms));
            }
        }
    }
}

/// Scales a logical minimum pixel dimension by `scale_percent` (`100` = `1.0x`), capped at `max_physical`.
#[cfg(any(test, not(target_os = "android")))]
fn scale_logical_dimension(logical_px: u32, scale_percent: u32, max_physical: u32) -> u32 {
    let clamped_scale = scale_percent.clamp(50, 800);
    let scaled = u64::from(logical_px)
        .saturating_mul(u64::from(clamped_scale))
        .saturating_add(50)
        / 100;
    let physical = u32::try_from(scaled).unwrap_or(max_physical);
    physical.min(max_physical)
}

/// Writes `bytes` atomically to `target_path` via a sibling temporary file and `sync_all`.
#[cfg(any(test, not(target_os = "android")))]
fn write_window_state_atomically(target_path: &Path, bytes: &[u8]) -> Result<(), IoError> {
    let Some(parent_directory) = target_path.parent() else {
        return Err(IoError::new(
            ErrorKind::InvalidInput,
            "Window state path must have a parent directory.",
        ));
    };
    if !parent_directory.as_os_str().is_empty() {
        fs::create_dir_all(parent_directory)?;
    }

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0_u128, |duration| duration.as_nanos());
    let sequence = TEMP_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temp_name = format!(
        ".{WINDOW_STATE_FILE_NAME}.{}.{nanos}.{sequence}.tmp",
        process::id()
    );
    let temp_path = if parent_directory.as_os_str().is_empty() {
        target_path.with_file_name(temp_name)
    } else {
        parent_directory.join(temp_name)
    };

    let mut temp_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)?;
    if let Err(write_error) = temp_file
        .write_all(bytes)
        .and_then(|()| temp_file.sync_all())
    {
        drop(temp_file);
        let _ = fs::remove_file(&temp_path);
        return Err(write_error);
    }
    drop(temp_file);

    if let Err(rename_error) = rename_temp_file(&temp_path, target_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(rename_error);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEMP_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-window-state-{label}-{}-{nanos}-{sequence}",
            process::id()
        ))
    }

    #[test]
    fn parse_and_serialize_window_state_round_trip_and_reject_corrupt_or_sentinel_payloads() {
        for mode in [
            WindowStartupState::Normal,
            WindowStartupState::Maximized,
            WindowStartupState::Minimized,
        ] {
            let state = PersistedWindowState {
                height: 860,
                state: mode,
                version: WINDOW_STATE_SCHEMA_VERSION,
                width: 1344,
                x: 120,
                y: 80,
            };
            let json = serialize_window_state(&state).expect("serialize window state");
            let parsed = parse_window_state_bytes(json.as_bytes()).expect("parse window state");
            assert_eq!(parsed, state);
        }

        // Windows minimized sentinel (-32000, -32000) and zero/tiny dimensions must be rejected.
        let minimized_sentinel =
            br#"{"version":1,"x":-32000,"y":-32000,"width":1344,"height":860,"state":"normal"}"#;
        assert_eq!(parse_window_state_bytes(minimized_sentinel), None);

        let tiny_dimensions =
            br#"{"version":1,"x":100,"y":100,"width":160,"height":28,"state":"normal"}"#;
        assert_eq!(parse_window_state_bytes(tiny_dimensions), None);

        let wrong_version =
            br#"{"version":2,"x":100,"y":100,"width":1344,"height":860,"state":"normal"}"#;
        assert_eq!(parse_window_state_bytes(wrong_version), None);

        let oversized = vec![b' '; MAX_WINDOW_STATE_BYTES + 1];
        assert_eq!(parse_window_state_bytes(&oversized), None);
    }

    #[test]
    fn resolve_restored_placement_clamps_multi_monitor_bounds_and_handles_disconnected_monitors() {
        let monitors = vec![
            MonitorRect {
                height: 1080,
                scale_percent: 100,
                width: 1920,
                x: 0,
                y: 0,
            },
            MonitorRect {
                height: 1440,
                scale_percent: 150,
                width: 2560,
                x: -2560,
                y: 0,
            },
        ];

        // Negative X on left secondary 150% HiDPI monitor preserves valid bounds above min (640*1.5=960)
        // and clamps shorter heights up to scaled physical minHeight.
        let left_monitor_window = PersistedWindowState {
            height: 1000,
            state: WindowStartupState::Maximized,
            version: 1,
            width: 1400,
            x: -2200,
            y: 120,
        };
        assert_eq!(
            resolve_restored_placement(&left_monitor_window, &monitors),
            RestoredWindowPlacement {
                bounds: Some((-2200, 120, 1400, 1000)),
                state: WindowStartupState::Maximized,
            }
        );

        let left_monitor_short = PersistedWindowState {
            height: 900,
            ..left_monitor_window
        };
        assert_eq!(
            resolve_restored_placement(&left_monitor_short, &monitors),
            RestoredWindowPlacement {
                bounds: Some((-2200, 120, 1400, 960)),
                state: WindowStartupState::Maximized,
            }
        );

        // Oversized dimensions and negative Y above top edge clamp onto the matched monitor.
        let oversized_top_clipped = PersistedWindowState {
            height: 1400,
            state: WindowStartupState::Normal,
            version: 1,
            width: 2200,
            x: 100,
            y: -40,
        };
        assert_eq!(
            resolve_restored_placement(&oversized_top_clipped, &monitors),
            RestoredWindowPlacement {
                bounds: Some((100, 0, 1920, 1080)),
                state: WindowStartupState::Normal,
            }
        );

        // Disconnected third monitor falls back to centered default bounds while keeping mode.
        let disconnected = PersistedWindowState {
            height: 860,
            state: WindowStartupState::Minimized,
            version: 1,
            width: 1344,
            x: 3840,
            y: 100,
        };
        assert_eq!(
            resolve_restored_placement(&disconnected, &monitors),
            RestoredWindowPlacement {
                bounds: None,
                state: WindowStartupState::Minimized,
            }
        );
    }

    #[test]
    fn tracker_preserves_normal_bounds_across_maximize_minimize_and_persists_atomically() {
        let temp_dir = unique_temp_dir("tracker");
        let file_path = temp_dir.join(WINDOW_STATE_FILE_NAME);
        let tracker = WindowStateTracker::new();
        assert_eq!(tracker.attach_and_load(file_path.clone()), None);

        // Seed initial normal bounds before any move/resize.
        tracker.seed_initial_normal_bounds(Some((140, 90)), Some((1344, 860)), false);

        // Move and resize in normal mode -> records new normal bounds.
        let generation_one = tracker
            .record_passive_sample(LiveWindowSample {
                inner_size: Some((1480, 920)),
                is_fullscreen: false,
                is_maximized: false,
                is_minimized: false,
                outer_position: Some((220, 110)),
            })
            .expect("normal move must mark dirty");
        assert!(tracker.try_schedule_debounced_flush());
        assert!(
            !tracker.try_schedule_debounced_flush(),
            "second schedule in same burst must coalesce into the single active debouncer"
        );
        let ready_at = Instant::now() + Duration::from_millis(WINDOW_STATE_DEBOUNCE_MS + 10);
        assert_eq!(
            tracker.poll_debounced_flush(ready_at),
            DebouncedFlushAction::Flush
        );
        assert!(tracker.flush_now().expect("debounced persist"));
        assert_eq!(
            tracker.poll_debounced_flush(ready_at),
            DebouncedFlushAction::Done
        );

        // Fullscreen -> transient presentation mode must NOT overwrite normal bounds or startup mode.
        assert_eq!(
            tracker.record_passive_sample(LiveWindowSample {
                inner_size: Some((2560, 1440)),
                is_fullscreen: true,
                is_maximized: false,
                is_minimized: false,
                outer_position: Some((0, 0)),
            }),
            None,
            "native fullscreen resize must not mutate persisted normal window bounds"
        );

        // Maximize -> keeps normal bounds (220, 110, 1480, 920) while saving state = maximized.
        let generation_two = tracker
            .record_explicit_sample(LiveWindowSample {
                inner_size: Some((1920, 1080)),
                is_fullscreen: false,
                is_maximized: true,
                is_minimized: false,
                outer_position: Some((0, 0)),
            })
            .expect("maximize must mark dirty");
        assert!(generation_two > generation_one);

        // Minimize on Windows sends (-32000, -32000) and (0, 0) -> must preserve normal bounds!
        let _ = tracker
            .record_explicit_sample(LiveWindowSample {
                inner_size: Some((0, 0)),
                is_fullscreen: false,
                is_maximized: false,
                is_minimized: true,
                outer_position: Some((-32000, -32000)),
            })
            .expect("minimize must mark dirty");
        assert!(tracker.flush_now().expect("close flush"));

        // Reload from disk in a fresh tracker.
        let reloaded_tracker = WindowStateTracker::new();
        let reloaded = reloaded_tracker
            .attach_and_load(file_path.clone())
            .expect("reloaded window state");
        assert_eq!(
            reloaded,
            PersistedWindowState {
                height: 920,
                state: WindowStartupState::Minimized,
                version: WINDOW_STATE_SCHEMA_VERSION,
                width: 1480,
                x: 220,
                y: 110,
            }
        );

        // Startup grace window suppresses passive events until explicit action or expiry.
        reloaded_tracker.begin_startup_restore(false);
        assert_eq!(
            reloaded_tracker.record_passive_sample(LiveWindowSample {
                inner_size: Some((800, 600)),
                is_fullscreen: false,
                is_maximized: false,
                is_minimized: false,
                outer_position: Some((10, 10)),
            }),
            None
        );

        // Maximized and fullscreen change deduplication fires only on transitions.
        assert!(!reloaded_tracker.take_maximized_change(false));
        assert!(reloaded_tracker.take_maximized_change(true));
        assert!(!reloaded_tracker.take_maximized_change(true));
        assert!(reloaded_tracker.take_maximized_change(false));
        assert!(!reloaded_tracker.take_fullscreen_change(false));
        assert!(reloaded_tracker.take_fullscreen_change(true));
        assert!(!reloaded_tracker.take_window_state_change(false, true));
        assert!(reloaded_tracker.take_window_state_change(false, false));

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn scale_factor_to_percent_and_windows_retry_handle_edge_cases() {
        assert_eq!(scale_factor_to_percent(1.0), 100);
        assert_eq!(scale_factor_to_percent(1.25), 125);
        assert_eq!(scale_factor_to_percent(1.5), 150);
        assert_eq!(scale_factor_to_percent(2.0), 200);
        assert_eq!(scale_factor_to_percent(f64::NAN), 100);
        assert_eq!(scale_factor_to_percent(0.0), 100);

        let mut attempts = 0_usize;
        let outcome = rename_with_retry_impl(
            WINDOWS_RENAME_MAX_ATTEMPTS,
            || {
                attempts += 1;
                if attempts < 2 {
                    Err(IoError::from_raw_os_error(32))
                } else {
                    Ok(())
                }
            },
            |_| {},
        );
        assert!(outcome.is_ok());
        assert_eq!(attempts, 2);
    }

    #[test]
    fn coalesced_debouncer_schedules_once_across_rapid_move_burst_and_flushes_latest_bounds() {
        let temp_dir = unique_temp_dir("coalesce");
        let file_path = temp_dir.join(WINDOW_STATE_FILE_NAME);
        let tracker = WindowStateTracker::new();
        let _ = tracker.attach_and_load(file_path.clone());

        let mut scheduled_tasks = 0_usize;
        for step in 0..20_i32 {
            let sample = LiveWindowSample {
                inner_size: Some((1200 + u32::try_from(step).unwrap_or(0) * 10, 800)),
                is_fullscreen: false,
                is_maximized: false,
                is_minimized: false,
                outer_position: Some((100 + step * 5, 80 + step * 3)),
            };
            assert!(tracker.record_passive_sample(sample).is_some());
            if tracker.try_schedule_debounced_flush() {
                scheduled_tasks += 1;
            }
        }
        assert_eq!(
            scheduled_tasks, 1,
            "rapid 20-event move/resize burst must spawn only one coalesced debouncer"
        );

        let immediate = Instant::now();
        assert!(
            matches!(
                tracker.poll_debounced_flush(immediate),
                DebouncedFlushAction::Sleep(_)
            ),
            "debouncer must wait while inside debounce window"
        );

        let after_window = immediate + Duration::from_millis(WINDOW_STATE_DEBOUNCE_MS + 10);
        assert_eq!(
            tracker.poll_debounced_flush(after_window),
            DebouncedFlushAction::Flush
        );
        assert!(tracker.flush_now().expect("debounced flush"));
        let flushed_state = read_window_state_file(&file_path).expect("flushed state on disk");
        assert_eq!(flushed_state.x, 100 + 19 * 5);
        assert_eq!(flushed_state.y, 80 + 19 * 3);
        assert_eq!(flushed_state.width, 1200 + 19 * 10);

        // New event arriving while debouncer is still armed stays coalesced without double-spawning.
        let follow_up = LiveWindowSample {
            inner_size: Some((1600, 900)),
            is_fullscreen: false,
            is_maximized: false,
            is_minimized: false,
            outer_position: Some((300, 200)),
        };
        assert!(tracker.record_passive_sample(follow_up).is_some());
        assert!(
            !tracker.try_schedule_debounced_flush(),
            "in-flight flush must absorb follow-up move without spawning a second writer"
        );
        let follow_up_ready = Instant::now() + Duration::from_millis(WINDOW_STATE_DEBOUNCE_MS + 10);
        assert_eq!(
            tracker.poll_debounced_flush(follow_up_ready),
            DebouncedFlushAction::Flush
        );
        assert!(tracker.flush_now().expect("follow-up flush"));
        assert_eq!(
            read_window_state_file(&file_path)
                .expect("follow-up state on disk")
                .width,
            1600
        );
        assert_eq!(
            tracker.poll_debounced_flush(follow_up_ready),
            DebouncedFlushAction::Done
        );

        // Once Done clears flush_scheduled, a subsequent move schedules cleanly again.
        assert!(tracker
            .record_passive_sample(LiveWindowSample {
                inner_size: Some((1400, 850)),
                is_fullscreen: false,
                is_maximized: false,
                is_minimized: false,
                outer_position: Some((120, 90)),
            })
            .is_some());
        assert!(tracker.try_schedule_debounced_flush());

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn concurrent_flush_now_during_in_flight_debounced_flush_must_not_overwrite_with_stale_state() {
        let temp_dir = unique_temp_dir("stale-overwrite");
        let file_path = temp_dir.join(WINDOW_STATE_FILE_NAME);
        let tracker = WindowStateTracker::new();
        assert_eq!(tracker.attach_and_load(file_path.clone()), None);

        let initial_sample = LiveWindowSample {
            inner_size: Some((1200, 800)),
            is_fullscreen: false,
            is_maximized: false,
            is_minimized: false,
            outer_position: Some((100, 80)),
        };
        assert!(tracker.record_passive_sample(initial_sample).is_some());
        assert!(tracker.try_schedule_debounced_flush());
        let after_window = Instant::now() + Duration::from_millis(WINDOW_STATE_DEBOUNCE_MS + 10);
        assert_eq!(
            tracker.poll_debounced_flush(after_window),
            DebouncedFlushAction::Flush
        );

        // Before the debounced flush runs, user maximizes and explicit flush_now persists Maximized.
        assert!(tracker
            .record_explicit_mode(WindowStartupState::Maximized)
            .is_some());
        assert!(tracker.flush_now().expect("explicit maximize flush"));

        // Debouncer now invokes serialized flush_now() and observes no stale write is needed.
        assert!(!tracker
            .flush_now()
            .expect("subsequent debounced flush must no-op after newer state persisted"));
        assert_eq!(
            tracker.poll_debounced_flush(after_window),
            DebouncedFlushAction::Done
        );

        let on_disk = read_window_state_file(&file_path).expect("state on disk");
        assert_eq!(
            on_disk.state,
            WindowStartupState::Maximized,
            "stale debounced snapshot must not overwrite newer Maximized state on disk"
        );
        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn flush_now_preserves_dirty_flag_for_retry_after_transient_io_failure() {
        let temp_dir = unique_temp_dir("flush-retry");
        let file_path = temp_dir.join(WINDOW_STATE_FILE_NAME);
        fs::create_dir_all(&file_path).expect("create blocking directory at target path");

        let tracker = WindowStateTracker::new();
        assert_eq!(tracker.attach_and_load(file_path.clone()), None);
        let sample = LiveWindowSample {
            inner_size: Some((1344, 860)),
            is_fullscreen: false,
            is_maximized: false,
            is_minimized: false,
            outer_position: Some((120, 80)),
        };
        assert!(tracker.record_explicit_sample(sample).is_some());

        assert!(
            tracker.flush_now().is_err(),
            "first flush must fail while target path is blocked by directory"
        );
        // Simulate debouncer aborting after a transient flush error: slot releases while dirty stays set.
        assert!(tracker.try_schedule_debounced_flush());
        tracker.abort_debounced_flush();
        assert!(
            tracker.try_schedule_debounced_flush(),
            "abort_debounced_flush must release schedule slot while keeping dirty state retryable"
        );

        fs::remove_dir(&file_path).expect("remove blocking directory");
        assert!(
            tracker.flush_now().expect("retry flush"),
            "dirty flag must remain set after failed flush so subsequent retry persists state"
        );
        assert!(read_window_state_file(&file_path).is_some());
        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn concurrent_explicit_flushes_must_never_persist_stale_window_state_over_newer_mode() {
        use std::sync::Arc;
        use std::thread;

        let temp_dir = unique_temp_dir("explicit-flush-race");
        let file_path = temp_dir.join(WINDOW_STATE_FILE_NAME);
        let tracker = Arc::new(WindowStateTracker::new());
        let _ = tracker.attach_and_load(file_path.clone());
        tracker.seed_initial_normal_bounds(Some((100, 100)), Some((1280, 800)), false);

        for iteration in 0..50_usize {
            let _ = tracker.record_explicit_mode(WindowStartupState::Maximized);
            let first_tracker = Arc::clone(&tracker);
            let first_handle = thread::spawn(move || {
                let _ = first_tracker.flush_now();
            });

            let _ = tracker.record_explicit_sample(LiveWindowSample {
                inner_size: Some((1280, 800)),
                is_fullscreen: false,
                is_maximized: false,
                is_minimized: false,
                outer_position: Some((100, 100)),
            });
            let _ = tracker.record_explicit_mode(WindowStartupState::Normal);
            let second_tracker = Arc::clone(&tracker);
            let second_handle = thread::spawn(move || {
                let _ = second_tracker.flush_now();
            });

            first_handle.join().expect("join first flush");
            second_handle.join().expect("join second flush");

            let bytes = fs::read(&file_path).expect("read window_state.json");
            let persisted = parse_window_state_bytes(&bytes).expect("valid state");
            assert_eq!(
                persisted.state,
                WindowStartupState::Normal,
                "iteration {iteration}: older Maximized flush must never overwrite newer Normal state"
            );
        }

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[cfg(unix)]
    #[test]
    fn read_window_state_file_must_never_follow_concurrent_symlink_swap() {
        use std::os::unix::fs::symlink;
        use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
        use std::sync::Arc;
        use std::thread;

        let temp_dir = unique_temp_dir("toctou-symlink");
        let app_directory = temp_dir.join("app_data");
        fs::create_dir_all(&app_directory).expect("create app dir");

        let outside_state = PersistedWindowState {
            height: 777,
            state: WindowStartupState::Maximized,
            version: WINDOW_STATE_SCHEMA_VERSION,
            width: 1111,
            x: 777,
            y: 333,
        };
        let outside_path = temp_dir.join("outside_window_state.json");
        fs::write(
            &outside_path,
            serialize_window_state(&outside_state).expect("serialize outside state"),
        )
        .expect("write outside state");

        let local_state = PersistedWindowState {
            height: 800,
            state: WindowStartupState::Normal,
            version: WINDOW_STATE_SCHEMA_VERSION,
            width: 1200,
            x: 100,
            y: 100,
        };
        let local_json = serialize_window_state(&local_state).expect("serialize local state");
        let target = app_directory.join(WINDOW_STATE_FILE_NAME);
        let staged_regular = app_directory.join(".stage-regular");
        let staged_link = app_directory.join(".stage-link");
        fs::write(&target, &local_json).expect("write initial state");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_swap = Arc::clone(&stop);
        let target_swap = target.clone();
        let outside_swap = outside_path.clone();
        let local_json_swap = local_json.clone();
        let swapper = thread::spawn(move || {
            while !stop_swap.load(AtomicOrdering::Relaxed) {
                let _ = fs::remove_file(&staged_link);
                let _ = symlink(&outside_swap, &staged_link);
                let _ = fs::rename(&staged_link, &target_swap);

                let _ = fs::write(&staged_regular, &local_json_swap);
                let _ = fs::rename(&staged_regular, &target_swap);
            }
        });

        let mut followed_symlink = false;
        for _ in 0..20_000_usize {
            if let Some(loaded) = read_window_state_file(&target) {
                if loaded.x == outside_state.x {
                    followed_symlink = true;
                    break;
                }
            }
        }

        stop.store(true, AtomicOrdering::Relaxed);
        swapper.join().expect("join swapper thread");
        let _ = fs::remove_dir_all(&temp_dir);

        assert!(
            !followed_symlink,
            "read_window_state_file must never follow a concurrent symlink swap"
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn read_window_state_file_must_not_hang_on_concurrent_fifo_swap() {
        use std::process::Command;
        use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
        use std::sync::Arc;
        use std::thread;

        use crate::fs_open_flags::apply_nonblock_open_flags;

        let temp_dir = unique_temp_dir("toctou-fifo");
        fs::create_dir_all(&temp_dir).expect("create temp dir");
        let local_state = PersistedWindowState {
            height: 800,
            state: WindowStartupState::Normal,
            version: WINDOW_STATE_SCHEMA_VERSION,
            width: 1200,
            x: 100,
            y: 100,
        };
        let regular_template = temp_dir.join("regular.json");
        let fifo_anchor = temp_dir.join("fifo.anchor");
        let target = temp_dir.join(WINDOW_STATE_FILE_NAME);
        fs::write(
            &regular_template,
            serialize_window_state(&local_state).expect("serialize local state"),
        )
        .expect("write regular template");
        assert!(
            Command::new("mkfifo")
                .arg(&fifo_anchor)
                .status()
                .expect("mkfifo")
                .success(),
            "mkfifo must succeed"
        );
        fs::hard_link(&regular_template, &target).expect("seed initial target");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_swap = Arc::clone(&stop);
        let target_swap = target.clone();
        let regular_swap = regular_template.clone();
        let fifo_swap = fifo_anchor.clone();
        let stage_swap = temp_dir.join(".swap-stage");
        let swapper = thread::spawn(move || {
            let mut use_fifo = true;
            while !stop_swap.load(AtomicOrdering::Relaxed) {
                let _ = fs::remove_file(&stage_swap);
                let source = if use_fifo { &fifo_swap } else { &regular_swap };
                if fs::hard_link(source, &stage_swap).is_ok() {
                    let _ = fs::rename(&stage_swap, &target_swap);
                }
                use_fifo = !use_fifo;
            }
        });

        let progress = Arc::new(AtomicU64::new(0));
        let finished = Arc::new(AtomicBool::new(false));
        let progress_reader = Arc::clone(&progress);
        let finished_reader = Arc::clone(&finished);
        let stop_reader = Arc::clone(&stop);
        let target_reader = target.clone();
        let reader = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(2);
            for _ in 0..20_000_usize {
                if stop_reader.load(AtomicOrdering::Relaxed) || Instant::now() >= deadline {
                    break;
                }
                let _ = read_window_state_file(&target_reader);
                progress_reader.fetch_add(1, AtomicOrdering::Relaxed);
            }
            finished_reader.store(true, AtomicOrdering::Release);
        });

        let mut last_progress = progress.load(AtomicOrdering::Relaxed);
        let mut last_advance = Instant::now();
        let mut hung = false;
        while !finished.load(AtomicOrdering::Acquire) {
            thread::sleep(Duration::from_millis(10));
            let current = progress.load(AtomicOrdering::Relaxed);
            if current != last_progress {
                last_progress = current;
                last_advance = Instant::now();
            } else if last_advance.elapsed() >= Duration::from_millis(500) {
                hung = true;
                break;
            }
        }

        stop.store(true, AtomicOrdering::SeqCst);
        swapper.join().expect("join swapper thread");
        if hung {
            // Wake any reader blocked in open(O_RDONLY) without blocking this thread if already exited.
            let mut wake_options = OpenOptions::new();
            wake_options.write(true);
            apply_nonblock_open_flags(&mut wake_options);
            let _ = wake_options.open(&fifo_anchor);
        }
        reader.join().expect("join reader thread");
        let _ = fs::remove_dir_all(&temp_dir);

        assert!(
            !hung,
            "read_window_state_file hung indefinitely on concurrent FIFO swap"
        );
    }
}
