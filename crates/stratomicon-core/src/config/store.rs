// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Scoped plain-text `config.nom` (`STRAT-CONFIG 0.8.0` on `NOM Base 1.0.0`) persistence coordinator ([`ConfigStore`]).

use std::collections::BTreeMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use stratomicon_library::NomUtcTimestamp;

use crate::error::CoreError;
use crate::fs_util::{
    read_regular_file_bounded_bytes, strip_path_prefix_with_case, write_utf8_atomically,
};

use super::codec::{looks_like_nom_base_file, StoredConfigFile};
use super::legacy_codec::parse_config_nom as parse_legacy_config_nom;
use super::types::{
    ConfigDocument, ConfigScope, ConfigSnapshot, ConfigTier, ConfigValue, StoredPluginPolicy,
    StoredVaultRecord, CONFIG_FILE_NAME, MAX_CONFIG_FILE_BYTES,
};
use super::validation::{is_valid_option_key_for_directive, scope_to_directive};

/// Lock-free atomic snapshot of `server.mcp_enabled` shared with transport bridges so MCP
/// endpoints can enforce the toggle without acquiring the [`crate::CoreApi`] mutex.
#[derive(Clone, Debug)]
pub struct McpEnabledGate(Arc<AtomicBool>);

impl McpEnabledGate {
    /// Returns true when `server.mcp_enabled` is currently enabled.
    #[must_use]
    pub fn is_enabled(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }

    /// Creates a new gate initialized with `enabled`.
    #[must_use]
    fn new(enabled: bool) -> Self {
        Self(Arc::new(AtomicBool::new(enabled)))
    }

    /// Publishes an updated `server.mcp_enabled` state for lock-free readers.
    fn store(&self, enabled: bool) {
        self.0.store(enabled, Ordering::Relaxed);
    }
}

/// Internal `CoreApi` coordinator combining `NOM Base 1.0.0` [`StoredConfigFile`], optional
/// per-vault `tier vault_local` overlay, resolved [`ConfigDocument`], and atomic disk persistence.
pub(crate) struct ConfigStore {
    config_path: Option<PathBuf>,
    document: ConfigDocument,
    mcp_enabled_gate: McpEnabledGate,
    stored: StoredConfigFile,
    vault_local_id: Option<String>,
    vault_local_path: Option<PathBuf>,
    vault_local_stored: Option<StoredConfigFile>,
}

impl ConfigStore {
    /// Creates a new in-memory [`ConfigStore`] initialized with minimal `STRAT-CONFIG 0.8.0` state
    /// and resolved built-in defaults.
    #[must_use]
    pub(crate) fn new() -> Self {
        let stored = StoredConfigFile::new_minimal(ConfigTier::Device, NomUtcTimestamp::now());
        let document = compute_effective_document(&stored, None);
        let mcp_enabled = document
            .get_module_bool("server", "mcp_enabled")
            .unwrap_or(true);
        Self {
            config_path: None,
            document,
            mcp_enabled_gate: McpEnabledGate::new(mcp_enabled),
            stored,
            vault_local_id: None,
            vault_local_path: None,
            vault_local_stored: None,
        }
    }

    /// Attaches the active vault's optional `tier vault_local` `config.nom` overlay fault-tolerantly.
    ///
    /// Returns a static diagnostic reason string only when an existing file on disk was corrupt or
    /// unreadable and ignored in favor of defaults.
    pub(crate) fn attach_vault_local(
        &mut self,
        vault_id: &str,
        path: Option<PathBuf>,
    ) -> Option<&'static str> {
        self.vault_local_id = Some(vault_id.to_owned());
        self.vault_local_path = path;
        self.vault_local_stored = None;

