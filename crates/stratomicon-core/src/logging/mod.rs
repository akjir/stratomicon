// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structured diagnostic logging domain types, secret sanitizer, daily file I/O, and bounded store.

mod files;
mod sanitize;
mod store;
mod types;

pub(crate) use self::sanitize::sanitize_log_text;
pub use self::store::LogFilterGate;
pub(crate) use self::store::LogStore;
pub use self::types::{
    LogLevel, LogLineEntry, LogMetadata, LogSnapshot, LogSource, LogSubsystem, MAX_LOG_FILE_BYTES,
    MAX_LOG_LINES, MAX_RETAINED_LOG_DAYS, MAX_RETAINED_LOG_FILES,
};
