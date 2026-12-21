// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin registry loading, trust policy toggles, config persistence, and active ruleset sync on [`CoreApi`].

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use stratomicon_plugin::{
    ActivePluginRuleset, ConfigTierPolicy, CorePluginLoadReport, CorePluginWhitelist,
    PluginDescriptor, PluginOrigin, PluginPermission, RulesetDeclSpec,
};
use stratomicon_ruleset::CompiledRegistry;

use crate::api::plugin_helpers::{
    build_stored_plugin_policies, compile_active_ruleset_entries,
    is_stored_host_permissions_approval_valid, is_stored_wasm_approval_valid, PolicyPinUpdate,
};
use crate::api::CoreApi;
use crate::config::ConfigScope;
use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::runtime::{EXTERNAL_PLUGINS_SUBDIRECTORY, INTERNAL_METADATA_DIRECTORY};

/// Compact active-plugin ruleset signature used to skip redundant ruleset recompilation on policy changes.
#[derive(Eq, PartialEq)]
struct ActiveRulesetSignature {
    package_sha256: Option<String>,
    plugin_id: String,
    rulesets: Vec<RulesetDeclSpec>,
}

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
        let _ = self.sync_plugins_policy_from_config();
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
        let _ = self.sync_plugins_policy_from_config();
        self.sync_active_rulesets_from_plugins();
        self.record_core_verification_logs(&report);
        self.emit_event(CoreEvent::PluginsChanged);
        Ok(report)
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
        if let Err(error) =
            self.persist_plugins_policy_to_config(PolicyPinUpdate::PreserveExistingPins)
        {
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
        if let Err(error) =
            self.persist_plugins_policy_to_config(PolicyPinUpdate::PreserveExistingPins)
        {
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
        if let Err(error) =
            self.persist_plugins_policy_to_config(PolicyPinUpdate::PreserveExistingPins)
        {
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
        if let Err(error) = self
            .persist_plugins_policy_to_config(PolicyPinUpdate::HostPermissionsApproval(plugin_id))
        {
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
        if let Err(error) =
            self.persist_plugins_policy_to_config(PolicyPinUpdate::WasmApproval(plugin_id))
        {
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

    /// Synchronizes [`stratomicon_plugin::PluginTrustPolicy`] from effective `device` + `vault_local`
    /// `plugins` config (`STRAT-CONFIG 0.8.0`).
    ///
    /// Enforces strict SHA-256 hash pinning against loaded `package_sha256` digests.
    /// Returns `true` when any trust policy setting changed.
    pub(super) fn sync_plugins_policy_from_config(&mut self) -> bool {
        let document = self.config.document();
        let allow_external = document
            .get_module_bool("plugins", "allow_external")
            .unwrap_or(false);
        let wasm_enabled = document
            .get_module_bool("plugins", "wasm_enabled")
            .unwrap_or(true);
        let stored_policies = self.config.read_effective_plugin_policies();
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
    fn persist_plugins_policy_to_config(
        &mut self,
        pin_update: PolicyPinUpdate<'_>,
    ) -> Result<(), CoreError> {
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
            &disabled_ids,
            &approved_ids,
            &approved_host_map,
            &existing_policies,
            &loaded_digests,
            pin_update,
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
