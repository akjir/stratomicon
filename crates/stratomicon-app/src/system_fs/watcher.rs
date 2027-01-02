// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Coalesced desktop OS directory watcher registry and lossless revocation reconciliation.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, Weak};
use std::thread;
use std::time::{Duration, Instant};

use notify::event::ModifyKind;
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use stratomicon_core::{CoreApi, LogLevel, LogSubsystem, PluginPermission};
use stratomicon_library::is_forbidden_control_or_bidi;

use crate::error::IpcError;

use super::shared::validate_system_path;

/// Maximum active OS directory watchers registered simultaneously.
const MAX_ACTIVE_WATCHES: usize = 64;

/// Maximum deduplicated watcher events buffered in a single coalesced flush batch.
const MAX_COALESCED_WATCH_BATCH: usize = 256;

/// Coalescing window batching bursty OS `notify` callbacks before locking `CoreApi`.
const WATCH_DEBOUNCE_WINDOW: Duration = Duration::from_millis(40);

/// Bounded channel capacity decoupling raw OS `notify` callbacks from the coalescer thread.
const WATCH_EVENT_QUEUE_CAPACITY: usize = 1_024;

/// Off-lock registry managing active desktop OS directory watchers and coalesced event delivery.
///
/// Multiplexes all watched directories onto one lazily created [`RecommendedWatcher`] with
/// reference-counted paths so multiple watches never spawn redundant OS watcher threads or
/// `inotify` file descriptors. Lock ordering is strictly `core -> watcher_driver -> watches`,
/// and dropping [`RecommendedWatcher`] always happens outside all locks.
pub(super) struct WatchRegistry {
    dropped_events: Arc<AtomicUsize>,
    revocation_signal: Arc<RevocationSignal>,
    watch_counter: AtomicU64,
    watch_event_sender: Mutex<Option<SyncSender<WatchWorkerMessage>>>,
    watcher_driver: Mutex<Option<RecommendedWatcher>>,
    watches: Arc<Mutex<WatchTable>>,
}

impl WatchRegistry {
    /// Creates an empty desktop OS directory watcher registry.
    #[must_use]
    pub(super) fn new() -> Self {
        Self {
            dropped_events: Arc::new(AtomicUsize::new(0)),
            revocation_signal: Arc::new(RevocationSignal::new()),
            watch_counter: AtomicU64::new(1),
            watch_event_sender: Mutex::new(None),
            watcher_driver: Mutex::new(None),
            watches: Arc::new(Mutex::new(WatchTable::new())),
        }
    }

    /// Returns the total count of active registered watches (unit tests only).
    #[cfg(test)]
    #[must_use]
    fn active_watch_count(&self) -> usize {
        self.watches.lock().map_or(0, |table| table.len())
    }

    /// Returns true when the shared OS watcher driver is currently alive (unit tests only).
    #[cfg(test)]
    #[must_use]
    fn has_active_driver(&self) -> bool {
        self.watcher_driver
            .lock()
            .is_ok_and(|driver| driver.is_some())
    }

    /// Returns true when the specific watcher identifier is currently active.
    #[cfg(test)]
    #[must_use]
    pub(super) fn has_active_watch(&self, watch_id: &str) -> bool {
        self.watches
            .lock()
            .is_ok_and(|table| table.by_id.contains_key(watch_id))
    }

    /// Returns true when at least one OS directory watcher is currently registered.
    #[must_use]
    pub(super) fn has_active_watches(&self) -> bool {
        self.watches.lock().is_ok_and(|table| !table.is_empty())
    }

    /// Schedules an off-lock plugin permission and active-state reconciliation for active watchers.
    pub(super) fn schedule_plugin_revocation_check(self: &Arc<Self>, core: Arc<Mutex<CoreApi>>) {
        if !self.has_active_watches() {
            return;
        }
        self.revocation_signal
            .mark_pending(core, Arc::downgrade(self));
        let sender = {
            let Ok(guard) = self.watch_event_sender.lock() else {
                return;
            };
            guard.clone()
        };
        if let Some(worker_sender) = sender {
            let _ = worker_sender.try_send(WatchWorkerMessage::WakeReconcile);
        }
    }

    /// Stops and removes all currently registered directory watchers across all plugins.
    pub(super) fn unwatch_all(&self) {
        let driver_to_drop = {
            let Ok(mut driver_guard) = self.watcher_driver.lock() else {
                return;
            };
            let Ok(mut table) = self.watches.lock() else {
                return;
            };
            let _ = table.remove_all();
            drop(table);
            driver_guard.take()
        };
        drop(driver_to_drop);
    }

    /// Stops and removes all directory watchers currently registered for `plugin_id`.
    pub(super) fn unwatch_all_for_plugin(&self, plugin_id: &str) {
        let driver_to_drop =
            detach_watches_matching(&self.watcher_driver, &self.watches, |entry| {
                entry.plugin_id == plugin_id
            });
        drop(driver_to_drop);
    }

    /// Stops and removes all directory watchers owned by any plugin in `plugin_ids` under one lock.
    pub(super) fn unwatch_all_for_plugins(&self, plugin_ids: &[String]) {
        if plugin_ids.is_empty() {
            return;
        }
        let target_ids: BTreeSet<&str> = plugin_ids.iter().map(String::as_str).collect();
        let driver_to_drop =
            detach_watches_matching(&self.watcher_driver, &self.watches, |entry| {
                target_ids.contains(entry.plugin_id.as_str())
            });
        drop(driver_to_drop);
    }

