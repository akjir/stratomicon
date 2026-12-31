// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Symlink-safe, atomic three-tier persistence engine ([`SettingsStore`]) coordinating:
//! - `device`: `<app_local_data_dir>/settings.json` (JSON, never synced)
//! - `vault_local`: `<app_local_data_dir>/vaults/<vault_id>/settings.json` (JSON, never synced)
//! - `vault_shared`: `<vault>/.stratomicon/settings.nom` and
//!   `<vault>/.stratomicon/settings/plugins/<plugin_id>.nom` (`NOM Base 1.0.0`, synced via `WebDAV`)

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path, PathBuf};

use stratomicon_library::NomUtcTimestamp;

use crate::error::CoreError;
use crate::fs_util::{
    ensure_dir_not_symlinked, ensure_vault_state_dir_safe, is_symlink_or_reparse_point,
    read_regular_file_bounded_bytes, strip_path_prefix_with_case, write_utf8_atomically_checked,
};
use crate::revision::Revision;
use crate::runtime::INTERNAL_METADATA_DIRECTORY;
use crate::storage::layout::StorageLayout;
use crate::sync::remote::{
    shared_plugin_settings_remote_path, shared_settings_plugin_id_from_remote_path,
    SHARED_VAULT_SETTINGS_REMOTE_PATH,
};

use super::domains::{
    decode_plugin_policies_map, decode_vault_entries, encode_plugin_policies_map,
    encode_vault_entries_batch, merge_effective_plugin_policies,
};
use super::json_codec::StoredJsonSettings;
use super::nom_codec::{StoredNomSettings, VaultSharedFileTarget};
use super::registry::{default_global_document, ribbon_order_entry_plugin_id};
use super::types::{
    is_valid_plugin_scope_name, McpEnabledGate, SettingsBucket, SettingsDocument, SettingsReadView,
    SettingsScope, SettingsSnapshot, SettingsValue, StoredPluginPolicy, StoredVaultRecord,
    VaultLocalPluginPolicyRevocation, MAX_LOCAL_SETTINGS_FILE_BYTES, MAX_SETTINGS_SCOPES,
    MAX_SYNCED_SETTINGS_FILE_BYTES, VAULT_SHARED_PLUGIN_SETTINGS_SUBDIRECTORY,
    VAULT_SHARED_SETTINGS_SUBDIRECTORY,
};

/// Maximum directory entries inspected inside `<vault>/.stratomicon/settings/plugins/` per scan.
const MAX_VAULT_SHARED_PLUGIN_DIR_ENTRIES_SCANNED: usize = MAX_SETTINGS_SCOPES * 16;

/// Result returned when applying synced `vault_shared` bytes to disk and in-memory state.
pub(crate) struct AppliedVaultSharedResult {
    /// Changed `(scope, keys)` pairs between the prior and updated effective documents.
    pub(crate) diffs: Vec<(SettingsScope, Vec<String>)>,
    /// Canonical SHA-256 revision of the committed shared settings bytes.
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
    vault_shared_global: Option<StoredNomSettings>,
    vault_shared_global_warning: Option<&'static str>,
    vault_shared_plugin_warnings: BTreeMap<String, &'static str>,
    vault_shared_plugins: BTreeMap<String, StoredNomSettings>,
    vault_shared_plugins_dir_warning: Option<&'static str>,
    vault_shared_root: Option<PathBuf>,
}

