// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs and bounded JSON field normalization for structured diagnostic logging.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value as JsonValue;
use stratomicon_core::{
    LogBatchRecordResult, LogDeltaSnapshot, LogFileContent, LogFileSummary, LogLevel, LogLineEntry,
    LogMetadata, LogSnapshot, MAX_LOG_FIELD_COUNT,
};

/// Maximum UTF-8 byte length accepted for a single normalized log field key.
pub const MAX_LOG_FIELD_KEY_BYTES: usize = 64;

/// Serializable outcome returned when emitting a bounded batch of plugin diagnostic log entries.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogBatchRecordResponseDto {
    /// Number of entries dropped by filter thresholds, overflow caps, or rate limits.
    pub dropped_count: usize,
    /// Number of entries accepted and recorded into the active log stream.
    pub recorded_count: usize,
}

impl From<LogBatchRecordResult> for LogBatchRecordResponseDto {
    fn from(result: LogBatchRecordResult) -> Self {
        Self {
            dropped_count: result.dropped_count,
            recorded_count: result.recorded_count,
        }
    }
}

/// Serializable incremental diagnostic log delta DTO transferred across IPC and HTTP.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogDeltaSnapshotDto {
    /// Active dated log filename (`stratomicon_<YYYY-MM-DD>_<platform>_<vault>.log`).
    pub active_file_name: String,
    /// Active on-disk log path when file persistence is active.
    pub active_file_path: Option<String>,
    /// Current serialized byte size of the in-memory log buffer.
    pub buffer_bytes: usize,
    /// Total `[CRASH]` entries across all buffered lines.
    pub crash_count: usize,
    /// Total failed local log disk write, flush, or directory operations in the active stream.
    pub disk_write_errors: u64,
    /// Total plugin log events dropped by per-plugin rate limits in the current stream.
    pub dropped_rate_limited_count: u64,
    /// True when diagnostic logging is currently enabled in `config.nom`.
    pub enabled: bool,
    /// Total `[ERROR]` and `[CRASH]` entries across all buffered lines.
    pub error_count: usize,
    /// Cursor sequence requested by the caller (`0` on full reset).
    pub from_seq: u64,
    /// Compact metadata banner summary string.
    pub header_summary: String,
    /// True when plugin log messages are currently accepted.
    pub include_plugins: bool,
    /// Sanitized detail for the most recent local log disk write failure, when present.
    pub last_write_error: Option<String>,
    /// Latest monotonic line sequence present in the active buffer (`0` when empty).
    pub latest_seq: u64,
    /// Appended diagnostic lines since `from_seq`, or the full buffer when `reset` is true.
    pub lines: Vec<LogLineEntryDto>,
    /// Configured maximum byte cap for the active buffer and daily log file.
    pub max_file_bytes: usize,
    /// Configured maximum line cap for the active buffer and daily log file.
    pub max_lines: usize,
    /// Current session metadata written to the `@meta` header block.
    pub metadata: LogMetadataDto,
    /// Active minimum severity threshold.
    pub minimum_level: &'static str,
    /// Sorted unique plugin IDs observed in buffered log entries.
    pub plugin_sources: Vec<String>,
    /// Total non-header entries evicted by rolling 20% buffer pruning in this session.
    pub pruned_count: u64,
    /// Per-plugin counts of rate-limited dropped events in this session.
    pub rate_limited_plugins: BTreeMap<String, u64>,
    /// True when the consumer must replace its local buffer with `lines` instead of appending.
    pub reset: bool,
    /// Monotonic revision counter bumped on log updates.
    pub revision: u64,
    /// Total non-header entries across all buffered lines.
    pub total_entries: usize,
    /// Total `[WARN]` entries across all buffered lines.
    pub warning_count: usize,
}

