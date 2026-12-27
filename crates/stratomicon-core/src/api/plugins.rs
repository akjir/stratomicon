// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating plugin registry loading, trust policy toggles, and active
//! ruleset synchronization to [`crate::services::PluginService`].

use std::path::Path;

use stratomicon_plugin::{
    ConfigTierPolicy, CorePluginLoadReport, CorePluginWhitelist, PluginDescriptor, PluginPermission,
};

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::services::EventLogSink;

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
        let vault_epoch = self.vault_session.vault_epoch();
        let open_vault = self.vault_session.optional_open_vault_mut();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        self.plugins.configure_core_plugins_dir_excluding(
            directory,
            excluded_ids,
            &self.config,
            open_vault,
            &mut sink,
        )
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
        let vault_epoch = self.vault_session.vault_epoch();
        let open_vault = self.vault_session.optional_open_vault_mut();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        self.plugins.configure_core_plugins_dir_verified(
            directory,
            whitelist,
            excluded_ids,
            &self.config,
            open_vault,
            &mut sink,
        )
    }

    /// Returns true when `plugin_id` is registered and currently active.
    #[must_use]
    pub fn is_plugin_active(&self, plugin_id: &str) -> bool {
        self.plugins.registry().require_active(plugin_id).is_ok()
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
        let vault_epoch = self.vault_session.vault_epoch();
        let open_vault = self.vault_session.optional_open_vault_mut();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        self.plugins
            .set_allow_external_plugins(allowed, &mut self.config, open_vault, &mut sink)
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
        let vault_epoch = self.vault_session.vault_epoch();
        let open_vault = self.vault_session.optional_open_vault_mut();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        self.plugins
            .set_global_wasm_enabled(enabled, &mut self.config, open_vault, &mut sink)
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
        let vault_epoch = self.vault_session.vault_epoch();
        let open_vault = self.vault_session.optional_open_vault_mut();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        self.plugins
            .set_plugin_enabled(plugin_id, enabled, &mut self.config, open_vault, &mut sink)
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
        let vault_epoch = self.vault_session.vault_epoch();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        self.plugins.set_plugin_host_permissions(
            plugin_id,
            approved_permissions,
            &mut self.config,
            &mut sink,
        )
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
        let vault_epoch = self.vault_session.vault_epoch();
        let open_vault = self.vault_session.optional_open_vault_mut();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        self.plugins.set_plugin_wasm_approval(
            plugin_id,
            approved,
            &mut self.config,
            open_vault,
            &mut sink,
        )
    }
}