    /// Stops and removes one watcher belonging to `plugin_id`, returning true if it existed.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::SystemFsInvalidPath`] for invalid IDs or [`IpcError::StateUnavailable`] on lock poison.
    pub(super) fn unwatch_directory(
        &self,
        plugin_id: &str,
        watch_id: &str,
    ) -> Result<bool, IpcError> {
        let trimmed = watch_id.trim();
        if trimmed.is_empty() || trimmed.chars().any(is_forbidden_control_or_bidi) {
            return Err(IpcError::SystemFsInvalidPath);
        }
        let (existed, driver_to_drop) = {
            let mut driver_guard = self
                .watcher_driver
                .lock()
                .map_err(|_| IpcError::StateUnavailable)?;
            let (removed_dirs, is_empty, existed) = {
                let mut table = self
                    .watches
                    .lock()
                    .map_err(|_| IpcError::StateUnavailable)?;
                let owned = table
                    .by_id
                    .get(trimmed)
                    .is_some_and(|active| active.plugin_id == plugin_id);
                if owned {
                    let removed_dirs = table.remove_ids(&[trimmed.to_owned()]);
                    (removed_dirs, table.is_empty(), true)
                } else {
                    (Vec::new(), table.is_empty(), false)
                }
            };
            let driver_to_drop =
                sync_driver_after_removals(&mut driver_guard, &removed_dirs, is_empty);
            (existed, driver_to_drop)
        };
        drop(driver_to_drop);
        Ok(existed)
    }

    /// Starts a non-recursive OS directory watcher forwarding coalesced events into `CoreApi`.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when `raw_path` is invalid, missing, not a directory, at capacity, or OS watch fails.
    pub(super) fn watch_directory(
        &self,
        plugin_id: &str,
        raw_path: &str,
        core: Arc<Mutex<CoreApi>>,
    ) -> Result<String, IpcError> {
        let directory = validate_system_path(raw_path)?;
        if !directory.is_dir() {
            return Err(IpcError::SystemFsNotFound);
        }

        let event_sender = self.ensure_watch_event_sender()?;
        let sequence = self.watch_counter.fetch_add(1, Ordering::Relaxed);
        let watch_id = format!("sysfs-watch-{sequence}");
        let fallback_path = directory.to_string_lossy().into_owned();

        let mut abandoned_driver = None;
        let register_result = {
            let mut driver_guard = self
                .watcher_driver
                .lock()
                .map_err(|_| IpcError::StateUnavailable)?;
            let needs_os_watch = {
                let table = self
                    .watches
                    .lock()
                    .map_err(|_| IpcError::StateUnavailable)?;
                if table.len() >= MAX_ACTIVE_WATCHES {
                    return Err(IpcError::SystemFsOperationFailed);
                }
                !table.by_directory.contains_key(&directory)
            };

            if driver_guard.is_none() {
                let weak_table = Arc::downgrade(&self.watches);
                let callback_sender = event_sender.clone();
                let callback_dropped = Arc::clone(&self.dropped_events);
                let shared_driver =
                    notify::recommended_watcher(move |event_result: notify::Result<Event>| {
                        if let Ok(event) = event_result {
                            enqueue_shared_notify_event(
                                &callback_sender,
                                &weak_table,
                                &callback_dropped,
                                &event,
                            );
                        }
                    })
                    .map_err(|_| IpcError::SystemFsOperationFailed)?;
                *driver_guard = Some(shared_driver);
            }

            if needs_os_watch {
                let watch_outcome = driver_guard
                    .as_mut()
                    .ok_or(IpcError::SystemFsOperationFailed)?
                    .watch(&directory, RecursiveMode::NonRecursive);
                if watch_outcome.is_err() {
                    let is_empty = self.watches.lock().map_or(true, |table| table.is_empty());
                    if is_empty {
                        abandoned_driver = driver_guard.take();
                    }
                    Err(IpcError::SystemFsOperationFailed)
                } else {
                    Ok(())
                }
            } else {
                Ok(())
            }?;

            let mut table = self
                .watches
                .lock()
                .map_err(|_| IpcError::StateUnavailable)?;
            if table.len() >= MAX_ACTIVE_WATCHES {
                if needs_os_watch {
                    if let Some(driver) = driver_guard.as_mut() {
                        let _ = driver.unwatch(&directory);
                    }
                }
                if table.is_empty() {
                    abandoned_driver = driver_guard.take();
                }
                Err(IpcError::SystemFsOperationFailed)
            } else {
                table.insert(
                    watch_id.clone(),
                    ActiveWatch {
                        core,
                        directory,
                        fallback_path,
                        plugin_id: plugin_id.to_owned(),
                    },
                );
                Ok(())
            }
        };
        drop(abandoned_driver);
        register_result?;
        Ok(watch_id)
    }

    /// Returns the number of unique OS directories currently registered (unit tests only).
    #[cfg(test)]
    #[must_use]
    fn watched_directory_count(&self) -> usize {
        self.watches
            .lock()
            .map_or(0, |table| table.by_directory.len())
    }

    /// Lazily spawns the bounded watcher coalescer thread and returns a cloned sender handle.
    fn ensure_watch_event_sender(&self) -> Result<SyncSender<WatchWorkerMessage>, IpcError> {
        let mut guard = self
            .watch_event_sender
            .lock()
            .map_err(|_| IpcError::StateUnavailable)?;
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.clone());
        }
        let (sender, receiver) = mpsc::sync_channel(WATCH_EVENT_QUEUE_CAPACITY);
        let dropped_events = Arc::clone(&self.dropped_events);
        let revocation_signal = Arc::clone(&self.revocation_signal);
        let weak_watches = Arc::downgrade(&self.watches);
        thread::Builder::new()
            .name("stratomicon-watch-coalescer".to_owned())
            .spawn(move || {
                run_watch_event_coalescer(
                    &receiver,
                    &revocation_signal,
                    &weak_watches,
                    &dropped_events,
                );
            })
            .map_err(|_| IpcError::SystemFsOperationFailed)?;
        *guard = Some(sender.clone());
        Ok(sender)
    }
}

/// Active OS directory watcher entry owned by a single plugin and multiplexed onto one shared driver.
struct ActiveWatch {
    core: Arc<Mutex<CoreApi>>,
    directory: PathBuf,
    fallback_path: String,
    plugin_id: String,
}

