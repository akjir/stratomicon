// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade exposing the unified domain-scoped Key-Value Settings Store
//! (`device` JSON, `vault_local` JSON, and synced `vault_shared` `NOM Base 1.0.0`).

use std::path::Path;

use stratomicon_library::PathExclusionSet;
use stratomicon_plugin::PluginPermission;

use crate::api::CoreApi;
use crate::config::ConfigScope;
use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::revision::Revision;
use crate::services::EventLogSink;
use crate::settings::{
    SettingsBucket, SettingsCaller, SettingsDocument, SettingsReadResult, SettingsReadView,
    SettingsScope, SettingsScopeSnapshot, SettingsService, SettingsSnapshot, SettingsValue,
    SettingsWriteContext, SettingsWriteOptions,
};

impl CoreApi {
    /// Attaches `<app_local_data_dir>/settings.json` (or explicit CLI path) as the `device` tier
    /// of the unified settings store, loading existing JSON or creating a fresh empty file.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path, symlink refusal, or disk I/O failure.
    pub fn configure_settings_path(&mut self, path: &Path) -> Result<SettingsSnapshot, CoreError> {
        let now = self.now_utc();
        let _ = self.settings.configure_device_path(path, now)?;
        if let Some(vault) = self.vault_session.optional_open_vault_ref() {
            let vault_root = vault.files().root_directory().to_path_buf();
            let vault_id = self.config.vault_local_id().map(str::to_owned);
            let _ = self
                .settings
                .attach_vault(vault_id.as_deref(), Some(vault_root.as_path()));
        }
        Ok(self.settings.snapshot())
    }

