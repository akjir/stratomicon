// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating configuration operations to [`crate::services::ConfigService`]
//! and coordinating post-config synchronization across logging, plugins, and workspace state.

use std::collections::{BTreeMap, BTreeSet};
use std::io::ErrorKind;
use std::path::{Component, Path};
use std::sync::Arc;

use stratomicon_library::{is_forbidden_control_or_bidi, PathExclusionSet};

use crate::api::CoreApi;
use crate::config::{
    ConfigDocument, ConfigScope, ConfigSnapshot, ConfigTier, ConfigValue, McpEnabledGate,
};
use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::fs_util::ensure_dir_not_symlinked;
use crate::logging::{LogLevel, LogSource, LogSubsystem, SessionStartContext};
use crate::services::EventLogSink;
use crate::sync::webdav_config::WebDavConfig;

impl CoreApi {
    /// Returns a read-only reference to the active resolved [`ConfigDocument`] without
    /// serializing `config.nom`.
    #[must_use]
    pub const fn config_document(&self) -> &ConfigDocument {
        self.config.document()
    }

    /// Returns the `core.excluded_paths` patterns configured in the `device` tier `config.nom`.
    #[must_use]
    pub fn device_vault_excluded_paths(&self) -> Vec<String> {
        self.config.device_vault_excluded_paths()
    }

    /// Attaches an on-disk `config.nom` path, loading existing options or writing built-in defaults.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is invalid or loading/persisting `config.nom` fails.
    pub fn configure_config_path(&mut self, path: &Path) -> Result<ConfigSnapshot, CoreError> {
        let previous_webdav = self.capture_active_webdav_origin_state();
        let snapshot = self.config.configure_path(path)?;
        self.clear_webdav_credentials_if_origin_changed(previous_webdav);
        if let Some(parent) = path.parent() {
            self.logging.configure_default_directory_under(parent);
            self.thumbnails
                .set_cache_root(parent.join("caches").join("thumbnails"));
            self.context_menus.configure_directory(parent);
        }
        let session_context = self.build_log_session_start_context_if_enabling();
        self.logging
            .sync_from_config_with_context(self.config.document(), session_context);
        let restore_enabled = self.config.is_workspace_state_enabled();
        let vault_epoch = self.vault_session.vault_epoch();
        {
            let mut sink = EventLogSink::new(
                &mut self.events,
                self.logging.store_mut(),
                vault_epoch,
                self.active_source,
            );
            self.workspace
                .clear_when_disabled(restore_enabled, &mut sink);
        }
        let exclusions_changed = self.vault_session.sync_exclusions_from_config(
            &self.config,
            &self.plugins,
            &mut self.events,
            &mut self.logging,
            self.active_source,
        );
        if exclusions_changed {
            self.clear_active_vault_thumbnail_cache();
            self.notify_visible_sync_conflicts_if_present();
        }
        if self.plugins.sync_policy_from_config(&self.config) {
            let open_vault = self.vault_session.optional_open_vault_mut();
            let mut sink = EventLogSink::new(
                &mut self.events,
                self.logging.store_mut(),
                vault_epoch,
                self.active_source,
            );
            self.plugins.sync_active_rulesets(open_vault, &mut sink);
            sink.emit(CoreEvent::PluginsChanged);
        }
        Ok(snapshot)
    }

    /// Configures an explicit device-local application storage root for per-vault runtime state
    /// (`index.sqlite3`, `index-recovery.json`, `history/`, `sync/`), default diagnostic logs,
    /// thumbnails, and custom context menus when no `device` `config.nom` path is attached.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidVaultPathSegment`] when `directory` is empty, contains null
    /// bytes, parent traversal (`..`), control/`BiDi` characters, or points to an existing
    /// non-directory file.
    pub fn configure_local_data_dir(&mut self, directory: &Path) -> Result<(), CoreError> {
        validate_local_data_dir_path(directory)?;
        self.vault_session
            .set_local_data_dir(directory.to_path_buf());
        if self.config.config_path().is_none() {
            self.logging.configure_default_directory_under(directory);
            self.thumbnails
                .set_cache_root(directory.join("caches").join("thumbnails"));
            self.context_menus.configure_directory(directory);
        }
        Ok(())
    }

