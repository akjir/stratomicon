// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Stateful core diagnostic logger with pre-parsed structured ring buffer, incremental cursor
//! snapshots, rolling 20% pruning, coalesced rate-limit warnings, lock-free filter gate,
//! daily file listing/reading, and batched `Debug` file flushes.

use std::collections::{BTreeMap, VecDeque};
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use stratomicon_library::{sha256_hex, UtcTimestamp};

use crate::error::CoreError;
use crate::fs_util::strip_path_prefix_with_case;
use crate::runtime::{RuntimeMode, CORE_VERSION};

use super::files::{
    delete_all_platform_log_files, delete_stream_log_files, ensure_non_symlink_log_directory,
    is_active_log_path_unchanged, list_log_files, open_append_log_file, prune_expired_log_files,
    read_log_file_by_name, read_trailing_file_utf8, write_full_log_file, ActiveLogFileIdentity,
};
use super::format::{
    build_formatted_log_entry, format_log_file_name, format_meta_header_lines, LogEntryFormatInput,
};
use super::parse::parse_log_line_entry;
use super::sanitize::sanitize_log_text;
use super::types::{
    classify_entry_counts, current_platform_slug, derive_vault_slug, is_header_line,
    utc_timestamp_seconds, LogDeltaSnapshot, LogFileContent, LogFileSummary, LogLevel,
    LogLineEntry, LogMetadata, LogSnapshot, LogSource, LogSubsystem, LogSummaryCounts,
    PluginRateLimiter, RateLimitOutcome, SessionStartContext, MAX_LOG_FILE_BYTES, MAX_LOG_LINES,
    MAX_PLUGIN_LOG_EVENTS_PER_SECOND, MAX_REGISTERED_SECRETS,
};

/// Number of lines in the canonical `@meta` header block emitted at the top of daily log files.
const CANONICAL_HEADER_LINE_COUNT: usize = 4;

/// Bit flag indicating diagnostic logging is enabled inside [`LogFilterGate`].
const LOG_GATE_ENABLED_BIT: u8 = 0b1000_0000;

/// Bit flag indicating plugin diagnostic log emission is accepted inside [`LogFilterGate`].
const LOG_GATE_INCLUDE_PLUGINS_BIT: u8 = 0b0100_0000;

/// Bit mask encoding the active minimum [`LogLevel::rank`] inside [`LogFilterGate`].
const LOG_GATE_LEVEL_MASK: u8 = 0b0000_0111;

/// Maximum buffered deferred log records retained from off-lock workers before dropping oldest.
const MAX_DEFERRED_LOG_ENTRIES: usize = 2_048;

/// Maximum elapsed time buffered `Trace` or `Debug` lines remain unflushed in memory.
const MAX_UNFLUSHED_DEBUG_AGE: Duration = Duration::from_secs(1);

/// Maximum buffered `Trace` or `Debug` lines held in memory before forcing a file write.
const MAX_UNFLUSHED_DEBUG_LINES: usize = 8;

/// Monotonic counter ensuring distinct short session IDs even within the same millisecond and PID.
static NEXT_SESSION_SEQUENCE: AtomicU64 = AtomicU64::new(1);

/// Byte length of the lowercase hexadecimal session identifier written to `@meta`.
const SESSION_ID_HEX_LENGTH: usize = 8;

/// Queued off-lock diagnostic record awaiting flush into [`LogStore`].
struct DeferredLogRecord {
    event: &'static str,
    fields: BTreeMap<String, String>,
    level: LogLevel,
    message: Option<String>,
    subsystem: LogSubsystem,
}

/// Thread-safe, lock-free-fast-path deferred diagnostic log queue for off-lock runtimes
/// (`ThumbnailRuntime`, read-only `PluginService` helpers) wired to [`LogStore`].
#[derive(Clone)]
pub(crate) struct DeferredLogQueue {
    dropped_count: Arc<AtomicU64>,
    filter_gate: LogFilterGate,
    has_pending: Arc<AtomicBool>,
    pending: Arc<Mutex<VecDeque<DeferredLogRecord>>>,
}

impl DeferredLogQueue {
    /// Creates an empty deferred log queue gated by `filter_gate`.
    #[must_use]
    pub(crate) fn new(filter_gate: LogFilterGate) -> Self {
        Self {
            dropped_count: Arc::new(AtomicU64::new(0)),
            filter_gate,
            has_pending: Arc::new(AtomicBool::new(false)),
            pending: Arc::new(Mutex::new(VecDeque::new())),
        }
    }

    /// Returns true when core subsystem logging is enabled and accepts `level`.
    #[must_use]
    pub(crate) fn allows_core(&self, level: LogLevel) -> bool {
        self.filter_gate.allows_core(level)
    }

    /// Drains all queued records into `store`, emitting a coalesced warning when records were
    /// dropped due to queue overflow, and returning `true` when at least one entry was recorded.
    pub(crate) fn drain_into(&self, store: &mut LogStore) -> bool {
        let dropped = self.dropped_count.swap(0, Ordering::AcqRel);
        if !self.has_pending.swap(false, Ordering::AcqRel) && dropped == 0 {
            return false;
        }
        let drained: Vec<DeferredLogRecord> = {
            let mut guard = self.pending.lock().unwrap_or_else(PoisonError::into_inner);
            guard.drain(..).collect()
        };
        let mut recorded_any = false;
        if dropped > 0 {
            let mut warn_fields = BTreeMap::new();
            warn_fields.insert("capacity".to_owned(), MAX_DEFERRED_LOG_ENTRIES.to_string());
            warn_fields.insert("dropped".to_owned(), dropped.to_string());
            if store.record(
                LogLevel::Warn,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "logging.deferred.dropped",
                &warn_fields,
                Some("Deferred diagnostic log queue overflowed; oldest records were dropped."),
            ) {
                recorded_any = true;
            }
        }
        for record in drained {
            if store.record(
                record.level,
                &LogSource::CoreSubsystem(record.subsystem),
                record.event,
                &record.fields,
                record.message.as_deref(),
            ) {
                recorded_any = true;
            }
        }
        recorded_any
    }

    /// Returns true when diagnostic logging is currently enabled.
    #[must_use]
    pub(crate) fn is_enabled(&self) -> bool {
        self.filter_gate.is_enabled()
    }

    /// Enqueues a structured core diagnostic record lazily with zero allocations when disabled
    /// or filtered out by the active threshold.
    pub(crate) fn record_lazy<F>(
        &self,
        level: LogLevel,
        subsystem: LogSubsystem,
        event: &'static str,
        message: Option<&str>,
        build_fields: F,
    ) -> bool
    where
        F: FnOnce(&mut BTreeMap<String, String>),
    {
        if !self.filter_gate.allows_core(level) {
            return false;
        }
        let mut fields = BTreeMap::new();
        build_fields(&mut fields);
        let record = DeferredLogRecord {
            event,
            fields,
            level,
            message: message.map(str::to_owned),
            subsystem,
        };
        let mut guard = self.pending.lock().unwrap_or_else(PoisonError::into_inner);
        if guard.len() >= MAX_DEFERRED_LOG_ENTRIES {
            let _ = guard.pop_front();
            self.dropped_count.fetch_add(1, Ordering::Relaxed);
        }
        guard.push_back(record);
        self.has_pending.store(true, Ordering::Release);
        true
    }
}

/// Lock-free atomic snapshot of active diagnostic logging filter settings shared with transport bridges.
#[derive(Clone, Debug)]
pub struct LogFilterGate(Arc<AtomicU8>);

impl LogFilterGate {
    /// Returns true when core subsystem logging is enabled and accepts `level`.
    #[must_use]
    pub fn allows_core(&self, level: LogLevel) -> bool {
        let bits = self.0.load(Ordering::Relaxed);
        if (bits & LOG_GATE_ENABLED_BIT) == 0 {
            return false;
        }
        matches!(level, LogLevel::Crash) || level.rank() >= (bits & LOG_GATE_LEVEL_MASK)
    }

    /// Returns true when plugin logging is enabled, `include_plugins` is true, and `level` passes.
    #[must_use]
    pub fn allows_plugin(&self, level: LogLevel, allow_crash_bypass: bool) -> bool {
        let bits = self.0.load(Ordering::Relaxed);
        if (bits & LOG_GATE_ENABLED_BIT) == 0 || (bits & LOG_GATE_INCLUDE_PLUGINS_BIT) == 0 {
            return false;
        }
        let effective_level = if !allow_crash_bypass && level == LogLevel::Crash {
            LogLevel::Error
        } else {
            level
        };
        matches!(effective_level, LogLevel::Crash)
            || effective_level.rank() >= (bits & LOG_GATE_LEVEL_MASK)
    }

    /// Returns true when diagnostic logging is currently enabled.
    #[must_use]
    pub fn is_enabled(&self) -> bool {
        (self.0.load(Ordering::Relaxed) & LOG_GATE_ENABLED_BIT) != 0
    }

    /// Creates a new filter gate initialized from `enabled`, `include_plugins`, and `minimum_level`.
    #[must_use]
    fn new(enabled: bool, include_plugins: bool, minimum_level: LogLevel) -> Self {
        Self(Arc::new(AtomicU8::new(Self::encode(
            enabled,
            include_plugins,
            minimum_level,
        ))))
    }

    /// Encodes enabled state, plugin toggle, and minimum level rank into a single atomic byte.
    #[must_use]
    const fn encode(enabled: bool, include_plugins: bool, minimum_level: LogLevel) -> u8 {
        let enabled_bit = if enabled { LOG_GATE_ENABLED_BIT } else { 0 };
        let plugins_bit = if include_plugins {
            LOG_GATE_INCLUDE_PLUGINS_BIT
        } else {
            0
        };
        enabled_bit | plugins_bit | (minimum_level.rank() & LOG_GATE_LEVEL_MASK)
    }

    /// Publishes updated `enabled`, `include_plugins`, and `minimum_level` state for lock-free readers.
    fn store(&self, enabled: bool, include_plugins: bool, minimum_level: LogLevel) {
        self.0.store(
            Self::encode(enabled, include_plugins, minimum_level),
            Ordering::Relaxed,
        );
    }
}

/// Core-owned diagnostic logger coordinating structured buffers, rate limits, and daily log files.
pub struct LogStore {
    active_date: String,
    active_file: Option<ActiveLogFile>,
    active_file_path: Option<PathBuf>,
    buffer_bytes: usize,
    cleaned_disabled_directory: DisabledCleanupState,
    crash_count: usize,
    disk_write_errors: u64,
    enabled: bool,
    entries: VecDeque<Arc<LogLineEntry>>,
    error_count: usize,
    filter_gate: LogFilterGate,
    first_unflushed_debug_at: Option<Instant>,
    has_unnotified_entries: bool,
    include_plugins: bool,
    last_reset_seq: u64,
    last_write_error: Option<String>,
    line_bytes: VecDeque<usize>,
    log_directory: Option<PathBuf>,
    metadata: LogMetadata,
    minimum_level: LogLevel,
    next_seq: u64,
    plugin_rate_limiter: PluginRateLimiter,
    plugin_source_counts: BTreeMap<String, usize>,
    pruned_count: u64,
    registered_secrets: RegisteredSecretSet,
    revision: u64,
    total_entries: usize,
    unflushed_debug_lines: usize,
    warning_count: usize,
}

impl LogStore {
    /// Creates a disabled [`LogStore`] in [`RuntimeMode::LocalVault`] with zero filesystem side effects.
    #[must_use]
    pub fn new() -> Self {
        Self::with_runtime_mode(RuntimeMode::LocalVault)
    }

