// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Stateful core diagnostic logger with bounded memory buffer, rolling 20% pruning,
//! dated daily file persistence, 7-day / 5-file retention pruning, and secure deletion.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_library::{parse_utc_date_days, sanitize_slug_token, UtcTimestamp};

use crate::error::CoreError;
use crate::logging::{
    format_log_file_name, format_log_line, format_meta_header_lines, is_header_line,
    parse_log_line_entry, LogLevel, LogLineEntry, LogMetadata, LogSnapshot, LogSource,
    LogSubsystem, LOG_FILE_PREFIX, LOG_FILE_SUFFIX, MAX_LOG_FILE_BYTES, MAX_LOG_LINES,
    MAX_REGISTERED_SECRETS, MAX_RETAINED_LOG_DAYS, MAX_RETAINED_LOG_FILES,
};
use crate::runtime::CORE_VERSION;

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

/// Core-owned diagnostic logger coordinating in-memory buffers and local daily log files.
pub struct LogStore {
    active_date: String,
    active_file_path: Option<PathBuf>,
    buffer_bytes: usize,
    enabled: bool,
    include_plugins: bool,
    line_bytes: Vec<usize>,
    lines: Vec<String>,
    log_directory: Option<PathBuf>,
    metadata: LogMetadata,
    minimum_level: LogLevel,
    registered_secrets: Vec<String>,
    revision: u64,
}

impl LogStore {
    /// Creates a disabled [`LogStore`] with zero filesystem side effects.
    #[must_use]
    pub fn new() -> Self {
        let now = UtcTimestamp::now();
        Self {
            active_date: now.format_date(),
            active_file_path: None,
            buffer_bytes: 0,
            enabled: false,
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
        }
    }

    /// Clears buffered lines and removes local log files for the active stream.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when reinitializing the active log file fails.
    pub fn clear(&mut self) -> Result<LogSnapshot, CoreError> {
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
        self.log_directory = Some(directory.to_path_buf());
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
            self.disable_and_delete_logs();
            return;
        }

