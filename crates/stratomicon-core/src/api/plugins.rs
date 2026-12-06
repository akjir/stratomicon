// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin registry loading, trust policy persistence, asset reads, and WASM mediation on [`CoreApi`].

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_library::{constant_time_eq_bytes, NomUtcTimestamp};
use stratomicon_plugin::{
    ActivePluginRuleset, ConfigTierPolicy, CorePluginLoadReport, CorePluginWhitelist,
    PluginDescriptor, PluginError, PluginOrigin, PluginPermission,
};

use crate::api::CoreApi;
use crate::config::{ConfigDocument, ConfigScope, ConfigStore};
use crate::config_nom::StoredPluginPolicy;
use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::files::{self, MAX_PLUGIN_ASSET_BYTES};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::logging_store::LogStore;
use crate::ruleset::{compile as compile_rulesets, CompiledRegistry, RulesetInput, RulesetOrigin};
use crate::runtime::{
    RelativeVaultPath, EXTERNAL_PLUGINS_SUBDIRECTORY, INTERNAL_METADATA_DIRECTORY,
};

/// Maximum structured log entries accepted from a single WASM command response.
const MAX_WASM_LOG_ENTRIES_PER_CALL: usize = 32;

impl CoreApi {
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
        let mut fields = BTreeMap::new();
        fields.insert("count".to_owned(), count.to_string());
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugins.core.loaded",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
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
        let mut loaded_fields = BTreeMap::new();
        loaded_fields.insert("count".to_owned(), report.loaded_ids.len().to_string());
        loaded_fields.insert("plugins".to_owned(), report.loaded_ids.join(","));
        let mut recorded_any = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugins.core.verified",
            &loaded_fields,
            None,
        );
        for rejected in &report.rejected {
            let mut rejected_fields = BTreeMap::new();
            rejected_fields.insert("plugin_id".to_owned(), rejected.plugin_id.clone());
            rejected_fields.insert("reason".to_owned(), rejected.reason_code.to_owned());
            recorded_any |= self.logger.record(
                LogLevel::Error,
                &LogSource::CoreSubsystem(LogSubsystem::Plugin),
                "plugins.core.rejected",
                &rejected_fields,
                Some(&rejected.detail),
            );
        }
        self.emit_log_update_if_recorded(recorded_any);
        self.emit_event(CoreEvent::PluginsChanged);
        Ok(report)
    }

    /// Executes a declared plugin WASM command under the active trust policy and sandbox caps.
    ///
    /// When `payload` contains a `"relativePath"` string and the target plugin holds `file:read`
    /// permission, the host reads the bounded vault file safely and injects `"fileBytesBase64"`
    /// into the guest payload. When the plugin holds `config:read`, the host injects a read-only
    /// `"config"` snapshot. When the guest returns `"configMutations"`, the host enforces
    /// `config:write` and applies validated changes strictly to `ConfigScope::Plugin(plugin_id)`.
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
        let prepared_payload = self.prepare_plugin_command_payload(plugin_id, payload)?;
        let response = self
            .plugins
            .invoke_command(plugin_id, command, &prepared_payload)?;
        self.apply_wasm_config_mutations(plugin_id, &response)?;
        self.apply_wasm_log_entries(plugin_id, &response);
        let mut fields = BTreeMap::new();
        fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
        fields.insert("command".to_owned(), command.to_owned());
        let recorded = self.logger.record(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugin.command.invoke",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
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
        let bytes = self.plugins.read_plugin_asset(
            plugin_id,
            asset_relative_path,
            MAX_PLUGIN_ASSET_BYTES,
        )?;
        let mime_type = files::mime_type_for_path(asset_relative_path);
        Ok((bytes, mime_type))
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
        let previous_policy = self.plugins.policy().clone();
        self.plugins.set_global_wasm_enabled(enabled);
        if let Err(error) = self.persist_plugins_policy_to_config() {
            *self.plugins.policy_mut() = previous_policy;
            return Err(error);
        }
        self.sync_active_rulesets_from_plugins();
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
        let previous_policy = self.plugins.policy().clone();
        let descriptor = self.plugins.set_plugin_enabled(plugin_id, enabled)?;
        if let Err(error) = self.persist_plugins_policy_to_config() {
            *self.plugins.policy_mut() = previous_policy;
            return Err(error);
        }
        self.sync_active_rulesets_from_plugins();
        self.record_plugin_policy_log("plugin.enabled", Some(plugin_id), enabled);
        self.emit_event(CoreEvent::PluginsChanged);
        Ok(descriptor)
    }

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
        let mut fields = BTreeMap::new();
        fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
        let permission_names: Vec<&str> = descriptor
            .approved_host_permissions
            .iter()
            .copied()
            .map(PluginPermission::as_str)
            .collect();
        fields.insert("permissions".to_owned(), permission_names.join(","));
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugin.host_permissions.approval",
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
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
        let previous_policy = self.plugins.policy().clone();
        let descriptor = self
            .plugins
            .set_external_wasm_approval(plugin_id, approved)?;
        if let Err(error) = self.persist_plugins_policy_to_config() {
            *self.plugins.policy_mut() = previous_policy;
            return Err(error);
        }
        self.sync_active_rulesets_from_plugins();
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
        let previous = self.rulesets.clone();
        let active_entries = match self.plugins.read_active_plugin_rulesets() {
            Ok(entries) => entries,
            Err(error) => {
                self.record_ruleset_compile_failure(error.code(), error.public_message());
                self.rulesets = CompiledRegistry::empty();
                self.refresh_open_vault_index_if_rulesets_changed(&previous);
                return;
            }
        };

        match compile_active_ruleset_entries(&active_entries) {
            Ok(compiled) => {
                let count = active_entries.len();
                self.rulesets = compiled;
                if count > 0 {
                    let mut fields = BTreeMap::new();
                    fields.insert("count".to_owned(), count.to_string());
                    let recorded = self.logger.record(
                        LogLevel::Debug,
                        &LogSource::CoreSubsystem(LogSubsystem::Plugin),
                        "plugins.rulesets.compiled",
                        &fields,
                        None,
                    );
                    self.emit_log_update_if_recorded(recorded);
                }
            }
            Err((error_code, detail)) => {
                self.record_ruleset_compile_failure(error_code, &detail);
                let core_only: Vec<ActivePluginRuleset> = active_entries
                    .into_iter()
                    .filter(|entry| entry.origin == PluginOrigin::Core)
                    .collect();
                self.rulesets = compile_active_ruleset_entries(&core_only)
                    .unwrap_or_else(|_| CompiledRegistry::empty());
            }
        }
        self.refresh_open_vault_index_if_rulesets_changed(&previous);
    }

    /// Re-indexes an open vault in place when active rulesets changed so `FieldRef` links stay accurate.
    fn refresh_open_vault_index_if_rulesets_changed(&mut self, previous: &CompiledRegistry) {
        if *previous == self.rulesets {
            return;
        }
        if let Some(vault) = self.vault.as_mut() {
            let _ = vault.refresh_index_for_ruleset_change(&self.rulesets);
        }
    }

    /// Synchronizes [`stratomicon_plugin::PluginTrustPolicy`] from `plugins` (`STRAT-CONFIG 0.8.0`).
    ///
    /// Enforces SHA-256 hash pinning whenever both persisted `wasm_sha256` and loaded
    /// `package_sha256` are present. Returns `true` when any trust policy setting changed.
    pub(super) fn sync_plugins_policy_from_config(&mut self) -> bool {
        let plugins_scope = ConfigScope::Module("plugins".to_owned());
        let document = self.config.document();
        let allow_external = document
            .get_bool(&plugins_scope, "allow_external")
            .unwrap_or(false);
        let wasm_enabled = document
            .get_bool(&plugins_scope, "wasm_enabled")
            .unwrap_or(true);
        let stored_policies = self.config.stored().read_plugin_policies();
        let loaded_digests: BTreeMap<String, String> = self
            .plugins
            .list_plugins()
            .into_iter()
            .filter_map(|descriptor| {
                descriptor
                    .package_sha256
                    .map(|digest| (descriptor.id, digest))
            })
            .collect();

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

    /// Applies optional guest-emitted `"configMutations"` strictly to `plugin_id`'s own scope.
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
        let mut changed_keys = Vec::with_capacity(mutations.len());
        for entry in mutations {
            let key = apply_single_wasm_config_mutation(
                &mut self.config,
                &own_scope,
                enforce_external_quota,
                entry,
            )?;
            changed_keys.push(key);
        }
        self.emit_event(CoreEvent::ConfigChanged {
            keys: changed_keys,
            scope: own_scope,
        });
        Ok(())
    }

    /// Records optional structured `"logs"` entries emitted by a WASM guest strictly under `PLUGIN:<plugin_id>`.
    fn apply_wasm_log_entries(&mut self, plugin_id: &str, response: &JsonValue) {
        let Some(entries) = response
            .as_object()
            .and_then(|object| object.get("logs"))
            .and_then(JsonValue::as_array)
        else {
            return;
        };
        let mut recorded_any = false;
        for entry in entries.iter().take(MAX_WASM_LOG_ENTRIES_PER_CALL) {
            recorded_any |= record_single_wasm_log_entry(&mut self.logger, plugin_id, entry);
        }
        self.emit_log_update_if_recorded(recorded_any);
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
        let loaded_digests: BTreeMap<String, String> = self
            .plugins
            .list_plugins()
            .into_iter()
            .filter_map(|descriptor| {
                descriptor
                    .package_sha256
                    .map(|digest| (descriptor.id, digest))
            })
            .collect();

        let now = NomUtcTimestamp::now();
        let mut next_policies: BTreeMap<String, StoredPluginPolicy> = BTreeMap::new();
        for plugin_id in disabled_ids {
            next_policies.entry(plugin_id).or_default().enabled = Some(false);
        }
        for plugin_id in approved_ids {
            let previous = existing_policies.get(&plugin_id);
            let digest = loaded_digests
                .get(&plugin_id)
                .cloned()
                .or_else(|| previous.and_then(|entry| entry.wasm_sha256.clone()));
            let approved_at = previous
                .and_then(|entry| entry.wasm_approved_at)
                .or(Some(now));
            let entry = next_policies.entry(plugin_id).or_default();
            entry.wasm_approved = true;
            entry.wasm_sha256 = digest;
            entry.wasm_approved_at = approved_at;
        }
        for (plugin_id, permissions) in approved_host_map {
            if permissions.is_empty() {
                continue;
            }
            let previous = existing_policies.get(&plugin_id);
            let digest = loaded_digests
                .get(&plugin_id)
                .cloned()
                .or_else(|| previous.and_then(|entry| entry.permissions_sha256.clone()));
            let approved_at = previous
                .and_then(|entry| entry.permissions_approved_at)
                .or(Some(now));
            let entry = next_policies.entry(plugin_id).or_default();
            entry.approved_permissions = permissions
                .into_iter()
                .map(|permission| permission.as_str().to_owned())
                .collect();
            entry.permissions_sha256 = digest;
            entry.permissions_approved_at = approved_at;
        }

        let _ = self
            .config
            .set_plugin_policies(allow_external, wasm_enabled, &next_policies)?;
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

    /// Enriches a command payload with host-read bounded file bytes (`file:read`) and a read-only
    /// configuration snapshot (`config:read`) so WASM guests never access disk directly.
    fn prepare_plugin_command_payload(
        &self,
        plugin_id: &str,
        payload: &JsonValue,
    ) -> Result<JsonValue, CoreError> {
        let Some(object) = payload.as_object() else {
            return Ok(payload.clone());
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
            return Ok(JsonValue::Object(enriched));
        };
        if object.contains_key("fileBytesBase64") || object.contains_key("bytesBase64") {
            return Ok(JsonValue::Object(enriched));
        }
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
        let absolute_path =
            files::resolve_contained_vault_file(vault.root_directory(), &validated)?;
        let max_input = self.plugins.policy().sandbox_limits().max_input_bytes;
        let max_raw_file = (max_input / 4) * 3;
        let bytes = files::read_bounded_bytes(&absolute_path, max_raw_file)?;

        enriched.insert(
            "fileBytesBase64".to_owned(),
            JsonValue::String(files::encode_base64(&bytes)),
        );
        Ok(JsonValue::Object(enriched))
    }

    /// Records a structured diagnostic error when active plugin ruleset compilation fails.
    fn record_ruleset_compile_failure(&mut self, error_code: &str, detail: &str) {
        let mut fields = BTreeMap::new();
        fields.insert("error_code".to_owned(), error_code.to_owned());
        let recorded = self.logger.record(
            LogLevel::Error,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugins.rulesets.compile_failed",
            &fields,
            Some(detail),
        );
        self.emit_log_update_if_recorded(recorded);
    }

    /// Records a structured diagnostic entry for a plugin policy or enablement change.
    fn record_plugin_policy_log(&mut self, event: &str, plugin_id: Option<&str>, enabled: bool) {
        let mut fields = BTreeMap::new();
        if let Some(id) = plugin_id {
            fields.insert("plugin_id".to_owned(), id.to_owned());
        }
        fields.insert("enabled".to_owned(), enabled.to_string());
        let recorded = self.logger.record(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            event,
            &fields,
            None,
        );
        self.emit_log_update_if_recorded(recorded);
    }
}