        let warning = match self.vault_local_path.as_deref() {
            Some(disk_path) => match read_config_bytes(disk_path) {
                Ok(bytes) => {
                    match StoredConfigFile::parse_strict_bytes_for_vault_local(&bytes, vault_id) {
                        Ok(parsed) => {
                            self.vault_local_stored = Some(parsed);
                            None
                        }
                        Err(_) => Some("invalid_vault_local_config"),
                    }
                }
                Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => None,
                Err(_) => Some("vault_local_read_failed"),
            },
            None => None,
        };
        self.set_effective_document(compute_effective_document(
            &self.stored,
            self.vault_local_stored.as_ref(),
        ));
        warning
    }

    /// Detaches any active per-vault `vault_local` config overlay without modifying files on disk.
    pub(crate) fn detach_vault_local(&mut self) {
        self.vault_local_id = None;
        self.vault_local_path = None;
        self.vault_local_stored = None;
        self.set_effective_document(compute_effective_document(&self.stored, None));
    }

    /// Returns the attached per-vault `vault_local` vault identifier when present.
    #[must_use]
    pub(crate) fn vault_local_id(&self) -> Option<&str> {
        self.vault_local_id.as_deref()
    }

    /// Applies a batch of set/remove mutations to `scope` with one clone, one serialization,
    /// one atomic disk write, and one [`ConfigDocument`] rebuild.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, quota enforcement, bounds, or persistence fail,
    /// leaving prior in-memory and on-disk state intact.
    pub(crate) fn apply_plugin_mutations(
        &mut self,
        scope: &ConfigScope,
        mutations: &[(String, Option<ConfigValue>)],
        enforce_external_quota: bool,
    ) -> Result<(), CoreError> {
        if mutations.is_empty() {
            return Ok(());
        }
        let mut candidate = self.stored.clone();
        let now = NomUtcTimestamp::now();
        for (key, value_option) in mutations {
            match value_option {
                Some(value) => candidate.set_option(scope, key, value.clone(), false, now)?,
                None => {
                    let _ = candidate.remove_option(scope, key, now)?;
                }
            }
        }
        if enforce_external_quota {
            candidate.enforce_quota_for_scope(scope)?;
        }
        self.commit_stored_quiet(candidate)
    }

    /// Attaches a default `config.nom` path only when no explicit path has been configured yet.
    ///
    /// Never promotes an existing non-`device` file (such as a synced `tier vault_shared`
    /// `<vault>/.stratomicon/config.nom`) to `tier device` privileges or overwrites it.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation, reading, or parsing fails.
    pub(crate) fn attach_default_if_unset(&mut self, path: &Path) -> Result<(), CoreError> {
        if self.config_path.is_some() {
            return Ok(());
        }
        validate_config_file_path(path)?;
        let loaded = match read_config_bytes(path) {
            Ok(bytes) => {
                if looks_like_nom_base_file(&bytes) {
                    let parsed = StoredConfigFile::parse_strict_bytes(&bytes, None)?;
                    if parsed.tier != ConfigTier::Device {
                        return Ok(());
                    }
                    parsed
                } else {
                    load_or_migrate_config_bytes(path, bytes)?
                }
            }
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => {
                let initial =
                    StoredConfigFile::new_minimal(ConfigTier::Device, NomUtcTimestamp::now());
                let canonical = initial.to_canonical_nom()?;
                write_config_atomically(path, &canonical)?;
                initial
            }
            Err(error) => return Err(error),
        };
        self.set_effective_document(compute_effective_document(
            &loaded,
            self.vault_local_stored.as_ref(),
        ));
        self.stored = loaded;
        self.config_path = Some(path.to_path_buf());
        Ok(())
    }

    /// Returns the attached on-disk `config.nom` path when present.
    #[must_use]
    pub(crate) fn config_path(&self) -> Option<&Path> {
        self.config_path.as_deref()
    }

    /// Attaches `path` as the active `config.nom` file, loading `STRAT-CONFIG 0.8.0`, migrating
    /// legacy pre-1.0 files atomically, or initializing a minimal canonical `NOM 1.0.0` file.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation, reading, parsing, or atomic saving fails.
    pub(crate) fn configure_path(&mut self, path: &Path) -> Result<ConfigSnapshot, CoreError> {
        validate_config_file_path(path)?;
        let loaded = match read_config_bytes(path) {
            Ok(bytes) => load_or_migrate_config_bytes(path, bytes)?,
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => {
                let initial =
                    StoredConfigFile::new_minimal(ConfigTier::Device, NomUtcTimestamp::now());
                let canonical = initial.to_canonical_nom()?;
                write_config_atomically(path, &canonical)?;
                initial
            }
            Err(error) => return Err(error),
        };

        self.set_effective_document(compute_effective_document(
            &loaded,
            self.vault_local_stored.as_ref(),
        ));
        self.stored = loaded;
        self.config_path = Some(path.to_path_buf());
        Ok(self.snapshot())
    }

    /// Returns a read-only reference to the effective resolved [`ConfigDocument`].
    #[must_use]
    pub(crate) const fn document(&self) -> &ConfigDocument {
        &self.document
    }

    /// Returns a cloned lock-free [`McpEnabledGate`] tracking the active `server.mcp_enabled` toggle.
    #[must_use]
    pub(crate) fn mcp_enabled_gate(&self) -> McpEnabledGate {
        self.mcp_enabled_gate.clone()
    }

    /// Updates the attached on-disk `config.nom` paths when a parent vault directory moved or renamed.
    pub(crate) fn remap_config_path_prefix(&mut self, old_prefix: &Path, new_prefix: &Path) {
        self.remap_config_path_prefix_with_case(old_prefix, new_prefix, cfg!(windows));
    }

    /// Updates attached on-disk `config.nom` paths using configurable ASCII case folding.
    fn remap_config_path_prefix_with_case(
        &mut self,
        old_prefix: &Path,
        new_prefix: &Path,
        ignore_ascii_case: bool,
    ) {
        if let Some(current_path) = self.config_path.as_deref() {
            if let Some(suffix) =
                strip_path_prefix_with_case(current_path, old_prefix, ignore_ascii_case)
            {
                self.config_path = Some(new_prefix.join(suffix));
            }
        }
        if let Some(local_path) = self.vault_local_path.as_deref() {
            if let Some(suffix) =
                strip_path_prefix_with_case(local_path, old_prefix, ignore_ascii_case)
            {
                self.vault_local_path = Some(new_prefix.join(suffix));
            }
        }
    }

    /// Removes one `local_only` option from the active vault's `vault_local` `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open, or [`CoreError`] on validation
    /// or persistence failure.
    pub(crate) fn remove_vault_local_option(
        &mut self,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<ConfigSnapshot, CoreError> {
        if self.vault_local_id.is_none() {
            return Err(CoreError::VaultNotOpen);
        }
        let directive = scope_to_directive(scope)?;
        if !is_valid_option_key_for_directive(&directive, key) {
            return Err(CoreError::ConfigInvalidKey);
        }
        let Some(mut candidate) = self.vault_local_stored.clone() else {
            return Ok(self.snapshot());
        };
        let _ = candidate.remove_option(scope, key, NomUtcTimestamp::now())?;
        self.commit_vault_local(candidate)?;
        Ok(self.snapshot())
    }

    /// Sets one `local_only` option inside the active vault's `vault_local` `config.nom` atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open, or [`CoreError`] when tier policy,
    /// validation, or disk persistence fails.
    pub(crate) fn set_vault_local_option(
        &mut self,
        scope: &ConfigScope,
        key: &str,
        value: ConfigValue,
    ) -> Result<ConfigSnapshot, CoreError> {
        let Some(vault_id) = self.vault_local_id.as_deref() else {
            return Err(CoreError::VaultNotOpen);
        };
        let now = NomUtcTimestamp::now();
        let mut candidate = match self.vault_local_stored.clone() {
            Some(existing) => existing,
            None => StoredConfigFile::new_minimal_for_vault_local(vault_id, now)?,
        };
        candidate.set_option(scope, key, value, false, now)?;
        self.commit_vault_local(candidate)?;
        Ok(self.snapshot())
    }

    /// Sets multiple `local_only` options inside the active vault's `vault_local` `config.nom`
    /// (falling back to device `config.nom` only when no `vault_local` ID is attached) in one atomic write.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when tier policy, validation, or disk persistence fails.
    pub(crate) fn set_vault_local_options_batch(
        &mut self,
        scope: &ConfigScope,
        entries: &[(&str, ConfigValue)],
    ) -> Result<ConfigSnapshot, CoreError> {
        let now = NomUtcTimestamp::now();
        if let Some(vault_id) = self.vault_local_id.as_deref() {
            let mut candidate = match self.vault_local_stored.clone() {
                Some(existing) => existing,
                None => StoredConfigFile::new_minimal_for_vault_local(vault_id, now)?,
            };
            for (key, value) in entries {
                candidate.set_option(scope, key, value.clone(), false, now)?;
            }
            self.commit_vault_local(candidate)?;
            return Ok(self.snapshot());
        }
        let mut candidate = self.stored.clone();
        for (key, value) in entries {
            candidate.set_option(scope, key, value.clone(), false, now)?;
        }
        self.commit_stored(candidate)
    }

    /// Removes one option from `scope` and atomically persists canonical `NOM 1.0.0` `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation or disk persistence fails.
    pub(crate) fn remove_option(
        &mut self,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.stored.clone();
        let _ = candidate.remove_option(scope, key, NomUtcTimestamp::now())?;
        self.commit_stored(candidate)
    }

    /// Parses and atomically persists raw `STRAT-CONFIG 0.8.0` (`NOM Base 1.0.0`) source text.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on syntax, framing, duplicate scope, bound, or persistence failures.
    pub(crate) fn save_raw_nom(&mut self, raw_source: &str) -> Result<ConfigSnapshot, CoreError> {
        let parsed = StoredConfigFile::parse_strict_raw(raw_source, Some(ConfigTier::Device))?;
        self.commit_stored(parsed)
    }

    /// Persists one `file-handling` `handler <ext>` Nested Sub-Block atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, bounds, or disk persistence fails.
    pub(crate) fn set_file_handler(
        &mut self,
        extension_key: &str,
        override_spec: Option<(&str, Option<&str>)>,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.stored.clone();
        candidate.set_file_handler(extension_key, override_spec, NomUtcTimestamp::now())?;
        self.commit_stored(candidate)
    }

    /// Sets one option in `scope` and atomically persists canonical `NOM 1.0.0` `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, bounds, or disk persistence fails.
    pub(crate) fn set_option(
        &mut self,
        scope: &ConfigScope,
        key: &str,
        value: ConfigValue,
    ) -> Result<ConfigSnapshot, CoreError> {
        self.set_option_with_quota(scope, key, value, false)
    }

    /// Sets one option in `scope`, optionally enforcing External plugin `MAX_PLUGIN_CONFIG_BYTES`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, quota, bounds, or disk persistence fails.
    pub(crate) fn set_option_with_quota(
        &mut self,
        scope: &ConfigScope,
        key: &str,
        value: ConfigValue,
        enforce_external_quota: bool,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.stored.clone();
        candidate.set_option(
            scope,
            key,
            value,
            enforce_external_quota,
            NomUtcTimestamp::now(),
        )?;
        self.commit_stored(candidate)
    }

    /// Sets one option in `scope` with optional External byte quota without cloning a [`ConfigSnapshot`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, quota, bounds, or disk persistence fails.
    pub(crate) fn set_option_with_quota_quiet(
        &mut self,
        scope: &ConfigScope,
        key: &str,
        value: ConfigValue,
        enforce_external_quota: bool,
    ) -> Result<(), CoreError> {
        let mut candidate = self.stored.clone();
        candidate.set_option(
            scope,
            key,
            value,
            enforce_external_quota,
            NomUtcTimestamp::now(),
        )?;
        self.commit_stored_quiet(candidate)
    }

    /// Persists the structured `plugins` section atomically without cloning a [`ConfigSnapshot`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, bounds, or disk persistence fails.
    pub(crate) fn set_plugin_policies_quiet(
        &mut self,
        allow_external: bool,
        wasm_enabled: bool,
        policies: &BTreeMap<String, StoredPluginPolicy>,
    ) -> Result<(), CoreError> {
        let mut candidate = self.stored.clone();
        candidate.set_plugin_policies(
            allow_external,
            wasm_enabled,
            policies,
            NomUtcTimestamp::now(),
        )?;
        self.commit_stored_quiet(candidate)
    }

    /// Persists the ordered `vaults` section (`vault <10-char Base62>` sub-blocks) atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, bounds, or disk persistence fails.
    pub(crate) fn set_vault_registry(
        &mut self,
        vaults: &[StoredVaultRecord],
        active_id: Option<&str>,
    ) -> Result<ConfigSnapshot, CoreError> {
        let mut candidate = self.stored.clone();
        candidate.set_vault_registry(vaults, active_id, NomUtcTimestamp::now())?;
        self.commit_stored(candidate)
    }

    /// Produces a complete [`ConfigSnapshot`] with resolved effective document and canonical `NOM 1.0.0`.
    #[must_use]
    pub(crate) fn snapshot(&self) -> ConfigSnapshot {
        let raw_nom = self
            .stored
            .to_canonical_nom()
            .unwrap_or_else(|_| self.document.to_nom_string());
        ConfigSnapshot {
            config_path: self
                .config_path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            document: self.document.clone(),
            raw_nom,
        }
    }

    /// Reads effective per-plugin policies by overlaying active `vault_local` plugin sub-blocks
    /// onto `device` plugin policies without discarding unmentioned `device` entries.
    #[must_use]
    pub(crate) fn read_effective_plugin_policies(&self) -> BTreeMap<String, StoredPluginPolicy> {
        let mut effective = self.stored.read_plugin_policies();
        let Some(local) = self.vault_local_stored.as_ref() else {
            return effective;
        };
        for (plugin_id, local_policy) in local.read_plugin_policies() {
            let entry = effective.entry(plugin_id).or_default();
            if local_policy.enabled.is_some() {
                entry.enabled = local_policy.enabled;
            }
            if local_policy.wasm_approved_present {
                entry.wasm_approved = local_policy.wasm_approved;
                entry.wasm_approved_present = true;
                entry.wasm_sha256 = local_policy.wasm_sha256;
                entry.wasm_approved_at = local_policy.wasm_approved_at;
            }
            if local_policy.approved_permissions_present {
                entry.approved_permissions = local_policy.approved_permissions;
                entry.approved_permissions_present = true;
                entry.permissions_sha256 = local_policy.permissions_sha256;
                entry.permissions_approved_at = local_policy.permissions_approved_at;
            }
        }
        effective
    }

    /// Returns a read-only reference to the underlying `NOM Base 1.0.0` [`StoredConfigFile`].
    #[must_use]
    pub(crate) const fn stored(&self) -> &StoredConfigFile {
        &self.stored
    }

    /// Persists `candidate` atomically when a disk path is attached and returns a full [`ConfigSnapshot`].
    fn commit_stored(&mut self, candidate: StoredConfigFile) -> Result<ConfigSnapshot, CoreError> {
        let raw_nom = self.commit_stored_inner(candidate)?;
        Ok(ConfigSnapshot {
            config_path: self
                .config_path
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            document: self.document.clone(),
            raw_nom,
        })
    }

    /// Serializes, persists atomically, and updates in-memory state, returning canonical `NOM 1.0.0` text.
    fn commit_stored_inner(&mut self, candidate: StoredConfigFile) -> Result<String, CoreError> {
        let raw_nom = candidate.to_canonical_nom()?;
        if let Some(path) = self.config_path.as_deref() {
            write_config_atomically(path, &raw_nom)?;
        }
        self.set_effective_document(compute_effective_document(
            &candidate,
            self.vault_local_stored.as_ref(),
        ));
        self.stored = candidate;
        Ok(raw_nom)
    }

    /// Persists `candidate` atomically to the active vault's `vault_local` `config.nom` (pruning when empty).
    fn commit_vault_local(&mut self, candidate: StoredConfigFile) -> Result<(), CoreError> {
        if candidate.file_node.entity.blocks.is_empty() {
            if let Some(path) = self.vault_local_path.as_deref() {
                delete_regular_config_file(path)?;
            }
            self.vault_local_stored = None;
            self.set_effective_document(compute_effective_document(&self.stored, None));
            return Ok(());
        }
        let raw_nom = candidate.to_canonical_nom()?;
        if let Some(path) = self.vault_local_path.as_deref() {
            write_config_atomically(path, &raw_nom)?;
        }
        self.set_effective_document(compute_effective_document(&self.stored, Some(&candidate)));
        self.vault_local_stored = Some(candidate);
        Ok(())
    }

    /// Persists `candidate` atomically and commits in-memory state without cloning a [`ConfigSnapshot`].
    fn commit_stored_quiet(&mut self, candidate: StoredConfigFile) -> Result<(), CoreError> {
        let _ = self.commit_stored_inner(candidate)?;
        Ok(())
    }

    /// Replaces the resolved [`ConfigDocument`] and publishes updated lock-free atomic config gates.
    fn set_effective_document(&mut self, document: ConfigDocument) {
        let mcp_enabled = document
            .get_module_bool("server", "mcp_enabled")
            .unwrap_or(true);
        self.mcp_enabled_gate.store(mcp_enabled);
        self.document = document;
    }
}

