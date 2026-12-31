// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Symlink-safe, atomic three-tier persistence engine ([`SettingsStore`]) coordinating:
//! - `device`: `<app_local_data_dir>/settings.json` (JSON, never synced)
//! - `vault_local`: `<app_local_data_dir>/vaults/<vault_id>/settings.json` (JSON, never synced)
//! - `vault_shared`: `<vault>/.stratomicon/config.nom` (`NOM Base 1.0.0`, synced via `WebDAV`)

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use stratomicon_library::NomUtcTimestamp;

use crate::error::CoreError;
use crate::fs_util::{
    ensure_dir_not_symlinked, is_symlink_or_reparse_point, read_regular_file_bounded_bytes,
    strip_path_prefix_with_case, write_utf8_atomically,
};
use crate::revision::Revision;

use super::domains::{
    decode_plugin_policies_map, decode_vault_entries, encode_plugin_policies_map,
    encode_vault_entries_batch, merge_effective_plugin_policies,
};
use super::json_codec::StoredJsonSettings;
use super::nom_codec::StoredNomSettings;
use super::registry::{default_global_document, ribbon_order_entry_plugin_id};
use super::types::{
    McpEnabledGate, SettingsBucket, SettingsDocument, SettingsReadView, SettingsScope,
    SettingsSnapshot, SettingsValue, StoredPluginPolicy, StoredVaultRecord,
    VaultLocalPluginPolicyRevocation, LOCAL_SETTINGS_FILE_NAME, MAX_LOCAL_SETTINGS_FILE_BYTES,
    MAX_SYNCED_SETTINGS_FILE_BYTES, VAULT_SHARED_SETTINGS_FILE_NAME,
};

/// Result returned when applying synced `vault_shared` bytes to disk and in-memory state.
pub(crate) struct AppliedVaultSharedResult {
    /// Changed `(scope, keys)` pairs between the prior and updated effective documents.
    pub(crate) diffs: Vec<(SettingsScope, Vec<String>)>,
    /// Canonical SHA-256 revision of the committed `.stratomicon/config.nom` bytes.
    pub(crate) revision: Revision,
}

/// Single physical persistence coordinator owning all three settings tiers, the in-memory
/// resolved [`SettingsDocument`], and lock-free [`McpEnabledGate`].
pub(crate) struct SettingsStore {
    device: StoredJsonSettings,
    device_path: Option<PathBuf>,
    effective: SettingsDocument,
    mcp_enabled_gate: McpEnabledGate,
    vault_local: Option<StoredJsonSettings>,
    vault_local_id: Option<String>,
    vault_local_path: Option<PathBuf>,
    vault_shared: Option<StoredNomSettings>,
    vault_shared_path: Option<PathBuf>,
    vault_shared_warning: Option<&'static str>,
}

impl SettingsStore {
    /// Creates an in-memory [`SettingsStore`] initialized with built-in defaults and no disk paths.
    #[must_use]
    pub(crate) fn new(now: NomUtcTimestamp) -> Self {
        let device = StoredJsonSettings::new_device(now);
        let effective = resolve_effective_document(&device, None, None);
        let mcp_enabled = effective
            .get_global_bool("server", "mcp_enabled")
            .unwrap_or(true);
        Self {
            device,
            device_path: None,
            effective,
            mcp_enabled_gate: McpEnabledGate::from_initial(mcp_enabled),
            vault_local: None,
            vault_local_id: None,
            vault_local_path: None,
            vault_shared: None,
            vault_shared_path: None,
            vault_shared_warning: None,
        }
    }

    /// Attaches active vault overlays (`vault_local` JSON and `vault_shared` `.nom`) fault-tolerantly.
    ///
    /// - Corrupt/oversized regular `vault_local` `settings.json` is deleted and reset to empty.
    /// - Corrupt/oversized `vault_shared` `<vault>/.stratomicon/config.nom` fails closed read-only
    ///   WITHOUT deleting the user's synced vault file, returning a diagnostic reason code.
    pub(crate) fn attach_vault(
        &mut self,
        vault_id: Option<&str>,
        vault_local_path: Option<PathBuf>,
        vault_shared_path: Option<PathBuf>,
    ) -> (Option<&'static str>, Option<&'static str>) {
        self.vault_local_id = vault_id.map(str::to_owned);
        self.vault_local_path = vault_local_path;
        self.vault_local = None;
        self.vault_shared_path = vault_shared_path;
        self.vault_shared = None;
        self.vault_shared_warning = None;

        let local_warning = self.load_attached_vault_local();
        let shared_warning = self.load_attached_vault_shared();
        self.vault_shared_warning = shared_warning;
        self.recompute_effective();
        (local_warning, shared_warning)
    }

