// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Mediated unified settings service ([`SettingsService`]) enforcing caller ACLs, zero cross-plugin
//! access, `expected_vault_epoch` freshness guards, bucket policies, quotas, and domain validation.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use stratomicon_library::{NomUtcTimestamp, PathExclusionSet};
use stratomicon_plugin::{FileDispatchResult, PluginRegistry};

use crate::error::CoreError;
use crate::history::HistoryRetentionPolicy;
use crate::revision::Revision;
use crate::storage::file_tags::ImageTagStorageMode;
use crate::storage::files::{
    FileHandlerPreferenceEntry, LinkHandlerPreferenceEntry, SystemFileDispatch,
};
use crate::sync::webdav_config::WebDavConfig;

use super::domains::{
    self, encode_webdav_sync_batch, validate_file_handler_mutation, validate_link_handler_mutation,
    FILE_HANDLING_DOMAIN, LINK_HANDLING_DOMAIN,
};
use super::registry::{
    default_global_write_bucket, ensure_can_read, ensure_can_write, validate_global_option,
};
use super::store::{AppliedVaultSharedResult, SettingsStore};
use super::types::{
    validate_scope_key, McpEnabledGate, NomFormatOptions, SettingsBucket, SettingsCaller,
    SettingsDocument, SettingsReadResult, SettingsReadView, SettingsScope, SettingsScopeSnapshot,
    SettingsSnapshot, SettingsValue, SettingsWriteOptions, StoredPluginPolicy, StoredVaultRecord,
    VaultLocalPluginPolicyRevocation,
};

/// Result returned by a committed [`SettingsService`] mutation for reactive hooks and events.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct SettingsMutationOutcome {
    /// Bucket modified on disk.
    pub(crate) bucket: SettingsBucket,
    /// Keys touched by the mutation.
    pub(crate) changed_keys: Vec<String>,
    /// Target scope modified.
    pub(crate) scope: SettingsScope,
    /// Updated scope snapshot (both raw bucket entries and merged effective entries).
    pub(crate) snapshot: SettingsScopeSnapshot,
}

/// Bundled authorization and clock context for one [`SettingsService`] write operation.
#[derive(Clone, Copy, Debug)]
pub(crate) struct SettingsWriteContext<'a> {
    /// Permits writing privileged host-only Global domains (`plugins`, `vaults`).
    pub(crate) allow_privileged_host: bool,
    /// Verified caller identity (`Host`, `VerifiedCorePlugin`, `ExternalPlugin`, `Mcp`).
    pub(crate) caller: SettingsCaller<'a>,
    /// Active vault lifecycle epoch observed by `CoreApi`.
    pub(crate) current_vault_epoch: u64,
    /// Monotonic UTC clock instant supplied by `CoreApi::now_utc()`.
    pub(crate) now: NomUtcTimestamp,
}

/// High-level mediator over [`SettingsStore`] enforcing ACLs, `vault_epoch` guards, and quotas.
pub(crate) struct SettingsService {
    store: SettingsStore,
}

impl SettingsService {
    /// Creates an in-memory [`SettingsService`] initialized with built-in defaults.
    #[must_use]
    pub(crate) fn new(now: NomUtcTimestamp) -> Self {
        Self {
            store: SettingsStore::new(now),
        }
    }

    /// Attaches active vault overlays (`vault_local` JSON and multi-file `vault_shared` `.nom`).
    pub(crate) fn attach_vault(
        &mut self,
        vault_id: Option<&str>,
        vault_root: Option<&Path>,
    ) -> (Option<&'static str>, Option<&'static str>) {
        let local_path = vault_id.and_then(|id| self.store.resolve_vault_local_settings_path(id));
        let shared_root = vault_root.map(Path::to_path_buf);
        self.store.attach_vault(vault_id, local_path, shared_root)
    }

