// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin WASM ABI `v2` command preparation, commit mediation, asset reads, and desktop host
//! permission verification on [`PluginService`].

use std::collections::BTreeMap;
use std::fs;

use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_library::{mime_type_for_path, NomUtcTimestamp};
use stratomicon_plugin::{
    PluginError, PluginPermission, PreparedWasmInvocation, ResolvedPluginAsset, WasmFileInput,
};

use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::runtime::RelativeVaultPath;
use crate::settings::{
    SettingsBucket, SettingsCaller, SettingsScope, SettingsService, SettingsValue,
    SettingsWriteContext, SettingsWriteOptions,
};
use crate::storage::files::{FileStore, MAX_PLUGIN_ASSET_BYTES};

use super::plugin::PluginService;
use super::plugin_helpers::{
    build_plugin_settings_payload, parse_wasm_settings_mutation, record_single_wasm_log_entry,
};
use super::telemetry::EventLogSink;

/// Maximum settings mutations accepted from a single WASM command response.
const MAX_WASM_SETTINGS_MUTATIONS_PER_CALL: usize = 64;

/// Maximum structured log entries accepted from a single WASM command response.
const MAX_WASM_LOG_ENTRIES_PER_CALL: usize = 32;

/// Off-lock executable handle for a pre-validated plugin WASM ABI `v2` command invocation.
pub struct PreparedCorePluginCommand {
    command: String,
    file_input: WasmFileInput,
    invocation: PreparedWasmInvocation,
    package_sha256: Option<String>,
    payload: JsonValue,
    plugin_id: String,
    vault_epoch: u64,
}

impl PreparedCorePluginCommand {
    /// Returns the declared command name targeted by this invocation.
    #[must_use]
    pub fn command(&self) -> &str {
        self.command.as_str()
    }

    /// Executes the pre-validated WASM command completely off-lock using ABI `v2` host file streaming.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when module loading, validation, fuel/memory caps, file streaming, or guest logic fail.
    pub fn execute(&self) -> Result<JsonValue, CoreError> {
        Ok(self.invocation.execute(&self.payload, &self.file_input)?)
    }

    /// Returns the canonical package SHA-256 hex digest captured when this command was prepared.
    #[must_use]
    pub fn package_sha256(&self) -> Option<&str> {
        self.package_sha256.as_deref()
    }

    /// Returns the canonical plugin identifier owning this invocation.
    #[must_use]
    pub fn plugin_id(&self) -> &str {
        self.plugin_id.as_str()
    }

    /// Returns the vault lifecycle epoch captured when this command was prepared.
    #[must_use]
    pub const fn vault_epoch(&self) -> u64 {
        self.vault_epoch
    }
}

impl PluginService {
    /// Returns all declared and hash-pinned approved desktop host permissions for active `plugin_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing or inactive.
    pub(crate) fn approved_host_permissions_for_active(
        &self,
        plugin_id: &str,
    ) -> Result<Vec<PluginPermission>, CoreError> {
        Ok(self
            .registry()
            .approved_host_permissions_for_active(plugin_id)?)
    }

    /// Applies validated `"settingsMutations"` and `"logs"` from an off-lock WASM command response
    /// after re-verifying the vault epoch and active execution policy.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`] or [`CoreError`] on policy revocation or settings errors.
    pub(crate) fn commit_plugin_command(
        &self,
        current_vault_epoch: u64,
        prepared: &PreparedCorePluginCommand,
        response: &JsonValue,
        settings: &mut SettingsService,
        now: NomUtcTimestamp,
        sink: &mut EventLogSink<'_>,
    ) -> Result<(), CoreError> {
        let plugin_id = prepared.plugin_id();
        if current_vault_epoch != prepared.vault_epoch() {
            let error = CoreError::StaleVaultEpoch;
            record_plugin_command_commit_failure(sink, plugin_id, prepared.command(), &error);
            return Err(error);
        }
        if let Err(error) = self
            .registry()
            .verify_command_executable(plugin_id, prepared.command(), prepared.package_sha256())
            .map_err(CoreError::from)
        {
            record_plugin_command_commit_failure(sink, plugin_id, prepared.command(), &error);
            return Err(error);
        }
        if let Err(error) = self.apply_wasm_settings_mutations(
            current_vault_epoch,
            prepared,
            response,
            settings,
            now,
            sink,
        ) {
            record_plugin_command_commit_failure(sink, plugin_id, prepared.command(), &error);
            return Err(error);
        }
        let guest_logs = self.apply_wasm_log_entries(plugin_id, response, sink);
        sink.record_log_lazy(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugin.command.invoke",
            None,
            |fields| {
                fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                fields.insert("command".to_owned(), prepared.command().to_owned());
                fields.insert("guest_logs".to_owned(), guest_logs.to_string());
            },
        );
        Ok(())
    }

