// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Stateful core diagnostic logger with bounded memory buffer, rolling 20% pruning,
//! dated daily file persistence, 7-day / 5-file retention pruning, and secure deletion.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Error as IoError, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering};
use std::sync::Arc;

use stratomicon_library::{parse_utc_date_days, sanitize_slug_token, UtcTimestamp};

use crate::error::CoreError;
use crate::logging::types::{
    format_log_file_name, format_log_line, format_meta_header_lines, is_header_line,
    parse_log_line_entry, LogLevel, LogLineEntry, LogMetadata, LogSnapshot, LogSource,
    LogSubsystem, LOG_FILE_PREFIX, LOG_FILE_SUFFIX, MAX_LOG_FILE_BYTES, MAX_LOG_LINES,
    MAX_REGISTERED_SECRETS, MAX_RETAINED_LOG_DAYS, MAX_RETAINED_LOG_FILES,
};
use crate::runtime::CORE_VERSION;

/// Bit flag indicating diagnostic logging is enabled inside [`LogFilterGate`].
const LOG_GATE_ENABLED_BIT: u8 = 0b1000_0000;

/// Bit mask encoding the active minimum [`LogLevel::rank`] inside [`LogFilterGate`].
const LOG_GATE_LEVEL_MASK: u8 = 0b0000_0111;

/// Monotonic sequence counter disambiguating temporary atomic-write log filenames within a process.
static TEMP_FILE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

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

    /// Creates a new filter gate initialized from `enabled` and `minimum_level`.
    #[must_use]
    fn new(enabled: bool, minimum_level: LogLevel) -> Self {
        Self(Arc::new(AtomicU8::new(Self::encode(
            enabled,
            minimum_level,
        ))))
    }

    /// Encodes enabled state and minimum level rank into a single atomic byte.
    #[must_use]
    const fn encode(enabled: bool, minimum_level: LogLevel) -> u8 {
        let enabled_bit = if enabled { LOG_GATE_ENABLED_BIT } else { 0 };
        enabled_bit | (minimum_level.rank() & LOG_GATE_LEVEL_MASK)
    }

    /// Publishes updated `enabled` and `minimum_level` state for lock-free readers.
    fn store(&self, enabled: bool, minimum_level: LogLevel) {
        self.0
            .store(Self::encode(enabled, minimum_level), Ordering::Relaxed);
    }
}

/// Core-owned diagnostic logger coordinating in-memory buffers and local daily log files.
pub struct LogStore {
    active_date: String,
    active_file: Option<BufWriter<File>>,
    active_file_path: Option<PathBuf>,
    buffer_bytes: usize,
    cleaned_disabled_stream: Option<DisabledStreamKey>,
    enabled: bool,
    error_count: usize,
    filter_gate: LogFilterGate,
    include_plugins: bool,
    line_bytes: Vec<usize>,
    lines: Vec<String>,
    log_directory: Option<PathBuf>,
    metadata: LogMetadata,
    minimum_level: LogLevel,
    registered_secrets: Vec<String>,
    revision: u64,
    total_entries: usize,
    warning_count: usize,
}

impl LogStore {
    /// Creates a disabled [`LogStore`] with zero filesystem side effects.
    #[must_use]
    pub fn new() -> Self {
        let now = UtcTimestamp::now();
        Self {
            active_date: now.format_date(),
            active_file: None,
            active_file_path: None,
            buffer_bytes: 0,
            cleaned_disabled_stream: None,
            enabled: false,
            error_count: 0,
            filter_gate: LogFilterGate::new(false, LogLevel::Info),
            include_plugins: true,
            line_bytes: Vec::new(),
            lines: Vec::new(),
            log_directory: None,
            metadata: LogMetadata {
                app_version: CORE_VERSION.to_owned(),
                include_plugins: true,
                minimum_level: LogLevel::Info,
                platform: current_platform_slug().to_owned(),
                session_start_utc: now.format_iso8601(),
                vault_id: "app".to_owned(),
            },
            minimum_level: LogLevel::Info,
            registered_secrets: Vec::new(),
            revision: 0,
            total_entries: 0,
            warning_count: 0,
        }
    }

