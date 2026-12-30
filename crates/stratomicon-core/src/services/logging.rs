// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Internal diagnostic logging service ([`LogService`]) managing [`LogStore`], daily log
//! directory configuration, plugin log mediation, historical log inspection, and
//! [`CoreEvent::LogsUpdated`] emission.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use stratomicon_plugin::{PluginError, PluginPermission, PluginRegistry};

use crate::error::CoreError;
use crate::events::{CoreEvent, EventBus, MutationSource};
use crate::logging::{
    LogBatchRecordResult, LogDeltaSnapshot, LogFileContent, LogFileSummary, LogFilterGate,
    LogLevel, LogSnapshot, LogSource, LogStore, LogSubsystem, PluginLogBatchEntry,
    SessionStartContext, MAX_PLUGIN_LOG_BATCH_SIZE,
};
use crate::runtime::RuntimeMode;
use crate::settings::SettingsDocument;

use super::telemetry::EventLogSink;

/// Subdirectory name storing daily diagnostic log files alongside `settings.json`.
const LOGS_SUBDIRECTORY: &str = "logs";

/// Scoped event-bus context stamped on diagnostic log notifications.
pub(crate) struct LogEventContext<'a> {
    pub(crate) events: &'a mut EventBus,
    pub(crate) source: MutationSource,
    pub(crate) vault_epoch: u64,
}

/// Encapsulates diagnostic logging state, filter synchronization, and plugin log authorization.
pub(crate) struct LogService {
    has_explicit_log_directory: bool,
    store: LogStore,
}

impl LogService {
    /// Creates an isolated logging service tagged with `runtime_mode`, default disabled filters,
    /// and no explicit directory.
    #[must_use]
    pub(crate) fn with_runtime_mode(runtime_mode: RuntimeMode) -> Self {
        Self {
            has_explicit_log_directory: false,
            store: LogStore::with_runtime_mode(runtime_mode),
        }
    }

    /// Clears buffered diagnostic logs and deletes daily log files, emitting [`CoreEvent::LogsCleared`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when reinitializing the active log file fails.
    pub(crate) fn clear_logs(
        &mut self,
        context: &mut LogEventContext<'_>,
    ) -> Result<LogSnapshot, CoreError> {
        let snapshot = self.store.clear()?;
        context
            .events
            .emit_and_notify(context.vault_epoch, context.source, CoreEvent::LogsCleared);
        Ok(snapshot)
    }

    /// Configures a default `<parent>/logs` directory when no explicit directory was configured.
    pub(crate) fn configure_default_directory_under(&mut self, parent: &Path) {
        if !self.has_explicit_log_directory {
            self.store
                .configure_directory(&parent.join(LOGS_SUBDIRECTORY));
        }
    }

    /// Configures an explicit local directory for daily diagnostic log files.
    pub(crate) fn configure_log_directory(&mut self, directory: &Path) {
        self.has_explicit_log_directory = true;
        self.store.configure_directory(directory);
    }

    /// Returns a cloned lock-free [`LogFilterGate`] tracking active diagnostic filter thresholds.
    #[must_use]
    pub(crate) fn filter_gate(&self) -> LogFilterGate {
        self.store.filter_gate()
    }

    /// Flushes and closes the cached active log file handle without disabling logging.
    pub(crate) fn flush_and_close_active_file(&mut self) {
        self.store.flush_and_close_active_file();
    }

    /// Returns true when diagnostic logging is currently enabled.
    #[must_use]
    pub(crate) const fn is_enabled(&self) -> bool {
        self.store.is_enabled()
    }

    /// Records a structured host or core subsystem diagnostic event.
    pub(crate) fn log_event(
        &mut self,
        context: &mut LogEventContext<'_>,
        level: LogLevel,
        subsystem: LogSubsystem,
        event: &str,
        fields: &BTreeMap<String, String>,
        message: Option<&str>,
    ) -> bool {
        let recorded = self.store.record(
            level,
            &LogSource::CoreSubsystem(subsystem),
            event,
            fields,
            message,
        );
        let mut sink = EventLogSink::new(
            context.events,
            &mut self.store,
            context.vault_epoch,
            context.source,
        );
        sink.emit_log_update_if_recorded(recorded);
        recorded
    }

    /// Records a structured host or core subsystem diagnostic event lazily with zero allocations
    /// when disabled or filtered out.
    pub(crate) fn log_event_lazy<F>(
        &mut self,
        context: &mut LogEventContext<'_>,
        level: LogLevel,
        subsystem: LogSubsystem,
        event: &str,
        message: Option<&str>,
        build_fields: F,
    ) -> bool
    where
        F: FnOnce(&mut BTreeMap<String, String>),
    {
        let mut sink = EventLogSink::new(
            context.events,
            &mut self.store,
            context.vault_epoch,
            context.source,
        );
        sink.record_log_lazy(
            level,
            &LogSource::CoreSubsystem(subsystem),
            event,
            message,
            build_fields,
        )
    }

