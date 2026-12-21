// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin WASM ABI `v2` off-lock invocation, commit mediation, asset reads, and desktop host
//! permission checks on [`CoreApi`].

use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_library::mime_type_for_path;
use stratomicon_plugin::{
    PluginError, PluginPermission, PreparedWasmInvocation, ResolvedPluginAsset, WasmFileInput,
};

use crate::api::plugin_helpers::{
    build_plugin_config_payload, parse_wasm_config_mutation, record_single_wasm_log_entry,
};
use crate::api::CoreApi;
use crate::config::{ConfigScope, ConfigValue};
use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::runtime::RelativeVaultPath;
use crate::storage::files::{self, MAX_PLUGIN_ASSET_BYTES};

/// Maximum structured log entries accepted from a single WASM command response.
const MAX_WASM_LOG_ENTRIES_PER_CALL: usize = 32;

/// Off-lock executable handle for a pre-validated plugin WASM ABI `v2` command invocation.
pub struct PreparedCorePluginCommand {
    command: String,
    file_input: WasmFileInput,
    invocation: PreparedWasmInvocation,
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

impl CoreApi {
    /// Returns all declared and hash-pinned approved desktop host permissions for active `plugin_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing or inactive.
    pub fn approved_host_permissions_for_active(
        &self,
        plugin_id: &str,
    ) -> Result<Vec<PluginPermission>, CoreError> {
        Ok(self
            .plugins
            .approved_host_permissions_for_active(plugin_id)?)
    }

    /// Applies validated `"configMutations"` and structured `"logs"` from an off-lock WASM command
    /// response after re-verifying the vault lifecycle epoch, active plugin status, `wasm:execute`,
    /// global WASM enablement, and hash-pinned external WASM approval.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`] when the vault changed mid-flight, or [`CoreError`]
    /// when the plugin or WASM execution policy was revoked mid-flight or config mutations fail.
    pub fn commit_plugin_command(
        &mut self,
        prepared: &PreparedCorePluginCommand,
        response: &JsonValue,
    ) -> Result<(), CoreError> {
        if self.session.vault_epoch() != prepared.vault_epoch() {
            return Err(CoreError::StaleVaultEpoch);
        }
        let plugin_id = prepared.plugin_id();
        // Re-verify active status, wasm:execute, global wasm_enabled, and external WASM approval.
        let _ = self
            .plugins
            .prepare_command(plugin_id, prepared.command())?;
        self.apply_wasm_config_mutations(plugin_id, response)?;
        self.apply_wasm_log_entries(plugin_id, response);
        self.record_log_lazy(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugin.command.invoke",
            None,
            |fields| {
                fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                fields.insert("command".to_owned(), prepared.command().to_owned());
            },
        );
        Ok(())
    }

    /// Executes a declared plugin WASM ABI `v2` command under the active trust policy and sandbox caps.
    ///
    /// When `payload` contains a `"relativePath"` string and the target plugin holds `file:read`
    /// permission, the host binds the validated regular vault file to the sandbox's ABI `v2`
    /// `stratomicon_host::{file_size, read_file_slice}` streaming imports without copying or Base64
    /// encoding file bytes into JSON. When the plugin holds `config:read`, the host injects a read-only
    /// `"config"` snapshot. When the guest returns `"configMutations"`, the host enforces
    /// `config:write` and applies validated changes atomically strictly to `ConfigScope::Plugin(plugin_id)`.
    /// Optional guest-emitted `"logs"` arrays are recorded under `PLUGIN:<plugin_id>`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin, command, trust policy, permissions, file access, or sandbox fails.
    pub fn invoke_plugin_command(
        &mut self,
        plugin_id: &str,
        command: &str,
        payload: &JsonValue,
    ) -> Result<JsonValue, CoreError> {
        let prepared = self.prepare_plugin_command(plugin_id, command, payload)?;
        let response = prepared.execute()?;
        self.commit_plugin_command(&prepared, &response)?;
        Ok(response)
    }

    /// Validates trust policy, permissions, and optional vault file containment to produce an
    /// off-lock [`PreparedCorePluginCommand`] handle without performing disk reads or WASM work.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin, command, trust policy, permissions, or vault file path fail.
    pub fn prepare_plugin_command(
        &self,
        plugin_id: &str,
        command: &str,
        payload: &JsonValue,
    ) -> Result<PreparedCorePluginCommand, CoreError> {
        let invocation = self.plugins.prepare_command(plugin_id, command)?;
        let (prepared_payload, file_input) =
            self.prepare_plugin_command_inputs(plugin_id, payload)?;
        Ok(PreparedCorePluginCommand {
            command: command.to_owned(),
            file_input,
            invocation,
            payload: prepared_payload,
            plugin_id: plugin_id.to_owned(),
            vault_epoch: self.session.vault_epoch(),
        })
    }

    /// Reads a validated read-only plugin UI asset directly from a plugin directory or `.nomp` archive.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin or asset is missing, escapes root, or exceeds size bounds.
    pub fn read_plugin_asset(
        &self,
        plugin_id: &str,
        asset_relative_path: &str,
    ) -> Result<(Vec<u8>, &'static str), CoreError> {
        let (resolved, mime_type) = self.resolve_plugin_asset(plugin_id, asset_relative_path)?;
        let bytes = resolved.read_bytes(MAX_PLUGIN_ASSET_BYTES)?;
        Ok((bytes, mime_type))
    }

