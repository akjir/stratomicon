// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating per-vault disposable workspace state operations to
//! [`crate::services::WorkspaceService`].

use serde_json::Value as JsonValue;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::services::EventLogSink;
use crate::workspace_state::{
    WorkspaceStateBatchUpdate, WorkspaceStateEntry, WorkspaceStateSnapshot,
};

impl CoreApi {
    /// Clears all persisted workspace and plugin state for the currently active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open or [`CoreError::Io`] if deletion fails.
    pub fn clear_workspace_state(&mut self) -> Result<bool, CoreError> {
        let is_open = self.vault_session.is_open();
        let vault_epoch = self.vault_session.vault_epoch();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        self.workspace.clear_workspace_state(is_open, &mut sink)
    }

    /// Returns the active vault's resolved workspace state snapshot (empty when disabled or closed).
    #[must_use]
    pub fn get_workspace_state(&self) -> WorkspaceStateSnapshot {
        self.workspace.get_workspace_state(
            self.settings.is_workspace_state_enabled(),
            self.vault_session.vault_epoch(),
        )
    }

    /// Clears only `plugin_id`'s workspace state entry for the currently open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::StaleVaultEpoch`], [`CoreError::Plugin`]
    /// when `plugin_id` is not active, or [`CoreError`] on persistence failure.
    pub fn plugin_clear_workspace_state(
        &mut self,
        plugin_id: &str,
        expected_vault_epoch: Option<u64>,
    ) -> Result<bool, CoreError> {
        let access = self.workspace_access_context();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            access.vault_epoch,
            self.active_source,
        );
        self.workspace.plugin_clear_workspace_state(
            access,
            self.plugins.registry(),
            plugin_id,
            expected_vault_epoch,
            &mut sink,
        )
    }

    /// Reads only `plugin_id`'s workspace state entry for the currently open vault.
    ///
    /// Returns `Ok(None)` when `app.restore_workspace_state` is disabled or no state is saved.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open or [`CoreError::Plugin`] when
    /// `plugin_id` is unknown or inactive.
    pub fn plugin_get_workspace_state(
        &self,
        plugin_id: &str,
    ) -> Result<Option<WorkspaceStateEntry>, CoreError> {
        let access = self.workspace_access_context();
        self.workspace
            .plugin_get_workspace_state(access, self.plugins.registry(), plugin_id)
    }

    /// Persists only `plugin_id`'s workspace state slice atomically for the currently open vault.
    ///
    /// Returns `Ok(false)` without writing when `app.restore_workspace_state` is disabled.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::StaleVaultEpoch`], [`CoreError::Plugin`]
    /// when `plugin_id` is inactive, or [`CoreError`] when validation, quota, or persistence fails.
    pub fn plugin_save_workspace_state(
        &mut self,
        plugin_id: &str,
        version: u32,
        data: JsonValue,
        expected_vault_epoch: Option<u64>,
    ) -> Result<bool, CoreError> {
        let access = self.workspace_access_context();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            access.vault_epoch,
            self.active_source,
        );
        self.workspace.plugin_save_workspace_state(
            access,
            self.plugins.registry(),
            plugin_id,
            (version, data, expected_vault_epoch),
            &mut sink,
        )
    }

    /// Persists only the Shell-owned state slice atomically for the currently open vault.
    ///
    /// Returns `Ok(false)` without writing when `app.restore_workspace_state` is disabled.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::StaleVaultEpoch`], or [`CoreError`] when
    /// validation or persistence fails.
    pub fn save_shell_workspace_state(
        &mut self,
        version: u32,
        data: JsonValue,
        expected_vault_epoch: Option<u64>,
    ) -> Result<bool, CoreError> {
        let access = self.workspace_access_context();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            access.vault_epoch,
            self.active_source,
        );
        self.workspace.save_shell_workspace_state(
            access,
            version,
            data,
            expected_vault_epoch,
            &mut sink,
        )
    }

    /// Persists Shell state and/or multiple active plugin state slices in one atomic write.
    ///
    /// Returns `Ok(false)` without writing when `app.restore_workspace_state` is disabled.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`], [`CoreError::StaleVaultEpoch`], [`CoreError::Plugin`]
    /// if any referenced plugin is inactive, or [`CoreError`] when bounds or persistence fail.
    pub fn save_workspace_state_batch(
        &mut self,
        update: &WorkspaceStateBatchUpdate,
    ) -> Result<bool, CoreError> {
        let access = self.workspace_access_context();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            access.vault_epoch,
            self.active_source,
        );
        self.workspace.save_workspace_state_batch(
            access,
            self.plugins.registry(),
            update,
            &mut sink,
        )
    }
}
