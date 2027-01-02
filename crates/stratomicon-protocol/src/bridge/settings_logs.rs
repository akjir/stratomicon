// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Unified settings persistence, plugin settings mediation, and diagnostic logging on [`CoreBridge`].

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use stratomicon_core::{
    CoreApi, CoreError, LogLevel, LogSubsystem, McpEnabledGate, PluginLogBatchEntry,
    SettingsWriteOptions, StorageRoots, MAX_PLUGIN_LOG_BATCH_SIZE,
};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::logging::{
    normalize_json_log_fields, LogBatchRecordResponseDto, LogDeltaSnapshotDto, LogFileContentDto,
    LogFileSummaryDto, LogRecordResponseDto, LogSnapshotDto, PluginLogBatchEntryDto,
};
use crate::settings::{
    convert_settings_batch_entries, json_to_settings_value, parse_settings_bucket,
    parse_settings_read_view, PluginSettingsGetRequestDto, PluginSettingsRemoveRequestDto,
    PluginSettingsSetBatchRequestDto, PluginSettingsSetRequestDto, SettingsGetRequestDto,
    SettingsReadResultDto, SettingsRemoveRequestDto, SettingsResetScopeRequestDto,
    SettingsScopeDto, SettingsScopeSnapshotDto, SettingsSetBatchRequestDto, SettingsSetRequestDto,
    SettingsSnapshotDto,
};
use crate::telemetry::LockTelemetrySnapshotDto;

