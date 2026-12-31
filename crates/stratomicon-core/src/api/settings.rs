// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade exposing the unified domain-scoped Key-Value Settings Store
//! (`device` JSON, `vault_local` JSON, and synced `vault_shared` `NOM Base 1.0.0`),
//! reactive subsystem synchronization, and device-local application data root configuration.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use stratomicon_library::PathExclusionSet;
use stratomicon_plugin::PluginPermission;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::logging::{LogLevel, LogSource, LogSubsystem, SessionStartContext};
use crate::revision::Revision;
use crate::services::{EventLogSink, LogEventContext};
use crate::settings::{
    McpEnabledGate, SettingsBucket, SettingsCaller, SettingsDocument, SettingsReadResult,
    SettingsReadView, SettingsScope, SettingsScopeSnapshot, SettingsService, SettingsSnapshot,
    SettingsValue, SettingsWriteContext, SettingsWriteOptions,
};
use crate::storage::layout::StorageRoots;
use crate::sync::webdav_config::WebDavConfig;

impl CoreApi {
    /// Returns the active open vault's local `db/` directory (`LOCAL_APP_DATA/vaults/<id>/db`)
    /// when a vault is currently open.
    #[must_use]
    pub fn active_vault_db_dir(&self) -> Option<PathBuf> {
        self.vault_session
            .optional_open_vault_ref()
            .map(|vault| vault.db_dir().to_path_buf())
    }

    /// Returns the active open vault's local state directory (`LOCAL_APP_DATA/vaults/<id>`)
    /// hosting `db/`, `history/`, `sync/`, and `state/` when a vault is currently open.
    #[must_use]
    pub fn active_vault_runtime_state_dir(&self) -> Option<PathBuf> {
        self.vault_session
            .optional_open_vault_ref()
            .map(|vault| vault.runtime_state_dir().to_path_buf())
    }

    /// Configures an explicit single override root deriving `LOCAL_APP_DATA`, `LOCAL_CACHE`,
    /// `LOCAL_TEMP`, and `LOCAL_THUMBNAILS` underneath `directory`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidVaultPathSegment`] when `directory` is empty, contains null
    /// bytes, parent traversal (`..`), control/`BiDi` characters, or points to an existing
    /// symlink or non-directory file.
    pub fn configure_local_data_dir(&mut self, directory: &Path) -> Result<(), CoreError> {
        let roots = StorageRoots::from_override_root(directory)?;
        self.configure_storage_roots(roots)
    }

    /// Configures explicit OS-native [`StorageRoots`] (`LOCAL_APP_DATA`, `LOCAL_CACHE`,
    /// `LOCAL_TEMP`, `LOCAL_THUMBNAILS`) for all core storage gateways.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidVaultPathSegment`] when any root fails safety validation.
    pub fn configure_storage_roots(&mut self, roots: StorageRoots) -> Result<(), CoreError> {
        roots.validate()?;
        self.storage_layout.configure(roots);
        let active_roots = self.storage_layout.roots();
        self.cache.set_roots(
            active_roots.local_cache().to_path_buf(),
            active_roots.local_temp().to_path_buf(),
        );
        self.thumbnails
            .set_cache_root(active_roots.local_thumbnails().to_path_buf());
        if self.settings.device_path().is_none() {
            self.logging
                .configure_default_directory_under(active_roots.local_app_data());
        }
        Ok(())
    }

    /// Returns the active configured [`StorageRoots`] governing local app data, cache, temp,
    /// and thumbnail directories.
    #[must_use]
    pub fn storage_roots(&self) -> &StorageRoots {
        self.storage_layout.roots()
    }

