// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault lifecycle, registry, and runtime status operations on [`CoreBridge`].

use std::net::SocketAddr;
use std::path::PathBuf;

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
        let core = self.lock_core()?;
        Ok(build_server_status(
            core.config_document(),
            listen_address,
            mode,
            supported,
        ))
    }

    /// Cleanly unloads the active vault and all vault-scoped subsystems.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] when the state lock is poisoned.
    pub fn close_vault(&self) -> Result<RuntimeStatusDto, CoreBridgeError> {
        let status = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                let _ = api.close_vault();
                api.get_runtime_status()
            })
        };
        Ok(RuntimeStatusDto::from(status))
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
        let result = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.create_vault(parent_path, vault_name, seed_if_empty)
            })?
        };
        Ok(VaultMutationResultDto::from(result))
    }

    /// Returns a snapshot of core runtime metadata, health, and active vault configuration.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_runtime_status(&self) -> Result<RuntimeStatusDto, CoreBridgeError> {
        let status = {
            let core = self.lock_core()?;
            core.get_runtime_status()
        };
        Ok(RuntimeStatusDto::from(status))
    }

    /// Lists all registered vaults and the current active selection.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_vaults(&self) -> Result<VaultRegistrySnapshotDto, CoreBridgeError> {
        let registry = {
            let core = self.lock_core()?;
            core.list_vaults()
        };
        Ok(VaultRegistrySnapshotDto::from(registry))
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
        let result = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.move_vault(vault_id, new_parent_path))?
        };
        Ok(VaultMutationResultDto::from(result))
    }

    /// Opens an existing local directory as a vault without creating missing folders or seeding.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the directory is missing, invalid, or indexing fails.
    pub fn open_existing_vault(&self, raw_path: &str) -> Result<VaultSnapshotDto, CoreBridgeError> {
        let snapshot = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.open_existing_vault(raw_path))?
        };
        Ok(VaultSnapshotDto::from(snapshot))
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
        let snapshot = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.open_vault(raw_path, seed_if_empty))?
        };
        Ok(VaultSnapshotDto::from(snapshot))
    }

    /// Returns the persisted active vault path when registered and still present on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn preferred_startup_vault_path(&self) -> Result<Option<String>, CoreBridgeError> {
        let core = self.lock_core()?;
        Ok(core.preferred_startup_vault_path())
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
        let registry = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.remove_vault_from_list(vault_id))?
        };
        Ok(VaultRegistrySnapshotDto::from(registry))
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
        let result = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.rename_vault(vault_id, new_name))?
        };
        Ok(VaultMutationResultDto::from(result))
    }

    /// Resolves and verifies the on-disk directory path of a registered vault for explorer reveal.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the vault ID or directory does not exist.
    pub fn resolve_vault_directory_path(&self, vault_id: &str) -> Result<PathBuf, CoreBridgeError> {
        let core = self.lock_core()?;
        Ok(core.resolve_vault_directory_path(vault_id)?)
    }

    /// Validates and updates the configured vault path without opening files on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] for invalid paths or mutex poisoning.
    pub fn set_vault_path(&self, raw_path: &str) -> Result<RuntimeStatusDto, CoreBridgeError> {
        let status = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.set_vault_path(raw_path))?
        };
        Ok(RuntimeStatusDto::from(status))
    }

    /// Releases reclaimable WASM module cache and `SQLite` index page cache memory.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails or `SQLite` memory trim pragmas fail.
    pub fn trim_memory(&self) -> Result<MemoryTrimReportDto, CoreBridgeError> {
        let report = {
            let mut core = self.lock_core()?;
            core.trim_memory()?
        };
        Ok(MemoryTrimReportDto::from(report))
    }
}
