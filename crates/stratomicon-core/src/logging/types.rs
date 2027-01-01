// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure structured diagnostic logging constants, severity/subsystem enums, rate-limiting
//! primitives, and snapshot/delta/file DTOs.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::{sanitize_slug_token, UtcTimestamp, SECONDS_PER_DAY};

/// Maximum diagnostic log events accepted per plugin per UTC second.
pub(crate) const MAX_PLUGIN_LOG_EVENTS_PER_SECOND: usize = 128;

/// Maximum distinct plugin rate-limiter buckets tracked simultaneously in memory.
const MAX_TRACKED_PLUGIN_RATE_BUCKETS: usize = 128;

/// Maximum length of the combined vault slug segment embedded in dated log filenames.
const MAX_VAULT_SLUG_BYTES: usize = 48;

/// Canonical filename prefix for daily diagnostic log files.
pub const LOG_FILE_PREFIX: &str = "stratomicon_";

/// Canonical filename extension for daily diagnostic log files.
pub const LOG_FILE_SUFFIX: &str = ".log";

/// Closing delimiter line of the `@meta` diagnostic log header block.
pub const LOG_HEADER_END_BANNER: &str = "==================================";

/// Opening delimiter line of the `@meta` diagnostic log header block.
pub const LOG_HEADER_START_BANNER: &str = "=== STRATOMICON DIAGNOSTIC LOG ===";

/// Maximum permitted byte length of a single log event token.
pub const MAX_LOG_EVENT_BYTES: usize = 128;

/// Maximum permitted structured key-value fields per log entry.
pub const MAX_LOG_FIELD_COUNT: usize = 24;

/// Maximum permitted byte length of a single structured field value.
pub const MAX_LOG_FIELD_VALUE_BYTES: usize = 512;

/// Maximum number of retained local log files listed in one directory scan.
pub const MAX_LOG_FILES_LISTED: usize = 128;

/// Maximum permitted byte size of a single daily diagnostic log file (2 MiB).
pub const MAX_LOG_FILE_BYTES: usize = 2 * 1024 * 1024;

/// Maximum number of log lines retained in memory and on disk per daily file.
pub const MAX_LOG_LINES: usize = 5_000;

/// Maximum permitted byte length of a single free-form log message.
pub const MAX_LOG_MESSAGE_BYTES: usize = 1_024;

/// Maximum structured log entries accepted in one `plugin_log_batch` call.
pub const MAX_PLUGIN_LOG_BATCH_SIZE: usize = 32;

/// Maximum number of dynamic secrets retained simultaneously for redaction.
pub const MAX_REGISTERED_SECRETS: usize = 64;

/// Maximum retention age in UTC calendar days for local dated log files.
pub const MAX_RETAINED_LOG_DAYS: i64 = 7;

/// Maximum number of dated local log files retained per platform and vault stream.
pub const MAX_RETAINED_LOG_FILES: usize = 5;

/// Outcome returned when recording a bounded batch of plugin diagnostic log entries.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct LogBatchRecordResult {
    /// Number of entries dropped by filter thresholds, invalid payloads, or per-plugin rate limits.
    pub dropped_count: usize,
    /// Number of entries accepted and appended to the active diagnostic log stream.
    pub recorded_count: usize,
}

