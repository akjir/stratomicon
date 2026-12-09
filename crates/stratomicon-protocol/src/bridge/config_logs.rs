// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `config.nom` persistence, plugin config mediation, and diagnostic logging on [`CoreBridge`].

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::Value as JsonValue;
use stratomicon_core::{ConfigScope, ConfigValue, CoreApi, CoreError, LogLevel, LogSubsystem};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::config::{
    config_section_into_json, config_value_into_json, json_to_config_value, ConfigScopeDto,
    ConfigSnapshotDto,
};
use crate::logging::{LogRecordResponseDto, LogSnapshotDto};

impl CoreBridge {
    /// Clears buffered diagnostic logs and deletes local log files for the active stream.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or disk reinitialization fails.
    pub fn clear_logs(&self) -> Result<LogSnapshotDto, CoreBridgeError> {
        let snapshot = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, CoreApi::clear_logs)?
        };
        Ok(LogSnapshotDto::from(snapshot))
    }

    /// Attaches an explicit on-disk `config.nom` path, loading existing options or writing defaults.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking, path validation, parsing, or disk persistence fails.
    pub fn configure_config_path(&self, path: &Path) -> Result<ConfigSnapshotDto, CoreBridgeError> {
        let snapshot = {
            let mut core = self.lock_core()?;
            core.configure_config_path(path)?
        };
        Ok(ConfigSnapshotDto::from(snapshot))
    }

    /// Returns the complete active `config.nom` snapshot across module and plugin scopes.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_config(&self) -> Result<ConfigSnapshotDto, CoreBridgeError> {
        let snapshot = {
            let core = self.lock_core()?;
            core.get_config()
        };
        Ok(ConfigSnapshotDto::from(snapshot))
    }

    /// Reads one typed configuration option directly without cloning the full configuration snapshot.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when state locking fails or `scope`/`key` fails validation.
    pub fn get_config_option(
        &self,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<Option<ConfigValue>, CoreBridgeError> {
        let core = self.lock_core()?;
        Ok(core.get_config_option(scope, key)?)
    }

    /// Returns the complete diagnostic log snapshot for host UI consumers.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_logs(&self) -> Result<LogSnapshotDto, CoreBridgeError> {
        let snapshot = {
            let core = self.lock_core()?;
            core.get_log_snapshot()
        };
        Ok(LogSnapshotDto::from(snapshot))
    }

    /// Records a structured host, transport, or UI diagnostic event under a canonical subsystem.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when level/subsystem parsing or state locking fails.
    pub fn log_event(
        &self,
        level_raw: &str,
        subsystem_raw: &str,
        event: &str,
        fields: &BTreeMap<String, String>,
        message: Option<&str>,
    ) -> Result<LogRecordResponseDto, CoreBridgeError> {
        let level = LogLevel::from_str_name(level_raw).ok_or(CoreError::InvalidLogLevel)?;
        let subsystem =
            LogSubsystem::from_str_name(subsystem_raw).ok_or(CoreError::InvalidLogSubsystem)?;
        let recorded = {
            let mut core = self.lock_core()?;
            core.log_event(level, subsystem, event, fields, message)
        };
        Ok(LogRecordResponseDto { recorded })
    }

    /// Records a structured host, transport, or UI diagnostic event lazily with zero field or
    /// string allocations when logging is disabled or filtered below the active threshold.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn log_event_lazy<F>(
        &self,
        level: LogLevel,
        subsystem: LogSubsystem,
        event: &str,
        message: Option<&str>,
        build_fields: F,
    ) -> Result<bool, CoreBridgeError>
    where
        F: FnOnce(&mut BTreeMap<String, String>),
    {
        let mut core = self.lock_core()?;
        Ok(core.log_event_lazy(level, subsystem, event, message, build_fields))
    }

    /// Clears diagnostic logs on behalf of a verified Core plugin holding `log:manage`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing, non-Core, lacks `log:manage`, or I/O fails.
    pub fn plugin_clear_logs(&self, plugin_id: &str) -> Result<LogSnapshotDto, CoreBridgeError> {
        let snapshot = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.plugin_clear_logs(plugin_id))?
        };
        Ok(LogSnapshotDto::from(snapshot))
    }

    /// Reads a config option or section on behalf of `plugin_id` (`config:read`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks permission or scope/key validation fails.
    pub fn plugin_get_config(
        &self,
        plugin_id: &str,
        scope_dto: ConfigScopeDto,
        key: Option<&str>,
    ) -> Result<JsonValue, CoreBridgeError> {
        let scope = ConfigScope::try_from(scope_dto)?;
        if let Some(option_key) = key {
            let value = {
                let core = self.lock_core()?;
                core.plugin_get_config_option(plugin_id, &scope, option_key)?
            };
            Ok(value.map_or(JsonValue::Null, config_value_into_json))
        } else {
            let section = {
                let core = self.lock_core()?;
                core.plugin_get_config_section(plugin_id, &scope)?
            };
            Ok(config_section_into_json(section))
        }
    }

    /// Reads diagnostic logs on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing, non-Core, or lacks `log:read`.
    pub fn plugin_get_logs(&self, plugin_id: &str) -> Result<LogSnapshotDto, CoreBridgeError> {
        let snapshot = {
            let core = self.lock_core()?;
            core.plugin_get_logs(plugin_id)?
        };
        Ok(LogSnapshotDto::from(snapshot))
    }

    /// Emits a structured diagnostic log entry attributed strictly to registered `plugin_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the level is invalid, `plugin_id` is unregistered, or locking fails.
    pub fn plugin_log_event(
        &self,
        plugin_id: &str,
        level_raw: &str,
        event: &str,
        fields: &BTreeMap<String, String>,
        message: Option<&str>,
    ) -> Result<LogRecordResponseDto, CoreBridgeError> {
        let level = LogLevel::from_str_name(level_raw).ok_or(CoreError::InvalidLogLevel)?;
        let recorded = {
            let mut core = self.lock_core()?;
            core.plugin_log_event(plugin_id, level, event, fields, message)?
        };
        Ok(LogRecordResponseDto { recorded })
    }

    /// Removes one config option inside `plugin_id`'s writable config scope (`config:write`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when permission, scope isolation, or persistence fails.
    pub fn plugin_remove_config_option(
        &self,
        plugin_id: &str,
        scope_dto: Option<ConfigScopeDto>,
        key: &str,
    ) -> Result<JsonValue, CoreBridgeError> {
        let scope = match scope_dto {
            Some(explicit) => ConfigScope::try_from(explicit)?,
            None => ConfigScope::plugin(plugin_id)?,
        };
        let section = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.plugin_remove_config_option(plugin_id, &scope, key)
            })?
        };
        Ok(config_section_into_json(section))
    }

    /// Sets one config option inside `plugin_id`'s writable config scope (`config:write`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when permission, scope isolation, value bounds, or persistence fails.
    pub fn plugin_set_config_option(
        &self,
        plugin_id: &str,
        scope_dto: Option<ConfigScopeDto>,
        key: &str,
        value: &JsonValue,
    ) -> Result<JsonValue, CoreBridgeError> {
        let scope = match scope_dto {
            Some(explicit) => ConfigScope::try_from(explicit)?,
            None => ConfigScope::plugin(plugin_id)?,
        };
        let typed_value = json_to_config_value(value)?;
        let section = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.plugin_set_config_option(plugin_id, &scope, key, typed_value)
            })?
        };
        Ok(config_section_into_json(section))
    }

    /// Removes one configuration option from `scope_dto` and atomically persists `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when validation or persistence fails.
    pub fn remove_config_option(
        &self,
        scope_dto: ConfigScopeDto,
        key: &str,
    ) -> Result<ConfigSnapshotDto, CoreBridgeError> {
        let scope = ConfigScope::try_from(scope_dto)?;
        let snapshot = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.remove_config_option(&scope, key))?
        };
        Ok(ConfigSnapshotDto::from(snapshot))
    }

    /// Parses and atomically persists raw `config.nom` text.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when syntax, bounds, or persistence fails.
    pub fn save_raw_config_nom(
        &self,
        raw_source: &str,
    ) -> Result<ConfigSnapshotDto, CoreBridgeError> {
        let snapshot = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.save_raw_config_nom(raw_source))?
        };
        Ok(ConfigSnapshotDto::from(snapshot))
    }

    /// Sets one typed configuration option inside `scope_dto` and atomically persists `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when scope, key, value bounds, or disk persistence fail.
    pub fn set_config_option(
        &self,
        scope_dto: ConfigScopeDto,
        key: &str,
        value: &JsonValue,
    ) -> Result<ConfigSnapshotDto, CoreBridgeError> {
        let scope = ConfigScope::try_from(scope_dto)?;
        let typed_value = json_to_config_value(value)?;
        let snapshot = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.set_config_option(scope, key, typed_value)
            })?
        };
        Ok(ConfigSnapshotDto::from(snapshot))
    }
}