/// Synchronized lookup tables mapping watch IDs and reference-counted watched directories.
struct WatchTable {
    by_directory: BTreeMap<PathBuf, Vec<String>>,
    by_id: BTreeMap<String, ActiveWatch>,
}

impl WatchTable {
    /// Creates empty watch lookup tables.
    const fn new() -> Self {
        Self {
            by_directory: BTreeMap::new(),
            by_id: BTreeMap::new(),
        }
    }

    /// Inserts a validated watch entry and registers its directory reference.
    fn insert(&mut self, watch_id: String, entry: ActiveWatch) {
        self.by_directory
            .entry(entry.directory.clone())
            .or_default()
            .push(watch_id.clone());
        self.by_id.insert(watch_id, entry);
    }

    /// Returns true when zero active watches remain.
    fn is_empty(&self) -> bool {
        self.by_id.is_empty()
    }

    /// Returns the total count of registered watch entries.
    fn len(&self) -> usize {
        self.by_id.len()
    }

    /// Collects matching `(watch_id, core, target_path)` tuples for a raw OS `notify` event.
    fn matching_targets_for_event(
        &self,
        event: &Event,
    ) -> Vec<(String, Arc<Mutex<CoreApi>>, String)> {
        if self.by_directory.is_empty() || event.paths.is_empty() {
            return Vec::new();
        }
        let mut seen_watch_ids = BTreeSet::new();
        let mut matches = Vec::new();
        for event_path in &event.paths {
            let target_path = event_path.to_string_lossy().into_owned();
            for watch_id in self.watch_ids_matching_path(event_path) {
                if !seen_watch_ids.insert(watch_id) {
                    continue;
                }
                if let Some(entry) = self.by_id.get(watch_id) {
                    let resolved_path = if target_path.is_empty() {
                        entry.fallback_path.clone()
                    } else {
                        target_path.clone()
                    };
                    matches.push((watch_id.to_owned(), Arc::clone(&entry.core), resolved_path));
                }
            }
        }
        matches
    }

    /// Removes all active watches and returns every directory that was watched.
    fn remove_all(&mut self) -> Vec<PathBuf> {
        self.by_id.clear();
        std::mem::take(&mut self.by_directory).into_keys().collect()
    }

    /// Removes `watch_ids` and returns any directories whose reference count dropped to zero.
    fn remove_ids(&mut self, watch_ids: &[String]) -> Vec<PathBuf> {
        let mut released_directories = Vec::new();
        for watch_id in watch_ids {
            let Some(removed) = self.by_id.remove(watch_id) else {
                continue;
            };
            let should_remove_dir = if let Some(ids) = self.by_directory.get_mut(&removed.directory)
            {
                ids.retain(|existing| existing != watch_id);
                ids.is_empty()
            } else {
                false
            };
            if should_remove_dir {
                self.by_directory.remove(&removed.directory);
                released_directories.push(removed.directory);
            }
        }
        released_directories
    }

    /// Returns all active `watch_id`s whose watched directory equals `event_path` or its parent.
    fn watch_ids_matching_path<'a>(&'a self, event_path: &Path) -> Vec<&'a str> {
        let mut matched = Vec::new();
        if let Some(ids) = self.by_directory.get(event_path) {
            matched.extend(ids.iter().map(String::as_str));
        }
        if let Some(parent) = event_path.parent() {
            if let Some(ids) = self.by_directory.get(parent) {
                matched.extend(ids.iter().map(String::as_str));
            }
        }
        #[cfg(windows)]
        if matched.is_empty() {
            let parent = event_path.parent();
            for (watched_dir, ids) in &self.by_directory {
                if paths_eq_case_insensitive(watched_dir, event_path)
                    || parent.is_some_and(|dir| paths_eq_case_insensitive(watched_dir, dir))
                {
                    matched.extend(ids.iter().map(String::as_str));
                }
            }
        }
        matched
    }
}

/// Coalesced watcher records grouped for emission against a single shared [`CoreApi`].
struct CoalescedCoreWatchGroup {
    core: Arc<Mutex<CoreApi>>,
    events: Vec<WatchEmitRecord>,
}

/// Normalized `notify` event queued for coalesced delivery into `CoreApi`.
struct PendingWatchEvent {
    change_kind: &'static str,
    core: Arc<Mutex<CoreApi>>,
    path: String,
    watch_id: String,
}

/// Lossless out-of-band signal ensuring plugin revocation runs even when the event channel is full.
struct RevocationSignal {
    pending: AtomicBool,
    target: Mutex<Option<RevocationTarget>>,
}

impl RevocationSignal {
    /// Creates an idle revocation signal.
    const fn new() -> Self {
        Self {
            pending: AtomicBool::new(false),
            target: Mutex::new(None),
        }
    }

    /// Marks plugin watcher reconciliation as pending and stores the latest `(core, registry)` handles.
    fn mark_pending(&self, core: Arc<Mutex<CoreApi>>, registry: Weak<WatchRegistry>) {
        if let Ok(mut guard) = self.target.lock() {
            *guard = Some(RevocationTarget { core, registry });
            self.pending.store(true, Ordering::Release);
        }
    }

    /// Consumes and returns the pending reconciliation target when flagged, without locking on idle paths.
    fn take_pending(&self) -> Option<RevocationTarget> {
        if !self.pending.swap(false, Ordering::AcqRel) {
            return None;
        }
        let Ok(mut guard) = self.target.lock() else {
            return None;
        };
        guard.take()
    }
}

/// Captured `(core, registry)` handles stored inside [`RevocationSignal`].
struct RevocationTarget {
    core: Arc<Mutex<CoreApi>>,
    registry: Weak<WatchRegistry>,
}

/// Deduplicated watcher record ready to emit into `CoreApi::emit_system_fs_changed`.
struct WatchEmitRecord {
    change_kind: &'static str,
    path: String,
    watch_id: String,
}

/// Coalescing map deduplicating watcher events by `(watch_id, change_kind, path)`.
type WatchEventBatch = BTreeMap<WatchBatchKey, Arc<Mutex<CoreApi>>>;