    /// Attaches `<app_local_data_dir>/settings.json` (or explicit CLI path) as the `device` tier
    /// of the unified settings store, loading existing JSON or creating a fresh empty file, and
    /// synchronizing all dependent subsystems (logging, thumbnails, workspace state, exclusions,
    /// plugin trust policy, and `WebDAV` credentials).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path, symlink refusal, or disk I/O failure.
    pub fn configure_settings_path(&mut self, path: &Path) -> Result<SettingsSnapshot, CoreError> {
        let previous_webdav = self.capture_active_webdav_origin_state();
        let now = self.now_utc();
        let vault_epoch = self.vault_session.vault_epoch();
        let (_, device_reset_reason) = self.settings.configure_device_path(path, now)?;
        if let Some(reason) = device_reset_reason {
            let mut sink = EventLogSink::new(
                &mut self.events,
                self.logging.store_mut(),
                vault_epoch,
                self.active_source,
            );
            sink.record_log_lazy(
                LogLevel::Warn,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "settings.device.reset_corrupt",
                Some("Corrupt or incompatible device settings.json was reset to an empty canonical file."),
                |fields| {
                    fields.insert("reason".to_owned(), reason.to_owned());
                },
            );
        }
        if let Some(parent) = path.parent() {
            if self
                .storage_layout
                .configure_fallback_from_override_if_implicit(parent)?
            {
                let active_roots = self.storage_layout.roots();
                self.logging
                    .configure_default_directory_under(active_roots.local_app_data());
                self.cache.set_roots(
                    active_roots.local_cache().to_path_buf(),
                    active_roots.local_temp().to_path_buf(),
                );
                self.thumbnails
                    .set_cache_root(active_roots.local_thumbnails().to_path_buf());
            } else {
                self.logging.configure_default_directory_under(
                    self.storage_layout.roots().local_app_data(),
                );
            }
        }
        let attach_warnings = if let Some(vault_root) = self
            .vault_session
            .optional_open_vault_ref()
            .map(|vault| vault.files().root_directory().to_path_buf())
        {
            let vault_id = self.list_vaults().active_vault_id;
            self.settings
                .attach_vault(vault_id.as_deref(), Some(vault_root.as_path()))
        } else {
            (None, None)
        };

        self.clear_webdav_credentials_if_origin_changed(previous_webdav);
        let session_context = self.build_log_session_start_context_if_enabling();
        {
            let mut log_context = LogEventContext {
                events: &mut self.events,
                source: self.active_source,
                vault_epoch,
            };
            let _ = self.logging.sync_from_settings_with_context(
                self.settings.effective(),
                session_context,
                &mut log_context,
            );
        }
        if attach_warnings.0.is_some() || attach_warnings.1.is_some() {
            let mut sink = EventLogSink::new(
                &mut self.events,
                self.logging.store_mut(),
                vault_epoch,
                self.active_source,
            );
            if let Some(warning) = attach_warnings.0 {
                sink.record_log_lazy(
                    LogLevel::Warn,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "settings.vault_local.load_failed",
                    Some("Corrupt or unreadable vault_local settings.json was reset."),
                    |fields| {
                        fields.insert("reason".to_owned(), warning.to_owned());
                    },
                );
            }
            if let Some(warning) = attach_warnings.1 {
                sink.record_log_lazy(
                    LogLevel::Warn,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "settings.vault_shared.load_failed",
                    Some("Synced shared vault settings failed validation and were ignored read-only."),
                    |fields| {
                        fields.insert("reason".to_owned(), warning.to_owned());
                    },
                );
            }
        }
        let restore_enabled = self.settings.is_workspace_state_enabled();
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
        self.sync_exclusions_from_effective_settings();

        let (policy_changed, newly_inactive) = self
            .plugins
            .sync_policy_from_settings_collecting_disabled(&self.settings);
        if !newly_inactive.is_empty()
            && self
                .settings
                .prune_ribbon_order_plugins(&newly_inactive, now)
        {
            let mut sink = EventLogSink::new(
                &mut self.events,
                self.logging.store_mut(),
                vault_epoch,
                self.active_source,
            );
            sink.emit(CoreEvent::SettingsChanged {
                bucket: SettingsBucket::Device,
                keys: vec!["ribbon_order".to_owned()],
                scope: SettingsScope::Global("app".to_owned()),
            });
        }
        if policy_changed {
            self.cache.bump_plugin_generation();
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

        Ok(self.settings.snapshot())
    }

    /// Returns the `core.excluded_paths` patterns currently persisted in the `device` tier.
    #[must_use]
    pub fn device_vault_excluded_paths(&self) -> Vec<String> {
        self.settings.device_vault_excluded_paths()
    }

    /// Returns a cloned lock-free [`McpEnabledGate`] tracking `server.mcp_enabled` across all
    /// settings loads and mutations.
    #[must_use]
    pub fn mcp_enabled_gate(&self) -> McpEnabledGate {
        self.settings.mcp_enabled_gate()
    }

    /// Reads one key or an entire scope on behalf of `plugin_id` enforcing `settings:read`, zero
    /// plugin-to-plugin cross-access, and Global Store ACLs.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is inactive, lacks read permission, or violates ACLs.
    pub fn plugin_settings_get(
        &self,
        plugin_id: &str,
        scope: &SettingsScope,
        key: Option<&str>,
        view: SettingsReadView,
    ) -> Result<SettingsReadResult, CoreError> {
        if let Err(error) = self
            .plugins
            .registry()
            .require_permission(plugin_id, PluginPermission::SettingsRead)
        {
            let core_error = CoreError::from(error);
            self.log_plugin_permission_denied_readonly(
                plugin_id,
                PluginPermission::SettingsRead,
                "plugin_settings_get",
                &core_error,
            );
            return Err(core_error);
        }
        let (read_domains, write_domains) =
            self.plugins.registry().plugin_global_domains(plugin_id);
        let caller = self.settings_caller_for_plugin(plugin_id, &read_domains, &write_domains);
        let result = self.settings.get(caller, scope, key, view);
        if matches!(result, Err(CoreError::ConfigScopeForbidden)) {
            self.log_settings_access_denied_readonly(scope, Some(plugin_id), "get");
        }
        result
    }

    /// Removes one key inside `plugin_id`'s writable scope and chosen bucket (`device`,
    /// `vault_local`, or `vault_shared`), enforcing `settings:write`, zero cross-plugin access, and
    /// `expected_vault_epoch`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on permission, ACL, stale epoch, missing vault, or disk failure.
    pub fn plugin_settings_remove(
        &mut self,
        plugin_id: &str,
        scope: &SettingsScope,
        key: &str,
        options: SettingsWriteOptions,
    ) -> Result<SettingsScopeSnapshot, CoreError> {
        if let Err(error) = self
            .plugins
            .registry()
            .require_permission(plugin_id, PluginPermission::SettingsWrite)
        {
            let core_error = CoreError::from(error);
            self.log_plugin_permission_denied(
                plugin_id,
                PluginPermission::SettingsWrite,
                "plugin_settings_remove",
                &core_error,
            );
            return Err(core_error);
        }
        let previous_webdav = self.capture_webdav_if_sync_scope(scope);
        let (read_domains, write_domains) =
            self.plugins.registry().plugin_global_domains(plugin_id);
        let caller = self.settings_caller_for_plugin(plugin_id, &read_domains, &write_domains);
        let context = SettingsWriteContext {
            allow_privileged_host: false,
            caller,
            current_vault_epoch: self.vault_session.vault_epoch(),
            now: self.now_utc(),
        };
        let outcome = match self.settings.remove(context, scope, key, options) {
            Ok(outcome) => outcome,
            Err(CoreError::ConfigScopeForbidden) => {
                self.log_settings_access_denied(scope, Some(plugin_id), "remove");
                return Err(CoreError::ConfigScopeForbidden);
            }
            Err(error) => return Err(error),
        };
        self.apply_post_settings_effects(
            &outcome.scope,
            outcome.bucket,
            outcome.changed_keys,
            Some(plugin_id),
            previous_webdav,
            "settings.changed",
        );
        Ok(outcome.snapshot)
    }

    /// Sets one key inside `plugin_id`'s writable scope and chosen bucket (`device`, `vault_local`,
    /// or `vault_shared`), enforcing `settings:write`, zero cross-plugin access, quotas, and
    /// `expected_vault_epoch`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on permission, ACL, validation, quota, stale epoch, or disk failure.
    pub fn plugin_settings_set(
        &mut self,
        plugin_id: &str,
        scope: &SettingsScope,
        key: &str,
        value: SettingsValue,
        options: SettingsWriteOptions,
    ) -> Result<SettingsScopeSnapshot, CoreError> {
        let batch = [(key.to_owned(), Some(value))];
        self.plugin_settings_set_batch(plugin_id, scope, &batch, options)
    }

    /// Atomically applies a batch of set (`Some`) and remove (`None`) updates inside `plugin_id`'s
    /// writable scope and chosen bucket.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on permission, ACL, validation, quota, stale epoch, or disk failure.
    pub fn plugin_settings_set_batch(
        &mut self,
        plugin_id: &str,
        scope: &SettingsScope,
        entries: &[(String, Option<SettingsValue>)],
        options: SettingsWriteOptions,
    ) -> Result<SettingsScopeSnapshot, CoreError> {
        if let Err(error) = self
            .plugins
            .registry()
            .require_permission(plugin_id, PluginPermission::SettingsWrite)
        {
            let core_error = CoreError::from(error);
            self.log_plugin_permission_denied(
                plugin_id,
                PluginPermission::SettingsWrite,
                "plugin_settings_set_batch",
                &core_error,
            );
            return Err(core_error);
        }
        let previous_webdav = self.capture_webdav_if_sync_scope(scope);
        let (read_domains, write_domains) =
            self.plugins.registry().plugin_global_domains(plugin_id);
        let caller = self.settings_caller_for_plugin(plugin_id, &read_domains, &write_domains);
        let context = SettingsWriteContext {
            allow_privileged_host: false,
            caller,
            current_vault_epoch: self.vault_session.vault_epoch(),
            now: self.now_utc(),
        };
        let outcome = match self.settings.set_batch(context, scope, entries, options) {
            Ok(outcome) => outcome,
            Err(CoreError::ConfigScopeForbidden) => {
                self.log_settings_access_denied(scope, Some(plugin_id), "set_batch");
                return Err(CoreError::ConfigScopeForbidden);
            }
            Err(error) => return Err(error),
        };
        self.apply_post_settings_effects(
            &outcome.scope,
            outcome.bucket,
            outcome.changed_keys,
            Some(plugin_id),
            previous_webdav,
            "settings.changed",
        );
        Ok(outcome.snapshot)
    }

    /// Reloads `<vault>/.stratomicon/config.nom` from disk after external edits and emits change
    /// events and reactive updates for every affected scope.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open.
    pub fn reload_vault_shared_settings(
        &mut self,
    ) -> Result<Vec<(SettingsScope, Vec<String>)>, CoreError> {
        let previous_webdav = self.capture_active_webdav_origin_state();
        let diffs = self.settings.reload_vault_shared_from_disk()?;
        self.apply_vault_shared_diffs(&diffs, previous_webdav);
        Ok(diffs)
    }

    /// Atomically verifies `expected_vault_epoch`, live vault-watch enablement, and non-active
    /// sync state before reloading `<vault>/.stratomicon/config.nom` from disk.
    ///
    /// Returns `Ok(false)` when vault watching is disabled or no synced setting keys changed,
    /// and `Ok(true)` when at least one synced scope changed.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`] when `self.vault_epoch() != expected_vault_epoch`,
    /// [`CoreError::SyncInProgress`] while a sync run owns the vault, or [`CoreError::VaultNotOpen`]
    /// when no vault is currently open.
    pub fn reload_vault_shared_settings_for_epoch(
        &mut self,
        expected_vault_epoch: u64,
    ) -> Result<bool, CoreError> {
        if self.vault_epoch() != expected_vault_epoch {
            return Err(CoreError::StaleVaultEpoch);
        }
        if !self.settings.is_vault_watch_enabled() {
            return Ok(false);
        }
        if self.sync_in_progress {
            return Err(CoreError::SyncInProgress);
        }
        let diffs = self.reload_vault_shared_settings()?;
        Ok(!diffs.is_empty())
    }

    /// Resolves the default write bucket for `(scope, key)` given the current vault state.
    #[must_use]
    pub fn settings_default_write_bucket(
        &self,
        scope: &SettingsScope,
        key: &str,
    ) -> SettingsBucket {
        SettingsService::default_write_bucket(scope, key, self.vault_session.is_open())
    }

    /// Borrows the resolved effective [`SettingsDocument`] read-only.
    #[must_use]
    pub const fn settings_document(&self) -> &SettingsDocument {
        self.settings.effective()
    }

    /// Reads one key or an entire scope from the unified settings store as Host.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `scope` or `key` fails validation.
    pub fn settings_get(
        &self,
        scope: &SettingsScope,
        key: Option<&str>,
        view: SettingsReadView,
    ) -> Result<SettingsReadResult, CoreError> {
        let result = self.settings.get(SettingsCaller::Host, scope, key, view);
        if matches!(result, Err(CoreError::ConfigScopeForbidden)) {
            self.log_settings_access_denied_readonly(scope, None, "get");
        }
        result
    }

    /// Reads one key or an entire scope from the unified settings store as read-only MCP.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `scope` or `key` fails validation.
    pub fn settings_get_for_mcp(
        &self,
        scope: &SettingsScope,
        key: Option<&str>,
        view: SettingsReadView,
    ) -> Result<SettingsReadResult, CoreError> {
        let result = self.settings.get(SettingsCaller::Mcp, scope, key, view);
        if matches!(result, Err(CoreError::ConfigScopeForbidden)) {
            self.log_settings_access_denied_readonly(scope, None, "mcp_get");
        }
        result
    }

    /// Removes one key from `(scope, options.bucket)` as Host.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on stale epoch, forbidden tier/domain, missing vault, or disk failure.
    pub fn settings_remove(
        &mut self,
        scope: &SettingsScope,
        key: &str,
        options: SettingsWriteOptions,
    ) -> Result<SettingsScopeSnapshot, CoreError> {
        let previous_webdav = self.capture_webdav_if_sync_scope(scope);
        let context = SettingsWriteContext {
            allow_privileged_host: false,
            caller: SettingsCaller::Host,
            current_vault_epoch: self.vault_session.vault_epoch(),
            now: self.now_utc(),
        };
        let outcome = match self.settings.remove(context, scope, key, options) {
            Ok(outcome) => outcome,
            Err(CoreError::ConfigScopeForbidden) => {
                self.log_settings_access_denied(scope, None, "remove");
                return Err(CoreError::ConfigScopeForbidden);
            }
            Err(error) => return Err(error),
        };
        self.apply_post_settings_effects(
            &outcome.scope,
            outcome.bucket,
            outcome.changed_keys,
            None,
            previous_webdav,
            "settings.changed",
        );
        Ok(outcome.snapshot)
    }

    /// Clears all keys in `(scope, options.bucket)` as Host.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on stale epoch, forbidden tier/domain, missing vault, or disk failure.
    pub fn settings_reset_scope(
        &mut self,
        scope: &SettingsScope,
        options: SettingsWriteOptions,
    ) -> Result<SettingsScopeSnapshot, CoreError> {
        let previous_webdav = self.capture_webdav_if_sync_scope(scope);
        let context = SettingsWriteContext {
            allow_privileged_host: false,
            caller: SettingsCaller::Host,
            current_vault_epoch: self.vault_session.vault_epoch(),
            now: self.now_utc(),
        };
        let outcome = match self.settings.reset_scope(context, scope, options) {
            Ok(outcome) => outcome,
            Err(CoreError::ConfigScopeForbidden) => {
                self.log_settings_access_denied(scope, None, "reset_scope");
                return Err(CoreError::ConfigScopeForbidden);
            }
            Err(error) => return Err(error),
        };
        self.apply_post_settings_effects(
            &outcome.scope,
            outcome.bucket,
            outcome.changed_keys,
            None,
            previous_webdav,
            "settings.reset_scope",
        );
        Ok(outcome.snapshot)
    }

    /// Sets one key inside `(scope, options.bucket)` as Host.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on stale epoch, forbidden tier/domain, validation, or disk failure.
    pub fn settings_set(
        &mut self,
        scope: &SettingsScope,
        key: &str,
        value: SettingsValue,
        options: SettingsWriteOptions,
    ) -> Result<SettingsScopeSnapshot, CoreError> {
        let previous_webdav = self.capture_webdav_if_sync_scope(scope);
        let context = SettingsWriteContext {
            allow_privileged_host: false,
            caller: SettingsCaller::Host,
            current_vault_epoch: self.vault_session.vault_epoch(),
            now: self.now_utc(),
        };
        let outcome = match self.settings.set(context, scope, key, value, options) {
            Ok(outcome) => outcome,
            Err(CoreError::ConfigScopeForbidden) => {
                self.log_settings_access_denied(scope, None, "set");
                return Err(CoreError::ConfigScopeForbidden);
            }
            Err(error) => return Err(error),
        };
        self.apply_post_settings_effects(
            &outcome.scope,
            outcome.bucket,
            outcome.changed_keys,
            None,
            previous_webdav,
            "settings.changed",
        );
        Ok(outcome.snapshot)
    }

    /// Atomically applies a batch of set (`Some`) and remove (`None`) updates inside `(scope, bucket)` as Host.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on stale epoch, forbidden tier/domain, validation, or disk failure.
    pub fn settings_set_batch(
        &mut self,
        scope: &SettingsScope,
        entries: &[(String, Option<SettingsValue>)],
        options: SettingsWriteOptions,
    ) -> Result<SettingsScopeSnapshot, CoreError> {
        let previous_webdav = self.capture_webdav_if_sync_scope(scope);
        let context = SettingsWriteContext {
            allow_privileged_host: false,
            caller: SettingsCaller::Host,
            current_vault_epoch: self.vault_session.vault_epoch(),
            now: self.now_utc(),
        };
        let outcome = match self.settings.set_batch(context, scope, entries, options) {
            Ok(outcome) => outcome,
            Err(CoreError::ConfigScopeForbidden) => {
                self.log_settings_access_denied(scope, None, "set_batch");
                return Err(CoreError::ConfigScopeForbidden);
            }
            Err(error) => return Err(error),
        };
        self.apply_post_settings_effects(
            &outcome.scope,
            outcome.bucket,
            outcome.changed_keys,
            None,
            previous_webdav,
            "settings.changed",
        );
        Ok(outcome.snapshot)
    }

    /// Returns a complete multi-tier [`SettingsSnapshot`].
    #[must_use]
    pub fn settings_snapshot(&self) -> SettingsSnapshot {
        self.settings.snapshot()
    }

    /// Applies reconciled or pulled `vault_shared` bytes to one allowlisted shared settings file
    /// (`.stratomicon/settings.nom` or `.stratomicon/settings/plugins/<plugin_id>.nom`) with
    /// optional OCC verification, reloads `vault_shared`, emits change events, and refreshes
    /// active vault path exclusions immediately for the same sync cycle.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, OCC fails, validation fails, or disk I/O fails.
    pub(crate) fn apply_synced_vault_shared_file_bytes(
        &mut self,
        remote_path: &str,
        bytes: &[u8],
        expected_revision: Option<&Revision>,
    ) -> Result<Revision, CoreError> {
        let previous_webdav = self.capture_active_webdav_origin_state();
        let applied = self.settings.apply_synced_vault_shared_file_bytes(
            remote_path,
            bytes,
            expected_revision,
        )?;
        self.apply_vault_shared_diffs(&applied.diffs, previous_webdav);
        Ok(applied.revision)
    }

    /// Deletes one allowlisted `vault_shared` file on a clean remote deletion when OCC matches,
    /// clears that overlay, emits change events, and refreshes active vault path exclusions.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, OCC fails, symlink check fails, or disk I/O fails.
    pub(crate) fn delete_synced_vault_shared_file_at(
        &mut self,
        remote_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<(), CoreError> {
        let previous_webdav = self.capture_active_webdav_origin_state();
        let diffs = self
            .settings
            .delete_vault_shared_file_at(remote_path, expected_revision)?;
        self.apply_vault_shared_diffs(&diffs, previous_webdav);
        Ok(())
    }

    /// Lists all allowlisted local `vault_shared` remote paths currently present on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or directory inspection fails.
    pub(crate) fn list_local_vault_shared_remote_paths(
        &self,
    ) -> Result<BTreeSet<String>, CoreError> {
        self.settings.list_local_vault_shared_remote_paths()
    }

    /// Resolves effective `sync.tombstone_retention_days`.
    #[must_use]
    pub(crate) fn effective_tombstone_retention_days(&self) -> i64 {
        self.settings.tombstone_retention_days()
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
            self.settings
                .vault_exclusion_rules()
                .is_file_excluded(relative_path)
        }
    }

    /// Reads raw UTF-8 bytes of one allowlisted `vault_shared` file safely for Phase 0 sync.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is a symlink, size exceeds bounds, or I/O fails.
    pub(crate) fn read_vault_shared_file_bytes(
        &self,
        remote_path: &str,
    ) -> Result<Option<Vec<u8>>, CoreError> {
        self.settings.read_vault_shared_file_bytes(remote_path)
    }

    /// Returns a shared handle to the active vault path exclusion rules.
    #[must_use]
    pub(crate) fn vault_exclusions_arc(&self) -> Arc<PathExclusionSet> {
        if let Ok(open_vault) = self.vault_session.open_vault_ref() {
            open_vault.files().exclusions_arc()
        } else {
            Arc::new(self.settings.vault_exclusion_rules())
        }
    }

    /// Returns the active non-fatal `vault_shared` load warning code for `remote_path`, if any.
    #[must_use]
    pub(crate) fn vault_shared_file_warning(&self, remote_path: &str) -> Option<&'static str> {
        self.settings.vault_shared_file_warning(remote_path)
    }