    /// Creates a disabled [`LogStore`] tagged with `runtime_mode` and zero filesystem side effects.
    #[must_use]
    pub fn with_runtime_mode(runtime_mode: RuntimeMode) -> Self {
        let now = UtcTimestamp::now();
        let session_start_utc = now.format_iso8601();
        let session_id = generate_session_id(&session_start_utc);
        Self {
            active_date: now.format_date(),
            active_file: None,
            active_file_path: None,
            buffer_bytes: 0,
            cleaned_disabled_directory: DisabledCleanupState::Pending,
            crash_count: 0,
            disk_write_errors: 0,
            enabled: false,
            entries: VecDeque::new(),
            error_count: 0,
            filter_gate: LogFilterGate::new(false, true, LogLevel::Info),
            first_unflushed_debug_at: None,
            has_unnotified_entries: false,
            include_plugins: true,
            last_reset_seq: 0,
            last_write_error: None,
            line_bytes: VecDeque::new(),
            log_directory: None,
            metadata: LogMetadata {
                app_version: CORE_VERSION.to_owned(),
                include_plugins: true,
                minimum_level: LogLevel::Info,
                platform: current_platform_slug().to_owned(),
                runtime_mode: runtime_mode.as_str().to_owned(),
                session_id,
                session_start_utc,
                vault_id: "app".to_owned(),
            },
            minimum_level: LogLevel::Info,
            next_seq: 0,
            plugin_rate_limiter: PluginRateLimiter::default(),
            plugin_source_counts: BTreeMap::new(),
            pruned_count: 0,
            registered_secrets: RegisteredSecretSet::default(),
            revision: 0,
            total_entries: 0,
            unflushed_debug_lines: 0,
            warning_count: 0,
        }
    }

    /// Clears buffered lines and removes local log files for the active stream.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when reinitializing the active log file fails.
    pub fn clear(&mut self) -> Result<LogSnapshot, CoreError> {
        self.flush_and_close_active_file();
        self.clear_buffer();
        self.plugin_rate_limiter.clear();
        self.pruned_count = 0;
        self.disk_write_errors = 0;
        self.last_write_error = None;
        if let Some(directory) = self.log_directory.as_deref() {
            let _ = delete_stream_log_files(
                directory,
                &self.metadata.platform,
                &self.metadata.vault_id,
            );
        }
        let mut write_result = Ok(());
        if self.enabled {
            let now = UtcTimestamp::now();
            self.active_date = now.format_date();
            self.metadata.session_start_utc = now.format_iso8601();
            self.refresh_active_file_path();
            self.install_header_lines();
            write_result = self.write_full_file();
            if let Err(error) = &write_result {
                self.record_disk_write_error(error);
            }
        }
        self.has_unnotified_entries = false;
        self.mark_stream_reset();
        self.bump_revision();
        write_result?;
        Ok(self.snapshot())
    }

    /// Configures the local directory storing daily `stratomicon_*.log` files.
    pub fn configure_directory(&mut self, directory: &Path) {
        let was_unattached = self.log_directory.is_none();
        if self.log_directory.as_deref() != Some(directory) {
            self.flush_and_close_active_file();
            self.log_directory = Some(directory.to_path_buf());
            self.cleaned_disabled_directory = DisabledCleanupState::Pending;
        }
        if self.enabled {
            let pre_attach_entries = if was_unattached {
                self.entries
                    .iter()
                    .filter(|entry| !entry.is_header && !is_header_line(&entry.text))
                    .map(|entry| (**entry).clone())
                    .collect()
            } else {
                Vec::new()
            };
            let now = UtcTimestamp::now();
            let _ = self.initialize_session_file(&now, pre_attach_entries);
        }
    }

    /// Synchronizes enabled state, minimum level, and plugin logging toggle from `config.nom`.
    #[cfg(test)]
    pub fn configure_from_settings(
        &mut self,
        enabled: bool,
        minimum_level: LogLevel,
        include_plugins: bool,
    ) {
        let _ = self.configure_from_settings_with_context(
            enabled,
            minimum_level,
            include_plugins,
            None,
        );
    }

    /// Synchronizes logging policy from `config.nom` and attaches optional runtime state fields to
    /// the initial `session.start` entry when logging transitions from disabled to enabled.
    ///
    /// Returns `true` when `session.start` or `logging.config` was recorded into the log stream.
    pub(crate) fn configure_from_settings_with_context(
        &mut self,
        enabled: bool,
        minimum_level: LogLevel,
        include_plugins: bool,
        session_context: Option<SessionStartContext>,
    ) -> bool {
        let was_enabled = self.enabled;
        let settings_changed =
            self.minimum_level != minimum_level || self.include_plugins != include_plugins;

        self.minimum_level = minimum_level;
        self.include_plugins = include_plugins;
        self.metadata.minimum_level = minimum_level;
        self.metadata.include_plugins = include_plugins;

        if !enabled {
            self.filter_gate
                .store(false, include_plugins, minimum_level);
            if !was_enabled && self.is_directory_already_cleaned() {
                return false;
            }
            self.disable_and_delete_logs();
            return false;
        }

        self.enabled = true;
        self.filter_gate.store(true, include_plugins, minimum_level);
        self.cleaned_disabled_directory = DisabledCleanupState::Pending;
        let now = UtcTimestamp::now();
        if !was_enabled {
            let resumed_entries = self.initialize_session_file(&now, Vec::new());
            let mut fields = BTreeMap::new();
            fields.insert("session".to_owned(), self.metadata.session_id.clone());
            fields.insert("mode".to_owned(), self.metadata.runtime_mode.clone());
            fields.insert("level".to_owned(), minimum_level.label().to_owned());
            fields.insert("include_plugins".to_owned(), include_plugins.to_string());
            if resumed_entries > 0 {
                fields.insert("resumed_entries".to_owned(), resumed_entries.to_string());
            }
            if let Some(context) = session_context {
                fields.insert("vault_open".to_owned(), context.vault_open.to_string());
                fields.insert("vault_epoch".to_owned(), context.vault_epoch.to_string());
                fields.insert(
                    "active_plugins".to_owned(),
                    context.active_plugins.to_string(),
                );
                if let Some(index_status) = context.index_status {
                    fields.insert("index_status".to_owned(), index_status.to_owned());
                }
            }
            return self.record_at(
                &now,
                LogLevel::Info,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "session.start",
                &fields,
                None,
            );
        }

        if settings_changed {
            self.replace_header_block();
            if let Err(error) = self.write_full_file() {
                self.record_disk_write_error(&error);
            }
            let mut fields = BTreeMap::new();
            fields.insert("level".to_owned(), minimum_level.label().to_owned());
            fields.insert("include_plugins".to_owned(), include_plugins.to_string());
            return self.record_at(
                &now,
                LogLevel::Info,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "logging.config",
                &fields,
                None,
            );
        }

        false
    }

    /// Returns a cloned lock-free [`LogFilterGate`] tracking this logger's active threshold.
    #[must_use]
    pub fn filter_gate(&self) -> LogFilterGate {
        self.filter_gate.clone()
    }

    /// Flushes any buffered writes pending on the active daily log file handle after verifying
    /// the target path still refers to the same non-empty regular non-symlink file.
    pub fn flush_active_file(&mut self) {
        let has_pending = self
            .active_file
            .as_ref()
            .is_some_and(|active| !active.pending_bytes.is_empty());
        if has_pending {
            let identity_check = match (self.active_file_path.as_deref(), self.active_file.as_ref())
            {
                (Some(path), Some(active)) => is_active_log_path_unchanged(path, active.identity),
                _ => Ok(true),
            };
            match identity_check {
                Ok(true) => {
                    if let Some(active) = self.active_file.as_mut() {
                        let write_result = active.file.write_all(&active.pending_bytes);
                        active.pending_bytes.clear();
                        if let Err(error) = write_result {
                            self.active_file = None;
                            self.record_disk_write_error(&CoreError::Io(error));
                        }
                    }
                }
                Ok(false) => {
                    // External deletion, truncation, or atomic replacement invalidated the cached handle;
                    // discard pre-change buffered bytes without writing into an orphaned or truncated file.
                    self.active_file = None;
                }
                Err(error) => {
                    self.active_file = None;
                    self.record_disk_write_error(&error);
                }
            }
        }
        self.first_unflushed_debug_at = None;
        self.unflushed_debug_lines = 0;
    }

    /// Returns true when diagnostic logging is currently enabled.
    #[must_use]
    pub const fn is_enabled(&self) -> bool {
        self.enabled
    }

    /// Lists retained daily log files inside the configured local log directory.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when reading the directory fails.
    pub fn list_files(&self) -> Result<Vec<LogFileSummary>, CoreError> {
        let Some(directory) = self.log_directory.as_deref() else {
            return Ok(Vec::new());
        };
        let active_name = self.enabled.then(|| self.active_file_name());
        list_log_files(directory, active_name.as_deref())
    }

    /// Returns the configured local diagnostic log directory path, when set.
    #[must_use]
    pub fn log_directory(&self) -> Option<&Path> {
        self.log_directory.as_deref()
    }

    /// Safely reads and parses one retained daily log file by validated canonical filename.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the directory is unset, filename is invalid, or I/O fails.
    pub fn read_file(&self, file_name: &str) -> Result<LogFileContent, CoreError> {
        let Some(directory) = self.log_directory.as_deref() else {
            return Err(CoreError::LogDirectoryNotConfigured);
        };
        read_log_file_by_name(directory, file_name)
    }

    /// Records a structured diagnostic event if active settings and rate limits permit `(level, source)`.
    pub fn record(
        &mut self,
        level: LogLevel,
        source: &LogSource,
        event: &str,
        fields: &BTreeMap<String, String>,
        message: Option<&str>,
    ) -> bool {
        if !self.should_record(level, source) {
            return false;
        }
        let now = UtcTimestamp::now();
        self.record_at(&now, level, source, event, fields, message)
    }

    /// Registers a sensitive secret value to redact from all subsequent log lines.
    pub fn register_secret(&mut self, secret: &str) {
        self.registered_secrets.register(secret);
    }

    /// Updates the active vault context used for dated log filenames and `@meta` headers.
    #[cfg(test)]
    pub fn set_vault_context(&mut self, vault_path: Option<&str>) -> bool {
        self.set_vault_context_with_id(vault_path, None)
    }

    /// Updates the active vault context using `vault_path` and optional stable `vault_id`,
    /// returning `true` when the active log stream changed while logging is enabled.
    pub fn set_vault_context_with_id(
        &mut self,
        vault_path: Option<&str>,
        vault_id: Option<&str>,
    ) -> bool {
        let next_vault_id = derive_vault_slug(vault_path, vault_id);
        if self.metadata.vault_id == next_vault_id {
            return false;
        }
        self.flush_and_close_active_file();
        self.metadata.vault_id = next_vault_id;
        self.cleaned_disabled_directory = DisabledCleanupState::Pending;
        if self.enabled {
            let now = UtcTimestamp::now();
            let resumed_entries = self.initialize_session_file(&now, Vec::new());
            if resumed_entries > 0
                && self.should_record(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                )
            {
                let mut fields = BTreeMap::new();
                fields.insert("session".to_owned(), self.metadata.session_id.clone());
                fields.insert("mode".to_owned(), self.metadata.runtime_mode.clone());
                fields.insert("vault".to_owned(), self.metadata.vault_id.clone());
                fields.insert("resumed_entries".to_owned(), resumed_entries.to_string());
                let _ = self.record_at(
                    &now,
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "session.boundary",
                    &fields,
                    None,
                );
            }
            return true;
        }
        false
    }

    /// Returns true when active configuration allows emitting `(level, source)`.
    #[must_use]
    pub const fn should_record(&self, level: LogLevel, source: &LogSource) -> bool {
        if !self.is_enabled() {
            return false;
        }
        if matches!(source, LogSource::Plugin(_)) && !self.include_plugins {
            return false;
        }
        matches!(level, LogLevel::Crash) || level.rank() >= self.minimum_level.rank()
    }

    /// Builds a complete immutable [`LogSnapshot`] from the pre-parsed ring buffer.
    #[must_use]
    pub fn snapshot(&self) -> LogSnapshot {
        let active_file_name = self.active_file_name();
        let header_summary = self.build_header_summary(&active_file_name);
        let plugin_sources = self.collect_plugin_sources();

        LogSnapshot {
            active_file_name,
            active_file_path: self
                .active_file_path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            buffer_bytes: self.buffer_bytes,
            crash_count: self.crash_count,
            disk_write_errors: self.disk_write_errors,
            dropped_rate_limited_count: self.plugin_rate_limiter.total_dropped(),
            enabled: self.enabled,
            error_count: self.error_count,
            header_summary,
            include_plugins: self.include_plugins,
            last_write_error: self.last_write_error.clone(),
            latest_seq: self.next_seq,
            lines: self.entries.iter().map(|entry| (**entry).clone()).collect(),
            max_file_bytes: MAX_LOG_FILE_BYTES,
            max_lines: MAX_LOG_LINES,
            metadata: self.metadata.clone(),
            minimum_level: self.minimum_level,
            plugin_sources,
            pruned_count: self.pruned_count,
            rate_limited_plugins: self.plugin_rate_limiter.dropped_by_plugin(),
            revision: self.revision,
            total_entries: self.total_entries,
            warning_count: self.warning_count,
        }
    }