    /// Attaches `<app_local_data_dir>/settings.json` (or explicit `--config` path), loading existing
    /// JSON or initializing an empty canonical file. Corrupt regular non-symlink files are deleted
    /// and replaced with a fresh empty canonical file per the Pre-1.0 Compatibility Policy.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on path traversal, symlink refusal, or disk I/O failure.
    pub(crate) fn configure_device_path(
        &mut self,
        path: &Path,
        now: NomUtcTimestamp,
    ) -> Result<(SettingsSnapshot, Option<&'static str>), CoreError> {
        validate_settings_file_path(path)?;
        ensure_parent_dirs_safe(path)?;

        let (loaded, reset_reason) = match read_regular_file_bounded_bytes(
            path,
            MAX_LOCAL_SETTINGS_FILE_BYTES,
            |length, max_length| CoreError::ConfigFileTooLarge { length, max_length },
        ) {
            Ok(bytes) => {
                if let Ok(parsed) =
                    StoredJsonSettings::parse_bytes(&bytes, SettingsBucket::Device, None)
                {
                    (parsed, None)
                } else {
                    delete_regular_file_checked(path)?;
                    let fresh = StoredJsonSettings::new_device(now);
                    let canonical = fresh.to_bounded_json()?;
                    write_regular_file_checked(path, &canonical)?;
                    (fresh, Some("corrupt_device_settings"))
                }
            }
            Err(CoreError::ConfigFileTooLarge { .. }) => {
                delete_regular_file_checked(path)?;
                let fresh = StoredJsonSettings::new_device(now);
                let canonical = fresh.to_bounded_json()?;
                write_regular_file_checked(path, &canonical)?;
                (fresh, Some("oversized_device_settings"))
            }
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => {
                let fresh = StoredJsonSettings::new_device(now);
                let canonical = fresh.to_bounded_json()?;
                write_regular_file_checked(path, &canonical)?;
                (fresh, None)
            }
            Err(error) => return Err(error),
        };

        self.device = loaded;
        self.device_path = Some(path.to_path_buf());
        self.recompute_effective();
        Ok((self.snapshot(), reset_reason))
    }

    /// Detaches both `vault_local` and `vault_shared` overlays without modifying files on disk.
    pub(crate) fn detach_vault(&mut self) {
        self.vault_local_id = None;
        self.vault_local_path = None;
        self.vault_local = None;
        self.vault_shared_path = None;
        self.vault_shared = None;
        self.vault_shared_warning = None;
        self.recompute_effective();
    }

    /// Returns a read-only reference to the resolved effective [`SettingsDocument`].
    #[must_use]
    pub(crate) const fn effective(&self) -> &SettingsDocument {
        &self.effective
    }

    /// Resolves a snapshot of built-in defaults plus `device`-tier settings only (never `vault_local`
    /// or `vault_shared`), used when persisting targeted `device`-tier plugin policy updates.
    #[must_use]
    pub(crate) fn device_document_snapshot(&self) -> SettingsDocument {
        resolve_effective_document(&self.device, None, None)
    }

    /// Returns the attached `device` `settings.json` path when configured.
    #[must_use]
    pub(crate) fn device_path(&self) -> Option<&Path> {
        self.device_path.as_deref()
    }

    /// Returns the `core.excluded_paths` patterns stored strictly in the `device` tier.
    #[must_use]
    pub(crate) fn device_vault_excluded_paths(&self) -> Vec<String> {
        self.device_document_snapshot().vault_excluded_paths()
    }

    /// Returns a cloned lock-free [`McpEnabledGate`] tracking `server.mcp_enabled`.
    #[must_use]
    pub(crate) fn mcp_enabled_gate(&self) -> McpEnabledGate {
        self.mcp_enabled_gate.clone()
    }

    /// Removes `disabled_plugins` entries from `app.ribbon_order` in the `Device` bucket, returning
    /// `true` when at least one stale entry was pruned and persisted.
    pub(crate) fn prune_ribbon_order_plugins(
        &mut self,
        disabled_plugins: &BTreeSet<String>,
        now: NomUtcTimestamp,
    ) -> bool {
        if disabled_plugins.is_empty() {
            return false;
        }
        let app_scope = SettingsScope::Global("app".to_owned());
        let current = match self.device.read_scope(&app_scope).get("ribbon_order") {
            Some(SettingsValue::StringList(items)) => items.clone(),
            _ => return false,
        };
        let filtered: Vec<String> = current
            .iter()
            .filter(|entry| {
                ribbon_order_entry_plugin_id(entry)
                    .is_none_or(|plugin_id| !disabled_plugins.contains(plugin_id))
            })
            .cloned()
            .collect();
        if filtered.len() == current.len() {
            return false;
        }
        let mut candidate = self.device.clone();
        let next_value = if filtered.is_empty() {
            None
        } else {
            Some(SettingsValue::StringList(filtered))
        };
        let apply_result = match next_value {
            Some(value) => candidate.set_key(&app_scope, "ribbon_order", value, now),
            None => candidate
                .remove_key(&app_scope, "ribbon_order", now)
                .map(|_| ()),
        };
        apply_result.is_ok() && self.commit_device(candidate).is_ok()
    }

    /// Reads effective per-plugin policies combining `device` and `vault_local` `global:plugins.policies`.
    #[must_use]
    pub(crate) fn read_effective_plugin_policies(&self) -> BTreeMap<String, StoredPluginPolicy> {
        let device_policies = self.read_stored_plugin_policies();
        let plugins_scope = SettingsScope::Global("plugins".to_owned());
        let Some(ref local) = self.vault_local else {
            return device_policies;
        };
        let local_map = local.read_scope(&plugins_scope);
        let local_policies = decode_plugin_policies_map(local_map.get("policies"));
        merge_effective_plugin_policies(device_policies, local_policies)
    }

