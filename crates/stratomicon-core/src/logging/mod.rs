// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structured diagnostic logging domain types, secret sanitizer, daily file I/O, and bounded store.

mod files;
mod format;
mod parse;
mod sanitize;
mod store;
mod trace;
mod types;

pub(crate) use self::sanitize::{sanitize_field_key, sanitize_log_text};
pub use self::store::LogFilterGate;
pub(crate) use self::store::{DeferredLogQueue, LogStore};
pub use self::trace::{format_duration_ms, PerfTraceSpan};
pub(crate) use self::types::SessionStartContext;
pub use self::types::{
    LogBatchRecordResult, LogDeltaSnapshot, LogFileContent, LogFileSummary, LogLevel, LogLineEntry,
    LogMetadata, LogSnapshot, LogSource, LogSubsystem, PluginLogBatchEntry, MAX_LOG_FIELD_COUNT,
    MAX_LOG_FIELD_VALUE_BYTES, MAX_LOG_FILES_LISTED, MAX_LOG_FILE_BYTES, MAX_LOG_LINES,
    MAX_PLUGIN_LOG_BATCH_SIZE, MAX_RETAINED_LOG_DAYS, MAX_RETAINED_LOG_FILES,
};