    /// Builds an incremental [`LogDeltaSnapshot`] containing only entries strictly newer than
    /// `after_seq`, or a full reset snapshot when `after_seq` predates the latest reset/prune.
    #[must_use]
    pub fn snapshot_since(&self, after_seq: u64) -> LogDeltaSnapshot {
        let active_file_name = self.active_file_name();
        let header_summary = self.build_header_summary(&active_file_name);
        let plugin_sources = self.collect_plugin_sources();

        let needs_reset = after_seq == 0
            || after_seq < self.last_reset_seq
            || after_seq > self.next_seq
            || !self.enabled;

        let (reset, from_seq, lines) = if needs_reset {
            (
                true,
                0,
                self.entries.iter().map(|entry| (**entry).clone()).collect(),
            )
        } else if after_seq == self.next_seq {
            (false, after_seq, Vec::new())
        } else {
            let start = self.entries.partition_point(|entry| entry.seq <= after_seq);
            let appended: Vec<LogLineEntry> = self
                .entries
                .range(start..)
                .map(|entry| (**entry).clone())
                .collect();
            (false, after_seq, appended)
        };

        LogDeltaSnapshot {
            active_file_name,
            active_file_path: self
                .active_file_path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            buffer_bytes: self.buffer_bytes,
            crash_count: self.crash_count,
            disk_write_errors: self.disk_write_errors,
            dropped_rate_limited_count: self.plugin_rate_limiter.total_dropped(),
            enabled: self.enabled,
            error_count: self.error_count,
            from_seq,
            header_summary,
            include_plugins: self.include_plugins,
            last_write_error: self.last_write_error.clone(),
            latest_seq: self.next_seq,
            lines,
            max_file_bytes: MAX_LOG_FILE_BYTES,
            max_lines: MAX_LOG_LINES,
            metadata: self.metadata.clone(),
            minimum_level: self.minimum_level,
            plugin_sources,
            pruned_count: self.pruned_count,
            rate_limited_plugins: self.plugin_rate_limiter.dropped_by_plugin(),
            reset,
            revision: self.revision,
            total_entries: self.total_entries,
            warning_count: self.warning_count,
        }
    }

    /// Clears the pending event notification flag after `CoreEvent::LogsUpdated` is emitted.
    pub(crate) const fn clear_unnotified_entries(&mut self) {
        self.has_unnotified_entries = false;
    }

    /// Flushes buffered `Trace`/`Debug` writes on the active daily log file when pending lines exist.
    pub(crate) fn flush_active_file_if_pending(&mut self) {
        if self.unflushed_debug_lines > 0
            || self
                .active_file
                .as_ref()
                .is_some_and(|active| !active.pending_bytes.is_empty())
        {
            self.flush_active_file();
        }
    }

    /// Flushes and releases the cached active file writer handle without disabling logging.
    pub(crate) fn flush_and_close_active_file(&mut self) {
        self.flush_active_file();
        self.active_file = None;
    }

    /// Returns true when entries were recorded since the last `CoreEvent::LogsUpdated` emission.
    #[must_use]
    pub(crate) const fn has_unnotified_entries(&self) -> bool {
        self.has_unnotified_entries
    }

    /// Returns true when plugin log emission is currently enabled without allocating a [`LogSource`].
    #[must_use]
    pub(crate) const fn includes_plugins(&self) -> bool {
        self.include_plugins
    }

    /// Updates configured local log paths when a parent vault directory moved or renamed.
    pub(crate) fn remap_log_directory_prefix(&mut self, old_prefix: &Path, new_prefix: &Path) {
        self.remap_log_directory_prefix_with_case(old_prefix, new_prefix, cfg!(windows));
    }

    /// Returns true when a plugin log entry at `level` passes active gates without allocating `plugin_id`.
    #[must_use]
    pub(crate) const fn should_record_plugin(&self, level: LogLevel) -> bool {
        self.enabled
            && self.include_plugins
            && (matches!(level, LogLevel::Crash) || level.rank() >= self.minimum_level.rank())
    }

    /// Returns lightweight `O(1)` zero-allocation counters for emitting `CoreEvent::LogsUpdated`.
    #[must_use]
    pub(crate) const fn summary_counts(&self) -> LogSummaryCounts {
        LogSummaryCounts {
            crash_count: self.crash_count,
            error_count: self.error_count,
            revision: self.revision,
            total_entries: self.total_entries,
            warning_count: self.warning_count,
        }
    }

    /// Returns the active dated log filename for the current UTC date, platform, and vault.
    fn active_file_name(&self) -> String {
        format_log_file_name(
            &self.active_date,
            &self.metadata.platform,
            &self.metadata.vault_id,
        )
    }

    /// Allocates the next monotonic per-stream line sequence number.
    fn allocate_seq(&mut self) -> u64 {
        self.next_seq = self.next_seq.saturating_add(1);
        self.next_seq
    }

    /// Appends one line to the cached daily log file handle, verifying target file identity against
    /// external deletion/replacement and bounding `Trace`/`Debug` flush lag by line count and age.
    fn append_line_to_file(&mut self, line: &str, level: LogLevel) -> Result<(), CoreError> {
        if let (Some(path), Some(active)) =
            (self.active_file_path.as_deref(), self.active_file.as_ref())
        {
            match is_active_log_path_unchanged(path, active.identity) {
                Ok(true) => {}
                Ok(false) => {
                    self.active_file = None;
                    self.first_unflushed_debug_at = None;
                    self.unflushed_debug_lines = 0;
                }
                Err(error) => {
                    self.active_file = None;
                    self.first_unflushed_debug_at = None;
                    self.unflushed_debug_lines = 0;
                    self.record_disk_write_error(&error);
                    return Err(error);
                }
            }
        }
        if self.active_file.is_none() {
            if let Err(error) = self.open_active_file() {
                self.record_disk_write_error(&error);
                return Err(error);
            }
        }
        let Some(active) = self.active_file.as_mut() else {
            return Ok(());
        };
        active.pending_bytes.reserve(line.len().saturating_add(1));
        active.pending_bytes.extend_from_slice(line.as_bytes());
        active.pending_bytes.push(b'\n');
        let should_flush = if matches!(level, LogLevel::Trace | LogLevel::Debug) {
            let now = Instant::now();
            let batch_started = *self.first_unflushed_debug_at.get_or_insert(now);
            self.unflushed_debug_lines = self.unflushed_debug_lines.saturating_add(1);
            self.unflushed_debug_lines >= MAX_UNFLUSHED_DEBUG_LINES
                || now.saturating_duration_since(batch_started) >= MAX_UNFLUSHED_DEBUG_AGE
        } else {
            true
        };
        if should_flush {
            let write_result = active.file.write_all(&active.pending_bytes);
            active.pending_bytes.clear();
            self.first_unflushed_debug_at = None;
            self.unflushed_debug_lines = 0;
            if let Err(error) = write_result {
                self.active_file = None;
                let core_error = CoreError::Io(error);
                self.record_disk_write_error(&core_error);
                return Err(core_error);
            }
        }
        self.last_write_error = None;
        Ok(())
    }

    /// Builds the compact human-readable header summary shown in the viewer and subtitle.
    fn build_header_summary(&self, active_file_name: &str) -> String {
        format!(
            "{} · v{} ({}) · {} · {}",
            active_file_name,
            self.metadata.app_version,
            self.metadata.platform,
            self.metadata.vault_id,
            self.minimum_level.label()
        )
    }

    /// Increments the snapshot revision counter monotonically.
    fn bump_revision(&mut self) {
        self.revision = self.revision.saturating_add(1);
    }

    /// Clears all in-memory buffered lines and resets byte, summary, and plugin-source counters.
    fn clear_buffer(&mut self) {
        self.entries.clear();
        self.line_bytes.clear();
        self.plugin_source_counts.clear();
        self.buffer_bytes = 0;
        self.total_entries = 0;
        self.warning_count = 0;
        self.error_count = 0;
        self.crash_count = 0;
    }

    /// Collects sorted unique plugin IDs observed across currently buffered entries in
    /// `O(unique_plugins)` time from the incrementally maintained count map.
    fn collect_plugin_sources(&self) -> Vec<String> {
        self.plugin_source_counts.keys().cloned().collect()
    }

    /// Disables logging, clears memory buffers, and deletes all local log files for this platform.
    fn disable_and_delete_logs(&mut self) {
        self.enabled = false;
        self.filter_gate
            .store(false, self.include_plugins, self.minimum_level);
        self.flush_and_close_active_file();
        self.plugin_rate_limiter.clear();
        self.pruned_count = 0;
        self.disk_write_errors = 0;
        self.last_write_error = None;
        self.clear_buffer();
        if let Some(directory) = self.log_directory.as_deref() {
            let _ = delete_all_platform_log_files(directory, &self.metadata.platform);
        }
        self.active_file_path = None;
        self.cleaned_disabled_directory = DisabledCleanupState::Cleaned(self.log_directory.clone());
        self.has_unnotified_entries = false;
        self.mark_stream_reset();
        self.bump_revision();
    }

    /// Drops up to `target_count` oldest non-header lines (preferring non-crash lines unless
    /// `allow_crash_eviction` is true to enforce hard memory and file ceilings).
    fn drop_oldest_prunable_lines(
        &mut self,
        target_count: usize,
        allow_crash_eviction: bool,
    ) -> usize {
        let mut kept_entries = VecDeque::with_capacity(self.entries.len());
        let mut kept_bytes = VecDeque::with_capacity(self.line_bytes.len());
        let mut next_total_bytes: usize = 0;
        let mut next_total_entries: usize = 0;
        let mut next_warning_count: usize = 0;
        let mut next_error_count: usize = 0;
        let mut next_crash_count: usize = 0;
        let mut next_plugin_sources: BTreeMap<String, usize> = BTreeMap::new();
        let mut removed: usize = 0;

        for (entry, byte_length) in self.entries.drain(..).zip(self.line_bytes.drain(..)) {
            let is_protected_crash = !allow_crash_eviction && entry.level == Some(LogLevel::Crash);
            let protected = entry.is_header || is_protected_crash;
            if !protected && removed < target_count {
                removed += 1;
                continue;
            }
            let delta = classify_entry_counts(&entry);
            next_total_bytes = next_total_bytes.saturating_add(byte_length);
            next_total_entries = next_total_entries.saturating_add(delta.total);
            next_warning_count = next_warning_count.saturating_add(delta.warnings);
            next_error_count = next_error_count.saturating_add(delta.errors);
            next_crash_count = next_crash_count.saturating_add(delta.crashes);
            increment_plugin_source_count(&mut next_plugin_sources, &entry);
            kept_entries.push_back(entry);
            kept_bytes.push_back(byte_length);
        }

        self.entries = kept_entries;
        self.line_bytes = kept_bytes;
        self.plugin_source_counts = next_plugin_sources;
        self.buffer_bytes = next_total_bytes;
        self.total_entries = next_total_entries;
        self.warning_count = next_warning_count;
        self.error_count = next_error_count;
        self.crash_count = next_crash_count;
        self.pruned_count = self
            .pruned_count
            .saturating_add(u64::try_from(removed).unwrap_or(0));
        if removed > 0 {
            self.mark_stream_reset();
        }
        removed
    }