/// Incremental diagnostic log delta returned by cursor-based polling (`get_logs_since`).
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LogDeltaSnapshot {
    /// Active dated log filename (`stratomicon_<YYYY-MM-DD>_<platform>_<vault>.log`).
    pub active_file_name: String,
    /// Full local filesystem path to the active log file when disk persistence is configured.
    pub active_file_path: Option<String>,
    /// Current serialized byte size of the in-memory log buffer.
    pub buffer_bytes: usize,
    /// Total `[CRASH]` entries across all buffered lines.
    pub crash_count: usize,
    /// Total failed local log file write, flush, or directory operations in the active stream.
    pub disk_write_errors: u64,
    /// Total plugin log events dropped by per-plugin rate limits in the current stream.
    pub dropped_rate_limited_count: u64,
    /// True when diagnostic logging is currently enabled in `config.nom`.
    pub enabled: bool,
    /// Total `[ERROR]` and `[CRASH]` entries across all buffered lines.
    pub error_count: usize,
    /// Cursor sequence requested by the caller (`0` on full reset).
    pub from_seq: u64,
    /// Compact metadata banner summary for UI display.
    pub header_summary: String,
    /// True when plugin log messages are currently accepted.
    pub include_plugins: bool,
    /// Sanitized diagnostic detail for the most recent local log disk write failure, when present.
    pub last_write_error: Option<String>,
    /// Latest monotonic line sequence present in the active buffer (`0` when empty).
    pub latest_seq: u64,
    /// Appended diagnostic lines since `from_seq`, or the complete buffer when `reset` is true.
    pub lines: Vec<LogLineEntry>,
    /// Configured maximum byte cap for the active buffer and daily log file.
    pub max_file_bytes: usize,
    /// Configured maximum line cap for the active buffer and daily log file.
    pub max_lines: usize,
    /// Current session metadata written to the `@meta` header block.
    pub metadata: LogMetadata,
    /// Active configured minimum severity level.
    pub minimum_level: LogLevel,
    /// Sorted unique plugin IDs observed in buffered log entries.
    pub plugin_sources: Vec<String>,
    /// Total non-header entries evicted by rolling 20% buffer pruning in this session.
    pub pruned_count: u64,
    /// Per-plugin counts of rate-limited dropped events in this session.
    pub rate_limited_plugins: BTreeMap<String, u64>,
    /// True when the consumer must replace its local buffer with `lines` instead of appending.
    pub reset: bool,
    /// Monotonic counter incremented on every log append, clear, or config change.
    pub revision: u64,
    /// Total non-header entries across all buffered lines.
    pub total_entries: usize,
    /// Total `[WARN]` entries across all buffered lines.
    pub warning_count: usize,
}

/// Parsed content and summary counters of one retained local diagnostic log file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LogFileContent {
    /// Count of `[CRASH]` entries inside the loaded slice.
    pub crash_count: usize,
    /// Count of `[ERROR]` and `[CRASH]` entries inside the loaded slice.
    pub error_count: usize,
    /// Validated canonical filename (`stratomicon_<YYYY-MM-DD>_<platform>_<vault>.log`).
    pub file_name: String,
    /// Parsed structured lines loaded from the file (up to [`MAX_LOG_FILE_BYTES`] and [`MAX_LOG_LINES`]).
    pub lines: Vec<LogLineEntry>,
    /// Sorted unique plugin identifiers observed in the loaded file.
    pub plugin_sources: Vec<String>,
    /// Total on-disk file byte length.
    pub size_bytes: u64,
    /// Count of non-header entries inside the loaded slice.
    pub total_entries: usize,
    /// True when only the trailing [`MAX_LOG_FILE_BYTES`] bytes or [`MAX_LOG_LINES`] lines were read.
    pub truncated: bool,
    /// Count of `[WARN]` entries inside the loaded slice.
    pub warning_count: usize,
}

/// Descriptor for one retained local daily diagnostic log file on disk.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LogFileSummary {
    /// UTC calendar date parsed from the filename (`YYYY-MM-DD`).
    pub date_utc: String,
    /// Canonical filename (`stratomicon_<YYYY-MM-DD>_<platform>_<vault>.log`).
    pub file_name: String,
    /// True when this file corresponds to the currently active log stream file.
    pub is_active: bool,
    /// Platform slug parsed from the filename (`linux`, `windows`, `android`).
    pub platform: String,
    /// On-disk byte length of the log file.
    pub size_bytes: u64,
    /// Vault slug parsed from the filename (`app` or vault identifier slug).
    pub vault_slug: String,
}

/// Severity level for structured diagnostic log entries.
#[derive(Clone, Copy, Debug, Default, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum LogLevel {
    /// Ultra-granular interactive trace (e.g. window focus transitions) captured only when active.
    Trace,
    /// Fine-grained diagnostic detail for development and troubleshooting.
    Debug,
    /// Standard operational milestone (default threshold).
    #[default]
    Info,
    /// Recoverable anomaly, fallback, or validation warning.
    Warn,
    /// Operational failure, I/O error, or rejected action.
    Error,
    /// Unhandled crash or fatal boundary error (always recorded when logging is enabled).
    Crash,
}