/// Applies a single validated WASM-requested config mutation to `own_scope` and returns the key.
fn apply_single_wasm_config_mutation(
    store: &mut ConfigStore,
    own_scope: &ConfigScope,
    enforce_external_quota: bool,
    entry: &JsonValue,
) -> Result<String, CoreError> {
    let Some(object) = entry.as_object() else {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    };
    let Some(key) = object.get("key").and_then(JsonValue::as_str) else {
        return Err(CoreError::ConfigInvalidKey);
    };
    if object
        .get("remove")
        .and_then(JsonValue::as_bool)
        .unwrap_or(false)
    {
        let _ = store.remove_option(own_scope, key)?;
        return Ok(key.to_owned());
    }
    let raw_value = object
        .get("value")
        .ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
    let parsed_value = crate::api::config::config_value_from_json(raw_value)?;
    let _ = store.set_option_with_quota(own_scope, key, parsed_value, enforce_external_quota)?;
    Ok(key.to_owned())
}

/// Converts a [`ConfigDocument`] into a least-privilege read-only JSON snapshot for WASM guests (`STRAT-CONFIG-010`).
fn build_plugin_config_payload(
    document: &ConfigDocument,
    plugin_id: &str,
    is_core_plugin: bool,
) -> JsonValue {
    let mut modules = JsonMap::new();
    let mut own_plugin = JsonMap::new();
    for (scope, options) in document.sections() {
        match scope {
            ConfigScope::Module(module_name)
                if is_core_plugin || matches!(module_name.as_str(), "global" | "editor") =>
            {
                let serialized_section = crate::api::config::config_section_to_json(options);
                modules.insert(module_name.clone(), JsonValue::Object(serialized_section));
            }
            ConfigScope::Plugin(id) if id == plugin_id => {
                own_plugin = crate::api::config::config_section_to_json(options);
            }
            ConfigScope::Module(_) | ConfigScope::Plugin(_) => {}
        }
    }
    let mut root = JsonMap::new();
    root.insert("modules".to_owned(), JsonValue::Object(modules));
    root.insert("plugin".to_owned(), JsonValue::Object(own_plugin));
    JsonValue::Object(root)
}