    /// Prepares an off-lock [`PreparedCorePluginCommand`] handle after checking permissions and containment.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when plugin/command validation, permissions, or file containment fail.
    pub(crate) fn prepare_plugin_command(
        &self,
        plugin_id: &str,
        command: &str,
        payload: &JsonValue,
        vault_epoch: u64,
        settings: &SettingsService,
        files: Option<&FileStore>,
    ) -> Result<PreparedCorePluginCommand, CoreError> {
        let invocation = match self.registry().prepare_command(plugin_id, command) {
            Ok(prepared) => prepared,
            Err(error) => {
                let core_error = CoreError::from(error);
                if let Some(queue) = self.deferred_logs() {
                    let _ = queue.record_lazy(
                        LogLevel::Warn,
                        LogSubsystem::Plugin,
                        "plugin.command.prepare_failed",
                        Some(core_error.public_message()),
                        |fields| {
                            fields.insert("command".to_owned(), command.to_owned());
                            fields.insert("error_code".to_owned(), core_error.code().to_owned());
                            fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                            fields.insert("stage".to_owned(), "manifest_or_policy".to_owned());
                        },
                    );
                }
                return Err(core_error);
            }
        };
        let package_sha256 = invocation.package_sha256().map(str::to_owned);
        let (prepared_payload, file_input) =
            match self.prepare_plugin_command_inputs(plugin_id, payload, settings, files) {
                Ok(inputs) => inputs,
                Err(error) => {
                    if let Some(queue) = self.deferred_logs() {
                        let _ = queue.record_lazy(
                            LogLevel::Warn,
                            LogSubsystem::Plugin,
                            "plugin.command.prepare_failed",
                            Some(error.public_message()),
                            |fields| {
                                fields.insert("command".to_owned(), command.to_owned());
                                fields.insert("error_code".to_owned(), error.code().to_owned());
                                fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                                fields.insert("stage".to_owned(), "inputs".to_owned());
                            },
                        );
                    }
                    return Err(error);
                }
            };
        Ok(PreparedCorePluginCommand {
            command: command.to_owned(),
            file_input,
            invocation,
            package_sha256,
            payload: prepared_payload,
            plugin_id: plugin_id.to_owned(),
            vault_epoch,
        })
    }

    /// Reads a validated read-only plugin UI asset directly from a directory or `.nomp` archive.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when missing, escaping root, or exceeding [`MAX_PLUGIN_ASSET_BYTES`].
    pub(crate) fn read_plugin_asset(
        &self,
        plugin_id: &str,
        asset_relative_path: &str,
    ) -> Result<(Vec<u8>, &'static str), CoreError> {
        let (resolved, mime_type) = self.resolve_plugin_asset(plugin_id, asset_relative_path)?;
        let bytes = resolved.read_bytes(MAX_PLUGIN_ASSET_BYTES)?;
        Ok((bytes, mime_type))
    }

    /// Verifies that `plugin_id` is active and holds explicit hash-pinned desktop host approval.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when inactive or unapproved.
    pub(crate) fn require_host_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<(), CoreError> {
        Ok(self
            .registry()
            .require_host_permission(plugin_id, permission)?)
    }