    /// Reads `device`-tier per-plugin policies from `global:plugins.policies`.
    #[must_use]
    pub(crate) fn read_stored_plugin_policies(&self) -> BTreeMap<String, StoredPluginPolicy> {
        let plugins_scope = SettingsScope::Global("plugins".to_owned());
        let device_map = self.device.read_scope(&plugins_scope);
        decode_plugin_policies_map(device_map.get("policies"))
    }

    /// Reads `(active_id, entries)` from `global:vaults` stored in the `Device` bucket.
    #[must_use]
    pub(crate) fn read_vault_entries(&self) -> (Option<String>, Vec<StoredVaultRecord>) {
        let vaults_scope = SettingsScope::Global("vaults".to_owned());
        let map = self.device.read_scope(&vaults_scope);
        decode_vault_entries(&map)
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
        let vaults_scope = SettingsScope::Global("vaults".to_owned());
        let batch = encode_vault_entries_batch(entries, active_id);
        let mut candidate = self.device.clone();
        for (key, value_opt) in &batch {
            match value_opt {
                Some(value) => candidate.set_key(&vaults_scope, key, value.clone(), now)?,
                None => {
                    let _ = candidate.remove_key(&vaults_scope, key, now)?;
                }
            }
        }
        self.commit_device(candidate)
    }

    /// Atomically persists `global:plugins` policy updates into `Device` `settings.json` (plus
    /// optional `app.ribbon_order` pruning and targeted `vault_local` revocation), returning `true`
    /// when `app.ribbon_order` was pruned.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation or atomic disk persistence fails.
    pub(crate) fn set_plugin_policies_quiet(
        &mut self,
        allow_external: bool,
        wasm_enabled: bool,
        policies: &BTreeMap<String, StoredPluginPolicy>,
        vault_local_revocation: Option<VaultLocalPluginPolicyRevocation<'_>>,
        prune_ribbon_plugin_ids: &BTreeSet<String>,
        now: NomUtcTimestamp,
    ) -> Result<bool, CoreError> {
        let plugins_scope = SettingsScope::Global("plugins".to_owned());
        let mut device_candidate = self.device.clone();
        device_candidate.set_key(
            &plugins_scope,
            "allow_external",
            SettingsValue::Bool(allow_external),
            now,
        )?;
        device_candidate.set_key(
            &plugins_scope,
            "wasm_enabled",
            SettingsValue::Bool(wasm_enabled),
            now,
        )?;
        match encode_plugin_policies_map(policies) {
            Some(encoded) => device_candidate.set_key(&plugins_scope, "policies", encoded, now)?,
            None => {
                let _ = device_candidate.remove_key(&plugins_scope, "policies", now)?;
            }
        }

        let mut ribbon_pruned = false;
        if !prune_ribbon_plugin_ids.is_empty() {
            let app_scope = SettingsScope::Global("app".to_owned());
            if let Some(SettingsValue::StringList(current)) =
                device_candidate.read_scope(&app_scope).get("ribbon_order")
            {
                let filtered: Vec<String> = current
                    .iter()
                    .filter(|entry| {
                        ribbon_order_entry_plugin_id(entry)
                            .is_none_or(|id| !prune_ribbon_plugin_ids.contains(id))
                    })
                    .cloned()
                    .collect();
                if filtered.len() < current.len() {
                    if filtered.is_empty() {
                        let _ = device_candidate.remove_key(&app_scope, "ribbon_order", now)?;
                    } else {
                        device_candidate.set_key(
                            &app_scope,
                            "ribbon_order",
                            SettingsValue::StringList(filtered),
                            now,
                        )?;
                    }
                    ribbon_pruned = true;
                }
            }
        }

        // Revoke conflicting vault_local overrides first so security tightening still takes effect
        // even if persisting device settings subsequently fails.
        if let (Some(revocation), Some(existing_local)) =
            (vault_local_revocation, self.vault_local.clone())
        {
            if let Some(updated_local) =
                apply_vault_local_policy_revocation(existing_local, revocation, now)?
            {
                self.commit_vault_local(updated_local)?;
            }
        }

        self.commit_device(device_candidate)?;
        Ok(ribbon_pruned)
    }