    /// Initializes or reloads today's dated log file, resetting stream-scoped counters and
    /// pruning expired files first. Returns the count of pre-existing entries reloaded from disk.
    fn initialize_session_file(
        &mut self,
        now: &UtcTimestamp,
        pre_attach_entries: Vec<LogLineEntry>,
    ) -> usize {
        self.flush_and_close_active_file();
        self.active_date = now.format_date();
        self.metadata.session_start_utc = now.format_iso8601();
        self.plugin_rate_limiter.clear();
        self.pruned_count = 0;
        self.disk_write_errors = 0;
        self.last_write_error = None;
        self.clear_buffer();
        self.refresh_active_file_path();

        let mut reloaded_count = 0usize;
        if let Some(directory) = self.log_directory.clone() {
            match ensure_non_symlink_log_directory(&directory) {
                Ok(()) => {
                    if let Err(error) = prune_expired_log_files(
                        &directory,
                        &self.metadata.platform,
                        &self.metadata.vault_id,
                        now.days_since_epoch(),
                    ) {
                        self.record_disk_write_error(&error);
                    }
                    if let Some(path) = self.active_file_path.clone() {
                        if let Ok(existing_text) =
                            read_trailing_file_utf8(&path, MAX_LOG_FILE_BYTES)
                        {
                            reloaded_count = self.load_existing_lines(&existing_text);
                        }
                    }
                }
                Err(error) => {
                    self.record_disk_write_error(&error);
                }
            }
        }

        for mut entry in pre_attach_entries {
            entry.seq = self.allocate_seq();
            self.push_entry_unchecked(entry);
        }

        self.replace_header_block();
        let _ = self.prune_buffer_if_needed();
        if let Err(error) = self.write_full_file() {
            self.record_disk_write_error(&error);
        } else if let Err(error) = self.open_active_file() {
            self.record_disk_write_error(&error);
        }
        self.mark_stream_reset();
        self.bump_revision();
        reloaded_count
    }

    /// Inserts fresh `@meta` header lines into an empty buffer.
    fn install_header_lines(&mut self) {
        let header_lines = format_meta_header_lines(&self.metadata, &self.active_file_name());
        for header_line in header_lines {
            let seq = self.allocate_seq();
            let entry = parse_log_line_entry(&header_line, seq);
            self.push_entry_unchecked(entry);
        }
    }

    /// Returns true when disk cleanup already ran for the active `log_directory` while disabled.
    fn is_directory_already_cleaned(&self) -> bool {
        match &self.cleaned_disabled_directory {
            DisabledCleanupState::Cleaned(cleaned) => *cleaned == self.log_directory,
            DisabledCleanupState::Pending => false,
        }
    }

    /// Loads at most the newest non-header lines fitting within [`MAX_LOG_LINES`] from an existing
    /// same-day log file into memory without unbounded intermediate allocations, returning the loaded count.
    fn load_existing_lines(&mut self, content: &str) -> usize {
        let max_body_lines = MAX_LOG_LINES.saturating_sub(CANONICAL_HEADER_LINE_COUNT);
        let mut tail_lines: VecDeque<&str> = VecDeque::new();
        for raw_line in content.lines() {
            if raw_line.is_empty() || is_header_line(raw_line) {
                continue;
            }
            if tail_lines.len() >= max_body_lines {
                let _ = tail_lines.pop_front();
            }
            tail_lines.push_back(raw_line);
        }
        let loaded_count = tail_lines.len();
        for raw_line in tail_lines {
            let seq = self.allocate_seq();
            let entry = parse_log_line_entry(raw_line, seq);
            self.push_entry_unchecked(entry);
        }
        loaded_count
    }

    /// Marks the current sequence cursor as a stream boundary so older delta cursors trigger a reset.
    fn mark_stream_reset(&mut self) {
        self.last_reset_seq = self.next_seq;
    }

    /// Opens and caches an append handle to the active daily log file after symlink checks,
    /// restoring the `@meta` header block when the file was created fresh or truncated empty.
    fn open_active_file(&mut self) -> Result<(), CoreError> {
        let Some(path) = self.active_file_path.as_deref() else {
            return Ok(());
        };
        let mut opened = open_append_log_file(path)?;
        if opened.is_empty {
            let header_lines = format_meta_header_lines(&self.metadata, &self.active_file_name());
            let mut header_bytes = String::new();
            for header_line in header_lines {
                header_bytes.push_str(&header_line);
                header_bytes.push('\n');
            }
            opened.file.write_all(header_bytes.as_bytes())?;
        }
        self.active_file = Some(ActiveLogFile {
            file: opened.file,
            identity: opened.identity,
            pending_bytes: Vec::new(),
        });
        Ok(())
    }

    /// Enforces hard [`MAX_LOG_LINES`] and [`MAX_LOG_FILE_BYTES`] ceilings via rolling 20% pruning,
    /// preferring non-crash eviction first and falling back to oldest `[CRASH]` eviction if required.
    fn prune_buffer_if_needed(&mut self) -> bool {
        let mut pruned_any = false;
        while self.entries.len() > MAX_LOG_LINES || self.buffer_bytes > MAX_LOG_FILE_BYTES {
            let remove_target = (self.entries.len() / 5).max(1);
            let removed = self.drop_oldest_prunable_lines(remove_target, false);
            if removed == 0 {
                let crash_removed = self.drop_oldest_prunable_lines(remove_target, true);
                if crash_removed == 0 {
                    break;
                }
            }
            pruned_any = true;
        }
        pruned_any
    }

    /// Appends one pre-parsed entry into the in-memory ring buffer and updates byte, summary, and
    /// incremental plugin-source counters.
    fn push_entry_unchecked(&mut self, entry: LogLineEntry) {
        let delta = classify_entry_counts(&entry);
        let line_length = entry.text.len().saturating_add(1);
        self.buffer_bytes = self.buffer_bytes.saturating_add(line_length);
        self.total_entries = self.total_entries.saturating_add(delta.total);
        self.warning_count = self.warning_count.saturating_add(delta.warnings);
        self.error_count = self.error_count.saturating_add(delta.errors);
        self.crash_count = self.crash_count.saturating_add(delta.crashes);
        increment_plugin_source_count(&mut self.plugin_source_counts, &entry);
        self.line_bytes.push_back(line_length);
        self.entries.push_back(Arc::new(entry));
    }

    /// Records a sanitized disk persistence failure counter and diagnostic string without throwing.
    fn record_disk_write_error(&mut self, error: &CoreError) {
        self.disk_write_errors = self.disk_write_errors.saturating_add(1);
        let sanitized =
            sanitize_log_text(error.public_message(), self.registered_secrets.as_slice());
        self.last_write_error = Some(sanitized);
    }

    /// Records one formatted line directly without running the per-plugin rate limiter.
    fn record_entry_unchecked(
        &mut self,
        now: &UtcTimestamp,
        level: LogLevel,
        source: &LogSource,
        event: &str,
        fields: &BTreeMap<String, String>,
        message: Option<&str>,
    ) {
        let current_date = now.format_date();
        if current_date != self.active_date {
            let _ = self.initialize_session_file(now, Vec::new());
        }

        let seq = self.allocate_seq();
        let timestamp_iso = now.format_iso8601();
        let entry = build_formatted_log_entry(&LogEntryFormatInput {
            event,
            fields,
            level,
            message,
            secrets: self.registered_secrets.as_slice(),
            seq,
            source,
            timestamp_iso: &timestamp_iso,
        });
        let next_line_bytes = entry.text.len().saturating_add(1);
        let will_prune = self.entries.len().saturating_add(1) > MAX_LOG_LINES
            || self.buffer_bytes.saturating_add(next_line_bytes) > MAX_LOG_FILE_BYTES;
        let requires_full_rewrite = will_prune || level == LogLevel::Crash;

        if !requires_full_rewrite {
            if let Err(error) = self.append_line_to_file(&entry.text, level) {
                if self.last_write_error.is_none() {
                    self.record_disk_write_error(&error);
                }
            }
        }
        self.push_entry_unchecked(entry);
        if requires_full_rewrite {
            let _ = self.prune_buffer_if_needed();
            if let Err(error) = self.write_full_file() {
                self.record_disk_write_error(&error);
            }
        }
        self.has_unnotified_entries = true;
        self.bump_revision();
    }

    /// Internal timestamp-parameterized record implementation handling rate limits, rollover, and persistence.
    fn record_at(
        &mut self,
        now: &UtcTimestamp,
        level: LogLevel,
        source: &LogSource,
        event: &str,
        fields: &BTreeMap<String, String>,
        message: Option<&str>,
    ) -> bool {
        let current_date = now.format_date();
        if current_date != self.active_date {
            let _ = self.initialize_session_file(now, Vec::new());
        }
        if let LogSource::Plugin(plugin_id) = source {
            match self
                .plugin_rate_limiter
                .allow_event(plugin_id, utc_timestamp_seconds(now))
            {
                RateLimitOutcome::Allowed => {}
                RateLimitOutcome::FirstDroppedInWindow => {
                    let mut warn_fields = BTreeMap::new();
                    warn_fields.insert("plugin_id".to_owned(), plugin_id.clone());
                    warn_fields.insert(
                        "limit_per_second".to_owned(),
                        MAX_PLUGIN_LOG_EVENTS_PER_SECOND.to_string(),
                    );
                    self.record_entry_unchecked(
                        now,
                        LogLevel::Warn,
                        &LogSource::CoreSubsystem(LogSubsystem::Plugin),
                        "plugin.log.rate_limited",
                        &warn_fields,
                        Some("Plugin exceeded per-second diagnostic log rate limit."),
                    );
                    return false;
                }
                RateLimitOutcome::Dropped => return false,
            }
        }
        self.record_entry_unchecked(now, level, source, event, fields, message);
        true
    }

    /// Updates `active_file_path` from `log_directory`, `active_date`, `platform`, and `vault_id`.
    fn refresh_active_file_path(&mut self) {
        let file_name = self.active_file_name();
        self.active_file_path = self
            .log_directory
            .as_ref()
            .map(|directory| directory.join(file_name));
    }

    /// Updates configured local log paths using configurable ASCII case folding.
    fn remap_log_directory_prefix_with_case(
        &mut self,
        old_prefix: &Path,
        new_prefix: &Path,
        ignore_ascii_case: bool,
    ) {
        let Some(current_dir) = self.log_directory.as_deref() else {
            return;
        };
        let Some(suffix) = strip_path_prefix_with_case(current_dir, old_prefix, ignore_ascii_case)
        else {
            return;
        };
        let remapped_dir = new_prefix.join(suffix);
        self.flush_and_close_active_file();
        self.log_directory = Some(remapped_dir);
        if self.active_file_path.is_some() {
            self.refresh_active_file_path();
        }
        if let DisabledCleanupState::Cleaned(Some(cleaned)) = &self.cleaned_disabled_directory {
            if let Some(cleaned_suffix) =
                strip_path_prefix_with_case(cleaned, old_prefix, ignore_ascii_case)
            {
                self.cleaned_disabled_directory =
                    DisabledCleanupState::Cleaned(Some(new_prefix.join(cleaned_suffix)));
            }
        }
    }

    /// Replaces any existing leading `@meta` header lines with a fresh header block.
    fn replace_header_block(&mut self) {
        let body_entries: Vec<LogLineEntry> = self
            .entries
            .drain(..)
            .filter(|entry| !entry.is_header && !is_header_line(&entry.text))
            .map(Arc::unwrap_or_clone)
            .collect();
        self.line_bytes.clear();
        self.plugin_source_counts.clear();
        self.buffer_bytes = 0;
        self.total_entries = 0;
        self.warning_count = 0;
        self.error_count = 0;
        self.crash_count = 0;

        self.install_header_lines();
        for mut body_entry in body_entries {
            body_entry.seq = self.allocate_seq();
            self.push_entry_unchecked(body_entry);
        }
        self.mark_stream_reset();
    }

    /// Atomically writes the complete buffered log content to the active daily log file.
    fn write_full_file(&mut self) -> Result<(), CoreError> {
        self.flush_and_close_active_file();
        let Some(path) = self.active_file_path.as_deref() else {
            return Ok(());
        };
        let entry_refs: Vec<&LogLineEntry> = self.entries.iter().map(Arc::as_ref).collect();
        write_full_log_file(path, &entry_refs, self.buffer_bytes)?;
        self.last_write_error = None;
        Ok(())
    }
}