impl Default for ConfigStore {
    fn default() -> Self {
        Self::new()
    }
}

/// Computes the effective resolved [`ConfigDocument`] by overlaying `vault_local` over `device`.
fn compute_effective_document(
    device: &StoredConfigFile,
    vault_local: Option<&StoredConfigFile>,
) -> ConfigDocument {
    let mut document = device.to_effective_document();
    if let Some(local_override) = vault_local {
        local_override.apply_overlay_to_document(&mut document);
    }
    document
}

/// Safely deletes a single non-symlink regular `config.nom` file when present.
pub(crate) fn delete_regular_config_file(path: &Path) -> Result<bool, CoreError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if metadata.file_type().is_symlink() || !metadata.file_type().is_file() {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    fs::remove_file(path)?;
    Ok(true)
}

/// Parses existing `STRAT-CONFIG 0.8.0` bytes or migrates legacy pre-1.0 bytes atomically on disk.
fn load_or_migrate_config_bytes(
    path: &Path,
    bytes: Vec<u8>,
) -> Result<StoredConfigFile, CoreError> {
    if looks_like_nom_base_file(&bytes) {
        return StoredConfigFile::parse_strict_bytes(&bytes, Some(ConfigTier::Device));
    }
    let raw_legacy =
        String::from_utf8(bytes).map_err(|_| CoreError::ConfigInvalidValue { line: 1 })?;
    let legacy_document = parse_legacy_config_nom(&raw_legacy)?;
    let migrated =
        StoredConfigFile::from_legacy_document(&legacy_document, NomUtcTimestamp::now())?;
    let canonical = migrated.to_canonical_nom()?;
    write_config_atomically(path, &canonical)?;
    Ok(migrated)
}

