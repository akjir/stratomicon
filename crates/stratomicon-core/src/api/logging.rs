// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating structured diagnostic logging, incremental deltas,
//! retained file inspection, and plugin log mediation to [`crate::services::LogService`].

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::logging::{
    LogBatchRecordResult, LogDeltaSnapshot, LogFileContent, LogFileSummary, LogFilterGate,
    LogLevel, LogSnapshot, LogSubsystem, PluginLogBatchEntry,
};
use crate::services::LogEventContext;

impl CoreApi {
    /// Clears buffered diagnostic logs and deletes local log files for the active stream.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when reinitializing the active log file fails.
    pub fn clear_logs(&mut self) -> Result<LogSnapshot, CoreError> {
        let mut context = LogEventContext {
            events: &mut self.events,
            source: self.active_source,
            vault_epoch: self.vault_session.vault_epoch(),
        };
        self.logging.clear_logs(&mut context)
    }

    /// Configures an explicit local directory for daily diagnostic log files.
    pub fn configure_log_directory(&mut self, directory: &Path) {
        self.logging.configure_log_directory(directory);
    }

    /// Returns the current diagnostic log snapshot, metadata, and buffered entries.
    #[must_use]
    pub fn get_log_snapshot(&self) -> LogSnapshot {
        self.logging.snapshot()
    }

    /// Returns an incremental diagnostic log delta strictly newer than `after_seq`.
    #[must_use]
    pub fn get_logs_since(&self, after_seq: u64) -> LogDeltaSnapshot {
        self.logging.snapshot_since(after_seq)
    }

    /// Records a structured host or core subsystem diagnostic event.
    pub fn log_event(
        &mut self,
        level: LogLevel,
        subsystem: LogSubsystem,
        event: &str,
        fields: &BTreeMap<String, String>,
        message: Option<&str>,
    ) -> bool {
        let mut context = LogEventContext {
            events: &mut self.events,
            source: self.active_source,
            vault_epoch: self.vault_session.vault_epoch(),
        };
        self.logging
            .log_event(&mut context, level, subsystem, event, fields, message)
    }

    /// Records a structured host or core subsystem diagnostic event lazily with zero field or
    /// string allocations when logging is disabled or filtered out by the active threshold.
    pub fn log_event_lazy<F>(
        &mut self,
        level: LogLevel,
        subsystem: LogSubsystem,
        event: &str,
        message: Option<&str>,
        build_fields: F,
    ) -> bool
    where
        F: FnOnce(&mut BTreeMap<String, String>),
    {
        let mut context = LogEventContext {
            events: &mut self.events,
            source: self.active_source,
            vault_epoch: self.vault_session.vault_epoch(),
        };
        self.logging
            .log_event_lazy(&mut context, level, subsystem, event, message, build_fields)
    }

    /// Returns a cloned lock-free [`LogFilterGate`] tracking active core and plugin diagnostic thresholds.
    #[must_use]
    pub fn log_filter_gate(&self) -> LogFilterGate {
        self.logging.filter_gate()
    }

    /// Clears diagnostic logs on behalf of a verified Core plugin holding `log:manage`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `plugin_id` is missing, not a Core plugin, lacks `log:manage`,
    /// or log reinitialization fails.
    pub fn plugin_clear_logs(&mut self, plugin_id: &str) -> Result<LogSnapshot, CoreError> {
        let mut context = LogEventContext {
            events: &mut self.events,
            source: self.active_source,
            vault_epoch: self.vault_session.vault_epoch(),
        };
        self.logging
            .plugin_clear_logs(self.plugins.registry(), &mut context, plugin_id)
    }

    /// Reads the complete diagnostic log snapshot on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `plugin_id` is missing, not a Core plugin, or lacks `log:read`.
    pub fn plugin_get_logs(&self, plugin_id: &str) -> Result<LogSnapshot, CoreError> {
        self.logging
            .plugin_get_logs(self.plugins.registry(), plugin_id)
    }

    /// Reads an incremental diagnostic log delta on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `plugin_id` is missing, not a Core plugin, or lacks `log:read`.
    pub fn plugin_get_logs_since(
        &self,
        plugin_id: &str,
        after_seq: u64,
    ) -> Result<LogDeltaSnapshot, CoreError> {
        self.logging
            .plugin_get_logs_since(self.plugins.registry(), plugin_id, after_seq)
    }

    /// Lists retained local daily log files on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `plugin_id` is missing, not a Core plugin, lacks `log:read`, or I/O fails.
    pub fn plugin_list_log_files(&self, plugin_id: &str) -> Result<Vec<LogFileSummary>, CoreError> {
        self.logging
            .plugin_list_log_files(self.plugins.registry(), plugin_id)
    }

    /// Records a bounded batch of structured diagnostic events attributed strictly to `plugin_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] (`PluginNotFound` or `PluginDisabled`) if `plugin_id` is unavailable.
    pub fn plugin_log_batch(
        &mut self,
        plugin_id: &str,
        entries: &[PluginLogBatchEntry],
    ) -> Result<LogBatchRecordResult, CoreError> {
        let mut context = LogEventContext {
            events: &mut self.events,
            source: self.active_source,
            vault_epoch: self.vault_session.vault_epoch(),
        };
        self.logging
            .plugin_log_batch(self.plugins.registry(), &mut context, plugin_id, entries)
    }

    /// Records a structured diagnostic event emitted by a registered plugin under `PLUGIN:<plugin_id>`.
    ///
    /// Any registered Core or External plugin may emit logs; source attribution is strictly bound
    /// to the verified `plugin_id` so plugins cannot spoof core subsystems or other plugins.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] (`PluginNotFound` or `PluginDisabled`) if `plugin_id` is unavailable.
    pub fn plugin_log_event(
        &mut self,
        plugin_id: &str,
        level: LogLevel,
        event: &str,
        fields: &BTreeMap<String, String>,
        message: Option<&str>,
    ) -> Result<bool, CoreError> {
        let mut context = LogEventContext {
            events: &mut self.events,
            source: self.active_source,
            vault_epoch: self.vault_session.vault_epoch(),
        };
        self.logging.plugin_log_event(
            self.plugins.registry(),
            &mut context,
            plugin_id,
            (level, event, fields, message),
        )
    }

    /// Safely reads one retained daily log file on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when authorization, filename validation, or I/O fails.
    pub fn plugin_read_log_file(
        &self,
        plugin_id: &str,
        file_name: &str,
    ) -> Result<LogFileContent, CoreError> {
        self.logging
            .plugin_read_log_file(self.plugins.registry(), plugin_id, file_name)
    }

    /// Verifies that `plugin_id` is a verified Core plugin holding `log:read` or `log:manage`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when authorization fails.
    pub fn plugin_require_log_permission(
        &self,
        plugin_id: &str,
        require_manage: bool,
    ) -> Result<(), CoreError> {
        crate::services::LogService::plugin_require_log_permission(
            self.plugins.registry(),
            plugin_id,
            require_manage,
        )
    }

    /// Resolves the configured local diagnostic log directory for a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when authorization fails or the log directory is not configured.
    pub fn plugin_resolve_log_directory(&self, plugin_id: &str) -> Result<PathBuf, CoreError> {
        self.logging
            .plugin_resolve_log_directory(self.plugins.registry(), plugin_id)
    }

    /// Registers a sensitive secret value to redact from all future diagnostic log lines.
    pub fn register_log_secret(&mut self, secret: &str) {
        self.logging.register_secret(secret);
    }
}