    /// Reads raw UTF-8 bytes of `<vault>/.stratomicon/config.nom` safely for Phase 0 sync,
    /// returning `Ok(None)` when absent and refusing symlinks or oversized payloads.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is a symlink, size exceeds bounds, or I/O fails.
    pub(crate) fn read_vault_shared_bytes(&self) -> Result<Option<Vec<u8>>, CoreError> {
        let Some(disk_path) = self.vault_shared_path.as_deref() else {
            return Err(CoreError::VaultNotOpen);
        };
        ensure_parent_dirs_safe(disk_path)?;
        match read_regular_file_bounded_bytes(
            disk_path,
            MAX_SYNCED_SETTINGS_FILE_BYTES,
            |length, max_length| CoreError::ConfigFileTooLarge { length, max_length },
        ) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Applies reconciled/pulled `vault_shared` bytes to `<vault>/.stratomicon/config.nom` with
    /// optional OCC verification, security-stripping disallowed scopes before writing and reloading.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::RevisionConflict`], validation, or I/O errors.
    pub(crate) fn apply_synced_vault_shared_bytes(
        &mut self,
        bytes: &[u8],
        expected_local_revision: Option<&Revision>,
    ) -> Result<AppliedVaultSharedResult, CoreError> {
        let Some(disk_path) = self.vault_shared_path.as_deref() else {
            return Err(CoreError::VaultNotOpen);
        };
        ensure_parent_dirs_safe(disk_path)?;
        verify_vault_shared_occ(disk_path, expected_local_revision)?;
        let parsed = StoredNomSettings::parse_bytes(bytes)?.strip_disallowed_scopes();
        let canonical = parsed.to_canonical_nom()?;
        let committed_revision = Revision::from_bytes(canonical.as_bytes());
        write_regular_file_checked(disk_path, &canonical)?;

        let previous_effective = self.effective.clone();
        self.vault_shared = Some(parsed);
        self.vault_shared_warning = None;
        self.recompute_effective();
        let diffs = diff_documents(&previous_effective, &self.effective);
        Ok(AppliedVaultSharedResult {
            diffs,
            revision: committed_revision,
        })
    }

    /// Deletes `<vault>/.stratomicon/config.nom` during a clean remote deletion when OCC matches,
    /// detaching the `vault_shared` overlay and returning changed `(scope, keys)` pairs.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::RevisionConflict`], symlink, or I/O errors.
    pub(crate) fn delete_vault_shared_file(
        &mut self,
        expected_local_revision: Option<&Revision>,
    ) -> Result<Vec<(SettingsScope, Vec<String>)>, CoreError> {
        let Some(disk_path) = self.vault_shared_path.clone() else {
            return Err(CoreError::VaultNotOpen);
        };
        ensure_parent_dirs_safe(&disk_path)?;
        verify_vault_shared_occ(&disk_path, expected_local_revision)?;
        let _ = delete_regular_file_checked(&disk_path)?;

        let previous_effective = self.effective.clone();
        self.vault_shared = None;
        self.vault_shared_warning = None;
        self.recompute_effective();
        Ok(diff_documents(&previous_effective, &self.effective))
    }

    /// Returns the active non-fatal `vault_shared` load warning code, if any.
    #[must_use]
    pub(crate) const fn vault_shared_warning(&self) -> Option<&'static str> {
        self.vault_shared_warning
    }

    /// Reads entries for `scope` from either the merged `Effective` view or one isolated bucket.
    #[must_use]
    pub(crate) fn read_scope(
        &self,
        scope: &SettingsScope,
        view: SettingsReadView,
    ) -> BTreeMap<String, SettingsValue> {
        match view {
            SettingsReadView::Effective => self.effective.get_scope(scope),
            SettingsReadView::Bucket(SettingsBucket::Device) => self.device.read_scope(scope),
            SettingsReadView::Bucket(SettingsBucket::VaultLocal) => self
                .vault_local
                .as_ref()
                .map_or_else(BTreeMap::new, |stored| stored.read_scope(scope)),
            SettingsReadView::Bucket(SettingsBucket::VaultShared) => self
                .vault_shared
                .as_ref()
                .map_or_else(BTreeMap::new, |stored| stored.read_scope(scope)),
        }
    }

    /// Reloads `<vault>/.stratomicon/config.nom` from disk after an external edit (`vault_watcher`)
    /// and returns changed `(SettingsScope, keys)` pairs when effective values changed.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open.
    pub(crate) fn reload_vault_shared_from_disk(
        &mut self,
    ) -> Result<Vec<(SettingsScope, Vec<String>)>, CoreError> {
        if self.vault_shared_path.is_none() {
            return Err(CoreError::VaultNotOpen);
        }
        let previous_effective = self.effective.clone();
        self.vault_shared = None;
        self.vault_shared_warning = self.load_attached_vault_shared();
        self.recompute_effective();
        Ok(diff_documents(&previous_effective, &self.effective))
    }

    /// Updates attached paths when a parent vault directory moved or renamed on disk.
    pub(crate) fn remap_path_prefix(&mut self, old_prefix: &Path, new_prefix: &Path) {
        let ignore_case = cfg!(windows);
        remap_optional_path(&mut self.device_path, old_prefix, new_prefix, ignore_case);
        remap_optional_path(
            &mut self.vault_local_path,
            old_prefix,
            new_prefix,
            ignore_case,
        );
        remap_optional_path(
            &mut self.vault_shared_path,
            old_prefix,
            new_prefix,
            ignore_case,
        );
    }

