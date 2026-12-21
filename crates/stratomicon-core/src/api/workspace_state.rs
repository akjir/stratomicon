// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Per-vault disposable workspace and plugin session state methods on [`CoreApi`].

use std::collections::BTreeMap;

use serde_json::Value as JsonValue;
use stratomicon_plugin::PluginRegistry;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::workspace_state::{
    WorkspaceStateBatchUpdate, WorkspaceStateEntry, WorkspaceStatePayload, WorkspaceStateSnapshot,
    MAX_CORE_PLUGIN_STATE_BYTES, MAX_EXTERNAL_PLUGIN_STATE_BYTES,
};

impl CoreApi {
    /// Clears all persisted workspace and plugin state for the currently active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open or [`CoreError::Io`] if deletion fails.
    pub fn clear_workspace_state(&mut self) -> Result<bool, CoreError> {
        if self.vault.is_none() {
            return Err(CoreError::VaultNotOpen);
        }
        let cleared = self.workspace_state.clear_active()?;
        self.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "workspace_state.cleared",
            None,
            |fields| {
                fields.insert("cleared".to_owned(), cleared.to_string());
            },
        );
        Ok(cleared)
    }

    /// Returns the active vault's resolved workspace state snapshot (empty when disabled or closed).
    #[must_use]
    pub fn get_workspace_state(&self) -> WorkspaceStateSnapshot {
        let enabled = self.workspace_state.is_attached() && self.is_workspace_state_enabled();
        self.workspace_state
            .snapshot(enabled, self.session.vault_epoch())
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
        self.require_open_vault_and_epoch(expected_vault_epoch)?;
        self.plugins.require_active(plugin_id)?;
        let cleared = self.workspace_state.clear_plugin(plugin_id)?;
        self.record_log_lazy(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "workspace_state.plugin.cleared",
            None,
            |fields| {
                fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                fields.insert("cleared".to_owned(), cleared.to_string());
            },
        );
        Ok(cleared)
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
        if self.vault.is_none() {
            return Err(CoreError::VaultNotOpen);
        }
        self.plugins.require_active(plugin_id)?;
        if !self.workspace_state.is_attached() || !self.is_workspace_state_enabled() {
            return Ok(None);
        }
        Ok(self.workspace_state.plugin_entry(plugin_id))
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
        self.require_open_vault_and_epoch(expected_vault_epoch)?;
        self.plugins.require_active(plugin_id)?;
        if !self.workspace_state.is_attached() || !self.is_workspace_state_enabled() {
            return Ok(false);
        }
        let max_bytes = self.workspace_state_quota_for_plugin(plugin_id);
        let bytes_written = self
            .workspace_state
            .save_plugin(plugin_id, version, data, max_bytes)?;
        self.record_log_lazy(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "workspace_state.plugin.saved",
            None,
            |fields| {
                fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                fields.insert("bytes".to_owned(), bytes_written.to_string());
            },
        );
        Ok(true)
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
        self.require_open_vault_and_epoch(expected_vault_epoch)?;
        if !self.workspace_state.is_attached() || !self.is_workspace_state_enabled() {
            return Ok(false);
        }
        let bytes_written = self.workspace_state.save_shell(version, data)?;
        self.record_log_lazy(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "workspace_state.shell.saved",
            None,
            |fields| {
                fields.insert("bytes".to_owned(), bytes_written.to_string());
            },
        );
        Ok(true)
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
        self.require_open_vault_and_epoch(update.expected_vault_epoch)?;
        if !self.workspace_state.is_attached() || !self.is_workspace_state_enabled() {
            return Ok(false);
        }
        let mut validated_plugins: BTreeMap<String, Option<(&WorkspaceStatePayload, usize)>> =
            BTreeMap::new();
        for (plugin_id, payload_option) in &update.plugins {
            self.plugins.require_active(plugin_id)?;
            let mapped = payload_option.as_ref().map(|payload| {
                let max_bytes = self.workspace_state_quota_for_plugin(plugin_id);
                (payload, max_bytes)
            });
            validated_plugins.insert(plugin_id.clone(), mapped);
        }
        let bytes_written = self
            .workspace_state
            .save_batch(update.shell.as_ref(), &validated_plugins)?;
        self.record_log_lazy(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "workspace_state.batch.saved",
            None,
            |fields| {
                fields.insert(
                    "plugin_count".to_owned(),
                    validated_plugins.len().to_string(),
                );
                fields.insert("bytes".to_owned(), bytes_written.to_string());
            },
        );
        Ok(true)
    }

    /// Clears active vault workspace state when `app.restore_workspace_state` is disabled,
    /// recording a structured warning if disk removal fails instead of failing config writes.
    pub(crate) fn clear_workspace_state_when_disabled(&mut self) {
        if self.is_workspace_state_enabled() {
            return;
        }
        if let Err(error) = self.workspace_state.clear_active() {
            self.record_log_lazy(
                LogLevel::Warn,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "workspace_state.clear_failed",
                None,
                |fields| {
                    fields.insert("error_code".to_owned(), error.code().to_owned());
                },
            );
        }
    }

    /// Returns whether workspace state persistence is enabled for the active vault (default `true`).
    #[must_use]
    pub(crate) fn is_workspace_state_enabled(&self) -> bool {
        self.config
            .document()
            .get_module_bool("app", "restore_workspace_state")
            .unwrap_or(true)
    }

    /// Verifies that a vault is currently open and matches `expected_vault_epoch` when supplied.
    fn require_open_vault_and_epoch(
        &self,
        expected_vault_epoch: Option<u64>,
    ) -> Result<(), CoreError> {
        if let Some(expected) = expected_vault_epoch {
            if self.session.vault_epoch() != expected {
                return Err(CoreError::StaleVaultEpoch);
            }
        }
        if self.vault.is_none() {
            return Err(CoreError::VaultNotOpen);
        }
        Ok(())
    }

    /// Resolves the maximum permitted workspace state byte quota for `plugin_id`.
    fn workspace_state_quota_for_plugin(&self, plugin_id: &str) -> usize {
        if self.plugins.is_core_plugin(plugin_id) {
            MAX_CORE_PLUGIN_STATE_BYTES
        } else {
            MAX_EXTERNAL_PLUGIN_STATE_BYTES
        }
    }
}

/// Resolves the maximum permitted workspace state byte quota while loading `workspace_state.json`.
///
/// Enforces [`MAX_EXTERNAL_PLUGIN_STATE_BYTES`] (`64 KiB`) for registered External plugins and
/// unknown non-`app-*` IDs while preserving [`MAX_CORE_PLUGIN_STATE_BYTES`] (`256 KiB`) for
/// verified Core plugins and Core `app-*` IDs temporarily excluded in skeleton mode.
#[must_use]
pub(crate) fn resolve_workspace_state_load_quota(
    plugins: &PluginRegistry,
    plugin_id: &str,
) -> usize {
    if plugins.is_core_plugin(plugin_id) {
        return MAX_CORE_PLUGIN_STATE_BYTES;
    }
    if plugins.contains_plugin(plugin_id) {
        return MAX_EXTERNAL_PLUGIN_STATE_BYTES;
    }
    if plugin_id.starts_with("app-") {
        MAX_CORE_PLUGIN_STATE_BYTES
    } else {
        MAX_EXTERNAL_PLUGIN_STATE_BYTES
    }
}
