// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `config.nom` persistence, plugin config mediation, and diagnostic logging on [`CoreBridge`].

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::Value as JsonValue;
use stratomicon_core::{
    ConfigScope, ConfigValue, CoreApi, CoreError, LogLevel, LogSubsystem, PluginLogBatchEntry,
    MAX_PLUGIN_LOG_BATCH_SIZE,
};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::config::{
    config_section_to_json, config_value_to_json, json_to_config_value, ConfigScopeDto,
    ConfigSnapshotDto,
};
use crate::logging::{
    normalize_json_log_fields, LogBatchRecordResponseDto, LogDeltaSnapshotDto, LogFileContentDto,
    LogFileSummaryDto, LogRecordResponseDto, LogSnapshotDto, PluginLogBatchEntryDto,
};
use crate::telemetry::LockTelemetrySnapshotDto;

impl CoreBridge {
    /// Clears buffered diagnostic logs and deletes local log files for the active stream.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or disk reinitialization fails.
    pub fn clear_logs(&self) -> Result<LogSnapshotDto, CoreBridgeError> {
        self.mutate_core("clear_logs", CoreApi::clear_logs)
            .map(LogSnapshotDto::from)
    }

    /// Attaches an explicit on-disk `config.nom` path, loading existing options or writing defaults.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking, path validation, parsing, or disk persistence fails.
    pub fn configure_config_path(&self, path: &Path) -> Result<ConfigSnapshotDto, CoreBridgeError> {
        self.mutate_core("configure_config_path", |api| {
            api.configure_config_path(path)
        })
        .map(ConfigSnapshotDto::from)
    }

    /// Configures an explicit device-local application storage root for per-vault runtime state
    /// (`index.sqlite3`, `index-recovery.json`, `history/`, `sync/`) when no `device` `config.nom`
    /// path is attached.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or path validation fails.
    pub fn configure_local_data_dir(&self, directory: &Path) -> Result<(), CoreBridgeError> {
        self.mutate_core("configure_local_data_dir", |api| {
            api.configure_local_data_dir(directory)
        })
    }

