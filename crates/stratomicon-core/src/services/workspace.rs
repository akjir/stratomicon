// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Internal workspace session state service ([`WorkspaceService`]) managing disposable per-vault
//! `workspace_state.json` persistence, plugin quotas, and epoch guards.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde_json::Value as JsonValue;
use stratomicon_plugin::PluginRegistry;

use crate::error::CoreError;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::workspace_state::{
    WorkspaceStateBatchUpdate, WorkspaceStateEntry, WorkspaceStateLoadOutcome,
    WorkspaceStatePayload, WorkspaceStateSnapshot, WorkspaceStateStore,
    MAX_CORE_PLUGIN_STATE_BYTES, MAX_EXTERNAL_PLUGIN_STATE_BYTES,
};

use super::telemetry::EventLogSink;

/// Compact vault-and-policy context passed into [`WorkspaceService`] operations.
#[derive(Clone, Copy)]
pub(crate) struct WorkspaceAccessContext {
    pub(crate) is_vault_open: bool,
    pub(crate) restore_enabled: bool,
    pub(crate) vault_epoch: u64,
}

/// Encapsulates per-vault disposable workspace and plugin session state storage.
pub(crate) struct WorkspaceService {
    store: WorkspaceStateStore,
}

impl WorkspaceService {
    /// Creates a detached workspace state service with no active vault.
    #[must_use]
    pub(crate) fn new() -> Self {
        Self {
            store: WorkspaceStateStore::new(),
        }
    }

    /// Returns the currently attached vault identifier when present.
    #[must_use]
    pub(crate) fn active_vault_id(&self) -> Option<&str> {
        self.store.active_vault_id()
    }

    /// Attaches disposable per-vault `workspace_state.json` fault-tolerantly after vault open.
    pub(crate) fn attach_vault(
        &mut self,
        vault_id: &str,
        state_path: Option<PathBuf>,
        restore_enabled: bool,
        plugins: &PluginRegistry,
        sink: &mut EventLogSink<'_>,
    ) {
        match self
            .store
            .attach_vault(vault_id, state_path, restore_enabled, &|plugin_id| {
                resolve_workspace_state_load_quota(plugins, plugin_id)
            }) {
            WorkspaceStateLoadOutcome::Empty => {}
            WorkspaceStateLoadOutcome::Loaded {
                dropped_entries,
                plugin_count,
            } => {
                if !dropped_entries.is_empty() {
                    sink.record_log_lazy(
                        LogLevel::Warn,
                        &LogSource::CoreSubsystem(LogSubsystem::Core),
                        "workspace_state.entries_dropped",
                        None,
                        |fields| {
                            fields.insert("dropped".to_owned(), dropped_entries.join(","));
                            fields.insert("vault_id".to_owned(), vault_id.to_owned());
                        },
                    );
                }
                sink.record_log_lazy(
                    LogLevel::Debug,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "workspace_state.loaded",
                    None,
                    |fields| {
                        fields.insert("plugin_count".to_owned(), plugin_count.to_string());
                        fields.insert("vault_id".to_owned(), vault_id.to_owned());
                    },
                );
            }
            WorkspaceStateLoadOutcome::Corrupt { reason } => {
                sink.record_log_lazy(
                    LogLevel::Warn,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "workspace_state.load_failed",
                    None,
                    |fields| {
                        fields.insert("reason".to_owned(), reason.to_owned());
                        fields.insert("vault_id".to_owned(), vault_id.to_owned());
                    },
                );
            }
        }
    }