    /// Classifies an out-of-vault desktop file honoring `global:file-handling` overrides.
    #[must_use]
    pub(crate) fn classify_system_file(
        &self,
        plugins: &PluginRegistry,
        file_name: &str,
        mime_type: Option<&str>,
        sample: &[u8],
        size_bytes: u64,
    ) -> SystemFileDispatch {
        domains::classify_system_file(
            self.store.effective(),
            plugins,
            file_name,
            mime_type,
            sample,
            size_bytes,
        )
    }

    /// Classifies a non-`.nom` vault file honoring an optional local `file-handling` override.
    #[must_use]
    pub(crate) fn classify_with_file_handler_override(
        plugins: &PluginRegistry,
        configured_override: Option<&str>,
        normalized_path: &str,
        mime_type: Option<&str>,
        sample: &[u8],
        size_bytes: u64,
    ) -> FileDispatchResult {
        domains::classify_with_file_handler_override(
            plugins,
            configured_override,
            normalized_path,
            mime_type,
            sample,
            size_bytes,
        )
    }

    /// Reads the validated local file-handling override token for `extension`.
    #[must_use]
    pub(crate) fn configured_file_handler_override(&self, extension: Option<&str>) -> Option<&str> {
        domains::configured_file_handler_override(self.store.effective(), extension)
    }

    /// Resolves built-in defaults plus `device`-tier settings only.
    #[must_use]
    pub(crate) fn device_document_snapshot(&self) -> SettingsDocument {
        self.store.device_document_snapshot()
    }

    /// Returns the attached `device` `settings.json` path when configured.
    #[must_use]
    pub(crate) fn device_path(&self) -> Option<&Path> {
        self.store.device_path()
    }

    /// Returns the `core.excluded_paths` patterns persisted in the `device` tier.
    #[must_use]
    pub(crate) fn device_vault_excluded_paths(&self) -> Vec<String> {
        self.store.device_vault_excluded_paths()
    }

    /// Returns active raw `.nom` editor formatting options (`auto_format`, `tab_width`).
    #[must_use]
    pub(crate) fn editor_format_options(&self) -> NomFormatOptions {
        domains::editor_format_options(self.store.effective())
    }

    /// Returns effective local document version history retention and exclusion policy.
    #[must_use]
    pub(crate) fn history_retention_policy(&self) -> HistoryRetentionPolicy {
        self.store.effective().history_retention_policy()
    }

    /// Returns whether desktop live vault filesystem watching is enabled (`app.vault_watch_enabled`).
    #[must_use]
    pub(crate) fn is_vault_watch_enabled(&self) -> bool {
        self.store
            .effective()
            .get_global_bool("app", "vault_watch_enabled")
            .unwrap_or(true)
    }

    /// Returns whether per-vault workspace state restoration is enabled (`app.restore_workspace_state`).
    #[must_use]
    pub(crate) fn is_workspace_state_enabled(&self) -> bool {
        self.store
            .effective()
            .get_global_bool("app", "restore_workspace_state")
            .unwrap_or(true)
    }

    /// Lists all known non-`.nom` extensions with active plugin options and local overrides.
    #[must_use]
    pub(crate) fn list_file_handlers(
        &self,
        plugins: &PluginRegistry,
    ) -> Vec<FileHandlerPreferenceEntry> {
        domains::list_file_handlers(self.store.effective(), plugins)
    }

    /// Returns the effective `core.image_tag_storage` persistence mode (`Sidecar` default or `Embedded`).
    #[must_use]
    pub(crate) fn image_tag_storage_mode(&self) -> ImageTagStorageMode {
        self.store
            .effective()
            .get(
                &SettingsScope::Global("core".to_owned()),
                "image_tag_storage",
            )
            .and_then(|value| match value {
                SettingsValue::String(raw) => ImageTagStorageMode::from_str_name(raw),
                _ => None,
            })
            .unwrap_or_default()
    }

    /// Lists all supported external link targets with active plugin options and local overrides.
    #[must_use]
    pub(crate) fn list_link_handlers(
        &self,
        plugins: &PluginRegistry,
    ) -> Vec<LinkHandlerPreferenceEntry> {
        domains::list_link_handlers(self.store.effective(), plugins)
    }

