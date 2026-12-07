// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin loading, trust policy, asset reading, and WASM execution on [`CoreBridge`].

use std::path::Path;

use serde_json::Value as JsonValue;
use stratomicon_core::{
    CoreError, CorePluginLoadReport, CorePluginWhitelist, PluginError, PluginPermission,
};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::plugins::PluginDescriptorDto;

/// Maximum host permission entries accepted in one [`CoreBridge::set_plugin_host_permissions`] call.
const MAX_HOST_PERMISSION_REQUESTS: usize = 32;

impl CoreBridge {
    /// Loads bundled Core plugins from `directory` into the managed core plugin registry.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or manifest loading fails.
    pub fn configure_core_plugins_dir(&self, directory: &Path) -> Result<usize, CoreBridgeError> {
        self.configure_core_plugins_dir_excluding(directory, &[])
    }

    /// Loads bundled Core plugins from `directory`, skipping plugin IDs matching `excluded_ids`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or manifest loading fails.
    pub fn configure_core_plugins_dir_excluding(
        &self,
        directory: &Path,
        excluded_ids: &[&str],
    ) -> Result<usize, CoreBridgeError> {
        let mut core = self.lock_core()?;
        Ok(core.configure_core_plugins_dir_excluding(directory, excluded_ids)?)
    }

    /// Loads bundled Core plugins from `directory` verifying every candidate against `whitelist`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or manifest/archive validation fails.
    pub fn configure_core_plugins_dir_verified(
        &self,
        directory: &Path,
        whitelist: &CorePluginWhitelist,
        excluded_ids: &[&str],
    ) -> Result<CorePluginLoadReport, CoreBridgeError> {
        let mut core = self.lock_core()?;
        Ok(core.configure_core_plugins_dir_verified(directory, whitelist, excluded_ids)?)
    }

    /// Executes a declared WASM plugin command under trust policy and sandbox limits.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin, command, policy, or sandbox rejects execution.
    pub fn invoke_plugin_command(
        &self,
        plugin_id: &str,
        command: &str,
        payload: &JsonValue,
    ) -> Result<JsonValue, CoreBridgeError> {
        let mut core = self.lock_core()?;
        Ok(core.with_mutation_source(self.source, |api| {
            api.invoke_plugin_command(plugin_id, command, payload)
        })?)
    }

    /// Lists all loaded plugins with origin, risk classification, and approval status.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_plugins(&self) -> Result<Vec<PluginDescriptorDto>, CoreBridgeError> {
        let descriptors = {
            let core = self.lock_core()?;
            core.list_plugins()
        };
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Reads a validated plugin asset strictly contained within the plugin's root directory.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the asset is missing, invalid, or exceeds size limits.
    pub fn read_plugin_asset(
        &self,
        plugin_id: &str,
        asset_path: &str,
    ) -> Result<(Vec<u8>, &'static str), CoreBridgeError> {
        let core = self.lock_core()?;
        Ok(core.read_plugin_asset(plugin_id, asset_path)?)
    }

    /// Verifies that `plugin_id` is active and holds an explicit hash-pinned approval for `permission`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is inactive, undeclared, or unapproved.
    pub fn require_plugin_host_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<(), CoreBridgeError> {
        let core = self.lock_core()?;
        core.require_plugin_host_permission(plugin_id, permission)?;
        Ok(())
    }

    /// Enables or disables external plugin activation globally and returns the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when state locking or `config.nom` persistence fails.
    pub fn set_allow_external_plugins(
        &self,
        allowed: bool,
    ) -> Result<Vec<PluginDescriptorDto>, CoreBridgeError> {
        let descriptors = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.set_allow_external_plugins(allowed))?
        };
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Toggles global WASM execution across all plugins and returns the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when state locking or `config.nom` persistence fails.
    pub fn set_global_wasm_enabled(
        &self,
        enabled: bool,
    ) -> Result<Vec<PluginDescriptorDto>, CoreBridgeError> {
        let descriptors = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.set_global_wasm_enabled(enabled))?
        };
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Enables or disables a registered plugin and persists the choice to `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing, required, or persistence fails.
    pub fn set_plugin_enabled(
        &self,
        plugin_id: &str,
        enabled: bool,
    ) -> Result<PluginDescriptorDto, CoreBridgeError> {
        let descriptor = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.set_plugin_enabled(plugin_id, enabled)
            })?
        };
        Ok(PluginDescriptorDto::from(descriptor))
    }

    /// Grants or revokes hash-pinned desktop host permissions (`system_fs:*`, `os:launch`) for a plugin.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing, a permission token is invalid or
    /// undeclared, the permission list exceeds the bounded request limit, or state
    /// locking/persistence fails.
    pub fn set_plugin_host_permissions(
        &self,
        plugin_id: &str,
        permission_names: &[String],
    ) -> Result<PluginDescriptorDto, CoreBridgeError> {
        let parsed = parse_host_permissions(permission_names)?;
        let descriptor = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.set_plugin_host_permissions(plugin_id, &parsed)
            })?
        };
        Ok(PluginDescriptorDto::from(descriptor))
    }

    /// Grants or revokes explicit WASM execution approval for an external plugin.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin identifier does not exist or state locking fails.
    pub fn set_plugin_wasm_approval(
        &self,
        plugin_id: &str,
        approved: bool,
    ) -> Result<PluginDescriptorDto, CoreBridgeError> {
        let descriptor = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.set_plugin_wasm_approval(plugin_id, approved)
            })?
        };
        Ok(PluginDescriptorDto::from(descriptor))
    }
}

/// Validates request bounds and parses raw host permission names before locking core state.
fn parse_host_permissions(
    permission_names: &[String],
) -> Result<Vec<PluginPermission>, CoreBridgeError> {
    if permission_names.len() > MAX_HOST_PERMISSION_REQUESTS {
        return Err(CoreBridgeError::Core(CoreError::Plugin(
            PluginError::PermissionDenied {
                permission: "limit_exceeded",
            },
        )));
    }
    let mut parsed = Vec::with_capacity(permission_names.len().min(MAX_HOST_PERMISSION_REQUESTS));
    for raw in permission_names {
        let Some(permission) = PluginPermission::from_str_name(raw.trim()) else {
            return Err(CoreBridgeError::Core(CoreError::Plugin(
                PluginError::PermissionDenied {
                    permission: "unknown",
                },
            )));
        };
        parsed.push(permission);
    }
    Ok(parsed)
}