/// Increments the incremental `PLUGIN:<id>` count map when `entry` originated from a plugin.
fn increment_plugin_source_count(counts: &mut BTreeMap<String, usize>, entry: &LogLineEntry) {
    let Some(source) = entry.source_label.as_deref() else {
        return;
    };
    let Some(plugin_id) = source.strip_prefix("PLUGIN:") else {
        return;
    };
    if plugin_id.is_empty() {
        return;
    }
    if let Some(existing) = counts.get_mut(plugin_id) {
        *existing = existing.saturating_add(1);
    } else {
        counts.insert(plugin_id.to_owned(), 1);
    }
}

/// Derives a short deterministic-format hexadecimal session identifier for `@meta` headers.
fn generate_session_id(session_start_utc: &str) -> String {
    let sequence = NEXT_SESSION_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let seed = format!(
        "stratomicon-session:{}:{session_start_utc}:{sequence}",
        std::process::id()
    );
    let digest = sha256_hex(seed.as_bytes());
    digest
        .get(..SESSION_ID_HEX_LENGTH)
        .unwrap_or("00000000")
        .to_owned()
}

impl Default for LogStore {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for LogStore {
    fn drop(&mut self) {
        self.flush_active_file();
    }
}

/// Cached append handle paired with its verified regular-file identity and pending write buffer.
struct ActiveLogFile {
    file: File,
    identity: ActiveLogFileIdentity,
    pending_bytes: Vec<u8>,
}

/// Tracks whether local log file cleanup has already run for the current directory while disabled.
enum DisabledCleanupState {
    Cleaned(Option<PathBuf>),
    Pending,
}

/// Bounded LRU secret registry maintaining longest-first matching order for redaction.
#[derive(Default)]
struct RegisteredSecretSet {
    next_sequence: u64,
    recency: Vec<u64>,
    secrets: Vec<String>,
}

impl RegisteredSecretSet {
    /// Returns registered secrets ordered longest-first for deterministic redaction.
    #[must_use]
    fn as_slice(&self) -> &[String] {
        &self.secrets
    }

    /// Registers or refreshes `secret`, evicting the least-recently-registered entry when full.
    fn register(&mut self, secret: &str) {
        if secret.is_empty() {
            return;
        }
        self.next_sequence = self.next_sequence.saturating_add(1);
        let sequence = self.next_sequence;

        match self.secrets.binary_search_by(|existing| {
            secret
                .len()
                .cmp(&existing.len())
                .then_with(|| existing.as_str().cmp(secret))
        }) {
            Ok(existing_index) => {
                if let Some(slot) = self.recency.get_mut(existing_index) {
                    *slot = sequence;
                }
            }
            Err(mut insert_index) => {
                if self.secrets.len() >= MAX_REGISTERED_SECRETS {
                    if let Some((oldest_index, _)) = self
                        .recency
                        .iter()
                        .enumerate()
                        .min_by_key(|(_, recency)| **recency)
                    {
                        self.secrets.remove(oldest_index);
                        self.recency.remove(oldest_index);
                        if oldest_index < insert_index {
                            insert_index = insert_index.saturating_sub(1);
                        }
                    }
                }
                self.secrets.insert(insert_index, secret.to_owned());
                self.recency.insert(insert_index, sequence);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicU64;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::super::types::{MAX_PLUGIN_LOG_EVENTS_PER_SECOND, MAX_RETAINED_LOG_FILES};
    use super::*;

    static TEST_LOG_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_log_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_LOG_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-log-store-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn disabled_store_writes_nothing_and_enabled_store_persists_filters_and_deletes_on_disable() {
        let dir = unique_log_dir("lifecycle");
        let mut store = LogStore::new();
        store.configure_directory(&dir);
        let _ = store.set_vault_context(Some("/tmp/personal-vault"));

        assert!(!store.record(
            LogLevel::Error,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "should.skip",
            &BTreeMap::new(),
            Some("ignored"),
        ));
        assert!(!dir.exists(), "disabled logger must not create files");

        store.configure_from_settings(true, LogLevel::Info, true);
        assert!(!store.record(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "debug.filtered",
            &BTreeMap::new(),
            None,
        ));
        assert!(store.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "vault.open",
            &BTreeMap::new(),
            None,
        ));
        assert!(store.record(
            LogLevel::Warn,
            &LogSource::Plugin("pdf".to_owned()),
            "pdf.warn",
            &BTreeMap::new(),
            Some("slow parse"),
        ));

        let snapshot = store.snapshot();
        assert!(snapshot.enabled);
        assert!(snapshot.active_file_name.starts_with("stratomicon_"));
        assert!(snapshot.active_file_name.ends_with("_personal-vault.log"));
        assert_eq!(snapshot.warning_count, 1);
        assert_eq!(snapshot.plugin_sources, vec!["pdf".to_owned()]);
        assert!(snapshot.lines.iter().any(|line| line.is_header));
        let active_path = PathBuf::from(
            snapshot
                .active_file_path
                .expect("active file path must exist when enabled"),
        );
        assert!(active_path.is_file());
        let disk_text = fs::read_to_string(&active_path).expect("log file must read");
        assert!(disk_text.contains("[PLUGIN:pdf] pdf.warn"));

        // Seed another vault log to verify global disable cleans all local platform logs.
        let other_vault_log = dir.join(format!(
            "stratomicon_2026-11-28_{}_other-vault.log",
            current_platform_slug()
        ));
        fs::write(&other_vault_log, "other vault entry\n").expect("seed other vault log");

        store.configure_from_settings(true, LogLevel::Info, false);
        assert!(!store.filter_gate().allows_plugin(LogLevel::Error, true));
        assert!(!store.record(
            LogLevel::Error,
            &LogSource::Plugin("pdf".to_owned()),
            "pdf.muted",
            &BTreeMap::new(),
            None,
        ));

        store.configure_from_settings(false, LogLevel::Info, true);
        assert!(
            !active_path.exists(),
            "disabling must remove active local log file"
        );
        assert!(
            !other_vault_log.exists(),
            "global disable must remove all local platform log files"
        );
        assert_eq!(store.snapshot().lines, Vec::new());

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn retention_pruning_enforces_max_days_and_max_files_bounds() {
        let dir = unique_log_dir("retention");
        fs::create_dir_all(&dir).expect("create log dir");
        let platform = current_platform_slug();

        for date in [
            "2020-01-01",
            "2020-01-02",
            "2026-11-20",
            "2026-11-23",
            "2026-11-24",
            "2026-11-25",
            "2026-11-26",
            "2026-11-27",
        ] {
            let file_name = format!("stratomicon_{date}_{platform}_demo.log");
            fs::write(dir.join(file_name), "old line\n").expect("seed log");
        }
        let other_vault = dir.join(format!("stratomicon_2020-01-01_{platform}_other.log"));
        fs::write(&other_vault, "keep other vault\n").expect("seed other vault");

        let mut store = LogStore::new();
        store.configure_directory(&dir);
        let _ = store.set_vault_context(Some("/tmp/demo"));
        store.configure_from_settings(true, LogLevel::Info, true);

        assert!(
            !dir.join(format!("stratomicon_2020-01-01_{platform}_demo.log"))
                .exists(),
            "expired >7d file must be pruned"
        );
        assert!(
            other_vault.exists(),
            "files belonging to other vaults must never be pruned"
        );

        let remaining_demo_files: Vec<_> = fs::read_dir(&dir)
            .expect("read log dir")
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.ends_with(&format!("_{platform}_demo.log")))
            })
            .collect();
        assert!(
            remaining_demo_files.len() <= MAX_RETAINED_LOG_FILES,
            "retained files ({}) must not exceed MAX_RETAINED_LOG_FILES",
            remaining_demo_files.len()
        );

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rolling_pruning_preserves_meta_header_and_crash_entries_and_caps_crash_flood() {
        let mut store = LogStore::new();
        store.configure_from_settings(true, LogLevel::Debug, true);
        let now = UtcTimestamp::now();
        assert!(store.record_at(
            &now,
            LogLevel::Crash,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "crash.unhandled",
            &BTreeMap::new(),
            Some("fatal trap"),
        ));

        for index in 0..(MAX_LOG_LINES + 50) {
            let _ = store.record_at(
                &now,
                LogLevel::Debug,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "flood.entry",
                &BTreeMap::new(),
                Some(&format!("entry {index}")),
            );
        }

        let snapshot = store.snapshot();
        assert!(snapshot.lines.len() <= MAX_LOG_LINES);
        assert!(snapshot.pruned_count > 0);
        assert_eq!(snapshot.crash_count, 1);
        assert!(
            snapshot.lines.iter().any(|entry| entry.is_header),
            "@meta header must survive rolling pruning"
        );
        assert!(
            snapshot
                .lines
                .iter()
                .any(|entry| entry.level == Some(LogLevel::Crash)),
            "[CRASH] entries must survive normal rolling pruning"
        );

        let mut crash_flood_store = LogStore::new();
        crash_flood_store.configure_from_settings(true, LogLevel::Error, true);
        for index in 0..(MAX_LOG_LINES + 100) {
            let _ = crash_flood_store.record_at(
                &now,
                LogLevel::Crash,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "crash.flood",
                &BTreeMap::new(),
                Some(&format!("crash {index}")),
            );
        }
        assert!(
            crash_flood_store.entries.len() <= MAX_LOG_LINES,
            "buffer must never exceed MAX_LOG_LINES under [CRASH] flood"
        );
        assert!(
            crash_flood_store.buffer_bytes <= MAX_LOG_FILE_BYTES,
            "buffer bytes must never exceed MAX_LOG_FILE_BYTES under [CRASH] flood"
        );
        assert!(
            crash_flood_store
                .snapshot()
                .lines
                .iter()
                .any(|entry| entry.is_header),
            "@meta header must remain intact even during crash-eviction pruning"
        );
    }

    #[test]
    fn per_plugin_rate_limiter_caps_bursts_emits_coalesced_warning_and_resets_next_second() {
        let mut store = LogStore::new();
        store.configure_from_settings(true, LogLevel::Debug, true);
        let second_one: UtcTimestamp = "2026-12-06T12:00:00.100Z".parse().expect("valid ts");
        let second_two: UtcTimestamp = "2026-12-06T12:00:01.000Z".parse().expect("valid ts");
        let plugin_a = LogSource::Plugin("spammer".to_owned());
        let plugin_b = LogSource::Plugin("neighbor".to_owned());

        for _ in 0..MAX_PLUGIN_LOG_EVENTS_PER_SECOND {
            assert!(store.record_at(
                &second_one,
                LogLevel::Info,
                &plugin_a,
                "spam.tick",
                &BTreeMap::new(),
                None,
            ));
        }
        assert!(!store.record_at(
            &second_one,
            LogLevel::Info,
            &plugin_a,
            "spam.overflow_1",
            &BTreeMap::new(),
            None,
        ));
        assert!(!store.record_at(
            &second_one,
            LogLevel::Info,
            &plugin_a,
            "spam.overflow_2",
            &BTreeMap::new(),
            None,
        ));

        let snap = store.snapshot();
        assert_eq!(snap.dropped_rate_limited_count, 2);
        assert_eq!(snap.rate_limited_plugins.get("spammer"), Some(&2));
        let rate_warnings: Vec<_> = snap
            .lines
            .iter()
            .filter(|line| line.event.as_deref() == Some("plugin.log.rate_limited"))
            .collect();
        assert_eq!(
            rate_warnings.len(),
            1,
            "must emit exactly one coalesced rate-limit warning per plugin per second"
        );

        assert!(store.record_at(
            &second_one,
            LogLevel::Info,
            &plugin_b,
            "neighbor.ok",
            &BTreeMap::new(),
            None,
        ));
        assert!(store.record_at(
            &second_two,
            LogLevel::Info,
            &plugin_a,
            "spam.next_second",
            &BTreeMap::new(),
            None,
        ));
    }

    #[test]
    fn snapshot_since_returns_incremental_tail_and_resets_after_clear() {
        let mut store = LogStore::new();
        store.configure_from_settings(true, LogLevel::Debug, true);
        let initial = store.snapshot();
        let cursor = initial.latest_seq;
        assert!(cursor > 0);

        let empty_delta = store.snapshot_since(cursor);
        assert!(!empty_delta.reset);
        assert_eq!(empty_delta.lines.len(), 0);
        assert_eq!(empty_delta.latest_seq, cursor);

        assert!(store.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "delta.one",
            &BTreeMap::new(),
            Some("first"),
        ));
        assert!(store.record(
            LogLevel::Warn,
            &LogSource::Plugin("demo".to_owned()),
            "delta.two",
            &BTreeMap::new(),
            Some("second"),
        ));

        let delta = store.snapshot_since(cursor);
        assert!(!delta.reset);
        assert_eq!(delta.lines.len(), 2);
        assert_eq!(delta.lines[0].event.as_deref(), Some("delta.one"));
        assert_eq!(delta.lines[1].event.as_deref(), Some("delta.two"));
        assert_eq!(delta.from_seq, cursor);
        assert_eq!(delta.latest_seq, delta.lines[1].seq);

        let _ = store.clear().expect("clear");
        let after_clear = store.snapshot_since(delta.latest_seq);
        assert!(after_clear.reset, "clear must force consumer reset");
    }