    /// Clears buffered lines and removes local log files for the active stream.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when reinitializing the active log file fails.
    pub fn clear(&mut self) -> Result<LogSnapshot, CoreError> {
        self.active_file = None;
        self.clear_buffer();
        if let Some(directory) = self.log_directory.as_deref() {
            let _ = delete_stream_log_files(
                directory,
                &self.metadata.platform,
                &self.metadata.vault_id,
            );
        }
        if self.enabled {
            let now = UtcTimestamp::now();
            self.active_date = now.format_date();
            self.metadata.session_start_utc = now.format_iso8601();
            self.refresh_active_file_path();
            self.install_header_lines();
            self.write_full_file()?;
        }
        self.bump_revision();
        Ok(self.snapshot())
    }

    /// Configures the local directory storing daily `stratomicon_*.log` files.
    pub fn configure_directory(&mut self, directory: &Path) {
        if self.log_directory.as_deref() != Some(directory) {
            self.active_file = None;
            self.log_directory = Some(directory.to_path_buf());
            self.cleaned_disabled_stream = None;
        }
        if self.enabled {
            let now = UtcTimestamp::now();
            self.initialize_session_file(&now);
        }
    }

    /// Synchronizes enabled state, minimum level, and plugin logging toggle from `config.nom`.
    pub fn configure_from_settings(
        &mut self,
        enabled: bool,
        minimum_level: LogLevel,
        include_plugins: bool,
    ) {
        let was_enabled = self.enabled;
        let settings_changed =
            self.minimum_level != minimum_level || self.include_plugins != include_plugins;

        self.minimum_level = minimum_level;
        self.include_plugins = include_plugins;
        self.metadata.minimum_level = minimum_level;
        self.metadata.include_plugins = include_plugins;

        if !enabled {
            self.filter_gate.store(false, minimum_level);
            if !was_enabled && self.is_stream_already_cleaned() {
                return;
            }
            self.disable_and_delete_logs();
            return;
        }

        self.enabled = true;
        self.filter_gate.store(true, minimum_level);
        self.cleaned_disabled_stream = None;
        let now = UtcTimestamp::now();
        if !was_enabled {
            self.initialize_session_file(&now);
            let mut fields = BTreeMap::new();
            fields.insert("level".to_owned(), minimum_level.label().to_owned());
            fields.insert("include_plugins".to_owned(), include_plugins.to_string());
            let _ = self.record_at(
                &now,
                LogLevel::Info,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "session.start",
                &fields,
                None,
            );
            return;
        }

        if settings_changed {
            self.replace_header_block();
            let _ = self.write_full_file();
            let mut fields = BTreeMap::new();
            fields.insert("level".to_owned(), minimum_level.label().to_owned());
            fields.insert("include_plugins".to_owned(), include_plugins.to_string());
            let _ = self.record_at(
                &now,
                LogLevel::Info,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "logging.config",
                &fields,
                None,
            );
        }
    }

    /// Returns a cloned lock-free [`LogFilterGate`] tracking this logger's active threshold.
    #[must_use]
    pub fn filter_gate(&self) -> LogFilterGate {
        self.filter_gate.clone()
    }

    /// Returns true when diagnostic logging is currently enabled.
    #[must_use]
    pub const fn is_enabled(&self) -> bool {
        self.enabled
    }