/// Deduplicated key `(watch_id, change_kind, path)` for coalescing bursty watcher events.
type WatchBatchKey = (String, &'static str, String);

/// Message processed by the background watcher coalescer and revocation thread.
enum WatchWorkerMessage {
    Event(PendingWatchEvent),
    WakeReconcile,
}

/// Drains additional watcher events within [`WATCH_DEBOUNCE_WINDOW`] into `batch`.
fn collect_coalesced_watch_events(
    receiver: &Receiver<WatchWorkerMessage>,
    revocation_signal: &RevocationSignal,
    batch: &mut WatchEventBatch,
) {
    let deadline = Instant::now() + WATCH_DEBOUNCE_WINDOW;
    while batch.len() < MAX_COALESCED_WATCH_BATCH {
        drain_pending_revocation(revocation_signal);
        let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
            break;
        };
        if remaining.is_zero() {
            break;
        }
        match receiver.recv_timeout(remaining) {
            Ok(WatchWorkerMessage::Event(event)) => insert_pending_watch_event(batch, event),
            Ok(WatchWorkerMessage::WakeReconcile) => drain_pending_revocation(revocation_signal),
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => break,
        }
    }
}

/// Removes every watch matching `predicate` under `watcher_driver -> watches`, unwatches any
/// directory whose refcount reached zero, and returns the driver to drop off-lock if empty.
fn detach_watches_matching(
    watcher_driver: &Mutex<Option<RecommendedWatcher>>,
    watches: &Mutex<WatchTable>,
    mut predicate: impl FnMut(&ActiveWatch) -> bool,
) -> Option<RecommendedWatcher> {
    let Ok(mut driver_guard) = watcher_driver.lock() else {
        return None;
    };
    let (removed_dirs, is_empty) = {
        let Ok(mut table) = watches.lock() else {
            return None;
        };
        let keys_to_remove: Vec<String> = table
            .by_id
            .iter()
            .filter(|(_, active)| predicate(active))
            .map(|(watch_id, _)| watch_id.clone())
            .collect();
        let removed_dirs = table.remove_ids(&keys_to_remove);
        (removed_dirs, table.is_empty())
    };
    sync_driver_after_removals(&mut driver_guard, &removed_dirs, is_empty)
}

/// Executes a queued plugin revocation check when [`RevocationSignal`] is flagged.
fn drain_pending_revocation(revocation_signal: &RevocationSignal) {
    if let Some(target) = revocation_signal.take_pending() {
        reconcile_plugin_watchers(&target.core, &target.registry);
    }
}

/// Acquires `core` once, reconciles any pending plugin revocation against `core`, logs any
/// bounded queue-full drops at `Warn`, filters `events` against currently active watchers while
/// holding `core`, and emits surviving events.
fn emit_watch_event_batch(
    core: &Arc<Mutex<CoreApi>>,
    events: Vec<WatchEmitRecord>,
    watches: &Mutex<WatchTable>,
    revocation_signal: &RevocationSignal,
    dropped_events: &AtomicUsize,
) {
    let mut detached_driver = None;
    let mut deferred_revocation = None;
    {
        let Ok(mut core_guard) = core.lock() else {
            return;
        };
        let dropped_count = dropped_events.swap(0, Ordering::AcqRel);
        if dropped_count > 0 {
            let mut fields = BTreeMap::new();
            fields.insert("dropped_events".to_owned(), dropped_count.to_string());
            let _ = core_guard.log_event(
                LogLevel::Warn,
                LogSubsystem::Transport,
                "system_fs.watcher.queue_full",
                &fields,
                None,
            );
        }
        if let Some(target) = revocation_signal.take_pending() {
            if Arc::ptr_eq(&target.core, core) {
                if let Some(target_registry) = target.registry.upgrade() {
                    detached_driver = reconcile_watches_under_core_lock(
                        &core_guard,
                        &target_registry.watcher_driver,
                        &target_registry.watches,
                    );
                }
            } else {
                deferred_revocation = Some(target);
            }
        }
        let surviving: Vec<(WatchEmitRecord, String)> = watches.lock().map_or_else(
            |_| Vec::new(),
            |table| {
                events
                    .into_iter()
                    .filter_map(|record| {
                        let owner_plugin_id = table.by_id.get(&record.watch_id)?.plugin_id.clone();
                        Some((record, owner_plugin_id))
                    })
                    .collect()
            },
        );
        for (record, owner_plugin_id) in surviving {
            core_guard.emit_system_fs_changed(
                record.watch_id,
                record.path,
                record.change_kind.to_owned(),
                Some(owner_plugin_id),
            );
        }
    }
    drop(detached_driver);
    if let Some(target) = deferred_revocation {
        reconcile_plugin_watchers(&target.core, &target.registry);
    }
}

/// Translates one raw OS `notify` event from the shared watcher into per-watch queued messages
/// without locking `CoreApi` or `watcher_driver`, counting queue-full drops for `Warn` diagnostics.
fn enqueue_shared_notify_event(
    sender: &SyncSender<WatchWorkerMessage>,
    weak_watches: &Weak<Mutex<WatchTable>>,
    dropped_events: &AtomicUsize,
    event: &Event,
) {
    let Some(change_kind) = map_notify_event_kind(event.kind) else {
        return;
    };
    let Some(watches) = weak_watches.upgrade() else {
        return;
    };
    let targets = {
        let Ok(table) = watches.lock() else {
            return;
        };
        table.matching_targets_for_event(event)
    };
    for (watch_id, core, path) in targets {
        if matches!(
            sender.try_send(WatchWorkerMessage::Event(PendingWatchEvent {
                change_kind,
                core,
                path,
                watch_id,
            })),
            Err(TrySendError::Full(_))
        ) {
            dropped_events.fetch_add(1, Ordering::Relaxed);
        }
    }
}