    /// Returns a cloned lock-free [`McpEnabledGate`] tracking `server.mcp_enabled`.
    #[must_use]
    pub(crate) fn mcp_enabled_gate(&self) -> McpEnabledGate {
        self.store.mcp_enabled_gate()
    }

    /// Persists `WebDAV` sync transport settings into `vault_local` (when vault open) or `device`,
    /// returning the target bucket written so callers can emit events after credential commit.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation or atomic persistence fails.
    pub(crate) fn persist_webdav_sync_config_quiet(
        &mut self,
        config: &WebDavConfig,
        now: NomUtcTimestamp,
    ) -> Result<SettingsBucket, CoreError> {
        let bucket = if self.store.vault_local_id().is_some() {
            SettingsBucket::VaultLocal
        } else {
            SettingsBucket::Device
        };
        let scope = SettingsScope::Global("sync".to_owned());
        let batch = encode_webdav_sync_batch(config);
        let _ = self.store.set_batch(&scope, &batch, bucket, false, now)?;
        Ok(bucket)
    }

    /// Prunes `disabled_plugins` from `app.ribbon_order` in `Device`, returning `true` on change.
    pub(crate) fn prune_ribbon_order_plugins(
        &mut self,
        disabled_plugins: &BTreeSet<String>,
        now: NomUtcTimestamp,
    ) -> bool {
        self.store.prune_ribbon_order_plugins(disabled_plugins, now)
    }

    /// Reads effective per-plugin policies (`device` + `vault_local` overlay).
    #[must_use]
    pub(crate) fn read_effective_plugin_policies(&self) -> BTreeMap<String, StoredPluginPolicy> {
        self.store.read_effective_plugin_policies()
    }

    /// Reads `device`-tier per-plugin policies.
    #[must_use]
    pub(crate) fn read_stored_plugin_policies(&self) -> BTreeMap<String, StoredPluginPolicy> {
        self.store.read_stored_plugin_policies()
    }

    /// Reads `(active_id, entries)` from `global:vaults`.
    #[must_use]
    pub(crate) fn read_vault_entries(&self) -> (Option<String>, Vec<StoredVaultRecord>) {
        self.store.read_vault_entries()
    }

    /// Atomically persists the known vault registry (`global:vaults`) into `Device` `settings.json`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation or atomic persistence fails.
    pub(crate) fn replace_vault_entries(
        &mut self,
        entries: &[StoredVaultRecord],
        active_id: Option<&str>,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        self.store.replace_vault_entries(entries, active_id, now)
    }

    /// Sets or clears a local file-handling override in `Device` `global:file-handling`, returning
    /// `(normalized_extension, config_key, logged_handler, refreshed_entries)`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on unsupported extension, invalid handler, or persistence failure.
    pub(crate) fn set_file_handler(
        &mut self,
        plugins: &PluginRegistry,
        extension: &str,
        handler: &str,
        now: NomUtcTimestamp,
    ) -> Result<(String, String, String, Vec<FileHandlerPreferenceEntry>), CoreError> {
        let (normalized_ext, config_key, validated) =
            validate_file_handler_mutation(plugins, extension, handler)?;
        let scope = SettingsScope::Global(FILE_HANDLING_DOMAIN.to_owned());
        let logged = if let Some(ref value) = validated {
            let batch = [(
                config_key.clone(),
                Some(SettingsValue::String(value.clone())),
            )];
            let _ = self
                .store
                .set_batch(&scope, &batch, SettingsBucket::Device, false, now)?;
            value.clone()
        } else {
            let _ = self
                .store
                .remove_key(&scope, &config_key, SettingsBucket::Device, now)?;
            domains::FILE_HANDLER_AUTO.to_owned()
        };
        Ok((
            normalized_ext,
            config_key,
            logged,
            self.list_file_handlers(plugins),
        ))
    }