    /// Reads one key or an entire scope on behalf of `plugin_id` enforcing `config:read`, zero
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
        self.plugins
            .registry()
            .require_permission(plugin_id, PluginPermission::ConfigRead)?;
        let (read_domains, write_domains) = self.resolve_plugin_global_domains(plugin_id);
        let caller = self.settings_caller_for_plugin(plugin_id, &read_domains, &write_domains);
        self.settings.get(caller, scope, key, view)
    }

    /// Removes one key inside `plugin_id`'s writable scope and chosen bucket (`device`,
    /// `vault_local`, or `vault_shared`), enforcing `config:write`, zero cross-plugin access, and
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
        self.plugins
            .registry()
            .require_permission(plugin_id, PluginPermission::ConfigWrite)?;
        let (read_domains, write_domains) = self.resolve_plugin_global_domains(plugin_id);
        let caller = self.settings_caller_for_plugin(plugin_id, &read_domains, &write_domains);
        let context = SettingsWriteContext {
            allow_privileged_host: false,
            caller,
            current_vault_epoch: self.vault_session.vault_epoch(),
            now: self.now_utc(),
        };
        let outcome = self.settings.remove(context, scope, key, options)?;
        self.emit_settings_mutation_event(
            &outcome.scope,
            outcome.bucket,
            outcome.changed_keys,
            Some(plugin_id),
        );
        Ok(outcome.snapshot)
    }

    /// Sets one key inside `plugin_id`'s writable scope and chosen bucket (`device`, `vault_local`,
    /// or `vault_shared`), enforcing `config:write`, zero cross-plugin access, quotas, and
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
        self.plugins
            .registry()
            .require_permission(plugin_id, PluginPermission::ConfigWrite)?;
        let (read_domains, write_domains) = self.resolve_plugin_global_domains(plugin_id);
        let caller = self.settings_caller_for_plugin(plugin_id, &read_domains, &write_domains);
        let context = SettingsWriteContext {
            allow_privileged_host: false,
            caller,
            current_vault_epoch: self.vault_session.vault_epoch(),
            now: self.now_utc(),
        };
        let outcome = self.settings.set_batch(context, scope, entries, options)?;
        self.emit_settings_mutation_event(
            &outcome.scope,
            outcome.bucket,
            outcome.changed_keys,
            Some(plugin_id),
        );
        Ok(outcome.snapshot)
    }

    /// Applies reconciled or pulled `vault_shared` bytes to `<vault>/.stratomicon/config.nom`
    /// with optional OCC verification, reloads `vault_shared`, emits change events, and refreshes
    /// active vault path exclusions immediately for the same sync cycle.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, OCC fails, validation fails, or disk I/O fails.
    pub(crate) fn apply_synced_vault_shared_bytes(
        &mut self,
        bytes: &[u8],
        expected_revision: Option<&Revision>,
    ) -> Result<Revision, CoreError> {
        let applied = self
            .settings
            .apply_synced_vault_shared_bytes(bytes, expected_revision)?;
        let mut core_changed = false;
        for (scope, keys) in &applied.diffs {
            if matches!(scope, SettingsScope::Global(domain) if domain == "core") {
                core_changed = true;
            }
            self.emit_settings_mutation_event(
                scope,
                SettingsBucket::VaultShared,
                keys.clone(),
                None,
            );
        }
        if core_changed {
            self.sync_exclusions_from_effective_settings();
        }
        Ok(applied.revision)
    }

    /// Deletes `<vault>/.stratomicon/config.nom` on a clean remote deletion when OCC matches,
    /// clears `vault_shared`, emits change events, and refreshes active vault path exclusions.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, OCC fails, symlink check fails, or disk I/O fails.
    pub(crate) fn delete_synced_vault_shared_file(
        &mut self,
        expected_revision: Option<&Revision>,
    ) -> Result<(), CoreError> {
        let diffs = self.settings.delete_vault_shared_file(expected_revision)?;
        let mut core_changed = false;
        for (scope, keys) in &diffs {
            if matches!(scope, SettingsScope::Global(domain) if domain == "core") {
                core_changed = true;
            }
            self.emit_settings_mutation_event(
                scope,
                SettingsBucket::VaultShared,
                keys.clone(),
                None,
            );
        }
        if core_changed {
            self.sync_exclusions_from_effective_settings();
        }
        Ok(())
    }

    /// Resolves effective `sync.tombstone_retention_days`, honoring explicit unified settings
    /// values before falling back to legacy config during the Package 2 transition.
    #[must_use]
    pub(crate) fn effective_tombstone_retention_days(&self) -> i64 {
        let sync_scope = SettingsScope::Global("sync".to_owned());
        if self
            .settings
            .has_explicit_setting(&sync_scope, "tombstone_retention_days")
        {
            self.settings.effective().tombstone_retention_days()
        } else {
            self.config.tombstone_retention_days()
        }
    }

    /// Reads raw UTF-8 bytes of `<vault>/.stratomicon/config.nom` safely for Phase 0 sync.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is a symlink, size exceeds bounds, or I/O fails.
    pub(crate) fn read_vault_shared_settings_bytes(&self) -> Result<Option<Vec<u8>>, CoreError> {
        self.settings.read_vault_shared_bytes()
    }

    /// Returns the active non-fatal `vault_shared` load warning code, if any.
    #[must_use]
    pub(crate) const fn vault_shared_settings_warning(&self) -> Option<&'static str> {
        self.settings.vault_shared_warning()
    }

    /// Reloads `<vault>/.stratomicon/config.nom` from disk after external edits and emits change
    /// events for every affected scope.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open.
    pub fn reload_vault_shared_settings(
        &mut self,
    ) -> Result<Vec<(SettingsScope, Vec<String>)>, CoreError> {
        let diffs = self.settings.reload_vault_shared_from_disk()?;
        let mut core_changed = false;
        for (scope, keys) in &diffs {
            if matches!(scope, SettingsScope::Global(domain) if domain == "core") {
                core_changed = true;
            }
            self.emit_settings_mutation_event(
                scope,
                SettingsBucket::VaultShared,
                keys.clone(),
                None,
            );
        }
        if core_changed {
            self.sync_exclusions_from_effective_settings();
        }
        Ok(diffs)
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
        self.settings.get(SettingsCaller::Host, scope, key, view)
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
        let context = SettingsWriteContext {
            allow_privileged_host: false,
            caller: SettingsCaller::Host,
            current_vault_epoch: self.vault_session.vault_epoch(),
            now: self.now_utc(),
        };
        let outcome = self.settings.remove(context, scope, key, options)?;
        self.emit_settings_mutation_event(
            &outcome.scope,
            outcome.bucket,
            outcome.changed_keys,
            None,
        );
        if matches!(&outcome.scope, SettingsScope::Global(domain) if domain == "core") {
            self.sync_exclusions_from_effective_settings();
        }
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
        let context = SettingsWriteContext {
            allow_privileged_host: false,
            caller: SettingsCaller::Host,
            current_vault_epoch: self.vault_session.vault_epoch(),
            now: self.now_utc(),
        };
        let outcome = self.settings.reset_scope(context, scope, options)?;
        self.emit_settings_mutation_event(
            &outcome.scope,
            outcome.bucket,
            outcome.changed_keys,
            None,
        );
        if matches!(&outcome.scope, SettingsScope::Global(domain) if domain == "core") {
            self.sync_exclusions_from_effective_settings();
        }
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
        let context = SettingsWriteContext {
            allow_privileged_host: false,
            caller: SettingsCaller::Host,
            current_vault_epoch: self.vault_session.vault_epoch(),
            now: self.now_utc(),
        };
        let outcome = self.settings.set(context, scope, key, value, options)?;
        self.emit_settings_mutation_event(
            &outcome.scope,
            outcome.bucket,
            outcome.changed_keys,
            None,
        );
        if matches!(&outcome.scope, SettingsScope::Global(domain) if domain == "core") {
            self.sync_exclusions_from_effective_settings();
        }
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
        let context = SettingsWriteContext {
            allow_privileged_host: false,
            caller: SettingsCaller::Host,
            current_vault_epoch: self.vault_session.vault_epoch(),
            now: self.now_utc(),
        };
        let outcome = self.settings.set_batch(context, scope, entries, options)?;
        self.emit_settings_mutation_event(
            &outcome.scope,
            outcome.bucket,
            outcome.changed_keys,
            None,
        );
        if matches!(&outcome.scope, SettingsScope::Global(domain) if domain == "core") {
            self.sync_exclusions_from_effective_settings();
        }
        Ok(outcome.snapshot)
    }

    /// Returns a complete multi-tier [`SettingsSnapshot`].
    #[must_use]
    pub fn settings_snapshot(&self) -> SettingsSnapshot {
        self.settings.snapshot()
    }

    /// Emits a structured change event and value-free audit log entry for a committed settings mutation.
    fn emit_settings_mutation_event(
        &mut self,
        scope: &SettingsScope,
        bucket: SettingsBucket,
        keys: Vec<String>,
        plugin_id: Option<&str>,
    ) {
        if keys.is_empty() {
            return;
        }
        let vault_epoch = self.vault_session.vault_epoch();
        let legacy_scope = match scope {
            SettingsScope::Global(name) => ConfigScope::Module(name.clone()),
            SettingsScope::Plugin(id) => ConfigScope::Plugin(id.clone()),
        };
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "settings.changed",
            None,
            |fields| {
                fields.insert(
                    "scope".to_owned(),
                    format!("{}:{}", scope.kind_str(), scope.name()),
                );
                fields.insert("bucket".to_owned(), bucket.as_str().to_owned());
                fields.insert("key_count".to_owned(), keys.len().to_string());
                if let Some(caller_id) = plugin_id {
                    fields.insert("plugin_id".to_owned(), caller_id.to_owned());
                }
            },
        );
        sink.emit(CoreEvent::ConfigChanged {
            keys,
            scope: legacy_scope,
        });
    }

    /// Resolves declared Global Store read/write domains for a verified Core plugin.
    fn resolve_plugin_global_domains(&self, plugin_id: &str) -> (Vec<String>, Vec<String>) {
        if !self.plugins.registry().is_core_plugin(plugin_id) {
            return (Vec::new(), Vec::new());
        }
        let write_domains = self
            .plugins
            .registry()
            .list_plugins()
            .into_iter()
            .find(|descriptor| descriptor.id == plugin_id)
            .map_or_default(|descriptor| descriptor.config_modules);
        // Core plugins always may read domains they own for writing; dedicated global_read_domains
        // manifest declarations arrive in the Package 3 manifest cutover.
        let read_domains = write_domains.clone();
        (read_domains, write_domains)
    }

    /// Synchronizes active vault path exclusion rules from unified settings (merging any legacy
    /// config exclusions during the Package 2 transition), reconciling `FileStore` and `SQLite`.
    fn sync_exclusions_from_effective_settings(&mut self) {
        let mut combined = self.settings.effective().vault_excluded_paths();
        for legacy in self.config.document().vault_excluded_paths() {
            if !combined.contains(&legacy) {
                combined.push(legacy);
            }
        }
        let next_rules = if combined.is_empty() {
            PathExclusionSet::empty()
        } else {
            PathExclusionSet::new(&combined)
        };
        let exclusions_changed = self.vault_session.sync_exclusions_with_rules(
            next_rules,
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
}
