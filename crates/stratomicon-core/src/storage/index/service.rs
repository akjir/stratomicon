// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Encapsulated disposable `SQLite` index service ([`IndexService`]) separating read-only query
//! operations from index write, swap, targeted single-file repair, rebuild escalation, and startup
//! crash-recovery transitions.

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::Arc;

use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_library::{generate_unique_entity_id, is_valid_entity_id};
use stratomicon_ruleset::{CompiledRegistry, ValidationReport};

use crate::error::CoreError;
use crate::fs_util::{read_regular_file_bounded_utf8, rename_with_retry, FileStatSignature};
use crate::index_health::{IndexHealthSnapshot, IndexHealthStatus, IndexRepairAction};
use crate::nom::{BacklinkEntry, EntitySummary, IndexStats, OutgoingLinkEntry};
use crate::query_engine::{QueryResult, VaultQuery};
use crate::revision::Revision;
use crate::runtime::{RelativeNomPath, INTERNAL_METADATA_DIRECTORY};

use super::ledger::{
    recovery_ledger_path, sanitize_index_error, IndexHealthTracker, RecoveryLedgerLoadOutcome,
    RecoveryLedgerState,
};
use super::read_pool::IndexReadPool;
use super::rebuild::{
    cleanup_orphaned_staging_files, cleanup_sqlite_files, next_staging_sequence,
    remove_sqlite_sidecar_files, PreparedIndexRebuild, SWAP_BACKUP_PREFIX,
};
use super::schema::{
    discover_nom_files_under, EntityFilter, EntityPage, EntityPathMetadata, INDEX_FILE_NAME,
};
use super::store::VaultIndex;

/// Structured report returned by [`crate::CoreApi::repair_index`] describing the recovery strategy
/// executed and the resulting index health and aggregate statistics.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IndexRepairReport {
    /// Recovery action performed (`none`, `single_file_repair`, or `full_rebuild`).
    pub action: IndexRepairAction,
    /// Updated observable consistency snapshot of the `SQLite` index.
    pub health: IndexHealthSnapshot,
    /// Vault-relative paths and folder prefixes repaired during targeted single-file repair.
    pub repaired_paths: Vec<String>,
    /// Refreshed aggregate `SQLite` index statistics (zeroed when the index remains `Degraded`).
    pub stats: IndexStats,
}

/// Summary of startup crash-recovery work executed while opening an active vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct StartupRecoveryOutcome {
    /// Recovery strategy applied on startup (`none`, `single_file_repair`, or `full_rebuild`).
    pub(crate) action: IndexRepairAction,
    /// Sanitized diagnostic explaining why recovery ran or why the index entered `Degraded`.
    pub(crate) diagnostic: Option<String>,
    /// True when crash recovery, corruption rebuild, or degradation occurred during open.
    pub(crate) had_recovery_or_degradation: bool,
    /// Resulting observable consistency snapshot after startup recovery completed.
    pub(crate) health: IndexHealthSnapshot,
}

/// Deterministic fault-injection modes used exclusively by unit tests in `stratomicon-core`.
#[cfg(test)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum InjectedIndexFault {
    /// Fail every full staging rebuild attempt to exercise deterministic `Degraded` transitions.
    FailFullRebuild,
}

/// Encapsulates all disposable `SQLite` index queries, consistency state tracking, and mutations
/// for a single open vault.
///
/// Read methods take `&self` exclusively (serving `QueryService`, `DocumentService` reads, and
/// Stage 1 validation), while index mutations take `&mut self` (invoked from Stage 4 of
/// `MutationCoordinator` and `VaultSession` repair/rebuild/lifecycle transitions).
pub(crate) struct IndexService {
    database_path: PathBuf,
    health: IndexHealthTracker,
    index: Option<VaultIndex>,
    #[cfg(test)]
    injected_fault: Option<InjectedIndexFault>,
    read_pool: Arc<IndexReadPool>,
    vault_root: PathBuf,
}

impl IndexService {
    /// Opens the disposable `SQLite` index for `vault_root` with automatic startup crash recovery:
    ///
    /// - **Case A (Clean):** No recovery ledger and intact `SQLite` -> normal incremental sync -> `Current`.
    /// - **Case B (Stage 3->4 Crash):** Recovery ledger holds dirty paths/prefixes with intact `SQLite`
    ///   and matching ruleset fingerprint -> targeted single-file/prefix repair -> `Current` (or
    ///   escalates to Case C if targeted repair fails).
    /// - **Case C (Interrupted Rebuild / Corrupt Ledger or DB):** `rebuilding` marker, corrupt ledger,
    ///   missing/corrupt `SQLite` file, or failed integrity check -> atomic staging rebuild -> `Current`,
    ///   falling back honestly to `Degraded` without panicking if rebuilding also fails.
    #[must_use]
    pub(crate) fn open_with_recovery(
        vault_root: &Path,
        registry: &CompiledRegistry,
    ) -> (Self, StartupRecoveryOutcome) {
        cleanup_orphaned_staging_files(vault_root);
        let database_path = vault_root
            .join(INTERNAL_METADATA_DIRECTORY)
            .join(INDEX_FILE_NAME);
        let ledger_path = recovery_ledger_path(vault_root);

        match RecoveryLedgerState::load(&ledger_path) {
            RecoveryLedgerLoadOutcome::Clean => {
                Self::open_case_a_clean(vault_root, database_path, registry)
            }
            RecoveryLedgerLoadOutcome::Loaded(ledger)
                if !ledger.rebuilding && !ledger.full_rebuild_required =>
            {
                Self::open_case_b_dirty_ledger(vault_root, database_path, ledger, registry)
            }
            RecoveryLedgerLoadOutcome::Loaded(_) => Self::open_case_c_full_rebuild(
                vault_root,
                database_path,
                registry,
                "Recovered from interrupted SQLite index rebuild.".to_owned(),
            ),
            RecoveryLedgerLoadOutcome::Corrupt(reason) => {
                Self::open_case_c_full_rebuild(vault_root, database_path, registry, reason)
            }
        }
    }