    /// Sets or clears a local link-handling override in `Device` `global:link-handling`, returning
    /// `(config_key, logged_handler, refreshed_entries)`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on unsupported target, invalid handler, or persistence failure.
    pub(crate) fn set_link_handler(
        &mut self,
        plugins: &PluginRegistry,
        target: &str,
        handler: &str,
        now: NomUtcTimestamp,
    ) -> Result<(String, String, Vec<LinkHandlerPreferenceEntry>), CoreError> {
        let (config_key, validated) = validate_link_handler_mutation(plugins, target, handler)?;
        let scope = SettingsScope::Global(LINK_HANDLING_DOMAIN.to_owned());
        let logged = if let Some(ref value) = validated {
            let batch = [(
                config_key.clone(),
                Some(SettingsValue::String(value.clone())),
            )];
            let _ = self
                .store
                .set_batch(&scope, &batch, SettingsBucket::Device, false, now)?;
            value.clone()
        } else {
            let _ = self
                .store
                .remove_key(&scope, &config_key, SettingsBucket::Device, now)?;
            domains::FILE_HANDLER_AUTO.to_owned()
        };
        Ok((config_key, logged, self.list_link_handlers(plugins)))
    }

    /// Persists privileged `global:plugins` policies, returning `(changed_plugins, ribbon_pruned)`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when disk persistence fails.
    pub(crate) fn set_plugin_policies_quiet(
        &mut self,
        allow_external: bool,
        wasm_enabled: bool,
        policies: &BTreeMap<String, StoredPluginPolicy>,
        vault_local_revocation: Option<VaultLocalPluginPolicyRevocation<'_>>,
        prune_ribbon_plugin_ids: &BTreeSet<String>,
        now: NomUtcTimestamp,
    ) -> Result<bool, CoreError> {
        self.store.set_plugin_policies_quiet(
            allow_external,
            wasm_enabled,
            policies,
            vault_local_revocation,
            prune_ribbon_plugin_ids,
            now,
        )
    }

    /// Resolves effective `sync.tombstone_retention_days`.
    #[must_use]
    pub(crate) fn tombstone_retention_days(&self) -> i64 {
        self.store.effective().tombstone_retention_days()
    }

    /// Compiles effective `core.excluded_paths` into a [`PathExclusionSet`].
    #[must_use]
    pub(crate) fn vault_exclusion_rules(&self) -> PathExclusionSet {
        self.store.effective().vault_exclusion_rules()
    }

    /// Resolves effective `WebDAV` transport configuration from `global:sync`.
    #[must_use]
    pub(crate) fn webdav_sync_config(&self) -> WebDavConfig {
        self.store.effective().webdav_sync_config()
    }

    /// Attaches `<app_local_data_dir>/settings.json` (or explicit CLI path) as the `device` tier.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path, symlink refusal, or disk I/O failure.
    pub(crate) fn configure_device_path(
        &mut self,
        path: &Path,
        now: NomUtcTimestamp,
    ) -> Result<(SettingsSnapshot, Option<&'static str>), CoreError> {
        self.store.configure_device_path(path, now)
    }

    /// Resolves the sensible default write bucket for `(scope, key)` when a host caller omits one.
    #[must_use]
    pub(crate) fn default_write_bucket(
        scope: &SettingsScope,
        key: &str,
        vault_open: bool,
    ) -> SettingsBucket {
        match scope {
            SettingsScope::Global(domain) => default_global_write_bucket(domain, key, vault_open),
            SettingsScope::Plugin(_) => SettingsBucket::Device,
        }
    }

    /// Detaches per-vault overlays (`vault_local` and `vault_shared`) on vault close.
    pub(crate) fn detach_vault(&mut self) {
        self.store.detach_vault();
    }

    /// Borrows the cached resolved [`SettingsDocument`] read-only.
    #[must_use]
    pub(crate) const fn effective(&self) -> &SettingsDocument {
        self.store.effective()
    }

