// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Encapsulated disposable `SQLite` index service ([`IndexService`]) separating read-only query
//! operations from index write, swap, targeted single-file repair, rebuild escalation, and startup
//! crash-recovery transitions.

use std::collections::BTreeSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::Arc;

use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_library::{
    generate_unique_entity_id, is_taggable_media_path, is_valid_entity_id, is_xmp_sidecar_path,
    resolve_paired_media_for_xmp, PathExclusionSet,
};
use stratomicon_ruleset::{CompiledRegistry, ValidationReport};

use crate::error::CoreError;
use crate::fs_util::{read_regular_file_bounded_utf8, rename_with_retry, FileStatSignature};
use crate::index_health::{IndexHealthSnapshot, IndexHealthStatus, IndexRepairAction};
use crate::logging::{DeferredLogQueue, LogLevel, LogSubsystem};
use crate::nom::{BacklinkEntry, EntitySummary, IndexStats, OutgoingLinkEntry};
use crate::query_engine::{QueryResult, VaultQuery};
use crate::revision::Revision;
#[cfg(test)]
use crate::runtime::INTERNAL_METADATA_DIRECTORY;
use crate::runtime::{RelativeFolderPath, RelativeNomPath, RelativeVaultPath};
use crate::storage::file_tags::{inspect_vault_image_tags_on_disk, PreparedVaultFileTags};
use crate::storage::files::FileStore;

use super::extract::contained_nom_file_has_entity_id;
use super::graph::{LinkGraph, LinkGraphRequest};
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
    discover_nom_files_under, discover_vault_entries_under, resolve_contained_vault_directory,
    resolve_contained_vault_nom_file, DiscoveredVaultEntries, EntityFilter, EntityPage,
    EntityPathMetadata, PreparedEntityRows, INDEX_FILE_NAME,
};
use super::store::{
    validate_sqlite_database_paths, EntityUpsertOptions, FolderRelocationReconcileInput, VaultIndex,
};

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
    exclusions: Arc<PathExclusionSet>,
    health: IndexHealthTracker,
    index: Option<VaultIndex>,
    #[cfg(test)]
    injected_fault: Option<InjectedIndexFault>,
    log_queue: Option<DeferredLogQueue>,
    read_pool: Arc<IndexReadPool>,
    vault_root: PathBuf,
}

impl IndexService {
    /// Opens the disposable `SQLite` index for `vault_root` with automatic startup crash recovery.
    #[cfg(test)]
    #[must_use]
    pub(crate) fn open_with_recovery(
        vault_root: &Path,
        registry: &CompiledRegistry,
    ) -> (Self, StartupRecoveryOutcome) {
        let state_dir = vault_root.join(INTERNAL_METADATA_DIRECTORY);
        Self::open_with_recovery_and_exclusions(
            vault_root,
            &state_dir,
            registry,
            Arc::new(PathExclusionSet::empty()),
            None,
        )
    }

