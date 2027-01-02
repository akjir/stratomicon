// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Internal diagnostic logging service ([`LogService`]) managing [`LogStore`], daily log
//! directory configuration, plugin log mediation, historical log inspection, and
//! [`CoreEvent::LogsUpdated`] emission.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use stratomicon_plugin::{PluginError, PluginPermission, PluginRegistry};

use crate::error::CoreError;
use crate::events::{CoreEvent, EventBus, MutationSource};
use crate::logging::{
    DeferredLogQueue, LogBatchRecordResult, LogDeltaSnapshot, LogFileContent, LogFileSummary,
    LogFilterGate, LogLevel, LogSnapshot, LogSource, LogStore, LogSubsystem, PerfTraceSpan,
    PluginLogBatchEntry, SessionStartContext, MAX_PLUGIN_LOG_BATCH_SIZE,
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
    deferred: DeferredLogQueue,
    has_explicit_log_directory: bool,
    store: Mutex<LogStore>,
}

impl LogService {
    /// Creates an isolated logging service tagged with `runtime_mode`, default disabled filters,
    /// and no explicit directory.
    #[must_use]
    pub(crate) fn with_runtime_mode(runtime_mode: RuntimeMode) -> Self {
        let store = LogStore::with_runtime_mode(runtime_mode);
        let deferred = DeferredLogQueue::new(store.filter_gate());
        Self {
            deferred,
            has_explicit_log_directory: false,
            store: Mutex::new(store),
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
        let store = self.store_mut();
        let snapshot = store.clear()?;
        context
            .events
            .emit_and_notify(context.vault_epoch, context.source, CoreEvent::LogsCleared);
        Ok(snapshot)
    }

    /// Configures a default `<parent>/logs` directory when no explicit directory was configured.
    pub(crate) fn configure_default_directory_under(&mut self, parent: &Path) {
        if !self.has_explicit_log_directory {
            self.store_mut()
                .configure_directory(&parent.join(LOGS_SUBDIRECTORY));
        }
    }

    /// Configures an explicit local directory for daily diagnostic log files.
    pub(crate) fn configure_log_directory(&mut self, directory: &Path) {
        self.has_explicit_log_directory = true;
        self.store_mut().configure_directory(directory);
    }

    /// Returns a cloned thread-safe [`DeferredLogQueue`] for off-lock or read-only log emitters.
    #[must_use]
    pub(crate) fn deferred_queue(&self) -> DeferredLogQueue {
        self.deferred.clone()
    }

    /// Returns a cloned lock-free [`LogFilterGate`] tracking active diagnostic filter thresholds.
    #[must_use]
    pub(crate) fn filter_gate(&self) -> LogFilterGate {
        self.store
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .filter_gate()
    }

    /// Flushes and closes the cached active log file handle without disabling logging.
    pub(crate) fn flush_and_close_active_file(&mut self) {
        self.store_mut().flush_and_close_active_file();
    }

    /// Returns true when diagnostic logging is currently enabled.
    #[must_use]
    pub(crate) fn is_enabled(&self) -> bool {
        self.deferred.is_enabled()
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
        let store = self.store_mut();
        let recorded = store.record(
            level,
            &LogSource::CoreSubsystem(subsystem),
            event,
            fields,
            message,
        );
        let mut sink =
            EventLogSink::new(context.events, store, context.vault_epoch, context.source);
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
        let store = self.store_mut();
        let mut sink =
            EventLogSink::new(context.events, store, context.vault_epoch, context.source);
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
        Ok(self.snapshot())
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
        Ok(self.snapshot_since(after_seq))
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
        let mut store = self.store.lock().unwrap_or_else(PoisonError::into_inner);
        let _ = self.deferred.drain_into(&mut store);
        store.flush_active_file_if_pending();
        store.list_files()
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
        let store = self.store_mut();
        let revision_before = store.summary_counts().revision;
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
            if !store.should_record_plugin(effective_level) {
                dropped_count = dropped_count.saturating_add(1);
                continue;
            }
            if store.record(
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

        let store_updated =
            store.summary_counts().revision != revision_before || store.has_unnotified_entries();
        if recorded_count > 0 || store_updated {
            store.flush_active_file();
            let mut sink =
                EventLogSink::new(context.events, store, context.vault_epoch, context.source);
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
        let store = self.store_mut();
        if !store.should_record_plugin(effective_level) {
            if store.has_unnotified_entries() {
                let mut sink =
                    EventLogSink::new(context.events, store, context.vault_epoch, context.source);
                sink.emit_log_update_if_recorded(false);
            }
            return Ok(false);
        }
        let revision_before = store.summary_counts().revision;
        let recorded = store.record(
            effective_level,
            &LogSource::Plugin(plugin_id.to_owned()),
            event,
            fields,
            message,
        );
        let store_updated = store.summary_counts().revision != revision_before;
        let mut sink =
            EventLogSink::new(context.events, store, context.vault_epoch, context.source);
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
        let mut store = self.store.lock().unwrap_or_else(PoisonError::into_inner);
        let _ = self.deferred.drain_into(&mut store);
        store.flush_active_file_if_pending();
        store.read_file(file_name)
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
        let mut store = self.store.lock().unwrap_or_else(PoisonError::into_inner);
        let _ = self.deferred.drain_into(&mut store);
        store.flush_active_file_if_pending();
        store
            .log_directory()
            .map(Path::to_path_buf)
            .ok_or(CoreError::LogDirectoryNotConfigured)
    }

    /// Records a structured core diagnostic event lazily from read-only (`&self`) paths with zero
    /// allocations and zero locking when disabled or filtered out.
    pub(crate) fn record_readonly_lazy<F>(
        &self,
        level: LogLevel,
        subsystem: LogSubsystem,
        event: &str,
        message: Option<&str>,
        build_fields: F,
    ) -> bool
    where
        F: FnOnce(&mut BTreeMap<String, String>),
    {
        if !self.deferred.allows_core(level) {
            return false;
        }
        let mut fields = BTreeMap::new();
        build_fields(&mut fields);
        let mut store = self.store.lock().unwrap_or_else(PoisonError::into_inner);
        let _ = self.deferred.drain_into(&mut store);
        store.record(
            level,
            &LogSource::CoreSubsystem(subsystem),
            event,
            &fields,
            message,
        )
    }

    /// Starts a zero-allocation-when-disabled [`PerfTraceSpan`] gated on [`LogLevel::Trace`].
    #[must_use]
    pub(crate) fn start_trace_span(&self) -> PerfTraceSpan {
        self.deferred.start_trace_span()
    }

    /// Registers a sensitive secret value to redact from all future diagnostic log lines.
    pub(crate) fn register_secret(&mut self, secret: &str) {
        self.store_mut().register_secret(secret);
    }

    /// Remaps the configured local log directory path when a parent vault directory moved or renamed.
    pub(crate) fn remap_log_directory_prefix(&mut self, old_prefix: &Path, new_prefix: &Path) {
        self.store_mut()
            .remap_log_directory_prefix(old_prefix, new_prefix);
    }

    /// Updates the active vault context label attached to daily log filenames using path and vault ID.
    pub(crate) fn set_vault_context_with_id(
        &mut self,
        vault_path: Option<&str>,
        vault_id: Option<&str>,
    ) -> bool {
        self.store_mut()
            .set_vault_context_with_id(vault_path, vault_id)
    }

    /// Returns the current diagnostic log snapshot, metadata, and buffered entries.
    #[must_use]
    pub(crate) fn snapshot(&self) -> LogSnapshot {
        let mut store = self.store.lock().unwrap_or_else(PoisonError::into_inner);
        let _ = self.deferred.drain_into(&mut store);
        store.flush_active_file_if_pending();
        store.snapshot()
    }

    /// Returns an incremental diagnostic log delta strictly newer than `after_seq`.
    #[must_use]
    pub(crate) fn snapshot_since(&self, after_seq: u64) -> LogDeltaSnapshot {
        let mut store = self.store.lock().unwrap_or_else(PoisonError::into_inner);
        let _ = self.deferred.drain_into(&mut store);
        store.flush_active_file_if_pending();
        store.snapshot_since(after_seq)
    }

    /// Borrows the underlying [`LogStore`] mutably for [`EventLogSink`] construction after draining
    /// any pending off-lock deferred records.
    #[must_use]
    pub(crate) fn store_mut(&mut self) -> &mut LogStore {
        let store = self.store.get_mut().unwrap_or_else(PoisonError::into_inner);
        let _ = self.deferred.drain_into(store);
        store
    }

    /// Synchronizes [`LogStore`] settings from `global:logging` in `document`, emitting
    /// [`CoreEvent::LogsUpdated`] when `session.start` or `logging.config` entries are recorded.
    pub(crate) fn sync_from_settings(
        &mut self,
        document: &SettingsDocument,
        context: &mut LogEventContext<'_>,
    ) -> bool {
        self.sync_from_settings_with_context(document, None, context)
    }

    /// Synchronizes [`LogStore`] settings from `global:logging` in `document` while attaching
    /// optional runtime state context to the initial `session.start` entry and emitting
    /// [`CoreEvent::LogsUpdated`] when session or configuration lines are recorded.
    pub(crate) fn sync_from_settings_with_context(
        &mut self,
        document: &SettingsDocument,
        session_context: Option<SessionStartContext>,
        context: &mut LogEventContext<'_>,
    ) -> bool {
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
        let store = self.store_mut();
        let recorded = store.configure_from_settings_with_context(
            enabled,
            level,
            include_plugins,
            session_context,
        );
        let mut sink =
            EventLogSink::new(context.events, store, context.vault_epoch, context.source);
        sink.emit_log_update_if_recorded(recorded);
        recorded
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

#[cfg(test)]
mod tests {
    use crate::events::EventReplay;

    use super::*;

    #[test]
    fn deferred_and_readonly_entries_emit_logs_updated_when_drained() {
        let mut service = LogService::with_runtime_mode(RuntimeMode::LocalVault);
        let mut events = EventBus::new();
        {
            let mut doc_entries = BTreeMap::new();
            doc_entries.insert(
                "enabled".to_owned(),
                crate::settings::SettingsValue::Bool(true),
            );
            doc_entries.insert(
                "level".to_owned(),
                crate::settings::SettingsValue::String("info".to_owned()),
            );
            let mut doc = SettingsDocument::empty();
            doc.overlay_scope(
                crate::settings::SettingsScope::global("logging").expect("logging scope"),
                &doc_entries,
            );
            let mut context = LogEventContext {
                events: &mut events,
                source: MutationSource::Core,
                vault_epoch: 1,
            };
            assert!(service.sync_from_settings(&doc, &mut context));
        }

        let seq_before = events.current_seq();

        // Enqueue a deferred entry and a read-only entry without touching EventBus.
        assert!(service.deferred_queue().record_lazy(
            LogLevel::Warn,
            LogSubsystem::Index,
            "deferred.notice",
            None,
            |_| {},
        ));
        assert!(service.record_readonly_lazy(
            LogLevel::Info,
            LogSubsystem::Core,
            "readonly.notice",
            None,
            |_| {},
        ));

        // Even a filtered-out Debug log_event_lazy drains and notifies LogsUpdated.
        {
            let mut context = LogEventContext {
                events: &mut events,
                source: MutationSource::Core,
                vault_epoch: 1,
            };
            assert!(!service.log_event_lazy(
                &mut context,
                LogLevel::Debug,
                LogSubsystem::Core,
                "filtered.debug",
                None,
                |_| {},
            ));
        }

        let replayed = match events.events_since(seq_before) {
            EventReplay::Events(list) => list,
            EventReplay::ResyncRequired { .. } => Vec::new(),
        };
        assert_eq!(
            replayed.len(),
            1,
            "draining deferred/read-only entries must emit one coalesced LogsUpdated event"
        );
        assert!(matches!(
            replayed[0].event,
            CoreEvent::LogsUpdated {
                warning_count,
                ..
            } if warning_count >= 1
        ));
    }
}