    /// Lists all allowlisted local `vault_shared` remote paths currently present on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or path verification fails.
    pub(crate) fn list_local_vault_shared_remote_paths(
        &self,
    ) -> Result<BTreeSet<String>, CoreError> {
        self.store.list_local_vault_shared_remote_paths()
    }

    /// Reads raw UTF-8 bytes of one allowlisted `vault_shared` file for Phase 0 sync.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, path is invalid/symlinked, or read fails.
    pub(crate) fn read_vault_shared_file_bytes(
        &self,
        remote_path: &str,
    ) -> Result<Option<Vec<u8>>, CoreError> {
        self.store.read_vault_shared_file_bytes(remote_path)
    }

    /// Applies reconciled/pulled `vault_shared` bytes to one allowlisted path with OCC and stripping.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on missing vault, OCC conflict, validation, or disk I/O error.
    pub(crate) fn apply_synced_vault_shared_file_bytes(
        &mut self,
        remote_path: &str,
        bytes: &[u8],
        expected_local_revision: Option<&Revision>,
    ) -> Result<AppliedVaultSharedResult, CoreError> {
        self.store
            .apply_synced_vault_shared_file_bytes(remote_path, bytes, expected_local_revision)
    }

    /// Deletes one allowlisted `vault_shared` file during a clean remote deletion when OCC matches.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on missing vault, OCC conflict, symlink, or disk I/O error.
    pub(crate) fn delete_vault_shared_file_at(
        &mut self,
        remote_path: &str,
        expected_local_revision: Option<&Revision>,
    ) -> Result<Vec<(SettingsScope, Vec<String>)>, CoreError> {
        self.store
            .delete_vault_shared_file_at(remote_path, expected_local_revision)
    }