    #[test]
    fn summary_counts_tracks_warnings_errors_and_totals_accurately() {
        let directory = unique_log_dir("summary-counts");
        let mut store = LogStore::new();
        store.configure_directory(&directory);
        let _ = store.set_vault_context(Some("/tmp/counts-vault"));
        store.configure_from_settings(true, LogLevel::Debug, true);
        let now = UtcTimestamp::now();
        assert!(store.record_at(
            &now,
            LogLevel::Warn,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "warn.check",
            &BTreeMap::new(),
            Some("warning payload"),
        ));
        assert!(store.record_at(
            &now,
            LogLevel::Error,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "error.check",
            &BTreeMap::new(),
            Some("error payload"),
        ));
        assert!(store.record_at(
            &now,
            LogLevel::Crash,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "crash.check",
            &BTreeMap::new(),
            Some("crash payload"),
        ));
        assert!(store.record_at(
            &now,
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "info.forged",
            &BTreeMap::new(),
            Some("payload [ERROR] [WARN ] forged"),
        ));

        let summary = store.summary_counts();
        let snapshot = store.snapshot();
        assert_eq!(summary.warning_count, 1);
        assert_eq!(summary.warning_count, snapshot.warning_count);
        assert_eq!(summary.error_count, 2);
        assert_eq!(summary.error_count, snapshot.error_count);
        assert_eq!(snapshot.crash_count, 1);
        assert_eq!(summary.total_entries, snapshot.total_entries);

        let mut reloaded = LogStore::new();
        reloaded.configure_directory(&directory);
        let _ = reloaded.set_vault_context(Some("/tmp/counts-vault"));
        reloaded.configure_from_settings(true, LogLevel::Debug, true);
        let reloaded_summary = reloaded.summary_counts();
        let reloaded_snapshot = reloaded.snapshot();
        assert_eq!(
            reloaded_summary.warning_count,
            reloaded_snapshot.warning_count
        );
        assert_eq!(reloaded_summary.error_count, reloaded_snapshot.error_count);
        assert_eq!(
            reloaded_summary.total_entries,
            reloaded_snapshot.total_entries
        );
        assert_eq!(reloaded_summary.warning_count, 1);
        assert_eq!(reloaded_summary.error_count, 2);
        assert_eq!(reloaded_snapshot.crash_count, 1);
        drop(reloaded);

        for index in 0..(MAX_LOG_LINES + 50) {
            let level = if index % 7 == 0 {
                LogLevel::Warn
            } else if index % 13 == 0 {
                LogLevel::Error
            } else {
                LogLevel::Debug
            };
            let _ = store.record_at(
                &now,
                level,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "prune.entry",
                &BTreeMap::new(),
                None,
            );
        }
        let pruned_summary = store.summary_counts();
        let pruned_snapshot = store.snapshot();
        assert_eq!(pruned_summary.warning_count, pruned_snapshot.warning_count);
        assert_eq!(pruned_summary.error_count, pruned_snapshot.error_count);
        assert_eq!(pruned_summary.total_entries, pruned_snapshot.total_entries);
        assert!(pruned_summary.warning_count > 0);
        assert!(pruned_summary.error_count > 0);

        let cleared = store.clear().expect("clear log store");
        let cleared_summary = store.summary_counts();
        assert_eq!(cleared_summary.total_entries, 0);
        assert_eq!(cleared_summary.warning_count, 0);
        assert_eq!(cleared_summary.error_count, 0);
        assert_eq!(cleared.total_entries, 0);

        drop(store);
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn enabled_should_record_and_default_gate_levels_and_plugins() {
        let core_source = LogSource::CoreSubsystem(LogSubsystem::Core);
        let plugin_source = LogSource::Plugin("pdf".to_owned());

        let mut store = LogStore::default();
        assert!(!store.is_enabled());
        assert!(!store.filter_gate().is_enabled());
        assert!(!store.filter_gate().allows_plugin(LogLevel::Error, true));
        assert!(!store.should_record(LogLevel::Crash, &core_source));
        assert!(!store.should_record(LogLevel::Error, &plugin_source));

        store.configure_from_settings(true, LogLevel::Warn, false);
        assert!(store.is_enabled());
        assert!(!store.filter_gate().allows_plugin(LogLevel::Error, true));
        assert!(!store.should_record(LogLevel::Debug, &core_source));
        assert!(!store.should_record(LogLevel::Info, &core_source));
        assert!(store.should_record(LogLevel::Warn, &core_source));
        assert!(store.should_record(LogLevel::Error, &core_source));
        assert!(store.should_record(LogLevel::Crash, &core_source));
        assert!(!store.should_record(LogLevel::Error, &plugin_source));
        assert!(!store.should_record(LogLevel::Crash, &plugin_source));

        store.configure_from_settings(true, LogLevel::Error, true);
        assert!(!store.filter_gate().allows_plugin(LogLevel::Warn, true));
        assert!(store.filter_gate().allows_plugin(LogLevel::Error, false));
        assert!(!store.should_record(LogLevel::Warn, &plugin_source));
        assert!(store.should_record(LogLevel::Error, &plugin_source));
        assert!(store.should_record(LogLevel::Crash, &plugin_source));
    }

    #[test]
    fn hardened_file_io_rejects_non_files_and_cleans_preexisting_disabled_logs() {
        let directory = unique_log_dir("hardened-io");
        fs::create_dir_all(&directory).expect("create log dir");

        assert!(read_trailing_file_utf8(&directory, MAX_LOG_FILE_BYTES).is_err());

        #[cfg(unix)]
        {
            let target = directory.join("real.log");
            let link = directory.join("symlink.log");
            fs::write(&target, "real content\n").expect("write real target");
            std::os::unix::fs::symlink(&target, &link).expect("create symlink");
            assert!(
                read_trailing_file_utf8(&link, MAX_LOG_FILE_BYTES).is_err(),
                "symlink must be rejected before opening"
            );
        }

        let platform = current_platform_slug();
        let seeded_log = directory.join(format!("stratomicon_2026-11-28_{platform}_cleanup.log"));
        fs::write(&seeded_log, "stale entry\n").expect("seed preexisting log");

        let mut store = LogStore::new();
        store.configure_directory(&directory);
        let _ = store.set_vault_context(Some("/tmp/cleanup"));
        store.configure_from_settings(false, LogLevel::Info, true);
        assert!(
            !seeded_log.exists(),
            "first disabled sync must remove preexisting stream files"
        );
        let revision_after_first = store.summary_counts().revision;
        store.configure_from_settings(false, LogLevel::Info, true);
        assert_eq!(
            store.summary_counts().revision,
            revision_after_first,
            "repeated disabled sync for already-cleaned directory must be a no-op"
        );

        drop(store);
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn flush_and_close_active_file_and_remap_log_directory_prefix_move_stream_cleanly() {
        let workspace = unique_log_dir("remap-relocate");
        let source_vault = workspace.join("vault-a");
        let target_vault = workspace.join("vault-b");
        let source_logs = source_vault.join(".stratomicon").join("logs");
        let target_logs = target_vault.join(".stratomicon").join("logs");

        let mut store = LogStore::new();
        store.configure_directory(&source_logs);
        let _ = store.set_vault_context(Some(&source_vault.to_string_lossy()));
        store.configure_from_settings(true, LogLevel::Info, true);
        assert!(store.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "before.move",
            &BTreeMap::new(),
            None,
        ));
        assert!(
            store.active_file.is_some(),
            "active log file handle must be open after recording"
        );

        store.flush_and_close_active_file();
        assert!(
            store.active_file.is_none(),
            "flush_and_close_active_file must release open OS file handle"
        );

        fs::rename(&source_vault, &target_vault)
            .expect("renaming vault directory must succeed after closing active log file");
        store.remap_log_directory_prefix(&source_vault, &target_vault);
        assert_eq!(store.log_directory(), Some(target_logs.as_path()));
        assert!(store
            .active_file_path
            .as_deref()
            .is_some_and(|path| path.starts_with(&target_logs)));

        assert!(store.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "after.move",
            &BTreeMap::new(),
            None,
        ));
        assert!(
            !source_vault.exists(),
            "post-move log writes must not recreate moved source directory"
        );
        let active_path = store
            .active_file_path
            .clone()
            .expect("remapped active file path");
        let disk_text = fs::read_to_string(&active_path).expect("read remapped log file");
        assert!(disk_text.contains("before.move"));
        assert!(disk_text.contains("after.move"));

        // Verify case-insensitive Windows prefix remapping as well.
        let mut windows_store = LogStore::new();
        windows_store.log_directory = Some(PathBuf::from(r"c:\Vaults\Work\.stratomicon\logs"));
        windows_store.active_file_path = Some(PathBuf::from(
            r"c:\Vaults\Work\.stratomicon\logs\stratomicon_2026-12-26_windows_work.log",
        ));
        windows_store.remap_log_directory_prefix_with_case(
            Path::new(r"C:\vaults\work"),
            Path::new("D:/Archive/Work"),
            true,
        );
        assert_eq!(
            windows_store.log_directory(),
            Some(
                Path::new("D:/Archive/Work")
                    .join(".stratomicon")
                    .join("logs")
                    .as_path()
            )
        );

        drop(store);
        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn underscore_vault_folder_log_files_are_listed_readable_and_deleted_on_disable() {
        let directory = unique_log_dir("underscore-vault");
        let mut store = LogStore::new();
        store.configure_directory(&directory);
        let _ = store.set_vault_context_with_id(Some("/tmp/my_vault"), Some("4wElC0mE1a"));
        store.configure_from_settings(true, LogLevel::Info, true);

        let snapshot = store.snapshot();
        assert!(snapshot.active_file_name.contains("my_vault"));
        let active_path = PathBuf::from(snapshot.active_file_path.expect("active file path"));
        assert!(active_path.is_file());

        let listed = store.list_files().expect("list files");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].file_name, snapshot.active_file_name);
        let _ = store
            .read_file(&snapshot.active_file_name)
            .expect("reading active underscore-vault log file must succeed");

