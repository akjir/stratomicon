// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade for durable synchronization store inspection, conflict clearing,
//! plugin sync hook invocation, and `MutationOrigin::Sync` coordinator write helpers.
//!
//! Strictly imports only leaf `crate::sync::{conflict, error, store}` modules (never `sync::engine`
//! or `sync::mod`) to preserve `stratomicon-core`'s acyclic module DAG.

use std::collections::BTreeMap;

use stratomicon_plugin::{PluginSyncReconcileRequest, ResolvedSyncRules, SyncDecision};

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::events::{CoreEvent, MutationSource};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::mutation::{MutationOrigin, SyncWriteOutcome};
use crate::nom::EntityDetail;
use crate::revision::Revision;
use crate::sync::conflict::{SyncConflictReport, SyncStatusSnapshot};
use crate::sync::error::SyncError;
use crate::sync::store::SyncLocalStore;

impl CoreApi {
    /// Removes one resolved synchronization conflict by `conflict_id` from `.stratomicon/sync/conflicts.json`
    /// and emits [`CoreEvent::SyncConflictsChanged`] when a record was removed.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when no vault is open or updating the conflict store fails.
    pub fn clear_sync_conflict(&mut self, conflict_id: &str) -> Result<bool, SyncError> {
        let (removed, remaining_ids) = {
            let store = self.sync_store()?;
            store.clear_conflict(conflict_id)?
        };
        if removed {
            self.emit_sync_conflicts_changed(remaining_ids);
        }
        Ok(removed)
    }

    /// Returns an aggregate [`SyncStatusSnapshot`] for the currently open vault's local sync store.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when no vault is open or reading `.stratomicon/sync/` fails.
    pub fn get_sync_status(&self) -> Result<SyncStatusSnapshot, SyncError> {
        let store = self.sync_store()?;
        store.status_snapshot()
    }

    /// Invokes an active plugin's byte-based `on_sync_conflict` hook under active trust/WASM policy.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when the plugin is missing, inactive, lacks `sync:rules`,
    /// lacks WASM approval, or sandboxed execution fails.
    pub fn invoke_plugin_sync_hook(
        &self,
        plugin_id: &str,
        request: PluginSyncReconcileRequest<'_>,
    ) -> Result<SyncDecision, CoreError> {
        self.plugins.reconcile_via_plugin(plugin_id, request)
    }

    /// Lists all unresolved [`SyncConflictReport`] records stored in `.stratomicon/sync/conflicts.json`.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when no vault is open or reading `.stratomicon/sync/conflicts.json` fails.
    pub fn list_sync_conflicts(&self) -> Result<Vec<SyncConflictReport>, SyncError> {
        let store = self.sync_store()?;
        store.list_conflicts()
    }

    /// Deletes a local vault file through [`crate::mutation::MutationCoordinator`] tagged with
    /// [`MutationOrigin::Sync`] and OCC `expected_revision`.
    pub(crate) fn apply_sync_delete_file(
        &mut self,
        relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<(), CoreError> {
        let mut coordinator = self.mutation_coordinator(MutationOrigin::Sync)?;
        let _ = coordinator.delete_vault_file(relative_path, expected_revision)?;
        Ok(())
    }

    /// Moves or renames an indexed `.nom` entity through [`crate::mutation::MutationCoordinator`]
    /// tagged with [`MutationOrigin::Sync`] and OCC `expected_revision`.
    pub(crate) fn apply_sync_move_entity(
        &mut self,
        entity_id: &str,
        new_relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<EntityDetail, CoreError> {
        let mut coordinator = self.mutation_coordinator(MutationOrigin::Sync)?;
        coordinator.move_entity(entity_id, new_relative_path, expected_revision)
    }

    /// Writes synchronized raw bytes to `relative_path` through [`crate::mutation::MutationCoordinator`]
    /// tagged with [`MutationOrigin::Sync`] and strict OCC `expected_revision`.
    pub(crate) fn apply_sync_write(
        &mut self,
        relative_path: &str,
        bytes: &[u8],
        expected_revision: Option<&Revision>,
    ) -> Result<SyncWriteOutcome, CoreError> {
        let mut coordinator = self.mutation_coordinator(MutationOrigin::Sync)?;
        coordinator.apply_sync_write(relative_path, bytes, expected_revision)
    }

    /// Emits [`CoreEvent::SyncConflictsChanged`] tagged with [`MutationSource::Sync`].
    pub(crate) fn emit_sync_conflicts_changed(&mut self, mut conflict_ids: Vec<String>) {
        conflict_ids.sort_unstable();
        conflict_ids.dedup();
        let unresolved_count = conflict_ids.len();
        let vault_epoch = self.vault_session.vault_epoch();
        self.events.emit_and_notify(
            vault_epoch,
            MutationSource::Sync,
            CoreEvent::SyncConflictsChanged {
                conflict_ids,
                unresolved_count,
            },
        );
    }

    /// Records a structured diagnostic log entry under [`LogSubsystem::Sync`].
    pub(crate) fn record_sync_log(
        &mut self,
        level: LogLevel,
        event: &str,
        detail: Option<&str>,
        fields: &BTreeMap<String, String>,
    ) {
        let source = LogSource::CoreSubsystem(LogSubsystem::Sync);
        let recorded = self
            .logging
            .store_mut()
            .record(level, &source, event, fields, detail);
        if recorded {
            let summary = self.logging.store_mut().summary_counts();
            let vault_epoch = self.vault_session.vault_epoch();
            self.events.emit_and_notify(
                vault_epoch,
                MutationSource::Sync,
                CoreEvent::LogsUpdated {
                    error_count: summary.error_count,
                    revision: summary.revision,
                    total_entries: summary.total_entries,
                    warning_count: summary.warning_count,
                },
            );
        }
    }

    /// Resolves declarative plugin sync rules (`sync_strategy`, `on_conflict`, owner plugin ID) for `path`.
    #[must_use]
    pub(crate) fn sync_rules_for_path(&self, normalized_path: &str) -> ResolvedSyncRules {
        self.plugins.sync_rules_for(normalized_path)
    }

    /// Borrows the open vault's encapsulated [`SyncLocalStore`].
    pub(crate) fn sync_store(&self) -> Result<&SyncLocalStore, CoreError> {
        Ok(self.vault_session.open_vault_ref()?.sync_store())
    }
}