    /// Removes one key from `(scope, bucket)` atomically, persisting to disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open (for vault buckets), validation, or I/O fails.
    pub(crate) fn remove_key(
        &mut self,
        scope: &SettingsScope,
        key: &str,
        bucket: SettingsBucket,
        now: NomUtcTimestamp,
    ) -> Result<bool, CoreError> {
        match bucket {
            SettingsBucket::Device => {
                let mut candidate = self.device.clone();
                let removed = candidate.remove_key(scope, key, now)?;
                if !removed {
                    return Ok(false);
                }
                self.commit_device(candidate)?;
                Ok(true)
            }
            SettingsBucket::VaultLocal => {
                if self.vault_local_id.is_none() {
                    return Err(CoreError::VaultNotOpen);
                }
                let Some(mut candidate) = self.vault_local.clone() else {
                    return Ok(false);
                };
                let removed = candidate.remove_key(scope, key, now)?;
                if !removed {
                    return Ok(false);
                }
                self.commit_vault_local(candidate)?;
                Ok(true)
            }
            SettingsBucket::VaultShared => {
                if self.vault_shared_path.is_none() {
                    return Err(CoreError::VaultNotOpen);
                }
                let Some(mut candidate) = self.vault_shared.clone() else {
                    return Ok(false);
                };
                let removed = candidate.remove_key(scope, key, now)?;
                if !removed {
                    return Ok(false);
                }
                self.commit_vault_shared(candidate)?;
                Ok(true)
            }
        }
    }

    /// Clears all keys in `(scope, bucket)` atomically, returning the removed key names.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on missing open vault, invalid scope, or I/O failure.
    pub(crate) fn reset_scope(
        &mut self,
        scope: &SettingsScope,
        bucket: SettingsBucket,
        now: NomUtcTimestamp,
    ) -> Result<Vec<String>, CoreError> {
        match bucket {
            SettingsBucket::Device => {
                let mut candidate = self.device.clone();
                let removed = candidate.reset_scope(scope, now)?;
                if removed.is_empty() {
                    return Ok(removed);
                }
                self.commit_device(candidate)?;
                Ok(removed)
            }
            SettingsBucket::VaultLocal => {
                if self.vault_local_id.is_none() {
                    return Err(CoreError::VaultNotOpen);
                }
                let Some(mut candidate) = self.vault_local.clone() else {
                    return Ok(Vec::new());
                };
                let removed = candidate.reset_scope(scope, now)?;
                if removed.is_empty() {
                    return Ok(removed);
                }
                self.commit_vault_local(candidate)?;
                Ok(removed)
            }
            SettingsBucket::VaultShared => {
                if self.vault_shared_path.is_none() {
                    return Err(CoreError::VaultNotOpen);
                }
                let Some(mut candidate) = self.vault_shared.clone() else {
                    return Ok(Vec::new());
                };
                let removed = candidate.reset_scope(scope, now)?;
                if removed.is_empty() {
                    return Ok(removed);
                }
                self.commit_vault_shared(candidate)?;
                Ok(removed)
            }
        }
    }

    /// Applies a batch of set (`Some`) and remove (`None`) mutations atomically to `(scope, bucket)`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, quotas, bounds, vault state, or I/O fails, leaving
    /// prior in-memory and on-disk state completely unchanged.
    pub(crate) fn set_batch(
        &mut self,
        scope: &SettingsScope,
        entries: &[(String, Option<SettingsValue>)],
        bucket: SettingsBucket,
        is_external_plugin: bool,
        now: NomUtcTimestamp,
    ) -> Result<Vec<String>, CoreError> {
        if entries.is_empty() {
            return Ok(Vec::new());
        }
        let changed_keys: Vec<String> = entries.iter().map(|(key, _)| key.clone()).collect();
        match bucket {
            SettingsBucket::Device => {
                let mut candidate = self.device.clone();
                for (key, value_opt) in entries {
                    match value_opt {
                        Some(value) => candidate.set_key(scope, key, value.clone(), now)?,
                        None => {
                            let _ = candidate.remove_key(scope, key, now)?;
                        }
                    }
                }
                if is_external_plugin {
                    if let SettingsScope::Plugin(plugin_id) = scope {
                        candidate.enforce_external_plugin_quota(plugin_id)?;
                    }
                }
                self.commit_device(candidate)?;
                Ok(changed_keys)
            }
            SettingsBucket::VaultLocal => {
                let Some(vault_id) = self.vault_local_id.as_deref() else {
                    return Err(CoreError::VaultNotOpen);
                };
                let mut candidate = match self.vault_local.clone() {
                    Some(existing) => existing,
                    None => StoredJsonSettings::new_vault_local(vault_id, now)?,
                };
                for (key, value_opt) in entries {
                    match value_opt {
                        Some(value) => candidate.set_key(scope, key, value.clone(), now)?,
                        None => {
                            let _ = candidate.remove_key(scope, key, now)?;
                        }
                    }
                }
                if is_external_plugin {
                    if let SettingsScope::Plugin(plugin_id) = scope {
                        candidate.enforce_external_plugin_quota(plugin_id)?;
                    }
                }
                self.commit_vault_local(candidate)?;
                Ok(changed_keys)
            }
            SettingsBucket::VaultShared => {
                if self.vault_shared_path.is_none() {
                    return Err(CoreError::VaultNotOpen);
                }
                let mut candidate = match self.vault_shared.clone() {
                    Some(existing) => existing,
                    None => StoredNomSettings::new_minimal(now),
                };
                for (key, value_opt) in entries {
                    match value_opt {
                        Some(value) => candidate.set_key(scope, key, value.clone(), now)?,
                        None => {
                            let _ = candidate.remove_key(scope, key, now)?;
                        }
                    }
                }
                candidate.enforce_scope_quota(scope, is_external_plugin)?;
                self.commit_vault_shared(candidate)?;
                Ok(changed_keys)
            }
        }
    }

