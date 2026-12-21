// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure structured diagnostic logging constants, severity/subsystem enums, rate-limiting
//! primitives, and snapshot DTOs.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::{sanitize_slug_token, UtcTimestamp, SECONDS_PER_DAY};

/// Maximum diagnostic log events accepted per plugin per UTC second (`strat-logging-spec-0.1.0.md`).
pub(crate) const MAX_PLUGIN_LOG_EVENTS_PER_SECOND: usize = 128;

/// Maximum distinct plugin rate-limiter buckets tracked simultaneously in memory.
const MAX_TRACKED_PLUGIN_RATE_BUCKETS: usize = 128;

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

/// Maximum permitted byte size of a single daily diagnostic log file (2 MiB).
pub const MAX_LOG_FILE_BYTES: usize = 2 * 1024 * 1024;

/// Maximum number of log lines retained in memory and on disk per daily file.
pub const MAX_LOG_LINES: usize = 5_000;

/// Maximum permitted byte length of a single free-form log message.
pub const MAX_LOG_MESSAGE_BYTES: usize = 1_024;

/// Maximum number of dynamic secrets retained simultaneously for redaction.
pub const MAX_REGISTERED_SECRETS: usize = 64;

/// Maximum retention age in UTC calendar days for local dated log files.
pub const MAX_RETAINED_LOG_DAYS: i64 = 7;

/// Maximum number of dated local log files retained per platform and vault stream.
pub const MAX_RETAINED_LOG_FILES: usize = 5;

/// Severity level for structured diagnostic log entries.
#[derive(Clone, Copy, Debug, Default, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum LogLevel {
    /// Fine-grained diagnostic trace for development and deep troubleshooting.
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
        if trimmed.eq_ignore_ascii_case("debug") {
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
            Self::Debug => "DEBUG",
            Self::Info => "INFO ",
            Self::Warn => "WARN ",
            Self::Error => "ERROR",
            Self::Crash => "CRASH",
        }
    }

    /// Returns the ascending numeric severity rank (`0..=4`).
    #[must_use]
    pub const fn rank(self) -> u8 {
        match self {
            Self::Debug => 0,
            Self::Info => 1,
            Self::Warn => 2,
            Self::Error => 3,
            Self::Crash => 4,
        }
    }
}

/// One pre-classified diagnostic log line included in [`LogSnapshot`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LogLineEntry {
    /// True when this line belongs to the `@meta` diagnostic session header block.
    pub is_header: bool,
    /// Parsed severity level of this line, when present.
    pub level: Option<LogLevel>,
    /// Canonical source label (`CORE`, `PLUGIN:pdf`, ...), when present.
    pub source_label: Option<String>,
    /// Exact single-line formatted diagnostic text.
    pub text: String,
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
    /// True when diagnostic logging is currently enabled in `config.nom`.
    pub enabled: bool,
    /// Total `[ERROR]` and `[CRASH]` entries across all buffered lines.
    pub error_count: usize,
    /// Compact metadata banner summary for UI display.
    pub header_summary: String,
    /// True when plugin log messages are currently accepted.
    pub include_plugins: bool,
    /// Ordered buffered diagnostic lines including `@meta` headers.
    pub lines: Vec<LogLineEntry>,
    /// Current session metadata written to the `@meta` header block.
    pub metadata: LogMetadata,
    /// Active configured minimum severity level.
    pub minimum_level: LogLevel,
    /// Sorted unique plugin IDs observed in buffered log entries.
    pub plugin_sources: Vec<String>,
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

/// Compact zero-allocation counters describing the active [`super::LogStore`] buffer.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct LogSummaryCounts {
    /// Count of `[ERROR]` and `[CRASH]` entries.
    pub error_count: usize,
    /// Monotonic log revision counter.
    pub revision: u64,
    /// Count of non-header diagnostic entries.
    pub total_entries: usize,
    /// Count of `[WARN]` entries.
    pub warning_count: usize,
}

/// Zero-allocation counter contribution computed for one buffered diagnostic log line.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct LineCountDelta {
    pub(super) errors: usize,
    pub(super) total: usize,
    pub(super) warnings: usize,
}

/// Bounded per-plugin 1-second fixed-window rate limiter preventing infinite plugin log-spam loops.
#[derive(Clone, Debug, Default)]
pub(super) struct PluginRateLimiter {
    windows: BTreeMap<String, PluginRateWindow>,
}

impl PluginRateLimiter {
    /// Returns true and increments the bucket when `plugin_id` has remaining budget in `current_second`.
    pub(super) fn allow_event(&mut self, plugin_id: &str, current_second: i64) -> bool {
        if let Some(window) = self.windows.get_mut(plugin_id) {
            if window.window_second == current_second {
                if window.count >= MAX_PLUGIN_LOG_EVENTS_PER_SECOND {
                    return false;
                }
                window.count += 1;
                return true;
            }
            window.window_second = current_second;
            window.count = 1;
            return true;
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
                window_second: current_second,
            },
        );
        true
    }

    /// Clears all tracked per-plugin rate-limit windows.
    pub(super) fn clear(&mut self) {
        self.windows.clear();
    }
}

/// Single plugin's 1-second emission counter window.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct PluginRateWindow {
    count: usize,
    window_second: i64,
}

/// Returns true when `line` belongs to the `@meta` header block.
#[must_use]
pub(super) fn is_header_line(line: &str) -> bool {
    line.starts_with("===") || line.starts_with("@meta ")
}

/// Classifies one formatted diagnostic line into entry, warning, and error counter deltas.
pub(super) fn classify_line_counts(line: &str) -> LineCountDelta {
    if is_header_line(line) {
        return LineCountDelta {
            errors: 0,
            total: 0,
            warnings: 0,
        };
    }

    let (warnings, errors) = match parse_line_level(line) {
        Some(LogLevel::Warn) => (1, 0),
        Some(LogLevel::Error | LogLevel::Crash) => (0, 1),
        Some(LogLevel::Debug | LogLevel::Info) | None => (0, 0),
    };

    LineCountDelta {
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
    plugin_set: &mut BTreeSet<String>,
) {
    if entry.is_header {
        return;
    }
    *total_entries = total_entries.saturating_add(1);
    match entry.level {
        Some(LogLevel::Warn) => *warning_count = warning_count.saturating_add(1),
        Some(LogLevel::Error | LogLevel::Crash) => *error_count = error_count.saturating_add(1),
        Some(LogLevel::Debug | LogLevel::Info) | None => {}
    }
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

/// Extracts a safe lowercase vault identifier slug from the last segment of `vault_path`.
pub(super) fn derive_vault_slug(vault_path: Option<&str>) -> String {
    let Some(raw) = vault_path else {
        return "app".to_owned();
    };
    let trimmed = raw.trim().trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        return "app".to_owned();
    }
    let last_segment = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed);
    sanitize_slug_token(last_segment, "app", 48)
}

/// Extracts the parsed [`LogLevel`] from the first `[LEVEL]` bracket token of a log line.
pub(super) fn parse_line_level(line: &str) -> Option<LogLevel> {
    line.split_once('[')
        .and_then(|(_, remainder)| remainder.split_once(']'))
        .and_then(|(token, _)| LogLevel::from_str_name(token))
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
}