/// Reads raw `config.nom` bytes under [`MAX_CONFIG_FILE_BYTES`], rejecting symlinks and non-files.
fn read_config_bytes(path: &Path) -> Result<Vec<u8>, CoreError> {
    read_regular_file_bounded_bytes(path, MAX_CONFIG_FILE_BYTES, |length, max_length| {
        CoreError::ConfigFileTooLarge { length, max_length }
    })
    .map_err(|error| match error {
        CoreError::Io(io_error) if io_error.kind() == ErrorKind::InvalidInput => {
            CoreError::InvalidVaultPathSegment
        }
        other => other,
    })
}

/// Rejects invalid config paths containing null bytes, empty strings, or traversal segments.
fn validate_config_file_path(path: &Path) -> Result<(), CoreError> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() || raw.as_bytes().contains(&0) {
        return Err(CoreError::InvalidVaultPathSegment);
    }
    for component in path.components() {
        if matches!(component, std::path::Component::ParentDir) {
            return Err(CoreError::InvalidVaultPathSegment);
        }
    }
    Ok(())
}

/// Writes `content` atomically via a temporary sibling file and rename.
fn write_config_atomically(path: &Path, content: &str) -> Result<(), CoreError> {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(CONFIG_FILE_NAME);
    write_utf8_atomically(
        path,
        file_name,
        ".tmp",
        content,
        true,
        CoreError::InvalidVaultPathSegment,
    )
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicU64;
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_library::is_valid_entity_id;

    use super::super::types::{
        NomFormatOptions, DEFAULT_EDITOR_TAB_WIDTH, MAX_CONFIG_STRING_BYTES, MAX_EDITOR_TAB_WIDTH,
    };
    use super::super::validation::MAX_PLUGIN_CONFIG_BYTES;
    use super::*;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn config_store_creates_loads_and_persists_atomic_strat_config_0_8_0() {
        let temp_dir = unique_temp_dir("config-store");
        let config_path = temp_dir.join(CONFIG_FILE_NAME);

        let mut store = ConfigStore::default();
        let initial = store
            .configure_path(&config_path)
            .expect("initial config creation must succeed");
        assert!(config_path.is_file());
        assert!(initial.raw_nom.starts_with("NOM 1.0.0\n\nconfig "));
        assert!(initial
            .raw_nom
            .contains("    config_spec 0.8.0\n    tier device\n"));
        assert_eq!(
            initial
                .document
                .get_str(&ConfigScope::module("app").expect("scope"), "window_frame"),
            Some("custom")
        );
        assert_eq!(
            initial.document.get_str(
                &ConfigScope::module("app").expect("scope"),
                "window_header_mode"
            ),
            Some("pinned")
        );
        assert_eq!(
            initial
                .document
                .get_bool(&ConfigScope::module("server").expect("scope"), "auto_start"),
            Some(false)
        );

        let _ = store
            .set_option(
                &ConfigScope::module("server").expect("scope"),
                "auto_start",
                ConfigValue::Bool(true),
            )
            .expect("setting server.auto_start must persist");
        let updated = store
            .set_option(
                &ConfigScope::module("app").expect("scope"),
                "window_header_mode",
                ConfigValue::String("auto".to_owned()),
            )
            .expect("setting app.window_header_mode must persist");
        assert!(updated.raw_nom.contains("auto_start true\n"));
        assert!(updated.raw_nom.contains("window_header_mode auto\n"));
        assert!(!updated.raw_nom.contains("window_header_mode \"auto\""));
        let repinned = store
            .set_option(
                &ConfigScope::module("app").expect("scope"),
                "window_header_mode",
                ConfigValue::String("pinned".to_owned()),
            )
            .expect("setting app.window_header_mode back to pinned must persist");
        assert!(repinned.raw_nom.contains("window_header_mode pinned\n"));
        assert!(!repinned.raw_nom.contains("window_header_mode \"pinned\""));
        assert!(matches!(
            store.set_option(
                &ConfigScope::module("app").expect("scope"),
                "window_header_mode",
                ConfigValue::String("invalid".to_owned()),
            ),
            Err(CoreError::ConfigInvalidValue { .. })
        ));

        let updated = store
            .set_option(
                &ConfigScope::module("sync").expect("scope"),
                "webdav_sync_mode",
                ConfigValue::String("interval".to_owned()),
            )
            .expect("setting sync.webdav_sync_mode must persist");
        assert!(updated.raw_nom.contains("webdav_sync_mode interval\n"));
        assert!(!updated.raw_nom.contains("webdav_sync_mode \"interval\""));

        let mut reloaded = ConfigStore::new();
        let loaded = reloaded
            .configure_path(&config_path)
            .expect("reloading saved config.nom must succeed");
        assert_eq!(loaded.document, updated.document);
        assert_eq!(loaded.raw_nom, updated.raw_nom);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn config_store_migrates_legacy_pre_1_0_config_nom_on_load() {
        let temp_dir = unique_temp_dir("config-migrate");
        fs::create_dir_all(&temp_dir).expect("temp dir");
        let config_path = temp_dir.join(CONFIG_FILE_NAME);

        let legacy_raw = concat!(
            "# Legacy config\n\n",
            "config {\n",
            "    section \"global\" {\n",
            "        option \"theme\" \"light\"\n",
            "    }\n",
            "    section \"file_handling\" {\n",
            "        option \"pdf\" \"plugin:pdf\"\n",
            "    }\n",
            "    section \"vaults\" {\n",
            "        option \"active_id\" \"vlt-a1b2c3d4e5f6\"\n",
            "        option_list \"vault_ids\" \"vlt-a1b2c3d4e5f6\"\n",
            "        option \"vlt-a1b2c3d4e5f6\" \"/tmp/migrated-vault\"\n",
            "    }\n",
            "    plugin \"pdf\" {\n",
            "        option \"default_zoom\" 135\n",
            "    }\n",
            "}\n",
        );
        fs::write(&config_path, legacy_raw).expect("write legacy config");

        let mut store = ConfigStore::new();
        let migrated = store
            .configure_path(&config_path)
            .expect("legacy migration must succeed");
        assert!(migrated.raw_nom.starts_with("NOM 1.0.0\n\nconfig "));
        assert!(migrated
            .raw_nom
            .contains("    config_spec 0.8.0\n    tier device\n"));
        assert!(migrated.raw_nom.contains("theme light\n"));
        assert!(migrated.raw_nom.contains("file-handling "));
        assert!(migrated.raw_nom.contains(
            "handler pdf {\n            action plugin\n            plugin_id pdf\n        }\n"
        ));
        assert!(migrated.raw_nom.contains("pdf_config "));
        assert!(migrated.raw_nom.contains("default_zoom 135\n"));

        let (active_id, vaults) = store.stored().read_vault_entries();
        assert_eq!(vaults.len(), 1);
        assert!(is_valid_entity_id(&vaults[0].id));
        assert_eq!(active_id.as_deref(), Some(vaults[0].id.as_str()));
        assert_eq!(vaults[0].path, "/tmp/migrated-vault");

        let on_disk = fs::read_to_string(&config_path).expect("read migrated disk file");
        assert_eq!(on_disk, migrated.raw_nom);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn config_store_batches_plugin_mutations_atomically_and_enforces_quota() {
        let temp_dir = unique_temp_dir("config-batch");
        let config_path = temp_dir.join(CONFIG_FILE_NAME);
        let mut store = ConfigStore::new();
        let _ = store
            .configure_path(&config_path)
            .expect("initial config creation must succeed");

        let plugin_scope = ConfigScope::plugin("sample").expect("plugin scope");
        store
            .apply_plugin_mutations(
                &plugin_scope,
                &[
                    ("alpha".to_owned(), Some(ConfigValue::Integer(10))),
                    ("beta".to_owned(), Some(ConfigValue::Bool(true))),
                    (
                        "gamma".to_owned(),
                        Some(ConfigValue::String("ok".to_owned())),
                    ),
                ],
                true,
            )
            .expect("batched mutations must persist");
        assert_eq!(store.document().get_i64(&plugin_scope, "alpha"), Some(10));
        assert_eq!(store.document().get_bool(&plugin_scope, "beta"), Some(true));
        assert_eq!(store.document().get_str(&plugin_scope, "gamma"), Some("ok"));

        // Invalid second mutation must roll back the entire batch atomically.
        assert!(matches!(
            store.apply_plugin_mutations(
                &plugin_scope,
                &[
                    ("alpha".to_owned(), Some(ConfigValue::Integer(99))),
                    ("INVALID KEY".to_owned(), Some(ConfigValue::Bool(false))),
                ],
                true,
            ),
            Err(CoreError::ConfigInvalidKey)
        ));
        assert_eq!(
            store.document().get_i64(&plugin_scope, "alpha"),
            Some(10),
            "failed batch must not partially mutate state"
        );

        // Removing and updating together in one batch succeeds.
        store
            .apply_plugin_mutations(
                &plugin_scope,
                &[
                    ("beta".to_owned(), None),
                    ("alpha".to_owned(), Some(ConfigValue::Integer(42))),
                ],
                true,
            )
            .expect("remove + update batch must succeed");
        assert_eq!(store.document().get_bool(&plugin_scope, "beta"), None);
        assert_eq!(store.document().get_i64(&plugin_scope, "alpha"), Some(42));

        // Exceeding external quota across batched values fails cleanly.
        let chunk = "a".repeat(MAX_CONFIG_STRING_BYTES);
        let overflow_batch = vec![
            ("c0".to_owned(), Some(ConfigValue::String(chunk.clone()))),
            ("c1".to_owned(), Some(ConfigValue::String(chunk.clone()))),
            ("c2".to_owned(), Some(ConfigValue::String(chunk.clone()))),
            ("c3".to_owned(), Some(ConfigValue::String(chunk.clone()))),
            ("c4".to_owned(), Some(ConfigValue::String(chunk))),
        ];
        assert!(matches!(
            store.apply_plugin_mutations(&plugin_scope, &overflow_batch, true),
            Err(CoreError::ConfigValueTooLarge {
                max_length: MAX_PLUGIN_CONFIG_BYTES,
                ..
            })
        ));
        assert_eq!(store.document().get_i64(&plugin_scope, "alpha"), Some(42));

        // Quiet policy write updates in-memory and on-disk state.
        let mut policies = BTreeMap::new();
        policies.insert(
            "sample".to_owned(),
            StoredPluginPolicy {
                enabled: Some(false),
                ..StoredPluginPolicy::default()
            },
        );
        store
            .set_plugin_policies_quiet(true, false, &policies)
            .expect("quiet policy update must succeed");
        assert_eq!(
            store
                .document()
                .get_module_bool("plugins", "allow_external"),
            Some(true)
        );
        assert_eq!(
            store.document().get_module_bool("plugins", "wasm_enabled"),
            Some(false)
        );

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn config_store_rejects_directories_and_symlinks_on_configure_path() {
        let temp_dir = unique_temp_dir("config-hardened");
        fs::create_dir_all(&temp_dir).expect("temp dir");

        let mut store = ConfigStore::new();
        assert!(matches!(
            store.configure_path(&temp_dir),
            Err(CoreError::InvalidVaultPathSegment)
        ));

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            let target_file = temp_dir.join("real.nom");
            fs::write(&target_file, "NOM 1.0.0\n").expect("write target");
            let live_link = temp_dir.join("live-link.nom");
            symlink(&target_file, &live_link).expect("create live symlink");
            assert!(matches!(
                store.configure_path(&live_link),
                Err(CoreError::InvalidVaultPathSegment)
            ));

            let dangling_link = temp_dir.join("dangling-link.nom");
            symlink(temp_dir.join("nonexistent.nom"), &dangling_link)
                .expect("create dangling symlink");
            assert!(matches!(
                store.configure_path(&dangling_link),
                Err(CoreError::InvalidVaultPathSegment)
            ));
        }

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn editor_format_options_defaults_and_clamps_invalid_tab_widths() {
        let mut document = ConfigDocument::with_defaults();
        let editor_scope = ConfigScope::module("editor").expect("editor scope");
        assert_eq!(
            document.editor_format_options(),
            NomFormatOptions {
                auto_format: true,
                tab_width: 4,
            }
        );

        document
            .set(editor_scope.clone(), "tab_width", ConfigValue::Integer(2))
            .expect("set tab_width=2");
        document
            .set(
                editor_scope.clone(),
                "auto_format",
                ConfigValue::Bool(false),
            )
            .expect("set auto_format=false");
        assert_eq!(
            document.editor_format_options(),
            NomFormatOptions {
                auto_format: false,
                tab_width: 2,
            }
        );

        for invalid_width in [0_i64, -4] {
            document
                .set(
                    editor_scope.clone(),
                    "tab_width",
                    ConfigValue::Integer(invalid_width),
                )
                .expect("set invalid non-positive width");
            assert_eq!(
                document.editor_format_options().tab_width,
                DEFAULT_EDITOR_TAB_WIDTH
            );
        }

        document
            .set(editor_scope, "tab_width", ConfigValue::Integer(64))
            .expect("set large tab_width");
        assert_eq!(
            document.editor_format_options().tab_width,
            MAX_EDITOR_TAB_WIDTH
        );
    }

    #[test]
    fn vault_local_plugins_overlay_merges_over_device_policies_without_wiping_entries() {
        let temp_dir = unique_temp_dir("config-vault-local-merge");
        fs::create_dir_all(&temp_dir).expect("temp dir");
        let device_path = temp_dir.join("device.nom");
        let vault_local_path = temp_dir.join("vault-local.nom");
        let vault_id = "2vAuLtId01";
        let sha_hex = "a".repeat(64);

        let mut store = ConfigStore::new();
        let _ = store
            .configure_path(&device_path)
            .expect("device config init");
        let mut device_policies = BTreeMap::new();
        device_policies.insert(
            "pdf".to_owned(),
            StoredPluginPolicy {
                enabled: Some(false),
                ..StoredPluginPolicy::default()
            },
        );
        device_policies.insert(
            "ext-a".to_owned(),
            StoredPluginPolicy {
                wasm_approved: true,
                wasm_approved_present: true,
                wasm_sha256: Some(sha_hex.clone()),
                ..StoredPluginPolicy::default()
            },
        );
        store
            .set_plugin_policies_quiet(false, true, &device_policies)
            .expect("persist device policies");

        // vault_local sets allow_external = true and disables ext-b without mentioning pdf or ext-a.
        let vault_local_raw = format!(
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-05T12:10:00Z {{\n",
                "    config_spec 0.8.0\n",
                "    tier vault_local\n",
                "    vault_id {vault_id}\n\n",
                "    plugins 3xN9rT 2026-12-05T12:00:00Z {{\n",
                "        allow_external true\n",
                "        plugin ext-b {{\n",
                "            enabled false\n",
                "        }}\n",
                "    }}\n",
                "}}\n",
            ),
            vault_id = vault_id
        );
        fs::write(&vault_local_path, vault_local_raw).expect("write vault_local");

        assert!(store
            .attach_vault_local(vault_id, Some(vault_local_path))
            .is_none());
        assert_eq!(
            store
                .document()
                .get_module_bool("plugins", "allow_external"),
            Some(true)
        );
        assert_eq!(
            store
                .document()
                .get_module_string_list("plugins", "disabled"),
            Some(&["ext-b".to_owned(), "pdf".to_owned()][..])
        );
        assert_eq!(
            store
                .document()
                .get_module_string_list("plugins", "approved_external_wasm"),
            Some(&["ext-a".to_owned()][..])
        );

        let effective_policies = store.read_effective_plugin_policies();
        assert_eq!(
            effective_policies.get("pdf").and_then(|p| p.enabled),
            Some(false)
        );
        assert_eq!(
            effective_policies.get("ext-b").and_then(|p| p.enabled),
            Some(false)
        );
        assert_eq!(
            effective_policies
                .get("ext-a")
                .and_then(|p| p.wasm_sha256.as_deref()),
            Some(sha_hex.as_str())
        );

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn attach_default_if_unset_skips_vault_shared_file_without_granting_device_privileges() {
        let temp_dir = unique_temp_dir("config-vault-shared-skip");
        fs::create_dir_all(&temp_dir).expect("temp dir");
        let shared_path = temp_dir.join(CONFIG_FILE_NAME);
        let shared_raw = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-05T12:10:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier vault_shared\n\n",
            "    plugins 3xN9rT 2026-12-05T12:00:00Z {\n",
            "        allow_external true\n",
            "    }\n",
            "}\n",
        );
        fs::write(&shared_path, shared_raw).expect("write vault_shared config");

        let mut store = ConfigStore::new();
        store
            .attach_default_if_unset(&shared_path)
            .expect("attach_default_if_unset must ignore tier vault_shared safely");
        assert!(store.config_path().is_none());
        assert_eq!(
            store
                .document()
                .get_module_bool("plugins", "allow_external"),
            Some(false)
        );
        assert_eq!(
            fs::read_to_string(&shared_path).expect("read untouched vault_shared"),
            shared_raw
        );

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn remove_vault_local_option_rejects_invalid_and_secret_keys_when_file_absent() {
        let temp_dir = unique_temp_dir("config-remove-vault-local-absent");
        let missing_local_path = temp_dir.join("vault-local.nom");
        let mut store = ConfigStore::new();
        assert!(store
            .attach_vault_local("2vAuLtId01", Some(missing_local_path.clone()))
            .is_none());

        assert!(matches!(
            store.remove_vault_local_option(
                &ConfigScope::module("history").expect("history scope"),
                "INVALID KEY",
            ),
            Err(CoreError::ConfigInvalidKey)
        ));
        assert!(matches!(
            store.remove_vault_local_option(
                &ConfigScope::module("sync").expect("sync scope"),
                "webdav_password",
            ),
            Err(CoreError::ConfigInvalidKey)
        ));
        assert!(matches!(
            store.remove_vault_local_option(
                &ConfigScope::Module("INVALID_SCOPE".to_owned()),
                "enabled",
            ),
            Err(CoreError::ConfigInvalidScope)
        ));
        assert!(store
            .remove_vault_local_option(
                &ConfigScope::module("history").expect("history scope"),
                "enabled",
            )
            .is_ok());
        assert!(
            !missing_local_path.exists(),
            "removing absent valid key must not create vault_local file"
        );
    }

    #[test]
    fn set_option_with_quota_persists_single_option_and_enforces_external_quota() {
        let temp_dir = unique_temp_dir("config-set-option-quota");
        let config_path = temp_dir.join(CONFIG_FILE_NAME);
        let mut store = ConfigStore::new();
        let _ = store
            .configure_path(&config_path)
            .expect("initial config creation must succeed");

        let plugin_scope = ConfigScope::plugin("sample").expect("plugin scope");
        let snapshot = store
            .set_option_with_quota(&plugin_scope, "alpha", ConfigValue::Integer(7), true)
            .expect("single option under quota must persist");
        assert!(snapshot.raw_nom.contains("alpha 7\n"));
        assert_eq!(store.document().get_i64(&plugin_scope, "alpha"), Some(7));

        let chunk = "a".repeat(MAX_CONFIG_STRING_BYTES);
        for index in 0..3 {
            let key = format!("chunk_{index}");
            let _ = store
                .set_option_with_quota(
                    &plugin_scope,
                    &key,
                    ConfigValue::String(chunk.clone()),
                    true,
                )
                .expect("chunks under 16 KiB must persist");
        }
        assert!(matches!(
            store.set_option_with_quota(
                &plugin_scope,
                "chunk_overflow",
                ConfigValue::String(chunk),
                true,
            ),
            Err(CoreError::ConfigValueTooLarge {
                max_length: MAX_PLUGIN_CONFIG_BYTES,
                ..
            })
        ));
        assert_eq!(
            store.document().get_str(&plugin_scope, "chunk_overflow"),
            None,
            "failed quota write must leave in-memory state unchanged"
        );

        store
            .set_option_with_quota_quiet(&plugin_scope, "beta", ConfigValue::Bool(true), true)
            .expect("quiet single option under quota must persist");
        assert_eq!(store.document().get_bool(&plugin_scope, "beta"), Some(true));

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn remap_config_path_prefix_handles_windows_case_insensitive_paths() {
        let mut store = ConfigStore::new();
        store.config_path = Some(PathBuf::from(r"c:\Vaults\Work\.stratomicon\config.nom"));
        store.vault_local_path = Some(PathBuf::from(r"C:\VAULTS\work\.stratomicon\local.nom"));

        // Case-sensitive mode must not remap mismatched drive or folder casing.
        store.remap_config_path_prefix_with_case(
            Path::new(r"C:\vaults\work"),
            Path::new("D:/Archive/Work"),
            false,
        );
        assert_eq!(
            store.config_path.as_deref(),
            Some(Path::new(r"c:\Vaults\Work\.stratomicon\config.nom"))
        );

        // Windows case-insensitive mode remaps both device and vault_local paths.
        store.remap_config_path_prefix_with_case(
            Path::new(r"C:\vaults\work"),
            Path::new("D:/Archive/Work"),
            true,
        );
        assert_eq!(
            store.config_path.as_deref(),
            Some(
                Path::new("D:/Archive/Work")
                    .join(".stratomicon")
                    .join("config.nom")
                    .as_path()
            )
        );
        assert_eq!(
            store.vault_local_path.as_deref(),
            Some(
                Path::new("D:/Archive/Work")
                    .join(".stratomicon")
                    .join("local.nom")
                    .as_path()
            )
        );
    }
}