    /// Produces a complete multi-tier [`SettingsSnapshot`].
    #[must_use]
    pub(crate) fn snapshot(&self) -> SettingsSnapshot {
        SettingsSnapshot {
            device_path: self
                .device_path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            effective: self.effective.clone(),
            vault_local_path: self
                .vault_local_path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            vault_shared_path: self
                .vault_shared_path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            vault_shared_warning: self.vault_shared_warning.map(str::to_owned),
        }
    }

    /// Returns the attached `vault_local` vault identifier when a vault is open.
    #[must_use]
    pub(crate) fn vault_local_id(&self) -> Option<&str> {
        self.vault_local_id.as_deref()
    }

    /// Resolves `<app_local_data_dir>/vaults/<vault_id>/settings.json` when `device_path` is attached.
    #[must_use]
    pub(crate) fn resolve_vault_local_settings_path(&self, vault_id: &str) -> Option<PathBuf> {
        self.device_path
            .as_deref()
            .and_then(Path::parent)
            .map(|root| {
                root.join("vaults")
                    .join(vault_id)
                    .join(LOCAL_SETTINGS_FILE_NAME)
            })
    }

    /// Resolves `<vault_root>/.stratomicon/config.nom` for an open vault directory.
    #[must_use]
    pub(crate) fn resolve_vault_shared_settings_path(vault_root: &Path) -> PathBuf {
        vault_root
            .join(".stratomicon")
            .join(VAULT_SHARED_SETTINGS_FILE_NAME)
    }

    /// Atomically commits `candidate` into `device` `settings.json` (when attached) and refreshes cache.
    fn commit_device(&mut self, candidate: StoredJsonSettings) -> Result<(), CoreError> {
        let canonical = candidate.to_bounded_json()?;
        if let Some(path) = self.device_path.as_deref() {
            write_regular_file_checked(path, &canonical)?;
        }
        self.device = candidate;
        self.recompute_effective();
        Ok(())
    }

    /// Atomically commits `candidate` into `vault_local` `settings.json` (deleting when empty).
    fn commit_vault_local(&mut self, candidate: StoredJsonSettings) -> Result<(), CoreError> {
        if candidate.is_empty() {
            if let Some(path) = self.vault_local_path.as_deref() {
                delete_regular_file_checked(path)?;
            }
            self.vault_local = None;
            self.recompute_effective();
            return Ok(());
        }
        let canonical = candidate.to_bounded_json()?;
        if let Some(path) = self.vault_local_path.as_deref() {
            write_regular_file_checked(path, &canonical)?;
        }
        self.vault_local = Some(candidate);
        self.recompute_effective();
        Ok(())
    }

    /// Atomically commits `candidate` into `<vault>/.stratomicon/config.nom` (deleting when empty)
    /// and refreshes cache.
    fn commit_vault_shared(&mut self, candidate: StoredNomSettings) -> Result<(), CoreError> {
        if candidate.is_empty() {
            if let Some(path) = self.vault_shared_path.as_deref() {
                delete_regular_file_checked(path)?;
            }
            self.vault_shared = None;
            self.vault_shared_warning = None;
            self.recompute_effective();
            return Ok(());
        }
        let canonical = candidate.to_canonical_nom()?;
        if let Some(path) = self.vault_shared_path.as_deref() {
            write_regular_file_checked(path, &canonical)?;
        }
        self.vault_shared = Some(candidate);
        self.vault_shared_warning = None;
        self.recompute_effective();
        Ok(())
    }

