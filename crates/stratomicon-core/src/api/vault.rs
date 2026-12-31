// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating vault lifecycle, registry management, and runtime status
//! methods to [`crate::services::VaultSession`].

use std::fs;
use std::path::PathBuf;

use crate::api::{CoreApi, RuntimeStatus};
use crate::error::CoreError;
use crate::fs_util::is_symlink_or_reparse_point;
use crate::logging::LogLevel;
use crate::runtime::CoreVaultPhase;
use crate::services::{MemoryTrimReport, QueryService, VaultSession};
use crate::storage::layout::StorageLayout;
use crate::storage::vault::{VaultMutationResult, VaultRegistrySnapshot, VaultSnapshot};

impl CoreApi {
    /// Cleanly unloads the currently active vault and all vault-scoped subsystems (`SQLite` index,
    /// external plugins, logger vault context, and session path), transitioning to [`CoreVaultPhase::Closed`].
    ///
    /// Returns `true` when an open vault was unloaded and `false` when no vault was open.
    pub fn close_vault(&mut self) -> bool {
        self.bind_vault_disposable_runtimes();
        self.with_vault_lifecycle(VaultSession::close_vault)
    }

    /// Creates a new local vault directory under `parent_path`, opens it, and registers it in `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the parent path or vault name is invalid, the target directory
    /// already exists, vault capacity is reached, or initialization fails.
    pub fn create_vault(
        &mut self,
        parent_path: &str,
        vault_name: &str,
        seed_if_empty: bool,
    ) -> Result<VaultMutationResult, CoreError> {
        self.bind_vault_disposable_runtimes();
        self.with_vault_lifecycle(|vault_session, deps| {
            vault_session.create_vault(parent_path, vault_name, seed_if_empty, deps)
        })
    }

    /// Returns a snapshot of core runtime metadata, health, and active vault configuration.
    #[must_use]
    pub fn get_runtime_status(&self) -> RuntimeStatus {
        let index_health = self
            .vault_session
            .optional_open_vault_ref()
            .map(|vault| vault.index().health_snapshot());
        RuntimeStatus::from_session(
            self.vault_session.session(),
            self.events.current_seq(),
            index_health,
            self.plugins.external_plugin_errors().to_vec(),
        )
    }