    /// Opens the disposable `SQLite` index for `vault_root` stored under `state_dir` (normally
    /// `<app_local_data_dir>/vaults/<vault_id>/`) with compiled vault path exclusions and automatic
    /// startup crash recovery:
    ///
    /// - **Case A (Clean):** No recovery ledger and intact `SQLite` -> normal incremental sync -> `Current`.
    /// - **Case B (Stage 3->4 Crash):** Recovery ledger holds dirty paths/prefixes with intact `SQLite`
    ///   and matching ruleset/exclusion fingerprints -> targeted single-file/prefix repair -> `Current`
    ///   (or escalates to Case C if targeted repair fails).
    /// - **Case C (Interrupted Rebuild / Corrupt Ledger or DB):** `rebuilding` marker, corrupt ledger,
    ///   missing/corrupt `SQLite` file, or failed integrity check -> atomic staging rebuild -> `Current`,
    ///   falling back honestly to `Degraded` without panicking if rebuilding also fails.
    #[must_use]
    pub(crate) fn open_with_recovery_and_exclusions(
        vault_root: &Path,
        state_dir: &Path,
        registry: &CompiledRegistry,
        exclusions: Arc<PathExclusionSet>,
        log_queue: Option<&DeferredLogQueue>,
    ) -> (Self, StartupRecoveryOutcome) {
        let trace_span = log_queue.map(DeferredLogQueue::start_trace_span);
        cleanup_orphaned_staging_files(state_dir);
        let database_path = state_dir.join(INDEX_FILE_NAME);
        let ledger_path = recovery_ledger_path(state_dir);

        let (service, outcome) = match RecoveryLedgerState::load(&ledger_path) {
            RecoveryLedgerLoadOutcome::Clean => Self::open_case_a_clean(
                vault_root,
                state_dir,
                database_path,
                registry,
                exclusions,
                log_queue.cloned(),
            ),
            RecoveryLedgerLoadOutcome::Loaded(ledger)
                if !ledger.rebuilding && !ledger.full_rebuild_required =>
            {
                Self::open_case_b_dirty_ledger(
                    vault_root,
                    state_dir,
                    database_path,
                    ledger,
                    registry,
                    exclusions,
                    log_queue.cloned(),
                )
            }
            RecoveryLedgerLoadOutcome::Loaded(_) => Self::open_case_c_full_rebuild(
                vault_root,
                state_dir,
                database_path,
                registry,
                exclusions,
                log_queue.cloned(),
                "Recovered from interrupted SQLite index rebuild.".to_owned(),
            ),
            RecoveryLedgerLoadOutcome::Corrupt(reason) => Self::open_case_c_full_rebuild(
                vault_root,
                state_dir,
                database_path,
                registry,
                exclusions,
                log_queue.cloned(),
                reason,
            ),
        };
        if let (Some(queue), Some(span)) = (log_queue, trace_span) {
            let action = outcome.action.as_str();
            let status = outcome.health.status.as_str();
            span.finish_with(|elapsed_us, formatted_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Index,
                    "index.open_recovery",
                    None,
                    |fields| {
                        fields.insert("action".to_owned(), action.to_owned());
                        fields.insert("duration_ms".to_owned(), formatted_ms);
                        fields.insert("duration_us".to_owned(), elapsed_us.to_string());
                        fields.insert("status".to_owned(), status.to_owned());
                    },
                );
            });
        }
        (service, outcome)
    }

    /// Replaces the compiled vault-level path exclusion matcher used by future syncs and repairs.
    pub(crate) fn set_exclusions(&mut self, exclusions: Arc<PathExclusionSet>) {
        self.exclusions = exclusions;
    }

    // --- Read-only index queries (`&self`) ---

    /// Generates a vault-unique 10-character Base62 `<entity_id>` against the current index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::DuplicateEntityId`] when collision-free allocation exhausts attempts,
    /// or [`CoreError::IndexDegraded`] when the index is degraded.
    pub(crate) fn allocate_unique_entity_id(&self) -> Result<String, CoreError> {
        self.allocate_unique_entity_id_excluding(&[])
    }

    /// Generates a vault-unique 10-character Base62 `<entity_id>` distinct from both the current
    /// index and every identifier in `excluded_ids`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::DuplicateEntityId`] when collision-free allocation exhausts attempts,
    /// or [`CoreError::IndexDegraded`] when the index is degraded.
    pub(crate) fn allocate_unique_entity_id_excluding(
        &self,
        excluded_ids: &[&str],
    ) -> Result<String, CoreError> {
        let index = self.require_index()?;
        generate_unique_entity_id(|candidate| {
            excluded_ids.contains(&candidate)
                || index.find_relative_path(candidate).ok().flatten().is_some()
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
        let trace_span = self
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        let health_status = self.health.status();
        if matches!(
            health_status,
            IndexHealthStatus::Degraded | IndexHealthStatus::Rebuilding
        ) {
            return Err(CoreError::IndexDegraded);
        }
        let result = self
            .require_index()?
            .execute_vault_query(query, registry, health_status)?;
        if let (Some(queue), Some(span)) = (self.log_queue.as_ref(), trace_span) {
            let returned_items = result.items.len();
            let total_count = result.total_count;
            span.finish_with(|duration_us, duration_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Index,
                    "index.query",
                    None,
                    |fields| {
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("returned_items".to_owned(), returned_items.to_string());
                        fields.insert("total_count".to_owned(), total_count.to_string());
                    },
                );
            });
        }
        Ok(result)
    }

    /// Lists all indexed `(entity_id, relative_path)` rows whose normalized path matches
    /// `relative_path` case-insensitively using Unicode case folding.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`], [`CoreError::IndexFailure`], or path validation error.
    pub(crate) fn find_entities_by_path_case_insensitive(
        &self,
        relative_path: &str,
    ) -> Result<Vec<(String, RelativeNomPath)>, CoreError> {
        self.require_index()?
            .find_entities_by_path_case_insensitive(relative_path)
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

    /// Looks up `(entity_id, revision)` associated with a normalized relative `.nom` path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn find_entity_revision_by_path(
        &self,
        relative_path: &str,
    ) -> Result<Option<(String, String)>, CoreError> {
        self.require_index()?
            .find_entity_revision_by_path(relative_path)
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

    /// Queries the entity-blind global or local `N`-hop link graph against the active index,
    /// rejecting [`IndexHealthStatus::Degraded`] and [`IndexHealthStatus::Rebuilding`] with
    /// [`CoreError::IndexDegraded`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`], [`CoreError::InvalidIdentifier`],
    /// [`CoreError::InvalidQuery`], [`CoreError::EntityNotFound`], or [`CoreError::IndexFailure`].
    pub(crate) fn get_link_graph(
        &self,
        request: &LinkGraphRequest,
    ) -> Result<LinkGraph, CoreError> {
        let health_status = self.health.status();
        if matches!(
            health_status,
            IndexHealthStatus::Degraded | IndexHealthStatus::Rebuilding
        ) {
            return Err(CoreError::IndexDegraded);
        }
        self.require_index()?.get_link_graph(request, health_status)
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

    /// Returns true when `relative_path` is currently tracked as dirty in the recovery ledger.
    #[must_use]
    pub(crate) fn has_dirty_path(&self, relative_path: &str) -> bool {
        self.health.has_dirty_path(relative_path)
    }

    /// Returns true when any pre-existing observable dirty path, dirty prefix, or full-rebuild
    /// flag overlaps `source_folder` or `target_folder`.
    #[must_use]
    pub(crate) fn has_dirty_overlap_for_folder_relocation(
        &self,
        source_folder: &str,
        target_folder: &str,
    ) -> bool {
        self.health
            .has_observable_dirty_overlap_for_folder(source_folder)
            || self
                .health
                .has_observable_dirty_overlap_for_folder(target_folder)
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

    /// Lists all indexed entities up to [`super::MAX_VAULT_FILES`] together with health-stamped
    /// aggregate [`IndexStats`] inside one `SQLite` read snapshot transaction.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn list_all_entities_with_stats(
        &self,
    ) -> Result<(Vec<EntitySummary>, IndexStats), CoreError> {
        let (entities, mut stats) = self.require_index()?.list_all_entities_with_stats()?;
        stats.index_status = self.health.status();
        Ok((entities, stats))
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

    /// Lists lightweight `(relative_path, id, directive)` metadata strictly for `relative_paths`
    /// using chunked `IN (?, ...)` lookups on `UNIQUE(relative_path)`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn list_entity_path_metadata_for_paths(
        &self,
        relative_paths: &[&str],
    ) -> Result<Vec<EntityPathMetadata>, CoreError> {
        self.require_index()?
            .list_entity_path_metadata_for_paths(relative_paths)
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

    /// Synchronizes current index availability and [`IndexHealthSnapshot`] into the read pool,
    /// closing any open writer handle whenever the index enters [`IndexHealthStatus::Degraded`].
    pub(crate) fn sync_read_pool_state(&mut self) {
        if self.health.status() == IndexHealthStatus::Degraded {
            self.index = None;
        }
        let index_available =
            self.index.is_some() && self.health.status() != IndexHealthStatus::Degraded;
        self.read_pool
            .update_state(index_available, self.health.snapshot());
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
        rebuild_id: Option<u64>,
        root_directory: PathBuf,
        rulesets: Arc<CompiledRegistry>,
    ) -> PreparedIndexRebuild {
        PreparedIndexRebuild::new(
            vault_epoch,
            content_revision,
            rebuild_id,
            root_directory,
            self.database_path.clone(),
            rulesets,
            Arc::clone(&self.exclusions),
        )
        .with_log_queue(self.log_queue.clone())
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

    /// Transitions the tracker into [`IndexHealthStatus::Rebuilding`] and writes the rebuild marker,
    /// ensuring any degraded handle is closed so queries remain blocked throughout rebuild.
    pub(crate) fn begin_rebuilding(&mut self) -> Option<IndexHealthSnapshot> {
        if self.health.status() == IndexHealthStatus::Degraded
            || self.health.ledger_state().full_rebuild_required
        {
            self.index = None;
        }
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
    /// verified live `SQLite` connection intact, or closes the handle when transitioning to `Degraded`.
    pub(crate) fn finish_aborted_rebuild_with_live_index(&mut self) -> Option<IndexHealthSnapshot> {
        let changed = self.health.finish_aborted_rebuild_with_live_index();
        if self.health.status() == IndexHealthStatus::Degraded {
            self.index = None;
        }
        self.sync_read_pool_state();
        changed
    }

    /// Borrows the mutable [`IndexHealthTracker`] for Stage 3/4 commit-point coordination.
    #[must_use]
    pub(crate) fn health_tracker_mut(&mut self) -> &mut IndexHealthTracker {
        &mut self.health
    }

    /// Transitions the tracker to [`IndexHealthStatus::Degraded`] with a sanitized diagnostic error
    /// and closes any open writer handle immediately.
    pub(crate) fn mark_degraded(&mut self, sanitized_error: String) -> Option<IndexHealthSnapshot> {
        self.index = None;
        let changed = self.health.mark_degraded(sanitized_error);
        self.sync_read_pool_state();
        changed
    }

    /// Marks `full_rebuild_required = true` in the durable recovery ledger while preserving an
    /// active [`IndexHealthStatus::Rebuilding`] session and its crash-recovery marker.
    pub(crate) fn mark_full_rebuild_required_during_rebuild(
        &mut self,
    ) -> Option<IndexHealthSnapshot> {
        let changed = self.health.mark_full_rebuild_required_during_rebuild();
        self.sync_read_pool_state();
        changed
    }

    /// Rebuilds the disposable `SQLite` cache completely from `vault_root` in place, returning
    /// refreshed [`IndexStats`] alongside any observable [`IndexHealthSnapshot`] transition.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when scanning or updating `SQLite` fails.
    pub(crate) fn rebuild_from_vault_directory(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
    ) -> Result<(IndexStats, Option<IndexHealthSnapshot>), CoreError> {
        let exclusions = Arc::clone(&self.exclusions);
        let log_queue = self.log_queue.clone();
        let mut stats = self
            .require_index_mut()?
            .rebuild_from_vault_directory_with_exclusions(
                vault_root,
                registry,
                exclusions.as_ref(),
                log_queue.as_ref(),
            )?;
        let health_change = self.health.mark_current();
        if self.health.status() == IndexHealthStatus::Degraded {
            self.index = None;
        }
        self.sync_read_pool_state();
        stats.index_status = self.health.status();
        Ok((stats, health_change))
    }

    /// Drains all pooled read-only connections and performs a best-effort WAL truncate checkpoint
    /// prior to closing the active vault so stale WAL files do not linger on disk.
    pub(crate) fn prepare_for_close(&mut self) {
        self.read_pool.close_and_drain();
        if let Some(index) = self.index.as_mut() {
            if let Err(error) = index.trim_memory() {
                if let Some(queue) = self.log_queue.as_ref() {
                    let reason = sanitize_index_error(&error);
                    queue.record_lazy(
                        LogLevel::Warn,
                        LogSubsystem::Index,
                        "index.trim_memory_failed",
                        Some("Best-effort SQLite index trim failed during vault close."),
                        |fields| {
                            fields.insert("context".to_owned(), "close".to_owned());
                            fields.insert("reason".to_owned(), reason);
                        },
                    );
                }
            }
        }
    }

    /// Reconciles `SQLite` entities and `vault_file_metadata`/`vault_file_tags` across both
    /// `source_folder` and `target_folder` inside ONE atomic `SQLite` transaction after a committed
    /// folder rename/move when pre-existing dirty ledger entries overlapped either subtree.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`], [`CoreError::IndexFailure`], or containment/I/O errors.
    pub(crate) fn reconcile_folder_relocation(
        &mut self,
        source_folder: &RelativeFolderPath,
        target_folder: &RelativeFolderPath,
        registry: &CompiledRegistry,
    ) -> Result<usize, CoreError> {
        let canonical_root = fs::canonicalize(&self.vault_root)?;
        let discovered = match resolve_contained_vault_directory(
            &canonical_root,
            &self.vault_root,
            target_folder.as_str(),
        )? {
            Some(target_absolute) => discover_vault_entries_under(
                &self.vault_root,
                &target_absolute,
                self.exclusions.as_ref(),
                true,
            )?,
            None => DiscoveredVaultEntries {
                images: Vec::new(),
                nom_files: Vec::new(),
            },
        };

        let exclusions = Arc::clone(&self.exclusions);
        let vault_root = self.vault_root.clone();
        let reconciled_count = self
            .require_index_mut()?
            .reconcile_folder_relocation_atomic(&FolderRelocationReconcileInput {
                canonical_root: &canonical_root,
                discovered_images: &discovered.images,
                discovered_nom: &discovered.nom_files,
                exclusions: exclusions.as_ref(),
                registry,
                source_folder: source_folder.as_str(),
                target_folder: target_folder.as_str(),
                vault_root: &vault_root,
            })?;

        self.health
            .clear_repaired_subtree_entries(source_folder.as_str());
        self.health
            .clear_repaired_subtree_entries(target_folder.as_str());
        Ok(reconciled_count)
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
            if let Err(error) = index.check_integrity() {
                self.log_repair_escalation("integrity_check_failed", Some(&error));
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
            Err(error) => {
                self.log_repair_escalation("targeted_repair_failed", Some(&error));
                self.execute_full_rebuild_with_transitions(registry, &mut on_transition)
            }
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
        F: FnOnce(&mut VaultIndex) -> Result<T, CoreError>,
    {
        let trace_span = self
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        if self.database_path != database_path {
            return Err(CoreError::StaleVaultEpoch);
        }
        if staging_path.parent() != database_path.parent() || staging_path == database_path {
            return Err(CoreError::Io(std::io::Error::new(
                ErrorKind::InvalidInput,
                "Staging SQLite index must reside inside the vault metadata directory.",
            )));
        }
        if let Err(error) = validate_sqlite_database_paths(database_path, false, false) {
            cleanup_sqlite_files(staging_path);
            return Err(error);
        }
        validate_sqlite_database_paths(staging_path, false, true)?;

        let mut had_live_index = self.index.is_some()
            && self.health.status() != IndexHealthStatus::Degraded
            && !self.health.ledger_state().full_rebuild_required;

        let read_pool = Arc::clone(&self.read_pool);
        let drain_guard = read_pool.begin_drain();
        if let Some(previous_index) = self.index.take() {
            if previous_index.finalize_for_rename().is_err() {
                had_live_index = false;
            }
        }

        let sequence = next_staging_sequence();
        let backup_path = database_path.with_file_name(format!(
            "{SWAP_BACKUP_PREFIX}{}-{sequence}.sqlite3",
            process::id()
        ));
        let had_live_db = match rename_with_retry(database_path, &backup_path) {
            Ok(()) => true,
            Err(error) if error.kind() == ErrorKind::NotFound => false,
            Err(error) => {
                if had_live_index && remove_sqlite_sidecar_files(database_path).is_ok() {
                    if let Ok(restored) = VaultIndex::open(database_path) {
                        if restored.check_integrity().is_ok() {
                            self.index = Some(restored);
                        }
                    }
                }
                let index_available =
                    self.index.is_some() && self.health.status() != IndexHealthStatus::Degraded;
                drain_guard.finish(index_available, self.health.snapshot());
                return Err(CoreError::Io(error));
            }
        };

        if let Err(rename_error) = rename_with_retry(staging_path, database_path) {
            cleanup_sqlite_files(staging_path);
            self.restore_live_index_from_backup(
                database_path,
                &backup_path,
                had_live_db,
                had_live_index,
            );
            let index_available =
                self.index.is_some() && self.health.status() != IndexHealthStatus::Degraded;
            drain_guard.finish(index_available, self.health.snapshot());
            return Err(CoreError::Io(rename_error));
        }

        if let Err(sidecar_error) = remove_sqlite_sidecar_files(database_path) {
            cleanup_sqlite_files(database_path);
            self.restore_live_index_from_backup(
                database_path,
                &backup_path,
                had_live_db,
                had_live_index,
            );
            let index_available =
                self.index.is_some() && self.health.status() != IndexHealthStatus::Degraded;
            drain_guard.finish(index_available, self.health.snapshot());
            return Err(sidecar_error);
        }
        match VaultIndex::open(database_path) {
            Ok(mut opened) => match on_swapped(&mut opened) {
                Ok(value) => {
                    self.index = Some(opened);
                    cleanup_sqlite_files(&backup_path);
                    let health_change = self.health.mark_current();
                    if self.health.status() == IndexHealthStatus::Degraded {
                        self.index = None;
                    }
                    let index_available =
                        self.index.is_some() && self.health.status() != IndexHealthStatus::Degraded;
                    drain_guard.finish(index_available, self.health.snapshot());
                    if let (Some(queue), Some(span)) = (self.log_queue.as_ref(), trace_span) {
                        span.finish_with(|duration_us, duration_ms| {
                            queue.record_lazy(
                                LogLevel::Trace,
                                LogSubsystem::Index,
                                "index.swap",
                                None,
                                |fields| {
                                    fields.insert("duration_ms".to_owned(), duration_ms);
                                    fields
                                        .insert("duration_us".to_owned(), duration_us.to_string());
                                },
                            );
                        });
                    }
                    Ok((value, health_change))
                }
                Err(error) => {
                    let _ = opened.finalize_for_rename();
                    cleanup_sqlite_files(database_path);
                    self.restore_live_index_from_backup(
                        database_path,
                        &backup_path,
                        had_live_db,
                        had_live_index,
                    );
                    let index_available =
                        self.index.is_some() && self.health.status() != IndexHealthStatus::Degraded;
                    drain_guard.finish(index_available, self.health.snapshot());
                    Err(error)
                }
            },
            Err(open_error) => {
                cleanup_sqlite_files(database_path);
                self.restore_live_index_from_backup(
                    database_path,
                    &backup_path,
                    had_live_db,
                    had_live_index,
                );
                let index_available =
                    self.index.is_some() && self.health.status() != IndexHealthStatus::Degraded;
                drain_guard.finish(index_available, self.health.snapshot());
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
        let (stats, _) = self.sync_from_vault_directory_reporting_changes(vault_root, registry)?;
        Ok(stats)
    }

    /// Incrementally synchronizes any files modified since the last index sync, returning
    /// `(stats, changed)` so external rescan callers can avoid redundant events when unchanged.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when scanning or updating `SQLite` fails.
    pub(crate) fn sync_from_vault_directory_reporting_changes(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
    ) -> Result<(IndexStats, bool), CoreError> {
        let trace_span = self
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        let exclusions = Arc::clone(&self.exclusions);
        let log_queue = self.log_queue.clone();
        let (mut stats, changed) = self
            .require_index_mut()?
            .sync_from_vault_directory_reporting_changes(
                vault_root,
                registry,
                exclusions.as_ref(),
                log_queue.as_ref(),
            )?;
        stats.index_status = self.health.status();
        if let (Some(queue), Some(span)) = (log_queue.as_ref(), trace_span) {
            let entity_count = stats.entity_count;
            span.finish_with(|duration_us, duration_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Index,
                    "index.sync",
                    None,
                    |fields| {
                        fields.insert("changed".to_owned(), changed.to_string());
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("entity_count".to_owned(), entity_count.to_string());
                    },
                );
            });
        }
        Ok((stats, changed))
    }

    /// Releases unused `SQLite` page cache memory, evicts idle read-pool connections, and
    /// performs a non-blocking WAL truncate checkpoint.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn trim_memory(&mut self) -> Result<(), CoreError> {
        self.read_pool.clear_idle();
        let result = self.require_index_mut()?.trim_memory();
        if let Err(ref error) = result {
            if let Some(queue) = self.log_queue.as_ref() {
                let reason = sanitize_index_error(error);
                queue.record_lazy(
                    LogLevel::Warn,
                    LogSubsystem::Index,
                    "index.trim_memory_failed",
                    Some("SQLite index trim_memory failed."),
                    |fields| {
                        fields.insert("context".to_owned(), "trim_memory".to_owned());
                        fields.insert("reason".to_owned(), reason);
                    },
                );
            }
        }
        result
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

    /// Inserts or replaces a single entity atomically, optionally evicting an additional
    /// `replaced_entity_id` inside the same `SQLite` transaction.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn upsert_entity_replacing(
        &mut self,
        relative_path: &RelativeNomPath,
        file: &FileNode,
        registry: &CompiledRegistry,
        stat: FileStatSignature,
        revision: &str,
        replaced_entity_id: Option<&str>,
    ) -> Result<(), CoreError> {
        self.require_index_mut()?.upsert_entity_with_options(
            relative_path,
            file,
            registry,
            stat,
            revision,
            EntityUpsertOptions {
                replaced_entity_id,
                validation: None,
            },
        )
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

    /// Inserts or replaces one pre-extracted [`PreparedEntityRows`] bundle atomically without
    /// requiring callers to hold parsed `.nom` ASTs in memory.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn upsert_prepared_entity(
        &mut self,
        prepared: &PreparedEntityRows,
    ) -> Result<(), CoreError> {
        self.require_index_mut()?.upsert_prepared_entity(prepared)
    }

    /// Deletes one vault image's metadata and cascading tag rows from `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn delete_vault_file_tags(&mut self, relative_path: &str) -> Result<(), CoreError> {
        self.require_index_mut()?
            .delete_vault_file_tags(relative_path)
    }

    /// Deletes all indexed vault image metadata rows strictly beneath `folder_prefix`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn delete_vault_file_tags_under_folder(
        &mut self,
        folder_prefix: &str,
    ) -> Result<(), CoreError> {
        self.require_index_mut()?
            .delete_vault_file_tags_under_folder(folder_prefix)
    }

    /// Resolves indexed image paths whose `sidecar_path` equals `sidecar_rel`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn find_image_paths_referencing_sidecar(
        &self,
        sidecar_rel: &str,
    ) -> Result<Vec<String>, CoreError> {
        self.require_index()?
            .find_image_paths_referencing_sidecar(sidecar_rel)
    }

    /// Rewrites indexed image metadata paths beneath `old_folder` to `new_folder`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn rename_vault_file_tags_folder(
        &mut self,
        old_folder: &str,
        new_folder: &str,
    ) -> Result<(), CoreError> {
        self.require_index_mut()?
            .rename_vault_file_tags_folder(old_folder, new_folder)
    }

    /// Upserts one image's metadata and hierarchical tags atomically into `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexDegraded`] or [`CoreError::IndexFailure`].
    pub(crate) fn upsert_vault_file_tags(
        &mut self,
        prepared: &PreparedVaultFileTags,
    ) -> Result<(), CoreError> {
        self.require_index_mut()?.upsert_vault_file_tags(prepared)
    }

    /// Installs a deterministic fault-injection mode for unit tests in `stratomicon-core`.
    #[cfg(test)]
    pub(crate) fn set_injected_fault(&mut self, fault: Option<InjectedIndexFault>) {
        self.injected_fault = fault;
    }

    // --- Internal startup recovery, targeted repair, and rebuild escalation helpers ---

    /// Case A startup path: no recovery ledger -> build fresh missing databases directly through
    /// ephemeral staging bulk mode (skipping WAL amplification and index drop/recreate), or verify
    /// existing `SQLite` integrity and run incremental sync, escalating automatically to Case C
    /// full staging rebuild on corruption or open failure.
    fn open_case_a_clean(
        vault_root: &Path,
        state_dir: &Path,
        database_path: PathBuf,
        registry: &CompiledRegistry,
        exclusions: Arc<PathExclusionSet>,
        log_queue: Option<DeferredLogQueue>,
    ) -> (Self, StartupRecoveryOutcome) {
        let is_missing_fresh_db = matches!(
            fs::symlink_metadata(&database_path),
            Err(error) if error.kind() == ErrorKind::NotFound
        );
        let open_result = if is_missing_fresh_db {
            Self::open_fresh_staging_bulk(
                vault_root,
                state_dir,
                &database_path,
                registry,
                exclusions.as_ref(),
                log_queue.as_ref(),
            )
        } else {
            VaultIndex::open(&database_path).and_then(|mut index| {
                let _ = index.check_integrity_and_sync_from_vault_directory_only(
                    vault_root,
                    registry,
                    exclusions.as_ref(),
                    log_queue.as_ref(),
                )?;
                index.shrink_memory();
                Ok(index)
            })
        };
        match open_result {
            Ok(index) => {
                let health = IndexHealthTracker::new(state_dir);
                let snapshot = health.snapshot();
                let read_pool = Arc::new(IndexReadPool::new(
                    database_path.clone(),
                    true,
                    snapshot.clone(),
                ));
                (
                    Self {
                        database_path,
                        exclusions,
                        health,
                        index: Some(index),
                        #[cfg(test)]
                        injected_fault: None,
                        log_queue,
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
            Err(error) if is_unsafe_database_path_error(&error) => {
                Self::open_degraded_without_rebuild(
                    vault_root,
                    state_dir,
                    database_path,
                    exclusions,
                    log_queue,
                    sanitize_index_error(&error),
                )
            }
            Err(error) => Self::open_case_c_full_rebuild(
                vault_root,
                state_dir,
                database_path,
                registry,
                exclusions,
                log_queue,
                sanitize_index_error(&error),
            ),
        }
    }

    /// Cold-builds a brand-new `SQLite` index in ephemeral bulk mode (`journal_mode = OFF`,
    /// `synchronous = OFF`, deferred secondary indexes) and atomically renames it into place.
    fn open_fresh_staging_bulk(
        vault_root: &Path,
        state_dir: &Path,
        database_path: &Path,
        registry: &CompiledRegistry,
        exclusions: &PathExclusionSet,
        log_queue: Option<&DeferredLogQueue>,
    ) -> Result<VaultIndex, CoreError> {
        validate_sqlite_database_paths(database_path, true, false)?;
        let sequence = next_staging_sequence();
        let staging_path = state_dir.join(format!(
            "rebuild-staging-{}-{sequence}.sqlite3",
            process::id()
        ));
        cleanup_sqlite_files(&staging_path);
        let build_result = (|| -> Result<VaultIndex, CoreError> {
            let mut staging_index = VaultIndex::open_staging_bulk(&staging_path)?;
            staging_index
                .rebuild_staging_bulk_no_stats(vault_root, registry, exclusions, log_queue)?;
            staging_index.finalize_for_rename()?;
            rename_with_retry(&staging_path, database_path)?;
            remove_sqlite_sidecar_files(database_path)?;
            let opened = VaultIndex::open(database_path)?;
            opened.shrink_memory();
            Ok(opened)
        })();
        if build_result.is_err() {
            cleanup_sqlite_files(&staging_path);
        }
        build_result
    }

    /// Case B startup path: dirty recovery ledger without rebuild flag -> run targeted single-file
    /// and folder-prefix repair when `SQLite` is intact and ruleset/exclusion fingerprints match,
    /// or escalate cleanly to Case C full staging rebuild.
    fn open_case_b_dirty_ledger(
        vault_root: &Path,
        state_dir: &Path,
        database_path: PathBuf,
        ledger: RecoveryLedgerState,
        registry: &CompiledRegistry,
        exclusions: Arc<PathExclusionSet>,
        log_queue: Option<DeferredLogQueue>,
    ) -> (Self, StartupRecoveryOutcome) {
        let open_result = VaultIndex::open(&database_path).and_then(|index| {
            index.check_integrity()?;
            let current_rulesets = index.is_ruleset_fingerprint_current(registry)?;
            let current_exclusions = index.is_exclusion_fingerprint_current(exclusions.as_ref())?;
            Ok((index, current_rulesets && current_exclusions))
        });

        let (index, fingerprints_current) = match open_result {
            Ok(pair) => pair,
            Err(error) if is_unsafe_database_path_error(&error) => {
                return Self::open_degraded_without_rebuild(
                    vault_root,
                    state_dir,
                    database_path,
                    exclusions,
                    log_queue,
                    sanitize_index_error(&error),
                );
            }
            Err(error) => {
                return Self::open_case_c_full_rebuild(
                    vault_root,
                    state_dir,
                    database_path,
                    registry,
                    exclusions,
                    log_queue,
                    sanitize_index_error(&error),
                );
            }
        };
        if !fingerprints_current {
            let _ = index.finalize_for_rename();
            return Self::open_case_c_full_rebuild(
                vault_root,
                state_dir,
                database_path,
                registry,
                exclusions,
                log_queue,
                "Active rulesets or vault exclusions changed while pending index recovery entries existed.".to_owned(),
            );
        }

        let health = IndexHealthTracker::from_loaded_ledger(
            state_dir,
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
            exclusions,
            health,
            index: Some(index),
            #[cfg(test)]
            injected_fault: None,
            log_queue,
            read_pool,
            vault_root: vault_root.to_path_buf(),
        };
        let case_b_outcome = service
            .repair_dirty_entries(registry)
            .and_then(|repaired_paths| {
                let _ = service.sync_from_vault_directory(vault_root, registry)?;
                Ok(repaired_paths)
            });
        match case_b_outcome {
            Ok(repaired_paths) => {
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
            }
            Err(repair_error) => {
                service
                    .log_repair_escalation("startup_targeted_repair_failed", Some(&repair_error));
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
    }

    /// Case C startup path: rebuild `SQLite` atomically from `.nom` files on disk, entering
    /// `Degraded` cleanly if rebuilding fails.
    fn open_case_c_full_rebuild(
        vault_root: &Path,
        state_dir: &Path,
        database_path: PathBuf,
        registry: &CompiledRegistry,
        exclusions: Arc<PathExclusionSet>,
        log_queue: Option<DeferredLogQueue>,
        reason: String,
    ) -> (Self, StartupRecoveryOutcome) {
        let health = IndexHealthTracker::new(state_dir);
        let read_pool = Arc::new(IndexReadPool::new(
            database_path.clone(),
            false,
            health.snapshot(),
        ));
        let mut service = Self {
            database_path,
            exclusions,
            health,
            index: None,
            #[cfg(test)]
            injected_fault: None,
            log_queue,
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

    /// Enters `Degraded` directly without touching unsafe non-regular/symlinked `SQLite` paths.
    fn open_degraded_without_rebuild(
        vault_root: &Path,
        state_dir: &Path,
        database_path: PathBuf,
        exclusions: Arc<PathExclusionSet>,
        log_queue: Option<DeferredLogQueue>,
        reason: String,
    ) -> (Self, StartupRecoveryOutcome) {
        let mut health = IndexHealthTracker::new(state_dir);
        let _ = health.mark_degraded(reason.clone());
        let snapshot = health.snapshot();
        let read_pool = Arc::new(IndexReadPool::new(
            database_path.clone(),
            false,
            snapshot.clone(),
        ));
        (
            Self {
                database_path,
                exclusions,
                health,
                index: None,
                #[cfg(test)]
                injected_fault: None,
                log_queue,
                read_pool,
                vault_root: vault_root.to_path_buf(),
            },
            StartupRecoveryOutcome {
                action: IndexRepairAction::FullRebuild,
                diagnostic: Some(reason),
                had_recovery_or_degradation: true,
                health: snapshot,
            },
        )
    }

    /// Emits a structured warning when targeted repair escalates to a full staging rebuild.
    fn log_repair_escalation(&self, cause: &'static str, error: Option<&CoreError>) {
        if let Some(queue) = self.log_queue.as_ref() {
            let reason = error.map(sanitize_index_error);
            queue.record_lazy(
                LogLevel::Warn,
                LogSubsystem::Index,
                "index.repair.escalated_to_rebuild",
                Some("Targeted SQLite index repair escalated to full staging rebuild."),
                |fields| {
                    fields.insert("cause".to_owned(), cause.to_owned());
                    if let Some(detail) = reason {
                        fields.insert("reason".to_owned(), detail);
                    }
                },
            );
        }
    }

    /// Executes an atomic staging rebuild (`Rebuilding -> Current | Degraded`) while emitting
    /// health transition callbacks.
    fn execute_full_rebuild_with_transitions(
        &mut self,
        registry: &CompiledRegistry,
        on_transition: &mut impl FnMut(&IndexHealthSnapshot),
    ) -> Result<IndexRepairReport, CoreError> {
        if self.health.status() == IndexHealthStatus::Degraded
            || self.health.ledger_state().full_rebuild_required
        {
            self.index = None;
        }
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
            None,
            self.vault_root.clone(),
            self.database_path.clone(),
            Arc::new(registry.clone()),
            Arc::clone(&self.exclusions),
        )
        .with_log_queue(self.log_queue.clone())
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

    /// Repairs all dirty folder prefixes and dirty file paths recorded in the ledger using a
    /// two-pass delete-then-upsert algorithm with strict vault containment checks.
    fn repair_dirty_entries(
        &mut self,
        registry: &CompiledRegistry,
    ) -> Result<Vec<String>, CoreError> {
        let ledger = self.health.ledger_state();
        let canonical_root = fs::canonicalize(&self.vault_root)?;

        let mut validated_prefixes = Vec::with_capacity(ledger.dirty_prefixes.len());
        for raw_prefix in &ledger.dirty_prefixes {
            let parsed = RelativeFolderPath::parse(raw_prefix)?;
            if parsed.as_str() != raw_prefix {
                return Err(CoreError::InvalidRelativeFolderPath);
            }
            validated_prefixes.push(parsed);
        }

        let mut validated_dirty_paths = BTreeSet::new();
        let mut dirty_nom_paths = BTreeSet::new();
        let mut dirty_media_paths = BTreeSet::new();
        let mut dirty_sidecar_paths = BTreeSet::new();
        for raw_path in &ledger.dirty_paths {
            if let Ok(parsed) = RelativeNomPath::parse(raw_path) {
                if parsed.as_str() != raw_path {
                    return Err(CoreError::InvalidRelativeNomPath);
                }
                validated_dirty_paths.insert(raw_path.clone());
                dirty_nom_paths.insert(raw_path.clone());
            } else if is_taggable_media_path(raw_path) {
                let parsed = RelativeVaultPath::parse(raw_path)?;
                if parsed.as_str() != raw_path {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
                validated_dirty_paths.insert(raw_path.clone());
                dirty_media_paths.insert(raw_path.clone());
            } else if is_xmp_sidecar_path(raw_path) {
                let parsed = RelativeVaultPath::parse(raw_path)?;
                if parsed.as_str() != raw_path {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
                validated_dirty_paths.insert(raw_path.clone());
                dirty_sidecar_paths.insert(raw_path.clone());
            } else {
                return Err(CoreError::InvalidRelativeNomPath);
            }
        }

        let mut repaired_paths = BTreeSet::new();
        let mut target_nom_paths = BTreeSet::new();
        let mut target_media_paths = BTreeSet::new();
        for prefix in &validated_prefixes {
            match resolve_contained_vault_directory(
                &canonical_root,
                &self.vault_root,
                prefix.as_str(),
            ) {
                Ok(Some(folder_absolute)) => {
                    let discovered = discover_nom_files_under(
                        &self.vault_root,
                        &folder_absolute,
                        self.exclusions.as_ref(),
                    )?;
                    let discovered_media =
                        super::file_tags_index::discover_vault_images_and_sidecars_under(
                            &self.vault_root,
                            &folder_absolute,
                            self.exclusions.as_ref(),
                        )?;
                    if discovered.is_empty() && discovered_media.is_empty() {
                        repaired_paths.insert(prefix.as_str().to_owned());
                    } else {
                        for entry in discovered {
                            let relative = entry.relative_path.as_str().to_owned();
                            repaired_paths.insert(relative.clone());
                            target_nom_paths.insert(relative);
                        }
                        for media_entry in discovered_media {
                            repaired_paths.insert(media_entry.image_rel.clone());
                            target_media_paths.insert(media_entry.image_rel);
                        }
                    }
                }
                Ok(None) | Err(CoreError::InvalidRelativeVaultPath) => {
                    repaired_paths.insert(prefix.as_str().to_owned());
                }
                Err(error) => return Err(error),
            }
        }
        for relative_path in &dirty_nom_paths {
            repaired_paths.insert(relative_path.clone());
            target_nom_paths.insert(relative_path.clone());
        }
        for relative_path in &dirty_media_paths {
            repaired_paths.insert(relative_path.clone());
            target_media_paths.insert(relative_path.clone());
        }
        for sidecar_path in &dirty_sidecar_paths {
            repaired_paths.insert(sidecar_path.clone());
            let referencing = self
                .require_index()?
                .find_image_paths_referencing_sidecar(sidecar_path)?;
            for image_path in referencing {
                target_media_paths.insert(image_path);
            }
        }

        // Pass 1: Delete every stale indexed entity and media tag row mapped under any dirty
        // prefix or dirty path before inserting replacements.
        for prefix in &validated_prefixes {
            let _ = self
                .require_index_mut()?
                .delete_entities_in_folder(prefix.as_str())?;
            self.require_index_mut()?
                .delete_vault_file_tags_under_folder(prefix.as_str())?;
        }
        for relative_path in &dirty_nom_paths {
            self.delete_indexed_entity_at_path(relative_path)?;
        }
        for relative_path in &dirty_media_paths {
            self.require_index_mut()?
                .delete_vault_file_tags(relative_path)?;
        }

        // Pass 2: Parse and upsert every live, strictly contained regular `.nom` target in order.
        let mut seen_canonical_paths = BTreeSet::new();
        for relative_path in &target_nom_paths {
            let _ = self.upsert_repaired_nom_path(
                &canonical_root,
                relative_path,
                registry,
                Some(&mut seen_canonical_paths),
            )?;
        }

        // Pass 3: Reconcile dirty media and sidecar XMP tags into `vault_file_metadata`/`vault_file_tags`.
        if !target_media_paths.is_empty() || !dirty_sidecar_paths.is_empty() {
            let repair_files = FileStore::open_with_exclusions(
                &self.vault_root.to_string_lossy(),
                &[],
                Arc::clone(&self.exclusions),
            )?;
            for sidecar_path in &dirty_sidecar_paths {
                if let Some(paired) = resolve_paired_media_for_xmp(sidecar_path, |candidate| {
                    RelativeVaultPath::parse(candidate)
                        .ok()
                        .and_then(|rel| repair_files.resolve_contained_file(&rel).ok())
                        .is_some()
                }) {
                    target_media_paths.insert(paired);
                }
            }
            for media_path in &target_media_paths {
                match inspect_vault_image_tags_on_disk(&repair_files, media_path) {
                    Ok(prepared) => {
                        self.require_index_mut()?
                            .upsert_vault_file_tags(&prepared)?;
                    }
                    Err(
                        CoreError::FileNotFound
                        | CoreError::PathExcluded
                        | CoreError::InvalidRelativeVaultPath,
                    ) => {
                        self.require_index_mut()?
                            .delete_vault_file_tags(media_path)?;
                    }
                    Err(error) => return Err(error),
                }
            }
        }

        for prefix in &validated_prefixes {
            self.health.clear_repaired_prefix(prefix.as_str());
        }
        for relative_path in &validated_dirty_paths {
            self.health.clear_repaired_path(relative_path);
        }
        self.health.persist_ledger()?;
        Ok(repaired_paths.into_iter().collect())
    }

    /// Parses and upserts one strictly contained regular `.nom` file during Pass 2 of targeted
    /// repair, checking any remaining entity-ID collision against live on-disk contained files.
    ///
    /// Returns `Ok(true)` when the file was upserted into `SQLite`, or `Ok(false)` when skipped
    /// (missing, invalid, oversized, or duplicate entity ID).
    fn upsert_repaired_nom_path(
        &mut self,
        canonical_root: &Path,
        raw_relative_path: &str,
        registry: &CompiledRegistry,
        seen_canonical_paths: Option<&mut BTreeSet<String>>,
    ) -> Result<bool, CoreError> {
        let relative_path = RelativeNomPath::parse(raw_relative_path)?;
        if self.exclusions.is_file_excluded(relative_path.as_str()) {
            return Ok(false);
        }
        let (absolute_path, resolved_relative_path, metadata) =
            match resolve_contained_vault_nom_file(canonical_root, &self.vault_root, &relative_path)
            {
                Ok(Some(resolved)) => resolved,
                Ok(None) | Err(CoreError::InvalidRelativeVaultPath) => return Ok(false),
                Err(error) => return Err(error),
            };
        if self
            .exclusions
            .is_file_excluded(resolved_relative_path.as_str())
        {
            return Ok(false);
        }
        if let Some(seen_paths) = seen_canonical_paths {
            if !seen_paths.insert(resolved_relative_path.as_str().to_owned()) {
                return Ok(false);
            }
        }

        let raw_nom = match read_regular_file_bounded_utf8(
            &absolute_path,
            MAX_FILE_BYTES,
            |length, max_length| CoreError::NomFileTooLarge { length, max_length },
        ) {
            Ok(content) => content,
            Err(CoreError::Io(error))
                if matches!(
                    error.kind(),
                    ErrorKind::NotFound | ErrorKind::InvalidInput | ErrorKind::InvalidData
                ) =>
            {
                return Ok(false);
            }
            Err(CoreError::NomFileTooLarge { .. }) => return Ok(false),
            Err(error) => return Err(error),
        };

        let Ok(file) = parse_nom_base_str(&raw_nom) else {
            return Ok(false);
        };

        if let Some(other_path) = self
            .require_index()?
            .find_relative_path(&file.entity.id)?
            .filter(|existing| existing.as_str() != resolved_relative_path.as_str())
        {
            if contained_nom_file_has_entity_id(
                canonical_root,
                &self.vault_root,
                &other_path,
                &absolute_path,
                &file.entity.id,
            ) {
                return Ok(false);
            }
        }

        let stat = FileStatSignature::from_metadata(&metadata);
        let revision = Revision::from_bytes(raw_nom.as_bytes());
        self.require_index_mut()?.upsert_entity(
            &resolved_relative_path,
            &file,
            registry,
            stat,
            revision.as_str(),
        )?;
        Ok(true)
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

    /// Restores the backed-up live `SQLite` database file and reopens `self.index` after a failed
    /// swap only when a verified live handle existed before the swap and passes `check_integrity`.
    fn restore_live_index_from_backup(
        &mut self,
        database_path: &Path,
        backup_path: &Path,
        had_live_db: bool,
        had_live_index: bool,
    ) {
        if !had_live_db {
            return;
        }
        if rename_with_retry(backup_path, database_path).is_err() {
            cleanup_sqlite_files(backup_path);
            return;
        }
        if !had_live_index {
            return;
        }
        if remove_sqlite_sidecar_files(database_path).is_err() {
            return;
        }
        if let Ok(restored) = VaultIndex::open(database_path) {
            if restored.check_integrity().is_ok() {
                self.index = Some(restored);
            }
        }
    }
}

impl Drop for IndexService {
    fn drop(&mut self) {
        self.read_pool.close_and_drain();
    }
}

/// Returns true when `error` rejected a symlink, reparse point, FIFO, or non-regular `SQLite` path.
fn is_unsafe_database_path_error(error: &CoreError) -> bool {
    matches!(error, CoreError::Io(io_error) if io_error.kind() == ErrorKind::InvalidInput)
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
            .persist(&recovery_ledger_path(
                &vault_root.join(INTERNAL_METADATA_DIRECTORY),
            ))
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

    #[test]
    fn leading_space_or_posix_backslash_nom_file_does_not_brick_index_with_unique_violation() {
        let vault_root = unique_vault_root("alias-collision");
        fs::write(
            vault_root.join("alpha.nom"),
            "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
        )
        .expect("write alpha.nom");
        fs::write(
            vault_root.join(" alpha.nom"),
            "NOM 1.0.0\n\nrecord 5bEtA00002 2026-12-23T09:00:00Z {\n}\n",
        )
        .expect("write leading space nom");
        #[cfg(unix)]
        {
            fs::create_dir_all(vault_root.join("notes")).expect("create notes dir");
            fs::write(
                vault_root.join("notes").join("alpha.nom"),
                "NOM 1.0.0\n\nrecord 6gAmMa0003 2026-12-23T09:00:00Z {\n}\n",
            )
            .expect("write notes/alpha.nom");
            fs::write(
                vault_root.join("notes\\alpha.nom"),
                "NOM 1.0.0\n\nrecord 7dElTa0004 2026-12-23T09:00:00Z {\n}\n",
            )
            .expect("write posix backslash nom");
        }

        let registry = CompiledRegistry::empty();
        let (mut service, outcome) = IndexService::open_with_recovery(&vault_root, &registry);
        assert_eq!(
            outcome.health.status,
            IndexHealthStatus::Current,
            "aliased on-disk filenames must not brick the SQLite index into Degraded"
        );
        assert!(service.has_live_connection());
        #[cfg(unix)]
        assert_eq!(service.get_stats().expect("stats").entity_count, 2);
        #[cfg(not(unix))]
        assert_eq!(service.get_stats().expect("stats").entity_count, 1);

        // Incremental sync after adding another aliased file must keep existing entities intact.
        #[cfg(unix)]
        fs::write(
            vault_root.join("alpha.nom "),
            "NOM 1.0.0\n\nrecord 8ePsIl0005 2026-12-23T09:05:00Z {\n}\n",
        )
        .expect("write trailing space nom");
        #[cfg(not(unix))]
        fs::write(
            vault_root.join(" alpha.nom"),
            "NOM 1.0.0\n\nrecord 8ePsIl0005 2026-12-23T09:05:00Z {\n}\n",
        )
        .expect("write leading space nom");
        let synced_stats = service
            .sync_from_vault_directory(&vault_root, &registry)
            .expect("incremental sync must succeed despite aliased file");
        #[cfg(unix)]
        assert_eq!(synced_stats.entity_count, 2);
        #[cfg(not(unix))]
        assert_eq!(synced_stats.entity_count, 1);
        assert_eq!(
            service
                .find_relative_path("4aLpHa0001")
                .expect("lookup alpha")
                .map(|path| path.as_str().to_owned()),
            Some("alpha.nom".to_owned())
        );

        drop(service);
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[cfg(unix)]
    #[test]
    fn open_with_recovery_enters_degraded_without_touching_symlinked_sqlite_or_sidecar() {
        use std::os::unix::fs::symlink;

        let base = unique_vault_root("startup-symlink-sqlite");
        let vault_root = base.join("vault");
        let outside_dir = base.join("outside");
        let metadata_dir = vault_root.join(".stratomicon");
        fs::create_dir_all(&metadata_dir).expect("create metadata dir");
        fs::create_dir_all(&outside_dir).expect("create outside dir");
        fs::write(
            vault_root.join("Alpha.nom"),
            "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
        )
        .expect("write Alpha.nom");

        let outside_db = outside_dir.join("external.sqlite3");
        let database_path = metadata_dir.join(INDEX_FILE_NAME);
        symlink(&outside_db, &database_path).expect("symlink index.sqlite3");

        let registry = CompiledRegistry::empty();
        let (service, outcome) = IndexService::open_with_recovery(&vault_root, &registry);
        assert_eq!(outcome.health.status, IndexHealthStatus::Degraded);
        assert!(!service.has_live_connection());
        assert!(
            !outside_db.exists(),
            "startup recovery must never follow symlinked index.sqlite3"
        );
        drop(service);

        let outside_wal = outside_dir.join("wal-victim.txt");
        fs::write(&outside_wal, "intact").expect("write wal victim");
        fs::remove_file(&database_path).expect("remove db symlink");
        symlink(&outside_wal, metadata_dir.join("index.sqlite3-wal")).expect("symlink wal");

        let (wal_service, wal_outcome) = IndexService::open_with_recovery(&vault_root, &registry);
        assert_eq!(wal_outcome.health.status, IndexHealthStatus::Degraded);
        assert!(!wal_service.has_live_connection());
        assert_eq!(
            fs::read_to_string(&outside_wal).expect("read wal victim"),
            "intact",
            "startup recovery must never overwrite external file via symlinked -wal sidecar"
        );

        drop(wal_service);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn failed_swap_from_degraded_does_not_reopen_unchecked_database_on_disk() {
        let vault_root = unique_vault_root("degraded-swap-no-reopen");
        fs::write(
            vault_root.join("Alpha.nom"),
            "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
        )
        .expect("write Alpha.nom");
        let registry = CompiledRegistry::empty();
        let (mut service, _) = IndexService::open_with_recovery(&vault_root, &registry);

        let _ = service.mark_degraded("Simulated prior corruption.".to_owned());
        assert!(!service.has_live_connection());
        assert_eq!(service.health_status(), IndexHealthStatus::Degraded);

        let database_path = vault_root.join(".stratomicon").join(INDEX_FILE_NAME);
        let missing_staging = vault_root
            .join(".stratomicon")
            .join("rebuild-staging-missing.sqlite3");
        let _ = service.begin_rebuilding();
        let swap_result =
            service.swap_built_staging_index_and_finalize(&database_path, &missing_staging, |_| {
                Ok(())
            });
        assert!(swap_result.is_err());
        assert!(
            !service.has_live_connection(),
            "failed swap from Degraded must never reopen a pre-existing unverified database"
        );

        drop(service);
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[cfg(unix)]
    #[test]
    fn repair_index_rejects_intermediate_parent_symlinks_for_dirty_prefixes_and_paths() {
        use std::os::unix::fs::symlink;

        let vault_root = unique_vault_root("repair-symlink-vault");
        let outside_dir = unique_vault_root("repair-symlink-outside");
        fs::create_dir_all(outside_dir.join("sub")).expect("create outside sub");
        fs::write(
            outside_dir.join("sub/Secret.nom"),
            "NOM 1.0.0\n\nrecord 4sEcReT001 2026-12-23T09:00:00Z {\n    note n1 2026-12-23T09:00:00Z {\n        body \"TOP_SECRET_EXTERNAL\"\n    }\n}\n",
        )
        .expect("write outside secret");
        symlink(&outside_dir, vault_root.join("link_dir")).expect("symlink link_dir");

        let registry = CompiledRegistry::empty();
        let (mut service, _) = IndexService::open_with_recovery(&vault_root, &registry);
        assert_eq!(service.get_stats().expect("stats").entity_count, 0);

        // Case 1: dirty prefix traversing symlinked parent directory.
        let prefix_token = service.health_tracker_mut().mark_pending_commit(
            &crate::index_health::DirtyLedgerScope::FolderPrefix("link_dir/sub".to_owned()),
        );
        service.health_tracker_mut().record_commit_index_failure(
            prefix_token,
            false,
            "Simulated Stage 4 busy.".to_owned(),
        );
        let prefix_report = service
            .repair_index(&registry, false, |_| {})
            .expect("repair prefix");
        assert_eq!(prefix_report.health.status, IndexHealthStatus::Current);
        assert_eq!(
            service.find_relative_path("4sEcReT001").expect("lookup"),
            None,
            "repair_index must never index .nom files reachable only via a symlinked prefix ancestor"
        );

        // Case 2: dirty single path traversing symlinked parent directory.
        let path_token = service.health_tracker_mut().mark_pending_commit(
            &crate::index_health::DirtyLedgerScope::SinglePath(
                "link_dir/sub/Secret.nom".to_owned(),
            ),
        );
        service.health_tracker_mut().record_commit_index_failure(
            path_token,
            false,
            "Simulated Stage 4 busy.".to_owned(),
        );
        let path_report = service
            .repair_index(&registry, false, |_| {})
            .expect("repair path");
        assert_eq!(path_report.health.status, IndexHealthStatus::Current);
        assert_eq!(
            service.find_relative_path("4sEcReT001").expect("lookup"),
            None,
            "repair_index must never index .nom files reachable only via a symlinked parent path"
        );

        drop(service);
        let _ = fs::remove_dir_all(&vault_root);
        let _ = fs::remove_dir_all(&outside_dir);
    }

    #[test]
    fn failed_on_swapped_restores_backup_and_never_marks_stale_staging_db_current() {
        let vault_root = unique_vault_root("swap-on-swapped-rollback");
        fs::write(
            vault_root.join("Alpha.nom"),
            "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
        )
        .expect("write Alpha.nom");
        let registry = CompiledRegistry::empty();
        let (mut service, _) = IndexService::open_with_recovery(&vault_root, &registry);

        let prepared =
            service.prepare_rebuild(1, 0, None, vault_root.clone(), Arc::new(registry.clone()));
        let _ = service.begin_rebuilding();
        let built = prepared.build_staging().expect("build staging");

        let beta_source = "NOM 1.0.0\n\nrecord 5bEtAb0002 2026-12-23T09:01:00Z {\n}\n";
        fs::write(vault_root.join("Beta.nom"), beta_source).expect("write Beta.nom");
        let beta_path = RelativeNomPath::parse("Beta.nom").expect("parse Beta.nom");
        let beta_ast = parse_nom_base_str(beta_source).expect("parse Beta ast");
        service
            .upsert_entity(
                &beta_path,
                &beta_ast,
                &registry,
                FileStatSignature::default(),
                "sha256:beta",
            )
            .expect("upsert Beta");
        assert_eq!(service.get_stats().expect("stats").entity_count, 2);

        let db_path = built.database_path().to_path_buf();
        let staging_path = built.staging_path().to_path_buf();
        let swap_error = service.swap_built_staging_index_and_finalize(
            &db_path,
            &staging_path,
            |_| -> Result<(), CoreError> {
                Err(CoreError::IndexFailure(Box::new(std::io::Error::other(
                    "simulated catch-up sync failure",
                ))))
            },
        );
        assert!(swap_error.is_err());

        if service.has_live_connection() {
            let _ = service.finish_aborted_rebuild_with_live_index();
        }
        assert!(
            service.health_status() != IndexHealthStatus::Current
                || service
                    .find_relative_path("5bEtAb0002")
                    .expect("lookup Beta")
                    .is_some(),
            "must either restore the 2-entity backup or mark index Degraded, never Current with Beta.nom missing"
        );
        assert_eq!(
            service.get_stats().expect("restored stats").entity_count,
            2,
            "restored live backup must preserve both Alpha.nom and Beta.nom"
        );

        drop(service);
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn repair_index_preserves_entities_when_dirty_paths_swap_or_move_and_recreate() {
        let vault_root = unique_vault_root("repair-swap-drop");
        let doc_a = "NOM 1.0.0\n\nrecord 4sWaPa0001 2026-12-23T09:00:00Z {\n}\n";
        let doc_z = "NOM 1.0.0\n\nrecord 5sWaPz0002 2026-12-23T09:00:00Z {\n}\n";
        fs::write(vault_root.join("a.nom"), doc_a).expect("write a.nom");
        fs::write(vault_root.join("z.nom"), doc_z).expect("write z.nom");

        let registry = CompiledRegistry::empty();
        let (mut service, _) = IndexService::open_with_recovery(&vault_root, &registry);
        assert_eq!(service.get_stats().expect("stats").entity_count, 2);

        // Swap a.nom <-> z.nom on disk and record both as dirty.
        fs::write(vault_root.join("a.nom"), doc_z).expect("swap a.nom");
        fs::write(vault_root.join("z.nom"), doc_a).expect("swap z.nom");
        let token = service.health_tracker_mut().mark_pending_commit(
            &crate::index_health::DirtyLedgerScope::PairPaths(
                "a.nom".to_owned(),
                "z.nom".to_owned(),
            ),
        );
        service.health_tracker_mut().record_commit_index_failure(
            token,
            false,
            "Simulated Stage 4 busy.".to_owned(),
        );

        let report = service
            .repair_index(&registry, false, |_| {})
            .expect("repair swapped dirty paths");
        assert_eq!(report.health.status, IndexHealthStatus::Current);
        assert_eq!(
            report.stats.entity_count, 2,
            "swapped dirty paths must preserve both entities"
        );
        assert_eq!(
            service
                .find_relative_path("5sWaPz0002")
                .expect("lookup doc_z")
                .map(|path| path.as_str().to_owned()),
            Some("a.nom".to_owned())
        );
        assert_eq!(
            service
                .find_relative_path("4sWaPa0001")
                .expect("lookup doc_a")
                .map(|path| path.as_str().to_owned()),
            Some("z.nom".to_owned())
        );

        // Move z.nom (doc_a) -> a.nom and write brand-new doc_c at z.nom while dirty.
        let doc_c = "NOM 1.0.0\n\nrecord 6nEwCc0003 2026-12-23T09:05:00Z {\n}\n";
        fs::write(vault_root.join("a.nom"), doc_a).expect("move doc_a to a.nom");
        fs::write(vault_root.join("z.nom"), doc_c).expect("recreate z.nom");
        let move_token = service.health_tracker_mut().mark_pending_commit(
            &crate::index_health::DirtyLedgerScope::PairPaths(
                "a.nom".to_owned(),
                "z.nom".to_owned(),
            ),
        );
        service.health_tracker_mut().record_commit_index_failure(
            move_token,
            false,
            "Simulated Stage 4 busy.".to_owned(),
        );

        let move_report = service
            .repair_index(&registry, false, |_| {})
            .expect("repair move+recreate");
        assert_eq!(move_report.health.status, IndexHealthStatus::Current);
        assert_eq!(move_report.stats.entity_count, 2);
        assert_eq!(
            service
                .find_relative_path("4sWaPa0001")
                .expect("lookup moved doc_a")
                .map(|path| path.as_str().to_owned()),
            Some("a.nom".to_owned())
        );
        assert_eq!(
            service
                .find_relative_path("6nEwCc0003")
                .expect("lookup new doc_c")
                .map(|path| path.as_str().to_owned()),
            Some("z.nom".to_owned())
        );

        drop(service);
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn swap_removes_stale_rollback_journal_so_rebuild_is_not_wiped_or_corrupted() {
        let vault_root = unique_vault_root("stale-hot-journal");
        fs::write(
            vault_root.join("Alpha.nom"),
            "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
        )
        .expect("write Alpha.nom");
        let registry = CompiledRegistry::empty();
        let (mut service, outcome) = IndexService::open_with_recovery(&vault_root, &registry);
        assert_eq!(outcome.health.status, IndexHealthStatus::Current);
        assert_eq!(service.get_stats().expect("stats").entity_count, 1);

        // Produce a genuine SQLite hot rollback journal from an unrelated DELETE-mode DB.
        let scratch_database = vault_root.join("scratch.sqlite3");
        let scratch_connection =
            rusqlite::Connection::open(&scratch_database).expect("open scratch db");
        scratch_connection
            .execute_batch(
                "PRAGMA journal_mode = DELETE;
                 PRAGMA synchronous = FULL;
                 PRAGMA cache_size = 1;
                 CREATE TABLE seed (id INTEGER PRIMARY KEY, pad BLOB);
                 BEGIN IMMEDIATE;
                 INSERT INTO seed (pad) VALUES (zeroblob(16384));",
            )
            .expect("spill hot rollback journal");
        let scratch_journal = vault_root.join("scratch.sqlite3-journal");
        assert!(scratch_journal.is_file(), "scratch hot journal must exist");
        fs::copy(
            &scratch_journal,
            vault_root
                .join(".stratomicon")
                .join("index.sqlite3-journal"),
        )
        .expect("plant stale hot journal next to index.sqlite3");
        drop(scratch_connection);
        let _ = fs::remove_file(&scratch_database);
        let _ = fs::remove_file(&scratch_journal);

        // Simulate repair from Degraded (self.index == None), where swap must remove stale -journal.
        let _ = service.mark_degraded("Simulated prior corruption.".to_owned());
        let report = service
            .repair_index(&registry, true, |_| {})
            .expect("forced rebuild must succeed cleanly");
        assert_eq!(report.health.status, IndexHealthStatus::Current);
        assert_eq!(
            report.stats.entity_count, 1,
            "stale index.sqlite3-journal must not replay over and wipe the rebuilt index"
        );
        assert_eq!(
            service
                .find_relative_path("4aLpHa0001")
                .expect("lookup Alpha")
                .map(|path| path.as_str().to_owned()),
            Some("Alpha.nom".to_owned())
        );

        drop(service);
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[cfg(unix)]
    #[test]
    fn failed_swap_when_wal_checkpoint_is_blocked_does_not_restore_stale_backup_as_current() {
        let vault_root = unique_vault_root("uncheckpointed-wal-loss");
        let alpha_source = "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n";
        fs::write(vault_root.join("Alpha.nom"), alpha_source).expect("write Alpha.nom");
        let registry = CompiledRegistry::empty();
        let (mut service, _) = IndexService::open_with_recovery(&vault_root, &registry);
        service.trim_memory().expect("checkpoint Alpha");

        let database_path = vault_root.join(".stratomicon").join(INDEX_FILE_NAME);
        let external_reader = rusqlite::Connection::open_with_flags(
            &database_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .expect("open external reader");
        external_reader
            .execute_batch("BEGIN; SELECT COUNT(*) FROM entities;")
            .expect("pin WAL read mark");

        // Upsert Beta.nom; frames remain exclusively in index.sqlite3-wal while external_reader is active.
        let beta_source = "NOM 1.0.0\n\nrecord 5bEtAb0002 2026-12-23T09:01:00Z {\n}\n";
        fs::write(vault_root.join("Beta.nom"), beta_source).expect("write Beta.nom");
        let beta_path = RelativeNomPath::parse("Beta.nom").expect("parse Beta.nom");
        let beta_ast = parse_nom_base_str(beta_source).expect("parse Beta");
        service
            .upsert_entity(
                &beta_path,
                &beta_ast,
                &registry,
                FileStatSignature::default(),
                "sha256:beta",
            )
            .expect("upsert Beta into WAL");
        assert_eq!(service.get_stats().expect("stats").entity_count, 2);

        // Build a genuine staging database so staging validation passes, then fail in on_swapped.
        let prepared =
            service.prepare_rebuild(1, 0, None, vault_root.clone(), Arc::new(registry.clone()));
        let built = prepared.build_staging().expect("build staging");
        let staging_path = built.staging_path().to_path_buf();

        let _ = service.begin_rebuilding();
        service
            .index
            .as_ref()
            .expect("live index")
            .set_busy_timeout_for_test(std::time::Duration::from_millis(50));
        let mut reader_holder = Some(external_reader);
        let swap_result = service.swap_built_staging_index_and_finalize(
            &database_path,
            &staging_path,
            |_| -> Result<(), CoreError> {
                // External reader finishes right after finalize_for_rename failed and -wal was unlinked.
                drop(reader_holder.take());
                Err(CoreError::IndexFailure(Box::new(std::io::Error::other(
                    "simulated catch-up sync failure",
                ))))
            },
        );
        assert!(swap_result.is_err());
        drop(reader_holder);
        drop(built);

        if service.has_live_connection() {
            let _ = service.finish_aborted_rebuild_with_live_index();
        }
        assert!(
            !service.has_live_connection(),
            "failed swap after blocked WAL checkpoint must not reopen uncheckpointed backup (status={:?}, beta={:?})",
            service.health_status(),
            service.find_relative_path("5bEtAb0002")
        );

        drop(service);
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn swap_rejects_directory_or_outside_staging_path_without_corrupting_live_index() {
        let vault_root = unique_vault_root("swap-unsafe-staging-cross-os");
        fs::write(
            vault_root.join("Alpha.nom"),
            "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
        )
        .expect("write Alpha.nom");
        let registry = CompiledRegistry::empty();
        let (mut service, _) = IndexService::open_with_recovery(&vault_root, &registry);
        let metadata_dir = vault_root.join(".stratomicon");
        let database_path = metadata_dir.join(INDEX_FILE_NAME);

        // Case 1: directory placed at staging_path must not overwrite live index.sqlite3 or destroy backup.
        let directory_staging = metadata_dir.join("rebuild-staging-dir.sqlite3");
        fs::create_dir_all(&directory_staging).expect("create staging dir");
        let _ = service.begin_rebuilding();
        let directory_error = service.swap_built_staging_index_and_finalize(
            &database_path,
            &directory_staging,
            |_| Ok(()),
        );
        assert!(directory_error.is_err());
        assert!(
            database_path.is_file() && service.has_live_connection(),
            "live index.sqlite3 and live connection must remain intact when staging_path is a directory"
        );
        assert_eq!(service.get_stats().expect("stats").entity_count, 1);

        // Case 2: staging_path outside .stratomicon must be rejected before touching live index.
        let outside_staging = vault_root.join("outside-staging.sqlite3");
        fs::write(&outside_staging, b"not in metadata dir").expect("write outside staging");
        let outside_error =
            service.swap_built_staging_index_and_finalize(&database_path, &outside_staging, |_| {
                Ok(())
            });
        assert!(outside_error.is_err());
        assert!(
            database_path.is_file() && service.has_live_connection(),
            "live index.sqlite3 and live connection must remain intact when staging_path is outside metadata dir"
        );
        assert!(
            outside_staging.is_file(),
            "rejected outside staging file must not be deleted or moved"
        );

        drop(service);
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[cfg(unix)]
    #[test]
    fn swap_rejects_symlink_or_fifo_staging_path_without_corrupting_live_database() {
        use std::os::unix::fs::symlink;
        use std::process::Command;

        let vault_root = unique_vault_root("swap-unsafe-staging-unix");
        fs::write(
            vault_root.join("Alpha.nom"),
            "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
        )
        .expect("write Alpha.nom");
        let registry = CompiledRegistry::empty();
        let (mut service, _) = IndexService::open_with_recovery(&vault_root, &registry);
        let metadata_dir = vault_root.join(".stratomicon");
        let database_path = metadata_dir.join(INDEX_FILE_NAME);

        // Case 1: FIFO at staging_path must fail immediately without blocking or closing live index.
        let fifo_staging = metadata_dir.join("rebuild-staging-fifo.sqlite3");
        if Command::new("mkfifo")
            .arg(&fifo_staging)
            .status()
            .is_ok_and(|exit| exit.success())
        {
            let _ = service.begin_rebuilding();
            let fifo_error = service.swap_built_staging_index_and_finalize(
                &database_path,
                &fifo_staging,
                |_| Ok(()),
            );
            assert!(fifo_error.is_err());
            assert!(
                database_path.is_file() && service.has_live_connection(),
                "FIFO staging_path must be rejected before closing live index"
            );
        }

        // Case 2: symlink at staging_path when index.sqlite3 is absent must not install symlink at index.sqlite3.
        let _ = service.mark_degraded("reset".to_owned());
        let _ = fs::remove_file(&database_path);
        let outside_target = vault_root.join("outside.sqlite3");
        let symlink_staging = metadata_dir.join("rebuild-staging-symlink.sqlite3");
        symlink(&outside_target, &symlink_staging).expect("create staging symlink");
        let _ = service.begin_rebuilding();
        let symlink_error =
            service.swap_built_staging_index_and_finalize(&database_path, &symlink_staging, |_| {
                Ok(())
            });
        assert!(symlink_error.is_err());
        assert!(
            fs::symlink_metadata(&database_path).is_err(),
            "swap must never move a symlink from staging_path onto index.sqlite3"
        );

        drop(service);
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn reconcile_folder_relocation_and_targeted_repair_skip_invalid_utf8_nom_files() {
        let vault_root = unique_vault_root("invalid-utf8-repair");
        fs::create_dir_all(vault_root.join("notes")).expect("create notes dir");
        fs::write(vault_root.join("notes/a_corrupt.nom"), [0xFF_u8, 0xFE_u8])
            .expect("write invalid utf8 nom");
        fs::write(
            vault_root.join("notes/z_valid.nom"),
            "NOM 1.0.0\n\nrecord 4zVaLiD001 2026-12-23T09:00:00Z {\n}\n",
        )
        .expect("write z_valid.nom");

        let registry = CompiledRegistry::empty();
        let (mut service, outcome) = IndexService::open_with_recovery(&vault_root, &registry);
        assert_eq!(outcome.health.status, IndexHealthStatus::Current);
        assert_eq!(service.get_stats().expect("stats").entity_count, 1);

        // Move notes -> archive on disk and reconcile via reconcile_folder_relocation.
        fs::rename(vault_root.join("notes"), vault_root.join("archive")).expect("rename folder");
        let source = RelativeFolderPath::parse("notes").expect("source");
        let target = RelativeFolderPath::parse("archive").expect("target");
        let reconciled = service
            .reconcile_folder_relocation(&source, &target, &registry)
            .expect(
                "reconcile_folder_relocation must skip invalid UTF-8 sibling instead of aborting Pass 2",
            );
        assert_eq!(reconciled, 1);
        assert_eq!(
            service
                .find_relative_path("4zVaLiD001")
                .expect("lookup z_valid")
                .map(|path| path.as_str().to_owned()),
            Some("archive/z_valid.nom".to_owned())
        );

        // Targeted repair on a dirty invalid-UTF-8 file must complete as SingleFileRepair, not escalate to FullRebuild.
        let token = service.health_tracker_mut().mark_pending_commit(
            &crate::index_health::DirtyLedgerScope::SinglePath("archive/a_corrupt.nom".to_owned()),
        );
        service.health_tracker_mut().record_commit_index_failure(
            token,
            false,
            "Simulated Stage 4 busy.".to_owned(),
        );
        let report = service
            .repair_index(&registry, false, |_| {})
            .expect("repair must succeed");
        assert_eq!(
            report.action,
            IndexRepairAction::SingleFileRepair,
            "dirty invalid-UTF-8 .nom file must be skipped in SingleFileRepair without escalating to FullRebuild"
        );

        drop(service);
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn repair_index_preserves_canonical_casing_after_case_only_file_and_folder_rename() {
        let vault_root = unique_vault_root("repair-case-only-rename");
        fs::write(
            vault_root.join("Alpha.nom"),
            "NOM 1.0.0\n\nrecord 4cAsErN001 2026-12-23T09:00:00Z {\n}\n",
        )
        .expect("write Alpha.nom");
        fs::create_dir_all(vault_root.join("Notes")).expect("create Notes dir");
        fs::write(
            vault_root.join("Notes").join("Doc.nom"),
            "NOM 1.0.0\n\nrecord 5cAsEfL002 2026-12-23T09:00:00Z {\n}\n",
        )
        .expect("write Notes/Doc.nom");

        // Runs unconditionally on Windows NTFS and Android/macOS/Linux case-insensitive mounts.
        #[cfg(not(windows))]
        if fs::symlink_metadata(vault_root.join("alpha.nom")).is_err() {
            let _ = fs::remove_dir_all(&vault_root);
            return;
        }

        let registry = CompiledRegistry::empty();
        let (mut service, _) = IndexService::open_with_recovery(&vault_root, &registry);

        // 1. Simulate Stage 3 committed case-only file rename `alpha.nom -> Alpha.nom` + Stage 4 failure.
        let file_token = service.health_tracker_mut().mark_pending_commit(
            &crate::index_health::DirtyLedgerScope::PairPaths(
                "alpha.nom".to_owned(),
                "Alpha.nom".to_owned(),
            ),
        );
        service.health_tracker_mut().record_commit_index_failure(
            file_token,
            false,
            "Simulated Stage 4 busy.".to_owned(),
        );
        let file_report = service
            .repair_index(&registry, false, |_| {})
            .expect("repair case-only file rename");
        assert_eq!(file_report.health.status, IndexHealthStatus::Current);
        assert_eq!(
            service
                .find_relative_path("4cAsErN001")
                .expect("lookup renamed file")
                .map(|path| path.as_str().to_owned()),
            Some("Alpha.nom".to_owned()),
            "targeted repair must keep Alpha.nom rather than overwriting with stale alpha.nom"
        );
        assert_eq!(
            service
                .find_entity_id_by_path("Alpha.nom")
                .expect("lookup Alpha.nom by path"),
            Some("4cAsErN001".to_owned()),
            "exact-case lookup must find Alpha.nom after repair"
        );

        // 2. Simulate Stage 3 committed case-only folder rename `notes -> Notes` + Stage 4 failure.
        let folder_token = service.health_tracker_mut().mark_pending_commit(
            &crate::index_health::DirtyLedgerScope::FolderPrefixes(
                "notes".to_owned(),
                "Notes".to_owned(),
            ),
        );
        service.health_tracker_mut().record_commit_index_failure(
            folder_token,
            false,
            "Simulated Stage 4 busy.".to_owned(),
        );
        let folder_report = service
            .repair_index(&registry, false, |_| {})
            .expect("repair case-only folder rename");
        assert_eq!(folder_report.health.status, IndexHealthStatus::Current);
        assert_eq!(
            service
                .find_relative_path("5cAsEfL002")
                .expect("lookup renamed folder child")
                .map(|path| path.as_str().to_owned()),
            Some("Notes/Doc.nom".to_owned()),
            "targeted repair must keep Notes/Doc.nom rather than overwriting with stale notes/Doc.nom"
        );
        assert_eq!(
            service
                .find_entity_id_by_path("Notes/Doc.nom")
                .expect("lookup Notes/Doc.nom by path"),
            Some("5cAsEfL002".to_owned()),
            "exact-case lookup must find Notes/Doc.nom after repair"
        );

        drop(service);
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn reconcile_folder_relocation_reconciles_unindexed_media_and_sidecar_tags_atomically() {
        let vault_root = unique_vault_root("relocate-media-tags");
        fs::create_dir_all(vault_root.join("album")).expect("create album dir");
        fs::write(
            vault_root.join("album/Note.nom"),
            "NOM 1.0.0\n\nrecord 4rElOcM001 2026-12-30T09:00:00Z {\n}\n",
        )
        .expect("write Note.nom");
        let xmp_sidecar = concat!(
            "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>",
            "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">",
            "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">",
            "<rdf:Description xmlns:lr=\"http://ns.adobe.com/lightroom/1.0/\">",
            "<lr:hierarchicalSubject><rdf:Bag><rdf:li>Travel|Alps</rdf:li></rdf:Bag></lr:hierarchicalSubject>",
            "</rdf:Description></rdf:RDF></x:xmpmeta>",
            "<?xpacket end=\"w\"?>",
        );
        fs::write(vault_root.join("album/old.jpg"), b"\xFF\xD8\xFF\xD9").expect("write old.jpg");
        fs::write(vault_root.join("album/old.jpg.xmp"), xmp_sidecar).expect("write old.jpg.xmp");

        let registry = CompiledRegistry::empty();
        let (mut service, _) = IndexService::open_with_recovery(&vault_root, &registry);
        assert!(service
            .require_index()
            .expect("index")
            .get_vault_file_tags("album/old.jpg")
            .expect("old tags")
            .is_some());

        // Drop a brand-new unindexed image into album/ before renaming album -> trips.
        fs::write(vault_root.join("album/new_dirty.jpg"), b"\xFF\xD8\xFF\xD9")
            .expect("write new_dirty.jpg");
        fs::write(vault_root.join("album/new_dirty.jpg.xmp"), xmp_sidecar)
            .expect("write new_dirty.jpg.xmp");
        fs::rename(vault_root.join("album"), vault_root.join("trips")).expect("rename folder");

        let source = RelativeFolderPath::parse("album").expect("source");
        let target = RelativeFolderPath::parse("trips").expect("target");
        let reconciled = service
            .reconcile_folder_relocation(&source, &target, &registry)
            .expect("reconcile_folder_relocation must succeed");
        assert_eq!(reconciled, 1);

        let index = service.require_index().expect("index");
        assert!(
            index
                .get_vault_file_tags("album/old.jpg")
                .expect("stale source tag lookup")
                .is_none(),
            "old source_folder media tags must be purged"
        );
        let moved_old = index
            .get_vault_file_tags("trips/old.jpg")
            .expect("moved old tags")
            .expect("trips/old.jpg must be indexed");
        assert_eq!(moved_old.tags, vec!["Travel/Alps".to_owned()]);
        let moved_new = index
            .get_vault_file_tags("trips/new_dirty.jpg")
            .expect("moved new_dirty tags")
            .expect("previously unindexed dirty image must be reconciled");
        assert_eq!(moved_new.tags, vec!["Travel/Alps".to_owned()]);

        drop(service);
        let _ = fs::remove_dir_all(&vault_root);
    }
}