    /// Returns the active non-fatal `vault_shared` load warning code for `remote_path`, if any.
    #[must_use]
    pub(crate) fn vault_shared_file_warning(&self, remote_path: &str) -> Option<&'static str> {
        self.store.vault_shared_file_warning(remote_path)
    }

    /// Reads one key or an entire scope on behalf of `caller` after enforcing ACLs.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid scope/key or forbidden cross-plugin / global read.
    pub(crate) fn get(
        &self,
        caller: SettingsCaller<'_>,
        scope: &SettingsScope,
        key: Option<&str>,
        view: SettingsReadView,
    ) -> Result<SettingsReadResult, CoreError> {
        ensure_can_read(caller, scope)?;
        let entries = self.store.read_scope(scope, view);
        match key {
            Some(target_key) => {
                validate_scope_key(scope, target_key)?;
                let value = entries.get(target_key).cloned();
                Ok(SettingsReadResult {
                    entries: BTreeMap::new(),
                    value,
                    view,
                })
            }
            None => Ok(SettingsReadResult {
                entries,
                value: None,
                view,
            }),
        }
    }

    /// Reloads `<vault>/.stratomicon/config.nom` from disk after external filesystem edits.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open.
    pub(crate) fn reload_vault_shared_from_disk(
        &mut self,
    ) -> Result<Vec<(SettingsScope, Vec<String>)>, CoreError> {
        self.store.reload_vault_shared_from_disk()
    }

    /// Remaps attached paths after a parent vault directory moves or renames.
    pub(crate) fn remap_path_prefix(&mut self, old_prefix: &Path, new_prefix: &Path) {
        self.store.remap_path_prefix(old_prefix, new_prefix);
    }

    /// Removes one key from `(scope, options.bucket)` enforcing ACLs and `expected_vault_epoch`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on stale epoch, ACL denial, invalid key, missing open vault, or I/O failure.
    pub(crate) fn remove(
        &mut self,
        context: SettingsWriteContext<'_>,
        scope: &SettingsScope,
        key: &str,
        options: SettingsWriteOptions,
    ) -> Result<SettingsMutationOutcome, CoreError> {
        check_vault_epoch_guard(options, context.current_vault_epoch)?;
        validate_scope_key(scope, key)?;
        ensure_can_write(
            context.caller,
            scope,
            Some(key),
            options.bucket,
            context.allow_privileged_host,
        )?;
        let changed_keys = if matches!(scope, SettingsScope::Global(domain) if domain == "logging")
            && key == "enabled"
        {
            self.remove_logging_enabled_key(context, scope, options.bucket)?
        } else if self
            .store
            .remove_key(scope, key, options.bucket, context.now)?
        {
            vec![key.to_owned()]
        } else {
            Vec::new()
        };
        Ok(SettingsMutationOutcome {
            bucket: options.bucket,
            changed_keys,
            scope: scope.clone(),
            snapshot: self.scope_snapshot(scope, options.bucket),
        })
    }

    /// Resets all keys inside `(scope, options.bucket)` enforcing ACLs and `expected_vault_epoch`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on stale epoch, ACL denial, missing open vault, or I/O failure.
    pub(crate) fn reset_scope(
        &mut self,
        context: SettingsWriteContext<'_>,
        scope: &SettingsScope,
        options: SettingsWriteOptions,
    ) -> Result<SettingsMutationOutcome, CoreError> {
        check_vault_epoch_guard(options, context.current_vault_epoch)?;
        ensure_can_write(
            context.caller,
            scope,
            None,
            options.bucket,
            context.allow_privileged_host,
        )?;
        let changed_keys = self.store.reset_scope(scope, options.bucket, context.now)?;
        Ok(SettingsMutationOutcome {
            bucket: options.bucket,
            changed_keys,
            scope: scope.clone(),
            snapshot: self.scope_snapshot(scope, options.bucket),
        })
    }

    /// Resolves `<app_local_data_dir>/vaults/<vault_id>/settings.json` when `device_path` is attached.
    #[must_use]
    pub(crate) fn resolve_vault_local_settings_path(&self, vault_id: &str) -> Option<PathBuf> {
        self.store.resolve_vault_local_settings_path(vault_id)
    }

    /// Sets a single key inside `(scope, options.bucket)` enforcing ACLs, validation, and quotas.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on stale epoch, ACL denial, validation/quota violation, or I/O failure.
    pub(crate) fn set(
        &mut self,
        context: SettingsWriteContext<'_>,
        scope: &SettingsScope,
        key: &str,
        value: SettingsValue,
        options: SettingsWriteOptions,
    ) -> Result<SettingsMutationOutcome, CoreError> {
        let batch = [(key.to_owned(), Some(value))];
        self.set_batch(context, scope, &batch, options)
    }

    /// Atomically applies a batch of set (`Some`) and remove (`None`) mutations inside `(scope, bucket)`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on stale epoch, ACL denial, validation/quota violation, or I/O failure.
    pub(crate) fn set_batch(
        &mut self,
        context: SettingsWriteContext<'_>,
        scope: &SettingsScope,
        entries: &[(String, Option<SettingsValue>)],
        options: SettingsWriteOptions,
    ) -> Result<SettingsMutationOutcome, CoreError> {
        check_vault_epoch_guard(options, context.current_vault_epoch)?;
        scope.validate()?;
        for (key, value_opt) in entries {
            validate_scope_key(scope, key)?;
            ensure_can_write(
                context.caller,
                scope,
                Some(key),
                options.bucket,
                context.allow_privileged_host,
            )?;
            if let Some(value) = value_opt {
                value.validate_for_bucket(options.bucket)?;
                if let SettingsScope::Global(domain) = scope {
                    validate_global_option(domain, key, value)?;
                }
            }
        }
        let is_external_plugin = matches!(context.caller, SettingsCaller::ExternalPlugin { .. });
        let normalized_entries = normalize_logging_disable_batch(scope, entries);
        let changed_keys = self.store.set_batch(
            scope,
            normalized_entries.as_deref().unwrap_or(entries),
            options.bucket,
            is_external_plugin,
            context.now,
        )?;
        Ok(SettingsMutationOutcome {
            bucket: options.bucket,
            changed_keys,
            scope: scope.clone(),
            snapshot: self.scope_snapshot(scope, options.bucket),
        })
    }

    /// Returns a full multi-tier [`SettingsSnapshot`].
    #[must_use]
    pub(crate) fn snapshot(&self) -> SettingsSnapshot {
        self.store.snapshot()
    }

    /// Returns the attached `vault_local` vault ID when open.
    #[must_use]
    pub(crate) fn vault_local_id(&self) -> Option<&str> {
        self.store.vault_local_id()
    }

    /// Atomically removes `global:logging.enabled` and any persisted `global:logging.level`
    /// override in one write, returning only keys actually removed from `bucket`.
    fn remove_logging_enabled_key(
        &mut self,
        context: SettingsWriteContext<'_>,
        scope: &SettingsScope,
        bucket: SettingsBucket,
    ) -> Result<Vec<String>, CoreError> {
        let existing = self
            .store
            .read_scope(scope, SettingsReadView::Bucket(bucket));
        let has_enabled = existing.contains_key("enabled");
        let has_level = existing.contains_key("level");
        if has_enabled && has_level {
            let is_external_plugin =
                matches!(context.caller, SettingsCaller::ExternalPlugin { .. });
            let remove_entries = [("enabled".to_owned(), None), ("level".to_owned(), None)];
            return self.store.set_batch(
                scope,
                &remove_entries,
                bucket,
                is_external_plugin,
                context.now,
            );
        }
        if has_level {
            return Ok(
                if self.store.remove_key(scope, "level", bucket, context.now)? {
                    vec!["level".to_owned()]
                } else {
                    Vec::new()
                },
            );
        }
        if has_enabled
            && self
                .store
                .remove_key(scope, "enabled", bucket, context.now)?
        {
            return Ok(vec!["enabled".to_owned()]);
        }
        Ok(Vec::new())
    }

    /// Builds a [`SettingsScopeSnapshot`] combining exact `bucket` entries and merged `Effective` entries.
    #[must_use]
    fn scope_snapshot(
        &self,
        scope: &SettingsScope,
        bucket: SettingsBucket,
    ) -> SettingsScopeSnapshot {
        SettingsScopeSnapshot {
            bucket,
            bucket_entries: self
                .store
                .read_scope(scope, SettingsReadView::Bucket(bucket)),
            effective_entries: self.store.read_scope(scope, SettingsReadView::Effective),
            scope: scope.clone(),
        }
    }
}