    /// Resolves a validated active plugin asset handle and MIME type for off-lock `ETag` and byte reads.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing or disabled, or the asset path is invalid.
    pub fn resolve_plugin_asset(
        &self,
        plugin_id: &str,
        asset_relative_path: &str,
    ) -> Result<(ResolvedPluginAsset, &'static str), CoreError> {
        let resolved = self
            .plugins
            .resolve_plugin_asset(plugin_id, asset_relative_path)?;
        let mime_type = mime_type_for_path(asset_relative_path);
        Ok((resolved, mime_type))
    }

    /// Verifies that `plugin_id` is active, declares `permission`, and has explicit hash-pinned
    /// user approval when `permission` is a desktop host-privileged capability.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks the manifest permission,
    /// or has not received explicit approval for the active package hash.
    pub fn require_plugin_host_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<(), CoreError> {
        Ok(self
            .plugins
            .require_host_permission(plugin_id, permission)?)
    }

    /// Applies optional guest-emitted `"configMutations"` atomically to `plugin_id`'s own scope.
    fn apply_wasm_config_mutations(
        &mut self,
        plugin_id: &str,
        response: &JsonValue,
    ) -> Result<(), CoreError> {
        let Some(mutations) = response
            .as_object()
            .and_then(|object| object.get("configMutations"))
            .and_then(JsonValue::as_array)
        else {
            return Ok(());
        };
        if mutations.is_empty() {
            return Ok(());
        }
        self.plugins
            .require_permission(plugin_id, PluginPermission::ConfigWrite)?;
        let own_scope = ConfigScope::plugin(plugin_id)?;
        let enforce_external_quota = !self.plugins.is_core_plugin(plugin_id);
        let mut batch: Vec<(String, Option<ConfigValue>)> = Vec::with_capacity(mutations.len());
        let mut changed_keys: Vec<String> = Vec::with_capacity(mutations.len());
        for entry in mutations {
            let (key, value_option) = parse_wasm_config_mutation(entry)?;
            changed_keys.push(key.clone());
            batch.push((key, value_option));
        }
        self.config
            .apply_plugin_mutations(&own_scope, &batch, enforce_external_quota)?;
        self.emit_event(CoreEvent::ConfigChanged {
            keys: changed_keys,
            scope: own_scope,
        });
        Ok(())
    }

    /// Records optional structured `"logs"` entries emitted by a WASM guest strictly under `PLUGIN:<plugin_id>`.
    fn apply_wasm_log_entries(&mut self, plugin_id: &str, response: &JsonValue) {
        if !self.logger.is_enabled() || !self.logger.includes_plugins() {
            return;
        }
        let Some(entries) = response
            .as_object()
            .and_then(|object| object.get("logs"))
            .and_then(JsonValue::as_array)
        else {
            return;
        };
        let allow_crash_level = self.plugins.is_core_plugin(plugin_id);
        let source = LogSource::Plugin(plugin_id.to_owned());
        let mut recorded_any = false;
        for entry in entries.iter().take(MAX_WASM_LOG_ENTRIES_PER_CALL) {
            recorded_any |=
                record_single_wasm_log_entry(&mut self.logger, &source, entry, allow_crash_level);
        }
        self.emit_log_update_if_recorded(recorded_any);
    }

    /// Enriches a command payload with a read-only configuration snapshot (`config:read`) and binds
    /// an optional validated vault file path (`file:read`) for ABI `v2` host streaming without
    /// reading file bytes on-lock.
    fn prepare_plugin_command_inputs(
        &self,
        plugin_id: &str,
        payload: &JsonValue,
    ) -> Result<(JsonValue, WasmFileInput), CoreError> {
        let Some(object) = payload.as_object() else {
            return Ok((payload.clone(), WasmFileInput::None));
        };
        let mut enriched: JsonMap<String, JsonValue> = object.clone();

        if !enriched.contains_key("config")
            && self
                .plugins
                .has_permission(plugin_id, PluginPermission::ConfigRead)
        {
            enriched.insert(
                "config".to_owned(),
                build_plugin_config_payload(
                    self.config.document(),
                    plugin_id,
                    self.plugins.is_core_plugin(plugin_id),
                ),
            );
        }

        let Some(relative_path) = object.get("relativePath").and_then(JsonValue::as_str) else {
            return Ok((JsonValue::Object(enriched), WasmFileInput::None));
        };
        if !self
            .plugins
            .has_permission(plugin_id, PluginPermission::FileRead)
        {
            return Err(CoreError::Plugin(PluginError::PermissionDenied {
                permission: PluginPermission::FileRead.as_str(),
            }));
        }

        let vault = self.vault()?;
        let validated = RelativeVaultPath::parse(relative_path)?;
        let absolute_path = files::resolve_contained_vault_file_with_root(
            vault.canonical_root(),
            vault.root_directory(),
            &validated,
        )?;
        Ok((
            JsonValue::Object(enriched),
            WasmFileInput::File(absolute_path),
        ))
    }
}
