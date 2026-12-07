// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin registry loading, trust policy persistence, asset reads, and WASM mediation on [`CoreApi`].

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_library::mime_type_for_path;
use stratomicon_plugin::{
    ActivePluginRuleset, ConfigTierPolicy, CorePluginLoadReport, CorePluginWhitelist,
    PluginDescriptor, PluginError, PluginOrigin, PluginPermission, PreparedWasmInvocation,
    ResolvedPluginAsset, RulesetDeclSpec, WasmFileInput,
};
use stratomicon_ruleset::CompiledRegistry;

use crate::api::plugin_helpers::{
    build_plugin_config_payload, build_stored_plugin_policies, compile_active_ruleset_entries,
    is_stored_host_permissions_approval_valid, is_stored_wasm_approval_valid,
    parse_wasm_config_mutation, record_single_wasm_log_entry,
};
use crate::api::CoreApi;
use crate::config::{ConfigScope, ConfigValue};
use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::runtime::{
    RelativeVaultPath, EXTERNAL_PLUGINS_SUBDIRECTORY, INTERNAL_METADATA_DIRECTORY,
};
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

/// Compact active-plugin ruleset signature used to skip redundant ruleset recompilation on policy changes.
#[derive(Eq, PartialEq)]
struct ActiveRulesetSignature {
    package_sha256: Option<String>,
    plugin_id: String,
    rulesets: Vec<RulesetDeclSpec>,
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
    /// response after verifying the vault lifecycle epoch and active plugin state still match.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`] when the vault changed mid-flight, or [`CoreError`]
    /// when the plugin is no longer active or config mutations violate scope or quota bounds.
    pub fn commit_plugin_command(
        &mut self,
        prepared: &PreparedCorePluginCommand,
        response: &JsonValue,
    ) -> Result<(), CoreError> {
        if self.session.vault_epoch() != prepared.vault_epoch() {
            return Err(CoreError::StaleVaultEpoch);
        }
        let plugin_id = prepared.plugin_id();
        self.plugins
            .require_permission(plugin_id, PluginPermission::WasmExecute)?;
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

    /// Loads bundled Core plugins from `directory` into the active plugin registry.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when manifest parsing, validation, or registration fails.
    pub fn configure_core_plugins_dir(&mut self, directory: &Path) -> Result<usize, CoreError> {
        self.configure_core_plugins_dir_excluding(directory, &[])
    }

    /// Loads bundled Core plugins from `directory`, skipping any plugin ID in `excluded_ids`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when manifest parsing, validation, or registration fails.
    pub fn configure_core_plugins_dir_excluding(
        &mut self,
        directory: &Path,
        excluded_ids: &[&str],
    ) -> Result<usize, CoreError> {
        self.plugins.clear_origin(PluginOrigin::Core);
        let count = self
            .plugins
            .load_core_plugins_dir_excluding(directory, excluded_ids)?;
        self.sync_active_rulesets_from_plugins();
        self.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugins.core.loaded",
            None,
            |fields| {
                fields.insert("count".to_owned(), count.to_string());
            },
        );
        self.emit_event(CoreEvent::PluginsChanged);
        Ok(count)
    }