    /// Returns the complete active `config.nom` snapshot across module and plugin scopes.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_config(&self) -> Result<ConfigSnapshotDto, CoreBridgeError> {
        self.read_core("get_config", |core| Ok(core.get_config()))
            .map(ConfigSnapshotDto::from)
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
        self.read_core("get_config_option", |core| {
            core.get_config_option(scope, key)
        })
    }

    /// Returns the complete diagnostic log snapshot for host UI consumers.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_logs(&self) -> Result<LogSnapshotDto, CoreBridgeError> {
        self.read_core("get_logs", |core| Ok(core.get_log_snapshot()))
            .map(LogSnapshotDto::from)
    }

    /// Records a structured host, transport, or UI diagnostic event under a canonical subsystem,
    /// short-circuiting lock-free when logging is disabled or below the active threshold.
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
        if self.core.is_poisoned() {
            return Err(CoreBridgeError::StateUnavailable);
        }
        if let Some(gate) = self.log_filter_gate() {
            if !gate.allows_core(level) {
                return Ok(LogRecordResponseDto { recorded: false });
            }
        }
        let recorded = self.mutate_core("log_event", |api| {
            Ok(api.log_event(level, subsystem, event, fields, message))
        })?;
        Ok(LogRecordResponseDto { recorded })
    }

    /// Records a structured host, transport, or UI diagnostic event lazily with zero allocations
    /// and zero [`CoreApi`] lock contention when logging is disabled or below the active threshold.
    ///
    /// Runs `build_fields` off-lock so caller closures cannot deadlock or poison [`CoreApi`].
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
        if self.core.is_poisoned() {
            return Err(CoreBridgeError::StateUnavailable);
        }
        if let Some(gate) = self.log_filter_gate() {
            if !gate.allows_core(level) {
                return Ok(false);
            }
        }
        let mut fields = BTreeMap::new();
        build_fields(&mut fields);
        self.mutate_core("log_event_lazy", |api| {
            Ok(api.log_event(level, subsystem, event, &fields, message))
        })
    }

    /// Clears diagnostic logs on behalf of a verified Core plugin holding `log:manage`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing, non-Core, lacks `log:manage`, or I/O fails.
    pub fn plugin_clear_logs(&self, plugin_id: &str) -> Result<LogSnapshotDto, CoreBridgeError> {
        self.mutate_core("plugin_clear_logs", |api| api.plugin_clear_logs(plugin_id))
            .map(LogSnapshotDto::from)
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
        let tier = scope_dto.parse_tier()?;
        let scope = ConfigScope::try_from(scope_dto)?;
        if let Some(option_key) = key {
            let value = self.read_core("plugin_get_config_option", |core| {
                core.plugin_get_config_option_in_tier(plugin_id, &scope, tier, option_key)
            })?;
            Ok(value.as_ref().map_or(JsonValue::Null, config_value_to_json))
        } else {
            let section = self.read_core("plugin_get_config_section", |core| {
                core.plugin_get_config_section_in_tier(plugin_id, &scope, tier)
            })?;
            Ok(config_section_to_json(&section))
        }
    }

    /// Reads lock contention telemetry on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when `plugin_id` is missing, non-Core, or lacks `log:read`.
    pub fn plugin_get_lock_telemetry(
        &self,
        plugin_id: &str,
    ) -> Result<LockTelemetrySnapshotDto, CoreBridgeError> {
        self.read_core("plugin_get_lock_telemetry", |core| {
            core.plugin_require_log_permission(plugin_id, false)
        })?;
        Ok(self.lock_telemetry_snapshot())
    }

    /// Reads diagnostic logs on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing, non-Core, or lacks `log:read`.
    pub fn plugin_get_logs(&self, plugin_id: &str) -> Result<LogSnapshotDto, CoreBridgeError> {
        self.read_core("plugin_get_logs", |core| core.plugin_get_logs(plugin_id))
            .map(LogSnapshotDto::from)
    }

    /// Reads an incremental diagnostic log delta on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing, non-Core, or lacks `log:read`.
    pub fn plugin_get_logs_since(
        &self,
        plugin_id: &str,
        after_seq: u64,
    ) -> Result<LogDeltaSnapshotDto, CoreBridgeError> {
        self.read_core("plugin_get_logs_since", |core| {
            core.plugin_get_logs_since(plugin_id, after_seq)
        })
        .map(LogDeltaSnapshotDto::from)
    }

    /// Lists retained local daily log files on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when authorization or local directory listing fails.
    pub fn plugin_list_log_files(
        &self,
        plugin_id: &str,
    ) -> Result<Vec<LogFileSummaryDto>, CoreBridgeError> {
        self.read_core("plugin_list_log_files", |core| {
            core.plugin_list_log_files(plugin_id)
        })
        .map(|files| files.into_iter().map(LogFileSummaryDto::from).collect())
    }

    /// Emits a bounded batch of structured diagnostic entries attributed strictly to `plugin_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when any processed entry has an invalid level, `plugin_id` is
    /// missing/disabled, or locking fails.
    pub fn plugin_log_batch(
        &self,
        plugin_id: &str,
        entries: &[PluginLogBatchEntryDto],
    ) -> Result<LogBatchRecordResponseDto, CoreBridgeError> {
        let processed = entries.len().min(MAX_PLUGIN_LOG_BATCH_SIZE);
        let overflow_dropped = entries.len().saturating_sub(processed);
        let mut parsed_entries = Vec::with_capacity(processed);
        for entry in &entries[..processed] {
            let level = LogLevel::from_str_name(&entry.level).ok_or(CoreError::InvalidLogLevel)?;
            parsed_entries.push(PluginLogBatchEntry {
                event: entry.event.clone(),
                fields: normalize_json_log_fields(entry.fields.as_ref()),
                level,
                message: entry.message.clone(),
            });
        }
        let mut outcome = self.mutate_core("plugin_log_batch", |api| {
            api.plugin_log_batch(plugin_id, &parsed_entries)
        })?;
        outcome.dropped_count = outcome.dropped_count.saturating_add(overflow_dropped);
        Ok(LogBatchRecordResponseDto::from(outcome))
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
        let recorded = self.mutate_core("plugin_log_event", |api| {
            api.plugin_log_event(plugin_id, level, event, fields, message)
        })?;
        Ok(LogRecordResponseDto { recorded })
    }

    /// Reads one retained local daily log file on behalf of a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when authorization, filename validation, or disk reading fails.
    pub fn plugin_read_log_file(
        &self,
        plugin_id: &str,
        file_name: &str,
    ) -> Result<LogFileContentDto, CoreBridgeError> {
        self.read_core("plugin_read_log_file", |core| {
            core.plugin_read_log_file(plugin_id, file_name)
        })
        .map(LogFileContentDto::from)
    }

    /// Resets lock contention telemetry on behalf of a verified Core plugin holding `log:manage`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when `plugin_id` is missing, non-Core, or lacks `log:manage`.
    pub fn plugin_reset_lock_telemetry(
        &self,
        plugin_id: &str,
    ) -> Result<LockTelemetrySnapshotDto, CoreBridgeError> {
        self.read_core("plugin_reset_lock_telemetry", |core| {
            core.plugin_require_log_permission(plugin_id, true)
        })?;
        Ok(self.reset_lock_telemetry())
    }

    /// Resolves the configured local diagnostic log directory for a verified Core plugin holding `log:read`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when authorization fails or the log directory is not configured.
    pub fn plugin_resolve_log_directory(
        &self,
        plugin_id: &str,
    ) -> Result<PathBuf, CoreBridgeError> {
        self.read_core("plugin_resolve_log_directory", |core| {
            core.plugin_resolve_log_directory(plugin_id)
        })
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
        let (scope, tier) = match scope_dto {
            Some(explicit) => {
                let tier = explicit.parse_tier()?;
                (ConfigScope::try_from(explicit)?, tier)
            }
            None => (ConfigScope::plugin(plugin_id)?, None),
        };
        let section = self.mutate_core("plugin_remove_config_option", |api| {
            api.plugin_remove_config_option_in_tier(plugin_id, &scope, tier, key)
        })?;
        Ok(config_section_to_json(&section))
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
        let (scope, tier) = match scope_dto {
            Some(explicit) => {
                let tier = explicit.parse_tier()?;
                (ConfigScope::try_from(explicit)?, tier)
            }
            None => (ConfigScope::plugin(plugin_id)?, None),
        };
        let typed_value = json_to_config_value(value)?;
        let section = self.mutate_core("plugin_set_config_option", |api| {
            api.plugin_set_config_option_in_tier(plugin_id, &scope, tier, key, typed_value)
        })?;
        Ok(config_section_to_json(&section))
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
        self.mutate_core("remove_config_option", |api| {
            api.remove_config_option(&scope, key)
        })
        .map(ConfigSnapshotDto::from)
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
        self.mutate_core("save_raw_config_nom", |api| {
            api.save_raw_config_nom(raw_source)
        })
        .map(ConfigSnapshotDto::from)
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
        self.mutate_core("set_config_option", |api| {
            api.set_config_option(scope, key, typed_value)
        })
        .map(ConfigSnapshotDto::from)
    }
}