    // --- Read-only index queries (`&self`) ---

    /// Generates a vault-unique 10-character Base62 `<entity_id>` against the current index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::DuplicateEntityId`] when collision-free allocation exhausts attempts,
    /// or [`CoreError::IndexDegraded`] when the index is degraded.
    pub(crate) fn allocate_unique_entity_id(&self) -> Result<String, CoreError> {
        let index = self.require_index()?;
        generate_unique_entity_id(|candidate| {
            index.find_relative_path(candidate).ok().flatten().is_some()
        })
        .ok_or(CoreError::DuplicateEntityId)
    }

    /// Executes a structured, schema-aware [`VaultQuery`] against the active index, rejecting both
    /// [`IndexHealthStatus::Degraded`] and [`IndexHealthStatus::Rebuilding`] with
    /// [`CoreError::IndexDegraded`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`], [`CoreError::InvalidQuery`], or
    /// [`CoreError::IndexFailure`].
    pub(crate) fn execute_vault_query(
        &self,
        query: &VaultQuery,
        registry: &CompiledRegistry,
    ) -> Result<QueryResult, CoreError> {
        let health_status = self.health.status();
        if matches!(
            health_status,
            IndexHealthStatus::Degraded | IndexHealthStatus::Rebuilding
        ) {
            return Err(CoreError::IndexDegraded);
        }
        self.require_index()?
            .execute_vault_query(query, registry, health_status)
    }