impl CoreBridge {
    /// Returns the active open vault's local `db/` directory (`LOCAL_APP_DATA/vaults/<id>/db`)
    /// when a vault is currently open.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn active_vault_db_dir(&self) -> Result<Option<PathBuf>, CoreBridgeError> {
        self.read_core("active_vault_db_dir", |core| Ok(core.active_vault_db_dir()))
    }

    /// Clears buffered diagnostic logs and deletes local log files for the active stream.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or disk reinitialization fails.
    pub fn clear_logs(&self) -> Result<LogSnapshotDto, CoreBridgeError> {
        self.mutate_core("clear_logs", CoreApi::clear_logs)
            .map(LogSnapshotDto::from)
    }

    /// Configures an explicit single override root deriving `LOCAL_APP_DATA`, `LOCAL_CACHE`,
    /// `LOCAL_TEMP`, and `LOCAL_THUMBNAILS` underneath `directory`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or path validation fails.
    pub fn configure_local_data_dir(&self, directory: &Path) -> Result<(), CoreBridgeError> {
        self.mutate_core("configure_local_data_dir", |api| {
            api.configure_local_data_dir(directory)
        })
    }

    /// Configures explicit OS-native [`StorageRoots`] (`LOCAL_APP_DATA`, `LOCAL_CACHE`,
    /// `LOCAL_TEMP`, `LOCAL_THUMBNAILS`) across all core storage gateways.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or path validation fails.
    pub fn configure_storage_roots(&self, roots: StorageRoots) -> Result<(), CoreBridgeError> {
        self.mutate_core("configure_storage_roots", |api| {
            api.configure_storage_roots(roots)
        })
    }

    /// Returns the active configured [`StorageRoots`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn storage_roots(&self) -> Result<StorageRoots, CoreBridgeError> {
        self.read_core("storage_roots", |core| Ok(core.storage_roots().clone()))
    }

    /// Attaches an explicit on-disk `device` `settings.json` path, loading existing options or
    /// initializing a fresh canonical file and synchronizing dependent subsystems.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking, path validation, or disk persistence fails.
    pub fn configure_settings_path(
        &self,
        path: &Path,
    ) -> Result<SettingsSnapshotDto, CoreBridgeError> {
        self.mutate_core_with_deferred_credential_clears("configure_settings_path", |api| {
            let snapshot = api.configure_settings_path(path)?;
            Ok(SettingsSnapshotDto::from_core_with_api(api, &snapshot))
        })
    }

    /// Returns the `core.excluded_paths` patterns currently persisted in the `device` tier.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn device_vault_excluded_paths(&self) -> Result<Vec<String>, CoreBridgeError> {
        self.read_core("device_vault_excluded_paths", |core| {
            Ok(core.device_vault_excluded_paths())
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

    /// Returns the complete multi-tier unified settings snapshot across `device`, `vault_local`,
    /// `vault_shared`, and resolved `effective` layers.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_settings(&self) -> Result<SettingsSnapshotDto, CoreBridgeError> {
        self.read_core("get_settings", |core| {
            let snapshot = core.settings_snapshot();
            Ok(SettingsSnapshotDto::from_core_with_api(core, &snapshot))
        })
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

    /// Returns a cloned lock-free [`McpEnabledGate`] tracking `server.mcp_enabled`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn mcp_enabled_gate(&self) -> Result<McpEnabledGate, CoreBridgeError> {
        if self.core.is_poisoned() {
            return Err(CoreBridgeError::StateUnavailable);
        }
        if let Some(gate) = self.cached_mcp_enabled_gate() {
            return Ok(gate.clone());
        }
        self.read_core("mcp_enabled_gate", |core| Ok(core.mcp_enabled_gate()))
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
    /// Gates entries through [`stratomicon_core::LogFilterGate`] before cloning or normalizing
    /// JSON fields, skipping the core writer lock entirely when logging is disabled while
    /// preserving active-plugin validation errors whenever logging is enabled.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when any processed entry has an invalid level, `plugin_id` is
    /// missing/disabled while logging is enabled, or locking fails.
    pub fn plugin_log_batch(
        &self,
        plugin_id: &str,
        entries: &[PluginLogBatchEntryDto],
    ) -> Result<LogBatchRecordResponseDto, CoreBridgeError> {
        if self.core.is_poisoned() {
            return Err(CoreBridgeError::StateUnavailable);
        }
        let processed = entries.len().min(MAX_PLUGIN_LOG_BATCH_SIZE);
        let overflow_dropped = entries.len().saturating_sub(processed);
        let gate = self.log_filter_gate();
        let mut filtered_dropped = 0usize;
        let mut parsed_entries = Vec::new();
        for entry in &entries[..processed] {
            let level = LogLevel::from_str_name(&entry.level).ok_or(CoreError::InvalidLogLevel)?;
            if gate.is_some_and(|active_gate| !active_gate.allows_plugin(level, true)) {
                filtered_dropped = filtered_dropped.saturating_add(1);
                continue;
            }
            parsed_entries.push(PluginLogBatchEntry {
                event: entry.event.clone(),
                fields: normalize_json_log_fields(entry.fields.as_ref()),
                level,
                message: entry.message.clone(),
            });
        }
        if parsed_entries.is_empty() && gate.is_some_and(|active_gate| !active_gate.is_enabled()) {
            return Ok(LogBatchRecordResponseDto {
                dropped_count: overflow_dropped.saturating_add(filtered_dropped),
                recorded_count: 0,
            });
        }
        let mut outcome = self.mutate_core("plugin_log_batch", |api| {
            api.plugin_log_batch(plugin_id, &parsed_entries)
        })?;
        outcome.dropped_count = outcome
            .dropped_count
            .saturating_add(overflow_dropped)
            .saturating_add(filtered_dropped);
        Ok(LogBatchRecordResponseDto::from(outcome))
    }

    /// Emits a structured diagnostic log entry attributed strictly to registered `plugin_id`,
    /// short-circuiting lock-free when logging is disabled while preserving active-plugin error
    /// semantics when logging is enabled.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the level is invalid, `plugin_id` is unregistered while
    /// logging is enabled, or locking fails.
    pub fn plugin_log_event(
        &self,
        plugin_id: &str,
        level_raw: &str,
        event: &str,
        fields: &BTreeMap<String, String>,
        message: Option<&str>,
    ) -> Result<LogRecordResponseDto, CoreBridgeError> {
        let level = LogLevel::from_str_name(level_raw).ok_or(CoreError::InvalidLogLevel)?;
        if self.core.is_poisoned() {
            return Err(CoreBridgeError::StateUnavailable);
        }
        if let Some(gate) = self.log_filter_gate() {
            if !gate.is_enabled() {
                return Ok(LogRecordResponseDto { recorded: false });
            }
        }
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

    /// Reads one key or a full scope on behalf of an active plugin enforcing `settings:read` and ACLs.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks permission, ACLs deny access, or input validation fails.
    pub fn plugin_settings_get(
        &self,
        request: PluginSettingsGetRequestDto,
    ) -> Result<SettingsReadResultDto, CoreBridgeError> {
        let scope = request.scope.into_core()?;
        let view = parse_settings_read_view(request.view.as_deref())?;
        let result = self.read_core("plugin_settings_get", |core| {
            core.plugin_settings_get(&request.plugin_id, &scope, request.key.as_deref(), view)
        })?;
        Ok(SettingsReadResultDto::from_core(&result))
    }

    /// Removes one key inside a plugin's writable scope and chosen bucket enforcing `settings:write` and ACLs.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on permission, ACL, stale epoch, missing vault, or persistence failure.
    pub fn plugin_settings_remove(
        &self,
        request: PluginSettingsRemoveRequestDto,
    ) -> Result<SettingsScopeSnapshotDto, CoreBridgeError> {
        let scope = request.scope.into_core()?;
        let options = build_write_options(&request.bucket, request.expected_vault_epoch)?;
        let snapshot = self.mutate_core("plugin_settings_remove", |api| {
            api.plugin_settings_remove(&request.plugin_id, &scope, &request.key, options)
        })?;
        Ok(SettingsScopeSnapshotDto::from_core(&snapshot))
    }

    /// Sets one key inside a plugin's writable scope and chosen bucket enforcing `settings:write` and quotas.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on permission, ACL, validation, quota, stale epoch, or persistence failure.
    pub fn plugin_settings_set(
        &self,
        request: PluginSettingsSetRequestDto,
    ) -> Result<SettingsScopeSnapshotDto, CoreBridgeError> {
        let scope = request.scope.into_core()?;
        let options = build_write_options(&request.bucket, request.expected_vault_epoch)?;
        let value = json_to_settings_value(&request.value, options.bucket)?;
        let snapshot = self.mutate_core("plugin_settings_set", |api| {
            api.plugin_settings_set(&request.plugin_id, &scope, &request.key, value, options)
        })?;
        Ok(SettingsScopeSnapshotDto::from_core(&snapshot))
    }

    /// Atomically applies a batch of set and remove entries inside a plugin's writable scope and chosen bucket.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on permission, ACL, validation, quota, stale epoch, or persistence failure.
    pub fn plugin_settings_set_batch(
        &self,
        request: PluginSettingsSetBatchRequestDto,
    ) -> Result<SettingsScopeSnapshotDto, CoreBridgeError> {
        let scope = request.scope.into_core()?;
        let options = build_write_options(&request.bucket, request.expected_vault_epoch)?;
        let entries = convert_settings_batch_entries(request.entries, options.bucket)?;
        let snapshot = self.mutate_core("plugin_settings_set_batch", |api| {
            api.plugin_settings_set_batch(&request.plugin_id, &scope, &entries, options)
        })?;
        Ok(SettingsScopeSnapshotDto::from_core(&snapshot))
    }

    /// Reloads `<vault>/.stratomicon/config.nom` from disk after external edits and returns changed `(scope, keys)` pairs.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or locking fails.
    pub fn reload_vault_shared_settings(
        &self,
    ) -> Result<Vec<(SettingsScopeDto, Vec<String>)>, CoreBridgeError> {
        let diffs = self.mutate_core_with_deferred_credential_clears(
            "reload_vault_shared_settings",
            CoreApi::reload_vault_shared_settings,
        )?;
        Ok(diffs
            .into_iter()
            .map(|(scope, keys)| (SettingsScopeDto::from_core(&scope), keys))
            .collect())
    }

    /// Reloads `<vault>/.stratomicon/config.nom` from disk only when `expected_vault_epoch` still
    /// matches the open vault and no sync cycle is active, returning `true` if any settings changed.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `expected_vault_epoch` is stale, a sync
    /// cycle is currently running, or locking fails.
    pub fn reload_vault_shared_settings_for_epoch(
        &self,
        expected_vault_epoch: u64,
    ) -> Result<bool, CoreBridgeError> {
        self.mutate_core_with_deferred_credential_clears(
            "reload_vault_shared_settings_for_epoch",
            |api| api.reload_vault_shared_settings_for_epoch(expected_vault_epoch),
        )
    }

    /// Reads one key or an entire scope from the unified settings store as Host.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when scope, key, or view validation fails or state is unavailable.
    pub fn settings_get(
        &self,
        request: SettingsGetRequestDto,
    ) -> Result<SettingsReadResultDto, CoreBridgeError> {
        let scope = request.scope.into_core()?;
        let view = parse_settings_read_view(request.view.as_deref())?;
        let result = self.read_core("settings_get", |core| {
            core.settings_get(&scope, request.key.as_deref(), view)
        })?;
        Ok(SettingsReadResultDto::from_core(&result))
    }

    /// Reads one key or an entire scope from the unified settings store as read-only MCP.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when scope, key, or view validation fails or state is unavailable.
    pub fn settings_get_for_mcp(
        &self,
        request: SettingsGetRequestDto,
    ) -> Result<SettingsReadResultDto, CoreBridgeError> {
        let scope = request.scope.into_core()?;
        let view = parse_settings_read_view(request.view.as_deref())?;
        let result = self.read_core("settings_get_for_mcp", |core| {
            core.settings_get_for_mcp(&scope, request.key.as_deref(), view)
        })?;
        Ok(SettingsReadResultDto::from_core(&result))
    }

    /// Removes one key from `(scope, bucket)` as Host and returns the refreshed scope snapshot.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on stale epoch, forbidden tier/domain, missing vault, or persistence failure.
    pub fn settings_remove(
        &self,
        request: SettingsRemoveRequestDto,
    ) -> Result<SettingsScopeSnapshotDto, CoreBridgeError> {
        let scope = request.scope.into_core()?;
        let options = build_write_options(&request.bucket, request.expected_vault_epoch)?;
        let snapshot = self
            .mutate_core_with_deferred_credential_clears("settings_remove", |api| {
                api.settings_remove(&scope, &request.key, options)
            })?;
        Ok(SettingsScopeSnapshotDto::from_core(&snapshot))
    }

    /// Clears all keys inside `(scope, bucket)` as Host and returns the refreshed scope snapshot.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on stale epoch, forbidden tier/domain, missing vault, or persistence failure.
    pub fn settings_reset_scope(
        &self,
        request: SettingsResetScopeRequestDto,
    ) -> Result<SettingsScopeSnapshotDto, CoreBridgeError> {
        let scope = request.scope.into_core()?;
        let options = build_write_options(&request.bucket, request.expected_vault_epoch)?;
        let snapshot = self
            .mutate_core_with_deferred_credential_clears("settings_reset_scope", |api| {
                api.settings_reset_scope(&scope, options)
            })?;
        Ok(SettingsScopeSnapshotDto::from_core(&snapshot))
    }

    /// Sets one typed key inside `(scope, bucket)` as Host and returns the refreshed scope snapshot.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on stale epoch, forbidden tier/domain, validation, or persistence failure.
    pub fn settings_set(
        &self,
        request: SettingsSetRequestDto,
    ) -> Result<SettingsScopeSnapshotDto, CoreBridgeError> {
        let scope = request.scope.into_core()?;
        let options = build_write_options(&request.bucket, request.expected_vault_epoch)?;
        let value = json_to_settings_value(&request.value, options.bucket)?;
        let snapshot = self.mutate_core_with_deferred_credential_clears("settings_set", |api| {
            api.settings_set(&scope, &request.key, value, options)
        })?;
        Ok(SettingsScopeSnapshotDto::from_core(&snapshot))
    }

    /// Atomically applies a batch of set and remove entries inside `(scope, bucket)` as Host.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on stale epoch, forbidden tier/domain, validation, or persistence failure.
    pub fn settings_set_batch(
        &self,
        request: SettingsSetBatchRequestDto,
    ) -> Result<SettingsScopeSnapshotDto, CoreBridgeError> {
        let scope = request.scope.into_core()?;
        let options = build_write_options(&request.bucket, request.expected_vault_epoch)?;
        let entries = convert_settings_batch_entries(request.entries, options.bucket)?;
        let snapshot = self
            .mutate_core_with_deferred_credential_clears("settings_set_batch", |api| {
                api.settings_set_batch(&scope, &entries, options)
            })?;
        Ok(SettingsScopeSnapshotDto::from_core(&snapshot))
    }

    /// Runs a mutating settings operation while capturing origin-change OS keyring deletes so
    /// keyring IPC executes strictly off `Mutex<CoreApi>` after releasing the lock.
    fn mutate_core_with_deferred_credential_clears<T>(
        &self,
        operation_name: &'static str,
        operation: impl FnOnce(&mut CoreApi) -> Result<T, CoreError>,
    ) -> Result<T, CoreBridgeError> {
        let (outcome, deferred_clears) = self
            .mutate_core_with_side_output(operation_name, |api| {
                CoreApi::capture_deferred_credential_clears(|| operation(api))
            })?;
        if !deferred_clears.is_empty() {
            for (error_code, detail) in deferred_clears.execute_off_lock() {
                let _ = self.log_event_lazy(
                    LogLevel::Warn,
                    LogSubsystem::Sync,
                    "sync.credentials.origin_clear_failed",
                    Some(detail),
                    |fields| {
                        fields.insert("error_code".to_owned(), error_code.to_owned());
                    },
                );
            }
        }
        outcome
    }
}

/// Parses bucket and optional epoch guard into core [`SettingsWriteOptions`].
fn build_write_options(
    bucket_raw: &str,
    expected_vault_epoch: Option<u64>,
) -> Result<SettingsWriteOptions, CoreError> {
    let bucket = parse_settings_bucket(bucket_raw)?;
    Ok(SettingsWriteOptions {
        bucket,
        expected_vault_epoch,
    })
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::panic;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    use serde_json::{json, Value as JsonValue};
    use stratomicon_core::{
        CoreApi, CoreError, LogLevel, LogSubsystem, MutationSource, RuntimeMode,
        VAULT_SHARED_SETTINGS_FILE_NAME,
    };

    use crate::bridge::{CoreBridge, CoreBridgeError};
    use crate::settings::{
        SettingsBatchEntryDto, SettingsGetRequestDto, SettingsRemoveRequestDto,
        SettingsResetScopeRequestDto, SettingsScopeDto, SettingsSetBatchRequestDto,
        SettingsSetRequestDto,
    };
    use crate::sync::{ConfigureWebDavSyncRequestDto, WebDavSyncModeDto};

    static SETTINGS_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_settings_test_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = SETTINGS_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-bridge-settings-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    fn logging_global_scope() -> SettingsScopeDto {
        SettingsScopeDto {
            kind: "global".to_owned(),
            name: "logging".to_owned(),
        }
    }

    fn set_device_setting(
        bridge: &CoreBridge,
        scope: SettingsScopeDto,
        key: &str,
        value: JsonValue,
    ) {
        let _ = bridge
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: key.to_owned(),
                scope,
                value,
            })
            .expect("set device setting");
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

        let scope = logging_global_scope();
        set_device_setting(&bridge, scope.clone(), "enabled", JsonValue::Bool(true));
        set_device_setting(
            &bridge,
            scope,
            "level",
            JsonValue::String("info".to_owned()),
        );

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
        let scope = logging_global_scope();
        set_device_setting(&bridge, scope.clone(), "enabled", JsonValue::Bool(true));
        set_device_setting(
            &bridge,
            scope.clone(),
            "level",
            JsonValue::String("info".to_owned()),
        );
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

        set_device_setting(
            &bridge,
            scope,
            "level",
            JsonValue::String("error".to_owned()),
        );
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
        set_device_setting(
            &bridge,
            logging_global_scope(),
            "enabled",
            JsonValue::Bool(true),
        );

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

    #[test]
    fn unified_settings_bridge_crud_and_snapshot_round_trip() {
        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let editor_scope = SettingsScopeDto {
            kind: "global".to_owned(),
            name: "editor".to_owned(),
        };

        let after_set = bridge
            .settings_set(SettingsSetRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "tab_width".to_owned(),
                scope: editor_scope.clone(),
                value: json!(2),
            })
            .expect("settings_set editor.tab_width");
        assert_eq!(after_set.bucket, "device");
        assert_eq!(after_set.bucket_entries["tab_width"], json!(2));
        assert_eq!(after_set.effective_entries["tab_width"], json!(2));

        let read_single = bridge
            .settings_get(SettingsGetRequestDto {
                key: Some("tab_width".to_owned()),
                scope: editor_scope.clone(),
                view: Some("effective".to_owned()),
            })
            .expect("settings_get single key");
        assert_eq!(read_single.value, Some(json!(2)));
        assert_eq!(read_single.view, "effective");

        let read_mcp = bridge
            .settings_get_for_mcp(SettingsGetRequestDto {
                key: Some("tab_width".to_owned()),
                scope: editor_scope.clone(),
                view: None,
            })
            .expect("settings_get_for_mcp");
        assert_eq!(read_mcp.value, Some(json!(2)));

        let snapshot = bridge.get_settings().expect("get_settings");
        assert_eq!(snapshot.device.global["editor"]["tab_width"], json!(2));
        assert_eq!(snapshot.effective.global["editor"]["tab_width"], json!(2));
        assert!(snapshot.vault_local.is_none());
        assert!(snapshot.vault_shared.is_none());

        let after_batch = bridge
            .settings_set_batch(SettingsSetBatchRequestDto {
                bucket: "device".to_owned(),
                entries: vec![
                    SettingsBatchEntryDto {
                        key: "word_wrap".to_owned(),
                        remove: None,
                        value: Some(json!(true)),
                    },
                    SettingsBatchEntryDto {
                        key: "tab_width".to_owned(),
                        remove: Some(true),
                        value: None,
                    },
                ],
                expected_vault_epoch: None,
                scope: editor_scope.clone(),
            })
            .expect("settings_set_batch");
        assert!(!after_batch.bucket_entries.contains_key("tab_width"));
        assert_eq!(after_batch.bucket_entries["word_wrap"], json!(true));
        assert_eq!(after_batch.effective_entries["tab_width"], json!(4));

        let after_remove = bridge
            .settings_remove(SettingsRemoveRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                key: "word_wrap".to_owned(),
                scope: editor_scope.clone(),
            })
            .expect("settings_remove");
        assert!(!after_remove.bucket_entries.contains_key("word_wrap"));

        let core_scope = SettingsScopeDto {
            kind: "global".to_owned(),
            name: "core".to_owned(),
        };
        set_device_setting(
            &bridge,
            core_scope.clone(),
            "excluded_paths",
            json!(["drafts/**"]),
        );
        assert_eq!(
            bridge
                .device_vault_excluded_paths()
                .expect("device_vault_excluded_paths"),
            vec!["drafts/**".to_owned()]
        );

        let after_reset = bridge
            .settings_reset_scope(SettingsResetScopeRequestDto {
                bucket: "device".to_owned(),
                expected_vault_epoch: None,
                scope: core_scope,
            })
            .expect("settings_reset_scope");
        assert!(after_reset.bucket_entries.is_empty());
        assert_eq!(
            bridge
                .device_vault_excluded_paths()
                .expect("cleared exclusions"),
            Vec::<String>::new()
        );

        let gate = bridge.mcp_enabled_gate().expect("mcp_enabled_gate");
        assert!(gate.is_enabled());
    }

    #[test]
    fn reload_vault_shared_settings_for_epoch_guards_stale_epoch_and_active_sync() {
        let vault_dir = unique_settings_test_vault("reload-for-epoch");
        fs::create_dir_all(&vault_dir).expect("create temp vault dir");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let vault_path = vault_dir.to_str().expect("utf8 vault path");
        let _ = bridge.open_vault(vault_path, false).expect("open vault");
        let epoch_one = bridge
            .get_runtime_status()
            .expect("status after open")
            .vault_epoch;

        let editor_scope = SettingsScopeDto {
            kind: "global".to_owned(),
            name: "editor".to_owned(),
        };
        let _ = bridge
            .settings_set(SettingsSetRequestDto {
                bucket: "vault_shared".to_owned(),
                expected_vault_epoch: Some(epoch_one),
                key: "tab_width".to_owned(),
                scope: editor_scope.clone(),
                value: json!(2),
            })
            .expect("seed vault_shared tab_width");

        let shared_path = vault_dir
            .join(".stratomicon")
            .join(VAULT_SHARED_SETTINGS_FILE_NAME);
        let original_nom = fs::read_to_string(&shared_path).expect("read config.nom");
        let edited_nom = original_nom.replace("tab_width 2", "tab_width 8");
        assert_ne!(original_nom, edited_nom);
        fs::write(&shared_path, edited_nom).expect("write external config.nom edit");

        // Matching epoch reloads external changes and reports true, then false when unchanged.
        assert!(bridge
            .reload_vault_shared_settings_for_epoch(epoch_one)
            .expect("reload on matching epoch"));
        let effective = bridge
            .settings_get(SettingsGetRequestDto {
                key: Some("tab_width".to_owned()),
                scope: editor_scope,
                view: Some("effective".to_owned()),
            })
            .expect("read reloaded tab_width");
        assert_eq!(effective.value, Some(json!(8)));
        assert!(!bridge
            .reload_vault_shared_settings_for_epoch(epoch_one)
            .expect("second reload with unchanged file returns false"));

        // Stale epoch is rejected before reading disk.
        let mismatched = bridge.reload_vault_shared_settings_for_epoch(epoch_one.saturating_add(1));
        assert!(
            matches!(
                mismatched,
                Err(CoreBridgeError::Core(CoreError::StaleVaultEpoch))
            ),
            "expected StaleVaultEpoch on wrong epoch, got {mismatched:?}"
        );

        // Reopen advances vault_epoch; prior epoch is rejected.
        let _ = bridge.close_vault().expect("close vault");
        let _ = bridge.open_vault(vault_path, false).expect("reopen vault");
        let epoch_two = bridge
            .get_runtime_status()
            .expect("status after reopen")
            .vault_epoch;
        assert!(epoch_two > epoch_one);
        let stale_after_reopen = bridge.reload_vault_shared_settings_for_epoch(epoch_one);
        assert!(matches!(
            stale_after_reopen,
            Err(CoreBridgeError::Core(CoreError::StaleVaultEpoch))
        ));

        // Active sync cycle rejects reload with SyncInProgress.
        let _ = bridge
            .configure_webdav_sync(ConfigureWebDavSyncRequestDto {
                allow_insecure_local_http: true,
                base_path: String::new(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncModeDto::Manual,
                url: "http://127.0.0.1:1/dav".to_owned(),
                username: String::new(),
            })
            .expect("configure loopback webdav");
        let prepared_sync = bridge
            .lock_core()
            .expect("lock core")
            .prepare_sync_run("manual")
            .expect("start sync run");
        let during_sync = bridge.reload_vault_shared_settings_for_epoch(epoch_two);
        assert!(
            matches!(
                during_sync,
                Err(CoreBridgeError::Core(CoreError::SyncInProgress))
            ),
            "expected SyncInProgress while sync is active, got {during_sync:?}"
        );
        bridge
            .lock_core()
            .expect("lock core for cleanup")
            .commit_sync_run_failure(
                &prepared_sync,
                &CoreError::SyncRemoteUnavailable {
                    detail: "test cleanup".to_owned(),
                },
            );

        let _ = bridge.close_vault();
        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn log_event_lazy_and_disable_handle_trace_level_and_reset_cleanly() {
        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let scope = logging_global_scope();
        set_device_setting(&bridge, scope.clone(), "enabled", JsonValue::Bool(true));

        assert!(!bridge.should_log_core(LogLevel::Trace));
        assert!(!bridge.should_log_core(LogLevel::Debug));
        assert!(bridge.should_log_core(LogLevel::Info));

        let mut closure_calls = 0usize;
        let skipped_at_info = bridge
            .log_event_lazy(
                LogLevel::Trace,
                LogSubsystem::Ui,
                "shell.window.focus_changed",
                None,
                |fields| {
                    closure_calls += 1;
                    fields.insert("window_id".to_owned(), "win-1".to_owned());
                },
            )
            .expect("trace skipped at info");
        assert!(!skipped_at_info);
        assert_eq!(closure_calls, 0);

        set_device_setting(
            &bridge,
            scope.clone(),
            "level",
            JsonValue::String("debug".to_owned()),
        );
        assert!(!bridge.should_log_core(LogLevel::Trace));
        assert!(bridge.should_log_core(LogLevel::Debug));

        let skipped_at_debug = bridge
            .log_event_lazy(
                LogLevel::Trace,
                LogSubsystem::Ui,
                "shell.window.focus_changed",
                None,
                |fields| {
                    closure_calls += 1;
                    fields.insert("window_id".to_owned(), "win-2".to_owned());
                },
            )
            .expect("trace skipped at debug");
        assert!(!skipped_at_debug);
        assert_eq!(closure_calls, 0);

        set_device_setting(
            &bridge,
            scope.clone(),
            "level",
            JsonValue::String("trace".to_owned()),
        );
        assert!(bridge.should_log_core(LogLevel::Trace));

        let recorded_at_trace = bridge
            .log_event_lazy(
                LogLevel::Trace,
                LogSubsystem::Ui,
                "shell.window.focus_changed",
                None,
                |fields| {
                    closure_calls += 1;
                    fields.insert("window_id".to_owned(), "win-2".to_owned());
                },
            )
            .expect("trace recorded at trace level");
        assert!(recorded_at_trace);
        assert_eq!(closure_calls, 1);

        let direct_trace = bridge
            .log_event(
                "trace",
                "ui",
                "shell.window.dom_focus",
                &BTreeMap::from([("action".to_owned(), "focus_tile".to_owned())]),
                None,
            )
            .expect("direct string trace event");
        assert!(direct_trace.recorded);

        let snapshot = bridge.get_logs().expect("read logs");
        assert_eq!(snapshot.minimum_level, "trace");
        assert!(snapshot.lines.iter().any(|line| {
            line.level == Some("trace")
                && line.event.as_deref() == Some("shell.window.focus_changed")
        }));
        assert!(snapshot.lines.iter().any(|line| {
            line.level == Some("trace") && line.event.as_deref() == Some("shell.window.dom_focus")
        }));

        // Disabling logging clears buffers and resets level cleanly back to info.
        set_device_setting(&bridge, scope.clone(), "enabled", JsonValue::Bool(false));
        assert!(!bridge.should_log_core(LogLevel::Trace));
        assert!(!bridge.should_log_core(LogLevel::Info));
        let level_after_disable = bridge
            .settings_get(SettingsGetRequestDto {
                key: Some("level".to_owned()),
                scope: scope.clone(),
                view: Some("effective".to_owned()),
            })
            .expect("read logging level after disable");
        assert_eq!(level_after_disable.value, Some(json!("info")));

        set_device_setting(&bridge, scope, "enabled", JsonValue::Bool(true));
        assert!(
            !bridge.should_log_core(LogLevel::Trace),
            "re-enabling logging must not silently resume trace capture"
        );
        assert!(
            !bridge.should_log_core(LogLevel::Debug),
            "re-enabling logging must not silently resume debug capture"
        );
        assert!(bridge.should_log_core(LogLevel::Info));
    }

    #[test]
    fn plugin_log_batch_and_event_gate_lock_free_when_disabled_and_validate_when_enabled() {
        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let batch = vec![crate::logging::PluginLogBatchEntryDto {
            event: "plugin.debug".to_owned(),
            fields: Some(BTreeMap::from([("nested".to_owned(), json!([1, 2, 3]))])),
            level: "debug".to_owned(),
            message: Some("suppressed".to_owned()),
        }];

        let disabled_batch = bridge
            .plugin_log_batch("missing-plugin", &batch)
            .expect("disabled logging must skip lock and drop batch");
        assert_eq!(disabled_batch.recorded_count, 0);
        assert_eq!(disabled_batch.dropped_count, 1);

        let disabled_event = bridge
            .plugin_log_event(
                "missing-plugin",
                "info",
                "plugin.info",
                &BTreeMap::new(),
                None,
            )
            .expect("disabled logging must skip lock and return recorded=false");
        assert!(!disabled_event.recorded);

        // Invalid level must still fail even when logging is disabled.
        assert!(matches!(
            bridge.plugin_log_event("missing-plugin", "bogus", "e", &BTreeMap::new(), None),
            Err(CoreBridgeError::Core(CoreError::InvalidLogLevel))
        ));

        // When enabled, active-plugin error semantics remain preserved even for filtered levels.
        set_device_setting(
            &bridge,
            logging_global_scope(),
            "enabled",
            JsonValue::Bool(true),
        );
        let missing_err = bridge
            .plugin_log_batch("missing-plugin", &batch)
            .expect_err("enabled logging must validate plugin existence");
        assert_eq!(missing_err.code(), "plugin_not_found");
    }
}