impl SettingsStore {
    /// Creates an in-memory [`SettingsStore`] initialized with built-in defaults and no disk paths.
    #[must_use]
    pub(crate) fn new(now: NomUtcTimestamp) -> Self {
        let device = StoredJsonSettings::new_device(now);
        let empty_plugins = BTreeMap::new();
        let effective = resolve_effective_document(&device, None, &empty_plugins, None);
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
            vault_shared_global: None,
            vault_shared_global_warning: None,
            vault_shared_plugin_warnings: BTreeMap::new(),
            vault_shared_plugins: empty_plugins,
            vault_shared_plugins_dir_warning: None,
            vault_shared_root: None,
        }
    }

    /// Attaches active vault overlays (`vault_local` JSON and multi-file `vault_shared` `.nom`)
    /// fault-tolerantly:
    /// - Corrupt/oversized regular `vault_local` `settings.json` is deleted and reset to empty.
    /// - Corrupt/oversized `vault_shared` `.stratomicon/settings.nom` or
    ///   `.stratomicon/settings/plugins/<plugin_id>.nom` fails closed read-only WITHOUT deleting
    ///   the user's synced vault files, returning a diagnostic reason code.
    pub(crate) fn attach_vault(
        &mut self,
        vault_id: Option<&str>,
        vault_local_path: Option<PathBuf>,
        vault_shared_root: Option<PathBuf>,
    ) -> (Option<&'static str>, Option<&'static str>) {
        self.vault_local_id = vault_id.map(str::to_owned);
        self.vault_local_path = vault_local_path;
        self.vault_local = None;
        self.vault_shared_root = vault_shared_root;
        self.vault_shared_global = None;
        self.vault_shared_global_warning = None;
        self.vault_shared_plugins.clear();
        self.vault_shared_plugin_warnings.clear();
        self.vault_shared_plugins_dir_warning = None;

        let local_warning = self.load_attached_vault_local();
        self.load_attached_vault_shared();
        self.recompute_effective();
        let combined_shared_warning = self.first_vault_shared_warning();
        (local_warning, combined_shared_warning)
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
        self.vault_shared_root = None;
        self.vault_shared_global = None;
        self.vault_shared_global_warning = None;
        self.vault_shared_plugins.clear();
        self.vault_shared_plugin_warnings.clear();
        self.vault_shared_plugins_dir_warning = None;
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
        let empty_plugins = BTreeMap::new();
        resolve_effective_document(&self.device, None, &empty_plugins, None)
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

    /// Lists all allowlisted local `vault_shared` remote paths currently present on disk
    /// (`.stratomicon/settings.nom` and `.stratomicon/settings/plugins/<plugin_id>.nom`),
    /// refusing symlinked directories and capping discovery to [`MAX_SETTINGS_SCOPES`] plugins.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open, or [`CoreError`] on symlink or I/O errors.
    pub(crate) fn list_local_vault_shared_remote_paths(
        &self,
    ) -> Result<BTreeSet<String>, CoreError> {
        let Some(vault_root) = self.vault_shared_root.as_deref() else {
            return Err(CoreError::VaultNotOpen);
        };
        let mut paths = BTreeSet::new();
        let global_path = StorageLayout::vault_shared_settings_path(vault_root);
        ensure_parent_dirs_safe(&global_path)?;
        match fs::symlink_metadata(&global_path) {
            Ok(meta) => {
                if !is_symlink_or_reparse_point(&meta) && meta.file_type().is_file() {
                    paths.insert(SHARED_VAULT_SETTINGS_REMOTE_PATH.to_owned());
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(CoreError::Io(error)),
        }

        let plugins_dir = StorageLayout::vault_shared_plugin_settings_dir(vault_root);
        ensure_shared_plugins_dir_chain_safe(&plugins_dir)?;
        let entries = match fs::read_dir(&plugins_dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(paths),
            Err(error) => return Err(CoreError::Io(error)),
        };
        let mut plugin_ids: BTreeSet<String> = BTreeSet::new();
        for entry in entries
            .take(MAX_VAULT_SHARED_PLUGIN_DIR_ENTRIES_SCANNED)
            .flatten()
        {
            let file_name = entry.file_name();
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            let Some(plugin_id) = name_str.strip_suffix(".nom") else {
                continue;
            };
            if !is_valid_plugin_scope_name(plugin_id) {
                continue;
            }
            if plugin_ids.len() >= MAX_SETTINGS_SCOPES
                && plugin_ids
                    .last()
                    .is_some_and(|last| plugin_id >= last.as_str())
            {
                continue;
            }
            let Ok(meta) = fs::symlink_metadata(entry.path()) else {
                continue;
            };
            if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() {
                continue;
            }
            plugin_ids.insert(plugin_id.to_owned());
            if plugin_ids.len() > MAX_SETTINGS_SCOPES {
                let _ = plugin_ids.pop_last();
            }
        }
        for plugin_id in plugin_ids {
            paths.insert(shared_plugin_settings_remote_path(&plugin_id));
        }
        Ok(paths)
    }

    /// Reads raw UTF-8 bytes of one allowlisted `vault_shared` file (`.stratomicon/settings.nom`
    /// or `.stratomicon/settings/plugins/<plugin_id>.nom`) safely for Phase 0 sync, returning
    /// `Ok(None)` when absent and refusing symlinks or oversized payloads.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the remote path is invalid, the path is a
    /// symlink, size exceeds bounds, or I/O fails.
    pub(crate) fn read_vault_shared_file_bytes(
        &self,
        remote_path: &str,
    ) -> Result<Option<Vec<u8>>, CoreError> {
        let (disk_path, _) = self.resolve_shared_remote_disk_path(remote_path)?;
        ensure_parent_dirs_safe(&disk_path)?;
        match read_regular_file_bounded_bytes(
            &disk_path,
            MAX_SYNCED_SETTINGS_FILE_BYTES,
            |length, max_length| CoreError::ConfigFileTooLarge { length, max_length },
        ) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Applies reconciled/pulled `vault_shared` bytes to one allowlisted shared settings file
    /// with optional OCC verification, security-stripping disallowed scopes before writing.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::RevisionConflict`], validation, or I/O errors.
    pub(crate) fn apply_synced_vault_shared_file_bytes(
        &mut self,
        remote_path: &str,
        bytes: &[u8],
        expected_local_revision: Option<&Revision>,
    ) -> Result<AppliedVaultSharedResult, CoreError> {
        let (disk_path, plugin_id_opt) = self.resolve_shared_remote_disk_path(remote_path)?;
        let target = match plugin_id_opt.as_deref() {
            Some(plugin_id) => VaultSharedFileTarget::Plugin(plugin_id),
            None => VaultSharedFileTarget::Global,
        };
        ensure_parent_dirs_safe(&disk_path)?;
        verify_vault_shared_occ(&disk_path, remote_path, expected_local_revision)?;
        let parsed =
            StoredNomSettings::parse_bytes_for(bytes, target)?.strip_disallowed_scopes_for(target);
        let canonical = parsed.to_canonical_nom_for(target)?;
        let committed_revision = Revision::from_bytes(canonical.as_bytes());
        write_regular_file_checked(&disk_path, &canonical)?;

        let previous_effective = self.effective.clone();
        if let Some(plugin_id) = plugin_id_opt {
            self.vault_shared_plugin_warnings.remove(&plugin_id);
            self.vault_shared_plugins.insert(plugin_id, parsed);
        } else {
            self.vault_shared_global = Some(parsed);
            self.vault_shared_global_warning = None;
        }
        self.recompute_effective();
        let diffs = diff_documents(&previous_effective, &self.effective);
        Ok(AppliedVaultSharedResult {
            diffs,
            revision: committed_revision,
        })
    }

    /// Deletes one allowlisted `vault_shared` file during a clean remote deletion when OCC matches,
    /// detaching that overlay and returning changed `(scope, keys)` pairs.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::RevisionConflict`], symlink, or I/O errors.
    pub(crate) fn delete_vault_shared_file_at(
        &mut self,
        remote_path: &str,
        expected_local_revision: Option<&Revision>,
    ) -> Result<Vec<(SettingsScope, Vec<String>)>, CoreError> {
        let (disk_path, plugin_id_opt) = self.resolve_shared_remote_disk_path(remote_path)?;
        ensure_parent_dirs_safe(&disk_path)?;
        verify_vault_shared_occ(&disk_path, remote_path, expected_local_revision)?;
        let _ = delete_regular_file_checked(&disk_path)?;

        let previous_effective = self.effective.clone();
        if let Some(plugin_id) = plugin_id_opt {
            self.vault_shared_plugins.remove(&plugin_id);
            self.vault_shared_plugin_warnings.remove(&plugin_id);
        } else {
            self.vault_shared_global = None;
            self.vault_shared_global_warning = None;
        }
        self.recompute_effective();
        Ok(diff_documents(&previous_effective, &self.effective))
    }

    /// Returns the active non-fatal load warning code for one allowlisted `vault_shared` path.
    #[must_use]
    pub(crate) fn vault_shared_file_warning(&self, remote_path: &str) -> Option<&'static str> {
        if remote_path == SHARED_VAULT_SETTINGS_REMOTE_PATH {
            return self.vault_shared_global_warning;
        }
        let plugin_id = shared_settings_plugin_id_from_remote_path(remote_path)?;
        self.vault_shared_plugins_dir_warning
            .or_else(|| self.vault_shared_plugin_warnings.get(plugin_id).copied())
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
            SettingsReadView::Bucket(SettingsBucket::VaultShared) => match scope {
                SettingsScope::Global(_) => self
                    .vault_shared_global
                    .as_ref()
                    .map_or_else(BTreeMap::new, |stored| stored.read_scope(scope)),
                SettingsScope::Plugin(plugin_id) => self
                    .vault_shared_plugins
                    .get(plugin_id)
                    .map_or_else(BTreeMap::new, |stored| stored.read_scope(scope)),
            },
        }
    }

    /// Reloads `<vault>/.stratomicon/settings.nom` and `<vault>/.stratomicon/settings/plugins/*.nom`
    /// from disk after an external edit (`vault_watcher`) and returns changed `(SettingsScope, keys)`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open.
    pub(crate) fn reload_vault_shared_from_disk(
        &mut self,
    ) -> Result<Vec<(SettingsScope, Vec<String>)>, CoreError> {
        if self.vault_shared_root.is_none() {
            return Err(CoreError::VaultNotOpen);
        }
        let previous_effective = self.effective.clone();
        self.vault_shared_global = None;
        self.vault_shared_global_warning = None;
        self.vault_shared_plugins.clear();
        self.vault_shared_plugin_warnings.clear();
        self.vault_shared_plugins_dir_warning = None;
        self.load_attached_vault_shared();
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
            &mut self.vault_shared_root,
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
                self.ensure_vault_shared_target_writable(scope)?;
                match scope {
                    SettingsScope::Global(_) => {
                        let Some(mut candidate) = self.vault_shared_global.clone() else {
                            return Ok(false);
                        };
                        let removed = candidate.remove_key(scope, key, now)?;
                        if !removed {
                            return Ok(false);
                        }
                        self.commit_vault_shared_global(candidate)?;
                        Ok(true)
                    }
                    SettingsScope::Plugin(plugin_id) => {
                        let Some(mut candidate) = self.vault_shared_plugins.get(plugin_id).cloned()
                        else {
                            return Ok(false);
                        };
                        let removed = candidate.remove_key(scope, key, now)?;
                        if !removed {
                            return Ok(false);
                        }
                        self.commit_vault_shared_plugin(plugin_id, candidate)?;
                        Ok(true)
                    }
                }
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
                self.ensure_vault_shared_target_writable(scope)?;
                match scope {
                    SettingsScope::Global(_) => {
                        let Some(mut candidate) = self.vault_shared_global.clone() else {
                            return Ok(Vec::new());
                        };
                        let removed = candidate.reset_scope(scope, now)?;
                        if removed.is_empty() {
                            return Ok(removed);
                        }
                        self.commit_vault_shared_global(candidate)?;
                        Ok(removed)
                    }
                    SettingsScope::Plugin(plugin_id) => {
                        let Some(mut candidate) = self.vault_shared_plugins.get(plugin_id).cloned()
                        else {
                            return Ok(Vec::new());
                        };
                        let removed = candidate.reset_scope(scope, now)?;
                        if removed.is_empty() {
                            return Ok(removed);
                        }
                        self.commit_vault_shared_plugin(plugin_id, candidate)?;
                        Ok(removed)
                    }
                }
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
                self.ensure_vault_shared_target_writable(scope)?;
                match scope {
                    SettingsScope::Global(_) => {
                        let mut candidate = match self.vault_shared_global.clone() {
                            Some(existing) => existing,
                            None => StoredNomSettings::new_minimal_global(now),
                        };
                        for (key, value_opt) in entries {
                            match value_opt {
                                Some(value) => candidate.set_key(scope, key, value.clone(), now)?,
                                None => {
                                    let _ = candidate.remove_key(scope, key, now)?;
                                }
                            }
                        }
                        candidate.enforce_scope_quota(scope, false)?;
                        self.commit_vault_shared_global(candidate)?;
                        Ok(changed_keys)
                    }
                    SettingsScope::Plugin(plugin_id) => {
                        let tracked_plugin_files = self
                            .vault_shared_plugins
                            .len()
                            .saturating_add(self.vault_shared_plugin_warnings.len());
                        if !self.vault_shared_plugins.contains_key(plugin_id)
                            && tracked_plugin_files >= MAX_SETTINGS_SCOPES
                        {
                            return Err(CoreError::ConfigMaxScopesExceeded {
                                max_scopes: MAX_SETTINGS_SCOPES,
                            });
                        }
                        let mut candidate = match self.vault_shared_plugins.get(plugin_id).cloned()
                        {
                            Some(existing) => existing,
                            None => StoredNomSettings::new_minimal_plugin(plugin_id, now),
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
                        self.commit_vault_shared_plugin(plugin_id, candidate)?;
                        Ok(changed_keys)
                    }
                }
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
            vault_shared_path: self.vault_shared_root.as_deref().map(|root| {
                StorageLayout::vault_shared_settings_path(root)
                    .to_string_lossy()
                    .into_owned()
            }),
            vault_shared_warning: self.first_vault_shared_warning().map(str::to_owned),
        }
    }

    /// Returns the attached `vault_local` vault identifier when a vault is open.
    #[must_use]
    pub(crate) fn vault_local_id(&self) -> Option<&str> {
        self.vault_local_id.as_deref()
    }

    /// Resolves `<local_app_data>/vaults/<vault_id>/settings.json` when `device_path` is attached.
    #[must_use]
    pub(crate) fn resolve_vault_local_settings_path(&self, vault_id: &str) -> Option<PathBuf> {
        self.device_path
            .as_deref()
            .and_then(Path::parent)
            .map(|root| StorageLayout::vault_local_settings_path_under(root, vault_id))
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

    /// Atomically commits `candidate` into `<vault>/.stratomicon/settings.nom` (deleting when empty)
    /// and refreshes cache.
    fn commit_vault_shared_global(
        &mut self,
        candidate: StoredNomSettings,
    ) -> Result<(), CoreError> {
        let Some(vault_root) = self.vault_shared_root.as_deref() else {
            return Err(CoreError::VaultNotOpen);
        };
        let disk_path = StorageLayout::vault_shared_settings_path(vault_root);
        if candidate.is_empty() {
            delete_regular_file_checked(&disk_path)?;
            self.vault_shared_global = None;
            self.vault_shared_global_warning = None;
            self.recompute_effective();
            return Ok(());
        }
        let canonical = candidate.to_canonical_nom_for(VaultSharedFileTarget::Global)?;
        write_regular_file_checked(&disk_path, &canonical)?;
        self.vault_shared_global = Some(candidate);
        self.vault_shared_global_warning = None;
        self.recompute_effective();
        Ok(())
    }

    /// Atomically commits `candidate` into `<vault>/.stratomicon/settings/plugins/<plugin_id>.nom`
    /// (deleting when empty) and refreshes cache.
    fn commit_vault_shared_plugin(
        &mut self,
        plugin_id: &str,
        candidate: StoredNomSettings,
    ) -> Result<(), CoreError> {
        let Some(vault_root) = self.vault_shared_root.as_deref() else {
            return Err(CoreError::VaultNotOpen);
        };
        let disk_path = StorageLayout::vault_shared_plugin_settings_path(vault_root, plugin_id);
        if candidate.is_empty() {
            delete_regular_file_checked(&disk_path)?;
            self.vault_shared_plugins.remove(plugin_id);
            self.vault_shared_plugin_warnings.remove(plugin_id);
            self.recompute_effective();
            return Ok(());
        }
        let target = VaultSharedFileTarget::Plugin(plugin_id);
        let canonical = candidate.to_canonical_nom_for(target)?;
        write_regular_file_checked(&disk_path, &canonical)?;
        self.vault_shared_plugins
            .insert(plugin_id.to_owned(), candidate);
        self.vault_shared_plugin_warnings.remove(plugin_id);
        self.recompute_effective();
        Ok(())
    }

    /// Fails closed read-only when the target `vault_shared` file has an active load warning or
    /// exists unparsed on disk while its in-memory slot is empty, preventing overwrite or deletion
    /// of corrupt or unreadable synced user settings.
    fn ensure_vault_shared_target_writable(&self, scope: &SettingsScope) -> Result<(), CoreError> {
        let Some(vault_root) = self.vault_shared_root.as_deref() else {
            return Err(CoreError::VaultNotOpen);
        };
        match scope {
            SettingsScope::Global(_) => {
                if self.vault_shared_global_warning.is_some() {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
                if self.vault_shared_global.is_none() {
                    let disk_path = StorageLayout::vault_shared_settings_path(vault_root);
                    match fs::symlink_metadata(&disk_path) {
                        Err(error) if error.kind() == ErrorKind::NotFound => {}
                        Ok(_) | Err(_) => return Err(CoreError::ConfigInvalidValue { line: 1 }),
                    }
                }
                Ok(())
            }
            SettingsScope::Plugin(plugin_id) => {
                if self.vault_shared_plugins_dir_warning.is_some()
                    || self.vault_shared_plugin_warnings.contains_key(plugin_id)
                {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
                if !self.vault_shared_plugins.contains_key(plugin_id) {
                    let disk_path =
                        StorageLayout::vault_shared_plugin_settings_path(vault_root, plugin_id);
                    match fs::symlink_metadata(&disk_path) {
                        Err(error) if error.kind() == ErrorKind::NotFound => {}
                        Ok(_) | Err(_) => return Err(CoreError::ConfigInvalidValue { line: 1 }),
                    }
                }
                Ok(())
            }
        }
    }

    /// Returns the global `vault_shared` warning, plugins directory warning, or first per-plugin
    /// load warning if any.
    #[must_use]
    fn first_vault_shared_warning(&self) -> Option<&'static str> {
        self.vault_shared_global_warning
            .or(self.vault_shared_plugins_dir_warning)
            .or_else(|| self.vault_shared_plugin_warnings.values().next().copied())
    }

    /// Maps an allowlisted Phase 0 remote path to `(disk_path, optional_plugin_id)`.
    fn resolve_shared_remote_disk_path(
        &self,
        remote_path: &str,
    ) -> Result<(PathBuf, Option<String>), CoreError> {
        let Some(vault_root) = self.vault_shared_root.as_deref() else {
            return Err(CoreError::VaultNotOpen);
        };
        if remote_path == SHARED_VAULT_SETTINGS_REMOTE_PATH {
            return Ok((StorageLayout::vault_shared_settings_path(vault_root), None));
        }
        if let Some(plugin_id) = shared_settings_plugin_id_from_remote_path(remote_path) {
            return Ok((
                StorageLayout::vault_shared_plugin_settings_path(vault_root, plugin_id),
                Some(plugin_id.to_owned()),
            ));
        }
        Err(CoreError::InvalidVaultPathSegment)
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

    /// Loads `vault_shared` global `settings.nom` and per-plugin `settings/plugins/<id>.nom`
    /// fault-tolerantly WITHOUT deleting corrupt user files, keeping global and plugins-dir
    /// warning attribution strictly separated.
    fn load_attached_vault_shared(&mut self) {
        let Some(vault_root) = self.vault_shared_root.clone() else {
            return;
        };
        let global_path = StorageLayout::vault_shared_settings_path(&vault_root);
        self.vault_shared_global_warning = if ensure_parent_dirs_safe(&global_path).is_err() {
            Some("vault_shared_read_failed")
        } else {
            match read_regular_file_bounded_bytes(
                &global_path,
                MAX_SYNCED_SETTINGS_FILE_BYTES,
                |length, max_length| CoreError::ConfigFileTooLarge { length, max_length },
            ) {
                Ok(bytes) => {
                    match StoredNomSettings::parse_bytes_for(&bytes, VaultSharedFileTarget::Global)
                    {
                        Ok(parsed) => {
                            self.vault_shared_global = Some(
                                parsed.strip_disallowed_scopes_for(VaultSharedFileTarget::Global),
                            );
                            None
                        }
                        Err(_) => Some("invalid_vault_shared_settings"),
                    }
                }
                Err(CoreError::ConfigFileTooLarge { .. }) => Some("vault_shared_too_large"),
                Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => None,
                Err(_) => Some("vault_shared_read_failed"),
            }
        };

        self.vault_shared_plugins_dir_warning =
            self.load_attached_vault_shared_plugins(&vault_root);
    }

    /// Loads per-plugin `<vault>/.stratomicon/settings/plugins/<plugin_id>.nom` files cleanly
    /// without letting one corrupt plugin file block global settings or sibling plugins.
    fn load_attached_vault_shared_plugins(&mut self, vault_root: &Path) -> Option<&'static str> {
        let plugins_dir = StorageLayout::vault_shared_plugin_settings_dir(vault_root);
        if ensure_shared_plugins_dir_chain_safe(&plugins_dir).is_err() {
            return Some("vault_shared_read_failed");
        }
        let entries = match fs::read_dir(&plugins_dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => return None,
            Err(_) => return Some("vault_shared_read_failed"),
        };
        let mut candidates: BTreeMap<String, PathBuf> = BTreeMap::new();
        for entry in entries
            .take(MAX_VAULT_SHARED_PLUGIN_DIR_ENTRIES_SCANNED)
            .flatten()
        {
            let file_name = entry.file_name();
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            let Some(plugin_id) = name_str.strip_suffix(".nom") else {
                continue;
            };
            if !is_valid_plugin_scope_name(plugin_id) {
                continue;
            }
            if candidates.len() >= MAX_SETTINGS_SCOPES
                && candidates
                    .last_key_value()
                    .is_some_and(|(last, _)| plugin_id >= last.as_str())
            {
                continue;
            }
            candidates.insert(plugin_id.to_owned(), entry.path());
            if candidates.len() > MAX_SETTINGS_SCOPES {
                let _ = candidates.pop_last();
            }
        }
        for (plugin_id, path) in candidates {
            let target = VaultSharedFileTarget::Plugin(plugin_id.as_str());
            match read_regular_file_bounded_bytes(
                &path,
                MAX_SYNCED_SETTINGS_FILE_BYTES,
                |length, max_length| CoreError::ConfigFileTooLarge { length, max_length },
            ) {
                Ok(bytes) => match StoredNomSettings::parse_bytes_for(&bytes, target) {
                    Ok(parsed) => {
                        let stripped = parsed.strip_disallowed_scopes_for(target);
                        self.vault_shared_plugins.insert(plugin_id, stripped);
                    }
                    Err(_) => {
                        self.vault_shared_plugin_warnings
                            .insert(plugin_id, "invalid_vault_shared_settings");
                    }
                },
                Err(CoreError::ConfigFileTooLarge { .. }) => {
                    self.vault_shared_plugin_warnings
                        .insert(plugin_id, "vault_shared_too_large");
                }
                Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => {}
                Err(_) => {
                    self.vault_shared_plugin_warnings
                        .insert(plugin_id, "vault_shared_read_failed");
                }
            }
        }
        None
    }

    /// Rebuilds the cached effective [`SettingsDocument`] and publishes `McpEnabledGate`.
    fn recompute_effective(&mut self) {
        self.effective = resolve_effective_document(
            &self.device,
            self.vault_shared_global.as_ref(),
            &self.vault_shared_plugins,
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

/// Verifies ancestor directories (`<vault_id>`, `vaults`, `.stratomicon`, `settings`, `plugins`)
/// are real non-symlink directories when present.
fn ensure_parent_dirs_safe(path: &Path) -> Result<(), CoreError> {
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    let parent_name = parent.file_name().and_then(|name| name.to_str());
    if parent_name == Some(VAULT_SHARED_PLUGIN_SETTINGS_SUBDIRECTORY) {
        if let Some(settings_dir) = parent.parent() {
            if settings_dir.file_name().and_then(|name| name.to_str())
                == Some(VAULT_SHARED_SETTINGS_SUBDIRECTORY)
            {
                return ensure_shared_plugins_dir_chain_safe(parent);
            }
        }
    }
    if let Some(grandparent) = parent.parent() {
        let grandparent_name = grandparent.file_name().and_then(|name| name.to_str());
        if grandparent_name == Some("vaults") || parent_name == Some(INTERNAL_METADATA_DIRECTORY) {
            ensure_dir_not_symlinked(
                grandparent,
                "Settings parent directory must not be a symbolic link.",
            )?;
        }
    }
    ensure_dir_not_symlinked(parent, "Settings directory must not be a symbolic link.")
}

/// Verifies `.stratomicon`, `.stratomicon/settings`, and `.stratomicon/settings/plugins` are
/// non-symlink directories whenever present.
fn ensure_shared_plugins_dir_chain_safe(plugins_dir: &Path) -> Result<(), CoreError> {
    if let Some(settings_dir) = plugins_dir.parent() {
        if let Some(dot_dir) = settings_dir.parent() {
            ensure_dir_not_symlinked(
                dot_dir,
                "Vault metadata directory must not be a symbolic link.",
            )?;
        }
        ensure_dir_not_symlinked(
            settings_dir,
            "Vault shared settings directory must not be a symbolic link.",
        )?;
    }
    ensure_dir_not_symlinked(
        plugins_dir,
        "Vault shared plugin settings directory must not be a symbolic link.",
    )
}

/// Creates non-symlink parent directories for `path` segment-by-segment, verifying non-symlink
/// and canonical child containment for `.stratomicon/settings/plugins`, `.stratomicon`, and
/// `vaults/<vault_id>`.
fn create_parent_dirs_non_symlink(parent: &Path) -> Result<(), CoreError> {
    if parent.as_os_str().is_empty() {
        return Ok(());
    }
    let parent_name = parent.file_name().and_then(|name| name.to_str());
    if parent_name == Some(VAULT_SHARED_PLUGIN_SETTINGS_SUBDIRECTORY) {
        if let Some(settings_dir) = parent.parent() {
            if settings_dir.file_name().and_then(|name| name.to_str())
                == Some(VAULT_SHARED_SETTINGS_SUBDIRECTORY)
            {
                if let Some(dot_dir) = settings_dir.parent() {
                    ensure_vault_state_dir_safe(
                        dot_dir,
                        true,
                        "Vault metadata directory must not be a symbolic link.",
                    )?;
                }
                ensure_vault_state_dir_safe(
                    settings_dir,
                    true,
                    "Vault shared settings directory must not be a symbolic link.",
                )?;
                ensure_vault_state_dir_safe(
                    parent,
                    true,
                    "Vault shared plugin settings directory must not be a symbolic link.",
                )?;
                return Ok(());
            }
        }
    }
    if parent_name == Some(INTERNAL_METADATA_DIRECTORY) {
        return ensure_vault_state_dir_safe(
            parent,
            true,
            "Vault metadata directory must not be a symbolic link.",
        );
    }
    if parent
        .parent()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        == Some("vaults")
    {
        return ensure_vault_state_dir_safe(
            parent,
            true,
            "Vault local settings directory must not be a symbolic link.",
        );
    }
    fs::create_dir_all(parent)?;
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
/// `built-in defaults < device < vault_shared (security-filtered global + plugins) < vault_local`.
#[must_use]
fn resolve_effective_document(
    device: &StoredJsonSettings,
    vault_shared_global: Option<&StoredNomSettings>,
    vault_shared_plugins: &BTreeMap<String, StoredNomSettings>,
    vault_local: Option<&StoredJsonSettings>,
) -> SettingsDocument {
    let mut document = SettingsDocument::from_scopes(default_global_document());
    device.apply_overlay(&mut document);
    if let Some(shared_global) = vault_shared_global {
        shared_global.apply_overlay_for(VaultSharedFileTarget::Global, &mut document);
    }
    for (plugin_id, shared_plugin) in vault_shared_plugins {
        shared_plugin.apply_overlay_for(
            VaultSharedFileTarget::Plugin(plugin_id.as_str()),
            &mut document,
        );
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

/// Verifies that live on-disk `vault_shared` file matches `expected_revision` (OCC).
fn verify_vault_shared_occ(
    disk_path: &Path,
    remote_path: &str,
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
            target: remote_path.to_owned(),
        });
    }
    Ok(())
}

/// Verifies ancestor non-symlink directories and that `path` (when present) is a regular
/// non-symlink file.
fn verify_target_file_non_symlink(path: &Path) -> Result<(), CoreError> {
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
    Ok(())
}

/// Verifies non-symlink parent and target before and immediately prior to atomic UTF-8 rename so
/// POSIX `rename` never silently replaces an existing or concurrently swapped symlink inode.
fn write_regular_file_checked(path: &Path, content: &str) -> Result<(), CoreError> {
    verify_target_file_non_symlink(path)?;
    if let Some(parent) = path.parent() {
        create_parent_dirs_non_symlink(parent)?;
    }
    write_utf8_atomically_checked(
        path,
        ".stratomicon-settings-",
        ".tmp",
        content,
        false,
        CoreError::InvalidVaultPathSegment,
        verify_target_file_non_symlink,
    )
}