impl LogLevel {
    /// Returns the canonical lowercase identifier for config and transport serialization.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Trace => "trace",
            Self::Debug => "debug",
            Self::Info => "info",
            Self::Warn => "warn",
            Self::Error => "error",
            Self::Crash => "crash",
        }
    }

    /// Parses a case-insensitive log level string.
    #[must_use]
    pub fn from_str_name(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if trimmed.eq_ignore_ascii_case("trace") {
            Some(Self::Trace)
        } else if trimmed.eq_ignore_ascii_case("debug") {
            Some(Self::Debug)
        } else if trimmed.eq_ignore_ascii_case("info") {
            Some(Self::Info)
        } else if trimmed.eq_ignore_ascii_case("warn") || trimmed.eq_ignore_ascii_case("warning") {
            Some(Self::Warn)
        } else if trimmed.eq_ignore_ascii_case("error") {
            Some(Self::Error)
        } else if trimmed.eq_ignore_ascii_case("crash") {
            Some(Self::Crash)
        } else {
            None
        }
    }

    /// Returns the uppercase label used in metadata headers and filter selectors.
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Trace => "TRACE",
            Self::Debug => "DEBUG",
            Self::Info => "INFO",
            Self::Warn => "WARN",
            Self::Error => "ERROR",
            Self::Crash => "CRASH",
        }
    }

    /// Returns the fixed 5-character right-padded label written inside `[LEVEL]` brackets.
    #[must_use]
    pub const fn padded_label(self) -> &'static str {
        match self {
            Self::Trace => "TRACE",
            Self::Debug => "DEBUG",
            Self::Info => "INFO ",
            Self::Warn => "WARN ",
            Self::Error => "ERROR",
            Self::Crash => "CRASH",
        }
    }

    /// Returns the ascending numeric severity rank (`0..=5`).
    #[must_use]
    pub const fn rank(self) -> u8 {
        match self {
            Self::Trace => 0,
            Self::Debug => 1,
            Self::Info => 2,
            Self::Warn => 3,
            Self::Error => 4,
            Self::Crash => 5,
        }
    }
}

/// One pre-classified structured diagnostic log line included in snapshots and deltas.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LogLineEntry {
    /// Sanitized event token (`<domain>.<action>`), when present.
    pub event: Option<String>,
    /// Sanitized structured `key=value` fields extracted from the payload.
    pub fields: BTreeMap<String, String>,
    /// True when this line belongs to the `@meta` diagnostic session header block.
    pub is_header: bool,
    /// Parsed severity level of this line, when present.
    pub level: Option<LogLevel>,
    /// Sanitized free-form message payload (`message="..."`), when present.
    pub message: Option<String>,
    /// Monotonic per-stream line sequence number (`>= 1` for buffered lines).
    pub seq: u64,
    /// Canonical source label (`CORE`, `PLUGIN:pdf`, ...), when present.
    pub source_label: Option<String>,
    /// Exact single-line formatted diagnostic text.
    pub text: String,
    /// UTC ISO-8601 timestamp prefix of this line, when present.
    pub timestamp_utc: Option<String>,
}

/// Session and environment metadata written to the `@meta` diagnostic log header.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LogMetadata {
    /// Semantic core version string.
    pub app_version: String,
    /// True when plugin log emission is enabled.
    pub include_plugins: bool,
    /// Active minimum non-crash severity threshold.
    pub minimum_level: LogLevel,
    /// Target operating system slug (`linux`, `windows`, `android`).
    pub platform: String,
    /// Active core runtime mode (`local_vault`, ...).
    pub runtime_mode: String,
    /// Short unique session identifier distinguishing restarts within one daily log file.
    pub session_id: String,
    /// UTC ISO-8601 session start timestamp.
    pub session_start_utc: String,
    /// Sanitized active vault identifier slug.
    pub vault_id: String,
}