    /// Loads `vault_local` JSON from disk, deleting and resetting corrupt regular files cleanly.
    fn load_attached_vault_local(&mut self) -> Option<&'static str> {
        let disk_path = self.vault_local_path.as_deref()?;
        let vault_id = self.vault_local_id.as_deref()?;
        if ensure_parent_dirs_safe(disk_path).is_err() {
            return Some("vault_local_read_failed");
        }
        match read_regular_file_bounded_bytes(
            disk_path,
            MAX_LOCAL_SETTINGS_FILE_BYTES,
            |length, max_length| CoreError::ConfigFileTooLarge { length, max_length },
        ) {
            Ok(bytes) => {
                if let Ok(parsed) = StoredJsonSettings::parse_bytes(
                    &bytes,
                    SettingsBucket::VaultLocal,
                    Some(vault_id),
                ) {
                    self.vault_local = Some(parsed);
                    None
                } else {
                    let _ = delete_regular_file_checked(disk_path);
                    Some("invalid_vault_local_settings")
                }
            }
            Err(CoreError::ConfigFileTooLarge { .. }) => {
                let _ = delete_regular_file_checked(disk_path);
                Some("invalid_vault_local_settings")
            }
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => None,
            Err(_) => Some("vault_local_read_failed"),
        }
    }

    /// Loads `vault_shared` `.nom` from disk fault-tolerantly WITHOUT deleting corrupt user files.
    fn load_attached_vault_shared(&mut self) -> Option<&'static str> {
        let disk_path = self.vault_shared_path.as_deref()?;
        if ensure_parent_dirs_safe(disk_path).is_err() {
            return Some("vault_shared_read_failed");
        }
        match read_regular_file_bounded_bytes(
            disk_path,
            MAX_SYNCED_SETTINGS_FILE_BYTES,
            |length, max_length| CoreError::ConfigFileTooLarge { length, max_length },
        ) {
            Ok(bytes) => match StoredNomSettings::parse_bytes(&bytes) {
                Ok(parsed) => {
                    self.vault_shared = Some(parsed.strip_disallowed_scopes());
                    None
                }
                Err(_) => Some("invalid_vault_shared_settings"),
            },
            Err(CoreError::ConfigFileTooLarge { .. }) => Some("vault_shared_too_large"),
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => None,
            Err(_) => Some("vault_shared_read_failed"),
        }
    }

    /// Rebuilds the cached effective [`SettingsDocument`] and publishes `McpEnabledGate`.
    fn recompute_effective(&mut self) {
        self.effective = resolve_effective_document(
            &self.device,
            self.vault_shared.as_ref(),
            self.vault_local.as_ref(),
        );
        let mcp_enabled = self
            .effective
            .get_global_bool("server", "mcp_enabled")
            .unwrap_or(true);
        self.mcp_enabled_gate.set_enabled(mcp_enabled);
    }
}

/// Applies a targeted `vault_local` plugin-policy revocation when an overriding grant exists,
/// returning `Ok(Some(updated))` only when `vault_local` actually changed.
fn apply_vault_local_policy_revocation(
    mut local: StoredJsonSettings,
    revocation: VaultLocalPluginPolicyRevocation<'_>,
    now: NomUtcTimestamp,
) -> Result<Option<StoredJsonSettings>, CoreError> {
    let plugins_scope = SettingsScope::Global("plugins".to_owned());
    let mut changed = false;
    match revocation {
        VaultLocalPluginPolicyRevocation::AllowExternal => {
            if matches!(
                local.read_scope(&plugins_scope).get("allow_external"),
                Some(SettingsValue::Bool(true))
            ) {
                changed = local.remove_key(&plugins_scope, "allow_external", now)?;
            }
        }
        VaultLocalPluginPolicyRevocation::PluginEnabled { plugin_id } => {
            let mut policies =
                decode_plugin_policies_map(local.read_scope(&plugins_scope).get("policies"));
            if let Some(entry) = policies.get_mut(plugin_id) {
                if entry.enabled == Some(true) {
                    entry.enabled = None;
                    changed = true;
                }
            }
            if changed {
                write_local_policies_back(&mut local, &plugins_scope, &policies, now)?;
            }
        }
        VaultLocalPluginPolicyRevocation::WasmApproval { plugin_id } => {
            let mut policies =
                decode_plugin_policies_map(local.read_scope(&plugins_scope).get("policies"));
            if let Some(entry) = policies.get_mut(plugin_id) {
                if entry.wasm_approved {
                    entry.wasm_approved = false;
                    entry.wasm_approved_present = false;
                    entry.wasm_sha256 = None;
                    entry.wasm_approved_at = None;
                    changed = true;
                }
            }
            if changed {
                write_local_policies_back(&mut local, &plugins_scope, &policies, now)?;
            }
        }
        VaultLocalPluginPolicyRevocation::HostPermissions { plugin_id } => {
            let mut policies =
                decode_plugin_policies_map(local.read_scope(&plugins_scope).get("policies"));
            if let Some(entry) = policies.get_mut(plugin_id) {
                if entry.approved_permissions_present || !entry.approved_permissions.is_empty() {
                    entry.approved_permissions.clear();
                    entry.approved_permissions_present = false;
                    entry.permissions_sha256 = None;
                    entry.permissions_approved_at = None;
                    changed = true;
                }
            }
            if changed {
                write_local_policies_back(&mut local, &plugins_scope, &policies, now)?;
            }
        }
    }
    Ok(changed.then_some(local))
}

/// Persists updated `vault_local` `global:plugins.policies` entries (pruning empty entries).
fn write_local_policies_back(
    local: &mut StoredJsonSettings,
    plugins_scope: &SettingsScope,
    policies: &BTreeMap<String, StoredPluginPolicy>,
    now: NomUtcTimestamp,
) -> Result<(), CoreError> {
    match encode_plugin_policies_map(policies) {
        Some(encoded) => local.set_key(plugins_scope, "policies", encoded, now),
        None => local.remove_key(plugins_scope, "policies", now).map(|_| ()),
    }
}

/// Safely deletes one regular non-symlink settings file when present (refusing symlinks/dirs).
pub(crate) fn delete_regular_file_checked(path: &Path) -> Result<bool, CoreError> {
    ensure_parent_dirs_safe(path)?;
    let metadata = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    fs::remove_file(path)?;
    Ok(true)
}