    /// Returns the complete active configuration snapshot and canonical `config.nom` text.
    #[must_use]
    pub fn get_config(&self) -> ConfigSnapshot {
        self.config.snapshot()
    }

    /// Reads one typed configuration option from `scope`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `scope` or `key` fails identifier validation.
    pub fn get_config_option(
        &self,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<Option<ConfigValue>, CoreError> {
        self.config.get_option(scope, key)
    }

    /// Returns a cloned lock-free [`McpEnabledGate`] tracking the active `server.mcp_enabled` toggle.
    #[must_use]
    pub fn mcp_enabled_gate(&self) -> McpEnabledGate {
        self.config.mcp_enabled_gate()
    }

    /// Reads one configuration option on behalf of `plugin_id` after enforcing `config:read`
    /// and least-privilege scope rules (`STRAT-CONFIG-010`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, lacks `config:read`, targets a forbidden
    /// scope, or inputs are invalid.
    pub fn plugin_get_config_option(
        &self,
        plugin_id: &str,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<Option<ConfigValue>, CoreError> {
        self.plugin_get_config_option_in_tier(plugin_id, scope, None, key)
    }

    /// Reads one configuration option on behalf of `plugin_id`, optionally isolated to one `tier`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, lacks `config:read`, targets a forbidden
    /// scope, or inputs are invalid.
    pub fn plugin_get_config_option_in_tier(
        &self,
        plugin_id: &str,
        scope: &ConfigScope,
        tier: Option<ConfigTier>,
        key: &str,
    ) -> Result<Option<ConfigValue>, CoreError> {
        self.config
            .plugin_get_option_in_tier(self.plugins.registry(), plugin_id, scope, tier, key)
    }

    /// Reads all options in `scope` on behalf of `plugin_id` after enforcing `config:read`
    /// and least-privilege scope rules (`STRAT-CONFIG-010`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, lacks `config:read`, targets a forbidden
    /// scope, or `scope` is invalid.
    pub fn plugin_get_config_section(
        &self,
        plugin_id: &str,
        scope: &ConfigScope,
    ) -> Result<BTreeMap<String, ConfigValue>, CoreError> {
        self.plugin_get_config_section_in_tier(plugin_id, scope, None)
    }

    /// Reads all options in `scope` on behalf of `plugin_id`, optionally isolated to one `tier`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, lacks `config:read`, targets a forbidden
    /// scope, or `scope` is invalid.
    pub fn plugin_get_config_section_in_tier(
        &self,
        plugin_id: &str,
        scope: &ConfigScope,
        tier: Option<ConfigTier>,
    ) -> Result<BTreeMap<String, ConfigValue>, CoreError> {
        self.config
            .plugin_get_section_in_tier(self.plugins.registry(), plugin_id, scope, tier)
    }

    /// Removes one option inside `plugin_id`'s writable config scope after enforcing `config:write`.
    ///
    /// External plugins may write only to `ConfigScope::Plugin(plugin_id)`. Verified Core plugins
    /// may also write to built-in module sections explicitly declared via `config_modules` in `plugin.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, lacks `config:write`, targets a forbidden scope,
    /// or disk persistence fails.
    pub fn plugin_remove_config_option(
        &mut self,
        plugin_id: &str,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<BTreeMap<String, ConfigValue>, CoreError> {
        self.plugin_remove_config_option_in_tier(plugin_id, scope, None, key)
    }

    /// Removes one option inside `plugin_id`'s writable config scope targeting an explicit `tier`
    /// (for example `Some(ConfigTier::VaultLocal)` for per-vault plugin data).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when permission, scope, tier policy, or disk persistence fails.
    pub fn plugin_remove_config_option_in_tier(
        &mut self,
        plugin_id: &str,
        scope: &ConfigScope,
        tier: Option<ConfigTier>,
        key: &str,
    ) -> Result<BTreeMap<String, ConfigValue>, CoreError> {
        let previous_webdav = self.capture_active_webdav_origin_state();
        let section = self.config.plugin_remove_option_quiet_in_tier(
            self.plugins.registry(),
            plugin_id,
            scope,
            tier,
            key,
        )?;
        self.apply_post_config_mutation_effects(
            scope.clone(),
            vec![key.to_owned()],
            previous_webdav,
        );
        self.record_config_option_change_log(
            "config.option.removed",
            scope,
            key,
            tier,
            Some(plugin_id),
        );
        Ok(section)
    }

    /// Sets one option inside `plugin_id`'s writable config scope after enforcing `config:write`.
    ///
    /// External plugins may write only to `ConfigScope::Plugin(plugin_id)`. Verified Core plugins
    /// may also write to built-in module sections explicitly declared via `config_modules` in `plugin.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, lacks `config:write`, targets a forbidden scope,
    /// violates bounds, or disk persistence fails.
    pub fn plugin_set_config_option(
        &mut self,
        plugin_id: &str,
        scope: &ConfigScope,
        key: &str,
        value: ConfigValue,
    ) -> Result<BTreeMap<String, ConfigValue>, CoreError> {
        self.plugin_set_config_option_in_tier(plugin_id, scope, None, key, value)
    }

    /// Sets one option inside `plugin_id`'s writable config scope targeting an explicit `tier`
    /// (for example `Some(ConfigTier::VaultLocal)` for per-vault plugin data).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when permission, scope, tier policy, quota, bounds, or persistence fails.
    pub fn plugin_set_config_option_in_tier(
        &mut self,
        plugin_id: &str,
        scope: &ConfigScope,
        tier: Option<ConfigTier>,
        key: &str,
        value: ConfigValue,
    ) -> Result<BTreeMap<String, ConfigValue>, CoreError> {
        let previous_webdav = self.capture_active_webdav_origin_state();
        let section = self.config.plugin_set_option_quiet_in_tier(
            self.plugins.registry(),
            plugin_id,
            scope,
            tier,
            key,
            value,
        )?;
        self.apply_post_config_mutation_effects(
            scope.clone(),
            vec![key.to_owned()],
            previous_webdav,
        );
        self.record_config_option_change_log(
            "config.option.set",
            scope,
            key,
            tier,
            Some(plugin_id),
        );
        Ok(section)
    }

    /// Removes one configuration option from `scope` and atomically persists `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `scope` or `key` is invalid or persistence fails.
    pub fn remove_config_option(
        &mut self,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<ConfigSnapshot, CoreError> {
        let previous_webdav = self.capture_active_webdav_origin_state();
        let snapshot = self.config.remove_option(scope, key)?;
        let ribbon_pruned = self.apply_post_config_mutation_effects(
            scope.clone(),
            vec![key.to_owned()],
            previous_webdav,
        );
        self.record_config_option_change_log("config.option.removed", scope, key, None, None);
        Ok(if ribbon_pruned {
            self.config.snapshot()
        } else {
            snapshot
        })
    }

    /// Parses and atomically persists raw `config.nom` text while preserving missing defaults.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on syntax, validation, bound, or persistence failures.
    pub fn save_raw_config_nom(&mut self, raw_source: &str) -> Result<ConfigSnapshot, CoreError> {
        let previous_webdav = self.capture_active_webdav_origin_state();
        let snapshot = self.config.save_raw_nom(raw_source)?;
        let ribbon_pruned = self.apply_post_config_mutation_effects(
            ConfigScope::Module("global".to_owned()),
            Vec::new(),
            previous_webdav,
        );
        let vault_epoch = self.vault_session.vault_epoch();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "config.raw.saved",
            None,
            |fields| {
                fields.insert("bytes".to_owned(), raw_source.len().to_string());
            },
        );
        Ok(if ribbon_pruned {
            self.config.snapshot()
        } else {
            snapshot
        })
    }

    /// Sets one typed configuration option inside `scope` and atomically persists `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when identifiers, value bounds, or disk persistence fail.
    pub fn set_config_option(
        &mut self,
        scope: ConfigScope,
        key: &str,
        value: ConfigValue,
    ) -> Result<ConfigSnapshot, CoreError> {
        let previous_webdav = self.capture_active_webdav_origin_state();
        let snapshot = self.config.set_option(&scope, key, value)?;
        let logged_scope = (self.logging.is_enabled()
            && !matches!(&scope, ConfigScope::Module(name) if name == "logging"))
        .then(|| scope.clone());
        let ribbon_pruned =
            self.apply_post_config_mutation_effects(scope, vec![key.to_owned()], previous_webdav);
        if let Some(ref changed_scope) = logged_scope {
            self.record_config_option_change_log(
                "config.option.set",
                changed_scope,
                key,
                None,
                None,
            );
        }
        Ok(if ribbon_pruned {
            self.config.snapshot()
        } else {
            snapshot
        })
    }

    /// Returns `true` when file `relative_path` matches active vault path exclusion rules.
    #[must_use]
    pub(crate) fn is_path_excluded(&self, relative_path: &str) -> bool {
        if let Ok(open_vault) = self.vault_session.open_vault_ref() {
            open_vault
                .files()
                .exclusions()
                .is_file_excluded(relative_path)
        } else {
            self.config
                .vault_exclusion_rules()
                .is_file_excluded(relative_path)
        }
    }

    /// Returns a shared handle to the active vault path exclusion rules.
    #[must_use]
    pub(crate) fn vault_exclusions_arc(&self) -> Arc<PathExclusionSet> {
        if let Ok(open_vault) = self.vault_session.open_vault_ref() {
            open_vault.files().exclusions_arc()
        } else {
            Arc::new(self.config.vault_exclusion_rules())
        }
    }

    /// Synchronizes `WebDAV` credentials, workspace state, logging, plugin policy/rulesets, and domain events after config writes.
    fn apply_post_config_mutation_effects(
        &mut self,
        scope: ConfigScope,
        keys: Vec<String>,
        previous_webdav: Option<(String, WebDavConfig)>,
    ) -> bool {
        self.clear_webdav_credentials_if_origin_changed(previous_webdav);
        let restore_enabled = self.config.is_workspace_state_enabled();
        let vault_epoch = self.vault_session.vault_epoch();
        {
            let mut sink = EventLogSink::new(
                &mut self.events,
                self.logging.store_mut(),
                vault_epoch,
                self.active_source,
            );
            self.workspace
                .clear_when_disabled(restore_enabled, &mut sink);
        }
        let session_context = self.build_log_session_start_context_if_enabling();
        self.logging
            .sync_from_config_with_context(self.config.document(), session_context);
        let affects_plugins_scope =
            matches!(&scope, ConfigScope::Module(name) if name == "plugins") || keys.is_empty();
        let (plugins_changed, newly_inactive) = if affects_plugins_scope {
            self.plugins
                .sync_policy_from_config_collecting_disabled(&self.config)
        } else {
            (false, BTreeSet::new())
        };
        let mut ribbon_pruned = false;
        {
            let mut sink = EventLogSink::new(
                &mut self.events,
                self.logging.store_mut(),
                vault_epoch,
                self.active_source,
            );
            sink.emit(CoreEvent::ConfigChanged { keys, scope });
            if !newly_inactive.is_empty() {
                ribbon_pruned = self
                    .config
                    .prune_ribbon_order_plugins(&newly_inactive, &mut sink);
            }
        }
        let exclusions_changed = self.vault_session.sync_exclusions_from_config(
            &self.config,
            &self.plugins,
            &mut self.events,
            &mut self.logging,
            self.active_source,
        );
        if exclusions_changed {
            self.clear_active_vault_thumbnail_cache();
            self.notify_visible_sync_conflicts_if_present();
        }
        if plugins_changed {
            let open_vault = self.vault_session.optional_open_vault_mut();
            let mut sink = EventLogSink::new(
                &mut self.events,
                self.logging.store_mut(),
                vault_epoch,
                self.active_source,
            );
            self.plugins.sync_active_rulesets(open_vault, &mut sink);
            sink.emit(CoreEvent::PluginsChanged);
        }
        ribbon_pruned
    }

    /// Builds a lightweight runtime summary only when diagnostic logging is transitioning
    /// from disabled to enabled, preserving zero allocations on normal config writes.
    fn build_log_session_start_context_if_enabling(&self) -> Option<SessionStartContext> {
        let will_enable = self
            .config
            .document()
            .get_module_bool("logging", "enabled")
            .unwrap_or(false);
        if !will_enable || self.logging.is_enabled() {
            return None;
        }
        let open_vault = self.vault_session.open_vault_ref().ok();
        let registry = self.plugins.registry();
        let active_plugins = registry
            .list_plugins()
            .iter()
            .filter(|descriptor| registry.is_plugin_active(&descriptor.id))
            .count();
        Some(SessionStartContext {
            active_plugins,
            index_status: open_vault.map(|vault| vault.index().health_status().as_str()),
            vault_epoch: self.vault_session.vault_epoch(),
            vault_open: open_vault.is_some(),
        })
    }

    /// Records a value-free audit log entry for configuration option updates outside `module:logging`
    /// (which already emits `session.start` / `session.config_changed` directly from `LogStore`).
    fn record_config_option_change_log(
        &mut self,
        event: &str,
        scope: &ConfigScope,
        key: &str,
        tier: Option<ConfigTier>,
        plugin_id: Option<&str>,
    ) {
        if matches!(scope, ConfigScope::Module(name) if name == "logging") {
            return;
        }
        let vault_epoch = self.vault_session.vault_epoch();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            event,
            None,
            |fields| {
                let scope_label = match scope {
                    ConfigScope::Module(name) => format!("module:{name}"),
                    ConfigScope::Plugin(id) => format!("plugin:{id}"),
                };
                fields.insert("scope".to_owned(), scope_label);
                fields.insert("key".to_owned(), key.to_owned());
                if let Some(explicit_tier) = tier {
                    let tier_name = match explicit_tier {
                        ConfigTier::Device => "device",
                        ConfigTier::VaultLocal => "vault_local",
                        ConfigTier::VaultShared => "vault_shared",
                    };
                    fields.insert("tier".to_owned(), tier_name.to_owned());
                }
                if let Some(caller_id) = plugin_id {
                    fields.insert("plugin_id".to_owned(), caller_id.to_owned());
                }
            },
        );
    }
}

/// Rejects empty, null-byte, traversal, control/`BiDi`, symlinked, or non-directory local data roots.
fn validate_local_data_dir_path(directory: &Path) -> Result<(), CoreError> {
    if directory.as_os_str().is_empty() || directory.as_os_str().as_encoded_bytes().contains(&0) {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    if let Some(text) = directory.to_str() {
        if text.trim().is_empty() || text.chars().any(is_forbidden_control_or_bidi) {
            return Err(CoreError::InvalidVaultPathSegment);
        }
    }
    if directory
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    match ensure_dir_not_symlinked(
        directory,
        "Local data directory must be a non-symlink directory.",
    ) {
        Ok(()) => Ok(()),
        Err(CoreError::Io(error)) if error.kind() == ErrorKind::InvalidInput => {
            Err(CoreError::InvalidVaultPathSegment)
        }
        Err(error) => Err(error),
    }
}