/// Complete diagnostic log snapshot exposed through `CoreApi` for the `app-log` Core plugin.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LogSnapshot {
    /// Active dated log filename (`stratomicon_<YYYY-MM-DD>_<platform>_<vault>.log`).
    pub active_file_name: String,
    /// Full local filesystem path to the active log file when disk persistence is configured.
    pub active_file_path: Option<String>,
    /// Current serialized byte size of the in-memory log buffer.
    pub buffer_bytes: usize,
    /// Total `[CRASH]` entries across all buffered lines.
    pub crash_count: usize,
    /// Total failed local log file write, flush, or directory operations in the active stream.
    pub disk_write_errors: u64,
    /// Total plugin log events dropped by per-plugin rate limits in the current stream.
    pub dropped_rate_limited_count: u64,
    /// True when diagnostic logging is currently enabled in `config.nom`.
    pub enabled: bool,
    /// Total `[ERROR]` and `[CRASH]` entries across all buffered lines.
    pub error_count: usize,
    /// Compact metadata banner summary for UI display.
    pub header_summary: String,
    /// True when plugin log messages are currently accepted.
    pub include_plugins: bool,
    /// Sanitized diagnostic detail for the most recent local log disk write failure, when present.
    pub last_write_error: Option<String>,
    /// Latest monotonic line sequence present in the active buffer (`0` when empty).
    pub latest_seq: u64,
    /// Ordered buffered diagnostic lines including `@meta` headers.
    pub lines: Vec<LogLineEntry>,
    /// Configured maximum byte cap for the active buffer and daily log file.
    pub max_file_bytes: usize,
    /// Configured maximum line cap for the active buffer and daily log file.
    pub max_lines: usize,
    /// Current session metadata written to the `@meta` header block.
    pub metadata: LogMetadata,
    /// Active configured minimum severity level.
    pub minimum_level: LogLevel,
    /// Sorted unique plugin IDs observed in buffered log entries.
    pub plugin_sources: Vec<String>,
    /// Total non-header entries evicted by rolling 20% buffer pruning in this session.
    pub pruned_count: u64,
    /// Per-plugin counts of rate-limited dropped events in this session.
    pub rate_limited_plugins: BTreeMap<String, u64>,
    /// Monotonic counter incremented on every log append, clear, or config change.
    pub revision: u64,
    /// Total non-header entries across all buffered lines.
    pub total_entries: usize,
    /// Total `[WARN]` entries across all buffered lines.
    pub warning_count: usize,
}

/// Origin of a structured diagnostic log entry distinguishing core subsystems from verified plugins.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum LogSource {
    /// First-party Stratomicon subsystem (`CORE`, `NOM`, `INDEX`, ...).
    CoreSubsystem(LogSubsystem),
    /// Verified plugin identifier emitted under `PLUGIN:<plugin_id>`.
    Plugin(String),
}

impl LogSource {
    /// Returns the unpadded canonical source token (`CORE`, `PLUGIN:pdf`, ...).
    #[must_use]
    pub fn canonical_label(&self) -> String {
        match self {
            Self::CoreSubsystem(subsystem) => subsystem.canonical_label().to_owned(),
            Self::Plugin(plugin_id) => format!("PLUGIN:{plugin_id}"),
        }
    }

    /// Returns the bracket-padded source token aligning core subsystems to 9 characters.
    #[must_use]
    pub fn padded_label(&self) -> String {
        match self {
            Self::CoreSubsystem(subsystem) => subsystem.padded_label().to_owned(),
            Self::Plugin(plugin_id) => format!("PLUGIN:{plugin_id}"),
        }
    }
}

/// Canonical Stratomicon core architectural subsystem tag.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum LogSubsystem {
    /// Core facade, config, and runtime lifecycle.
    Core,
    /// Disposable `SQLite` index and search engine.
    Index,
    /// Model Context Protocol server and tool calls.
    Mcp,
    /// `.nom` lexical scanning, parsing, and serialization.
    Nom,
    /// Plugin discovery, whitelist verification, and WASM sandbox.
    Plugin,
    /// Synchronization contracts and `WebDAV` transport.
    Sync,
    /// Tauri IPC, HTTP API, and protocol bridges.
    Transport,
    /// Shell UI and user-initiated view events.
    Ui,
}