    /// Records a structured diagnostic event if active settings permit `level` and `source`.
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
        if secret.is_empty() {
            return;
        }
        if let Some(existing_index) = self
            .registered_secrets
            .iter()
            .position(|existing| existing == secret)
        {
            self.registered_secrets.remove(existing_index);
        } else if self.registered_secrets.len() >= MAX_REGISTERED_SECRETS {
            self.registered_secrets.pop();
        }
        self.registered_secrets.push(secret.to_owned());
        self.registered_secrets.sort_unstable_by(|left, right| {
            right.len().cmp(&left.len()).then_with(|| left.cmp(right))
        });
    }

    /// Updates the active vault context used for dated log filenames and `@meta` headers.
    pub fn set_vault_context(&mut self, vault_path: Option<&str>) {
        let next_vault_id = derive_vault_slug(vault_path);
        if self.metadata.vault_id == next_vault_id {
            return;
        }
        self.active_file = None;
        self.metadata.vault_id = next_vault_id;
        self.cleaned_disabled_stream = None;
        if self.enabled {
            let now = UtcTimestamp::now();
            self.initialize_session_file(&now);
        }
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

    /// Builds a complete immutable [`LogSnapshot`] for the host UI or `app-log` Core plugin.
    #[must_use]
    pub fn snapshot(&self) -> LogSnapshot {
        let active_file_name = self.active_file_name();
        let mut parsed_lines = Vec::with_capacity(self.lines.len());
        let mut total_entries: usize = 0;
        let mut warning_count: usize = 0;
        let mut error_count: usize = 0;
        let mut plugin_set = BTreeSet::new();

        for raw_line in &self.lines {
            let entry = parse_log_line_entry(raw_line);
            count_parsed_entry(
                &entry,
                &mut total_entries,
                &mut warning_count,
                &mut error_count,
                &mut plugin_set,
            );
            parsed_lines.push(entry);
        }

        let header_summary = format!(
            "{} · v{} ({}) · {} · {}",
            active_file_name,
            self.metadata.app_version,
            self.metadata.platform,
            self.metadata.vault_id,
            self.minimum_level.label()
        );

        LogSnapshot {
            active_file_name,
            active_file_path: self
                .active_file_path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            enabled: self.enabled,
            error_count,
            header_summary,
            include_plugins: self.include_plugins,
            lines: parsed_lines,
            metadata: self.metadata.clone(),
            minimum_level: self.minimum_level,
            plugin_sources: plugin_set.into_iter().collect(),
            revision: self.revision,
            total_entries,
            warning_count,
        }
    }

    /// Returns lightweight `O(1)` zero-allocation counters for emitting `CoreEvent::LogsUpdated`.
    #[must_use]
    pub(crate) const fn summary_counts(&self) -> LogSummaryCounts {
        LogSummaryCounts {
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

    /// Appends one line to the cached daily log file handle without rewriting earlier bytes.
    fn append_line_to_file(&mut self, line: &str) -> Result<(), CoreError> {
        if self.active_file.is_none() {
            self.open_active_file()?;
        }
        let Some(writer) = self.active_file.as_mut() else {
            return Ok(());
        };
        let write_result = writer
            .write_all(line.as_bytes())
            .and_then(|()| writer.write_all(b"\n"))
            .and_then(|()| writer.flush());
        if let Err(error) = write_result {
            self.active_file = None;
            return Err(CoreError::Io(error));
        }
        Ok(())
    }

    /// Increments the snapshot revision counter monotonically.
    fn bump_revision(&mut self) {
        self.revision = self.revision.saturating_add(1);
    }

    /// Clears all in-memory buffered lines and resets byte and summary counters.
    fn clear_buffer(&mut self) {
        self.lines.clear();
        self.line_bytes.clear();
        self.buffer_bytes = 0;
        self.total_entries = 0;
        self.warning_count = 0;
        self.error_count = 0;
    }

    /// Disables logging, clears memory buffers, and deletes all local log files for this stream.
    fn disable_and_delete_logs(&mut self) {
        self.enabled = false;
        self.filter_gate.store(false, self.minimum_level);
        self.active_file = None;
        self.clear_buffer();
        if let Some(directory) = self.log_directory.as_deref() {
            let _ = delete_stream_log_files(
                directory,
                &self.metadata.platform,
                &self.metadata.vault_id,
            );
        }
        self.active_file_path = None;
        self.cleaned_disabled_stream = Some(DisabledStreamKey {
            log_directory: self.log_directory.clone(),
            vault_id: self.metadata.vault_id.clone(),
        });
        self.bump_revision();
    }

    /// Drops up to `target_count` oldest non-header, non-crash lines from memory.
    fn drop_oldest_prunable_lines(&mut self, target_count: usize) -> usize {
        let mut kept_lines = Vec::with_capacity(self.lines.len());
        let mut kept_bytes = Vec::with_capacity(self.line_bytes.len());
        let mut next_total_bytes: usize = 0;
        let mut next_total_entries: usize = 0;
        let mut next_warning_count: usize = 0;
        let mut next_error_count: usize = 0;
        let mut removed: usize = 0;

        for (line, byte_length) in self.lines.drain(..).zip(self.line_bytes.drain(..)) {
            let protected =
                is_header_line(&line) || parse_line_level(&line) == Some(LogLevel::Crash);
            if !protected && removed < target_count {
                removed += 1;
                continue;
            }
            let delta = classify_line_counts(&line);
            next_total_bytes = next_total_bytes.saturating_add(byte_length);
            next_total_entries = next_total_entries.saturating_add(delta.total);
            next_warning_count = next_warning_count.saturating_add(delta.warnings);
            next_error_count = next_error_count.saturating_add(delta.errors);
            kept_lines.push(line);
            kept_bytes.push(byte_length);
        }

        self.lines = kept_lines;
        self.line_bytes = kept_bytes;
        self.buffer_bytes = next_total_bytes;
        self.total_entries = next_total_entries;
        self.warning_count = next_warning_count;
        self.error_count = next_error_count;
        removed
    }

    /// Initializes or reloads today's dated log file, pruning expired files first.
    fn initialize_session_file(&mut self, now: &UtcTimestamp) {
        self.active_file = None;
        self.active_date = now.format_date();
        self.metadata.session_start_utc = now.format_iso8601();
        self.clear_buffer();
        self.refresh_active_file_path();

        if let Some(directory) = self.log_directory.clone() {
            let _ = fs::create_dir_all(&directory);
            let _ = prune_expired_log_files(
                &directory,
                &self.metadata.platform,
                &self.metadata.vault_id,
                now.days_since_epoch(),
            );
            if let Some(path) = self.active_file_path.clone() {
                if let Ok(existing_text) = read_trailing_file_utf8(&path, MAX_LOG_FILE_BYTES) {
                    self.load_existing_lines(&existing_text);
                }
            }
        }

        self.replace_header_block();
        let _ = self.prune_buffer_if_needed();
        let _ = self.write_full_file();
        let _ = self.open_active_file();
        self.bump_revision();
    }

    /// Inserts fresh `@meta` header lines into an empty buffer.
    fn install_header_lines(&mut self) {
        let header_lines = format_meta_header_lines(&self.metadata, &self.active_file_name());
        for header_line in header_lines {
            self.push_line_unchecked(header_line);
        }
    }

    /// Returns true when disk cleanup already ran for the current `(log_directory, vault_id)`.
    fn is_stream_already_cleaned(&self) -> bool {
        self.cleaned_disabled_stream
            .as_ref()
            .is_some_and(|cleaned| {
                cleaned.log_directory == self.log_directory
                    && cleaned.vault_id == self.metadata.vault_id
            })
    }

    /// Loads non-empty lines from an existing same-day log file into memory.
    fn load_existing_lines(&mut self, content: &str) {
        for raw_line in content.lines() {
            if !raw_line.is_empty() {
                self.push_line_unchecked(raw_line.to_owned());
            }
        }
    }

    /// Opens and caches a buffered append handle to the active daily log file after symlink checks.
    fn open_active_file(&mut self) -> Result<(), CoreError> {
        let Some(path) = self.active_file_path.as_deref() else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        if let Ok(existing_metadata) = fs::symlink_metadata(path) {
            let file_type = existing_metadata.file_type();
            if file_type.is_symlink() || !file_type.is_file() {
                return Err(CoreError::Io(IoError::new(
                    ErrorKind::InvalidInput,
                    "Diagnostic log file must be a regular non-symlink file.",
                )));
            }
        }
        let file = OpenOptions::new().create(true).append(true).open(path)?;
        if !file.metadata()?.is_file() {
            return Err(CoreError::Io(IoError::new(
                ErrorKind::InvalidInput,
                "Diagnostic log file must be a regular file.",
            )));
        }
        self.active_file = Some(BufWriter::new(file));
        Ok(())
    }

    /// Enforces [`MAX_LOG_LINES`] and [`MAX_LOG_FILE_BYTES`] via rolling 20% pruning while
    /// preserving `@meta` headers and `[CRASH]` entries.
    fn prune_buffer_if_needed(&mut self) -> bool {
        let mut pruned_any = false;
        while self.lines.len() > MAX_LOG_LINES || self.buffer_bytes > MAX_LOG_FILE_BYTES {
            let remove_target = (self.lines.len() / 5).max(1);
            let removed = self.drop_oldest_prunable_lines(remove_target);
            if removed == 0 {
                break;
            }
            pruned_any = true;
        }
        pruned_any
    }

    /// Appends one line into the in-memory buffer and updates byte and summary counters.
    fn push_line_unchecked(&mut self, line: String) {
        let delta = classify_line_counts(&line);
        let line_length = line.len().saturating_add(1);
        self.buffer_bytes = self.buffer_bytes.saturating_add(line_length);
        self.total_entries = self.total_entries.saturating_add(delta.total);
        self.warning_count = self.warning_count.saturating_add(delta.warnings);
        self.error_count = self.error_count.saturating_add(delta.errors);
        self.line_bytes.push(line_length);
        self.lines.push(line);
    }

    /// Internal timestamp-parameterized record implementation handling daily rollover and persistence.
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
            self.initialize_session_file(now);
        }

        let formatted = format_log_line(
            &now.format_iso8601(),
            level,
            source,
            event,
            fields,
            message,
            &self.registered_secrets,
        );
        let next_line_bytes = formatted.len().saturating_add(1);
        let will_prune = self.lines.len().saturating_add(1) > MAX_LOG_LINES
            || self.buffer_bytes.saturating_add(next_line_bytes) > MAX_LOG_FILE_BYTES;
        let requires_full_rewrite = will_prune || level == LogLevel::Crash;

        if !requires_full_rewrite {
            let _ = self.append_line_to_file(&formatted);
        }
        self.push_line_unchecked(formatted);
        if requires_full_rewrite {
            let _ = self.prune_buffer_if_needed();
            let _ = self.write_full_file();
        }
        self.bump_revision();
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

    /// Replaces any existing leading `@meta` header lines with a fresh header block.
    fn replace_header_block(&mut self) {
        let body_lines: Vec<String> = self
            .lines
            .drain(..)
            .filter(|line| !is_header_line(line))
            .collect();
        self.line_bytes.clear();
        self.buffer_bytes = 0;
        self.total_entries = 0;
        self.warning_count = 0;
        self.error_count = 0;

        self.install_header_lines();
        for body_line in body_lines {
            self.push_line_unchecked(body_line);
        }
    }

    /// Atomically writes the complete buffered log content to the active daily log file.
    fn write_full_file(&mut self) -> Result<(), CoreError> {
        self.active_file = None;
        let Some(path) = self.active_file_path.as_deref() else {
            return Ok(());
        };
        let Some(parent) = path.parent() else {
            return Ok(());
        };
        fs::create_dir_all(parent)?;

        let mut payload = String::with_capacity(self.buffer_bytes);
        for line in &self.lines {
            payload.push_str(line);
            payload.push('\n');
        }

        let process_id = process::id();
        let sequence = TEMP_FILE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let temporary_path = parent.join(format!(".stratomicon-log-tmp-{process_id}-{sequence}"));
        let mut temporary_file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary_path)?;
        let write_result = temporary_file
            .write_all(payload.as_bytes())
            .and_then(|()| temporary_file.flush());
        drop(temporary_file);
        if let Err(error) = write_result {
            let _ = fs::remove_file(&temporary_path);
            return Err(CoreError::Io(error));
        }
        if let Err(error) = fs::rename(&temporary_path, path) {
            let _ = fs::remove_file(&temporary_path);
            return Err(CoreError::Io(error));
        }
        Ok(())
    }
}