/// Groups `batch` by `CoreApi` instance, then verifies watcher membership and pending revocations
/// inside each `CoreApi` lock so revoked watchers or closed vaults never emit buffered events.
fn flush_coalesced_watch_events(
    batch: &mut WatchEventBatch,
    revocation_signal: &RevocationSignal,
    weak_watches: &Weak<Mutex<WatchTable>>,
    dropped_events: &AtomicUsize,
) {
    let drained = std::mem::take(batch);
    if drained.is_empty() {
        return;
    }
    let Some(watches) = weak_watches.upgrade() else {
        return;
    };
    let mut grouped: Vec<CoalescedCoreWatchGroup> = Vec::new();
    for ((watch_id, change_kind, path), core) in drained {
        let record = WatchEmitRecord {
            change_kind,
            path,
            watch_id,
        };
        if let Some(group) = grouped
            .iter_mut()
            .find(|existing| Arc::ptr_eq(&existing.core, &core))
        {
            group.events.push(record);
        } else {
            grouped.push(CoalescedCoreWatchGroup {
                core,
                events: vec![record],
            });
        }
    }
    for group in grouped {
        emit_watch_event_batch(
            &group.core,
            group.events,
            &watches,
            revocation_signal,
            dropped_events,
        );
    }
}

/// Inserts one pending watch event into the deduplicated coalescing batch map.
fn insert_pending_watch_event(batch: &mut WatchEventBatch, event: PendingWatchEvent) {
    batch.insert((event.watch_id, event.change_kind, event.path), event.core);
}

/// Translates `notify::EventKind` into canonical `core:fs:changed` change-kind tokens
/// (`"created"`, `"modified"`, `"deleted"`, or `"renamed"`).
const fn map_notify_event_kind(kind: EventKind) -> Option<&'static str> {
    match kind {
        EventKind::Create(_) => Some("created"),
        EventKind::Modify(ModifyKind::Name(_)) => Some("renamed"),
        EventKind::Modify(_) | EventKind::Any | EventKind::Other => Some("modified"),
        EventKind::Remove(_) => Some("deleted"),
        EventKind::Access(_) => None,
    }
}

/// Case-insensitive Windows path comparison fallback for `notify` event path matching.
#[cfg(windows)]
fn paths_eq_case_insensitive(left: &Path, right: &Path) -> bool {
    left.to_string_lossy()
        .eq_ignore_ascii_case(&right.to_string_lossy())
}

/// Unwatches any plugin whose active state or `system_fs:read` approval was revoked.
fn reconcile_plugin_watchers(core: &Arc<Mutex<CoreApi>>, weak_registry: &Weak<WatchRegistry>) {
    let Some(registry) = weak_registry.upgrade() else {
        return;
    };
    if !registry.has_active_watches() {
        return;
    }
    let detached_driver = {
        let Ok(core_guard) = core.lock() else {
            return;
        };
        reconcile_watches_under_core_lock(&core_guard, &registry.watcher_driver, &registry.watches)
    };
    drop(detached_driver);
}

/// Detaches watchers whose owning plugin is inactive or lacks `system_fs:read` under
/// `core -> watcher_driver -> watches`, returning any driver to drop off-lock.
fn reconcile_watches_under_core_lock(
    core_guard: &CoreApi,
    watcher_driver: &Mutex<Option<RecommendedWatcher>>,
    watches: &Mutex<WatchTable>,
) -> Option<RecommendedWatcher> {
    let mut authorized_by_plugin = BTreeMap::<String, bool>::new();
    detach_watches_matching(watcher_driver, watches, |active| {
        let authorized = *authorized_by_plugin
            .entry(active.plugin_id.clone())
            .or_insert_with(|| {
                core_guard
                    .approved_host_permissions_for_active(&active.plugin_id)
                    .is_ok_and(|approved| approved.contains(&PluginPermission::SystemFsRead))
            });
        !authorized
    })
}

/// Runs the background watcher coalescer loop until all runtime senders drop.
fn run_watch_event_coalescer(
    receiver: &Receiver<WatchWorkerMessage>,
    revocation_signal: &RevocationSignal,
    weak_watches: &Weak<Mutex<WatchTable>>,
    dropped_events: &AtomicUsize,
) {
    let mut batch: WatchEventBatch = BTreeMap::new();
    while let Ok(message) = receiver.recv() {
        drain_pending_revocation(revocation_signal);
        match message {
            WatchWorkerMessage::Event(first_event) => {
                insert_pending_watch_event(&mut batch, first_event);
                collect_coalesced_watch_events(receiver, revocation_signal, &mut batch);
                drain_pending_revocation(revocation_signal);
                flush_coalesced_watch_events(
                    &mut batch,
                    revocation_signal,
                    weak_watches,
                    dropped_events,
                );
            }
            WatchWorkerMessage::WakeReconcile => {
                drain_pending_revocation(revocation_signal);
            }
        }
    }
}