impl LogSubsystem {
    /// Returns the unpadded uppercase subsystem token.
    #[must_use]
    pub const fn canonical_label(self) -> &'static str {
        match self {
            Self::Core => "CORE",
            Self::Index => "INDEX",
            Self::Mcp => "MCP",
            Self::Nom => "NOM",
            Self::Plugin => "PLUGIN",
            Self::Sync => "SYNC",
            Self::Transport => "TRANSPORT",
            Self::Ui => "UI",
        }
    }

    /// Parses a case-insensitive subsystem identifier string.
    #[must_use]
    pub fn from_str_name(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        if trimmed.eq_ignore_ascii_case("core") {
            Some(Self::Core)
        } else if trimmed.eq_ignore_ascii_case("index") {
            Some(Self::Index)
        } else if trimmed.eq_ignore_ascii_case("mcp") {
            Some(Self::Mcp)
        } else if trimmed.eq_ignore_ascii_case("nom") {
            Some(Self::Nom)
        } else if trimmed.eq_ignore_ascii_case("plugin") {
            Some(Self::Plugin)
        } else if trimmed.eq_ignore_ascii_case("sync") {
            Some(Self::Sync)
        } else if trimmed.eq_ignore_ascii_case("transport") {
            Some(Self::Transport)
        } else if trimmed.eq_ignore_ascii_case("ui") {
            Some(Self::Ui)
        } else {
            None
        }
    }

    /// Returns the fixed 9-character right-padded label written inside `[SOURCE]` brackets.
    #[must_use]
    pub const fn padded_label(self) -> &'static str {
        match self {
            Self::Core => "CORE     ",
            Self::Index => "INDEX    ",
            Self::Mcp => "MCP      ",
            Self::Nom => "NOM      ",
            Self::Plugin => "PLUGIN   ",
            Self::Sync => "SYNC     ",
            Self::Transport => "TRANSPORT",
            Self::Ui => "UI       ",
        }
    }
}

/// One validated diagnostic log item submitted inside a [`crate::CoreApi::plugin_log_batch`] call.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PluginLogBatchEntry {
    /// Event token (`<domain>.<action>`).
    pub event: String,
    /// Structured stringified key-value fields.
    pub fields: BTreeMap<String, String>,
    /// Requested severity level (downgraded from `Crash` to `Error` for external plugins).
    pub level: LogLevel,
    /// Optional free-form message string.
    pub message: Option<String>,
}

/// Compact zero-allocation counters describing the active [`super::LogStore`] buffer.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct LogSummaryCounts {
    /// Count of `[CRASH]` entries.
    pub crash_count: usize,
    /// Count of `[ERROR]` and `[CRASH]` entries.
    pub error_count: usize,
    /// Monotonic log revision counter.
    pub revision: u64,
    /// Count of non-header diagnostic entries.
    pub total_entries: usize,
    /// Count of `[WARN]` entries.
    pub warning_count: usize,
}

/// Optional core runtime context attached to `session.start` entries when logging activates.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct SessionStartContext {
    /// Number of currently active loaded plugins.
    pub active_plugins: usize,
    /// Active vault index health status when a vault is open.
    pub index_status: Option<&'static str>,
    /// Current monotonic vault lifecycle epoch.
    pub vault_epoch: u64,
    /// True when a vault is currently open.
    pub vault_open: bool,
}

/// Zero-allocation counter contribution computed for one buffered diagnostic log line.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct LineCountDelta {
    pub(super) crashes: usize,
    pub(super) errors: usize,
    pub(super) total: usize,
    pub(super) warnings: usize,
}

/// Outcome of checking one plugin emission against the per-plugin 1-second rate limiter.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum RateLimitOutcome {
    /// Event is within the plugin's per-second budget.
    Allowed,
    /// Event was dropped after an earlier warning already fired in the same UTC second.
    Dropped,
    /// First event dropped in the current UTC second (triggers one coalesced warning).
    FirstDroppedInWindow,
}

/// Bounded per-plugin 1-second fixed-window rate limiter preventing infinite plugin log-spam loops.
#[derive(Clone, Debug, Default)]
pub(super) struct PluginRateLimiter {
    dropped_by_plugin: BTreeMap<String, u64>,
    total_dropped: u64,
    windows: BTreeMap<String, PluginRateWindow>,
}

impl PluginRateLimiter {
    /// Checks `plugin_id`'s budget in `current_second`, recording drops deterministically.
    pub(super) fn allow_event(&mut self, plugin_id: &str, current_second: i64) -> RateLimitOutcome {
        if let Some(window) = self.windows.get_mut(plugin_id) {
            if window.window_second == current_second {
                if window.count >= MAX_PLUGIN_LOG_EVENTS_PER_SECOND {
                    let first_drop = !window.warned_in_window;
                    window.warned_in_window = true;
                    self.record_drop(plugin_id);
                    return if first_drop {
                        RateLimitOutcome::FirstDroppedInWindow
                    } else {
                        RateLimitOutcome::Dropped
                    };
                }
                window.count += 1;
                return RateLimitOutcome::Allowed;
            }
            window.window_second = current_second;
            window.count = 1;
            window.warned_in_window = false;
            return RateLimitOutcome::Allowed;
        }

        if self.windows.len() >= MAX_TRACKED_PLUGIN_RATE_BUCKETS {
            self.windows
                .retain(|_, window| window.window_second == current_second);
            if self.windows.len() >= MAX_TRACKED_PLUGIN_RATE_BUCKETS {
                let _ = self.windows.pop_first();
            }
        }
        self.windows.insert(
            plugin_id.to_owned(),
            PluginRateWindow {
                count: 1,
                warned_in_window: false,
                window_second: current_second,
            },
        );
        RateLimitOutcome::Allowed
    }