    /// Synchronizes dependent subsystems and emits [`CoreEvent::SettingsChanged`] after one write.
    fn apply_post_settings_effects(
        &mut self,
        scope: &SettingsScope,
        bucket: SettingsBucket,
        keys: Vec<String>,
        plugin_id: Option<&str>,
        previous_webdav: Option<(String, WebDavConfig)>,
        log_event_name: &str,
    ) {
        if matches!(scope, SettingsScope::Global(domain) if domain == "sync") {
            self.clear_webdav_credentials_if_origin_changed(previous_webdav);
        }
        let vault_epoch = self.vault_session.vault_epoch();
        if matches!(scope, SettingsScope::Global(domain) if domain == "app") {
            let restore_enabled = self.settings.is_workspace_state_enabled();
            let mut sink = EventLogSink::new(
                &mut self.events,
                self.logging.store_mut(),
                vault_epoch,
                self.active_source,
            );
            self.workspace
                .clear_when_disabled(restore_enabled, &mut sink);
        }
        if matches!(scope, SettingsScope::Global(domain) if domain == "logging") {
            let session_context = self.build_log_session_start_context_if_enabling();
            let mut log_context = LogEventContext {
                events: &mut self.events,
                source: self.active_source,
                vault_epoch,
            };
            let _ = self.logging.sync_from_settings_with_context(
                self.settings.effective(),
                session_context,
                &mut log_context,
            );
        }
        if matches!(scope, SettingsScope::Global(domain) if domain == "core") {
            self.sync_exclusions_from_effective_settings();
        }
        if matches!(scope, SettingsScope::Global(domain) if domain == "plugins") {
            self.cache.bump_plugin_generation();
        }
        self.emit_settings_mutation_event(scope, bucket, keys, plugin_id, log_event_name);
    }

