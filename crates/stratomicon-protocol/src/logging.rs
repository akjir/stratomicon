// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for structured diagnostic logging snapshots and records.

use serde::Serialize;
use stratomicon_core::{LogLevel, LogLineEntry, LogMetadata, LogSnapshot};

/// Serializable single diagnostic log line DTO transferred across IPC and HTTP.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogLineEntryDto {
    /// True when this line belongs to the `@meta` diagnostic header block.
    pub is_header: bool,
    /// Parsed lowercase severity level (`debug`, `info`, `warn`, `error`, `crash`), when present.
    pub level: Option<&'static str>,
    /// Canonical source label (`CORE`, `PLUGIN:pdf`, ...), when present.
    pub source_label: Option<String>,
    /// Exact single-line formatted diagnostic text.
    pub text: String,
}

impl From<LogLineEntry> for LogLineEntryDto {
    fn from(entry: LogLineEntry) -> Self {
        Self {
            is_header: entry.is_header,
            level: entry.level.map(LogLevel::as_str),
            source_label: entry.source_label,
            text: entry.text,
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
    /// True when diagnostic logging is currently enabled in `config.nom`.
    pub enabled: bool,
    /// Total `[ERROR]` and `[CRASH]` entries across all buffered lines.
    pub error_count: usize,
    /// Compact metadata banner summary string.
    pub header_summary: String,
    /// True when plugin log messages are currently accepted.
    pub include_plugins: bool,
    /// Ordered buffered diagnostic lines.
    pub lines: Vec<LogLineEntryDto>,
    /// Current session metadata written to the `@meta` header block.
    pub metadata: LogMetadataDto,
    /// Active minimum severity threshold.
    pub minimum_level: &'static str,
    /// Sorted unique plugin IDs observed in buffered log entries.
    pub plugin_sources: Vec<String>,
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
            enabled: snapshot.enabled,
            error_count: snapshot.error_count,
            header_summary: snapshot.header_summary,
            include_plugins: snapshot.include_plugins,
            lines: snapshot
                .lines
                .into_iter()
                .map(LogLineEntryDto::from)
                .collect(),
            metadata: LogMetadataDto::from(snapshot.metadata),
            minimum_level: snapshot.minimum_level.as_str(),
            plugin_sources: snapshot.plugin_sources,
            revision: snapshot.revision,
            total_entries: snapshot.total_entries,
            warning_count: snapshot.warning_count,
        }
    }
}