    /// Builds a complete untruncated [`VaultSnapshot`] of the currently open vault (all indexed
    /// entities up to `MAX_VAULT_FILES`, disk files, folders, index health, and aggregate stats).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open, or [`CoreError`] when non-degraded
    /// index queries or vault traversal fail.
    pub fn get_vault_snapshot(&self) -> Result<VaultSnapshot, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        QueryService::new(open_vault).snapshot()
    }

    /// Lists all known registered vaults from `settings.json` together with the active selection.
    #[must_use]
    pub fn list_vaults(&self) -> VaultRegistrySnapshot {
        self.vault_session.list_vaults(&self.settings)
    }

    /// Moves a registered vault directory into `new_parent_path` while preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the vault is unknown, the destination is invalid, missing, inside
    /// the vault itself, already occupied, or moving fails.
    pub fn move_vault(
        &mut self,
        vault_id: &str,
        new_parent_path: &str,
    ) -> Result<VaultMutationResult, CoreError> {
        self.bind_vault_disposable_runtimes();
        self.with_vault_lifecycle(|vault_session, deps| {
            vault_session.move_vault(vault_id, new_parent_path, deps)
        })
    }

    /// Opens an existing local directory as a vault without creating missing directories or seeding starter files.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotFound`] when the directory does not exist, or [`CoreError`] on path/index failure.
    pub fn open_existing_vault(&mut self, raw_path: &str) -> Result<VaultSnapshot, CoreError> {
        self.bind_vault_disposable_runtimes();
        self.with_vault_lifecycle(|vault_session, deps| {
            vault_session.open_existing_vault(raw_path, deps)
        })
    }

    /// Opens a local vault directory, optionally seeding starter `.nom` files when empty,
    /// cleanly unloading any previously active vault before loading the target vault and its
    /// external plugins from `<vault>/.stratomicon/plugins/`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation fails (leaving any currently open vault intact)
    /// or when vault initialization fails.
    pub fn open_vault(
        &mut self,
        raw_path: &str,
        seed_if_empty: bool,
    ) -> Result<VaultSnapshot, CoreError> {
        self.bind_vault_disposable_runtimes();
        self.with_vault_lifecycle(|vault_session, deps| {
            vault_session.open_vault(raw_path, seed_if_empty, deps)
        })
    }

    /// Returns the persisted active vault path when one is registered and still exists on disk.
    #[must_use]
    pub fn preferred_startup_vault_path(&self) -> Option<String> {
        self.vault_session
            .preferred_startup_vault_path(&self.settings)
    }

    /// Removes `vault_id` from the saved vault list in `settings.json` without deleting files on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotFound`] when `vault_id` is absent or persistence fails.
    pub fn remove_vault_from_list(
        &mut self,
        vault_id: &str,
    ) -> Result<VaultRegistrySnapshot, CoreError> {
        self.bind_vault_disposable_runtimes();
        let removed_active_vault_local = self.settings.vault_local_id() == Some(vault_id);
        let removed_fallback_key =
            self.resolve_vault_directory_path(vault_id)
                .ok()
                .and_then(|dir| {
                    let meta = fs::symlink_metadata(&dir).ok()?;
                    if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
                        return None;
                    }
                    let canonical = fs::canonicalize(&dir).ok()?;
                    Some(StorageLayout::deterministic_vault_path_key(&canonical))
                });
        let previous_webdav = self.capture_active_webdav_origin_state();
        let snapshot = self.with_vault_lifecycle(|vault_session, deps| {
            vault_session.remove_vault_from_list(vault_id, deps)
        })?;
        let _ = self.thumbnails.clear_vault(vault_id);
        self.cache.purge_vault(vault_id);
        if let Some(ref fallback_key) = removed_fallback_key {
            let _ = self.thumbnails.clear_vault(fallback_key);
            self.cache.purge_vault(fallback_key);
        }
        self.plugin_secrets.wipe_vault_cache(vault_id);
        if let Err(sync_error) = self.sync_credentials.clear(vault_id) {
            let core_error = sync_error.into_core_error();
            self.record_sync_log_lazy(
                LogLevel::Warn,
                "sync.credentials.cleanup_failed",
                Some(core_error.public_message()),
                |fields| {
                    fields.insert("error_code".to_owned(), core_error.code().to_owned());
                    fields.insert("vault_id".to_owned(), vault_id.to_owned());
                },
            );
        }
        if let Some((previous_key, previous_config)) = previous_webdav {
            if previous_key != vault_id {
                self.clear_webdav_credentials_if_origin_changed(Some((
                    previous_key,
                    previous_config,
                )));
            } else if let Ok(next_key) = self.active_vault_credential_key() {
                if next_key != vault_id {
                    self.clear_webdav_credentials_if_origin_changed(Some((
                        next_key,
                        previous_config,
                    )));
                }
            }
        }
        if removed_active_vault_local && !self.sync_in_progress {
            self.sync_last_error = None;
        }
        Ok(snapshot)
    }

    /// Renames a registered vault folder on disk while preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the vault is missing, `new_name` is invalid, target exists, or rename fails.
    pub fn rename_vault(
        &mut self,
        vault_id: &str,
        new_name: &str,
    ) -> Result<VaultMutationResult, CoreError> {
        self.bind_vault_disposable_runtimes();
        self.with_vault_lifecycle(|vault_session, deps| {
            vault_session.rename_vault(vault_id, new_name, deps)
        })
    }

    /// Resolves and verifies the on-disk directory path of a registered vault for OS explorer reveal.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotFound`] when the vault ID or its directory is missing.
    pub fn resolve_vault_directory_path(&self, vault_id: &str) -> Result<PathBuf, CoreError> {
        self.vault_session
            .resolve_vault_directory_path(&self.settings, vault_id)
    }

    /// Validates and updates the configured vault path without opening files on disk.
    ///
    /// If a different vault is currently open, it is cleanly unloaded via [`Self::close_vault`] so
    /// subsequent vault calls cannot operate against stale files or plugins.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `raw_path` fails validation, leaving current state unchanged.
    pub fn set_vault_path(&mut self, raw_path: &str) -> Result<RuntimeStatus, CoreError> {
        self.bind_vault_disposable_runtimes();
        self.with_vault_lifecycle(|vault_session, deps| {
            vault_session.set_vault_path(raw_path, deps)
        })?;
        Ok(self.get_runtime_status())
    }

    /// Releases reclaimable runtime caches (compiled WASM LRU cache and `SQLite` index page cache)
    /// while keeping the open vault and plugin registry active.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the open vault's `SQLite` index fails to run memory trim pragmas.
    pub fn trim_memory(&mut self) -> Result<MemoryTrimReport, CoreError> {
        self.thumbnails.shutdown_idle_workers();
        self.vault_session.trim_memory(
            &mut self.plugins,
            &mut self.events,
            &mut self.logging,
            self.active_source,
        )
    }

    /// Returns the monotonic vault lifecycle epoch counter.
    #[must_use]
    pub const fn vault_epoch(&self) -> u64 {
        self.vault_session.vault_epoch()
    }

    /// Returns the explicit lifecycle phase of the single-vault state machine.
    #[must_use]
    pub const fn vault_phase(&self) -> CoreVaultPhase {
        self.vault_session.vault_phase()
    }

    /// Binds shared cache and thumbnail runtimes onto [`VaultSession`] before lifecycle transitions.
    fn bind_vault_disposable_runtimes(&mut self) {
        self.vault_session
            .bind_disposable_runtimes(&self.cache, &self.thumbnails);
    }
}