impl Default for LogStore {
    fn default() -> Self {
        Self::new()
    }
}

/// Compact zero-allocation counters describing the active [`LogStore`] buffer.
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

/// Identifies a `(log_directory, vault_id)` stream already cleaned on disk while logging is disabled.
#[derive(Clone, Debug, Eq, PartialEq)]
struct DisabledStreamKey {
    log_directory: Option<PathBuf>,
    vault_id: String,
}

/// Zero-allocation counter contribution computed for one buffered diagnostic log line.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct LineCountDelta {
    errors: usize,
    total: usize,
    warnings: usize,
}

/// Classifies one formatted diagnostic line into entry, warning, and error counter deltas.
fn classify_line_counts(line: &str) -> LineCountDelta {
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

/// Lists dated log files belonging strictly to `(platform, vault_id)` as `(epoch_days, path)`.
fn collect_stream_log_files(
    directory: &Path,
    platform: &str,
    vault_id: &str,
) -> Result<Vec<(i64, PathBuf)>, CoreError> {
    let safe_platform = sanitize_slug_token(platform, "unknown", 24);
    let safe_vault = sanitize_slug_token(vault_id, "app", 48);
    let expected_tail = format!("_{safe_platform}_{safe_vault}{LOG_FILE_SUFFIX}");
    let mut matched = Vec::new();

    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() || !file_type.is_file() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        let Some(without_prefix) = name_str.strip_prefix(LOG_FILE_PREFIX) else {
            continue;
        };
        let Some(date_part) = without_prefix.strip_suffix(&expected_tail) else {
            continue;
        };
        if let Some(days) = parse_utc_date_days(date_part) {
            matched.push((days, entry.path()));
        }
    }
    Ok(matched)
}