impl From<LogDeltaSnapshot> for LogDeltaSnapshotDto {
    fn from(delta: LogDeltaSnapshot) -> Self {
        Self {
            active_file_name: delta.active_file_name,
            active_file_path: delta.active_file_path,
            buffer_bytes: delta.buffer_bytes,
            crash_count: delta.crash_count,
            disk_write_errors: delta.disk_write_errors,
            dropped_rate_limited_count: delta.dropped_rate_limited_count,
            enabled: delta.enabled,
            error_count: delta.error_count,
            from_seq: delta.from_seq,
            header_summary: delta.header_summary,
            include_plugins: delta.include_plugins,
            last_write_error: delta.last_write_error,
            latest_seq: delta.latest_seq,
            lines: delta.lines.into_iter().map(LogLineEntryDto::from).collect(),
            max_file_bytes: delta.max_file_bytes,
            max_lines: delta.max_lines,
            metadata: LogMetadataDto::from(delta.metadata),
            minimum_level: delta.minimum_level.as_str(),
            plugin_sources: delta.plugin_sources,
            pruned_count: delta.pruned_count,
            rate_limited_plugins: delta.rate_limited_plugins,
            reset: delta.reset,
            revision: delta.revision,
            total_entries: delta.total_entries,
            warning_count: delta.warning_count,
        }
    }
}

/// Serializable parsed content and counters for one retained local diagnostic log file.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogFileContentDto {
    /// Count of `[CRASH]` entries inside the loaded slice.
    pub crash_count: usize,
    /// Count of `[ERROR]` and `[CRASH]` entries inside the loaded slice.
    pub error_count: usize,
    /// Validated canonical filename (`stratomicon_<YYYY-MM-DD>_<platform>_<vault>.log`).
    pub file_name: String,
    /// Parsed structured lines loaded from the file.
    pub lines: Vec<LogLineEntryDto>,
    /// Sorted unique plugin IDs observed in the loaded file.
    pub plugin_sources: Vec<String>,
    /// Total on-disk file byte length.
    pub size_bytes: u64,
    /// Count of non-header entries inside the loaded slice.
    pub total_entries: usize,
    /// True when only the trailing byte window was loaded.
    pub truncated: bool,
    /// Count of `[WARN]` entries inside the loaded slice.
    pub warning_count: usize,
}

impl From<LogFileContent> for LogFileContentDto {
    fn from(content: LogFileContent) -> Self {
        Self {
            crash_count: content.crash_count,
            error_count: content.error_count,
            file_name: content.file_name,
            lines: content
                .lines
                .into_iter()
                .map(LogLineEntryDto::from)
                .collect(),
            plugin_sources: content.plugin_sources,
            size_bytes: content.size_bytes,
            total_entries: content.total_entries,
            truncated: content.truncated,
            warning_count: content.warning_count,
        }
    }
}

/// Serializable summary of one retained local daily diagnostic log file on disk.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogFileSummaryDto {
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

impl From<LogFileSummary> for LogFileSummaryDto {
    fn from(summary: LogFileSummary) -> Self {
        Self {
            date_utc: summary.date_utc,
            file_name: summary.file_name,
            is_active: summary.is_active,
            platform: summary.platform,
            size_bytes: summary.size_bytes,
            vault_slug: summary.vault_slug,
        }
    }
}

/// Serializable single diagnostic log line DTO transferred across IPC and HTTP.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogLineEntryDto {
    /// Sanitized event token (`<domain>.<action>`), when present.
    pub event: Option<String>,
    /// Sanitized structured `key=value` fields extracted from the payload.
    pub fields: BTreeMap<String, String>,
    /// True when this line belongs to the `@meta` diagnostic header block.
    pub is_header: bool,
    /// Parsed lowercase severity level (`trace`, `debug`, `info`, `warn`, `error`, `crash`), when present.
    pub level: Option<&'static str>,
    /// Sanitized free-form message payload, when present.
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