/// Computes deterministic `(SettingsScope, changed_keys)` differences between two resolved documents.
#[must_use]
fn diff_documents(
    before: &SettingsDocument,
    after: &SettingsDocument,
) -> Vec<(SettingsScope, Vec<String>)> {
    let mut all_scopes: BTreeSet<&SettingsScope> = BTreeSet::new();
    all_scopes.extend(before.scopes().keys());
    all_scopes.extend(after.scopes().keys());

    let mut diffs = Vec::new();
    for scope in all_scopes {
        let before_map = before.scopes().get(scope);
        let after_map = after.scopes().get(scope);
        if before_map == after_map {
            continue;
        }
        let mut keys: BTreeSet<&str> = BTreeSet::new();
        if let Some(map) = before_map {
            keys.extend(map.keys().map(String::as_str));
        }
        if let Some(map) = after_map {
            keys.extend(map.keys().map(String::as_str));
        }
        let mut changed = Vec::new();
        for key in keys {
            let old_val = before_map.and_then(|map| map.get(key));
            let new_val = after_map.and_then(|map| map.get(key));
            if old_val != new_val {
                changed.push(key.to_owned());
            }
        }
        if !changed.is_empty() {
            diffs.push((scope.clone(), changed));
        }
    }
    diffs
}

/// Verifies immediate parent directories (`<vault_id>`, `vaults`, `.stratomicon`) are non-symlinks.
fn ensure_parent_dirs_safe(path: &Path) -> Result<(), CoreError> {
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    if let Some(grandparent) = parent.parent() {
        let parent_name = parent.file_name().and_then(|name| name.to_str());
        let grandparent_name = grandparent.file_name().and_then(|name| name.to_str());
        if grandparent_name == Some("vaults") || parent_name == Some(".stratomicon") {
            ensure_dir_not_symlinked(
                grandparent,
                "Settings parent directory must not be a symbolic link.",
            )?;
        }
    }
    ensure_dir_not_symlinked(parent, "Settings directory must not be a symbolic link.")
}

/// Remaps an optional stored path when a parent vault directory moves or renames.
fn remap_optional_path(
    slot: &mut Option<PathBuf>,
    old_prefix: &Path,
    new_prefix: &Path,
    ignore_ascii_case: bool,
) {
    if let Some(current) = slot.as_deref() {
        if let Some(suffix) = strip_path_prefix_with_case(current, old_prefix, ignore_ascii_case) {
            *slot = Some(new_prefix.join(suffix));
        }
    }
}

/// Resolves the effective [`SettingsDocument`] in precedence order:
/// `built-in defaults < device < vault_shared (security-filtered) < vault_local`.
#[must_use]
fn resolve_effective_document(
    device: &StoredJsonSettings,
    vault_shared: Option<&StoredNomSettings>,
    vault_local: Option<&StoredJsonSettings>,
) -> SettingsDocument {
    let mut document = SettingsDocument::from_scopes(default_global_document());
    device.apply_overlay(&mut document);
    if let Some(shared) = vault_shared {
        shared.apply_overlay(&mut document);
    }
    if let Some(local) = vault_local {
        local.apply_overlay(&mut document);
    }
    document
}

/// Validates that a caller-supplied settings path is non-empty, NUL-free, and traversal-free.
fn validate_settings_file_path(path: &Path) -> Result<(), CoreError> {
    let raw = path.as_os_str().to_string_lossy();
    if raw.is_empty() || raw.contains('\0') {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    for component in path.components() {
        if matches!(component, Component::ParentDir) {
            return Err(CoreError::InvalidVaultPathSegment);
        }
    }
    Ok(())
}

/// Verifies that live on-disk `<vault>/.stratomicon/config.nom` matches `expected_revision` (OCC).
fn verify_vault_shared_occ(
    disk_path: &Path,
    expected_revision: Option<&Revision>,
) -> Result<(), CoreError> {
    let Some(expected) = expected_revision else {
        return Ok(());
    };
    let live_revision = match read_regular_file_bounded_bytes(
        disk_path,
        MAX_SYNCED_SETTINGS_FILE_BYTES,
        |length, max_length| CoreError::ConfigFileTooLarge { length, max_length },
    ) {
        Ok(bytes) => Some(Revision::from_bytes(&bytes)),
        Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    if live_revision.as_ref() != Some(expected) {
        return Err(CoreError::RevisionConflict {
            current_revision: live_revision.map(Revision::into_string),
            expected_revision: expected.as_str().to_owned(),
            target: ".stratomicon/config.nom".to_owned(),
        });
    }
    Ok(())
}

/// Verifies non-symlink parent and target before atomic UTF-8 write so POSIX `rename` never
/// silently replaces an existing symlink inode.
fn write_regular_file_checked(path: &Path, content: &str) -> Result<(), CoreError> {
    ensure_parent_dirs_safe(path)?;
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                return Err(CoreError::InvalidVaultPathSegment);
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(CoreError::Io(error)),
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    write_utf8_atomically(
        path,
        ".stratomicon-settings-",
        ".tmp",
        content,
        true,
        CoreError::InvalidVaultPathSegment,
    )
}