/// Updates aggregate entry counters and observed plugin IDs for one parsed [`LogLineEntry`].
fn count_parsed_entry(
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
const fn current_platform_slug() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "android") {
        "android"
    } else {
        "linux"
    }
}

/// Deletes all dated daily log files matching `(platform, vault_id)` inside `directory`.
fn delete_stream_log_files(
    directory: &Path,
    platform: &str,
    vault_id: &str,
) -> Result<usize, CoreError> {
    if !directory.is_dir() {
        return Ok(0);
    }
    let stream_files = collect_stream_log_files(directory, platform, vault_id)?;
    let mut deleted: usize = 0;
    for (_, path) in stream_files {
        if fs::remove_file(&path).is_ok() {
            deleted += 1;
        }
    }
    Ok(deleted)
}

/// Extracts a safe lowercase vault identifier slug from the last segment of `vault_path`.
fn derive_vault_slug(vault_path: Option<&str>) -> String {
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
fn parse_line_level(line: &str) -> Option<LogLevel> {
    line.split_once('[')
        .and_then(|(_, remainder)| remainder.split_once(']'))
        .and_then(|(token, _)| LogLevel::from_str_name(token))
}

/// Deletes expired (`> MAX_RETAINED_LOG_DAYS`) and excess (`> MAX_RETAINED_LOG_FILES`) files
/// for the `(platform, vault_id)` stream.
fn prune_expired_log_files(
    directory: &Path,
    platform: &str,
    vault_id: &str,
    today_days: i64,
) -> Result<usize, CoreError> {
    if !directory.is_dir() {
        return Ok(0);
    }
    let mut files = collect_stream_log_files(directory, platform, vault_id)?;
    files.sort_unstable_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));

    let cutoff_days = today_days.saturating_sub(MAX_RETAINED_LOG_DAYS);
    let mut deleted: usize = 0;
    let mut retained_count: usize = 0;

    for (file_days, path) in files {
        let is_expired = file_days < cutoff_days;
        let exceeds_count = retained_count >= MAX_RETAINED_LOG_FILES.saturating_sub(1);
        if is_expired || (file_days != today_days && exceeds_count) {
            if fs::remove_file(&path).is_ok() {
                deleted += 1;
            }
        } else {
            retained_count += 1;
        }
    }
    Ok(deleted)
}