impl From<LogLineEntry> for LogLineEntryDto {
    fn from(entry: LogLineEntry) -> Self {
        Self {
            event: entry.event,
            fields: entry.fields,
            is_header: entry.is_header,
            level: entry.level.map(LogLevel::as_str),
            message: entry.message,
            seq: entry.seq,
            source_label: entry.source_label,
            text: entry.text,
            timestamp_utc: entry.timestamp_utc,
        }
    }
}

/// Serializable diagnostic log session metadata DTO.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogMetadataDto {
    /// Semantic core version string.
    pub app_version: String,
    /// True when plugin log messages are currently accepted.
    pub include_plugins: bool,
    /// Active minimum severity threshold.
    pub minimum_level: &'static str,
    /// Target platform slug (`linux`, `windows`, `android`).
    pub platform: String,
    /// Active core runtime mode (`local_vault`, ...).
    pub runtime_mode: String,
    /// Short unique session identifier written to `@meta`.
    pub session_id: String,
    /// UTC ISO-8601 session start timestamp.
    pub session_start_utc: String,
    /// Sanitized active vault identifier slug.
    pub vault_id: String,
}

impl From<LogMetadata> for LogMetadataDto {
    fn from(metadata: LogMetadata) -> Self {
        Self {
            app_version: metadata.app_version,
            include_plugins: metadata.include_plugins,
            minimum_level: metadata.minimum_level.as_str(),
            platform: metadata.platform,
            runtime_mode: metadata.runtime_mode,
            session_id: metadata.session_id,
            session_start_utc: metadata.session_start_utc,
            vault_id: metadata.vault_id,
        }
    }
}

/// Serializable outcome returned when emitting a diagnostic log entry across IPC or HTTP.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogRecordResponseDto {
    /// True when active logging configuration recorded the entry.
    pub recorded: bool,
}

/// Complete diagnostic log snapshot DTO returned to host UI and `app-log` Core plugin.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogSnapshotDto {
    /// Active dated log filename (`stratomicon_<YYYY-MM-DD>_<platform>_<vault>.log`).
    pub active_file_name: String,
    /// Active on-disk log path when file persistence is active.
    pub active_file_path: Option<String>,
    /// Current serialized byte size of the in-memory log buffer.
    pub buffer_bytes: usize,
    /// Total `[CRASH]` entries across all buffered lines.
    pub crash_count: usize,
    /// Total failed local log disk write, flush, or directory operations in the active stream.
    pub disk_write_errors: u64,
    /// Total plugin log events dropped by per-plugin rate limits in the current stream.
    pub dropped_rate_limited_count: u64,
    /// True when diagnostic logging is currently enabled in `config.nom`.
    pub enabled: bool,
    /// Total `[ERROR]` and `[CRASH]` entries across all buffered lines.
    pub error_count: usize,
    /// Compact metadata banner summary string.
    pub header_summary: String,
    /// True when plugin log messages are currently accepted.
    pub include_plugins: bool,
    /// Sanitized detail for the most recent local log disk write failure, when present.
    pub last_write_error: Option<String>,
    /// Latest monotonic line sequence present in the active buffer (`0` when empty).
    pub latest_seq: u64,
    /// Ordered buffered diagnostic lines.
    pub lines: Vec<LogLineEntryDto>,
    /// Configured maximum byte cap for the active buffer and daily log file.
    pub max_file_bytes: usize,
    /// Configured maximum line cap for the active buffer and daily log file.
    pub max_lines: usize,
    /// Current session metadata written to the `@meta` header block.
    pub metadata: LogMetadataDto,
    /// Active minimum severity threshold.
    pub minimum_level: &'static str,
    /// Sorted unique plugin IDs observed in buffered log entries.
    pub plugin_sources: Vec<String>,
    /// Total non-header entries evicted by rolling 20% buffer pruning in this session.
    pub pruned_count: u64,
    /// Per-plugin counts of rate-limited dropped events in this session.
    pub rate_limited_plugins: BTreeMap<String, u64>,
    /// Monotonic revision counter bumped on log updates.
    pub revision: u64,
    /// Total non-header entries across all buffered lines.
    pub total_entries: usize,
    /// Total `[WARN]` entries across all buffered lines.
    pub warning_count: usize,
}

