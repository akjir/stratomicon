// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Per-vault disposable workspace and plugin session state operations on [`CoreBridge`].

use serde_json::Value as JsonValue;
use stratomicon_core::WorkspaceStateBatchUpdate;

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::workspace_state::{
    WorkspaceStateBatchUpdateDto, WorkspaceStateEntryDto, WorkspaceStateMutationDto,
    WorkspaceStateSnapshotDto,
};

impl CoreBridge {
    /// Clears all persisted workspace and plugin state for the currently active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails, no vault is open, or deletion fails.
    pub fn clear_workspace_state(&self) -> Result<WorkspaceStateMutationDto, CoreBridgeError> {
        let saved = {
            let mut core = self.lock_core()?;
            core.clear_workspace_state()?
        };
        Ok(WorkspaceStateMutationDto { saved })
    }

    /// Returns the active vault's complete workspace state snapshot (empty when disabled or closed).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] when the internal state lock is poisoned.
    pub fn get_workspace_state(&self) -> Result<WorkspaceStateSnapshotDto, CoreBridgeError> {
        let snapshot = {
            let core = self.lock_core()?;
            core.get_workspace_state()
        };
        Ok(WorkspaceStateSnapshotDto::from(snapshot))
    }

    /// Clears only `plugin_id`'s saved workspace state entry for the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails, the plugin is inactive, or epoch/persistence fails.
    pub fn plugin_clear_workspace_state(
        &self,
        plugin_id: &str,
        expected_vault_epoch: Option<u64>,
    ) -> Result<WorkspaceStateMutationDto, CoreBridgeError> {
        let saved = {
            let mut core = self.lock_core()?;
            core.plugin_clear_workspace_state(plugin_id, expected_vault_epoch)?
        };
        Ok(WorkspaceStateMutationDto { saved })
    }

    /// Reads only `plugin_id`'s saved workspace state entry for the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails, no vault is open, or `plugin_id` is inactive.
    pub fn plugin_get_workspace_state(
        &self,
        plugin_id: &str,
    ) -> Result<Option<WorkspaceStateEntryDto>, CoreBridgeError> {
        let entry = {
            let core = self.lock_core()?;
            core.plugin_get_workspace_state(plugin_id)?
        };
        Ok(entry.map(WorkspaceStateEntryDto::from))
    }

    /// Saves only `plugin_id`'s workspace state entry atomically for the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails, the plugin is inactive, or bounds/epoch fail.
    pub fn plugin_save_workspace_state(
        &self,
        plugin_id: &str,
        version: u32,
        data: JsonValue,
        expected_vault_epoch: Option<u64>,
    ) -> Result<WorkspaceStateMutationDto, CoreBridgeError> {
        let saved = {
            let mut core = self.lock_core()?;
            core.plugin_save_workspace_state(plugin_id, version, data, expected_vault_epoch)?
        };
        Ok(WorkspaceStateMutationDto { saved })
    }

    /// Saves only the Shell-owned workspace state entry atomically for the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails, no vault is open, or bounds/epoch fail.
    pub fn save_shell_workspace_state(
        &self,
        version: u32,
        data: JsonValue,
        expected_vault_epoch: Option<u64>,
    ) -> Result<WorkspaceStateMutationDto, CoreBridgeError> {
        let saved = {
            let mut core = self.lock_core()?;
            core.save_shell_workspace_state(version, data, expected_vault_epoch)?
        };
        Ok(WorkspaceStateMutationDto { saved })
    }

    /// Saves Shell state and/or multiple active plugin state entries in one atomic disk write.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails, any referenced plugin is inactive, or bounds/epoch fail.
    pub fn save_workspace_state_batch(
        &self,
        update: WorkspaceStateBatchUpdateDto,
    ) -> Result<WorkspaceStateMutationDto, CoreBridgeError> {
        let domain_update = WorkspaceStateBatchUpdate::from(update);
        let saved = {
            let mut core = self.lock_core()?;
            core.save_workspace_state_batch(&domain_update)?
        };
        Ok(WorkspaceStateMutationDto { saved })
    }
}
