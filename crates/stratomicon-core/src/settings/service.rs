// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Mediated unified settings service ([`SettingsService`]) enforcing caller ACLs, zero cross-plugin
//! access, `expected_vault_epoch` freshness guards, bucket policies, quotas, and domain validation.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use stratomicon_library::NomUtcTimestamp;

use crate::error::CoreError;
use crate::revision::Revision;

use super::registry::{
    default_global_write_bucket, ensure_can_read, ensure_can_write, validate_global_option,
};
use super::store::{AppliedVaultSharedResult, SettingsStore};
use super::types::{
    validate_scope_key, SettingsBucket, SettingsCaller, SettingsDocument, SettingsReadResult,
    SettingsReadView, SettingsScope, SettingsScopeSnapshot, SettingsSnapshot, SettingsValue,
    SettingsWriteOptions,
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

    /// Attaches active vault overlays (`vault_local` JSON and `vault_shared` `.nom`).
    pub(crate) fn attach_vault(
        &mut self,
        vault_id: Option<&str>,
        vault_root: Option<&Path>,
    ) -> (Option<&'static str>, Option<&'static str>) {
        let local_path = vault_id.and_then(|id| self.store.resolve_vault_local_settings_path(id));
        let shared_path = vault_root.map(SettingsStore::resolve_vault_shared_settings_path);
        self.store.attach_vault(vault_id, local_path, shared_path)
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
    ) -> Result<SettingsSnapshot, CoreError> {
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

    /// Returns `true` when any tier explicitly stores `(scope, key)`.
    #[must_use]
    pub(crate) fn has_explicit_setting(&self, scope: &SettingsScope, key: &str) -> bool {
        self.store.has_explicit_setting(scope, key)
    }

    /// Reads raw bytes of `<vault>/.stratomicon/config.nom` safely for Phase 0 sync.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the path is a symlink, size exceeds bounds, or I/O fails.
    pub(crate) fn read_vault_shared_bytes(&self) -> Result<Option<Vec<u8>>, CoreError> {
        self.store.read_vault_shared_bytes()
    }

    /// Applies reconciled/pulled `vault_shared` bytes with OCC verification and security stripping.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on missing vault, OCC conflict, validation, or disk I/O error.
    pub(crate) fn apply_synced_vault_shared_bytes(
        &mut self,
        bytes: &[u8],
        expected_local_revision: Option<&Revision>,
    ) -> Result<AppliedVaultSharedResult, CoreError> {
        self.store
            .apply_synced_vault_shared_bytes(bytes, expected_local_revision)
    }

    /// Deletes `<vault>/.stratomicon/config.nom` during a clean remote deletion when OCC matches.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on missing vault, OCC conflict, symlink, or disk I/O error.
    pub(crate) fn delete_vault_shared_file(
        &mut self,
        expected_local_revision: Option<&Revision>,
    ) -> Result<Vec<(SettingsScope, Vec<String>)>, CoreError> {
        self.store.delete_vault_shared_file(expected_local_revision)
    }

    /// Returns the active non-fatal `vault_shared` load warning code, if any.
    #[must_use]
    pub(crate) const fn vault_shared_warning(&self) -> Option<&'static str> {
        self.store.vault_shared_warning()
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
        let removed = self
            .store
            .remove_key(scope, key, options.bucket, context.now)?;
        let changed_keys = if removed {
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
        let changed_keys = self.store.set_batch(
            scope,
            entries,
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