    /// Loads bundled Core plugins from `directory` enforcing `whitelist` ID and SHA-256 verification.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning, manifest parsing, archive validation,
    /// or registry bounds fail.
    pub fn configure_core_plugins_dir_verified(
        &mut self,
        directory: &Path,
        whitelist: &CorePluginWhitelist,
        excluded_ids: &[&str],
    ) -> Result<CorePluginLoadReport, CoreError> {
        self.plugins.clear_origin(PluginOrigin::Core);
        let report =
            self.plugins
                .load_core_plugins_dir_verified(directory, whitelist, excluded_ids)?;
        self.sync_active_rulesets_from_plugins();
        self.record_core_verification_logs(&report);
        self.emit_event(CoreEvent::PluginsChanged);
        Ok(report)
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

    /// Lists all loaded plugins with origin, risk classification, and active WASM status.
    #[must_use]
    pub fn list_plugins(&self) -> Vec<PluginDescriptor> {
        self.plugins.list_plugins()
    }

    /// Returns the declared [`ConfigTierPolicy`] for `(plugin_id, section)`, defaulting to
    /// [`ConfigTierPolicy::Portable`] when undeclared (`STRAT-PLUGIN-015`).
    #[must_use]
    pub fn plugin_config_tier_policy(&self, plugin_id: &str, section: &str) -> ConfigTierPolicy {
        self.plugins.plugin_config_tier_policy(plugin_id, section)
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

    /// Enables or disables external plugin activation globally, atomically rescanning the active
    /// vault's `.stratomicon/plugins` directory when open, persisting to `config.nom`, and returning
    /// the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when staging external plugins or persisting `section "plugins"` to
    /// `config.nom` fails, leaving in-memory policy and registered plugins unchanged.
    pub fn set_allow_external_plugins(
        &mut self,
        allowed: bool,
    ) -> Result<Vec<PluginDescriptor>, CoreError> {
        let staged_external = self
            .vault
            .as_ref()
            .map(|service| {
                let external_plugins_dir = service
                    .root_directory()
                    .join(INTERNAL_METADATA_DIRECTORY)
                    .join(EXTERNAL_PLUGINS_SUBDIRECTORY);
                self.plugins
                    .prepare_external_plugins_reload(&external_plugins_dir)
            })
            .transpose()?;

        let previous_policy = self.plugins.policy().clone();
        self.plugins.set_allow_external_plugins(allowed);
        if let Err(error) = self.persist_plugins_policy_to_config() {
            *self.plugins.policy_mut() = previous_policy;
            return Err(error);
        }
        if let Some(staged) = staged_external {
            self.plugins.apply_staged_external_plugins(staged);
            let _ = self.sync_plugins_policy_from_config();
        }
        self.sync_active_rulesets_from_plugins();
        self.record_plugin_policy_log("plugins.external.policy", None, allowed);
        self.emit_event(CoreEvent::PluginsChanged);
        Ok(self.plugins.list_plugins())
    }

    /// Enables or disables global WASM execution across all plugins, persists to `config.nom`,
    /// and returns the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when persisting `section "plugins"` to `config.nom` fails.
    pub fn set_global_wasm_enabled(
        &mut self,
        enabled: bool,
    ) -> Result<Vec<PluginDescriptor>, CoreError> {
        let previous_rulesets = self.active_ruleset_signatures();
        let previous_policy = self.plugins.policy().clone();
        self.plugins.set_global_wasm_enabled(enabled);
        if let Err(error) = self.persist_plugins_policy_to_config() {
            *self.plugins.policy_mut() = previous_policy;
            return Err(error);
        }
        if self.active_ruleset_signatures() != previous_rulesets {
            self.sync_active_rulesets_from_plugins();
        }
        self.record_plugin_policy_log("plugins.wasm.policy", None, enabled);
        self.emit_event(CoreEvent::PluginsChanged);
        Ok(self.plugins.list_plugins())
    }

    /// Enables or disables a registered plugin, persists to `config.nom`, and returns its updated descriptor.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, mandatory (`required true`), or config persistence fails.
    pub fn set_plugin_enabled(
        &mut self,
        plugin_id: &str,
        enabled: bool,
    ) -> Result<PluginDescriptor, CoreError> {
        let previous_rulesets = self.active_ruleset_signatures();
        let previous_policy = self.plugins.policy().clone();
        let descriptor = self.plugins.set_plugin_enabled(plugin_id, enabled)?;
        if let Err(error) = self.persist_plugins_policy_to_config() {
            *self.plugins.policy_mut() = previous_policy;
            return Err(error);
        }
        if self.active_ruleset_signatures() != previous_rulesets {
            self.sync_active_rulesets_from_plugins();
        }
        self.record_plugin_policy_log("plugin.enabled", Some(plugin_id), enabled);
        self.emit_event(CoreEvent::PluginsChanged);
        Ok(descriptor)
    }

    /// Grants or revokes hash-pinned desktop host permissions (`system_fs:*`, `os:launch`) for a
    /// plugin, persists to `config.nom`, and returns its updated descriptor.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if the plugin is missing, any requested permission is undeclared or
    /// non-privileged, or config persistence fails (rolling back policy on error).
    pub fn set_plugin_host_permissions(
        &mut self,
        plugin_id: &str,
        approved_permissions: &[PluginPermission],
    ) -> Result<PluginDescriptor, CoreError> {
        let previous_policy = self.plugins.policy().clone();
        let descriptor = self
            .plugins
            .set_host_permissions_approval(plugin_id, approved_permissions)?;
        if let Err(error) = self.persist_plugins_policy_to_config() {
            *self.plugins.policy_mut() = previous_policy;
            return Err(error);
        }
        self.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugin.host_permissions.approval",
            None,
            |fields| {
                fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                let permission_names: Vec<&str> = descriptor
                    .approved_host_permissions
                    .iter()
                    .copied()
                    .map(PluginPermission::as_str)
                    .collect();
                fields.insert("permissions".to_owned(), permission_names.join(","));
            },
        );
        self.emit_event(CoreEvent::PluginsChanged);
        Ok(descriptor)
    }

    /// Grants or revokes explicit WASM approval for an external plugin and persists to `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if the plugin identifier does not exist or config persistence fails.
    pub fn set_plugin_wasm_approval(
        &mut self,
        plugin_id: &str,
        approved: bool,
    ) -> Result<PluginDescriptor, CoreError> {
        let previous_rulesets = self.active_ruleset_signatures();
        let previous_policy = self.plugins.policy().clone();
        let descriptor = self
            .plugins
            .set_external_wasm_approval(plugin_id, approved)?;
        if let Err(error) = self.persist_plugins_policy_to_config() {
            *self.plugins.policy_mut() = previous_policy;
            return Err(error);
        }
        if self.active_ruleset_signatures() != previous_rulesets {
            self.sync_active_rulesets_from_plugins();
        }
        self.record_plugin_policy_log("plugin.wasm.approval", Some(plugin_id), approved);
        self.emit_event(CoreEvent::PluginsChanged);
        Ok(descriptor)
    }

    /// Recompiles the active [`CompiledRegistry`] strictly from currently active plugins (`STRAT-PLUGIN-014`).
    ///
    /// If reading or compiling all active plugin rulesets fails due to an invalid External ruleset,
    /// records a diagnostic `ERROR` under `PLUGIN` and falls back deterministically to compiling
    /// active verified Core plugin rulesets alone.
    pub(super) fn sync_active_rulesets_from_plugins(&mut self) {
        let previous = Arc::clone(&self.rulesets);
        let active_entries = match self.plugins.read_active_plugin_rulesets() {
            Ok(entries) => entries,
            Err(error) => {
                self.record_ruleset_compile_failure(error.code(), error.public_message());
                self.rulesets = Arc::new(CompiledRegistry::empty());
                self.refresh_open_vault_index_if_rulesets_changed(previous.as_ref());
                return;
            }
        };

        match compile_active_ruleset_entries(&active_entries) {
            Ok(compiled) => {
                let count = active_entries.len();
                self.rulesets = Arc::new(compiled);
                if count > 0 {
                    self.record_log_lazy(
                        LogLevel::Debug,
                        &LogSource::CoreSubsystem(LogSubsystem::Plugin),
                        "plugins.rulesets.compiled",
                        None,
                        |fields| {
                            fields.insert("count".to_owned(), count.to_string());
                        },
                    );
                }
            }
            Err((error_code, detail)) => {
                self.record_ruleset_compile_failure(error_code, &detail);
                let core_only: Vec<ActivePluginRuleset> = active_entries
                    .into_iter()
                    .filter(|entry| entry.origin == PluginOrigin::Core)
                    .collect();
                self.rulesets = Arc::new(
                    compile_active_ruleset_entries(&core_only)
                        .unwrap_or_else(|_| CompiledRegistry::empty()),
                );
            }
        }
        self.refresh_open_vault_index_if_rulesets_changed(previous.as_ref());
    }

    /// Synchronizes [`stratomicon_plugin::PluginTrustPolicy`] from `plugins` (`STRAT-CONFIG 0.8.0`).
    ///
    /// Enforces SHA-256 hash pinning whenever both persisted `wasm_sha256` and loaded
    /// `package_sha256` are present. Returns `true` when any trust policy setting changed.
    pub(super) fn sync_plugins_policy_from_config(&mut self) -> bool {
        let document = self.config.document();
        let allow_external = document
            .get_module_bool("plugins", "allow_external")
            .unwrap_or(false);
        let wasm_enabled = document
            .get_module_bool("plugins", "wasm_enabled")
            .unwrap_or(true);
        let stored_policies = self.config.stored().read_plugin_policies();
        let loaded_digests = self.loaded_package_digests();

        let mut disabled = Vec::new();
        let mut approved_external_wasm = Vec::new();
        let mut approved_host_permissions: BTreeMap<String, BTreeSet<PluginPermission>> =
            BTreeMap::new();
        for (plugin_id, policy) in &stored_policies {
            if policy.enabled == Some(false) {
                disabled.push(plugin_id.clone());
            }
            if is_stored_wasm_approval_valid(policy, loaded_digests.get(plugin_id)) {
                approved_external_wasm.push(plugin_id.clone());
            }
            if is_stored_host_permissions_approval_valid(policy, loaded_digests.get(plugin_id)) {
                let parsed: BTreeSet<PluginPermission> = policy
                    .approved_permissions
                    .iter()
                    .filter_map(|token| PluginPermission::from_str_name(token))
                    .filter(|permission| permission.is_host_privileged())
                    .collect();
                if !parsed.is_empty() {
                    approved_host_permissions.insert(plugin_id.clone(), parsed);
                }
            }
        }

        let previous = self.plugins.policy().clone();
        let policy = self.plugins.policy_mut();
        policy.set_allow_external_plugins(allow_external);
        policy.set_global_wasm_enabled(wasm_enabled);
        policy.replace_disabled_plugins(disabled);
        policy.replace_approved_external_wasm(approved_external_wasm);
        policy.replace_approved_host_permissions(approved_host_permissions);
        *self.plugins.policy() != previous
    }

    /// Captures active plugin ruleset descriptors to detect whether a policy toggle affects active rulesets.
    fn active_ruleset_signatures(&self) -> Vec<ActiveRulesetSignature> {
        self.plugins
            .list_plugins()
            .into_iter()
            .filter(|descriptor| descriptor.active && !descriptor.rulesets.is_empty())
            .map(|descriptor| ActiveRulesetSignature {
                package_sha256: descriptor.package_sha256,
                plugin_id: descriptor.id,
                rulesets: descriptor.rulesets,
            })
            .collect()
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
        if !self.logger.is_enabled() {
            return;
        }
        let Some(entries) = response
            .as_object()
            .and_then(|object| object.get("logs"))
            .and_then(JsonValue::as_array)
        else {
            return;
        };
        let source = LogSource::Plugin(plugin_id.to_owned());
        let mut recorded_any = false;
        for entry in entries.iter().take(MAX_WASM_LOG_ENTRIES_PER_CALL) {
            recorded_any |= record_single_wasm_log_entry(&mut self.logger, &source, entry);
        }
        self.emit_log_update_if_recorded(recorded_any);
    }

    /// Collects SHA-256 package digests of all currently loaded plugins keyed by plugin ID.
    fn loaded_package_digests(&self) -> BTreeMap<String, String> {
        self.plugins
            .list_plugins()
            .into_iter()
            .filter_map(|descriptor| {
                descriptor
                    .package_sha256
                    .map(|digest| (descriptor.id, digest))
            })
            .collect()
    }

    /// Persists the active [`stratomicon_plugin::PluginTrustPolicy`] into `plugins` (`STRAT-CONFIG 0.8.0`).
    fn persist_plugins_policy_to_config(&mut self) -> Result<(), CoreError> {
        let plugins_scope = ConfigScope::Module("plugins".to_owned());
        let policy = self.plugins.policy();
        let allow_external = policy.allow_external_plugins();
        let wasm_enabled = policy.global_wasm_enabled();
        let disabled_ids = policy.disabled_plugin_ids();
        let approved_ids = policy.approved_external_wasm_ids();
        let approved_host_map = policy.approved_host_permissions_map().clone();

        let existing_policies = self.config.stored().read_plugin_policies();
        let loaded_digests = self.loaded_package_digests();
        let next_policies = build_stored_plugin_policies(
            disabled_ids,
            approved_ids,
            approved_host_map,
            &existing_policies,
            &loaded_digests,
        );

        self.config
            .set_plugin_policies_quiet(allow_external, wasm_enabled, &next_policies)?;
        self.emit_event(CoreEvent::ConfigChanged {
            keys: vec![
                "allow_external".to_owned(),
                "approved_external_wasm".to_owned(),
                "approved_host_permissions".to_owned(),
                "disabled".to_owned(),
                "wasm_enabled".to_owned(),
            ],
            scope: plugins_scope,
        });
        Ok(())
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

    /// Records Core plugin verification summary and rejection diagnostics with zero allocs when disabled.
    fn record_core_verification_logs(&mut self, report: &CorePluginLoadReport) {
        let source = LogSource::CoreSubsystem(LogSubsystem::Plugin);
        let mut recorded_any = false;
        if self.logger.should_record(LogLevel::Info, &source) {
            let mut loaded_fields = BTreeMap::new();
            loaded_fields.insert("count".to_owned(), report.loaded_ids.len().to_string());
            loaded_fields.insert("plugins".to_owned(), report.loaded_ids.join(","));
            recorded_any |= self.logger.record(
                LogLevel::Info,
                &source,
                "plugins.core.verified",
                &loaded_fields,
                None,
            );
        }
        if self.logger.should_record(LogLevel::Error, &source) {
            for rejected in &report.rejected {
                let mut rejected_fields = BTreeMap::new();
                rejected_fields.insert("plugin_id".to_owned(), rejected.plugin_id.clone());
                rejected_fields.insert("reason".to_owned(), rejected.reason_code.to_owned());
                recorded_any |= self.logger.record(
                    LogLevel::Error,
                    &source,
                    "plugins.core.rejected",
                    &rejected_fields,
                    Some(&rejected.detail),
                );
            }
        }
        self.emit_log_update_if_recorded(recorded_any);
    }

    /// Records a structured diagnostic entry for a plugin policy or enablement change.
    fn record_plugin_policy_log(&mut self, event: &str, plugin_id: Option<&str>, enabled: bool) {
        self.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            event,
            None,
            |fields| {
                if let Some(id) = plugin_id {
                    fields.insert("plugin_id".to_owned(), id.to_owned());
                }
                fields.insert("enabled".to_owned(), enabled.to_string());
            },
        );
    }

    /// Records a structured diagnostic error when active plugin ruleset compilation fails.
    fn record_ruleset_compile_failure(&mut self, error_code: &str, detail: &str) {
        self.record_log_lazy(
            LogLevel::Error,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugins.rulesets.compile_failed",
            Some(detail),
            |fields| {
                fields.insert("error_code".to_owned(), error_code.to_owned());
            },
        );
    }

    /// Re-indexes an open vault in place when active rulesets changed, logging index failures.
    fn refresh_open_vault_index_if_rulesets_changed(&mut self, previous: &CompiledRegistry) {
        if *previous == *self.rulesets {
            return;
        }
        let refresh_result = match self.vault.as_mut() {
            Some(vault) => vault.refresh_index_for_ruleset_change(self.rulesets.as_ref()),
            None => return,
        };
        if let Err(error) = refresh_result {
            self.record_log_lazy(
                LogLevel::Error,
                &LogSource::CoreSubsystem(LogSubsystem::Index),
                "index.ruleset_refresh_failed",
                Some(error.public_message()),
                |fields| {
                    fields.insert("error_code".to_owned(), error.code().to_owned());
                },
            );
        }
    }
}