    /// Resolves a validated active plugin asset handle and MIME type for off-lock reads.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when the plugin is missing/disabled or the path is invalid.
    pub(crate) fn resolve_plugin_asset(
        &self,
        plugin_id: &str,
        asset_relative_path: &str,
    ) -> Result<(ResolvedPluginAsset, &'static str), CoreError> {
        let resolved = self
            .registry()
            .resolve_plugin_asset(plugin_id, asset_relative_path)?;
        let mime_type = mime_type_for_path(asset_relative_path);
        Ok((resolved, mime_type))
    }

    /// Applies optional guest-emitted `"settingsMutations"` atomically to `plugin_id`'s own scope.
    fn apply_wasm_settings_mutations(
        &self,
        current_vault_epoch: u64,
        prepared: &PreparedCorePluginCommand,
        response: &JsonValue,
        settings: &mut SettingsService,
        now: NomUtcTimestamp,
        sink: &mut EventLogSink<'_>,
    ) -> Result<(), CoreError> {
        let plugin_id = prepared.plugin_id();
        let expected_vault_epoch = prepared.vault_epoch();
        let Some(mutations) = response
            .as_object()
            .and_then(|object| object.get("settingsMutations"))
            .and_then(JsonValue::as_array)
        else {
            return Ok(());
        };
        if mutations.is_empty() {
            return Ok(());
        }
        self.registry()
            .require_permission(plugin_id, PluginPermission::SettingsWrite)?;
        if mutations.len() > MAX_WASM_SETTINGS_MUTATIONS_PER_CALL {
            return Err(CoreError::ConfigMaxOptionsExceeded {
                max_options: MAX_WASM_SETTINGS_MUTATIONS_PER_CALL,
            });
        }
        let own_scope = SettingsScope::plugin(plugin_id)?;
        let mut by_bucket: BTreeMap<SettingsBucket, Vec<(String, Option<SettingsValue>)>> =
            BTreeMap::new();
        for entry in mutations {
            let (bucket, key, value_option) = parse_wasm_settings_mutation(entry)?;
            if matches!(
                bucket,
                SettingsBucket::VaultLocal | SettingsBucket::VaultShared
            ) && settings.vault_local_id().is_none()
            {
                return Err(CoreError::VaultNotOpen);
            }
            if let Some(ref value) = value_option {
                value.validate_for_bucket(bucket)?;
            }
            by_bucket
                .entry(bucket)
                .or_default()
                .push((key, value_option));
        }

        let is_core = self.registry().is_core_plugin(plugin_id);
        let (read_domains, write_domains) = self.registry().plugin_global_domains(plugin_id);
        let caller = if is_core {
            SettingsCaller::VerifiedCorePlugin {
                global_read_domains: &read_domains,
                global_write_domains: &write_domains,
                plugin_id,
            }
        } else {
            SettingsCaller::ExternalPlugin { plugin_id }
        };
        let context = SettingsWriteContext {
            allow_privileged_host: false,
            caller,
            current_vault_epoch,
            now,
        };
        for (bucket, batch) in by_bucket {
            let options = SettingsWriteOptions {
                bucket,
                expected_vault_epoch: Some(expected_vault_epoch),
            };
            let outcome = settings.set_batch(context, &own_scope, &batch, options)?;
            if !outcome.changed_keys.is_empty() {
                let key_count = outcome.changed_keys.len();
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "settings.changed",
                    None,
                    |fields| {
                        fields.insert(
                            "scope".to_owned(),
                            format!("{}:{}", outcome.scope.kind_str(), outcome.scope.name()),
                        );
                        fields.insert("bucket".to_owned(), outcome.bucket.as_str().to_owned());
                        fields.insert("key_count".to_owned(), key_count.to_string());
                        fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                    },
                );
                sink.emit(CoreEvent::SettingsChanged {
                    bucket: outcome.bucket,
                    keys: outcome.changed_keys,
                    scope: outcome.scope,
                });
            }
        }
        Ok(())
    }

    /// Records optional structured `"logs"` entries emitted by a WASM guest under `PLUGIN:<plugin_id>`,
    /// returning the number of guest entries accepted by the log store.
    fn apply_wasm_log_entries(
        &self,
        plugin_id: &str,
        response: &JsonValue,
        sink: &mut EventLogSink<'_>,
    ) -> usize {
        let should_process = {
            let logger = sink.logger_mut();
            logger.is_enabled() && logger.includes_plugins()
        };
        if !should_process {
            return 0;
        }
        let Some(entries) = response
            .as_object()
            .and_then(|object| object.get("logs"))
            .and_then(JsonValue::as_array)
        else {
            return 0;
        };
        let allow_crash_level = self.registry().is_core_plugin(plugin_id);
        let source = LogSource::Plugin(plugin_id.to_owned());
        let mut recorded_count: usize = 0;
        let store_updated = {
            let logger = sink.logger_mut();
            let revision_before = logger.summary_counts().revision;
            for entry in entries.iter().take(MAX_WASM_LOG_ENTRIES_PER_CALL) {
                if record_single_wasm_log_entry(logger, &source, entry, allow_crash_level) {
                    recorded_count = recorded_count.saturating_add(1);
                }
            }
            logger.summary_counts().revision != revision_before
        };
        sink.emit_log_update_if_recorded(recorded_count > 0 || store_updated);
        recorded_count
    }

    /// Enriches a command payload with settings (`settings:read`) and binds an optional vault file (`file:read`).
    fn prepare_plugin_command_inputs(
        &self,
        plugin_id: &str,
        payload: &JsonValue,
        settings: &SettingsService,
        files: Option<&FileStore>,
    ) -> Result<(JsonValue, WasmFileInput), CoreError> {
        let Some(object) = payload.as_object() else {
            return Ok((payload.clone(), WasmFileInput::None));
        };
        let mut enriched: JsonMap<String, JsonValue> = object.clone();

        if !enriched.contains_key("settings")
            && self
                .registry()
                .has_permission(plugin_id, PluginPermission::SettingsRead)
        {
            let (read_domains, write_domains) = self.registry().plugin_global_domains(plugin_id);
            enriched.insert(
                "settings".to_owned(),
                build_plugin_settings_payload(
                    settings,
                    plugin_id,
                    self.registry().is_core_plugin(plugin_id),
                    &read_domains,
                    &write_domains,
                ),
            );
        }

        let Some(relative_path) = object.get("relativePath").and_then(JsonValue::as_str) else {
            return Ok((JsonValue::Object(enriched), WasmFileInput::None));
        };
        if !self
            .registry()
            .has_permission(plugin_id, PluginPermission::FileRead)
        {
            return Err(CoreError::Plugin(PluginError::PermissionDenied {
                permission: PluginPermission::FileRead.as_str(),
            }));
        }

        let file_store = files.ok_or(CoreError::VaultNotOpen)?;
        let validated = RelativeVaultPath::parse(relative_path)?;
        let canonical_root = fs::canonicalize(file_store.root_directory())?;
        let absolute_path = file_store.resolve_contained_file(&validated)?;
        Ok((
            JsonValue::Object(enriched),
            WasmFileInput::ContainedFile {
                canonical_root,
                path: absolute_path,
            },
        ))
    }
}

/// Logs a sanitized warning when committing an off-lock WASM command fails policy, epoch, or config checks.
fn record_plugin_command_commit_failure(
    sink: &mut EventLogSink<'_>,
    plugin_id: &str,
    command: &str,
    error: &CoreError,
) {
    sink.record_log_lazy(
        LogLevel::Warn,
        &LogSource::CoreSubsystem(LogSubsystem::Plugin),
        "plugin.command.commit_failed",
        Some(error.public_message()),
        |fields| {
            fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
            fields.insert("command".to_owned(), command.to_owned());
            fields.insert("error_code".to_owned(), error.code().to_owned());
        },
    );
}