    /// Clears all tracked per-plugin rate-limit windows and drop statistics.
    pub(super) fn clear(&mut self) {
        self.windows.clear();
        self.dropped_by_plugin.clear();
        self.total_dropped = 0;
    }

    /// Returns a cloned map of per-plugin dropped event counts in this stream.
    #[must_use]
    pub(super) fn dropped_by_plugin(&self) -> BTreeMap<String, u64> {
        self.dropped_by_plugin.clone()
    }

    /// Returns total rate-limited plugin log events dropped in this stream.
    #[must_use]
    pub(super) const fn total_dropped(&self) -> u64 {
        self.total_dropped
    }

    fn record_drop(&mut self, plugin_id: &str) {
        self.total_dropped = self.total_dropped.saturating_add(1);
        if let Some(counter) = self.dropped_by_plugin.get_mut(plugin_id) {
            *counter = counter.saturating_add(1);
            return;
        }
        if self.dropped_by_plugin.len() >= MAX_TRACKED_PLUGIN_RATE_BUCKETS {
            let _ = self.dropped_by_plugin.pop_first();
        }
        self.dropped_by_plugin.insert(plugin_id.to_owned(), 1);
    }
}

/// Single plugin's 1-second emission counter window.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct PluginRateWindow {
    count: usize,
    warned_in_window: bool,
    window_second: i64,
}

/// Returns true when `line` belongs to the `@meta` header block.
#[must_use]
pub(super) fn is_header_line(line: &str) -> bool {
    line.starts_with("===") || line.starts_with("@meta ")
}

/// Classifies one pre-parsed [`LogLineEntry`] into entry, warning, error, and crash deltas.
#[must_use]
pub(super) const fn classify_entry_counts(entry: &LogLineEntry) -> LineCountDelta {
    if entry.is_header {
        return LineCountDelta {
            crashes: 0,
            errors: 0,
            total: 0,
            warnings: 0,
        };
    }

    let (warnings, errors, crashes) = match entry.level {
        Some(LogLevel::Warn) => (1, 0, 0),
        Some(LogLevel::Error) => (0, 1, 0),
        Some(LogLevel::Crash) => (0, 1, 1),
        Some(LogLevel::Trace | LogLevel::Debug | LogLevel::Info) | None => (0, 0, 0),
    };

    LineCountDelta {
        crashes,
        errors,
        total: 1,
        warnings,
    }
}

/// Updates aggregate entry counters and observed plugin IDs for one parsed [`LogLineEntry`].
pub(super) fn count_parsed_entry(
    entry: &LogLineEntry,
    total_entries: &mut usize,
    warning_count: &mut usize,
    error_count: &mut usize,
    crash_count: &mut usize,
    plugin_set: &mut BTreeSet<String>,
) {
    let delta = classify_entry_counts(entry);
    *total_entries = total_entries.saturating_add(delta.total);
    *warning_count = warning_count.saturating_add(delta.warnings);
    *error_count = error_count.saturating_add(delta.errors);
    *crash_count = crash_count.saturating_add(delta.crashes);
    if let Some(source) = entry.source_label.as_deref() {
        if let Some(plugin_id) = source.strip_prefix("PLUGIN:") {
            if !plugin_id.is_empty() {
                plugin_set.insert(plugin_id.to_owned());
            }
        }
    }
}

/// Returns the canonical lowercase target OS slug (`linux`, `windows`, or `android`).
pub(super) const fn current_platform_slug() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "android") {
        "android"
    } else {
        "linux"
    }
}