/// Returns true when stored desktop host permissions match any loaded plugin SHA-256 digest.
fn is_stored_host_permissions_approval_valid(
    policy: &StoredPluginPolicy,
    loaded_package_sha256: Option<&String>,
) -> bool {
    if policy.approved_permissions.is_empty() {
        return false;
    }
    match (policy.permissions_sha256.as_deref(), loaded_package_sha256) {
        (Some(pinned), Some(actual)) => {
            constant_time_eq_bytes(pinned.as_bytes(), actual.as_bytes())
        }
        (None, Some(_)) => false,
        (_, None) => true,
    }
}

/// Returns true when a stored `wasm_approved` policy matches any loaded plugin SHA-256 digest.
fn is_stored_wasm_approval_valid(
    policy: &StoredPluginPolicy,
    loaded_package_sha256: Option<&String>,
) -> bool {
    if !policy.wasm_approved {
        return false;
    }
    match (policy.wasm_sha256.as_deref(), loaded_package_sha256) {
        (Some(pinned), Some(actual)) => {
            constant_time_eq_bytes(pinned.as_bytes(), actual.as_bytes())
        }
        (None, Some(_)) => false,
        (_, None) => true,
    }
}

/// Parses and records one guest-emitted JSON log object under `LogSource::Plugin(plugin_id)`.
fn record_single_wasm_log_entry(logger: &mut LogStore, plugin_id: &str, entry: &JsonValue) -> bool {
    let Some(object) = entry.as_object() else {
        return false;
    };
    let level = object
        .get("level")
        .and_then(JsonValue::as_str)
        .and_then(LogLevel::from_str_name)
        .unwrap_or(LogLevel::Info);
    let event = object
        .get("event")
        .and_then(JsonValue::as_str)
        .unwrap_or("wasm.log");
    let message = object.get("message").and_then(JsonValue::as_str);
    let mut fields = BTreeMap::new();
    if let Some(raw_fields) = object.get("fields").and_then(JsonValue::as_object) {
        for (key, value) in raw_fields {
            fields.insert(key.clone(), stringify_json_scalar(value));
        }
    }
    logger.record(
        level,
        &LogSource::Plugin(plugin_id.to_owned()),
        event,
        &fields,
        message,
    )
}