    /// Publishes per-scope diffs and refreshes exclusions after a `vault_shared` reload or sync.
    fn apply_vault_shared_diffs(
        &mut self,
        diffs: &[(SettingsScope, Vec<String>)],
        previous_webdav: Option<(String, WebDavConfig)>,
    ) {
        let mut core_changed = false;
        let mut plugins_changed = false;
        let mut sync_changed = false;
        for (scope, keys) in diffs {
            if matches!(scope, SettingsScope::Global(domain) if domain == "core") {
                core_changed = true;
            }
            if matches!(scope, SettingsScope::Global(domain) if domain == "plugins") {
                plugins_changed = true;
            }
            if matches!(scope, SettingsScope::Global(domain) if domain == "sync") {
                sync_changed = true;
            }
            self.emit_settings_mutation_event(
                scope,
                SettingsBucket::VaultShared,
                keys.clone(),
                None,
                "settings.changed",
            );
        }
        if core_changed {
            self.sync_exclusions_from_effective_settings();
        }
        if plugins_changed {
            self.cache.bump_plugin_generation();
        }
        if sync_changed {
            self.clear_webdav_credentials_if_origin_changed(previous_webdav);
        }
    }

    /// Builds a lightweight runtime summary only when diagnostic logging transitions from
    /// disabled to enabled, preserving zero allocations on normal settings writes.
    fn build_log_session_start_context_if_enabling(&self) -> Option<SessionStartContext> {
        let will_enable = self
            .settings
            .effective()
            .get_global_bool("logging", "enabled")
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

    /// Captures active `WebDAV` endpoint origin state only when mutating `global:sync`.
    fn capture_webdav_if_sync_scope(
        &self,
        scope: &SettingsScope,
    ) -> Option<(String, WebDavConfig)> {
        if matches!(scope, SettingsScope::Global(domain) if domain == "sync") {
            self.capture_active_webdav_origin_state()
        } else {
            None
        }
    }

    /// Emits [`CoreEvent::SettingsChanged`] and a value-free audit log entry outside `global:logging`.
    fn emit_settings_mutation_event(
        &mut self,
        scope: &SettingsScope,
        bucket: SettingsBucket,
        keys: Vec<String>,
        plugin_id: Option<&str>,
        log_event_name: &str,
    ) {
        if keys.is_empty() {
            return;
        }
        let vault_epoch = self.vault_session.vault_epoch();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        if !matches!(scope, SettingsScope::Global(domain) if domain == "logging") {
            let key_count = keys.len();
            sink.record_log_lazy(
                LogLevel::Info,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                log_event_name,
                None,
                |fields| {
                    fields.insert(
                        "scope".to_owned(),
                        format!("{}:{}", scope.kind_str(), scope.name()),
                    );
                    fields.insert("bucket".to_owned(), bucket.as_str().to_owned());
                    fields.insert("key_count".to_owned(), key_count.to_string());
                    if let Some(caller_id) = plugin_id {
                        fields.insert("plugin_id".to_owned(), caller_id.to_owned());
                    }
                },
            );
        }
        sink.emit(CoreEvent::SettingsChanged {
            bucket,
            keys,
            scope: scope.clone(),
        });
    }

    /// Records a sanitized `WARN settings.access_denied` entry and emits `CoreEvent::LogsUpdated`.
    fn log_settings_access_denied(
        &mut self,
        scope: &SettingsScope,
        plugin_id: Option<&str>,
        operation: &str,
    ) {
        let vault_epoch = self.vault_session.vault_epoch();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        sink.record_log_lazy(
            LogLevel::Warn,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "settings.access_denied",
            Some("Caller attempted to access a restricted settings scope."),
            |fields| {
                fields.insert("operation".to_owned(), operation.to_owned());
                fields.insert(
                    "scope".to_owned(),
                    format!("{}:{}", scope.kind_str(), scope.name()),
                );
                if let Some(caller_id) = plugin_id {
                    fields.insert("plugin_id".to_owned(), caller_id.to_owned());
                }
            },
        );
    }

    /// Records a sanitized `WARN settings.access_denied` entry from read-only (`&self`) paths.
    fn log_settings_access_denied_readonly(
        &self,
        scope: &SettingsScope,
        plugin_id: Option<&str>,
        operation: &str,
    ) {
        let _ = self.logging.record_readonly_lazy(
            LogLevel::Warn,
            LogSubsystem::Core,
            "settings.access_denied",
            Some("Caller attempted to access a restricted settings scope."),
            |fields| {
                fields.insert("operation".to_owned(), operation.to_owned());
                fields.insert(
                    "scope".to_owned(),
                    format!("{}:{}", scope.kind_str(), scope.name()),
                );
                if let Some(caller_id) = plugin_id {
                    fields.insert("plugin_id".to_owned(), caller_id.to_owned());
                }
            },
        );
    }

    /// Builds the [`SettingsCaller`] identity for an active plugin.
    fn settings_caller_for_plugin<'a>(
        &self,
        plugin_id: &'a str,
        read_domains: &'a [String],
        write_domains: &'a [String],
    ) -> SettingsCaller<'a> {
        if self.plugins.registry().is_core_plugin(plugin_id) {
            SettingsCaller::VerifiedCorePlugin {
                global_read_domains: read_domains,
                global_write_domains: write_domains,
                plugin_id,
            }
        } else {
            SettingsCaller::ExternalPlugin { plugin_id }
        }
    }

    /// Synchronizes active vault path exclusion rules from unified settings, reconciling `FileStore`,
    /// `SQLite`, active thumbnail cache partition, and visible sync conflicts.
    fn sync_exclusions_from_effective_settings(&mut self) {
        let exclusions_changed = self.vault_session.sync_exclusions_from_settings(
            &self.settings,
            &self.plugins,
            &mut self.events,
            &mut self.logging,
            self.active_source,
        );
        if exclusions_changed {
            self.clear_active_vault_thumbnail_cache();
            self.notify_visible_sync_conflicts_if_present();
        }
    }
}