    /// Clears all persisted workspace and plugin state for the currently active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open or [`CoreError::Io`] on failure.
    pub(crate) fn clear_workspace_state(
        &mut self,
        is_vault_open: bool,
        sink: &mut EventLogSink<'_>,
    ) -> Result<bool, CoreError> {
        if !is_vault_open {
            return Err(CoreError::VaultNotOpen);
        }
        let cleared = self.store.clear_active()?;
        let vault_id = self.store.active_vault_id();
        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "workspace_state.cleared",
            None,
            |fields| {
                fields.insert("cleared".to_owned(), cleared.to_string());
                if let Some(id) = vault_id {
                    fields.insert("vault_id".to_owned(), id.to_owned());
                }
            },
        );
        Ok(cleared)
    }

    /// Clears active vault workspace state when `app.restore_workspace_state` becomes disabled.
    pub(crate) fn clear_when_disabled(
        &mut self,
        restore_enabled: bool,
        sink: &mut EventLogSink<'_>,
    ) {
        if restore_enabled {
            return;
        }
        if let Err(error) = self.store.clear_active() {
            let vault_id = self.store.active_vault_id();
            sink.record_log_lazy(
                LogLevel::Warn,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "workspace_state.clear_failed",
                Some(error.public_message()),
                |fields| {
                    fields.insert("error_code".to_owned(), error.code().to_owned());
                    if let Some(id) = vault_id {
                        fields.insert("vault_id".to_owned(), id.to_owned());
                    }
                },
            );
        }
    }

    /// Detaches any active per-vault workspace state binding.
    pub(crate) fn detach_vault(&mut self) {
        self.store.detach_vault();
    }

    /// Returns the active vault's resolved workspace state snapshot.
    #[must_use]
    pub(crate) fn get_workspace_state(
        &self,
        restore_enabled: bool,
        vault_epoch: u64,
    ) -> WorkspaceStateSnapshot {
        let enabled = self.store.is_attached() && restore_enabled;
        self.store.snapshot(enabled, vault_epoch)
    }

    /// Clears only `plugin_id`'s workspace state entry for the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when closed, stale epoch, inactive plugin, or persistence fails.
    pub(crate) fn plugin_clear_workspace_state(
        &mut self,
        access: WorkspaceAccessContext,
        plugins: &PluginRegistry,
        plugin_id: &str,
        expected_vault_epoch: Option<u64>,
        sink: &mut EventLogSink<'_>,
    ) -> Result<bool, CoreError> {
        require_open_vault_and_epoch(
            access.is_vault_open,
            access.vault_epoch,
            expected_vault_epoch,
        )?;
        plugins.require_active(plugin_id)?;
        let cleared = self.store.clear_plugin(plugin_id)?;
        sink.record_log_lazy(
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
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] or [`CoreError::Plugin`] when inactive.
    pub(crate) fn plugin_get_workspace_state(
        &self,
        access: WorkspaceAccessContext,
        plugins: &PluginRegistry,
        plugin_id: &str,
    ) -> Result<Option<WorkspaceStateEntry>, CoreError> {
        if !access.is_vault_open {
            return Err(CoreError::VaultNotOpen);
        }
        plugins.require_active(plugin_id)?;
        if !self.store.is_attached() || !access.restore_enabled {
            return Ok(None);
        }
        Ok(self.store.plugin_entry(plugin_id))
    }

    /// Persists only `plugin_id`'s workspace state slice atomically for the currently open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when closed, stale epoch, inactive plugin, quota exceeded, or I/O fails.
    pub(crate) fn plugin_save_workspace_state(
        &mut self,
        access: WorkspaceAccessContext,
        plugins: &PluginRegistry,
        plugin_id: &str,
        payload: (u32, JsonValue, Option<u64>),
        sink: &mut EventLogSink<'_>,
    ) -> Result<bool, CoreError> {
        let (version, data, expected_vault_epoch) = payload;
        require_open_vault_and_epoch(
            access.is_vault_open,
            access.vault_epoch,
            expected_vault_epoch,
        )?;
        plugins.require_active(plugin_id)?;
        if !self.store.is_attached() || !access.restore_enabled {
            return Ok(false);
        }
        let max_bytes = workspace_state_quota_for_plugin(plugins, plugin_id);
        let bytes_written = match self.store.save_plugin(plugin_id, version, data, max_bytes) {
            Ok(bytes) => bytes,
            Err(error) => {
                log_workspace_save_failure(
                    sink,
                    "plugin",
                    Some(plugin_id),
                    self.store.active_vault_id(),
                    &error,
                );
                return Err(error);
            }
        };
        sink.record_log_lazy(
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
    /// # Errors
    ///
    /// Returns [`CoreError`] when closed, stale epoch, validation fails, or persistence fails.
    pub(crate) fn save_shell_workspace_state(
        &mut self,
        access: WorkspaceAccessContext,
        version: u32,
        data: JsonValue,
        expected_vault_epoch: Option<u64>,
        sink: &mut EventLogSink<'_>,
    ) -> Result<bool, CoreError> {
        require_open_vault_and_epoch(
            access.is_vault_open,
            access.vault_epoch,
            expected_vault_epoch,
        )?;
        if !self.store.is_attached() || !access.restore_enabled {
            return Ok(false);
        }
        let bytes_written = match self.store.save_shell(version, data) {
            Ok(bytes) => bytes,
            Err(error) => {
                log_workspace_save_failure(
                    sink,
                    "shell",
                    None,
                    self.store.active_vault_id(),
                    &error,
                );
                return Err(error);
            }
        };
        sink.record_log_lazy(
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
    /// # Errors
    ///
    /// Returns [`CoreError`] when closed, stale epoch, inactive plugin, quota exceeded, or I/O fails.
    pub(crate) fn save_workspace_state_batch(
        &mut self,
        access: WorkspaceAccessContext,
        plugins: &PluginRegistry,
        update: &WorkspaceStateBatchUpdate,
        sink: &mut EventLogSink<'_>,
    ) -> Result<bool, CoreError> {
        require_open_vault_and_epoch(
            access.is_vault_open,
            access.vault_epoch,
            update.expected_vault_epoch,
        )?;
        if !self.store.is_attached() || !access.restore_enabled {
            return Ok(false);
        }
        let mut validated_plugins: BTreeMap<String, Option<(&WorkspaceStatePayload, usize)>> =
            BTreeMap::new();
        for (plugin_id, payload_option) in &update.plugins {
            plugins.require_active(plugin_id)?;
            let mapped = payload_option.as_ref().map(|payload| {
                let max_bytes = workspace_state_quota_for_plugin(plugins, plugin_id);
                (payload, max_bytes)
            });
            validated_plugins.insert(plugin_id.clone(), mapped);
        }
        let bytes_written = match self
            .store
            .save_batch(update.shell.as_ref(), &validated_plugins)
        {
            Ok(bytes) => bytes,
            Err(error) => {
                log_workspace_save_failure(
                    sink,
                    "batch",
                    None,
                    self.store.active_vault_id(),
                    &error,
                );
                return Err(error);
            }
        };
        sink.record_log_lazy(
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
}

/// Logs a sanitized warning when persisting disposable per-vault workspace state fails.
fn log_workspace_save_failure(
    sink: &mut EventLogSink<'_>,
    slice: &str,
    plugin_id: Option<&str>,
    vault_id: Option<&str>,
    error: &CoreError,
) {
    sink.record_log_lazy(
        LogLevel::Warn,
        &LogSource::CoreSubsystem(LogSubsystem::Core),
        "workspace_state.save_failed",
        Some(error.public_message()),
        |fields| {
            fields.insert("slice".to_owned(), slice.to_owned());
            fields.insert("error_code".to_owned(), error.code().to_owned());
            if let Some(id) = plugin_id {
                fields.insert("plugin_id".to_owned(), id.to_owned());
            }
            if let Some(id) = vault_id {
                fields.insert("vault_id".to_owned(), id.to_owned());
            }
        },
    );
}

/// Verifies that a vault is currently open and matches `expected_vault_epoch` when supplied.
fn require_open_vault_and_epoch(
    is_vault_open: bool,
    vault_epoch: u64,
    expected_vault_epoch: Option<u64>,
) -> Result<(), CoreError> {
    if let Some(expected) = expected_vault_epoch {
        if vault_epoch != expected {
            return Err(CoreError::StaleVaultEpoch);
        }
    }
    if !is_vault_open {
        return Err(CoreError::VaultNotOpen);
    }
    Ok(())
}

/// Resolves the maximum permitted workspace state byte quota while loading `workspace_state.json`.
#[must_use]
fn resolve_workspace_state_load_quota(plugins: &PluginRegistry, plugin_id: &str) -> usize {
    if plugins.is_known_core_plugin(plugin_id) {
        MAX_CORE_PLUGIN_STATE_BYTES
    } else {
        MAX_EXTERNAL_PLUGIN_STATE_BYTES
    }
}

/// Resolves the maximum permitted workspace state byte quota for an active `plugin_id`.
fn workspace_state_quota_for_plugin(plugins: &PluginRegistry, plugin_id: &str) -> usize {
    if plugins.is_core_plugin(plugin_id) {
        MAX_CORE_PLUGIN_STATE_BYTES
    } else {
        MAX_EXTERNAL_PLUGIN_STATE_BYTES
    }
}