impl From<LogSnapshot> for LogSnapshotDto {
    fn from(snapshot: LogSnapshot) -> Self {
        Self {
            active_file_name: snapshot.active_file_name,
            active_file_path: snapshot.active_file_path,
            buffer_bytes: snapshot.buffer_bytes,
            crash_count: snapshot.crash_count,
            disk_write_errors: snapshot.disk_write_errors,
            dropped_rate_limited_count: snapshot.dropped_rate_limited_count,
            enabled: snapshot.enabled,
            error_count: snapshot.error_count,
            header_summary: snapshot.header_summary,
            include_plugins: snapshot.include_plugins,
            last_write_error: snapshot.last_write_error,
            latest_seq: snapshot.latest_seq,
            lines: snapshot
                .lines
                .into_iter()
                .map(LogLineEntryDto::from)
                .collect(),
            max_file_bytes: snapshot.max_file_bytes,
            max_lines: snapshot.max_lines,
            metadata: LogMetadataDto::from(snapshot.metadata),
            minimum_level: snapshot.minimum_level.as_str(),
            plugin_sources: snapshot.plugin_sources,
            pruned_count: snapshot.pruned_count,
            rate_limited_plugins: snapshot.rate_limited_plugins,
            revision: snapshot.revision,
            total_entries: snapshot.total_entries,
            warning_count: snapshot.warning_count,
        }
    }
}

/// Wire input item accepted by `plugin_log_batch` across Tauri IPC and HTTP.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginLogBatchEntryDto {
    /// Event token (`<domain>.<action>`).
    pub event: String,
    /// Optional structured fields accepting JSON scalars and summarizing nested containers in `O(1)`.
    #[serde(default)]
    pub fields: Option<BTreeMap<String, JsonValue>>,
    /// Requested severity level (`trace`, `debug`, `info`, `warn`, `error`, `crash`).
    pub level: String,
    /// Optional free-form diagnostic message string.
    #[serde(default)]
    pub message: Option<String>,
}

/// Normalizes an optional JSON field map into sanitized keys and single-line `String` values,
/// matching WASM guest scalar coercion (`[array len=N]`, `{object keys=N}`) so numbers, booleans,
/// and nulls never fail wire deserialization across IPC or HTTP.
///
/// Field keys are filtered to ASCII identifier characters `[A-Za-z0-9_.-]` before enforcing
/// [`MAX_LOG_FIELD_KEY_BYTES`], and string values are preserved untruncated so `stratomicon-core`
/// completes secret and URL-credential redaction before applying its final field value cap.
#[must_use]
pub fn normalize_json_log_fields(
    raw: Option<&BTreeMap<String, JsonValue>>,
) -> BTreeMap<String, String> {
    let mut normalized = BTreeMap::new();
    let Some(map) = raw else {
        return normalized;
    };
    for (raw_key, value) in map.iter().take(MAX_LOG_FIELD_COUNT) {
        let key = sanitize_log_field_key(raw_key);
        if key.is_empty() {
            continue;
        }
        normalized.insert(key, stringify_json_log_value(value));
    }
    normalized
}

/// Filters `raw_key` to safe ASCII identifier characters up to [`MAX_LOG_FIELD_KEY_BYTES`],
/// matching `stratomicon-core`'s sanitizer so non-identifier padding cannot truncate secret keys.
fn sanitize_log_field_key(raw_key: &str) -> String {
    let mut key = String::with_capacity(raw_key.len().min(MAX_LOG_FIELD_KEY_BYTES));
    for byte in raw_key.trim().bytes() {
        if key.len() >= MAX_LOG_FIELD_KEY_BYTES {
            break;
        }
        if byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.') {
            key.push(char::from(byte));
        }
    }
    key
}