        self.enabled = true;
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
        self.registered_secrets
            .sort_by(|left, right| right.len().cmp(&left.len()).then_with(|| left.cmp(right)));
    }

    /// Updates the active vault context used for dated log filenames and `@meta` headers.
    pub fn set_vault_context(&mut self, vault_path: Option<&str>) {
        let next_vault_id = derive_vault_slug(vault_path);
        if self.metadata.vault_id == next_vault_id {
            return;
        }
        self.metadata.vault_id = next_vault_id;
        if self.enabled {
            let now = UtcTimestamp::now();
            self.initialize_session_file(&now);
        }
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

    /// Returns lightweight zero-allocation counters for emitting `CoreEvent::LogsUpdated`.
    #[must_use]
    pub(crate) fn summary_counts(&self) -> LogSummaryCounts {
        let mut total_entries: usize = 0;
        let mut warning_count: usize = 0;
        let mut error_count: usize = 0;

        for raw_line in &self.lines {
            if is_header_line(raw_line) {
                continue;
            }
            total_entries += 1;
            if raw_line.contains(" [WARN] ") {
                warning_count += 1;
            } else if raw_line.contains(" [ERROR] ") || raw_line.contains(" [CRASH] ") {
                error_count += 1;
            }
        }

        LogSummaryCounts {
            error_count,
            revision: self.revision,
            total_entries,
            warning_count,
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

    /// Increments the snapshot revision counter monotonically.
    fn bump_revision(&mut self) {
        self.revision = self.revision.saturating_add(1);
    }

    /// Clears all in-memory buffered lines and resets byte accounting.
    fn clear_buffer(&mut self) {
        self.lines.clear();
        self.line_bytes.clear();
        self.buffer_bytes = 0;
    }

    /// Disables logging, clears memory buffers, and deletes all local log files for this stream.
    fn disable_and_delete_logs(&mut self) {
        self.enabled = false;
        self.clear_buffer();
        if let Some(directory) = self.log_directory.as_deref() {
            let _ = delete_stream_log_files(
                directory,
                &self.metadata.platform,
                &self.metadata.vault_id,
            );
        }
        self.active_file_path = None;
        self.bump_revision();
    }

    /// Initializes or reloads today's dated log file, pruning expired files first.
    fn initialize_session_file(&mut self, now: &UtcTimestamp) {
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
        self.bump_revision();
    }

    /// Inserts fresh `@meta` header lines into an empty buffer.
    fn install_header_lines(&mut self) {
        let header_lines = format_meta_header_lines(&self.metadata, &self.active_file_name());
        for header_line in header_lines {
            self.push_line_unchecked(header_line);
        }
    }

    /// Loads non-empty lines from an existing same-day log file into memory.
    fn load_existing_lines(&mut self, content: &str) {
        for raw_line in content.lines() {
            if !raw_line.is_empty() {
                self.push_line_unchecked(raw_line.to_owned());
            }
        }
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

    /// Drops up to `target_count` oldest non-header, non-crash lines from memory.
    fn drop_oldest_prunable_lines(&mut self, target_count: usize) -> usize {
        let mut kept_lines = Vec::with_capacity(self.lines.len());
        let mut kept_bytes = Vec::with_capacity(self.line_bytes.len());
        let mut next_total_bytes: usize = 0;
        let mut removed: usize = 0;

        for (line, byte_len) in self.lines.drain(..).zip(self.line_bytes.drain(..)) {
            let protected = is_header_line(&line) || line.contains("[CRASH]");
            if !protected && removed < target_count {
                removed += 1;
                continue;
            }
            next_total_bytes = next_total_bytes.saturating_add(byte_len);
            kept_lines.push(line);
            kept_bytes.push(byte_len);
        }

        self.lines = kept_lines;
        self.line_bytes = kept_bytes;
        self.buffer_bytes = next_total_bytes;
        removed
    }

    /// Appends one line into the in-memory buffer and updates byte totals.
    fn push_line_unchecked(&mut self, line: String) {
        let line_len = line.len().saturating_add(1);
        self.buffer_bytes = self.buffer_bytes.saturating_add(line_len);
        self.line_bytes.push(line_len);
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
        self.push_line_unchecked(formatted.clone());
        let pruned = self.prune_buffer_if_needed();

        if pruned || level == LogLevel::Crash {
            let _ = self.write_full_file();
        } else {
            let _ = self.append_line_to_file(&formatted);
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

        self.install_header_lines();
        for body_line in body_lines {
            self.push_line_unchecked(body_line);
        }
    }

    /// Returns true when active configuration allows emitting `(level, source)`.
    fn should_record(&self, level: LogLevel, source: &LogSource) -> bool {
        if !self.enabled {
            return false;
        }
        if matches!(source, LogSource::Plugin(_)) && !self.include_plugins {
            return false;
        }
        level == LogLevel::Crash || level.rank() >= self.minimum_level.rank()
    }

    /// Appends one line to the active daily log file without rewriting earlier bytes.
    fn append_line_to_file(&self, line: &str) -> Result<(), CoreError> {
        let Some(path) = self.active_file_path.as_deref() else {
            return Ok(());
        };
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut file = OpenOptions::new().create(true).append(true).open(path)?;
        file.write_all(line.as_bytes())?;
        file.write_all(b"\n")?;
        Ok(())
    }

    /// Atomically writes the complete buffered log content to the active daily log file.
    fn write_full_file(&self) -> Result<(), CoreError> {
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

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let temporary_path = parent.join(format!(".stratomicon-log-tmp-{stamp}"));
        fs::write(&temporary_path, payload)?;
        if let Err(error) = fs::rename(&temporary_path, path) {
            let _ = fs::remove_file(&temporary_path);
            return Err(CoreError::Io(error));
        }
        Ok(())
    }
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
    files.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));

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

/// Reads at most the trailing `max_bytes` of `path` as lossy UTF-8 text.
fn read_trailing_file_utf8(path: &Path, max_bytes: usize) -> Result<String, CoreError> {
    let mut file = File::open(path)?;
    let file_len = file.metadata()?.len();
    let max_u64 = u64::try_from(max_bytes).unwrap_or(u64::MAX);
    let mut skipped_partial_line = false;

    if file_len > max_u64 {
        file.seek(SeekFrom::Start(file_len - max_u64))?;
        skipped_partial_line = true;
    }

    let capacity = usize::try_from(file_len.min(max_u64)).unwrap_or(max_bytes);
    let mut bytes = Vec::with_capacity(capacity);
    file.take(max_u64).read_to_end(&mut bytes)?;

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
}