/// Extracts a safe lowercase vault identifier slug from `vault_path` and optional stable `vault_id`.
///
/// When `vault_id` is supplied alongside `vault_path`, appends a bounded suffix from `vault_id`
/// so two vaults sharing the same folder name never collide in the same log filename.
pub(super) fn derive_vault_slug(vault_path: Option<&str>, vault_id: Option<&str>) -> String {
    let Some(raw) = vault_path else {
        return "app".to_owned();
    };
    let trimmed = raw.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return "app".to_owned();
    }
    let last_segment = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
    let base_slug = sanitize_slug_token(last_segment, "app", MAX_VAULT_SLUG_BYTES);
    let Some(raw_id) = vault_id.map(str::trim).filter(|id| !id.is_empty()) else {
        return base_slug;
    };
    let safe_id = sanitize_slug_token(raw_id, "", 12);
    if safe_id.is_empty() {
        return base_slug;
    }
    let suffix = &safe_id[..safe_id.len().min(6)];
    let max_base = MAX_VAULT_SLUG_BYTES.saturating_sub(suffix.len() + 1);
    let truncated_base = base_slug
        .get(..base_slug.len().min(max_base))
        .unwrap_or(&base_slug)
        .trim_end_matches('-');
    if truncated_base.is_empty() {
        format!("vault-{suffix}")
    } else {
        format!("{truncated_base}-{suffix}")
    }
}

/// Computes uniform UTC epoch seconds for rate-limiting window checks.
pub(super) fn utc_timestamp_seconds(timestamp: &UtcTimestamp) -> i64 {
    let day_seconds = timestamp.days_since_epoch().saturating_mul(SECONDS_PER_DAY);
    let time_seconds = i64::from(timestamp.hour) * 3_600
        + i64::from(timestamp.minute) * 60
        + i64::from(timestamp.second);
    day_seconds.saturating_add(time_seconds)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_level_and_subsystem_round_trip_all_variants() {
        let levels = [
            ("trace", LogLevel::Trace),
            ("TRACE", LogLevel::Trace),
            ("debug", LogLevel::Debug),
            ("INFO", LogLevel::Info),
            ("warn", LogLevel::Warn),
            ("warning", LogLevel::Warn),
            ("ERROR", LogLevel::Error),
            ("crash", LogLevel::Crash),
        ];
        for (raw, expected) in levels {
            assert_eq!(LogLevel::from_str_name(raw), Some(expected), "level {raw}");
        }
        assert!(LogLevel::Trace.rank() < LogLevel::Debug.rank());
        assert!(LogLevel::Debug.rank() < LogLevel::Info.rank());
        assert!(LogLevel::Info.rank() < LogLevel::Warn.rank());
        assert!(LogLevel::Warn.rank() < LogLevel::Error.rank());
        assert!(LogLevel::Error.rank() < LogLevel::Crash.rank());
        assert_eq!(LogLevel::Trace.padded_label(), "TRACE");
        assert_eq!(LogLevel::from_str_name("unknown"), None);

        let subsystems = [
            ("core", LogSubsystem::Core),
            ("index", LogSubsystem::Index),
            ("mcp", LogSubsystem::Mcp),
            ("nom", LogSubsystem::Nom),
            ("plugin", LogSubsystem::Plugin),
            ("sync", LogSubsystem::Sync),
            ("transport", LogSubsystem::Transport),
            ("ui", LogSubsystem::Ui),
        ];
        for (raw, expected) in subsystems {
            assert_eq!(
                LogSubsystem::from_str_name(raw),
                Some(expected),
                "subsystem {raw}"
            );
        }
        assert_eq!(LogSubsystem::from_str_name("bogus"), None);
    }

    #[test]
    fn derive_vault_slug_disambiguates_identical_folder_names_with_vault_id() {
        assert_eq!(derive_vault_slug(None, None), "app");
        assert_eq!(derive_vault_slug(Some("/tmp/notes"), None), "notes");
        let work_slug = derive_vault_slug(Some("/work/notes"), Some("4wElC0mE1a"));
        let personal_slug = derive_vault_slug(Some("/personal/notes"), Some("9xYzAbCdEf"));
        assert_ne!(work_slug, personal_slug);
        assert!(work_slug.starts_with("notes-"));
        assert!(personal_slug.starts_with("notes-"));
        assert!(work_slug.len() <= MAX_VAULT_SLUG_BYTES);
    }
}