/// Converts a single JSON field value into a string without recursive container serialization,
/// deferring string length truncation to `stratomicon-core` after secret redaction completes.
fn stringify_json_log_value(value: &JsonValue) -> String {
    match value {
        JsonValue::Null => "null".to_owned(),
        JsonValue::Bool(flag) => flag.to_string(),
        JsonValue::Number(number) => number.to_string(),
        JsonValue::String(text) => text.clone(),
        JsonValue::Array(items) => format!("[array len={}]", items.len()),
        JsonValue::Object(entries) => format!("{{object keys={}}}", entries.len()),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use stratomicon_core::{MutationSource, RuntimeMode};

    use crate::bridge::CoreBridge;
    use crate::settings::{SettingsScopeDto, SettingsSetRequestDto};

    use super::*;

    #[test]
    fn normalize_json_log_fields_coerces_scalars_summarizes_containers_and_enforces_caps() {
        let mut raw = BTreeMap::new();
        raw.insert("count".to_owned(), json!(42));
        raw.insert("enabled".to_owned(), json!(true));
        raw.insert("empty".to_owned(), json!(null));
        raw.insert("items".to_owned(), json!([1, 2, 3]));
        raw.insert("nested".to_owned(), json!({"a": 1, "b": 2}));
        raw.insert("text".to_owned(), json!("ok"));
        raw.insert("   ".to_owned(), json!("ignored"));

        let normalized = normalize_json_log_fields(Some(&raw));
        assert_eq!(normalized.get("count").map(String::as_str), Some("42"));
        assert_eq!(normalized.get("enabled").map(String::as_str), Some("true"));
        assert_eq!(normalized.get("empty").map(String::as_str), Some("null"));
        assert_eq!(
            normalized.get("items").map(String::as_str),
            Some("[array len=3]")
        );
        assert_eq!(
            normalized.get("nested").map(String::as_str),
            Some("{object keys=2}")
        );
        assert_eq!(normalized.get("text").map(String::as_str), Some("ok"));
        assert!(!normalized.contains_key(""));
    }

    #[test]
    fn normalize_json_log_fields_does_not_bypass_core_secret_redaction() {
        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let scope = SettingsScopeDto {
            kind: "global".to_owned(),
            name: "logging".to_owned(),
        };
        bridge
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "enabled".to_owned(),
                scope: scope.clone(),
                value: json!(true),
            })
            .expect("enable logging");
        bridge
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "level".to_owned(),
                scope,
                value: json!("debug"),
            })
            .expect("set debug log level");
        {
            let mut core = bridge.lock_core().expect("lock core");
            core.register_log_secret("VaultWebDavSecret2026!");
        }

        let mut raw = BTreeMap::new();
        raw.insert(
            "url_detail".to_owned(),
            json!(format!(
                "{} https://alice:SuperSecretPassword99@dav.example.com/vault",
                "a".repeat(480)
            )),
        );
        raw.insert(
            "secret_detail".to_owned(),
            json!(format!("{} VaultWebDavSecret2026!", "x".repeat(495))),
        );
        raw.insert(format!("{}password", "!".repeat(60)), json!("hunter2"));

        let normalized = normalize_json_log_fields(Some(&raw));
        bridge
            .log_event("error", "transport", "sync.failed", &normalized, None)
            .expect("log event");

        let logs = bridge.get_logs().expect("read logs");
        let line = logs
            .lines
            .iter()
            .find(|entry| entry.text.contains("sync.failed"))
            .expect("recorded sync.failed line");
        assert!(
            !line.text.contains("SuperSecretPass"),
            "URL password leaked: {}",
            line.text
        );
        assert!(
            !line.text.contains("VaultWebDavSecre"),
            "registered secret prefix leaked: {}",
            line.text
        );
        assert!(
            !line.text.contains("hunter2"),
            "secret field value leaked via key truncation: {}",
            line.text
        );
        assert_eq!(
            line.fields.get("password").map(String::as_str),
            Some("[REDACTED]")
        );
    }
}
