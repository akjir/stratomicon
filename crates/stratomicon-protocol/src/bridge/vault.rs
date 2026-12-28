// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault lifecycle, registry, and runtime status operations on [`CoreBridge`].

use std::net::SocketAddr;
use std::path::PathBuf;

use stratomicon_core::{CoreApi, CoreReadSession};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::vault::{
    build_server_status, MemoryTrimReportDto, RuntimeStatusDto, ServerStatusDto,
    VaultMutationResultDto, VaultRegistrySnapshotDto, VaultSnapshotDto,
};

impl CoreBridge {
    /// Builds a normalized [`ServerStatusDto`] directly from the active `config.nom` document
    /// without serializing `config.nom` or cloning the full configuration map.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn build_server_status_from_core(
        &self,
        listen_address: Option<SocketAddr>,
        mode: &'static str,
        supported: bool,
    ) -> Result<ServerStatusDto, CoreBridgeError> {
        self.read_core("build_server_status", |core| {
            Ok(build_server_status(
                core.config_document(),
                listen_address,
                mode,
                supported,
            ))
        })
    }

    /// Cleanly unloads the active vault and all vault-scoped subsystems.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] when the state lock is poisoned.
    pub fn close_vault(&self) -> Result<RuntimeStatusDto, CoreBridgeError> {
        self.mutate_core("close_vault", |api| {
            let _ = api.close_vault();
            Ok(api.get_runtime_status())
        })
        .map(RuntimeStatusDto::from)
    }

    /// Creates a new local vault directory under `parent_path`, opens it, and registers it.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when validation, creation, or indexing fails.
    pub fn create_vault(
        &self,
        parent_path: &str,
        vault_name: &str,
        seed_if_empty: bool,
    ) -> Result<VaultMutationResultDto, CoreBridgeError> {
        self.mutate_core("create_vault", |api| {
            api.create_vault(parent_path, vault_name, seed_if_empty)
        })
        .map(VaultMutationResultDto::from)
    }

    /// Returns a snapshot of core runtime metadata, health, and active vault configuration.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_runtime_status(&self) -> Result<RuntimeStatusDto, CoreBridgeError> {
        self.read_core("get_runtime_status", |core| Ok(core.get_runtime_status()))
            .map(RuntimeStatusDto::from)
    }

    /// Returns a complete untruncated [`VaultSnapshotDto`] for the currently open vault over the
    /// parallel WAL read path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the state lock is unavailable, or
    /// non-degraded index queries or vault traversal fail.
    pub fn get_vault_snapshot(&self) -> Result<VaultSnapshotDto, CoreBridgeError> {
        self.read_parallel(
            "get_vault_snapshot",
            CoreReadSession::get_vault_snapshot,
            CoreApi::get_vault_snapshot,
        )
        .map(VaultSnapshotDto::from)
    }

    /// Lists all registered vaults and the current active selection.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_vaults(&self) -> Result<VaultRegistrySnapshotDto, CoreBridgeError> {
        self.read_core("list_vaults", |core| Ok(core.list_vaults()))
            .map(VaultRegistrySnapshotDto::from)
    }

    /// Moves a registered vault directory into `new_parent_path` preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the vault is missing, destination is invalid, or moving fails.
    pub fn move_vault(
        &self,
        vault_id: &str,
        new_parent_path: &str,
    ) -> Result<VaultMutationResultDto, CoreBridgeError> {
        self.mutate_core("move_vault", |api| {
            api.move_vault(vault_id, new_parent_path)
        })
        .map(VaultMutationResultDto::from)
    }

    /// Opens an existing local directory as a vault without creating missing folders or seeding.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the directory is missing, invalid, or indexing fails.
    pub fn open_existing_vault(&self, raw_path: &str) -> Result<VaultSnapshotDto, CoreBridgeError> {
        self.mutate_core("open_existing_vault", |api| {
            api.open_existing_vault(raw_path)
        })
        .map(VaultSnapshotDto::from)
    }

    /// Opens a local vault directory, optionally seeding starter `.nom` files when empty.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the path is invalid or vault indexing fails.
    pub fn open_vault(
        &self,
        raw_path: &str,
        seed_if_empty: bool,
    ) -> Result<VaultSnapshotDto, CoreBridgeError> {
        self.mutate_core("open_vault", |api| api.open_vault(raw_path, seed_if_empty))
            .map(VaultSnapshotDto::from)
    }

    /// Returns the persisted active vault path when registered and still present on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn preferred_startup_vault_path(&self) -> Result<Option<String>, CoreBridgeError> {
        self.read_core("preferred_startup_vault_path", |core| {
            Ok(core.preferred_startup_vault_path())
        })
    }

    /// Removes a vault entry from the saved vault list without deleting files on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the vault ID is missing or persistence fails.
    pub fn remove_vault_from_list(
        &self,
        vault_id: &str,
    ) -> Result<VaultRegistrySnapshotDto, CoreBridgeError> {
        self.mutate_core("remove_vault_from_list", |api| {
            api.remove_vault_from_list(vault_id)
        })
        .map(VaultRegistrySnapshotDto::from)
    }

    /// Renames a registered vault folder on disk while preserving its stable vault ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the vault is missing, name is invalid, or renaming fails.
    pub fn rename_vault(
        &self,
        vault_id: &str,
        new_name: &str,
    ) -> Result<VaultMutationResultDto, CoreBridgeError> {
        self.mutate_core("rename_vault", |api| api.rename_vault(vault_id, new_name))
            .map(VaultMutationResultDto::from)
    }

    /// Resolves and verifies the on-disk directory path of a registered vault for explorer reveal.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the vault ID or directory does not exist.
    pub fn resolve_vault_directory_path(&self, vault_id: &str) -> Result<PathBuf, CoreBridgeError> {
        self.read_core("resolve_vault_directory_path", |core| {
            core.resolve_vault_directory_path(vault_id)
        })
    }

    /// Validates and updates the configured vault path without opening files on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] for invalid paths or mutex poisoning.
    pub fn set_vault_path(&self, raw_path: &str) -> Result<RuntimeStatusDto, CoreBridgeError> {
        self.mutate_core("set_vault_path", |api| api.set_vault_path(raw_path))
            .map(RuntimeStatusDto::from)
    }

    /// Releases reclaimable WASM module cache and `SQLite` index page cache memory.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails or `SQLite` memory trim pragmas fail.
    pub fn trim_memory(&self) -> Result<MemoryTrimReportDto, CoreBridgeError> {
        self.mutate_core("trim_memory", CoreApi::trim_memory)
            .map(MemoryTrimReportDto::from)
    }
}