/// Decodes and compiles a list of active plugin ruleset files into a [`CompiledRegistry`].
fn compile_active_ruleset_entries(
    entries: &[ActivePluginRuleset],
) -> Result<CompiledRegistry, (&'static str, String)> {
    if entries.is_empty() {
        return Ok(CompiledRegistry::empty());
    }
    let mut parsed_nodes: Vec<FileNode> = Vec::with_capacity(entries.len());
    for entry in entries {
        let node = parse_nom_base_str(&entry.raw_nom).map_err(|error| {
            (
                "ruleset_nom_base_error",
                format!(
                    "Plugin '{}' ruleset '{}' failed NOM Base 1.0.0 parsing: {error}",
                    entry.plugin_id, entry.path
                ),
            )
        })?;
        parsed_nodes.push(node);
    }

    let mut compiler_inputs: Vec<RulesetInput<'_>> = Vec::with_capacity(entries.len());
    for (entry, file_node) in entries.iter().zip(parsed_nodes.iter()) {
        let (origin, verified_namespace) = match entry.origin {
            PluginOrigin::Core => (RulesetOrigin::Core, "core"),
            PluginOrigin::External => (RulesetOrigin::External, entry.plugin_id.as_str()),
        };
        compiler_inputs.push(RulesetInput {
            file_node,
            origin,
            verified_namespace,
        });
    }

    compile_rulesets(&compiler_inputs).map_err(|error| ("ruleset_compile_error", error.to_string()))
}

/// Converts a JSON value into a compact single-line string for structured log fields.
fn stringify_json_scalar(value: &JsonValue) -> String {
    match value {
        JsonValue::Null => "null".to_owned(),
        JsonValue::Bool(flag) => flag.to_string(),
        JsonValue::Number(number) => number.to_string(),
        JsonValue::String(text) => text.clone(),
        JsonValue::Array(_) | JsonValue::Object(_) => value.to_string(),
    }
}
