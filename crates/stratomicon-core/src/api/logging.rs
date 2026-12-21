// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structured diagnostic logging, secret redaction, and plugin log mediation on [`CoreApi`].

use std::collections::BTreeMap;
use std::path::Path;

use stratomicon_plugin::{PluginError, PluginPermission};

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::logging::{LogFilterGate, LogLevel, LogSnapshot, LogSource, LogSubsystem};

impl CoreApi {
    /// Clears buffered diagnostic logs and deletes local log files for the active stream.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when reinitializing the active log file fails.
    pub fn clear_logs(&mut self) -> Result<LogSnapshot, CoreError> {
        let snapshot = self.logger.clear()?;
        self.emit_event(CoreEvent::LogsCleared);
        Ok(snapshot)
    }

    /// Configures an explicit local directory for daily diagnostic log files.
    pub fn configure_log_directory(&mut self, directory: &Path) {
        self.has_explicit_log_directory = true;
        self.logger.configure_directory(directory);
    }

    /// Returns the current diagnostic log snapshot, metadata, and buffered entries.
    #[must_use]
    pub fn get_log_snapshot(&self) -> LogSnapshot {
        self.logger.snapshot()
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
        let recorded = self.logger.record(
            level,
            &LogSource::CoreSubsystem(subsystem),
            event,
            fields,
            message,
        );
        self.emit_log_update_if_recorded(recorded);
        recorded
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
        self.record_log_lazy(
            level,
            &LogSource::CoreSubsystem(subsystem),
            event,
            message,
            build_fields,
        )
    }

    /// Returns a cloned lock-free [`LogFilterGate`] tracking active core diagnostic filter thresholds.
    #[must_use]
    pub fn log_filter_gate(&self) -> LogFilterGate {
        self.logger.filter_gate()
    }

    /// Clears diagnostic logs on behalf of a verified Core plugin holding `log:manage`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `plugin_id` is missing, not a Core plugin, lacks `log:manage`,
    /// or log reinitialization fails.
    pub fn plugin_clear_logs(&mut self, plugin_id: &str) -> Result<LogSnapshot, CoreError> {
        self.require_core_log_permission(plugin_id, PluginPermission::LogManage)?;
        let snapshot = self.logger.clear()?;
        self.emit_event(CoreEvent::LogsCleared);
        Ok(snapshot)
    }

    /// Reads the complete diagnostic log snapshot on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `plugin_id` is missing, not a Core plugin, or lacks `log:read`.
    pub fn plugin_get_logs(&self, plugin_id: &str) -> Result<LogSnapshot, CoreError> {
        self.require_core_log_permission(plugin_id, PluginPermission::LogRead)?;
        Ok(self.logger.snapshot())
    }

    /// Records a structured diagnostic event emitted by a registered plugin under `PLUGIN:<plugin_id>`.
    ///
    /// Any registered Core or External plugin may emit logs; source attribution is strictly bound
    /// to the verified `plugin_id` so plugins cannot spoof core subsystems or other plugins.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] ([`PluginError::PluginNotFound`]) if `plugin_id` is not registered.
    pub fn plugin_log_event(
        &mut self,
        plugin_id: &str,
        level: LogLevel,
        event: &str,
        fields: &BTreeMap<String, String>,
        message: Option<&str>,
    ) -> Result<bool, CoreError> {
        if !self.is_registered_plugin(plugin_id) {
            return Err(CoreError::Plugin(PluginError::PluginNotFound));
        }
        if !self.plugins.is_plugin_active(plugin_id) {
            return Err(CoreError::Plugin(PluginError::PluginDisabled));
        }
        let effective_level = if level == LogLevel::Crash && !self.plugins.is_core_plugin(plugin_id)
        {
            LogLevel::Error
        } else {
            level
        };
        if !self.logger.should_record_plugin(effective_level) {
            return Ok(false);
        }
        let recorded = self.logger.record(
            effective_level,
            &LogSource::Plugin(plugin_id.to_owned()),
            event,
            fields,
            message,
        );
        self.emit_log_update_if_recorded(recorded);
        Ok(recorded)
    }

    /// Registers a sensitive secret value to redact from all future diagnostic log lines.
    pub fn register_log_secret(&mut self, secret: &str) {
        self.logger.register_secret(secret);
    }

    /// Emits [`CoreEvent::LogsUpdated`] when a diagnostic entry passed active log filters.
    pub(super) fn emit_log_update_if_recorded(&mut self, recorded: bool) {
        if !recorded {
            return;
        }
        let counts = self.logger.summary_counts();
        self.emit_event(CoreEvent::LogsUpdated {
            error_count: counts.error_count,
            revision: counts.revision,
            total_entries: counts.total_entries,
            warning_count: counts.warning_count,
        });
    }

    /// Records a structured diagnostic event with zero field or string allocations when logging is
    /// disabled or filtered out by the active threshold.
    pub(super) fn record_log_lazy(
        &mut self,
        level: LogLevel,
        source: &LogSource,
        event: &str,
        message: Option<&str>,
        build_fields: impl FnOnce(&mut BTreeMap<String, String>),
    ) -> bool {
        if !self.logger.should_record(level, source) {
            return false;
        }
        let mut fields = BTreeMap::new();
        build_fields(&mut fields);
        let recorded = self.logger.record(level, source, event, &fields, message);
        self.emit_log_update_if_recorded(recorded);
        recorded
    }

    /// Synchronizes [`crate::logging::LogStore`] configuration from `section "logging"` in `config.nom`.
    pub(super) fn sync_logger_from_config(&mut self) {
        let document = self.config.document();
        let enabled = document
            .get_module_bool("logging", "enabled")
            .unwrap_or(false);
        let include_plugins = document
            .get_module_bool("logging", "include_plugins")
            .unwrap_or(true);
        let level = document
            .get_module_str("logging", "level")
            .and_then(LogLevel::from_str_name)
            .unwrap_or(LogLevel::Info);
        self.logger
            .configure_from_settings(enabled, level, include_plugins);
    }

    /// Returns true when `plugin_id` is currently registered in the active plugin registry.
    fn is_registered_plugin(&self, plugin_id: &str) -> bool {
        self.plugins.contains_plugin(plugin_id)
    }

    /// Enforces that `plugin_id` is a verified Core plugin holding `permission`.
    fn require_core_log_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<(), CoreError> {
        self.plugins.require_permission(plugin_id, permission)?;
        if !self.plugins.is_core_plugin(plugin_id) {
            return Err(CoreError::Plugin(PluginError::OriginMismatch));
        }
        Ok(())
    }
}