        store.configure_from_settings(false, LogLevel::Info, true);
        assert!(
            !active_path.exists(),
            "disabling logging must delete log files for vaults with underscores in folder names"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn register_secret_evicts_oldest_instead_of_shortest_so_active_basic_password_is_retained() {
        let mut store = LogStore::new();
        store.configure_from_settings(true, LogLevel::Info, true);

        for index in 0..MAX_REGISTERED_SECRETS {
            store.register_secret(&format!("stale-long-bearer-token-value-{index:04}"));
        }

        store.register_secret("MyPass99");
        store.register_secret("YWxpY2U6TXlQYXNzOTk=");

        assert!(store.record(
            LogLevel::Error,
            &LogSource::CoreSubsystem(LogSubsystem::Sync),
            "sync.failed",
            &BTreeMap::new(),
            Some("remote rejected MyPass99 and YWxpY2U6TXlQYXNzOTk="),
        ));

        let snapshot = store.snapshot();
        assert!(
            snapshot
                .lines
                .iter()
                .all(|line| !line.text.contains("MyPass99")),
            "newly registered WebDAV password must not be evicted by longer tokens"
        );
        assert!(snapshot
            .lines
            .iter()
            .all(|line| !line.text.contains("YWxpY2U6TXlQYXNzOTk=")));

        // Re-registering an existing short secret refreshes its recency so subsequent registrations
        // evict older entries first.
        store.register_secret("MyPass99");
        for index in 0..(MAX_REGISTERED_SECRETS - 1) {
            store.register_secret(&format!("newer-long-bearer-token-value-{index:04}"));
        }
        assert!(store.record(
            LogLevel::Error,
            &LogSource::CoreSubsystem(LogSubsystem::Sync),
            "sync.failed.again",
            &BTreeMap::new(),
            Some("still redacting MyPass99 after refresh"),
        ));
        assert!(
            store
                .snapshot()
                .lines
                .iter()
                .all(|line| !line.text.contains("MyPass99")),
            "re-registered short secret must remain protected across MAX_REGISTERED_SECRETS - 1 inserts"
        );
    }

    #[test]
    fn initialize_session_file_bounds_reloaded_lines_to_max_log_lines() {
        let directory = unique_log_dir("reload-line-cap");
        fs::create_dir_all(&directory).expect("create directory");

        let today = UtcTimestamp::now().format_date();
        let platform = current_platform_slug();
        let file_name = format!("stratomicon_{today}_{platform}_demo.log");
        let mut seeded = String::with_capacity(MAX_LOG_LINES * 4 * 16);
        for index in 0..(MAX_LOG_LINES * 4) {
            let _ = std::fmt::Write::write_fmt(&mut seeded, format_args!("line-{index}\n"));
        }
        fs::write(directory.join(&file_name), &seeded).expect("seed oversized-line log");

        let mut direct_store = LogStore::new();
        direct_store.load_existing_lines(&seeded);
        assert!(
            direct_store.entries.len() <= MAX_LOG_LINES,
            "load_existing_lines must cap retained entries ({}) at MAX_LOG_LINES ({MAX_LOG_LINES})",
            direct_store.entries.len()
        );

        let mut store = LogStore::new();
        store.configure_directory(&directory);
        let _ = store.set_vault_context(Some("/tmp/demo"));
        store.configure_from_settings(true, LogLevel::Info, true);

        let snapshot = store.snapshot();
        assert!(
            snapshot.lines.len() <= MAX_LOG_LINES,
            "reloaded buffer ({}) must stay within MAX_LOG_LINES ({MAX_LOG_LINES})",
            snapshot.lines.len()
        );
        assert!(
            snapshot.lines.iter().any(|entry| entry
                .text
                .contains(&format!("line-{}", MAX_LOG_LINES * 4 - 1))),
            "newest reloaded log line must be preserved"
        );

        drop(store);
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn clear_marks_stream_reset_and_bumps_revision_even_when_disk_rewrite_fails() {
        let directory = unique_log_dir("clear-write-fail");
        let mut store = LogStore::new();
        store.configure_directory(&directory);
        let _ = store.set_vault_context(Some("/tmp/demo"));
        store.configure_from_settings(true, LogLevel::Info, true);
        assert!(store.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "before.clear",
            &BTreeMap::new(),
            None,
        ));

        let before = store.snapshot();
        let active_path = PathBuf::from(before.active_file_path.expect("active file path"));
        store.flush_and_close_active_file();
        fs::remove_file(&active_path).expect("remove log file");
        fs::create_dir(&active_path).expect("create blocking directory");
        fs::write(active_path.join("blocker"), b"x").expect("seed blocker");

        assert!(
            store.clear().is_err(),
            "clear must return I/O error when rewrite fails"
        );

        let delta = store.snapshot_since(before.latest_seq);
        assert!(
            delta.reset,
            "cleared stream must force consumer reset even after disk write error"
        );
        assert!(
            delta.revision > before.revision,
            "revision must advance after in-memory clear"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_log_directory_must_not_read_write_list_or_delete_external_files() {
        use std::os::unix::fs::symlink;

        let root = unique_log_dir("symlink-log-dir");
        let outside = root.join("outside");
        let vault_internal = root.join("vault").join(".stratomicon");
        fs::create_dir_all(&outside).expect("create outside dir");
        fs::create_dir_all(&vault_internal).expect("create .stratomicon dir");

        let platform = current_platform_slug();
        let today = UtcTimestamp::now().format_date();
        let outside_today = outside.join(format!("stratomicon_{today}_{platform}_demo.log"));
        let outside_old = outside.join(format!("stratomicon_2020-01-01_{platform}_demo.log"));
        let outside_other = outside.join(format!("stratomicon_2026-11-28_{platform}_other.log"));
        let original_today =
            "2026-12-27T00:00:00.000Z [INFO ] [CORE     ] leaked.secret | message=\"OUTSIDE_SECRET\"\n";
        fs::write(&outside_today, original_today).expect("seed outside today");
        fs::write(&outside_old, "old outside file\n").expect("seed outside old");
        fs::write(&outside_other, "other outside file\n").expect("seed outside other");

        let linked_logs = vault_internal.join("logs");
        symlink(&outside, &linked_logs).expect("symlink .stratomicon/logs -> outside");

        let mut store = LogStore::new();
        store.configure_directory(&linked_logs);
        let _ = store.set_vault_context(Some("/tmp/demo"));
        store.configure_from_settings(true, LogLevel::Info, true);

        let snap = store.snapshot();
        assert!(
            snap.lines
                .iter()
                .all(|line| !line.text.contains("OUTSIDE_SECRET")),
            "symlinked logs dir leaked external file into LogStore snapshot"
        );
        assert_eq!(
            fs::read_to_string(&outside_today).expect("read outside today"),
            original_today,
            "symlinked logs dir must not overwrite external today file"
        );
        assert!(
            outside_old.is_file(),
            "symlinked logs dir deleted external expired file"
        );
        assert!(
            store.list_files().is_err(),
            "list_files must reject symlinked logs dir"
        );
        assert!(
            store
                .read_file(&format!("stratomicon_2026-11-28_{platform}_other.log"))
                .is_err(),
            "read_file must reject symlinked logs dir"
        );
        assert!(
            store.clear().is_err(),
            "clear must reject symlinked logs dir"
        );
        assert!(
            outside_today.is_file(),
            "clear must not delete external files through symlinked logs dir"
        );

        store.configure_from_settings(false, LogLevel::Info, true);
        assert!(
            outside_other.is_file(),
            "disable_and_delete_logs must not delete external files through symlink"
        );
        assert!(
            outside_today.is_file(),
            "disable_and_delete_logs must not delete external today file"
        );

        // Also verify a symlinked enclosing `.stratomicon` parent is rejected.
        let outside_internal = root.join("outside-internal");
        let outside_internal_logs = outside_internal.join("logs");
        fs::create_dir_all(&outside_internal_logs).expect("create outside-internal/logs");
        let internal_target_file =
            outside_internal_logs.join(format!("stratomicon_2026-11-28_{platform}_other.log"));
        fs::write(&internal_target_file, "internal secret\n").expect("seed internal target");
        let vault_two = root.join("vault-two");
        fs::create_dir_all(&vault_two).expect("create vault-two");
        symlink(&outside_internal, vault_two.join(".stratomicon"))
            .expect("symlink .stratomicon -> outside-internal");

        let mut store_two = LogStore::new();
        store_two.configure_directory(&vault_two.join(".stratomicon").join("logs"));
        assert!(
            store_two.list_files().is_err(),
            "list_files must reject symlinked .stratomicon parent"
        );
        assert!(
            store_two
                .read_file(&format!("stratomicon_2026-11-28_{platform}_other.log"))
                .is_err(),
            "read_file must reject symlinked .stratomicon parent"
        );
        store_two.configure_from_settings(false, LogLevel::Info, true);
        assert!(
            internal_target_file.is_file(),
            "disable_and_delete_logs must not delete through symlinked .stratomicon parent"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn store_preserves_pre_attach_lines_tracks_disk_errors_and_resets_stream_counters() {
        let root = unique_log_dir("lifecycle-health");
        fs::create_dir_all(&root).expect("create temp root");
        let valid_dir = root.join("logs");
        let blocking_file = root.join("not-a-directory");
        fs::write(&blocking_file, "blocker").expect("write blocker file");

        let mut store = LogStore::new();
        store.configure_from_settings(true, LogLevel::Debug, true);
        assert!(store.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "startup.early_event",
            &BTreeMap::new(),
            Some("recorded before configure_directory"),
        ));

        // Attaching log directory must preserve buffered pre-attach entries.
        store.configure_directory(&valid_dir);
        let after_attach = store.snapshot();
        assert!(
            after_attach
                .lines
                .iter()
                .any(|line| line.event.as_deref() == Some("startup.early_event")),
            "configure_directory must preserve pre-attach buffered log entries"
        );
        assert!(
            !after_attach.metadata.session_id.is_empty(),
            "session metadata must carry a non-empty session_id"
        );
        assert_eq!(after_attach.metadata.runtime_mode, "local_vault");
        assert!(
            after_attach
                .lines
                .iter()
                .any(|line| line.is_header && line.text.contains("session=")),
            "@meta header must contain session=<id>"
        );
        assert_eq!(after_attach.disk_write_errors, 0);
        assert_eq!(after_attach.last_write_error, None);

        // Trigger rate-limit drop in vault A, then switch to vault B and confirm counters reset.
        let now = UtcTimestamp::now();
        let plugin_source = LogSource::Plugin("noisy".to_owned());
        for _ in 0..(MAX_PLUGIN_LOG_EVENTS_PER_SECOND + 3) {
            let _ = store.record_at(
                &now,
                LogLevel::Info,
                &plugin_source,
                "noisy.tick",
                &BTreeMap::new(),
                None,
            );
        }
        assert_eq!(store.snapshot().dropped_rate_limited_count, 3);
        assert!(store.set_vault_context_with_id(Some("/tmp/vault-b"), Some("v2vaultb01")));
        let vault_b_snapshot = store.snapshot();
        assert_eq!(
            vault_b_snapshot.dropped_rate_limited_count, 0,
            "switching vault streams must reset rate-limit drop counters"
        );
        assert!(
            vault_b_snapshot.rate_limited_plugins.is_empty(),
            "switching vault streams must clear per-plugin drop map"
        );
        assert_eq!(
            vault_b_snapshot.pruned_count, 0,
            "switching vault streams must reset pruned_count"
        );

        // Pointing log directory at a regular file must surface disk_write_errors and last_write_error.
        store.configure_directory(&blocking_file);
        let _ = store.record(
            LogLevel::Warn,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "disk.error_probe",
            &BTreeMap::new(),
            None,
        );
        let errored = store.snapshot();
        assert!(
            errored.disk_write_errors > 0,
            "disk persistence failure must increment disk_write_errors"
        );
        assert!(
            errored.last_write_error.is_some(),
            "disk persistence failure must populate last_write_error"
        );

        // Switching back to a valid directory and recording a line clears last_write_error.
        store.configure_directory(&valid_dir);
        let _ = store.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "disk.recovered",
            &BTreeMap::new(),
            None,
        );
        assert_eq!(store.snapshot().last_write_error, None);

        // Summary counts must include crash_count directly.
        let _ = store.record(
            LogLevel::Crash,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "crash.summary_check",
            &BTreeMap::new(),
            Some("boom"),
        );
        assert_eq!(store.summary_counts().crash_count, 1);

        drop(store);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn snapshot_since_partition_point_and_plugin_source_counts_match_full_scan_across_appends_prunes_and_clears(
    ) {
        let mut store = LogStore::new();
        store.configure_from_settings(true, LogLevel::Debug, true);

        let now = UtcTimestamp::now();
        let alpha = LogSource::Plugin("alpha".to_owned());
        let beta = LogSource::Plugin("beta".to_owned());
        let core = LogSource::CoreSubsystem(LogSubsystem::Core);

        let _ = store.record_at(
            &now,
            LogLevel::Info,
            &alpha,
            "alpha.one",
            &BTreeMap::new(),
            None,
        );
        let cursor_after_alpha = store.snapshot().latest_seq;
        let _ = store.record_at(
            &now,
            LogLevel::Info,
            &core,
            "core.mid",
            &BTreeMap::new(),
            None,
        );
        let _ = store.record_at(
            &now,
            LogLevel::Info,
            &beta,
            "beta.one",
            &BTreeMap::new(),
            None,
        );

        let delta = store.snapshot_since(cursor_after_alpha);
        assert!(
            !delta.reset,
            "incremental delta after valid cursor must not reset"
        );
        assert_eq!(delta.lines.len(), 2);
        assert_eq!(delta.lines[0].event.as_deref(), Some("core.mid"));
        assert_eq!(delta.lines[1].event.as_deref(), Some("beta.one"));
        assert_eq!(
            delta.plugin_sources,
            vec!["alpha".to_owned(), "beta".to_owned()]
        );

        let empty_delta = store.snapshot_since(delta.latest_seq);
        assert!(!empty_delta.reset);
        assert_eq!(empty_delta.lines.len(), 0);

        // Push enough lines to force rolling 20% prune evicting early `alpha` entry while
        // keeping newer `beta` entries; verify incremental plugin_sources matches linear scan.
        let later = UtcTimestamp {
            second: (now.second + 10) % 60,
            minute: now.minute + u8::from(now.second >= 50),
            ..now
        };
        for index in 0..MAX_LOG_LINES {
            let source = if index + 5 >= MAX_LOG_LINES {
                &beta
            } else {
                &core
            };
            let _ = store.record_at(
                &later,
                LogLevel::Info,
                source,
                "bulk.line",
                &BTreeMap::new(),
                None,
            );
        }

        let after_prune = store.snapshot();
        assert!(after_prune.pruned_count > 0, "expected rolling 20% prune");
        let expected_plugins: Vec<String> = {
            let mut set = std::collections::BTreeSet::new();
            for line in &after_prune.lines {
                if let Some(id) = line
                    .source_label
                    .as_deref()
                    .and_then(|label| label.strip_prefix("PLUGIN:"))
                {
                    if !id.is_empty() {
                        set.insert(id.to_owned());
                    }
                }
            }
            set.into_iter().collect()
        };
        assert_eq!(
            after_prune.plugin_sources, expected_plugins,
            "incremental plugin_source_counts must match linear scan after rolling prune"
        );
        assert_eq!(after_prune.plugin_sources, vec!["beta".to_owned()]);

        // Pre-prune cursor must request a full reset; post-prune cursor returns exact tail.
        let stale_delta = store.snapshot_since(cursor_after_alpha);
        assert!(
            stale_delta.reset,
            "stale pre-prune cursor must trigger reset"
        );

        let post_prune_cursor = after_prune.latest_seq;
        let _ = store.record_at(
            &later,
            LogLevel::Warn,
            &alpha,
            "alpha.back",
            &BTreeMap::new(),
            None,
        );
        let tail_delta = store.snapshot_since(post_prune_cursor);
        assert!(!tail_delta.reset);
        assert_eq!(tail_delta.lines.len(), 1);
        assert_eq!(tail_delta.lines[0].event.as_deref(), Some("alpha.back"));
        assert_eq!(
            tail_delta.plugin_sources,
            vec!["alpha".to_owned(), "beta".to_owned()]
        );

        // Clear resets plugin_sources and forces reset on prior cursors.
        let cleared = store.clear().expect("clear log store");
        assert_eq!(cleared.plugin_sources.len(), 0);
        let after_clear_delta = store.snapshot_since(tail_delta.latest_seq);
        assert!(after_clear_delta.reset);
        assert_eq!(after_clear_delta.plugin_sources.len(), 0);
    }

    #[test]
    fn trace_level_gates_below_debug_formats_fixed_width_and_batches_flushes() {
        let dir = unique_log_dir("trace-level");
        let mut store = LogStore::new();
        let gate = store.filter_gate();
        let core_source = LogSource::CoreSubsystem(LogSubsystem::Ui);
        let plugin_source = LogSource::Plugin("app-media".to_owned());

        store.configure_directory(&dir);
        store.configure_from_settings(true, LogLevel::Info, true);
        assert!(!gate.allows_core(LogLevel::Trace));
        assert!(!gate.allows_core(LogLevel::Debug));
        assert!(gate.allows_core(LogLevel::Info));
        assert!(!gate.allows_plugin(LogLevel::Trace, false));
        assert!(!store.record(
            LogLevel::Trace,
            &core_source,
            "shell.window.focus_changed",
            &BTreeMap::new(),
            None,
        ));
        assert!(!store.record(
            LogLevel::Debug,
            &core_source,
            "shell.debug.skip",
            &BTreeMap::new(),
            None,
        ));

        store.configure_from_settings(true, LogLevel::Debug, true);
        assert!(!gate.allows_core(LogLevel::Trace));
        assert!(gate.allows_core(LogLevel::Debug));
        assert!(!store.record(
            LogLevel::Trace,
            &core_source,
            "shell.window.focus_changed",
            &BTreeMap::new(),
            None,
        ));
        assert!(store.record(
            LogLevel::Debug,
            &core_source,
            "shell.debug.kept",
            &BTreeMap::new(),
            None,
        ));

        store.configure_from_settings(true, LogLevel::Trace, true);
        assert!(gate.allows_core(LogLevel::Trace));
        assert!(gate.allows_plugin(LogLevel::Trace, false));

        let mut fields = BTreeMap::new();
        fields.insert("window_id".to_owned(), "win-2".to_owned());
        fields.insert("trigger".to_owned(), "pointerdown".to_owned());
        assert!(store.record(
            LogLevel::Trace,
            &core_source,
            "shell.window.focus_changed",
            &fields,
            None,
        ));
        assert!(store.record(
            LogLevel::Trace,
            &plugin_source,
            "media.trace.tick",
            &BTreeMap::new(),
            None,
        ));

        store.flush_active_file();
        let snapshot = store.snapshot();
        assert_eq!(snapshot.minimum_level, LogLevel::Trace);
        assert_eq!(snapshot.warning_count, 0);
        assert_eq!(snapshot.error_count, 0);
        assert_eq!(snapshot.crash_count, 0);
        let trace_entry = snapshot
            .lines
            .iter()
            .find(|entry| entry.event.as_deref() == Some("shell.window.focus_changed"))
            .expect("trace entry must be present");
        assert_eq!(trace_entry.level, Some(LogLevel::Trace));
        assert!(trace_entry.text.contains(" [TRACE] [UI       ] "));
        assert_eq!(
            trace_entry.fields.get("window_id").map(String::as_str),
            Some("win-2")
        );

        let file_content = store
            .read_file(&snapshot.active_file_name)
            .expect("read persisted trace log file");
        let persisted_trace = file_content
            .lines
            .iter()
            .find(|entry| entry.event.as_deref() == Some("shell.window.focus_changed"))
            .expect("persisted trace entry must round-trip from disk");
        assert_eq!(persisted_trace.level, Some(LogLevel::Trace));
        assert_eq!(persisted_trace.fields, trace_entry.fields);

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deferred_queue_retains_2048_entries_and_emits_coalesced_drop_warning_on_overflow() {
        let mut store = LogStore::new();
        store.configure_from_settings(true, LogLevel::Trace, true);
        store.clear_unnotified_entries();

        let queue = DeferredLogQueue::new(store.filter_gate());
        assert!(queue.start_trace_span().is_active());

        let total_sent = MAX_DEFERRED_LOG_ENTRIES + 7;
        for index in 0..total_sent {
            assert!(queue.record_lazy(
                LogLevel::Trace,
                LogSubsystem::Index,
                "index.deferred.item",
                None,
                |fields| {
                    fields.insert("idx".to_owned(), index.to_string());
                },
            ));
        }

        assert!(queue.drain_into(&mut store));
        assert!(
            store.has_unnotified_entries(),
            "draining deferred entries must mark unnotified entries pending"
        );
        store.clear_unnotified_entries();
        assert!(!store.has_unnotified_entries());

        let snapshot = store.snapshot();
        let drop_warnings: Vec<&LogLineEntry> = snapshot
            .lines
            .iter()
            .filter(|entry| entry.event.as_deref() == Some("logging.deferred.dropped"))
            .collect();
        assert_eq!(
            drop_warnings.len(),
            1,
            "deferred queue overflow must emit exactly one coalesced drop warning"
        );
        assert_eq!(
            drop_warnings[0].fields.get("dropped").map(String::as_str),
            Some("7")
        );
        assert_eq!(
            drop_warnings[0].fields.get("capacity").map(String::as_str),
            Some("2048")
        );
        let drained_items = snapshot
            .lines
            .iter()
            .filter(|entry| entry.event.as_deref() == Some("index.deferred.item"))
            .count();
        assert_eq!(drained_items, MAX_DEFERRED_LOG_ENTRIES);
    }

    #[test]
    fn debug_batch_flushes_after_max_age_and_recovers_after_in_place_truncate() {
        let dir = unique_log_dir("age-flush-and-truncate");
        let mut store = LogStore::new();
        store.configure_directory(&dir);
        store.configure_from_settings(true, LogLevel::Debug, true);
        let cleared = store.clear().expect("clear log store");
        let active_path = PathBuf::from(cleared.active_file_path.expect("active log path"));

        assert!(store.record(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "debug.age.first",
            &BTreeMap::new(),
            None,
        ));
        assert!(
            store.unflushed_debug_lines == 1 && store.first_unflushed_debug_at.is_some(),
            "first Debug line after clear should start a bounded flush batch"
        );

        // Simulate elapsed time >= MAX_UNFLUSHED_DEBUG_AGE without sleeping.
        store.first_unflushed_debug_at = Instant::now()
            .checked_sub(MAX_UNFLUSHED_DEBUG_AGE + Duration::from_millis(50))
            .or(store.first_unflushed_debug_at);
        assert!(store.record(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "debug.age.second",
            &BTreeMap::new(),
            None,
        ));
        assert_eq!(
            store.unflushed_debug_lines, 0,
            "second Debug line past MAX_UNFLUSHED_DEBUG_AGE must flush immediately"
        );
        let disk_after_age = fs::read_to_string(&active_path).expect("read disk after age flush");
        assert!(disk_after_age.contains("debug.age.first"));
        assert!(disk_after_age.contains("debug.age.second"));

        // Buffer one Debug line, then externally truncate the file to 0 bytes in place.
        // Dropping the invalidated handle must NOT flush stale pre-truncate bytes back into
        // the truncated file, and the next write must restore @meta headers cleanly at byte 0.
        assert!(store.record(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "debug.pre.truncate.buffered",
            &BTreeMap::new(),
            None,
        ));
        assert_eq!(store.unflushed_debug_lines, 1);
        fs::write(&active_path, b"").expect("truncate active log in place");
        assert!(store.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "after.inplace.truncate",
            &BTreeMap::new(),
            None,
        ));
        let disk_after_truncate =
            fs::read_to_string(&active_path).expect("read disk after in-place truncate");
        assert!(
            disk_after_truncate.starts_with(super::super::types::LOG_HEADER_START_BANNER),
            "header banner must be restored at byte 0 after in-place truncation"
        );
        assert!(
            disk_after_truncate.contains("@meta format=1"),
            "meta header line must be restored after in-place truncation"
        );
        assert!(
            !disk_after_truncate.contains("debug.pre.truncate.buffered"),
            "stale pre-truncate buffered bytes must not be flushed back into truncated file"
        );
        assert!(disk_after_truncate.contains("after.inplace.truncate"));

        // Explicit flush after an external truncation must also discard stale buffered bytes.
        assert!(store.record(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "debug.before.flush.truncate",
            &BTreeMap::new(),
            None,
        ));
        assert_eq!(store.unflushed_debug_lines, 1);
        fs::write(&active_path, b"").expect("truncate active log before explicit flush");
        store.flush_active_file();
        assert_eq!(store.unflushed_debug_lines, 0);
        let disk_after_truncated_flush =
            fs::read_to_string(&active_path).expect("read disk after truncated flush");
        assert!(
            disk_after_truncated_flush.is_empty(),
            "flush_active_file must not flush stale bytes into an externally truncated file"
        );

        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }
}
