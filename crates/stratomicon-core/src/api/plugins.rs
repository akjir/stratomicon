// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating plugin registry loading, trust policy toggles, and active
//! ruleset synchronization to [`crate::services::PluginService`].

use std::path::{Path, PathBuf};

use stratomicon_plugin::{
    CorePluginLoadReport, CorePluginWhitelist, PluginDescriptor, PluginOrigin, PluginPermission,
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
        let loaded = self.plugins.configure_core_plugins_dir_excluding(
            directory,
            excluded_ids,
            &self.settings,
            open_vault,
            &mut sink,
        )?;
        self.cache.bump_plugin_generation();
        Ok(loaded)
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
        let report = self.plugins.configure_core_plugins_dir_verified(
            directory,
            whitelist,
            excluded_ids,
            &self.settings,
            open_vault,
            &mut sink,
        )?;
        self.cache.bump_plugin_generation();
        Ok(report)
    }

    /// Configures explicit desktop `--dev-plugin` root directories (at most
    /// [`crate::MAX_DEV_PLUGIN_DIRS`]), staging and activating them immediately even before a
    /// vault is open or alongside an open vault.
    ///
    /// When `auto_trust_host_permissions` is `true`, populates strictly in-memory per-session dev
    /// trust for those exact `(plugin_id, canonical_root)` pairs without persisting to `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the directory limit is exceeded, any root is missing, symlinked,
    /// or non-directory, or staging dev plugins fails, leaving prior registry state intact.
    pub fn configure_dev_plugin_dirs(
        &mut self,
        dirs: &[PathBuf],
        auto_trust_host_permissions: bool,
    ) -> Result<Vec<PluginDescriptor>, CoreError> {
        let vault_epoch = self.vault_session.vault_epoch();
        let open_vault = self.vault_session.optional_open_vault_mut();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        let descriptors = self.plugins.configure_dev_plugin_dirs(
            dirs,
            auto_trust_host_permissions,
            &self.settings,
            open_vault,
            &mut sink,
        )?;
        self.cache.bump_plugin_generation();
        Ok(descriptors)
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

    /// Atomically rescans active vault `.stratomicon/plugins` (when open and
    /// `allow_external_plugins` is `true`) and configured `--dev-plugin` directories, re-applying
    /// in-memory dev session trust, syncing active rulesets, invalidating changed WASM cache
    /// entries, and emitting [`crate::CoreEvent::PluginsChanged`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] without mutating existing registered plugins when staging fails.
    pub fn reload_external_plugins(&mut self) -> Result<Vec<PluginDescriptor>, CoreError> {
        let vault_epoch = self.vault_session.vault_epoch();
        let open_vault = self.vault_session.optional_open_vault_mut();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        let descriptors =
            self.plugins
                .reload_external_plugins(&self.settings, open_vault, &mut sink)?;
        self.cache.bump_plugin_generation();
        Ok(descriptors)
    }

    /// Enables or disables external plugin activation globally, atomically rescanning the active
    /// vault's `.stratomicon/plugins` directory when open, persisting to `settings.json`, and returning
    /// the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when staging external plugins or persisting `global:plugins` to
    /// `settings.json` fails, leaving in-memory policy and registered plugins unchanged.
    pub fn set_allow_external_plugins(
        &mut self,
        allowed: bool,
    ) -> Result<Vec<PluginDescriptor>, CoreError> {
        let now = self.now_utc();
        let vault_epoch = self.vault_session.vault_epoch();
        let open_vault = self.vault_session.optional_open_vault_mut();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        let result = self.plugins.set_allow_external_plugins(
            allowed,
            &mut self.settings,
            open_vault,
            now,
            &mut sink,
        )?;
        self.cache.bump_plugin_generation();
        if !allowed {
            for descriptor in &result {
                if descriptor.origin == PluginOrigin::External && !descriptor.dev_mode {
                    self.plugin_secrets.wipe_plugin_cache(&descriptor.id);
                }
            }
        }
        Ok(result)
    }

    /// Enables or disables global WASM execution across all plugins, persists to `settings.json`,
    /// and returns the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when persisting `global:plugins` to `settings.json` fails.
    pub fn set_global_wasm_enabled(
        &mut self,
        enabled: bool,
    ) -> Result<Vec<PluginDescriptor>, CoreError> {
        let now = self.now_utc();
        let vault_epoch = self.vault_session.vault_epoch();
        let open_vault = self.vault_session.optional_open_vault_mut();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        let descriptors = self.plugins.set_global_wasm_enabled(
            enabled,
            &mut self.settings,
            open_vault,
            now,
            &mut sink,
        )?;
        self.cache.bump_plugin_generation();
        Ok(descriptors)
    }

    /// Enables or disables a registered plugin, persists to `settings.json`, and returns its updated descriptor.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, mandatory (`required true`), or settings persistence fails.
    pub fn set_plugin_enabled(
        &mut self,
        plugin_id: &str,
        enabled: bool,
    ) -> Result<PluginDescriptor, CoreError> {
        let now = self.now_utc();
        let vault_epoch = self.vault_session.vault_epoch();
        let open_vault = self.vault_session.optional_open_vault_mut();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        let descriptor = self.plugins.set_plugin_enabled(
            plugin_id,
            enabled,
            &mut self.settings,
            open_vault,
            now,
            &mut sink,
        )?;
        self.cache.bump_plugin_generation();
        if !descriptor.enabled {
            self.plugin_secrets.wipe_plugin_cache(plugin_id);
        }
        Ok(descriptor)
    }

    /// Grants or revokes hash-pinned desktop host permissions (`system_fs:*`, `os:launch`, `clipboard:*`)
    /// for a plugin, persists to `settings.json`, and returns its updated descriptor.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if the plugin is missing, any requested permission is undeclared or
    /// non-privileged, or settings persistence fails (rolling back policy on error).
    pub fn set_plugin_host_permissions(
        &mut self,
        plugin_id: &str,
        approved_permissions: &[PluginPermission],
    ) -> Result<PluginDescriptor, CoreError> {
        let previously_approved_secrets = self
            .plugins
            .list_plugins()
            .into_iter()
            .find(|descriptor| descriptor.id == plugin_id)
            .map_or_default(|descriptor| {
                descriptor
                    .approved_host_permissions
                    .into_iter()
                    .filter(|permission| {
                        matches!(
                            permission,
                            PluginPermission::SecretsRead | PluginPermission::SecretsWrite
                        )
                    })
                    .collect::<Vec<_>>()
            });
        let now = self.now_utc();
        let vault_epoch = self.vault_session.vault_epoch();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        let descriptor = self.plugins.set_plugin_host_permissions(
            plugin_id,
            approved_permissions,
            &mut self.settings,
            now,
            &mut sink,
        )?;
        self.cache.bump_plugin_generation();
        let revoked_secrets = previously_approved_secrets
            .iter()
            .any(|permission| !descriptor.approved_host_permissions.contains(permission));
        if revoked_secrets {
            self.plugin_secrets.wipe_plugin_cache(plugin_id);
        }
        Ok(descriptor)
    }

    /// Grants or revokes explicit WASM approval for an external plugin and persists to `settings.json`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if the plugin identifier does not exist or settings persistence fails.
    pub fn set_plugin_wasm_approval(
        &mut self,
        plugin_id: &str,
        approved: bool,
    ) -> Result<PluginDescriptor, CoreError> {
        let now = self.now_utc();
        let vault_epoch = self.vault_session.vault_epoch();
        let open_vault = self.vault_session.optional_open_vault_mut();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        let descriptor = self.plugins.set_plugin_wasm_approval(
            plugin_id,
            approved,
            &mut self.settings,
            open_vault,
            now,
            &mut sink,
        )?;
        self.cache.bump_plugin_generation();
        Ok(descriptor)
    }
}