/// Rejects stale in-flight vault-scoped mutations when `expected_vault_epoch` mismatches `current`.
fn check_vault_epoch_guard(
    options: SettingsWriteOptions,
    current_vault_epoch: u64,
) -> Result<(), CoreError> {
    if let Some(expected) = options.expected_vault_epoch {
        if expected != current_vault_epoch {
            return Err(CoreError::StaleVaultEpoch);
        }
    }
    Ok(())
}

/// Resets `global:logging.level` back to its default (`info`) whenever `global:logging.enabled` is
/// explicitly disabled or removed without an explicit `level` override in the same batch.
fn normalize_logging_disable_batch(
    scope: &SettingsScope,
    entries: &[(String, Option<SettingsValue>)],
) -> Option<Vec<(String, Option<SettingsValue>)>> {
    if !matches!(scope, SettingsScope::Global(domain) if domain == "logging") {
        return None;
    }
    let mut disables_logging = false;
    let mut has_explicit_level = false;
    for (key, value_opt) in entries {
        if key == "enabled" {
            disables_logging = matches!(value_opt, None | Some(SettingsValue::Bool(false)));
        } else if key == "level" {
            has_explicit_level = true;
        }
    }
    if !disables_logging || has_explicit_level {
        return None;
    }
    let mut expanded = Vec::with_capacity(entries.len().saturating_add(1));
    expanded.extend_from_slice(entries);
    expanded.push(("level".to_owned(), None));
    Some(expanded)
}