/// Reads at most the trailing `max_bytes` of `path` as lossy UTF-8 text after symlink and file-type checks.
fn read_trailing_file_utf8(path: &Path, max_bytes: usize) -> Result<String, CoreError> {
    let pre_open_metadata = fs::symlink_metadata(path)?;
    let pre_open_type = pre_open_metadata.file_type();
    if pre_open_type.is_symlink() || !pre_open_type.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Diagnostic log file must be a regular non-symlink file.",
        )));
    }

    let mut file = File::open(path)?;
    let post_open_metadata = file.metadata()?;
    if !post_open_metadata.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Diagnostic log file must be a regular file.",
        )));
    }

    let file_length = post_open_metadata.len();
    let max_bytes_u64 = u64::try_from(max_bytes).unwrap_or(u64::MAX);
    let mut skipped_partial_line = false;

    if file_length > max_bytes_u64 {
        file.seek(SeekFrom::Start(file_length - max_bytes_u64))?;
        skipped_partial_line = true;
    }

    let capacity = usize::try_from(file_length.min(max_bytes_u64)).unwrap_or(max_bytes);
    let mut bytes = Vec::with_capacity(capacity);
    file.take(max_bytes_u64).read_to_end(&mut bytes)?;

    let text = String::from_utf8_lossy(&bytes);
    if skipped_partial_line {
        if let Some((_, remainder)) = text.split_once('\n') {
            return Ok(remainder.to_owned());
        }
    }
    Ok(text.into_owned())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    fn unique_log_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        std::env::temp_dir().join(format!("stratomicon-log-store-{label}-{nanos}"))
    }

    #[test]
    fn disabled_store_writes_nothing_and_enabled_store_persists_filters_and_deletes_on_disable() {
        let dir = unique_log_dir("lifecycle");
        let mut store = LogStore::new();
        store.configure_directory(&dir);
        store.set_vault_context(Some("/tmp/personal-vault"));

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

        // Toggling include_plugins off blocks subsequent plugin entries while allowing Core entries.
        store.configure_from_settings(true, LogLevel::Info, false);
        assert!(!store.record(
            LogLevel::Error,
            &LogSource::Plugin("pdf".to_owned()),
            "pdf.muted",
            &BTreeMap::new(),
            None,
        ));

        // Disabling deletes local log files and empties buffer.
        store.configure_from_settings(false, LogLevel::Info, true);
        assert!(
            !active_path.exists(),
            "disabling must remove local log files"
        );
        assert!(store.snapshot().lines.is_empty());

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
        store.set_vault_context(Some("/tmp/demo"));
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

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rolling_pruning_preserves_meta_header_and_crash_entries() {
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
        assert!(
            snapshot.lines.iter().any(|entry| entry.is_header),
            "@meta header must survive rolling pruning"
        );
        assert!(
            snapshot
                .lines
                .iter()
                .any(|entry| entry.level == Some(LogLevel::Crash)),
            "[CRASH] entries must survive rolling pruning"
        );
    }

    #[test]
    fn summary_counts_tracks_warnings_errors_and_totals_accurately() {
        let directory = unique_log_dir("summary-counts");
        let mut store = LogStore::new();
        store.configure_directory(&directory);
        store.set_vault_context(Some("/tmp/counts-vault"));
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
        assert_eq!(
            summary.warning_count, 1,
            "WARN entries must increment warning_count"
        );
        assert_eq!(summary.warning_count, snapshot.warning_count);
        assert_eq!(
            summary.error_count, 2,
            "ERROR and CRASH must count without forged-payload skew"
        );
        assert_eq!(summary.error_count, snapshot.error_count);
        assert_eq!(summary.total_entries, snapshot.total_entries);

        // Reloading the same-day log file into a fresh store preserves exact counters.
        let mut reloaded = LogStore::new();
        reloaded.configure_directory(&directory);
        reloaded.set_vault_context(Some("/tmp/counts-vault"));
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

        // Trigger rolling 20% pruning and verify incremental counters remain identical to snapshot.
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

        // Clearing resets all counters to zero.
        let cleared = store.clear().expect("clear log store");
        let cleared_summary = store.summary_counts();
        assert_eq!(cleared_summary.total_entries, 0);
        assert_eq!(cleared_summary.warning_count, 0);
        assert_eq!(cleared_summary.error_count, 0);
        assert_eq!(cleared.total_entries, 0);

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn enabled_should_record_and_default_gate_levels_and_plugins() {
        let core_source = LogSource::CoreSubsystem(LogSubsystem::Core);
        let plugin_source = LogSource::Plugin("pdf".to_owned());

        let mut store = LogStore::default();
        assert!(!store.is_enabled());
        assert!(!store.should_record(LogLevel::Crash, &core_source));
        assert!(!store.should_record(LogLevel::Error, &plugin_source));

        store.configure_from_settings(true, LogLevel::Warn, false);
        assert!(store.is_enabled());
        assert!(!store.should_record(LogLevel::Debug, &core_source));
        assert!(!store.should_record(LogLevel::Info, &core_source));
        assert!(store.should_record(LogLevel::Warn, &core_source));
        assert!(store.should_record(LogLevel::Error, &core_source));
        assert!(store.should_record(LogLevel::Crash, &core_source));
        assert!(!store.should_record(LogLevel::Error, &plugin_source));
        assert!(!store.should_record(LogLevel::Crash, &plugin_source));

        store.configure_from_settings(true, LogLevel::Error, true);
        assert!(!store.should_record(LogLevel::Warn, &plugin_source));
        assert!(store.should_record(LogLevel::Error, &plugin_source));
        assert!(store.should_record(LogLevel::Crash, &plugin_source));
    }

    #[test]
    fn hardened_file_io_rejects_non_files_and_cleans_preexisting_disabled_logs() {
        let directory = unique_log_dir("hardened-io");
        fs::create_dir_all(&directory).expect("create log dir");

        // Directory target must be rejected by read_trailing_file_utf8.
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

        // Preexisting stream file must be removed on first disabled sync; repeated disabled syncs stay clean.
        let platform = current_platform_slug();
        let seeded_log = directory.join(format!("stratomicon_2026-11-28_{platform}_cleanup.log"));
        fs::write(&seeded_log, "stale entry\n").expect("seed preexisting log");

        let mut store = LogStore::new();
        store.configure_directory(&directory);
        store.set_vault_context(Some("/tmp/cleanup"));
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
            "repeated disabled sync for already-cleaned stream must be a no-op"
        );

        let _ = fs::remove_dir_all(&directory);
    }
}