    /// Clears diagnostic logs on behalf of a verified Core plugin holding `log:manage`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when authorization fails or log reinitialization fails.
    pub(crate) fn plugin_clear_logs(
        &mut self,
        plugins: &PluginRegistry,
        context: &mut LogEventContext<'_>,
        plugin_id: &str,
    ) -> Result<LogSnapshot, CoreError> {
        require_core_log_permission(plugins, plugin_id, PluginPermission::LogManage)?;
        self.clear_logs(context)
    }

    /// Reads the diagnostic log snapshot on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when authorization fails.
    pub(crate) fn plugin_get_logs(
        &self,
        plugins: &PluginRegistry,
        plugin_id: &str,
    ) -> Result<LogSnapshot, CoreError> {
        require_core_log_permission(plugins, plugin_id, PluginPermission::LogRead)?;
        Ok(self.store.snapshot())
    }

    /// Reads an incremental diagnostic log delta on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when authorization fails.
    pub(crate) fn plugin_get_logs_since(
        &self,
        plugins: &PluginRegistry,
        plugin_id: &str,
        after_seq: u64,
    ) -> Result<LogDeltaSnapshot, CoreError> {
        require_core_log_permission(plugins, plugin_id, PluginPermission::LogRead)?;
        Ok(self.store.snapshot_since(after_seq))
    }

    /// Lists retained local daily log files on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when authorization or directory listing fails.
    pub(crate) fn plugin_list_log_files(
        &self,
        plugins: &PluginRegistry,
        plugin_id: &str,
    ) -> Result<Vec<LogFileSummary>, CoreError> {
        require_core_log_permission(plugins, plugin_id, PluginPermission::LogRead)?;
        self.store.list_files()
    }

    /// Records a bounded batch of structured diagnostic events emitted by an active plugin.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when `plugin_id` is missing or disabled.
    pub(crate) fn plugin_log_batch(
        &mut self,
        plugins: &PluginRegistry,
        context: &mut LogEventContext<'_>,
        plugin_id: &str,
        entries: &[PluginLogBatchEntry],
    ) -> Result<LogBatchRecordResult, CoreError> {
        if !plugins.contains_plugin(plugin_id) {
            return Err(CoreError::Plugin(PluginError::PluginNotFound));
        }
        if !plugins.is_plugin_active(plugin_id) {
            return Err(CoreError::Plugin(PluginError::PluginDisabled));
        }
        if entries.is_empty() {
            return Ok(LogBatchRecordResult::default());
        }
        let is_core = plugins.is_core_plugin(plugin_id);
        let source = LogSource::Plugin(plugin_id.to_owned());
        let revision_before = self.store.summary_counts().revision;
        let mut recorded_count = 0usize;
        let mut dropped_count = 0usize;
        let processed = entries.len().min(MAX_PLUGIN_LOG_BATCH_SIZE);
        dropped_count = dropped_count.saturating_add(entries.len().saturating_sub(processed));

        for entry in &entries[..processed] {
            let effective_level = if entry.level == LogLevel::Crash && !is_core {
                LogLevel::Error
            } else {
                entry.level
            };
            if !self.store.should_record_plugin(effective_level) {
                dropped_count = dropped_count.saturating_add(1);
                continue;
            }
            if self.store.record(
                effective_level,
                &source,
                &entry.event,
                &entry.fields,
                entry.message.as_deref(),
            ) {
                recorded_count = recorded_count.saturating_add(1);
            } else {
                dropped_count = dropped_count.saturating_add(1);
            }
        }

        let store_updated = self.store.summary_counts().revision != revision_before;
        if recorded_count > 0 || store_updated {
            self.store.flush_active_file();
            let mut sink = EventLogSink::new(
                context.events,
                &mut self.store,
                context.vault_epoch,
                context.source,
            );
            sink.emit_log_update_if_recorded(true);
        }
        Ok(LogBatchRecordResult {
            dropped_count,
            recorded_count,
        })
    }

    /// Records a structured diagnostic event emitted by an active plugin under `PLUGIN:<plugin_id>`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when `plugin_id` is missing or disabled.
    pub(crate) fn plugin_log_event(
        &mut self,
        plugins: &PluginRegistry,
        context: &mut LogEventContext<'_>,
        plugin_id: &str,
        entry: (LogLevel, &str, &BTreeMap<String, String>, Option<&str>),
    ) -> Result<bool, CoreError> {
        let (level, event, fields, message) = entry;
        if !plugins.contains_plugin(plugin_id) {
            return Err(CoreError::Plugin(PluginError::PluginNotFound));
        }
        if !plugins.is_plugin_active(plugin_id) {
            return Err(CoreError::Plugin(PluginError::PluginDisabled));
        }
        let effective_level = if level == LogLevel::Crash && !plugins.is_core_plugin(plugin_id) {
            LogLevel::Error
        } else {
            level
        };
        if !self.store.should_record_plugin(effective_level) {
            return Ok(false);
        }
        let revision_before = self.store.summary_counts().revision;
        let recorded = self.store.record(
            effective_level,
            &LogSource::Plugin(plugin_id.to_owned()),
            event,
            fields,
            message,
        );
        let store_updated = self.store.summary_counts().revision != revision_before;
        let mut sink = EventLogSink::new(
            context.events,
            &mut self.store,
            context.vault_epoch,
            context.source,
        );
        sink.emit_log_update_if_recorded(recorded || store_updated);
        Ok(recorded)
    }