/// Unwatches directories whose refcount reached zero, or takes the shared driver for off-lock drop
/// once zero active watches remain.
fn sync_driver_after_removals(
    driver_guard: &mut Option<RecommendedWatcher>,
    removed_dirs: &[PathBuf],
    is_empty: bool,
) -> Option<RecommendedWatcher> {
    if is_empty {
        return driver_guard.take();
    }
    if let Some(driver) = driver_guard.as_mut() {
        for directory in removed_dirs {
            let _ = driver.unwatch(directory);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    use notify::event::{AccessKind, CreateKind, DataChange, MetadataKind, RemoveKind, RenameMode};
    use stratomicon_core::{CoreApi, CoreEvent, RuntimeMode};

    use super::*;

    static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-watch-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn map_notify_event_kind_produces_only_spec_change_kind_enum_values() {
        assert_eq!(
            map_notify_event_kind(EventKind::Create(CreateKind::File)),
            Some("created")
        );
        assert_eq!(
            map_notify_event_kind(EventKind::Modify(ModifyKind::Name(RenameMode::Both))),
            Some("renamed")
        );
        assert_eq!(
            map_notify_event_kind(EventKind::Modify(ModifyKind::Data(DataChange::Content))),
            Some("modified")
        );
        assert_eq!(
            map_notify_event_kind(EventKind::Modify(ModifyKind::Metadata(MetadataKind::Any))),
            Some("modified")
        );
        assert_eq!(
            map_notify_event_kind(EventKind::Remove(RemoveKind::File)),
            Some("deleted")
        );
        assert_eq!(map_notify_event_kind(EventKind::Any), Some("modified"));
        assert_eq!(map_notify_event_kind(EventKind::Other), Some("modified"));
        assert_eq!(
            map_notify_event_kind(EventKind::Access(AccessKind::Any)),
            None
        );
    }

    #[test]
    fn flush_coalesced_watch_events_drops_buffered_events_for_revoked_watchers() {
        let root = unique_temp_dir("filter");
        let dir_active = root.join("active");
        let dir_revoked = root.join("revoked");
        fs::create_dir_all(&dir_active).expect("create active dir");
        fs::create_dir_all(&dir_revoked).expect("create revoked dir");

        let registry = Arc::new(WatchRegistry::new());
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));

        let captured = Arc::new(Mutex::new(Vec::<(String, String, Option<String>)>::new()));
        let captured_clone = Arc::clone(&captured);
        let _ = core
            .lock()
            .expect("lock core")
            .subscribe_events(Arc::new(move |envelope| {
                if let CoreEvent::SystemFsChanged {
                    watch_id,
                    change_kind,
                    owner_plugin_id,
                    ..
                } = &envelope.event
                {
                    if let Ok(mut list) = captured_clone.lock() {
                        list.push((
                            watch_id.clone(),
                            change_kind.clone(),
                            owner_plugin_id.clone(),
                        ));
                    }
                }
            }))
            .expect("subscribe core events");

        let active_id = registry
            .watch_directory(
                "plugin-active",
                dir_active.to_str().expect("utf8 active"),
                Arc::clone(&core),
            )
            .expect("watch active dir");
        let revoked_id = registry
            .watch_directory(
                "plugin-revoked",
                dir_revoked.to_str().expect("utf8 revoked"),
                Arc::clone(&core),
            )
            .expect("watch revoked dir");

        registry.unwatch_all_for_plugin("plugin-revoked");

        let mut batch = BTreeMap::new();
        batch.insert(
            (
                active_id.clone(),
                "renamed",
                dir_active.to_string_lossy().into_owned(),
            ),
            Arc::clone(&core),
        );
        batch.insert(
            (
                revoked_id.clone(),
                "modified",
                dir_revoked.to_string_lossy().into_owned(),
            ),
            Arc::clone(&core),
        );

        let weak_watches = Arc::downgrade(&registry.watches);
        flush_coalesced_watch_events(
            &mut batch,
            &registry.revocation_signal,
            &weak_watches,
            &registry.dropped_events,
        );

        let emitted = captured.lock().expect("lock captured").clone();
        assert_eq!(
            emitted,
            vec![(
                active_id,
                "renamed".to_owned(),
                Some("plugin-active".to_owned())
            )],
            "revoked watcher must never emit buffered events to CoreApi and must tag owner_plugin_id"
        );

        registry.unwatch_all();
        drop(registry);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn revocation_signal_reconciles_even_when_event_channel_is_full() {
        let root = unique_temp_dir("revocation-full");
        let watched_dir = root.join("watched");
        fs::create_dir_all(&watched_dir).expect("create watched dir");

        let registry = Arc::new(WatchRegistry::new());
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));

        let (sender, receiver) = mpsc::sync_channel::<WatchWorkerMessage>(1);
        sender
            .try_send(WatchWorkerMessage::Event(PendingWatchEvent {
                change_kind: "modified",
                core: Arc::clone(&core),
                path: watched_dir.to_string_lossy().into_owned(),
                watch_id: "sysfs-watch-flood".to_owned(),
            }))
            .expect("fill bounded channel to capacity");
        {
            let mut slot = registry.watch_event_sender.lock().expect("sender lock");
            *slot = Some(sender.clone());
        }

        let watch_id = registry
            .watch_directory(
                "revoked-plugin",
                watched_dir.to_str().expect("utf8 path"),
                Arc::clone(&core),
            )
            .expect("register watch");
        assert!(registry.has_active_watch(&watch_id));

        // Channel is full so try_send(WakeReconcile) fails, yet RevocationSignal must retain it.
        registry.schedule_plugin_revocation_check(Arc::clone(&core));
        assert!(
            registry.revocation_signal.pending.load(Ordering::Acquire),
            "pending revocation flag must remain set when channel is saturated"
        );

        drop(sender);
        {
            let mut slot = registry.watch_event_sender.lock().expect("sender lock");
            *slot = None;
        }
        let weak_watches = Arc::downgrade(&registry.watches);
        run_watch_event_coalescer(
            &receiver,
            &registry.revocation_signal,
            &weak_watches,
            &registry.dropped_events,
        );

        assert!(
            !registry.has_active_watch(&watch_id),
            "coalescer loop must reconcile and drop revoked watcher despite saturated channel"
        );
        drop(registry);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn flush_coalesced_watch_events_does_not_emit_after_unwatch_all_under_core_lock() {
        let root = unique_temp_dir("unwatch-race");
        let watched_dir = root.join("watched");
        fs::create_dir_all(&watched_dir).expect("create watched dir");

        let registry = Arc::new(WatchRegistry::new());
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));

        let captured = Arc::new(Mutex::new(Vec::<(String, String, Option<String>)>::new()));
        let captured_clone = Arc::clone(&captured);
        let _ = core
            .lock()
            .expect("lock core")
            .subscribe_events(Arc::new(move |envelope| {
                if let CoreEvent::SystemFsChanged {
                    watch_id,
                    change_kind,
                    owner_plugin_id,
                    ..
                } = &envelope.event
                {
                    if let Ok(mut list) = captured_clone.lock() {
                        list.push((
                            watch_id.clone(),
                            change_kind.clone(),
                            owner_plugin_id.clone(),
                        ));
                    }
                }
            }))
            .expect("subscribe core events");

        let watch_id = registry
            .watch_directory(
                "plugin-revoked",
                watched_dir.to_str().expect("utf8 path"),
                Arc::clone(&core),
            )
            .expect("register watch");

        let mut batch = BTreeMap::new();
        batch.insert(
            (
                watch_id.clone(),
                "modified",
                watched_dir.to_string_lossy().into_owned(),
            ),
            Arc::clone(&core),
        );

        let weak_watches = Arc::downgrade(&registry.watches);
        let revocation_signal = Arc::clone(&registry.revocation_signal);
        let dropped_events = Arc::clone(&registry.dropped_events);
        let core_guard = core.lock().expect("hold core lock");
        let flush_thread = thread::spawn(move || {
            flush_coalesced_watch_events(
                &mut batch,
                &revocation_signal,
                &weak_watches,
                &dropped_events,
            );
        });

        thread::sleep(Duration::from_millis(30));
        registry.unwatch_all();
        assert!(
            !registry.has_active_watch(&watch_id),
            "unwatch_all must clear watch before core lock releases"
        );
        drop(core_guard);
        flush_thread.join().expect("flush thread joins");

        let emitted = captured.lock().expect("lock captured").clone();
        assert!(
            emitted.is_empty(),
            "buffered watch event must not emit after unwatch_all completed under core lock: {emitted:?}"
        );

        drop(registry);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn flush_coalesced_watch_events_reconciles_pending_revocation_under_core_lock() {
        let root = unique_temp_dir("revocation-under-core-lock");
        let watched_dir = root.join("watched");
        fs::create_dir_all(&watched_dir).expect("create watched dir");

        let registry = Arc::new(WatchRegistry::new());
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));

        let captured = Arc::new(Mutex::new(Vec::<(String, String, Option<String>)>::new()));
        let captured_clone = Arc::clone(&captured);
        let _ = core
            .lock()
            .expect("lock core")
            .subscribe_events(Arc::new(move |envelope| {
                if let CoreEvent::SystemFsChanged {
                    watch_id,
                    change_kind,
                    owner_plugin_id,
                    ..
                } = &envelope.event
                {
                    if let Ok(mut list) = captured_clone.lock() {
                        list.push((
                            watch_id.clone(),
                            change_kind.clone(),
                            owner_plugin_id.clone(),
                        ));
                    }
                }
            }))
            .expect("subscribe core events");

        let watch_id = registry
            .watch_directory(
                "plugin-revoked",
                watched_dir.to_str().expect("utf8 path"),
                Arc::clone(&core),
            )
            .expect("register watch");

        let mut batch = BTreeMap::new();
        batch.insert(
            (
                watch_id.clone(),
                "modified",
                watched_dir.to_string_lossy().into_owned(),
            ),
            Arc::clone(&core),
        );

        let weak_watches = Arc::downgrade(&registry.watches);
        let revocation_signal = Arc::clone(&registry.revocation_signal);
        let dropped_events = Arc::clone(&registry.dropped_events);
        let core_guard = core.lock().expect("hold core lock");
        let flush_thread = thread::spawn(move || {
            flush_coalesced_watch_events(
                &mut batch,
                &revocation_signal,
                &weak_watches,
                &dropped_events,
            );
        });

        thread::sleep(Duration::from_millis(30));
        registry
            .revocation_signal
            .mark_pending(Arc::clone(&core), Arc::downgrade(&registry));
        drop(core_guard);
        flush_thread.join().expect("flush thread joins");

        assert!(
            !registry.has_active_watch(&watch_id),
            "pending revocation signal must detach unauthorized watcher under core lock"
        );
        let emitted = captured.lock().expect("lock captured").clone();
        assert!(
            emitted.is_empty(),
            "revoked plugin must never emit buffered watch events after PluginsChanged: {emitted:?}"
        );

        drop(registry);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn shared_watcher_multiplexes_directories_refcounts_shared_paths_and_tears_down_at_zero() {
        let root = unique_temp_dir("shared-multiplex");
        let dir_a = root.join("alpha");
        let dir_b = root.join("beta");
        fs::create_dir_all(&dir_a).expect("create dir_a");
        fs::create_dir_all(&dir_b).expect("create dir_b");

        let registry = Arc::new(WatchRegistry::new());
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        assert!(!registry.has_active_driver());

        let watch_a1 = registry
            .watch_directory(
                "plugin-one",
                dir_a.to_str().expect("utf8 a"),
                Arc::clone(&core),
            )
            .expect("watch dir_a #1");
        let watch_a2 = registry
            .watch_directory(
                "plugin-two",
                dir_a.to_str().expect("utf8 a"),
                Arc::clone(&core),
            )
            .expect("watch dir_a #2");
        let watch_b = registry
            .watch_directory(
                "plugin-one",
                dir_b.to_str().expect("utf8 b"),
                Arc::clone(&core),
            )
            .expect("watch dir_b");

        assert!(registry.has_active_driver());
        assert_eq!(registry.active_watch_count(), 3);
        assert_eq!(registry.watched_directory_count(), 2);

        // Removing one of two watches on dir_a keeps dir_a registered for plugin-two.
        assert!(registry
            .unwatch_directory("plugin-one", &watch_a1)
            .expect("unwatch a1"));
        assert_eq!(registry.active_watch_count(), 2);
        assert_eq!(registry.watched_directory_count(), 2);
        assert!(registry.has_active_driver());

        // Removing the second watch on dir_a releases dir_a while dir_b stays active.
        assert!(registry
            .unwatch_directory("plugin-two", &watch_a2)
            .expect("unwatch a2"));
        assert_eq!(registry.active_watch_count(), 1);
        assert_eq!(registry.watched_directory_count(), 1);
        assert!(registry.has_active_driver());

        // Removing the final watch tears down the shared OS watcher driver completely.
        assert!(registry
            .unwatch_directory("plugin-one", &watch_b)
            .expect("unwatch b"));
        assert_eq!(registry.active_watch_count(), 0);
        assert_eq!(registry.watched_directory_count(), 0);
        assert!(
            !registry.has_active_driver(),
            "shared RecommendedWatcher must drop when zero watches remain"
        );

        drop(registry);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn shared_watcher_fans_out_events_only_to_matching_directory_watches() {
        let root = unique_temp_dir("shared-fanout");
        let dir_a = root.join("alpha");
        let dir_b = root.join("beta");
        fs::create_dir_all(&dir_a).expect("create dir_a");
        fs::create_dir_all(&dir_b).expect("create dir_b");

        let registry = Arc::new(WatchRegistry::new());
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));

        let watch_a1 = registry
            .watch_directory(
                "plugin-one",
                dir_a.to_str().expect("utf8 a"),
                Arc::clone(&core),
            )
            .expect("watch dir_a #1");
        let watch_a2 = registry
            .watch_directory(
                "plugin-two",
                dir_a.to_str().expect("utf8 a"),
                Arc::clone(&core),
            )
            .expect("watch dir_a #2");
        let watch_b = registry
            .watch_directory(
                "plugin-one",
                dir_b.to_str().expect("utf8 b"),
                Arc::clone(&core),
            )
            .expect("watch dir_b");

        let (sender, receiver) = mpsc::sync_channel::<WatchWorkerMessage>(16);
        let weak_watches = Arc::downgrade(&registry.watches);
        let dropped = AtomicUsize::new(0);

        let file_in_a = dir_a.join("child.txt");
        let event_a = Event::new(EventKind::Create(CreateKind::File)).add_path(file_in_a.clone());
        enqueue_shared_notify_event(&sender, &weak_watches, &dropped, &event_a);

        let mut received_ids = BTreeSet::new();
        while let Ok(WatchWorkerMessage::Event(pending)) = receiver.try_recv() {
            assert_eq!(pending.change_kind, "created");
            assert_eq!(pending.path, file_in_a.to_string_lossy());
            received_ids.insert(pending.watch_id);
        }
        assert_eq!(
            received_ids,
            BTreeSet::from([watch_a1, watch_a2]),
            "event in dir_a must fan out to both watches on dir_a and exclude dir_b"
        );

        let file_in_b = dir_b.join("note.txt");
        let event_b = Event::new(EventKind::Remove(RemoveKind::File)).add_path(file_in_b.clone());
        enqueue_shared_notify_event(&sender, &weak_watches, &dropped, &event_b);

        let mut received_b = Vec::new();
        while let Ok(WatchWorkerMessage::Event(pending)) = receiver.try_recv() {
            received_b.push((pending.watch_id, pending.change_kind, pending.path));
        }
        assert_eq!(
            received_b,
            vec![(watch_b, "deleted", file_in_b.to_string_lossy().into_owned())]
        );

        registry.unwatch_all();
        drop(registry);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn enqueue_shared_notify_event_counts_queue_full_drops_and_logs_warn_on_flush() {
        use stratomicon_core::{
            SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions,
        };

        let root = unique_temp_dir("queue-full-warn");
        let watched_dir = root.join("watched");
        fs::create_dir_all(&watched_dir).expect("create watched dir");

        let registry = Arc::new(WatchRegistry::new());
        let core = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        {
            let mut guard = core.lock().expect("lock core");
            let scope = SettingsScope::global("logging").expect("logging scope");
            let _ = guard
                .settings_set(
                    &scope,
                    "enabled",
                    SettingsValue::Bool(true),
                    SettingsWriteOptions::new(SettingsBucket::Device),
                )
                .expect("enable logging");
            let _ = guard
                .settings_set(
                    &scope,
                    "level",
                    SettingsValue::String("warn".into()),
                    SettingsWriteOptions::new(SettingsBucket::Device),
                )
                .expect("set warn level");
        }

        let watch_id = registry
            .watch_directory(
                "plugin-one",
                watched_dir.to_str().expect("utf8 watched"),
                Arc::clone(&core),
            )
            .expect("register watch");

        // Saturate a capacity-1 channel so subsequent events are dropped and counted.
        let (sender, _receiver) = mpsc::sync_channel::<WatchWorkerMessage>(1);
        let weak_watches = Arc::downgrade(&registry.watches);
        let dropped = AtomicUsize::new(0);
        let file_path = watched_dir.join("burst.txt");
        let fs_event = Event::new(EventKind::Create(CreateKind::File)).add_path(file_path.clone());
        enqueue_shared_notify_event(&sender, &weak_watches, &dropped, &fs_event);
        enqueue_shared_notify_event(&sender, &weak_watches, &dropped, &fs_event);
        enqueue_shared_notify_event(&sender, &weak_watches, &dropped, &fs_event);
        assert_eq!(dropped.load(Ordering::Acquire), 2);

        let mut batch = BTreeMap::new();
        batch.insert(
            (
                watch_id,
                "created",
                file_path.to_string_lossy().into_owned(),
            ),
            Arc::clone(&core),
        );
        flush_coalesced_watch_events(
            &mut batch,
            &registry.revocation_signal,
            &weak_watches,
            &dropped,
        );
        assert_eq!(dropped.load(Ordering::Acquire), 0);

        let snapshot = core.lock().expect("lock core").get_log_snapshot();
        assert!(
            snapshot.lines.iter().any(|line| {
                line.event.as_deref() == Some("system_fs.watcher.queue_full")
                    && line.level == Some(LogLevel::Warn)
                    && line.fields.get("dropped_events").map(String::as_str) == Some("2")
            }),
            "expected system_fs.watcher.queue_full warn log: {:?}",
            snapshot.lines
        );

        registry.unwatch_all();
        drop(registry);
        let _ = fs::remove_dir_all(&root);
    }
}