    /// Looks up the stable entity ID associated with a normalized relative `.nom` path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn find_entity_id_by_path(
        &self,
        relative_path: &str,
    ) -> Result<Option<String>, CoreError> {
        self.require_index()?.find_entity_id_by_path(relative_path)
    }

    /// Looks up the current relative `.nom` path for a stable entity ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`], [`CoreError::IndexFailure`], or path validation error.
    pub(crate) fn find_relative_path(
        &self,
        entity_id: &str,
    ) -> Result<Option<RelativeNomPath>, CoreError> {
        self.require_index()?.find_relative_path(entity_id)
    }

    /// Lists all incoming backlinks targeting `target_entity_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn get_backlinks(
        &self,
        target_entity_id: &str,
    ) -> Result<Vec<BacklinkEntry>, CoreError> {
        self.require_index()?.get_backlinks(target_entity_id)
    }

    /// Lists all outgoing links emitted by `source_entity_id` with live target resolution.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn get_outgoing_links(
        &self,
        source_entity_id: &str,
    ) -> Result<Vec<OutgoingLinkEntry>, CoreError> {
        self.require_index()?.get_outgoing_links(source_entity_id)
    }

    /// Computes aggregate entity, per-directive, block, and link counts stamped with current index health.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn get_stats(&self) -> Result<IndexStats, CoreError> {
        let mut stats = self.require_index()?.get_stats()?;
        stats.index_status = self.health.status();
        Ok(stats)
    }

    /// Returns true when an open `SQLite` connection handle is currently live.
    #[must_use]
    pub(crate) const fn has_live_connection(&self) -> bool {
        self.index.is_some()
    }

    /// Returns a cloned snapshot of the current observable `SQLite` index consistency state.
    #[must_use]
    pub(crate) fn health_snapshot(&self) -> IndexHealthSnapshot {
        self.health.snapshot()
    }

    /// Returns the current observable [`IndexHealthStatus`].
    #[must_use]
    pub(crate) const fn health_status(&self) -> IndexHealthStatus {
        self.health.status()
    }

    /// Returns true when the `SQLite` index is currently in [`IndexHealthStatus::Degraded`] or unavailable.
    #[must_use]
    pub(crate) const fn is_degraded(&self) -> bool {
        matches!(self.health.status(), IndexHealthStatus::Degraded) || self.index.is_none()
    }

    /// Lists all indexed entities up to [`super::MAX_VAULT_FILES`] for full vault snapshots.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn list_all_entities(&self) -> Result<Vec<EntitySummary>, CoreError> {
        self.require_index()?.list_all_entities()
    }

    /// Lists or searches indexed entities matching `filter`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`], [`CoreError::InvalidIdentifier`], or [`CoreError::IndexFailure`].
    pub(crate) fn list_entities(
        &self,
        filter: &EntityFilter,
    ) -> Result<Vec<EntitySummary>, CoreError> {
        self.require_index()?.list_entities(filter)
    }

    /// Lists or searches indexed entities matching `filter` with deterministic pagination metadata.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`], [`CoreError::InvalidIdentifier`], or [`CoreError::IndexFailure`].
    pub(crate) fn list_entities_page(
        &self,
        filter: &EntityFilter,
    ) -> Result<EntityPage, CoreError> {
        self.require_index()?.list_entities_page(filter)
    }

    /// Lists lightweight `(relative_path, id, directive)` metadata for every indexed `.nom` entity.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn list_entity_path_metadata(&self) -> Result<Vec<EntityPathMetadata>, CoreError> {
        self.require_index()?.list_entity_path_metadata()
    }

    /// Lists lightweight `(relative_path, id, directive)` metadata for indexed `.nom` entities
    /// nested under `folder_prefix`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn list_entity_path_metadata_in_folder(
        &self,
        folder_prefix: &str,
    ) -> Result<Vec<EntityPathMetadata>, CoreError> {
        self.require_index()?
            .list_entity_path_metadata_in_folder(folder_prefix)
    }

    /// Clones a shared reference to the WAL read-only connection pool for parallel readers.
    #[must_use]
    pub(crate) fn read_pool_arc(&self) -> Arc<IndexReadPool> {
        Arc::clone(&self.read_pool)
    }

    /// Synchronizes current index availability and [`IndexHealthSnapshot`] into the read pool.
    pub(crate) fn sync_read_pool_state(&self) {
        self.read_pool
            .update_state(self.index.is_some(), self.health.snapshot());
    }

    /// Plans and validates relative-path updates for all indexed `.nom` files under `old_folder`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`], [`CoreError::InvalidRelativeNomPath`], or [`CoreError::IndexFailure`].
    pub(crate) fn plan_folder_prefix_rename(
        &self,
        old_folder: &str,
        new_folder: &str,
    ) -> Result<Vec<(String, RelativeNomPath)>, CoreError> {
        self.require_index()?
            .plan_folder_prefix_rename(old_folder, new_folder)
    }

    /// Captures an immutable off-lock staging rebuild plan for this open vault index.
    #[must_use]
    pub(crate) fn prepare_rebuild(
        &self,
        vault_epoch: u64,
        content_revision: u64,
        root_directory: PathBuf,
        rulesets: Arc<CompiledRegistry>,
    ) -> PreparedIndexRebuild {
        PreparedIndexRebuild::new(
            vault_epoch,
            content_revision,
            root_directory,
            self.database_path.clone(),
            rulesets,
        )
    }

    /// Validates `entity_id` syntax and returns its indexed relative path or [`CoreError::EntityNotFound`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidIdentifier`], [`CoreError::EntityNotFound`],
    /// [`CoreError::IndexDegraded`], or [`CoreError::IndexFailure`].
    pub(crate) fn require_relative_path(
        &self,
        entity_id: &str,
    ) -> Result<RelativeNomPath, CoreError> {
        if !is_valid_entity_id(entity_id) {
            return Err(CoreError::InvalidIdentifier);
        }
        self.require_index()?
            .find_relative_path(entity_id)?
            .ok_or(CoreError::EntityNotFound)
    }

    // --- Index write, repair, and lifecycle mutations (`&mut self`) ---

    /// Applies pre-validated `(entity_id, new_relative_path)` rewrites inside one atomic transaction.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn apply_folder_prefix_rename(
        &mut self,
        updates: &[(String, RelativeNomPath)],
    ) -> Result<(), CoreError> {
        self.require_index_mut()?
            .apply_folder_prefix_rename(updates)
    }

    /// Transitions the tracker into [`IndexHealthStatus::Rebuilding`] and writes the rebuild marker.
    pub(crate) fn begin_rebuilding(&mut self) -> Option<IndexHealthSnapshot> {
        let changed = self.health.begin_rebuilding();
        self.sync_read_pool_state();
        changed
    }

    /// Removes all indexed entities located directly or recursively inside `folder_prefix`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn delete_entities_in_folder(
        &mut self,
        folder_prefix: &str,
    ) -> Result<usize, CoreError> {
        self.require_index_mut()?
            .delete_entities_in_folder(folder_prefix)
    }

    /// Removes a single entity and its cascaded field, block, and link rows from the index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn delete_entity(&mut self, entity_id: &str) -> Result<(), CoreError> {
        self.require_index_mut()?.delete_entity(entity_id)
    }

    /// Restores pre-rebuild status (`Current` or `Dirty`) after an aborted staging swap left a
    /// verified live `SQLite` connection intact.
    pub(crate) fn finish_aborted_rebuild_with_live_index(&mut self) -> Option<IndexHealthSnapshot> {
        let changed = self.health.finish_aborted_rebuild_with_live_index();
        self.sync_read_pool_state();
        changed
    }

    /// Borrows the mutable [`IndexHealthTracker`] for Stage 3/4 commit-point coordination.
    #[must_use]
    pub(crate) fn health_tracker_mut(&mut self) -> &mut IndexHealthTracker {
        &mut self.health
    }

    /// Transitions the tracker to [`IndexHealthStatus::Degraded`] with a sanitized diagnostic error.
    pub(crate) fn mark_degraded(&mut self, sanitized_error: String) -> Option<IndexHealthSnapshot> {
        let changed = self.health.mark_degraded(sanitized_error);
        self.sync_read_pool_state();
        changed
    }

    /// Rebuilds the disposable `SQLite` cache completely from `vault_root` in place.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when scanning or updating `SQLite` fails.
    pub(crate) fn rebuild_from_vault_directory(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
    ) -> Result<IndexStats, CoreError> {
        let mut stats = self
            .require_index_mut()?
            .rebuild_from_vault_directory(vault_root, registry)?;
        let _ = self.health.mark_current();
        self.sync_read_pool_state();
        stats.index_status = self.health.status();
        Ok(stats)
    }

    /// Executes targeted single-file/prefix repair or escalates to a full atomic staging rebuild,
    /// invoking `on_transition` whenever the observable [`IndexHealthSnapshot`] changes.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if targeted repair fails and fallback full staging rebuild also fails
    /// (in which case the index remains honestly in [`IndexHealthStatus::Degraded`]).
    pub(crate) fn repair_index(
        &mut self,
        registry: &CompiledRegistry,
        force_rebuild: bool,
        mut on_transition: impl FnMut(&IndexHealthSnapshot),
    ) -> Result<IndexRepairReport, CoreError> {
        let ledger = self.health.ledger_state();
        if !force_rebuild
            && self.health.status() == IndexHealthStatus::Current
            && ledger.is_clean()
            && self.index.is_some()
        {
            return Ok(IndexRepairReport {
                action: IndexRepairAction::None,
                health: self.health.snapshot(),
                repaired_paths: Vec::new(),
                stats: self.get_stats()?,
            });
        }

        let requires_full_rebuild = force_rebuild
            || self.index.is_none()
            || self.health.status() == IndexHealthStatus::Degraded
            || ledger.full_rebuild_required
            || ledger.rebuilding;
        if requires_full_rebuild {
            return self.execute_full_rebuild_with_transitions(registry, &mut on_transition);
        }

        if let Some(index) = self.index.as_ref() {
            if index.check_integrity().is_err() {
                return self.execute_full_rebuild_with_transitions(registry, &mut on_transition);
            }
        }

        match self.repair_dirty_entries(registry) {
            Ok(repaired_paths) => {
                if let Some(updated) = self.health.mark_current() {
                    on_transition(&updated);
                }
                self.sync_read_pool_state();
                let stats = self.get_stats()?;
                Ok(IndexRepairReport {
                    action: IndexRepairAction::SingleFileRepair,
                    health: self.health.snapshot(),
                    repaired_paths,
                    stats,
                })
            }
            Err(_) => self.execute_full_rebuild_with_transitions(registry, &mut on_transition),
        }
    }

    /// Atomically replaces the live `SQLite` database with a finalized staging file, reopens it,
    /// executes `on_swapped` (such as post-swap catch-up sync), and marks index health `Current`
    /// while holding the [`IndexReadPool`] drain guard so parallel readers only wake once catch-up
    /// sync and `Current` health are published.
    ///
    /// Drains all pooled/active parallel read handles before replacing the database file so Windows
    /// never encounters `ERROR_SHARING_VIOLATION`, restoring any valid backup on failure.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`], [`CoreError::Io`], or [`CoreError::IndexFailure`].
    pub(crate) fn swap_built_staging_index_and_finalize<T, F>(
        &mut self,
        database_path: &Path,
        staging_path: &Path,
        on_swapped: F,
    ) -> Result<(T, Option<IndexHealthSnapshot>), CoreError>
    where
        F: FnOnce(&mut Self) -> Result<T, CoreError>,
    {
        if self.database_path != database_path {
            return Err(CoreError::StaleVaultEpoch);
        }
        if let Ok(metadata) = fs::symlink_metadata(database_path) {
            if !metadata.file_type().is_file() {
                cleanup_sqlite_files(staging_path);
                return Err(CoreError::Io(std::io::Error::new(
                    ErrorKind::InvalidInput,
                    "SQLite index target path is not a regular file",
                )));
            }
        }

        let read_pool = Arc::clone(&self.read_pool);
        let drain_guard = read_pool.begin_drain();
        if let Some(previous_index) = self.index.take() {
            let _ = previous_index.finalize_for_rename();
        }
        let _ = remove_sqlite_sidecar_files(database_path);

        let sequence = next_staging_sequence();
        let backup_path = database_path.with_file_name(format!(
            "{SWAP_BACKUP_PREFIX}{}-{sequence}.sqlite3",
            process::id()
        ));
        let had_live_db = match rename_with_retry(database_path, &backup_path) {
            Ok(()) => true,
            Err(error) if error.kind() == ErrorKind::NotFound => false,
            Err(error) => {
                if let Ok(restored) = VaultIndex::open(database_path) {
                    self.index = Some(restored);
                }
                drain_guard.finish(self.index.is_some(), self.health.snapshot());
                return Err(CoreError::Io(error));
            }
        };

        if let Err(rename_error) = rename_with_retry(staging_path, database_path) {
            cleanup_sqlite_files(staging_path);
            self.restore_live_index_from_backup(database_path, &backup_path, had_live_db);
            drain_guard.finish(self.index.is_some(), self.health.snapshot());
            return Err(CoreError::Io(rename_error));
        }

        let _ = remove_sqlite_sidecar_files(database_path);
        match VaultIndex::open(database_path) {
            Ok(opened) => {
                self.index = Some(opened);
                cleanup_sqlite_files(&backup_path);
                match on_swapped(self) {
                    Ok(value) => {
                        let health_change = self.health.mark_current();
                        drain_guard.finish(true, self.health.snapshot());
                        Ok((value, health_change))
                    }
                    Err(error) => {
                        drain_guard.finish(self.index.is_some(), self.health.snapshot());
                        Err(error)
                    }
                }
            }
            Err(open_error) => {
                cleanup_sqlite_files(database_path);
                self.restore_live_index_from_backup(database_path, &backup_path, had_live_db);
                drain_guard.finish(self.index.is_some(), self.health.snapshot());
                Err(open_error)
            }
        }
    }

    /// Incrementally synchronizes any files modified since the last index sync and returns fresh stats.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when scanning or updating `SQLite` fails.
    pub(crate) fn sync_from_vault_directory(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
    ) -> Result<IndexStats, CoreError> {
        let mut stats = self
            .require_index_mut()?
            .sync_from_vault_directory(vault_root, registry)?;
        stats.index_status = self.health.status();
        Ok(stats)
    }

    /// Releases unused `SQLite` page cache memory, evicts idle read-pool connections, and
    /// passively checkpoints WAL frames.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn trim_memory(&mut self) -> Result<(), CoreError> {
        self.read_pool.clear_idle();
        self.require_index_mut()?.trim_memory()
    }

    /// Updates an indexed entity's `relative_path`, `title_plain`, and file stat signature in place.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn update_entity_path(
        &mut self,
        entity_id: &str,
        new_relative_path: &RelativeNomPath,
        stat: FileStatSignature,
    ) -> Result<(), CoreError> {
        self.require_index_mut()?
            .update_entity_path(entity_id, new_relative_path, stat)
    }

    /// Inserts or replaces a single entity, its fields, block tree, and extracted links atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn upsert_entity(
        &mut self,
        relative_path: &RelativeNomPath,
        file: &FileNode,
        registry: &CompiledRegistry,
        stat: FileStatSignature,
        revision: &str,
    ) -> Result<(), CoreError> {
        self.upsert_entity_with_validation(relative_path, file, registry, stat, revision, None)
    }

    /// Inserts or replaces a single entity atomically, reusing an already-computed Layer 2
    /// [`ValidationReport`] when supplied by the mutation pipeline.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn upsert_entity_with_validation(
        &mut self,
        relative_path: &RelativeNomPath,
        file: &FileNode,
        registry: &CompiledRegistry,
        stat: FileStatSignature,
        revision: &str,
        validation: Option<&ValidationReport>,
    ) -> Result<(), CoreError> {
        self.require_index_mut()?.upsert_entity_with_validation(
            relative_path,
            file,
            registry,
            stat,
            revision,
            validation,
        )
    }

    /// Installs a deterministic fault-injection mode for unit tests in `stratomicon-core`.
    #[cfg(test)]
    pub(crate) fn set_injected_fault(&mut self, fault: Option<InjectedIndexFault>) {
        self.injected_fault = fault;
    }

    // --- Internal startup recovery, targeted repair, and rebuild escalation helpers ---

    /// Case A startup path: no recovery ledger -> verify `SQLite` integrity and run incremental sync,
    /// escalating automatically to Case C full staging rebuild on corruption or open failure.
    fn open_case_a_clean(
        vault_root: &Path,
        database_path: PathBuf,
        registry: &CompiledRegistry,
    ) -> (Self, StartupRecoveryOutcome) {
        let open_result = VaultIndex::open(&database_path).and_then(|mut index| {
            index.check_integrity()?;
            let _ = index.sync_from_vault_directory(vault_root, registry)?;
            Ok(index)
        });
        match open_result {
            Ok(index) => {
                let health = IndexHealthTracker::new(vault_root);
                let snapshot = health.snapshot();
                let read_pool = Arc::new(IndexReadPool::new(
                    database_path.clone(),
                    true,
                    snapshot.clone(),
                ));
                (
                    Self {
                        database_path,
                        health,
                        index: Some(index),
                        #[cfg(test)]
                        injected_fault: None,
                        read_pool,
                        vault_root: vault_root.to_path_buf(),
                    },
                    StartupRecoveryOutcome {
                        action: IndexRepairAction::None,
                        diagnostic: None,
                        had_recovery_or_degradation: false,
                        health: snapshot,
                    },
                )
            }
            Err(error) => Self::open_case_c_full_rebuild(
                vault_root,
                database_path,
                registry,
                sanitize_index_error(&error),
            ),
        }
    }

    /// Case B startup path: dirty recovery ledger without rebuild flag -> run targeted single-file
    /// and folder-prefix repair when `SQLite` is intact and ruleset fingerprint matches, or escalate
    /// cleanly to Case C full staging rebuild.
    fn open_case_b_dirty_ledger(
        vault_root: &Path,
        database_path: PathBuf,
        ledger: RecoveryLedgerState,
        registry: &CompiledRegistry,
    ) -> (Self, StartupRecoveryOutcome) {
        let open_result = VaultIndex::open(&database_path).and_then(|index| {
            index.check_integrity()?;
            let current_rulesets = index.is_ruleset_fingerprint_current(registry)?;
            Ok((index, current_rulesets))
        });

        let (index, current_rulesets) = match open_result {
            Ok(pair) => pair,
            Err(error) => {
                return Self::open_case_c_full_rebuild(
                    vault_root,
                    database_path,
                    registry,
                    sanitize_index_error(&error),
                );
            }
        };
        if !current_rulesets {
            let _ = index.finalize_for_rename();
            return Self::open_case_c_full_rebuild(
                vault_root,
                database_path,
                registry,
                "Active rulesets changed while pending index recovery entries existed.".to_owned(),
            );
        }

        let health = IndexHealthTracker::from_loaded_ledger(
            vault_root,
            ledger,
            IndexHealthStatus::Dirty,
            Some("Recovered pending index entries from previous session.".to_owned()),
        );
        let read_pool = Arc::new(IndexReadPool::new(
            database_path.clone(),
            true,
            health.snapshot(),
        ));
        let mut service = Self {
            database_path,
            health,
            index: Some(index),
            #[cfg(test)]
            injected_fault: None,
            read_pool,
            vault_root: vault_root.to_path_buf(),
        };
        let case_b_outcome = service
            .repair_dirty_entries(registry)
            .and_then(|repaired_paths| {
                let _ = service.sync_from_vault_directory(vault_root, registry)?;
                Ok(repaired_paths)
            });
        if let Ok(repaired_paths) = case_b_outcome {
            let _ = service.health.mark_current();
            service.sync_read_pool_state();
            let snapshot = service.health.snapshot();
            let outcome = StartupRecoveryOutcome {
                action: IndexRepairAction::SingleFileRepair,
                diagnostic: Some(format!(
                    "Recovered {} pending index path(s) on vault open.",
                    repaired_paths.len()
                )),
                had_recovery_or_degradation: true,
                health: snapshot,
            };
            (service, outcome)
        } else {
            let mut outcome_diagnostic =
                "Targeted startup repair failed; escalated to full index rebuild.".to_owned();
            if let Err(rebuild_error) =
                service.execute_full_rebuild_with_transitions(registry, &mut |_| {})
            {
                outcome_diagnostic = sanitize_index_error(&rebuild_error);
            }
            let snapshot = service.health.snapshot();
            let outcome = StartupRecoveryOutcome {
                action: IndexRepairAction::FullRebuild,
                diagnostic: Some(outcome_diagnostic),
                had_recovery_or_degradation: true,
                health: snapshot,
            };
            (service, outcome)
        }
    }

    /// Case C startup path: rebuild `SQLite` atomically from `.nom` files on disk, entering
    /// `Degraded` cleanly if rebuilding fails.
    fn open_case_c_full_rebuild(
        vault_root: &Path,
        database_path: PathBuf,
        registry: &CompiledRegistry,
        reason: String,
    ) -> (Self, StartupRecoveryOutcome) {
        let health = IndexHealthTracker::new(vault_root);
        let read_pool = Arc::new(IndexReadPool::new(
            database_path.clone(),
            false,
            health.snapshot(),
        ));
        let mut service = Self {
            database_path,
            health,
            index: None,
            #[cfg(test)]
            injected_fault: None,
            read_pool,
            vault_root: vault_root.to_path_buf(),
        };
        let diagnostic = match service.execute_full_rebuild_with_transitions(registry, &mut |_| {})
        {
            Ok(_) => Some(reason),
            Err(error) => Some(sanitize_index_error(&error)),
        };
        let snapshot = service.health.snapshot();
        let outcome = StartupRecoveryOutcome {
            action: IndexRepairAction::FullRebuild,
            diagnostic,
            had_recovery_or_degradation: true,
            health: snapshot,
        };
        (service, outcome)
    }

    /// Executes an atomic staging rebuild (`Rebuilding -> Current | Degraded`) while emitting
    /// health transition callbacks.
    fn execute_full_rebuild_with_transitions(
        &mut self,
        registry: &CompiledRegistry,
        on_transition: &mut impl FnMut(&IndexHealthSnapshot),
    ) -> Result<IndexRepairReport, CoreError> {
        if let Some(rebuilding_snapshot) = self.health.begin_rebuilding() {
            on_transition(&rebuilding_snapshot);
        }
        self.sync_read_pool_state();

        #[cfg(test)]
        if self.injected_fault == Some(InjectedIndexFault::FailFullRebuild) {
            let error = CoreError::IndexFailure(Box::new(std::io::Error::other(
                "Injected full index rebuild failure.",
            )));
            self.index = None;
            if let Some(degraded) = self.health.mark_degraded(sanitize_index_error(&error)) {
                on_transition(&degraded);
            }
            self.sync_read_pool_state();
            return Err(error);
        }

        let staging_result = PreparedIndexRebuild::new(
            0,
            0,
            self.vault_root.clone(),
            self.database_path.clone(),
            Arc::new(registry.clone()),
        )
        .build_staging()
        .and_then(|mut built| {
            let database_path = built.database_path().to_path_buf();
            let staging_path = built.staging_path().to_path_buf();
            let ((), current_snapshot) =
                self.swap_built_staging_index_and_finalize(&database_path, &staging_path, |_| {
                    built.mark_committed();
                    Ok(())
                })?;
            Ok(current_snapshot)
        });

        match staging_result {
            Ok(current_snapshot) => {
                if let Some(snapshot) = current_snapshot {
                    on_transition(&snapshot);
                }
                let stats = self.get_stats()?;
                Ok(IndexRepairReport {
                    action: IndexRepairAction::FullRebuild,
                    health: self.health.snapshot(),
                    repaired_paths: Vec::new(),
                    stats,
                })
            }
            Err(error) => {
                self.index = None;
                let sanitized = sanitize_index_error(&error);
                if let Some(degraded_snapshot) = self.health.mark_degraded(sanitized) {
                    on_transition(&degraded_snapshot);
                }
                self.sync_read_pool_state();
                Err(error)
            }
        }
    }

    /// Repairs all dirty folder prefixes and dirty file paths currently recorded in the ledger
    /// without rebuilding unaffected vault files.
    fn repair_dirty_entries(
        &mut self,
        registry: &CompiledRegistry,
    ) -> Result<Vec<String>, CoreError> {
        let ledger = self.health.ledger_state();
        let mut prefixes: Vec<String> = ledger.dirty_prefixes.into_iter().collect();
        // Process vanished folders before existing folders so moved subtrees drop old rows first.
        prefixes.sort_by(|left, right| {
            let left_exists = self.vault_root.join(left).is_dir();
            let right_exists = self.vault_root.join(right).is_dir();
            left_exists.cmp(&right_exists).then_with(|| left.cmp(right))
        });

        let mut repaired_paths = Vec::new();
        for prefix in prefixes {
            let mut prefix_repaired = self.repair_single_prefix(&prefix, registry)?;
            self.health.clear_repaired_prefix(&prefix);
            repaired_paths.append(&mut prefix_repaired);
        }

        let paths: Vec<String> = ledger.dirty_paths.into_iter().collect();
        for relative_path in paths {
            self.repair_single_path(&relative_path, registry)?;
            self.health.clear_repaired_path(&relative_path);
            repaired_paths.push(relative_path);
        }
        self.health.persist_ledger()?;
        Ok(repaired_paths)
    }

    /// Synchronizes one dirty vault-relative `.nom` file path against disk (upsert or orphan delete).
    fn repair_single_path(
        &mut self,
        raw_relative_path: &str,
        registry: &CompiledRegistry,
    ) -> Result<(), CoreError> {
        let Ok(relative_path) = RelativeNomPath::parse(raw_relative_path) else {
            return Ok(());
        };
        let absolute_path = self.vault_root.join(relative_path.as_str());
        let metadata = match fs::symlink_metadata(&absolute_path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return self.delete_indexed_entity_at_path(relative_path.as_str());
            }
            Err(error) => return Err(CoreError::Io(error)),
        };

        let file_type = metadata.file_type();
        if file_type.is_symlink() || !file_type.is_file() {
            return self.delete_indexed_entity_at_path(relative_path.as_str());
        }

        let raw_nom = match read_regular_file_bounded_utf8(
            &absolute_path,
            MAX_FILE_BYTES,
            |length, max_length| CoreError::NomFileTooLarge { length, max_length },
        ) {
            Ok(content) => content,
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => {
                return self.delete_indexed_entity_at_path(relative_path.as_str());
            }
            Err(CoreError::NomFileTooLarge { .. }) => {
                return self.delete_indexed_entity_at_path(relative_path.as_str());
            }
            Err(error) => return Err(error),
        };

        let Ok(file) = parse_nom_base_str(&raw_nom) else {
            return self.delete_indexed_entity_at_path(relative_path.as_str());
        };

        let stat = FileStatSignature::from_metadata(&metadata);
        let duplicate_other_path = self
            .require_index()?
            .find_relative_path(&file.entity.id)?
            .is_some_and(|other_path| {
                other_path.as_str() != relative_path.as_str()
                    && self.vault_root.join(other_path.as_str()).is_file()
            });

        let index = self.require_index_mut()?;
        if duplicate_other_path {
            if let Some(existing_id) = index.find_entity_id_by_path(relative_path.as_str())? {
                index.delete_entity(&existing_id)?;
            }
            return Ok(());
        }

        let revision = Revision::from_bytes(raw_nom.as_bytes());
        index.upsert_entity(&relative_path, &file, registry, stat, revision.as_str())
    }

    /// Reconciles one dirty folder subtree against disk without scanning unrelated vault folders.
    fn repair_single_prefix(
        &mut self,
        folder_prefix: &str,
        registry: &CompiledRegistry,
    ) -> Result<Vec<String>, CoreError> {
        let folder_absolute = self.vault_root.join(folder_prefix);
        let is_live_dir = fs::symlink_metadata(&folder_absolute)
            .is_ok_and(|meta| !meta.file_type().is_symlink() && meta.file_type().is_dir());
        if !is_live_dir {
            let _ = self
                .require_index_mut()?
                .delete_entities_in_folder(folder_prefix)?;
            return Ok(vec![folder_prefix.to_owned()]);
        }

        let discovered = discover_nom_files_under(&self.vault_root, &folder_absolute)?;
        let disk_paths: HashSet<String> = discovered
            .iter()
            .map(|entry| entry.relative_path.as_str().to_owned())
            .collect();
        let indexed_in_folder = self
            .require_index()?
            .list_entity_paths_in_folder(folder_prefix)?;
        for (entity_id, indexed_path) in indexed_in_folder {
            if !disk_paths.contains(&indexed_path) {
                self.require_index_mut()?.delete_entity(&entity_id)?;
            }
        }

        let mut repaired = Vec::with_capacity(discovered.len().max(1));
        for entry in discovered {
            let relative = entry.relative_path.as_str().to_owned();
            self.repair_single_path(&relative, registry)?;
            repaired.push(relative);
        }
        if repaired.is_empty() {
            repaired.push(folder_prefix.to_owned());
        }
        Ok(repaired)
    }

    /// Removes any indexed entity currently mapped to `relative_path`.
    fn delete_indexed_entity_at_path(&mut self, relative_path: &str) -> Result<(), CoreError> {
        let index = self.require_index_mut()?;
        if let Some(entity_id) = index.find_entity_id_by_path(relative_path)? {
            index.delete_entity(&entity_id)?;
        }
        Ok(())
    }

    /// Returns a shared reference to the active `VaultIndex` or [`CoreError::IndexDegraded`].
    fn require_index(&self) -> Result<&VaultIndex, CoreError> {
        if self.health.status() == IndexHealthStatus::Degraded {
            return Err(CoreError::IndexDegraded);
        }
        self.index.as_ref().ok_or(CoreError::IndexDegraded)
    }

    /// Returns a mutable reference to the active `VaultIndex` or [`CoreError::IndexDegraded`].
    fn require_index_mut(&mut self) -> Result<&mut VaultIndex, CoreError> {
        if self.health.status() == IndexHealthStatus::Degraded {
            return Err(CoreError::IndexDegraded);
        }
        self.index.as_mut().ok_or(CoreError::IndexDegraded)
    }

    /// Restores the backed-up live `SQLite` database file and reopens `self.index` after a failed swap.
    fn restore_live_index_from_backup(
        &mut self,
        database_path: &Path,
        backup_path: &Path,
        had_live_db: bool,
    ) {
        if !had_live_db {
            return;
        }
        let _ = rename_with_retry(backup_path, database_path);
        if let Ok(restored) = VaultIndex::open(database_path) {
            self.index = Some(restored);
        }
    }
}