#[cfg(test)]
mod tests {
    use std::panic;
    use std::sync::{Arc, Mutex};
    use std::thread;

    use serde_json::Value as JsonValue;
    use stratomicon_core::{CoreApi, LogLevel, LogSubsystem, MutationSource, RuntimeMode};

    use crate::bridge::{CoreBridge, CoreBridgeError};
    use crate::config::ConfigScopeDto;

    fn logging_module_scope() -> ConfigScopeDto {
        ConfigScopeDto {
            kind: "module".to_owned(),
            name: "logging".to_owned(),
            tier: None,
        }
    }

    #[test]
    fn log_event_lazy_skips_closure_lock_free_when_disabled_or_below_threshold() {
        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        assert!(!bridge.should_log_core(LogLevel::Info));
        assert!(!bridge.should_log_core(LogLevel::Crash));

        let mut closure_calls = 0usize;
        let disabled = bridge
            .log_event_lazy(
                LogLevel::Info,
                LogSubsystem::Transport,
                "bridge.disabled",
                None,
                |fields| {
                    closure_calls += 1;
                    fields.insert("phase".to_owned(), "disabled".to_owned());
                },
            )
            .expect("disabled lazy log must return Ok(false)");
        assert!(!disabled);
        assert_eq!(closure_calls, 0);

        let scope = logging_module_scope();
        let _ = bridge
            .set_config_option(scope.clone(), "enabled", &JsonValue::Bool(true))
            .expect("enable logging");
        let _ = bridge
            .set_config_option(scope, "level", &JsonValue::String("info".to_owned()))
            .expect("set info level");

        assert!(!bridge.should_log_core(LogLevel::Debug));
        assert!(bridge.should_log_core(LogLevel::Info));
        assert!(bridge.should_log_core(LogLevel::Crash));

        let filtered = bridge
            .log_event_lazy(
                LogLevel::Debug,
                LogSubsystem::Transport,
                "bridge.debug",
                None,
                |fields| {
                    closure_calls += 1;
                    fields.insert("phase".to_owned(), "debug".to_owned());
                },
            )
            .expect("filtered lazy log must return Ok(false)");
        assert!(!filtered);
        assert_eq!(closure_calls, 0);
    }