    /// Safely reads one retained daily log file on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when authorization, filename validation, or I/O fails.
    pub(crate) fn plugin_read_log_file(
        &self,
        plugins: &PluginRegistry,
        plugin_id: &str,
        file_name: &str,
    ) -> Result<LogFileContent, CoreError> {
        require_core_log_permission(plugins, plugin_id, PluginPermission::LogRead)?;
        self.store.read_file(file_name)
    }

    /// Verifies that `plugin_id` is a verified Core plugin holding `log:read` (or `log:manage`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when authorization fails.
    pub(crate) fn plugin_require_log_permission(
        plugins: &PluginRegistry,
        plugin_id: &str,
        require_manage: bool,
    ) -> Result<(), CoreError> {
        let permission = if require_manage {
            PluginPermission::LogManage
        } else {
            PluginPermission::LogRead
        };
        require_core_log_permission(plugins, plugin_id, permission)
    }

    /// Resolves the configured local diagnostic log directory on behalf of a Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when authorization fails or the log directory is not configured.
    pub(crate) fn plugin_resolve_log_directory(
        &self,
        plugins: &PluginRegistry,
        plugin_id: &str,
    ) -> Result<PathBuf, CoreError> {
        require_core_log_permission(plugins, plugin_id, PluginPermission::LogRead)?;
        self.store
            .log_directory()
            .map(Path::to_path_buf)
            .ok_or(CoreError::LogDirectoryNotConfigured)
    }

    /// Registers a sensitive secret value to redact from all future diagnostic log lines.
    pub(crate) fn register_secret(&mut self, secret: &str) {
        self.store.register_secret(secret);
    }

    /// Remaps the configured local log directory path when a parent vault directory moved or renamed.
    pub(crate) fn remap_log_directory_prefix(&mut self, old_prefix: &Path, new_prefix: &Path) {
        self.store
            .remap_log_directory_prefix(old_prefix, new_prefix);
    }

    /// Updates the active vault context label attached to daily log filenames using path and vault ID.
    pub(crate) fn set_vault_context_with_id(
        &mut self,
        vault_path: Option<&str>,
        vault_id: Option<&str>,
    ) -> bool {
        self.store.set_vault_context_with_id(vault_path, vault_id)
    }

    /// Returns the current diagnostic log snapshot, metadata, and buffered entries.
    #[must_use]
    pub(crate) fn snapshot(&self) -> LogSnapshot {
        self.store.snapshot()
    }

    /// Returns an incremental diagnostic log delta strictly newer than `after_seq`.
    #[must_use]
    pub(crate) fn snapshot_since(&self, after_seq: u64) -> LogDeltaSnapshot {
        self.store.snapshot_since(after_seq)
    }

    /// Borrows the underlying [`LogStore`] mutably for [`EventLogSink`] construction.
    #[must_use]
    pub(crate) fn store_mut(&mut self) -> &mut LogStore {
        &mut self.store
    }

    /// Synchronizes [`LogStore`] settings from `global:logging` in `document`.
    pub(crate) fn sync_from_settings(&mut self, document: &SettingsDocument) {
        self.sync_from_settings_with_context(document, None);
    }

    /// Synchronizes [`LogStore`] settings from `global:logging` in `document` while attaching
    /// optional runtime state context to the initial `session.start` entry.
    pub(crate) fn sync_from_settings_with_context(
        &mut self,
        document: &SettingsDocument,
        session_context: Option<SessionStartContext>,
    ) {
        let enabled = document
            .get_global_bool("logging", "enabled")
            .unwrap_or(false);
        let include_plugins = document
            .get_global_bool("logging", "include_plugins")
            .unwrap_or(true);
        let level = document
            .get_global_str("logging", "level")
            .and_then(LogLevel::from_str_name)
            .unwrap_or(LogLevel::Info);
        self.store.configure_from_settings_with_context(
            enabled,
            level,
            include_plugins,
            session_context,
        );
    }
}

/// Enforces that `plugin_id` is a verified Core plugin holding `permission`.
fn require_core_log_permission(
    plugins: &PluginRegistry,
    plugin_id: &str,
    permission: PluginPermission,
) -> Result<(), CoreError> {
    plugins.require_permission(plugin_id, permission)?;
    if !plugins.is_core_plugin(plugin_id) {
        return Err(CoreError::Plugin(PluginError::OriginMismatch));
    }
    Ok(())
}