impl Drop for IndexService {
    fn drop(&mut self) {
        self.read_pool.close_and_drain();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static SERVICE_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_vault_root(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = SERVICE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-index-svc-{tag}-{}-{nanos}-{sequence}",
            process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp vault dir");
        dir
    }

    #[test]
    fn failed_rebuild_escalation_transitions_deterministically_to_degraded_without_panic() {
        let vault_root = unique_vault_root("degraded");
        fs::write(
            vault_root.join("Alpha.nom"),
            "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
        )
        .expect("write nom fixture");

        let registry = CompiledRegistry::empty();
        let (mut service, outcome) = IndexService::open_with_recovery(&vault_root, &registry);
        assert_eq!(outcome.health.status, IndexHealthStatus::Current);
        assert!(!outcome.had_recovery_or_degradation);

        service.set_injected_fault(Some(InjectedIndexFault::FailFullRebuild));
        let mut observed_states = Vec::new();
        let repair_error = service
            .repair_index(&registry, true, |snapshot| {
                observed_states.push(snapshot.status);
            })
            .expect_err("injected rebuild fault must fail");
        assert!(matches!(repair_error, CoreError::IndexFailure(_)));
        assert_eq!(
            observed_states,
            vec![IndexHealthStatus::Rebuilding, IndexHealthStatus::Degraded]
        );
        assert_eq!(service.health_status(), IndexHealthStatus::Degraded);
        assert!(service.health_snapshot().last_error.is_some());
        assert!(service.health_snapshot().recovery_required);
        assert!(matches!(
            service.list_all_entities(),
            Err(CoreError::IndexDegraded)
        ));

        // Clearing the fault and re-running repair restores Current cleanly.
        service.set_injected_fault(None);
        let report = service
            .repair_index(&registry, false, |_| {})
            .expect("recovery must succeed once fault clears");
        assert_eq!(report.action, IndexRepairAction::FullRebuild);
        assert_eq!(report.health.status, IndexHealthStatus::Current);
        assert!(report.health.last_error.is_none());
        assert_eq!(report.stats.entity_count, 1);

        drop(service);
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn dirty_ledger_ruleset_change_closes_index_before_case_c_full_rebuild() {
        let vault_root = unique_vault_root("dirty-ruleset-change");
        fs::write(
            vault_root.join("Alpha.nom"),
            "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
        )
        .expect("write nom fixture");

        let empty_registry = CompiledRegistry::empty();
        let (initial_service, initial_outcome) =
            IndexService::open_with_recovery(&vault_root, &empty_registry);
        assert_eq!(initial_outcome.health.status, IndexHealthStatus::Current);
        drop(initial_service);

        let mut dirty_ledger = RecoveryLedgerState::default();
        dirty_ledger.dirty_paths.insert("Alpha.nom".to_owned());
        dirty_ledger
            .persist(&recovery_ledger_path(&vault_root))
            .expect("persist dirty ledger");

        let ruleset_source = concat!(
            "NOM 1.0.0\n\n",
            "ruleset 4rUlEsEt01 2026-12-23T09:00:00Z {\n",
            "    ruleset_spec 0.5.0\n",
            "    version 0.1.0\n",
            "    namespace core\n\n",
            "    entity_rule ent-record 2026-12-23T09:00:00Z {\n",
            "        directive record\n",
            "        blocks open\n",
            "    }\n",
            "}\n",
        );
        let parsed = parse_nom_base_str(ruleset_source).expect("parse ruleset");
        let changed_registry = stratomicon_ruleset::compile(&[stratomicon_ruleset::RulesetInput {
            file_node: &parsed,
            origin: stratomicon_ruleset::RulesetOrigin::Core,
            verified_namespace: "core",
        }])
        .expect("compile ruleset");

        let (rebuilt_service, rebuilt_outcome) =
            IndexService::open_with_recovery(&vault_root, &changed_registry);
        assert_eq!(rebuilt_outcome.action, IndexRepairAction::FullRebuild);
        assert_eq!(rebuilt_outcome.health.status, IndexHealthStatus::Current);
        assert_eq!(
            rebuilt_service
                .get_stats()
                .expect("stats after rebuild")
                .entity_count,
            1
        );

        drop(rebuilt_service);
        let _ = fs::remove_dir_all(&vault_root);
    }
}