    #[test]
    fn log_event_lazy_records_redacted_entries_and_allows_crash_bypass() {
        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let scope = logging_module_scope();
        let _ = bridge
            .set_config_option(scope.clone(), "enabled", &JsonValue::Bool(true))
            .expect("enable logging");
        let _ = bridge
            .set_config_option(
                scope.clone(),
                "level",
                &JsonValue::String("info".to_owned()),
            )
            .expect("set info level");
        {
            let mut core = bridge.lock_core().expect("lock core");
            core.register_log_secret("bridge-secret-value");
        }

        let mut closure_calls = 0usize;
        let recorded = bridge
            .log_event_lazy(
                LogLevel::Warn,
                LogSubsystem::Transport,
                "bridge.warn",
                Some("token=bridge-secret-value"),
                |fields| {
                    closure_calls += 1;
                    fields.insert("secret".to_owned(), "bridge-secret-value".to_owned());
                    fields.insert("outcome".to_owned(), "warned".to_owned());
                },
            )
            .expect("enabled warn log must succeed");
        assert!(recorded);
        assert_eq!(closure_calls, 1);

        let _ = bridge
            .set_config_option(scope, "level", &JsonValue::String("error".to_owned()))
            .expect("set error level");
        assert!(!bridge.should_log_core(LogLevel::Warn));
        assert!(bridge.should_log_core(LogLevel::Crash));

        let crash_recorded = bridge
            .log_event_lazy(
                LogLevel::Crash,
                LogSubsystem::Core,
                "bridge.crash",
                Some("fatal"),
                |fields| {
                    closure_calls += 1;
                    fields.insert("code".to_owned(), "panic".to_owned());
                },
            )
            .expect("crash log must bypass error threshold");
        assert!(crash_recorded);
        assert_eq!(closure_calls, 2);

        let logs = bridge.get_logs().expect("read logs");
        assert!(logs
            .lines
            .iter()
            .any(|line| line.text.contains("bridge.warn") && line.text.contains("outcome=warned")));
        assert!(logs
            .lines
            .iter()
            .any(|line| line.text.contains("bridge.crash") && line.text.contains("code=panic")));
        assert!(logs
            .lines
            .iter()
            .all(|line| !line.text.contains("bridge-secret-value")));
    }

    #[test]
    fn log_event_lazy_returns_state_unavailable_without_running_closure_on_poisoned_mutex() {
        let shared = Arc::new(Mutex::new(CoreApi::new(RuntimeMode::LocalVault)));
        let bridge = CoreBridge::from_shared(Arc::clone(&shared), MutationSource::Ui);
        let _ = bridge
            .set_config_option(logging_module_scope(), "enabled", &JsonValue::Bool(true))
            .expect("enable logging");

        let poison_target = Arc::clone(&shared);
        let join = thread::spawn(move || {
            let _guard = poison_target
                .lock()
                .expect("lock before intentional unwind");
            panic::resume_unwind(Box::new("intentional mutex poison test"));
        });
        assert!(join.join().is_err());

        assert!(!bridge.should_log_core(LogLevel::Error));
        let mut closure_calls = 0usize;
        let outcome = bridge.log_event_lazy(
            LogLevel::Error,
            LogSubsystem::Transport,
            "bridge.poisoned",
            None,
            |fields| {
                closure_calls += 1;
                fields.insert("state".to_owned(), "poisoned".to_owned());
            },
        );
        assert!(matches!(outcome, Err(CoreBridgeError::StateUnavailable)));
        assert_eq!(closure_calls, 0);
    }
}
