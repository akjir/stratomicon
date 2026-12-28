// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Format-agnostic synchronization orchestration engine ([`SyncEngine`]).
//!
//! Coordinates remote discovery (`SyncRemote::list_objects`), three-layer rollback protection
//! (`sync_generation`, prior-`ETag` ring, monotonic `.nom` revision timestamps), path-independent
//! `.nom` entity move/rename reconciliation, byte-based [`SyncHandler`] dispatch (`.nom`, binary,
//! custom extension, and external plugin `delegate_plugin` hooks), bounded CAS publish retry loops
//! (`If-Match` / `If-None-Match` up to [`MAX_PUBLISH_RETRIES`]), durable local baseline and
//! conflict persistence under `<vault_root>/.stratomicon/sync/`, and exclusive local vault writes
//! through `MutationCoordinator` (`MutationOrigin::Sync`) with OCC.

use std::collections::btree_map::Entry as BTreeEntry;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::io::ErrorKind;
use std::path::Path;
use std::sync::Arc;

use stratomicon_library::nom_base::{parse_nom_base_str, validate_nom_base_in_memory, FileNode};
use stratomicon_library::{
    extract_relative_file_name, extract_relative_parent_folder, sha256_hex,
    split_file_name_stem_extension, NomUtcTimestamp, PathExclusionSet,
};
use stratomicon_plugin::{has_nom_extension, ConflictResolutionPolicy, PluginError, SyncStrategy};

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::fs_util::segments_eq_case_insensitive;
use crate::logging::LogLevel;
use crate::revision::Revision;
use crate::runtime::RelativeNomPath;
use crate::services::ResolvedVaultFileHandle;
use crate::storage::files::FileStore;
use crate::sync::conflict::{ConflictKind, SyncConflictBuilder, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::handler::{
    CleanupMode, DeletionResolution, ExtraLocalFileWrite, ReconcileInput, ReconcileResult,
    SyncHandler,
};
use crate::sync::handlers_builtin::{
    reconcile_via_plugin_callback, BinaryAtomicHandler, PLUGIN_SYNC_HANDLER_PREFIX,
};
use crate::sync::nom_reconcile::NomSyncHandler;
use crate::sync::remote::{
    PutCondition, RemoteError, RemoteEtag, RemoteObject, RemoteObjectMeta, SyncRemote,
};
use crate::sync::resolution::format_bounded_conflict_copy_path;
use crate::sync::store::{
    PersistentBaselineEntry, PersistentBaselineState, MAX_STORED_SYNC_CONFLICTS,
};

/// Default upper bound on compare-and-swap (`If-Match` / `If-None-Match`) publish retry attempts.
pub const MAX_PUBLISH_RETRIES: usize = 5;

/// Stable handler identifier recorded on engine-level conflicts (moves, rollbacks, duplicate IDs).
pub const SYNC_ENGINE_HANDLER_ID: &str = "sync-engine";

/// Maximum deterministic suffix attempts when avoiding path collisions for secondary conflict copies.
const MAX_EXTRA_FILE_COLLISION_ATTEMPTS: usize = 1_000;

/// Maximum cumulative remote payload bytes retained simultaneously in the per-cycle cache (`4 MiB`).
const MAX_REMOTE_CACHE_BYTES: usize = 4 * 1024 * 1024;

/// Maximum number of remote objects retained simultaneously in the per-cycle cache.
const MAX_REMOTE_CACHE_ENTRIES: usize = 64;

/// Maximum deterministic suffix attempts when allocating a temporary staging path for local swaps.
const MAX_SWAP_STAGING_ATTEMPTS: usize = 1_000;

/// Configuration options controlling [`SyncEngine`] reconciliation and CAS retry behavior.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SyncEngineConfig {
    /// Tombstone expiry pruning mode forwarded to [`SyncHandler::reconcile`].
    pub cleanup_mode: CleanupMode,
    /// When `true`, concurrent edits to the same `.nom` block escalate as `BlockContentConflict`.
    /// Default `false` applies strict `NOM Sync 1.0.0` `NOM-SYNC-013` deterministic reconciliation.
    pub escalate_concurrent_block_edits: bool,
    /// When `true`, surviving offline blocks past tombstone expiry escalate as `ExpiredTombstone`.
    /// Default `false` applies strict `NOM Sync 1.0.0` `NOM-SYNC-008` #4 re-addition.
    pub escalate_expired_tombstones: bool,
    /// Maximum CAS publish retry attempts on `RemoteError::PreconditionFailed` (minimum `1`).
    pub max_publish_retries: usize,
}

impl Default for SyncEngineConfig {
    fn default() -> Self {
        Self {
            cleanup_mode: CleanupMode::PruneExpired,
            escalate_concurrent_block_edits: false,
            escalate_expired_tombstones: false,
            max_publish_retries: MAX_PUBLISH_RETRIES,
        }
    }
}

/// Deterministic summary produced by one [`SyncEngine::sync_once`] cycle.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct SyncCycleSummary {
    /// Unresolved conflicts detected or remaining active during this cycle.
    pub conflicts: Vec<SyncConflictReport>,
    /// Vault-relative paths deferred without overwriting because local disk changed mid-sync (OCC).
    pub deferred_local_occ: Vec<String>,
    /// Vault-relative paths deleted locally to match an unconflicted remote deletion.
    pub deleted_local: Vec<String>,
    /// Vault-relative paths deleted on remote via CAS to match an unconflicted local deletion.
    pub deleted_remote: Vec<String>,
    /// Vault-relative paths reconciled via [`SyncHandler`] with merged content.
    pub merged: Vec<String>,
    /// Vault-relative destination paths applied locally from single-sided remote entity moves.
    pub moved_local: Vec<String>,
    /// Vault-relative destination paths propagated to remote from single-sided local entity moves.
    pub moved_remote: Vec<String>,
    /// Vault-relative paths pulled cleanly from remote into local disk and `SQLite`.
    pub pulled: Vec<String>,
    /// Vault-relative paths pushed cleanly to remote via CAS `If-None-Match` or `If-Match`.
    pub pushed: Vec<String>,
    /// Vault-relative paths already synchronized with zero disk or remote mutations needed.
    pub unchanged: Vec<String>,
}

impl SyncCycleSummary {
    /// Returns `true` when one or more unresolved conflicts were recorded during this cycle.
    #[must_use]
    pub fn has_unresolved_conflicts(&self) -> bool {
        !self.conflicts.is_empty()
    }
}

/// Short-lived lock accessor decoupling [`SyncEngine`] remote I/O and local file reads from
/// exclusive [`CoreApi`] access so transport bridges can release `Mutex<CoreApi>` during all
/// network requests, retry sleeps, and local vault scanning.
pub trait SyncCoreAccess {
    /// Executes `operation` with exclusive mutable access to [`CoreApi`], returning
    /// [`SyncError::Core`] with [`CoreError::StaleVaultEpoch`] if the open vault changed.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when locking fails, the vault epoch changed, or `operation` errors.
    fn with_core<T>(
        &mut self,
        operation: impl FnOnce(&mut CoreApi) -> Result<T, SyncError>,
    ) -> Result<T, SyncError>;
}

impl SyncCoreAccess for CoreApi {
    fn with_core<T>(
        &mut self,
        operation: impl FnOnce(&mut CoreApi) -> Result<T, SyncError>,
    ) -> Result<T, SyncError> {
        operation(self)
    }
}

/// Format-agnostic synchronization engine executing baseline tracking, [`SyncHandler`] dispatch,
/// bounded CAS remote publishing, and OCC-protected local writes via `MutationCoordinator`.
pub struct SyncEngine {
    config: SyncEngineConfig,
    deletion_resolutions: BTreeMap<String, BTreeMap<String, DeletionResolution>>,
    extension_handlers: BTreeMap<String, Arc<dyn SyncHandler>>,
    nom_handler: NomSyncHandler,
}

impl SyncEngine {
    /// Creates a [`SyncEngine`] with default `NOM Sync 1.0.0` configuration and retry bounds.
    #[must_use]
    pub fn new() -> Self {
        Self::with_config(SyncEngineConfig::default())
    }

    /// Creates a [`SyncEngine`] configured with explicit [`SyncEngineConfig`].
    #[must_use]
    pub fn with_config(config: SyncEngineConfig) -> Self {
        let nom_handler = NomSyncHandler::new()
            .with_escalate_concurrent_block_edits(config.escalate_concurrent_block_edits)
            .with_escalate_expired_tombstones(config.escalate_expired_tombstones);
        Self {
            config,
            deletion_resolutions: BTreeMap::new(),
            extension_handlers: BTreeMap::new(),
            nom_handler,
        }
    }

    /// Clears all explicit `NOM-SYNC-011` `DeletionResolution` overrides for `target`.
    pub fn clear_deletion_resolutions(&mut self, target: &str) {
        let _ = self.deletion_resolutions.remove(target);
    }

    /// Returns the active [`SyncEngineConfig`].
    #[must_use]
    pub const fn config(&self) -> SyncEngineConfig {
        self.config
    }

    /// Registers a custom byte-based [`SyncHandler`] for non-`.nom` file `extension` (such as `"tdf"`).
    ///
    /// Leading dots and uppercase ASCII letters are normalized automatically.
    pub fn register_extension_handler(&mut self, extension: &str, handler: Arc<dyn SyncHandler>) {
        let normalized = normalize_extension_key(extension);
        if !normalized.is_empty() && normalized != "nom" {
            self.extension_handlers.insert(normalized, handler);
        }
    }

    /// Registers an explicit `NOM-SYNC-011` [`DeletionResolution`] (`Keep` or `Delete`) for
    /// `block_id` on `target_path_or_entity_id` (relative path or 10-char Base62 entity ID).
    pub fn set_deletion_resolution(
        &mut self,
        target_path_or_entity_id: impl Into<String>,
        block_id: impl Into<String>,
        resolution: DeletionResolution,
    ) {
        self.deletion_resolutions
            .entry(target_path_or_entity_id.into())
            .or_default()
            .insert(block_id.into(), resolution);
    }

    /// Executes one full deterministic synchronization cycle against `remote` for the vault
    /// currently open in `core`.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when no vault is open, remote transport fails (offline, timeout,
    /// interrupted write, or exhausted CAS retries), or durable local store I/O fails.
    pub fn sync_once(
        &self,
        core: &mut CoreApi,
        remote: &dyn SyncRemote,
    ) -> Result<SyncCycleSummary, SyncError> {
        self.sync_once_with_access(core, remote)
    }

    /// Executes one full deterministic synchronization cycle against `remote` using short-lived
    /// [`SyncCoreAccess`] lock scopes so all remote network I/O, retry sleeps, and lazy local file
    /// reads execute completely off any outer `Mutex<CoreApi>`.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when no vault is open, the vault epoch changes mid-cycle, remote
    /// transport fails, or durable local store I/O fails.
    pub fn sync_once_with_access<A: SyncCoreAccess>(
        &self,
        core_access: &mut A,
        remote: &dyn SyncRemote,
    ) -> Result<SyncCycleSummary, SyncError> {
        let (
            mut baseline_state,
            exclusions,
            local_handles,
            retention_days,
            unresolved_rollback_paths,
        ) = core_access.with_core(|core| {
            let exclusions = core.vault_exclusions_arc();
            let baseline = core.sync_store()?.load_baseline_state()?;
            let listed = core.list_vault_files()?;
            let mut handles = Vec::with_capacity(listed.len());
            for entry in listed {
                if self.is_path_ignored_by_core(core, &entry.relative_path) {
                    continue;
                }
                match core.resolve_vault_file_handle(&entry.relative_path) {
                    Ok(handle) => handles.push(handle),
                    Err(CoreError::FileNotFound | CoreError::PathExcluded) => {}
                    Err(error) => return Err(SyncError::Core(error)),
                }
            }
            let retention = core.config_document().tombstone_retention_days();
            let unresolved_rollback_paths: BTreeSet<String> = core
                .sync_store()?
                .list_conflicts()
                .unwrap_or_default()
                .into_iter()
                .filter(|report| {
                    report.kind == ConflictKind::SyncGenerationRollback
                        && !report.matches_exclusions(&exclusions)
                })
                .map(|report| report.relative_path)
                .collect();
            Ok((
                baseline,
                exclusions,
                handles,
                retention,
                unresolved_rollback_paths,
            ))
        })?;

        // Off-lock remote listing: treat missing non-root base_path as empty ONLY when the local
        // baseline is empty (initial sync on a fresh subfolder), never wiping a tracked vault.
        let remote_list = match remote.list_objects() {
            Ok(list) => list,
            Err(RemoteError::NotFound { path })
                if path != "/" && baseline_state.entries.is_empty() =>
            {
                Vec::new()
            }
            Err(error) => return Err(SyncError::Remote(error)),
        };
        let observed_generation = remote.sync_generation()?;

        let remote_metas: BTreeMap<String, RemoteObjectMeta> = remote_list
            .into_iter()
            .filter(|meta| !exclusions.is_file_excluded(&meta.path))
            .map(|meta| (meta.path.clone(), meta))
            .collect();
        let local_files = scan_local_vault_handles(local_handles)?;
        let local_entity_index = index_local_entity_paths(&local_files);

        // Layer A (vault-wide sync_generation) + Layer B (per-file prior ETag ring) rollback check.
        let mut rollback_detected = observed_generation
            .is_some_and(|generation| generation < baseline_state.last_sync_generation);
        if !rollback_detected {
            for (path, entry) in &baseline_state.entries {
                let remote_path = entry.effective_remote_path(path);
                if exclusions.is_file_excluded(path) || exclusions.is_file_excluded(remote_path) {
                    continue;
                }
                if let Some(meta) = remote_metas.get(remote_path) {
                    if entry.has_prior_etag(&meta.etag) {
                        rollback_detected = true;
                        break;
                    }
                }
            }
        }
        let vault_rollback_detected = rollback_detected;

        let effective_generation =
            observed_generation.unwrap_or(baseline_state.last_sync_generation);
        let mut cycle = SyncCycleRunner {
            baseline_dirty: false,
            baseline_state: &mut baseline_state,
            cleanly_synced_paths: BTreeSet::new(),
            core_access,
            duplicate_local_entity_ids: local_entity_index.duplicate_ids,
            effective_generation,
            engine: self,
            exclusions,
            handled_paths: BTreeSet::new(),
            local_entity_paths: local_entity_index.unique_paths,
            local_files,
            remote,
            remote_cache: BTreeMap::new(),
            remote_cache_bytes: 0,
            remote_entity_ids: BTreeMap::new(),
            remote_metas,
            remote_nom_probe_initialized: false,
            remote_path_by_entity_id: BTreeMap::new(),
            retention_days,
            rollback_detected,
            summary: SyncCycleSummary::default(),
            unprobed_remote_nom_paths: VecDeque::new(),
            unresolved_rollback_paths,
            vault_rollback_detected,
        };

        let cycle_outcome = cycle.run_cycle_steps();
        let SyncCycleRunner {
            baseline_dirty,
            cleanly_synced_paths: cleanly_synced,
            rollback_detected: finished_rollback,
            summary,
            ..
        } = cycle;

        if let Err(cycle_error) = cycle_outcome {
            persist_partial_cycle_state(
                core_access,
                &cycle_error,
                baseline_dirty,
                &baseline_state,
                &cleanly_synced,
                &summary,
            );
            return Err(cycle_error);
        }

        let post_generation = if finished_rollback {
            None
        } else {
            match remote.sync_generation() {
                Ok(generation) => generation,
                Err(remote_error) => {
                    let sync_error = SyncError::Remote(remote_error);
                    persist_partial_cycle_state(
                        core_access,
                        &sync_error,
                        baseline_dirty,
                        &baseline_state,
                        &cleanly_synced,
                        &summary,
                    );
                    return Err(sync_error);
                }
            }
        };

        core_access.with_core(|core| {
            let now_utc = core.now_utc();
            baseline_state.last_synced_at = Some(now_utc);
            if let Some(generation) = post_generation {
                baseline_state.record_sync_generation(generation);
            }
            // Persist conflicts.json first without GC so freshly streamed conflict blobs are
            // referenced before baseline.json persistence runs unified blob GC across both files.
            persist_cycle_conflicts(core, &cleanly_synced, &summary, false)?;
            persist_baseline_with_gc_warning(core, &baseline_state)?;
            for deferred_path in summary.deferred_local_occ.iter().take(16) {
                core.record_sync_log_lazy(
                    LogLevel::Warn,
                    "sync.local_occ_deferred",
                    None,
                    |fields| {
                        fields.insert("path".to_owned(), deferred_path.clone());
                    },
                );
            }
            Ok(())
        })?;

        Ok(summary)
    }

    /// Returns `true` when `path` is excluded by vault path exclusions or an active plugin
    /// `sync_strategy ignore` rule.
    fn is_path_ignored_by_core(&self, core: &CoreApi, path: &str) -> bool {
        if core.is_path_excluded(path) {
            return true;
        }
        if has_nom_extension(path) {
            return false;
        }
        let extension = extract_normalized_extension(path);
        if self.extension_handlers.contains_key(&extension) {
            return false;
        }
        core.sync_rules_for_path(path).rules.strategy == SyncStrategy::Ignore
    }

    /// Resolves effective `DeletionResolution` overrides for `relative_path` and optional `entity_id`.
    fn resolutions_for(
        &self,
        relative_path: &str,
        entity_id: Option<&str>,
    ) -> BTreeMap<String, DeletionResolution> {
        let mut merged = BTreeMap::new();
        if let Some(id) = entity_id {
            if let Some(by_id) = self.deletion_resolutions.get(id) {
                merged.extend(by_id.iter().map(|(key, value)| (key.clone(), *value)));
            }
        }
        if let Some(by_path) = self.deletion_resolutions.get(relative_path) {
            merged.extend(by_path.iter().map(|(key, value)| (key.clone(), *value)));
        }
        merged
    }

    /// Dispatches byte-based 3-way reconciliation to the appropriate [`SyncHandler`].
    fn reconcile_bytes<A: SyncCoreAccess>(
        &self,
        core_access: &mut A,
        retention_days: i64,
        params: ReconcileBytesParams<'_>,
    ) -> Result<ReconcileResult, SyncError> {
        let now_utc = core_access.with_core(|core| Ok(core.now_utc()))?;
        let resolutions = self.resolutions_for(params.relative_path, params.entity_id);
        let input = ReconcileInput {
            baseline: params.baseline,
            deletion_resolutions: &resolutions,
            local: params.local,
            mode: self.config.cleanup_mode,
            now_utc: now_utc.to_utc_seconds(),
            relative_path: params.relative_path,
            remote: params.remote,
            retention_days,
        };

        if has_nom_extension(params.relative_path) {
            return self.nom_handler.reconcile(input);
        }

        let extension = extract_normalized_extension(params.relative_path);
        if let Some(handler) = self.extension_handlers.get(&extension) {
            return handler.reconcile(input);
        }

        let resolved =
            core_access.with_core(|core| Ok(core.sync_rules_for_path(params.relative_path)))?;
        if resolved.rules.on_conflict == ConflictResolutionPolicy::DelegatePlugin {
            if let Some(plugin_id) = resolved.plugin_id {
                let handler_id = format!("{PLUGIN_SYNC_HANDLER_PREFIX}{plugin_id}");
                let mut fatal_sync_error: Option<SyncError> = None;
                let result =
                    reconcile_via_plugin_callback(&plugin_id, &handler_id, input, |id, request| {
                        let outcome = core_access.with_core(|core| {
                            core.invoke_plugin_sync_hook(id, request)
                                .map_err(SyncError::Core)
                        });
                        outcome.map_err(|error| match error {
                            SyncError::Core(CoreError::Plugin(plugin_error)) => plugin_error,
                            other => {
                                let reason = other.to_string();
                                fatal_sync_error = Some(other);
                                PluginError::WasmExecutionFailed { reason }
                            }
                        })
                    });
                if let Some(error) = fatal_sync_error {
                    return Err(error);
                }
                return result;
            }
        }
        BinaryAtomicHandler::new(resolved.rules.on_conflict).reconcile(input)
    }

    /// Returns the effective bounded CAS publish retry count (minimum `1`).
    const fn max_publish_attempts(&self) -> usize {
        if self.config.max_publish_retries == 0 {
            1
        } else {
            self.config.max_publish_retries
        }
    }
}

impl Default for SyncEngine {
    fn default() -> Self {
        Self::new()
    }
}

/// Pending remote deletion for an anchored baseline entry whose remote object sits at a distinct path.
struct AnchoredLocalDeleteOp {
    base_entry: PersistentBaselineEntry,
    base_path: String,
    entity_id: Option<String>,
    remote_source_path: String,
}

/// Pending local deletion/edit-delete reconciliation for an anchored baseline entry whose remote
/// copy at `resolved_remote_path` disappeared while the local entity remained at that synced path.
struct AnchoredRemoteDeleteOp {
    base_entry: PersistentBaselineEntry,
    base_path: String,
    entity_id: String,
    local_path: String,
}

/// Cached remote object download alongside validated optional `.nom` AST.
struct CachedRemoteObject {
    object: RemoteObject,
    parsed_nom: Result<Option<FileNode>, String>,
}

/// Parameters for finalizing local maps, baseline, and summary after a completed remote move.
struct CompletedRemoteMove<'a> {
    base_entry: &'a PersistentBaselineEntry,
    base_path: &'a str,
    committed_bytes: &'a [u8],
    entity_id: &'a str,
    final_etag: RemoteEtag,
    remote_dest: &'a str,
    source_reused_by_move: bool,
    was_merged: bool,
}

/// Parameters for constructing a [`ConflictKind::CorruptRemoteFile`] report with explicit paths.
struct CorruptRemoteReportParams<'a> {
    detected_at: NomUtcTimestamp,
    local_bytes: Option<&'a [u8]>,
    local_path: Option<String>,
    parse_error: &'a str,
    relative_path: &'a str,
    remote_bytes: &'a [u8],
    remote_etag: &'a RemoteEtag,
    remote_path: Option<String>,
}

/// Outcome of inspecting an existing remote object at a local move destination.
enum ExistingRemoteDestCheck {
    ConflictRecorded,
    SameEntity(RemoteEtag, Vec<u8>),
    Vanished,
}

/// Outcome of lazily reading a tracked local file and verifying its revision matches the cycle snapshot.
enum LazyLocalRead {
    ChangedOnDisk,
    Loaded(Vec<u8>),
    NotTracked,
}

/// Partitioned local `.nom` `<entity_id>` index separating unique owners from duplicate-ID copies.
struct LocalEntityIndex {
    duplicate_ids: BTreeMap<String, Vec<String>>,
    unique_paths: BTreeMap<String, String>,
}

/// Classification of one baseline-tracked `.nom` entity's current local location.
enum LocalEntityState {
    Deleted,
    Moved(String),
    Stayed,
}

/// Pending single-sided local entity move waiting for topological or cycle execution.
struct LocalMoveOp {
    base_entry: PersistentBaselineEntry,
    base_path: String,
    entity_id: String,
    local_dest: String,
    remote_source_path: String,
}

/// Lightweight metadata snapshot of one tracked vault file (bytes loaded lazily on demand).
struct LocalTrackedMeta {
    entity_directive: Option<String>,
    entity_id: Option<String>,
    handle: ResolvedVaultFileHandle,
    revision: Revision,
}

/// Pre-validated member of a local rename cycle (such as `a.nom <-> b.nom`).
struct PreparedLocalCycleMove {
    base_entry: PersistentBaselineEntry,
    base_path: String,
    dest_expected_etag: RemoteEtag,
    entity_id: String,
    final_bytes: Vec<u8>,
    local_bytes: Vec<u8>,
    local_dest: String,
    local_revision: Revision,
    merged_from_remote: bool,
    remote_source_path: String,
}

/// Pre-validated member of a remote rename cycle (such as `a.nom <-> b.nom`).
struct PreparedRemoteCycleMove {
    base_entry: PersistentBaselineEntry,
    base_path: String,
    entity_id: String,
    final_bytes: Vec<u8>,
    local_revision: Revision,
    merged_locally: bool,
    needs_remote_put: bool,
    remote_dest: String,
    remote_etag: RemoteEtag,
}

/// Parameters for rebuilding a conflict report with explicit local/remote paths and side payloads.
struct RebuiltConflictPaths<'a> {
    base_bytes: Option<&'a [u8]>,
    local_bytes: Option<&'a [u8]>,
    local_path: Option<String>,
    relative_path: &'a str,
    remote_bytes: Option<&'a [u8]>,
    remote_etag: Option<String>,
    remote_path: Option<String>,
}

/// Borrowed inputs for [`SyncEngine::reconcile_bytes`].
#[derive(Clone, Copy)]
struct ReconcileBytesParams<'a> {
    baseline: Option<&'a [u8]>,
    entity_id: Option<&'a str>,
    local: &'a [u8],
    relative_path: &'a str,
    remote: &'a [u8],
}

/// Classification of one baseline-tracked `.nom` entity's current remote location.
enum RemoteEntityState {
    Deleted,
    Moved(String),
    Stayed,
}

/// Pending single-sided remote entity move waiting for topological or cycle execution.
struct RemoteMoveOp {
    base_entry: PersistentBaselineEntry,
    base_path: String,
    entity_id: String,
    remote_dest: String,
}

/// Deferred baseline transfer for an entity moved to the exact same path on both devices.
struct SameDestTransfer {
    base_entry: PersistentBaselineEntry,
    base_path: String,
    destination: String,
}

/// Locally staged secondary `KeepBoth` conflict copy written before overwriting remote primary.
struct StagedExtraFile {
    created_by_us: bool,
    path: String,
}

/// Stateful per-cycle runner executing moves, pulls, pushes, merges, and CAS retries.
struct SyncCycleRunner<'a, A: SyncCoreAccess> {
    baseline_dirty: bool,
    baseline_state: &'a mut PersistentBaselineState,
    cleanly_synced_paths: BTreeSet<String>,
    core_access: &'a mut A,
    duplicate_local_entity_ids: BTreeMap<String, Vec<String>>,
    effective_generation: u64,
    engine: &'a SyncEngine,
    exclusions: Arc<PathExclusionSet>,
    handled_paths: BTreeSet<String>,
    local_entity_paths: BTreeMap<String, String>,
    local_files: BTreeMap<String, LocalTrackedMeta>,
    remote: &'a dyn SyncRemote,
    remote_cache: BTreeMap<String, CachedRemoteObject>,
    remote_cache_bytes: usize,
    remote_entity_ids: BTreeMap<String, Option<String>>,
    remote_metas: BTreeMap<String, RemoteObjectMeta>,
    remote_nom_probe_initialized: bool,
    remote_path_by_entity_id: BTreeMap<String, String>,
    retention_days: i64,
    rollback_detected: bool,
    summary: SyncCycleSummary,
    unprobed_remote_nom_paths: VecDeque<String>,
    unresolved_rollback_paths: BTreeSet<String>,
    vault_rollback_detected: bool,
}

impl<A: SyncCoreAccess> SyncCycleRunner<'_, A> {
    /// Executes Layer C rollback pre-scan, duplicate local ID screening, entity-move reconciliation,
    /// and per-path sync across all candidate paths, releasing each path's cached remote payload
    /// immediately after finishing.
    fn run_cycle_steps(&mut self) -> Result<(), SyncError> {
        self.prescan_remote_nom_rollbacks()?;
        self.record_duplicate_local_entity_conflicts()?;
        self.reconcile_entity_moves()?;

        let candidate_paths: Vec<String> = if self.rollback_detected {
            let mut ordered: Vec<String> = self
                .baseline_state
                .entries
                .keys()
                .filter(|path| !self.handled_paths.contains(path.as_str()))
                .cloned()
                .collect();
            let extras: BTreeSet<String> = self
                .local_files
                .keys()
                .chain(self.remote_metas.keys())
                .filter(|path| {
                    !self.baseline_state.entries.contains_key(path.as_str())
                        && !self.handled_paths.contains(path.as_str())
                })
                .cloned()
                .collect();
            ordered.extend(extras);
            ordered
        } else {
            self.local_files
                .keys()
                .chain(self.remote_metas.keys())
                .chain(self.baseline_state.entries.keys())
                .filter(|path| !self.handled_paths.contains(path.as_str()))
                .cloned()
                .collect::<BTreeSet<String>>()
                .into_iter()
                .collect()
        };

        for path in candidate_paths {
            if self.handled_paths.contains(path.as_str()) {
                continue;
            }
            if self.is_path_or_baseline_excluded(&path) || self.should_ignore_path(&path)? {
                continue;
            }
            let outcome = self.sync_single_path(&path);
            self.remove_remote_cache_entry(path.as_str());
            outcome?;
        }
        Ok(())
    }

    /// Returns `true` when `path` or `entry.resolved_remote_path` matches active vault exclusions.
    fn is_baseline_entry_excluded(&self, path: &str, entry: &PersistentBaselineEntry) -> bool {
        self.exclusions.is_file_excluded(path)
            || entry
                .resolved_remote_path
                .as_deref()
                .is_some_and(|remote_path| self.exclusions.is_file_excluded(remote_path))
    }

    /// Returns `true` when `path` itself or its persisted baseline entry matches vault exclusions.
    fn is_path_or_baseline_excluded(&self, path: &str) -> bool {
        self.exclusions.is_file_excluded(path)
            || self
                .baseline_state
                .entries
                .get(path)
                .is_some_and(|entry| self.is_baseline_entry_excluded(path, entry))
    }

    /// Reads the current core UTC timestamp via a short-lived lock scope.
    fn now_utc(&mut self) -> Result<NomUtcTimestamp, SyncError> {
        self.core_access.with_core(|core| Ok(core.now_utc()))
    }

    /// Lazily reads on-disk bytes for a tracked `path` off-lock, verifying the live SHA-256 digest
    /// still matches the cycle-start snapshot revision so concurrent local edits defer via OCC.
    fn load_local_bytes_verified(&self, path: &str) -> Result<LazyLocalRead, SyncError> {
        let Some(meta) = self.local_files.get(path) else {
            return Ok(LazyLocalRead::NotTracked);
        };
        let bytes = match meta.handle.read_bounded_bytes() {
            Ok(bytes) => bytes,
            Err(CoreError::FileNotFound) => return Ok(LazyLocalRead::ChangedOnDisk),
            Err(CoreError::Io(ref io_error)) if io_error.kind() == ErrorKind::NotFound => {
                return Ok(LazyLocalRead::ChangedOnDisk);
            }
            Err(error) => return Err(SyncError::Core(error)),
        };
        if Revision::from_bytes(&bytes) != meta.revision {
            return Ok(LazyLocalRead::ChangedOnDisk);
        }
        Ok(LazyLocalRead::Loaded(bytes))
    }

    /// Best-effort off-lock read of current local bytes for capturing conflict side snapshots.
    fn load_local_bytes_for_conflict(&self, path: &str) -> Result<Option<Vec<u8>>, SyncError> {
        let Some(meta) = self.local_files.get(path) else {
            return Ok(None);
        };
        match meta.handle.read_bounded_bytes() {
            Ok(bytes) => Ok(Some(bytes)),
            Err(CoreError::FileNotFound) => Ok(None),
            Err(CoreError::Io(ref io_error)) if io_error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(SyncError::Core(error)),
        }
    }

    /// Checks off-lock whether the live on-disk file at `relative_path` still matches `expected_revision`.
    fn verify_live_local_revision(
        &mut self,
        relative_path: &str,
        expected_revision: &Revision,
    ) -> Result<bool, SyncError> {
        if let Some(meta) = self.local_files.get(relative_path) {
            let live = meta.handle.compute_bounded_revision()?;
            return Ok(live.as_ref() == Some(expected_revision));
        }
        let handle = self.core_access.with_core(|core| {
            match core.resolve_vault_file_handle(relative_path) {
                Ok(found) => Ok(Some(found)),
                Err(CoreError::FileNotFound) => Ok(None),
                Err(error) => Err(SyncError::Core(error)),
            }
        })?;
        let Some(handle) = handle else {
            return Ok(false);
        };
        let live = handle.compute_bounded_revision()?;
        Ok(live.as_ref() == Some(expected_revision))
    }

    /// Streams lossless base/local/remote conflict side payloads directly to content-addressed
    /// storage (bounded by [`MAX_STORED_SYNC_CONFLICTS`]) and records `report` in the cycle summary.
    fn record_conflict(
        &mut self,
        report: SyncConflictReport,
        base: Option<&[u8]>,
        local: Option<&[u8]>,
        remote: Option<&[u8]>,
    ) -> Result<(), SyncError> {
        if self.summary.conflicts.len() < MAX_STORED_SYNC_CONFLICTS {
            self.core_access.with_core(|core| {
                core.sync_store()?
                    .write_conflict_blobs(base, local, remote)?;
                core.record_sync_log_lazy(
                    LogLevel::Warn,
                    "sync.conflict.detected",
                    None,
                    |fields| {
                        fields.insert("conflict_id".to_owned(), report.conflict_id.clone());
                        fields.insert("kind".to_owned(), report.kind.as_str().to_owned());
                        fields.insert("path".to_owned(), report.relative_path.clone());
                        if let Some(ref entity_id) = report.entity_id {
                            fields.insert("entity_id".to_owned(), entity_id.clone());
                        }
                    },
                );
                Ok(())
            })?;
            self.summary.conflicts.push(report);
        }
        Ok(())
    }

    /// Detects local `.nom` files sharing the same `<entity_id>` (for example after an external
    /// filesystem copy), records [`ConflictKind::DuplicateEntityId`] conflicts, and excludes all
    /// colliding paths from move detection and remote upload.
    fn record_duplicate_local_entity_conflicts(&mut self) -> Result<(), SyncError> {
        if self.rollback_detected || self.duplicate_local_entity_ids.is_empty() {
            return Ok(());
        }
        let duplicates: Vec<(String, Vec<String>)> = self
            .duplicate_local_entity_ids
            .iter()
            .map(|(entity_id, paths)| (entity_id.clone(), paths.clone()))
            .collect();
        for (entity_id, colliding_paths) in duplicates {
            let baseline_match = self
                .baseline_state
                .entries
                .iter()
                .find(|(path, entry)| {
                    !self.is_baseline_entry_excluded(path, entry)
                        && entry.entity_id.as_deref() == Some(entity_id.as_str())
                })
                .map(|(path, entry)| (path.clone(), entry.clone()));
            let primary_path = baseline_match
                .as_ref()
                .and_then(|(base_path, _)| {
                    colliding_paths
                        .iter()
                        .find(|candidate| *candidate == base_path)
                        .cloned()
                })
                .or_else(|| colliding_paths.first().cloned());
            let Some(primary_path) = primary_path else {
                continue;
            };
            let base_bytes =
                self.load_baseline_bytes(baseline_match.as_ref().map(|(_, entry)| entry))?;
            let detected_at = self.now_utc()?;
            for duplicate_path in &colliding_paths {
                if duplicate_path == &primary_path {
                    continue;
                }
                let local_bytes = self.load_local_bytes_for_conflict(duplicate_path)?;
                let report = SyncConflictReport::build(SyncConflictBuilder {
                    base_bytes: base_bytes.as_deref(),
                    block_ids: Vec::new(),
                    conflict_copy_path: None,
                    detected_at,
                    detail: "Multiple local files declare the same entity identifier; remove or reassign duplicate files before syncing.",
                    entity_id: Some(entity_id.clone()),
                    handler_id: SYNC_ENGINE_HANDLER_ID,
                    kind: ConflictKind::DuplicateEntityId,
                    local_bytes: local_bytes.as_deref(),
                    local_path: Some(duplicate_path.clone()),
                    relative_path: &primary_path,
                    remote_bytes: None,
                    remote_etag: None,
                    remote_path: None,
                });
                self.record_conflict(report, base_bytes.as_deref(), local_bytes.as_deref(), None)?;
            }
            for path in colliding_paths {
                self.handled_paths.insert(path);
            }
            if let Some((base_path, entry)) = baseline_match {
                self.handled_paths.insert(base_path);
                if let Some(resolved_path) = entry.resolved_remote_path {
                    if !self.baseline_state.entries.contains_key(&resolved_path)
                        && !self.local_files.contains_key(&resolved_path)
                    {
                        self.handled_paths.insert(resolved_path);
                    }
                }
            }
        }
        Ok(())
    }

    /// Returns `true` when `path` is excluded by vault path exclusions or an active plugin
    /// `sync_strategy ignore` rule.
    fn should_ignore_path(&mut self, path: &str) -> Result<bool, SyncError> {
        if self.exclusions.is_file_excluded(path) {
            return Ok(true);
        }
        if has_nom_extension(path) {
            return Ok(false);
        }
        let extension = extract_normalized_extension(path);
        if self.engine.extension_handlers.contains_key(&extension) {
            return Ok(false);
        }
        self.core_access
            .with_core(|core| Ok(self.engine.is_path_ignored_by_core(core, path)))
    }

    /// Removes `path` from the per-cycle remote cache and decrements tracked cached byte usage.
    fn remove_remote_cache_entry(&mut self, path: &str) {
        if let Some(removed) = self.remote_cache.remove(path) {
            self.remote_cache_bytes = self
                .remote_cache_bytes
                .saturating_sub(removed.object.bytes.len());
        }
    }

    /// Inserts `cached` for `path`, updating tracked cached byte usage accurately.
    fn insert_remote_cache_entry(&mut self, path: String, cached: CachedRemoteObject) {
        self.remove_remote_cache_entry(path.as_str());
        self.remote_cache_bytes = self
            .remote_cache_bytes
            .saturating_add(cached.object.bytes.len());
        self.remote_cache.insert(path, cached);
    }

    /// Evicts cached remote payloads until both entry count and cumulative bytes stay within
    /// [`MAX_REMOTE_CACHE_ENTRIES`] and [`MAX_REMOTE_CACHE_BYTES`], keeping `protected_path`.
    fn trim_remote_cache_if_needed(&mut self, protected_path: Option<&str>) {
        while self.remote_cache.len() > MAX_REMOTE_CACHE_ENTRIES
            || self.remote_cache_bytes > MAX_REMOTE_CACHE_BYTES
        {
            let Some(evict_key) = self
                .remote_cache
                .keys()
                .find(|key| Some(key.as_str()) != protected_path)
                .cloned()
            else {
                break;
            };
            self.remove_remote_cache_entry(evict_key.as_str());
        }
    }

    /// Downloads and caches `path` from remote at most once unless `force_refresh` is set.
    fn fetch_remote(
        &mut self,
        path: &str,
        force_refresh: bool,
    ) -> Result<Option<&CachedRemoteObject>, SyncError> {
        if force_refresh || !self.remote_cache.contains_key(path) {
            let Some(object) = self.remote.get_object(path)? else {
                self.remove_remote_cache_entry(path);
                return Ok(None);
            };
            let parsed_nom = parse_and_validate_remote_nom(path, &object.bytes);
            self.insert_remote_cache_entry(
                path.to_owned(),
                CachedRemoteObject { object, parsed_nom },
            );
            self.trim_remote_cache_if_needed(Some(path));
        }
        Ok(self.remote_cache.get(path))
    }

    /// Performs a read-only Layer B/C rollback pre-scan across changed baseline `.nom` files
    /// before any destructive local deletions or moves execute, so alphabetical path ordering
    /// never deletes post-backup local files before rollback detection triggers.
    fn prescan_remote_nom_rollbacks(&mut self) -> Result<(), SyncError> {
        if self.rollback_detected {
            return Ok(());
        }
        let changed_nom_entries: Vec<(String, PersistentBaselineEntry)> = self
            .baseline_state
            .entries
            .iter()
            .filter_map(|(path, entry)| {
                if self.is_baseline_entry_excluded(path, entry) {
                    return None;
                }
                let remote_path = entry.effective_remote_path(path);
                if has_nom_extension(remote_path)
                    && self
                        .remote_metas
                        .get(remote_path)
                        .is_some_and(|meta| meta.etag != entry.remote_etag)
                {
                    Some((remote_path.to_owned(), entry.clone()))
                } else {
                    None
                }
            })
            .collect();

        for (remote_path, base_entry) in changed_nom_entries {
            let Some(remote_download) = self.fetch_remote(&remote_path, false)? else {
                continue;
            };
            let remote_etag = remote_download.object.meta.etag.clone();
            let remote_parsed = remote_download.parsed_nom.clone();
            let discovered_id = remote_parsed
                .as_ref()
                .ok()
                .and_then(Option::as_ref)
                .map(|node| node.entity.id.clone());
            self.record_probed_remote_entity_id(&remote_path, discovered_id.as_deref());

            let etag_rolled_back = base_entry.has_prior_etag(&remote_etag);
            let timestamp_rolled_back = self.check_nom_timestamp_rollback(
                &base_entry,
                remote_parsed.as_ref().ok().and_then(Option::as_ref),
            )?;
            if etag_rolled_back || timestamp_rolled_back {
                self.rollback_detected = true;
                self.vault_rollback_detected = true;
                break;
            }
            self.trim_remote_cache_if_needed(None);
        }
        Ok(())
    }

    /// Evaluates Layer C `.nom` monotonic timestamp rollback against `base` and its stored
    /// baseline bytes `B`, excluding prunable `deleted` tombstones per `NOM-SYNC-008` #3.
    fn check_nom_timestamp_rollback(
        &mut self,
        base: &PersistentBaselineEntry,
        remote_file: Option<&FileNode>,
    ) -> Result<bool, SyncError> {
        let Some(remote) = remote_file else {
            return Ok(false);
        };
        let base_bytes = self.load_baseline_bytes(Some(base))?;
        let expected_entity_id = resolve_baseline_entry_entity_id(base, base_bytes.as_deref());
        if expected_entity_id.as_deref() != Some(remote.entity.id.as_str()) {
            return Ok(false);
        }
        if let Some(base_entity_modified) = base.entity_modified {
            if remote.entity.modified < base_entity_modified {
                return Ok(true);
            }
        }
        Ok(is_nom_timestamp_rollback_with_baseline_bytes(
            base,
            base_bytes.as_deref(),
            Some(remote),
        ))
    }

    /// Returns `true` when `remote_dest` is occupied by a distinct local file, permitting
    /// case-only renames of `base_path` itself on case-insensitive filesystems (Windows NTFS, Android).
    fn is_local_move_dest_occupied(
        &mut self,
        base_path: &str,
        remote_dest: &str,
    ) -> Result<bool, SyncError> {
        if self.local_files.contains_key(remote_dest) {
            return Ok(true);
        }
        let dest_handle = self.core_access.with_core(|core| {
            match core.resolve_vault_file_handle(remote_dest) {
                Ok(handle) => Ok(Some(handle)),
                Err(CoreError::FileNotFound) => Ok(None),
                Err(error) => Err(SyncError::Core(error)),
            }
        })?;
        let Some(dest_handle) = dest_handle else {
            return Ok(false);
        };
        let is_same_file_case_alias = self.local_files.get(base_path).is_some_and(|source| {
            is_case_only_same_file_move_alias(
                base_path,
                remote_dest,
                source.handle.canonical_path(),
                dest_handle.canonical_path(),
            )
        });
        Ok(!is_same_file_case_alias)
    }

    /// Returns `true` when `relative_path` currently exists locally in either the cycle snapshot
    /// or live on disk.
    fn is_local_path_occupied(&mut self, relative_path: &str) -> Result<bool, SyncError> {
        if self.local_files.contains_key(relative_path) {
            return Ok(true);
        }
        self.core_access
            .with_core(|core| match core.resolve_vault_file_handle(relative_path) {
                Ok(_) => Ok(true),
                Err(CoreError::FileNotFound) => Ok(false),
                Err(error) => Err(SyncError::Core(error)),
            })
    }

    /// Resolves the expected `<entity_directive>` for a baseline-tracked local `.nom` file
    /// from the cycle snapshot, falling back to stored baseline bytes when absent.
    fn expected_nom_directive(
        &mut self,
        local_path: &str,
        base: &PersistentBaselineEntry,
    ) -> Result<Option<String>, SyncError> {
        if let Some(directive) = self
            .local_files
            .get(local_path)
            .and_then(|meta| meta.entity_directive.clone())
        {
            return Ok(Some(directive));
        }
        let base_bytes = self.load_baseline_bytes(Some(base))?;
        Ok(base_bytes
            .as_deref()
            .and_then(parse_nom_bytes_opt)
            .map(|node| node.entity.directive))
    }

    /// Refreshes the in-memory `local_files` snapshot after a local sync write or move.
    fn refresh_local_tracked_meta(
        &mut self,
        relative_path: &str,
        bytes: &[u8],
        entity_id: Option<String>,
    ) -> Result<(), SyncError> {
        let handle = self.core_access.with_core(|core| {
            match core.resolve_vault_file_handle(relative_path) {
                Ok(found) => Ok(Some(found)),
                Err(CoreError::FileNotFound) => Ok(None),
                Err(error) => Err(SyncError::Core(error)),
            }
        })?;
        if let Some(resolved_handle) = handle {
            let (parsed_id, entity_directive) = extract_nom_identity(relative_path, bytes);
            self.local_files.insert(
                relative_path.to_owned(),
                LocalTrackedMeta {
                    entity_directive,
                    entity_id: entity_id.or(parsed_id),
                    handle: resolved_handle,
                    revision: Revision::from_bytes(bytes),
                },
            );
        }
        Ok(())
    }

    /// Writes `bytes` into the baseline blob store and records an updated baseline entry for `path`.
    fn save_baseline_entry(
        &mut self,
        path: &str,
        bytes: &[u8],
        remote_etag: RemoteEtag,
        previous_entry: Option<&PersistentBaselineEntry>,
    ) -> Result<(), SyncError> {
        let (source_digest, synced_at) = self.core_access.with_core(|core| {
            let digest = core.sync_store()?.write_baseline_blob(bytes)?;
            Ok((digest, core.now_utc()))
        })?;
        let (entity_id, entity_modified, max_block_modified) = extract_nom_metadata(path, bytes);
        let mut entry = PersistentBaselineEntry {
            byte_size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
            entity_id,
            entity_modified,
            max_block_modified,
            previous_remote_etags: Vec::new(),
            relative_path: path.to_owned(),
            remote_etag,
            resolved_remote_path: None,
            source_digest,
            sync_generation: self.effective_generation,
            synced_at,
        };
        if let Some(previous) = previous_entry {
            entry.inherit_prior_etags(previous);
        }
        self.baseline_state.entries.insert(path.to_owned(), entry);
        self.baseline_dirty = true;
        Ok(())
    }

    /// Removes `path` from the in-memory baseline map and marks baseline dirty for persistence.
    fn remove_baseline_entry(&mut self, path: &str) {
        if self.baseline_state.entries.remove(path).is_some() {
            self.baseline_dirty = true;
        }
    }

    /// Removes `path` from the in-memory baseline map only when still owned by `entity_id`.
    fn remove_baseline_entry_if_owned(&mut self, path: &str, entity_id: &str) {
        let owned = self
            .baseline_state
            .entries
            .get(path)
            .is_some_and(|entry| entry.entity_id.as_deref() == Some(entity_id));
        if owned {
            self.remove_baseline_entry(path);
        }
    }

    /// Removes `path` from the in-memory baseline map only when it still holds the matching
    /// anchored pending-delete entry (`entity_id` + `resolved_remote_path`).
    fn remove_anchored_baseline_entry(
        &mut self,
        path: &str,
        expected_entity_id: Option<&str>,
        expected_remote_path: &str,
    ) {
        let matches_anchor = self.baseline_state.entries.get(path).is_some_and(|entry| {
            entry.entity_id.as_deref() == expected_entity_id
                && entry.resolved_remote_path.as_deref() == Some(expected_remote_path)
        });
        if matches_anchor {
            self.remove_baseline_entry(path);
        }
    }

    /// Loads baseline bytes `B` for `entry` from `.stratomicon/sync/blobs/`.
    fn load_baseline_bytes(
        &mut self,
        entry: Option<&PersistentBaselineEntry>,
    ) -> Result<Option<Vec<u8>>, SyncError> {
        match entry {
            Some(base) => self
                .core_access
                .with_core(|core| core.sync_store()?.read_baseline_bytes(base)),
            None => Ok(None),
        }
    }

    /// Detects and executes single-sided moves, concurrent move conflicts, path reuses, rename
    /// chains, and swaps across all baseline-tracked `.nom` entities in topological order.
    fn reconcile_entity_moves(&mut self) -> Result<(), SyncError> {
        if self.rollback_detected {
            return Ok(());
        }
        let tracked: Vec<(String, String, PersistentBaselineEntry)> = self
            .baseline_state
            .entries
            .iter()
            .filter_map(|(path, entry)| {
                if self.is_baseline_entry_excluded(path, entry) {
                    return None;
                }
                entry
                    .entity_id
                    .as_ref()
                    .map(|entity_id| (path.clone(), entity_id.clone(), entry.clone()))
            })
            .collect();

        let unowned_anchored_deletes: Vec<(String, PersistentBaselineEntry, String)> = self
            .baseline_state
            .entries
            .iter()
            .filter_map(|(path, entry)| {
                if self.is_baseline_entry_excluded(path, entry) {
                    return None;
                }
                if entry.entity_id.is_none() {
                    entry
                        .resolved_remote_path
                        .as_ref()
                        .map(|remote_path| (path.clone(), entry.clone(), remote_path.clone()))
                } else {
                    None
                }
            })
            .collect();

        let mut anchored_local_deletes: Vec<AnchoredLocalDeleteOp> = Vec::new();
        let mut anchored_remote_deletes: Vec<AnchoredRemoteDeleteOp> = Vec::new();
        let mut clean_local_deletes: BTreeMap<String, PersistentBaselineEntry> = BTreeMap::new();
        let mut clean_remote_deletes: BTreeMap<String, PersistentBaselineEntry> = BTreeMap::new();
        let mut divergent_moves: Vec<(String, String, PersistentBaselineEntry, String, String)> =
            Vec::new();
        let mut local_moves: BTreeMap<String, LocalMoveOp> = BTreeMap::new();
        let mut remote_moves: BTreeMap<String, RemoteMoveOp> = BTreeMap::new();
        let mut retired_tracked_baselines: Vec<(String, String)> = Vec::new();
        let mut retired_unowned_anchors: Vec<(String, String)> = Vec::new();
        let mut same_dest_transfers: Vec<SameDestTransfer> = Vec::new();

        for (base_path, base_entry, remote_source_path) in unowned_anchored_deletes {
            if self.handled_paths.contains(&base_path) {
                continue;
            }
            if !self.remote_metas.contains_key(&remote_source_path) {
                retired_unowned_anchors.push((base_path, remote_source_path));
                continue;
            }
            anchored_local_deletes.push(AnchoredLocalDeleteOp {
                base_entry,
                base_path,
                entity_id: None,
                remote_source_path,
            });
        }

        // Phase 1: Read-only identity classification and Layer B/C rollback check before any writes.
        for (base_path, entity_id, base_entry) in tracked {
            if self.handled_paths.contains(&base_path)
                || self.duplicate_local_entity_ids.contains_key(&entity_id)
            {
                continue;
            }
            let local_state = match self.local_entity_paths.get(&entity_id) {
                Some(current_local_path) if current_local_path == &base_path => {
                    LocalEntityState::Stayed
                }
                Some(moved_local_path) => LocalEntityState::Moved(moved_local_path.clone()),
                None => LocalEntityState::Deleted,
            };

            let remote_left_base = match self.remote_metas.get(&base_path) {
                None => true,
                Some(meta)
                    if base_entry.resolved_remote_path.is_none()
                        && meta.etag == base_entry.remote_etag =>
                {
                    false
                }
                Some(_) => {
                    let remote_id_at_base = self.probe_remote_entity_id(&base_path)?;
                    remote_id_at_base.as_deref() != Some(entity_id.as_str())
                }
            };
            let preferred_remote =
                base_entry
                    .resolved_remote_path
                    .as_deref()
                    .or(match &local_state {
                        LocalEntityState::Moved(dest) => Some(dest.as_str()),
                        LocalEntityState::Deleted | LocalEntityState::Stayed => None,
                    });
            let remote_state = if remote_left_base {
                let mut found_resolved = None;
                if let Some(resolved_path) = base_entry.resolved_remote_path.as_deref() {
                    if resolved_path != base_path && self.remote_metas.contains_key(resolved_path) {
                        let discovered = self.probe_remote_entity_id(resolved_path)?;
                        if discovered.as_deref() == Some(entity_id.as_str()) {
                            found_resolved = Some(resolved_path.to_owned());
                        }
                        self.trim_remote_cache_if_needed(None);
                    }
                }
                match found_resolved {
                    Some(dest) => RemoteEntityState::Moved(dest),
                    None => match self.find_remote_moved_path(
                        &entity_id,
                        &base_path,
                        preferred_remote,
                    )? {
                        Some(dest) => RemoteEntityState::Moved(dest),
                        None => RemoteEntityState::Deleted,
                    },
                }
            } else {
                RemoteEntityState::Stayed
            };

            // Layer B/C rollback gate on any remote move target before any mutation occurs.
            if let RemoteEntityState::Moved(ref remote_dest) = remote_state {
                let actual_local_path = match &local_state {
                    LocalEntityState::Moved(local_dest) => Some(local_dest.as_str()),
                    LocalEntityState::Stayed => Some(base_path.as_str()),
                    LocalEntityState::Deleted => None,
                };
                if self.detect_and_record_remote_move_rollback(
                    &base_path,
                    actual_local_path,
                    &base_entry,
                    remote_dest,
                )? {
                    return Ok(());
                }
            }

            if self.unresolved_rollback_paths.contains(&base_path) {
                continue;
            }

            match (local_state, remote_state) {
                (LocalEntityState::Moved(local_dest), RemoteEntityState::Moved(remote_dest))
                    if local_dest != remote_dest =>
                {
                    if base_entry.resolved_remote_path.as_deref() == Some(remote_dest.as_str()) {
                        local_moves.insert(
                            remote_dest.clone(),
                            LocalMoveOp {
                                base_entry,
                                base_path,
                                entity_id,
                                local_dest,
                                remote_source_path: remote_dest,
                            },
                        );
                    } else {
                        divergent_moves.push((
                            base_path,
                            entity_id,
                            base_entry,
                            local_dest,
                            remote_dest,
                        ));
                    }
                }
                (LocalEntityState::Moved(local_dest), RemoteEntityState::Moved(remote_dest)) => {
                    // Evict immediately so identical folder renames never pin O(N) payloads in RAM.
                    self.remove_remote_cache_entry(remote_dest.as_str());
                    same_dest_transfers.push(SameDestTransfer {
                        base_entry,
                        base_path,
                        destination: local_dest,
                    });
                }
                (LocalEntityState::Moved(local_dest), RemoteEntityState::Stayed) => {
                    local_moves.insert(
                        base_path.clone(),
                        LocalMoveOp {
                            base_entry,
                            base_path: base_path.clone(),
                            entity_id,
                            local_dest,
                            remote_source_path: base_path,
                        },
                    );
                }
                (LocalEntityState::Stayed, RemoteEntityState::Moved(remote_dest)) => {
                    let remote_base_is_tracked_peer = self.remote_metas.contains_key(&base_path)
                        && self
                            .probe_remote_entity_id(&base_path)?
                            .is_some_and(|other_id| {
                                other_id != entity_id
                                    && self.baseline_state.entries.iter().any(
                                        |(peer_path, peer_base)| {
                                            peer_path != &base_path
                                                && !self.is_baseline_entry_excluded(
                                                    peer_path, peer_base,
                                                )
                                                && peer_base.resolved_remote_path.is_none()
                                                && peer_base.entity_id.as_deref()
                                                    == Some(other_id.as_str())
                                                && self
                                                    .local_entity_paths
                                                    .get(&other_id)
                                                    .map(String::as_str)
                                                    == Some(peer_path.as_str())
                                        },
                                    )
                            });
                    if base_entry.resolved_remote_path.as_deref() == Some(remote_dest.as_str())
                        && !remote_base_is_tracked_peer
                    {
                        local_moves.insert(
                            remote_dest.clone(),
                            LocalMoveOp {
                                base_entry,
                                base_path: base_path.clone(),
                                entity_id,
                                local_dest: base_path,
                                remote_source_path: remote_dest,
                            },
                        );
                    } else {
                        remote_moves.insert(
                            base_path.clone(),
                            RemoteMoveOp {
                                base_entry,
                                base_path,
                                entity_id,
                                remote_dest,
                            },
                        );
                    }
                }
                (LocalEntityState::Deleted, RemoteEntityState::Moved(remote_dest))
                    if base_entry.resolved_remote_path.as_deref() == Some(remote_dest.as_str()) =>
                {
                    anchored_local_deletes.push(AnchoredLocalDeleteOp {
                        base_entry,
                        base_path,
                        entity_id: Some(entity_id),
                        remote_source_path: remote_dest,
                    });
                }
                (LocalEntityState::Moved(local_dest), RemoteEntityState::Deleted)
                    if base_entry.resolved_remote_path.as_deref() == Some(local_dest.as_str()) =>
                {
                    if !self.unresolved_rollback_paths.contains(&local_dest) {
                        anchored_remote_deletes.push(AnchoredRemoteDeleteOp {
                            base_entry,
                            base_path,
                            entity_id,
                            local_path: local_dest,
                        });
                    }
                }
                (LocalEntityState::Deleted, RemoteEntityState::Deleted)
                    if base_entry.resolved_remote_path.is_some() =>
                {
                    retired_tracked_baselines.push((base_path, entity_id));
                }
                (LocalEntityState::Moved(_), RemoteEntityState::Deleted) => {
                    retired_tracked_baselines.push((base_path, entity_id));
                }
                (LocalEntityState::Deleted, RemoteEntityState::Stayed)
                    if self
                        .remote_metas
                        .get(&base_path)
                        .is_some_and(|meta| meta.etag == base_entry.remote_etag) =>
                {
                    clean_local_deletes.insert(base_path, base_entry);
                }
                (LocalEntityState::Stayed, RemoteEntityState::Deleted)
                    if !self.unresolved_rollback_paths.contains(&base_path)
                        && self
                            .local_files
                            .get(&base_path)
                            .is_some_and(|meta| meta.revision == base_entry.source_digest) =>
                {
                    clean_remote_deletes.insert(base_path, base_entry);
                }
                _ => {}
            }
        }

        // Phase 2: Record divergent two-sided move conflicts.
        let mut blocked_paths: BTreeSet<String> = BTreeSet::new();
        for (base_path, entity_id, base_entry, local_dest, remote_dest) in divergent_moves {
            let base_bytes = self.load_baseline_bytes(Some(&base_entry))?;
            let local_bytes = self.load_local_bytes_for_conflict(&local_dest)?;
            let remote_download = self.fetch_remote(&remote_dest, false)?;
            let remote_bytes = remote_download.map(|dl| dl.object.bytes.clone());
            let remote_etag = remote_download.map(|dl| dl.object.meta.etag.as_str().to_owned());
            let detected_at = self.now_utc()?;
            let report = SyncConflictReport::build(SyncConflictBuilder {
                base_bytes: base_bytes.as_deref(),
                block_ids: Vec::new(),
                conflict_copy_path: None,
                detected_at,
                detail: "Entity was moved or renamed to different paths on both devices.",
                entity_id: Some(entity_id),
                handler_id: SYNC_ENGINE_HANDLER_ID,
                kind: ConflictKind::PathConflict,
                local_bytes: local_bytes.as_deref(),
                local_path: Some(local_dest.clone()),
                relative_path: &base_path,
                remote_bytes: remote_bytes.as_deref(),
                remote_etag,
                remote_path: Some(remote_dest.clone()),
            });
            self.record_conflict(
                report,
                base_bytes.as_deref(),
                local_bytes.as_deref(),
                remote_bytes.as_deref(),
            )?;
            self.remove_remote_cache_entry(remote_dest.as_str());
            blocked_paths.insert(base_path.clone());
            self.handled_paths.insert(base_path);
            self.handled_paths.insert(local_dest);
            self.handled_paths.insert(remote_dest);
        }

        // Prevent Phases 3, 4, and 5 from overwriting baseline entries anchored by unresolved
        // Phase 2 divergent PathConflicts (including any move chains leading into them).
        if !blocked_paths.is_empty() {
            loop {
                let mut changed = false;
                let blocked_local_keys: Vec<String> = local_moves
                    .iter()
                    .filter(|(_, op)| blocked_paths.contains(&op.local_dest))
                    .map(|(key, _)| key.clone())
                    .collect();
                for key in blocked_local_keys {
                    if let Some(op) = local_moves.remove(&key) {
                        blocked_paths.insert(op.base_path.clone());
                        blocked_paths.insert(op.remote_source_path.clone());
                        self.mark_local_move_paths_handled(
                            &op.base_path,
                            &op.remote_source_path,
                            &op.local_dest,
                        );
                        changed = true;
                    }
                }
                let blocked_remote_keys: Vec<String> = remote_moves
                    .iter()
                    .filter(|(_, op)| blocked_paths.contains(&op.remote_dest))
                    .map(|(key, _)| key.clone())
                    .collect();
                for key in blocked_remote_keys {
                    if let Some(op) = remote_moves.remove(&key) {
                        blocked_paths.insert(op.base_path.clone());
                        self.handled_paths.insert(op.base_path);
                        self.handled_paths.insert(op.remote_dest);
                        changed = true;
                    }
                }
                if !changed {
                    break;
                }
            }
        }

        // Phase 2b: Apply deferred Phase 1 baseline retirements and execute anchored local and
        // remote deletions before move graphs so vacated paths are freed without mutating state
        // prior to Phase 1's rollback gate.
        for (base_path, remote_source_path) in retired_unowned_anchors {
            if blocked_paths.contains(&base_path) || blocked_paths.contains(&remote_source_path) {
                continue;
            }
            self.remove_anchored_baseline_entry(&base_path, None, &remote_source_path);
            self.cleanly_synced_paths.insert(base_path.clone());
            if !self.local_files.contains_key(&base_path)
                && !self.remote_metas.contains_key(&base_path)
            {
                self.handled_paths.insert(base_path);
            }
        }
        for (base_path, entity_id) in retired_tracked_baselines {
            if blocked_paths.contains(&base_path) {
                continue;
            }
            self.remove_baseline_entry_if_owned(&base_path, &entity_id);
            self.cleanly_synced_paths.insert(base_path.clone());
            if !self.local_files.contains_key(&base_path)
                && !self.remote_metas.contains_key(&base_path)
            {
                self.handled_paths.insert(base_path);
            }
        }
        for op in anchored_local_deletes {
            if blocked_paths.contains(&op.base_path)
                || blocked_paths.contains(&op.remote_source_path)
                || self.unresolved_rollback_paths.contains(&op.base_path)
            {
                self.handled_paths.insert(op.base_path);
                self.handled_paths.insert(op.remote_source_path);
                continue;
            }
            self.execute_anchored_local_delete(op)?;
            if self.rollback_detected {
                return Ok(());
            }
        }
        for op in anchored_remote_deletes {
            if blocked_paths.contains(&op.base_path) || blocked_paths.contains(&op.local_path) {
                self.handled_paths.insert(op.base_path);
                self.handled_paths.insert(op.local_path);
                continue;
            }
            self.execute_anchored_remote_delete(op)?;
        }

        // Phase 3: Execute single-sided local moves in topological order (freeing deleted
        // destinations first, draining chains, then executing pure rename cycles).
        self.execute_local_move_graph(&mut local_moves, &mut clean_local_deletes)?;
        if self.rollback_detected {
            return Ok(());
        }

        // Phase 4: Execute single-sided remote moves in topological order (freeing deleted
        // destinations first, draining chains, then executing pure rename cycles via staging).
        self.execute_remote_move_graph(&mut remote_moves, &mut clean_remote_deletes)?;
        if self.rollback_detected {
            return Ok(());
        }

        // Phase 5: Transfer baselines for entities moved to the exact same path on both devices.
        if !same_dest_transfers.is_empty() {
            let mut active_transfers = Vec::with_capacity(same_dest_transfers.len());
            for transfer in same_dest_transfers {
                let dest_holds_other_anchor = self
                    .baseline_state
                    .entries
                    .get(&transfer.destination)
                    .is_some_and(|existing| {
                        existing.resolved_remote_path.is_some()
                            && existing.entity_id != transfer.base_entry.entity_id
                    });
                if blocked_paths.contains(&transfer.destination)
                    || self.handled_paths.contains(&transfer.destination)
                    || dest_holds_other_anchor
                {
                    self.handled_paths.insert(transfer.base_path);
                    continue;
                }
                active_transfers.push(transfer);
            }
            let destination_set: BTreeSet<String> = active_transfers
                .iter()
                .map(|transfer| transfer.destination.clone())
                .collect();
            for transfer in &active_transfers {
                let still_owns_base_path = self
                    .baseline_state
                    .entries
                    .get(&transfer.base_path)
                    .is_some_and(|existing| existing.entity_id == transfer.base_entry.entity_id);
                if still_owns_base_path {
                    self.remove_baseline_entry(&transfer.base_path);
                }
            }
            for transfer in active_transfers {
                let mut transferred = transfer.base_entry;
                transferred.relative_path.clone_from(&transfer.destination);
                transferred.resolved_remote_path = None;
                self.baseline_state
                    .entries
                    .insert(transfer.destination, transferred);
                self.baseline_dirty = true;
                if !destination_set.contains(&transfer.base_path)
                    && !self.local_files.contains_key(&transfer.base_path)
                    && !self.remote_metas.contains_key(&transfer.base_path)
                {
                    self.cleanly_synced_paths.insert(transfer.base_path.clone());
                    self.handled_paths.insert(transfer.base_path);
                }
            }
        }
        Ok(())
    }

    /// Checks a remote move target against Layer B prior-ETag and Layer C timestamp rollback.
    /// Returns `true` when rollback was detected and recorded (caller must abort move mutations).
    fn detect_and_record_remote_move_rollback(
        &mut self,
        base_path: &str,
        actual_local_path: Option<&str>,
        base_entry: &PersistentBaselineEntry,
        remote_dest: &str,
    ) -> Result<bool, SyncError> {
        let Some(remote_download) = self.fetch_remote(remote_dest, false)? else {
            return Ok(false);
        };
        let remote_bytes = remote_download.object.bytes.clone();
        let remote_etag = remote_download.object.meta.etag.clone();
        let remote_parsed = remote_download.parsed_nom.clone();
        let etag_rolled_back = base_entry.has_prior_etag(&remote_etag);
        let timestamp_rolled_back = self.check_nom_timestamp_rollback(
            base_entry,
            remote_parsed.as_ref().ok().and_then(Option::as_ref),
        )?;
        if !etag_rolled_back && !timestamp_rolled_back {
            return Ok(false);
        }
        self.rollback_detected = true;
        let base_bytes = self.load_baseline_bytes(Some(base_entry))?;
        let local_bytes = match actual_local_path {
            Some(local_path) => self.load_local_bytes_for_conflict(local_path)?,
            None => None,
        };
        let detected_at = self.now_utc()?;
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: base_bytes.as_deref(),
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at,
            detail: "Remote object regressed to an older backup path and revision; newer local file preserved.",
            entity_id: base_entry.entity_id.clone(),
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::SyncGenerationRollback,
            local_bytes: local_bytes.as_deref(),
            local_path: actual_local_path
                .filter(|_| local_bytes.is_some())
                .map(str::to_owned),
            relative_path: base_path,
            remote_bytes: Some(&remote_bytes),
            remote_etag: Some(remote_etag.as_str().to_owned()),
            remote_path: Some(remote_dest.to_owned()),
        });
        self.record_conflict(
            report,
            base_bytes.as_deref(),
            local_bytes.as_deref(),
            Some(&remote_bytes),
        )?;
        self.remove_remote_cache_entry(remote_dest);
        self.handled_paths.insert(base_path.to_owned());
        if let Some(local_path) = actual_local_path.filter(|_| local_bytes.is_some()) {
            if local_path == base_path || !self.baseline_state.entries.contains_key(local_path) {
                self.handled_paths.insert(local_path.to_owned());
            }
        }
        self.mark_rollback_remote_path_handled(remote_dest, base_entry.entity_id.as_deref());
        Ok(true)
    }

    /// Executes a pending remote deletion for an anchored baseline entry whose remote copy sits at
    /// `op.remote_source_path`, removing only `op.base_path`'s baseline without clobbering any
    /// unrelated peer baseline stored at `op.remote_source_path`.
    fn execute_anchored_local_delete(
        &mut self,
        op: AnchoredLocalDeleteOp,
    ) -> Result<(), SyncError> {
        let Some(remote_meta) = self.remote_metas.get(&op.remote_source_path).cloned() else {
            self.remove_anchored_baseline_entry(
                &op.base_path,
                op.entity_id.as_deref(),
                &op.remote_source_path,
            );
            self.cleanly_synced_paths.insert(op.base_path.clone());
            if !self.local_files.contains_key(&op.base_path)
                && !self.remote_metas.contains_key(&op.base_path)
            {
                self.handled_paths.insert(op.base_path);
            }
            return Ok(());
        };

        if remote_meta.etag == op.base_entry.remote_etag {
            match self
                .remote
                .delete_object(&op.remote_source_path, &remote_meta.etag)
            {
                Ok(()) => {
                    let _ = self.remote_metas.remove(&op.remote_source_path);
                    self.remove_remote_cache_entry(&op.remote_source_path);
                    self.remove_anchored_baseline_entry(
                        &op.base_path,
                        op.entity_id.as_deref(),
                        &op.remote_source_path,
                    );
                    if op.base_path != op.remote_source_path {
                        let stale_placeholder = self
                            .baseline_state
                            .entries
                            .get(&op.remote_source_path)
                            .is_some_and(|entry| {
                                entry.entity_id.is_none() && entry.resolved_remote_path.is_none()
                            });
                        if stale_placeholder {
                            self.remove_baseline_entry(&op.remote_source_path);
                        }
                    }
                    self.summary
                        .deleted_remote
                        .push(op.remote_source_path.clone());
                    self.cleanly_synced_paths.insert(op.base_path.clone());
                    if !self.local_files.contains_key(&op.base_path)
                        && !self.remote_metas.contains_key(&op.base_path)
                    {
                        self.handled_paths.insert(op.base_path);
                    }
                    if !self.local_files.contains_key(&op.remote_source_path)
                        && !self
                            .baseline_state
                            .entries
                            .contains_key(&op.remote_source_path)
                    {
                        self.cleanly_synced_paths
                            .insert(op.remote_source_path.clone());
                        self.handled_paths.insert(op.remote_source_path);
                    }
                    return Ok(());
                }
                Err(RemoteError::NotFound { .. }) => {
                    let _ = self.remote_metas.remove(&op.remote_source_path);
                    self.remove_remote_cache_entry(&op.remote_source_path);
                    self.remove_anchored_baseline_entry(
                        &op.base_path,
                        op.entity_id.as_deref(),
                        &op.remote_source_path,
                    );
                    if op.base_path != op.remote_source_path {
                        let stale_placeholder = self
                            .baseline_state
                            .entries
                            .get(&op.remote_source_path)
                            .is_some_and(|entry| {
                                entry.entity_id.is_none() && entry.resolved_remote_path.is_none()
                            });
                        if stale_placeholder {
                            self.remove_baseline_entry(&op.remote_source_path);
                        }
                    }
                    self.cleanly_synced_paths.insert(op.base_path.clone());
                    if !self.local_files.contains_key(&op.base_path)
                        && !self.remote_metas.contains_key(&op.base_path)
                    {
                        self.handled_paths.insert(op.base_path);
                    }
                    if !self.local_files.contains_key(&op.remote_source_path)
                        && !self
                            .baseline_state
                            .entries
                            .contains_key(&op.remote_source_path)
                    {
                        self.cleanly_synced_paths
                            .insert(op.remote_source_path.clone());
                        self.handled_paths.insert(op.remote_source_path);
                    }
                    return Ok(());
                }
                Err(RemoteError::PreconditionFailed { .. }) => {}
                Err(error) => return Err(SyncError::Remote(error)),
            }
        }

        let Some(remote_download) = self.fetch_remote(&op.remote_source_path, true)? else {
            let _ = self.remote_metas.remove(&op.remote_source_path);
            self.remove_anchored_baseline_entry(
                &op.base_path,
                op.entity_id.as_deref(),
                &op.remote_source_path,
            );
            self.cleanly_synced_paths.insert(op.base_path.clone());
            if !self.local_files.contains_key(&op.base_path)
                && !self.remote_metas.contains_key(&op.base_path)
            {
                self.handled_paths.insert(op.base_path);
            }
            return Ok(());
        };
        let remote_bytes = remote_download.object.bytes.clone();
        let remote_etag = remote_download.object.meta.etag.clone();
        let remote_parsed = remote_download.parsed_nom.clone();
        let remote_entity_id = remote_parsed
            .as_ref()
            .ok()
            .and_then(Option::as_ref)
            .map(|node| node.entity.id.as_str());
        self.record_probed_remote_entity_id(&op.remote_source_path, remote_entity_id);
        let base_bytes = self.load_baseline_bytes(Some(&op.base_entry))?;
        let expected_entity_id =
            resolve_baseline_entry_entity_id(&op.base_entry, base_bytes.as_deref());
        let detected_at = self.now_utc()?;
        let etag_rolled_back = op.base_entry.has_prior_etag(&remote_etag);
        let timestamp_rolled_back = self.check_nom_timestamp_rollback(
            &op.base_entry,
            remote_parsed.as_ref().ok().and_then(Option::as_ref),
        )?;
        if etag_rolled_back || timestamp_rolled_back {
            self.rollback_detected = true;
            let report = SyncConflictReport::build(SyncConflictBuilder {
                base_bytes: base_bytes.as_deref(),
                block_ids: Vec::new(),
                conflict_copy_path: None,
                detected_at,
                detail: "Remote object regressed to an older revision after local deletion; remote delete aborted.",
                entity_id: op.entity_id.clone(),
                handler_id: SYNC_ENGINE_HANDLER_ID,
                kind: ConflictKind::SyncGenerationRollback,
                local_bytes: None,
                local_path: None,
                relative_path: &op.base_path,
                remote_bytes: Some(&remote_bytes),
                remote_etag: Some(remote_etag.as_str().to_owned()),
                remote_path: Some(op.remote_source_path.clone()),
            });
            self.record_conflict(report, base_bytes.as_deref(), None, Some(&remote_bytes))?;
            self.handled_paths.insert(op.base_path);
            self.mark_rollback_remote_path_handled(&op.remote_source_path, op.entity_id.as_deref());
            return Ok(());
        }

        if expected_entity_id
            .as_deref()
            .zip(remote_entity_id)
            .is_some_and(|(expected, actual)| expected != actual)
        {
            self.remove_anchored_baseline_entry(
                &op.base_path,
                op.entity_id.as_deref(),
                &op.remote_source_path,
            );
            self.cleanly_synced_paths.insert(op.base_path.clone());
            if !self.local_files.contains_key(&op.base_path)
                && !self.remote_metas.contains_key(&op.base_path)
            {
                self.handled_paths.insert(op.base_path);
            }
            return Ok(());
        }

        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: base_bytes.as_deref(),
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at,
            detail: "File was deleted locally and modified remotely.",
            entity_id: op.entity_id,
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::FileEditDeleteConflict,
            local_bytes: None,
            local_path: None,
            relative_path: &op.base_path,
            remote_bytes: Some(&remote_bytes),
            remote_etag: Some(remote_etag.as_str().to_owned()),
            remote_path: Some(op.remote_source_path.clone()),
        });
        self.record_conflict(report, base_bytes.as_deref(), None, Some(&remote_bytes))?;
        self.handled_paths.insert(op.base_path);
        self.handled_paths.insert(op.remote_source_path);
        Ok(())
    }

    /// Reconciles an anchored entity whose remote copy at `resolved_remote_path` was deleted
    /// while the local entity remained at that exact synced path (`op.local_path`), deleting
    /// locally if unchanged or recording `FileEditDeleteConflict` if modified locally.
    fn execute_anchored_remote_delete(
        &mut self,
        op: AnchoredRemoteDeleteOp,
    ) -> Result<(), SyncError> {
        let Some(local_revision) = self
            .local_files
            .get(&op.local_path)
            .map(|snapshot| snapshot.revision.clone())
        else {
            self.remove_baseline_entry_if_owned(&op.base_path, &op.entity_id);
            return Ok(());
        };
        if local_revision == op.base_entry.source_digest {
            let delete_outcome = self.core_access.with_core(|core| {
                Ok(core.apply_sync_delete_file(&op.local_path, Some(&op.base_entry.source_digest)))
            })?;
            match delete_outcome {
                Ok(()) => {
                    if let Some(removed) = self.local_files.remove(&op.local_path) {
                        if let Some(ref entity_id) = removed.entity_id {
                            if self
                                .local_entity_paths
                                .get(entity_id)
                                .is_some_and(|tracked| tracked == &op.local_path)
                            {
                                let _ = self.local_entity_paths.remove(entity_id);
                            }
                        }
                    }
                    self.remove_baseline_entry_if_owned(&op.base_path, &op.entity_id);
                    self.summary.deleted_local.push(op.local_path.clone());
                    self.cleanly_synced_paths.insert(op.base_path.clone());
                    self.cleanly_synced_paths.insert(op.local_path.clone());
                    if !self.local_files.contains_key(&op.base_path)
                        && !self.remote_metas.contains_key(&op.base_path)
                    {
                        self.handled_paths.insert(op.base_path);
                    }
                    if !self.baseline_state.entries.contains_key(&op.local_path)
                        && !self.remote_metas.contains_key(&op.local_path)
                    {
                        self.handled_paths.insert(op.local_path);
                    }
                }
                Err(CoreError::RevisionConflict { .. }) => {
                    self.summary.deferred_local_occ.push(op.local_path.clone());
                    self.handled_paths.insert(op.base_path);
                    self.handled_paths.insert(op.local_path);
                }
                Err(error) => return Err(SyncError::Core(error)),
            }
            return Ok(());
        }

        let base_bytes = self.load_baseline_bytes(Some(&op.base_entry))?;
        let local_bytes = self.load_local_bytes_for_conflict(&op.local_path)?;
        let detected_at = self.now_utc()?;
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: base_bytes.as_deref(),
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at,
            detail: "File was modified locally and deleted remotely.",
            entity_id: Some(op.entity_id),
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::FileEditDeleteConflict,
            local_bytes: local_bytes.as_deref(),
            local_path: Some(op.local_path.clone()),
            relative_path: &op.base_path,
            remote_bytes: None,
            remote_etag: None,
            remote_path: None,
        });
        self.record_conflict(report, base_bytes.as_deref(), local_bytes.as_deref(), None)?;
        self.handled_paths.insert(op.base_path);
        self.handled_paths.insert(op.local_path);
        Ok(())
    }

    /// Records a discovered remote `.nom` entity ID in the per-cycle identity caches.
    fn record_probed_remote_entity_id(&mut self, path: &str, discovered_id: Option<&str>) {
        self.remote_entity_ids
            .insert(path.to_owned(), discovered_id.map(ToOwned::to_owned));
        if let Some(entity_id) = discovered_id {
            let matches_baseline_at_same_path = self
                .baseline_state
                .entries
                .get(path)
                .is_some_and(|entry| entry.entity_id.as_deref() == Some(entity_id));
            if !matches_baseline_at_same_path {
                self.remote_path_by_entity_id
                    .entry(entity_id.to_owned())
                    .or_insert_with(|| path.to_owned());
            }
        }
    }

    /// Probes and caches the optional `.nom` `<entity_id>` for remote `path` while bounding RAM.
    fn probe_remote_entity_id(&mut self, path: &str) -> Result<Option<String>, SyncError> {
        if let Some(known_id) = self.remote_entity_ids.get(path) {
            return Ok(known_id.clone());
        }
        let discovered_id = self
            .fetch_remote(path, false)?
            .and_then(|dl| dl.parsed_nom.as_ref().ok())
            .and_then(Option::as_ref)
            .map(|node| node.entity.id.clone());
        self.record_probed_remote_entity_id(path, discovered_id.as_deref());
        Ok(discovered_id)
    }

    /// Populates the single-pass queue of unprobed remote `.nom` paths once per cycle so
    /// [`Self::find_remote_moved_path`] executes in `O(M + K)` total time across folder renames.
    fn ensure_remote_nom_probe_queue(&mut self) {
        if self.remote_nom_probe_initialized {
            return;
        }
        self.remote_nom_probe_initialized = true;
        for (path, meta) in &self.remote_metas {
            if !has_nom_extension(path) || self.remote_entity_ids.contains_key(path.as_str()) {
                continue;
            }
            let unchanged_baseline = self
                .baseline_state
                .entries
                .get(path.as_str())
                .is_some_and(|base| base.entity_id.is_some() && base.remote_etag == meta.etag);
            if !unchanged_baseline {
                self.unprobed_remote_nom_paths.push_back(path.clone());
            }
        }
    }

    /// Searches unprobed remote `.nom` paths (new paths and changed baseline paths) for a moved
    /// file carrying `entity_id` at a path distinct from `base_path`, visiting each candidate at
    /// most once per cycle while keeping `remote_cache` strictly bounded.
    fn find_remote_moved_path(
        &mut self,
        entity_id: &str,
        base_path: &str,
        preferred_path: Option<&str>,
    ) -> Result<Option<String>, SyncError> {
        if let Some(known_path) = self.remote_path_by_entity_id.get(entity_id).cloned() {
            if known_path != base_path && self.remote_metas.contains_key(known_path.as_str()) {
                return Ok(Some(known_path));
            }
        }

        if let Some(preferred) = preferred_path {
            if preferred != base_path
                && has_nom_extension(preferred)
                && self.remote_metas.contains_key(preferred)
                && !self.remote_entity_ids.contains_key(preferred)
            {
                let unchanged_baseline = self
                    .baseline_state
                    .entries
                    .get(preferred)
                    .zip(self.remote_metas.get(preferred))
                    .is_some_and(|(base, meta)| {
                        base.entity_id.is_some() && base.remote_etag == meta.etag
                    });
                if !unchanged_baseline {
                    let discovered_id = self.probe_remote_entity_id(preferred)?;
                    if discovered_id.as_deref() == Some(entity_id) {
                        return Ok(Some(preferred.to_owned()));
                    }
                    self.trim_remote_cache_if_needed(None);
                }
            }
        }

        self.ensure_remote_nom_probe_queue();
        while let Some(candidate) = self.unprobed_remote_nom_paths.pop_front() {
            if !self.remote_metas.contains_key(candidate.as_str())
                || self.remote_entity_ids.contains_key(candidate.as_str())
            {
                continue;
            }
            let discovered_id = self.probe_remote_entity_id(&candidate)?;
            if candidate != base_path && discovered_id.as_deref() == Some(entity_id) {
                return Ok(Some(candidate));
            }
            self.trim_remote_cache_if_needed(None);
        }
        Ok(None)
    }

    /// Executes all pending single-sided local moves in topological order, deleting cleanly
    /// removed local destinations first and applying pure rename cycles cleanly.
    fn execute_local_move_graph(
        &mut self,
        local_moves: &mut BTreeMap<String, LocalMoveOp>,
        clean_local_deletes: &mut BTreeMap<String, PersistentBaselineEntry>,
    ) -> Result<(), SyncError> {
        // Step 3a: Free any destination occupied remotely by a clean local deletion.
        let destinations_needed: BTreeSet<String> = local_moves
            .values()
            .map(|op| op.local_dest.clone())
            .collect();
        for destination in destinations_needed {
            if let Some(deleted_base) = clean_local_deletes.remove(&destination) {
                if let Some(remote_meta) = self.remote_metas.get(&destination).cloned() {
                    self.handle_local_deleted_file(&destination, &remote_meta, &deleted_base)?;
                    if self.rollback_detected {
                        return Ok(());
                    }
                }
            }
        }

        // Step 3b: Drain acyclic chains (`b -> c` before `a -> b`), preferring moves whose
        // destination does not collide with another pending anchored move's `base_path`.
        loop {
            let next_ready = local_moves
                .iter()
                .find(|(src, op)| {
                    !local_moves.contains_key(&op.local_dest)
                        && !local_moves.iter().any(|(other_src, other)| {
                            other_src != *src && other.base_path == op.local_dest
                        })
                })
                .or_else(|| {
                    local_moves
                        .iter()
                        .find(|(_, op)| !local_moves.contains_key(&op.local_dest))
                })
                .map(|(src, _)| src.clone());
            let Some(ready_src) = next_ready else {
                break;
            };
            let Some(op) = local_moves.remove(&ready_src) else {
                break;
            };
            let dest_holds_non_pending_anchor = self
                .baseline_state
                .entries
                .get(&op.local_dest)
                .is_some_and(|existing| {
                    existing.resolved_remote_path.is_some()
                        && existing.entity_id.as_deref() != Some(op.entity_id.as_str())
                        && !local_moves
                            .values()
                            .any(|pending| pending.base_path == op.local_dest)
                });
            if dest_holds_non_pending_anchor {
                self.mark_local_move_paths_handled(
                    &op.base_path,
                    &op.remote_source_path,
                    &op.local_dest,
                );
                continue;
            }
            let source_reused_by_move = local_moves
                .values()
                .any(|pending| pending.local_dest == op.remote_source_path);
            let outcome = self.handle_local_move(
                &op.base_path,
                &op.remote_source_path,
                &op.entity_id,
                &op.base_entry,
                &op.local_dest,
                source_reused_by_move,
            );
            self.remove_remote_cache_entry(op.remote_source_path.as_str());
            self.remove_remote_cache_entry(op.local_dest.as_str());
            outcome?;
            // If `op` overwrote a still-pending move's `base_path` in `baseline.entries`,
            // immediately park that pending move's baseline at a vacant slot so no subsequent
            // deferral, transport error, or rollback abort can ever lose it.
            for pending in local_moves.values_mut() {
                if pending.base_path != op.local_dest {
                    continue;
                }
                let still_owns_base = self
                    .baseline_state
                    .entries
                    .get(&pending.base_path)
                    .is_some_and(|entry| {
                        entry.entity_id.as_deref() == Some(pending.entity_id.as_str())
                    });
                if still_owns_base {
                    continue;
                }
                if let BTreeEntry::Vacant(vacant) = self
                    .baseline_state
                    .entries
                    .entry(pending.remote_source_path.clone())
                {
                    pending.base_path.clone_from(&pending.remote_source_path);
                    pending
                        .base_entry
                        .relative_path
                        .clone_from(&pending.remote_source_path);
                    pending.base_entry.resolved_remote_path = None;
                    vacant.insert(pending.base_entry.clone());
                    self.baseline_dirty = true;
                } else if let BTreeEntry::Vacant(vacant) =
                    self.baseline_state.entries.entry(op.base_path.clone())
                {
                    pending.base_path.clone_from(&op.base_path);
                    pending.base_entry.relative_path.clone_from(&op.base_path);
                    pending.base_entry.resolved_remote_path =
                        Some(pending.remote_source_path.clone());
                    vacant.insert(pending.base_entry.clone());
                    self.handled_paths.insert(op.base_path.clone());
                    self.baseline_dirty = true;
                }
            }
            if self.rollback_detected {
                return Ok(());
            }
        }

        // Step 3c: Execute remaining pure rename cycles (such as `a.nom <-> b.nom`).
        while let Some(start_key) = local_moves.keys().next().cloned() {
            let cycle = extract_move_cycle(local_moves, &start_key, |op| op.local_dest.as_str());
            if cycle.len() == 1 {
                if let Some(op) = cycle.into_iter().next() {
                    let dest_holds_other_anchor = self
                        .baseline_state
                        .entries
                        .get(&op.local_dest)
                        .is_some_and(|existing| {
                            existing.resolved_remote_path.is_some()
                                && existing.entity_id.as_deref() != Some(op.entity_id.as_str())
                        });
                    if dest_holds_other_anchor {
                        self.mark_local_move_paths_handled(
                            &op.base_path,
                            &op.remote_source_path,
                            &op.local_dest,
                        );
                        continue;
                    }
                    let outcome = self.handle_local_move(
                        &op.base_path,
                        &op.remote_source_path,
                        &op.entity_id,
                        &op.base_entry,
                        &op.local_dest,
                        false,
                    );
                    self.remove_remote_cache_entry(op.remote_source_path.as_str());
                    self.remove_remote_cache_entry(op.local_dest.as_str());
                    outcome?;
                }
            } else if !cycle.is_empty() {
                let cycle_collides_with_other_anchor = cycle.iter().any(|member| {
                    self.baseline_state
                        .entries
                        .get(&member.local_dest)
                        .is_some_and(|existing| {
                            existing.resolved_remote_path.is_some()
                                && !cycle.iter().any(|other| {
                                    existing.entity_id.as_deref() == Some(other.entity_id.as_str())
                                })
                        })
                });
                if cycle_collides_with_other_anchor {
                    for member in &cycle {
                        self.mark_local_move_paths_handled(
                            &member.base_path,
                            &member.remote_source_path,
                            &member.local_dest,
                        );
                    }
                    continue;
                }
                self.handle_local_move_cycle(&cycle)?;
            }
            if self.rollback_detected {
                return Ok(());
            }
        }
        Ok(())
    }

    /// Executes all pending single-sided remote moves in topological order, applying clean
    /// remote deletions that free local destinations first and breaking cycles via temp staging.
    fn execute_remote_move_graph(
        &mut self,
        remote_moves: &mut BTreeMap<String, RemoteMoveOp>,
        clean_remote_deletes: &mut BTreeMap<String, PersistentBaselineEntry>,
    ) -> Result<(), SyncError> {
        // Step 4a: Free any local destination occupied by a clean remote deletion.
        let destinations_needed: BTreeSet<String> = remote_moves
            .values()
            .map(|op| op.remote_dest.clone())
            .collect();
        for destination in destinations_needed {
            if let Some(deleted_base) = clean_remote_deletes.remove(&destination) {
                self.handle_remote_deleted_file(&destination, &deleted_base)?;
            }
        }

        // Step 4b: Drain acyclic chains (`b -> c` before `a -> b`).
        loop {
            let next_ready = remote_moves
                .iter()
                .find(|(_, op)| !remote_moves.contains_key(&op.remote_dest))
                .map(|(src, _)| src.clone());
            let Some(ready_src) = next_ready else {
                break;
            };
            let Some(op) = remote_moves.remove(&ready_src) else {
                break;
            };
            let dest_holds_other_anchor = self
                .baseline_state
                .entries
                .get(&op.remote_dest)
                .is_some_and(|existing| {
                    existing.resolved_remote_path.is_some()
                        && existing.entity_id.as_deref() != Some(op.entity_id.as_str())
                });
            if dest_holds_other_anchor
                || self.handled_paths.contains(&op.base_path)
                || self.handled_paths.contains(&op.remote_dest)
            {
                self.handled_paths.insert(op.base_path);
                self.handled_paths.insert(op.remote_dest);
                continue;
            }
            let source_reused_by_move = remote_moves
                .values()
                .any(|pending| pending.remote_dest == op.base_path);
            let outcome = self.handle_remote_move(
                &op.base_path,
                &op.entity_id,
                &op.base_entry,
                &op.remote_dest,
                source_reused_by_move,
            );
            self.remove_remote_cache_entry(op.base_path.as_str());
            self.remove_remote_cache_entry(op.remote_dest.as_str());
            outcome?;
            if self.rollback_detected {
                return Ok(());
            }
        }

        // Step 4c: Execute remaining pure rename cycles (such as `a.nom <-> b.nom`).
        while let Some(start_key) = remote_moves.keys().next().cloned() {
            let cycle = extract_move_cycle(remote_moves, &start_key, |op| op.remote_dest.as_str());
            let cycle_collides_with_other_anchor = cycle.iter().any(|member| {
                self.handled_paths.contains(&member.base_path)
                    || self.handled_paths.contains(&member.remote_dest)
                    || self
                        .baseline_state
                        .entries
                        .get(&member.remote_dest)
                        .is_some_and(|existing| {
                            existing.resolved_remote_path.is_some()
                                && !cycle.iter().any(|other| {
                                    existing.entity_id.as_deref() == Some(other.entity_id.as_str())
                                })
                        })
            });
            if cycle_collides_with_other_anchor {
                for member in &cycle {
                    self.handled_paths.insert(member.base_path.clone());
                    self.handled_paths.insert(member.remote_dest.clone());
                }
                continue;
            }
            if cycle.len() == 1 {
                if let Some(op) = cycle.into_iter().next() {
                    let outcome = self.handle_remote_move(
                        &op.base_path,
                        &op.entity_id,
                        &op.base_entry,
                        &op.remote_dest,
                        false,
                    );
                    self.remove_remote_cache_entry(op.base_path.as_str());
                    self.remove_remote_cache_entry(op.remote_dest.as_str());
                    outcome?;
                }
            } else if !cycle.is_empty() {
                self.handle_remote_move_cycle(&cycle)?;
            }
            if self.rollback_detected {
                return Ok(());
            }
        }
        Ok(())
    }

    /// Propagates a single-sided local entity move (including move + concurrent remote edit,
    /// destination collisions, and non-atomic PUT+DELETE retry recovery).
    fn handle_local_move(
        &mut self,
        baseline_key: &str,
        base_path: &str,
        entity_id: &str,
        base_entry: &PersistentBaselineEntry,
        local_dest: &str,
        source_reused_by_move: bool,
    ) -> Result<(), SyncError> {
        let Some(initial_remote_meta) = self.remote_metas.get(base_path).cloned() else {
            return Ok(());
        };
        let Some(local_revision) = self
            .local_files
            .get(local_dest)
            .map(|snapshot| snapshot.revision.clone())
        else {
            return Ok(());
        };
        let local_bytes = match self.load_local_bytes_verified(local_dest)? {
            LazyLocalRead::Loaded(bytes) => bytes,
            LazyLocalRead::ChangedOnDisk => {
                self.summary.deferred_local_occ.push(local_dest.to_owned());
                self.mark_local_move_paths_handled(baseline_key, base_path, local_dest);
                return Ok(());
            }
            LazyLocalRead::NotTracked => return Ok(()),
        };

        let base_bytes = self.load_baseline_bytes(Some(base_entry))?;
        let max_attempts = self.engine.max_publish_attempts();
        let mut published_dest_etag: Option<RemoteEtag> = None;
        let mut published_dest_bytes: Option<Vec<u8>> = None;
        let mut merged_from_remote = false;

        for attempt in 1..=max_attempts {
            // 1. Inspect current remote state at `base_path` and reconcile if modified remotely.
            let (current_base_etag, mut payload_bytes) = if attempt == 1
                && initial_remote_meta.etag == base_entry.remote_etag
            {
                (Some(initial_remote_meta.etag.clone()), local_bytes.clone())
            } else {
                let now_utc = self.now_utc()?;
                let force_refresh = attempt > 1;
                match self.fetch_remote(base_path, force_refresh)? {
                    None => (None, local_bytes.clone()),
                    Some(remote_download) => {
                        let remote_bytes = remote_download.object.bytes.clone();
                        let remote_etag = remote_download.object.meta.etag.clone();
                        let remote_parsed = remote_download.parsed_nom.clone();
                        if let Err(parse_error) = &remote_parsed {
                            let report =
                                build_corrupt_remote_report_with_paths(CorruptRemoteReportParams {
                                    detected_at: now_utc,
                                    local_bytes: Some(&local_bytes),
                                    local_path: Some(local_dest.to_owned()),
                                    parse_error,
                                    relative_path: local_dest,
                                    remote_bytes: &remote_bytes,
                                    remote_etag: &remote_etag,
                                    remote_path: Some(base_path.to_owned()),
                                });
                            self.record_conflict(
                                report,
                                None,
                                Some(&local_bytes),
                                Some(&remote_bytes),
                            )?;
                            self.mark_local_move_paths_handled(baseline_key, base_path, local_dest);
                            return Ok(());
                        }
                        let etag_rolled_back = base_entry.has_prior_etag(&remote_etag);
                        let timestamp_rolled_back = self.check_nom_timestamp_rollback(
                            base_entry,
                            remote_parsed.as_ref().ok().and_then(Option::as_ref),
                        )?;
                        if etag_rolled_back || timestamp_rolled_back {
                            self.rollback_detected = true;
                            let report = SyncConflictReport::build(SyncConflictBuilder {
                                base_bytes: base_bytes.as_deref(),
                                block_ids: Vec::new(),
                                conflict_copy_path: None,
                                detected_at: now_utc,
                                detail: "Remote object regressed to a superseded revision; local move preserved.",
                                entity_id: Some(entity_id.to_owned()),
                                handler_id: SYNC_ENGINE_HANDLER_ID,
                                kind: ConflictKind::SyncGenerationRollback,
                                local_bytes: Some(&local_bytes),
                                local_path: Some(local_dest.to_owned()),
                                relative_path: local_dest,
                                remote_bytes: Some(&remote_bytes),
                                remote_etag: Some(remote_etag.as_str().to_owned()),
                                remote_path: Some(base_path.to_owned()),
                            });
                            self.record_conflict(
                                report,
                                base_bytes.as_deref(),
                                Some(&local_bytes),
                                Some(&remote_bytes),
                            )?;
                            self.mark_local_move_paths_handled(baseline_key, base_path, local_dest);
                            return Ok(());
                        }

                        if remote_etag == base_entry.remote_etag {
                            (Some(remote_etag), local_bytes.clone())
                        } else {
                            merged_from_remote = true;
                            let outcome = self.engine.reconcile_bytes(
                                self.core_access,
                                self.retention_days,
                                ReconcileBytesParams {
                                    baseline: base_bytes.as_deref(),
                                    entity_id: Some(entity_id),
                                    local: &local_bytes,
                                    relative_path: local_dest,
                                    remote: &remote_bytes,
                                },
                            )?;
                            match outcome {
                                ReconcileResult::Conflict(report) => {
                                    let rebuilt = rebuild_conflict_with_paths(
                                        &report,
                                        RebuiltConflictPaths {
                                            base_bytes: base_bytes.as_deref(),
                                            local_bytes: Some(&local_bytes),
                                            local_path: Some(local_dest.to_owned()),
                                            relative_path: local_dest,
                                            remote_bytes: Some(&remote_bytes),
                                            remote_etag: Some(remote_etag.as_str().to_owned()),
                                            remote_path: Some(base_path.to_owned()),
                                        },
                                    );
                                    self.record_conflict(
                                        rebuilt,
                                        base_bytes.as_deref(),
                                        Some(&local_bytes),
                                        Some(&remote_bytes),
                                    )?;
                                    self.mark_local_move_paths_handled(
                                        baseline_key,
                                        base_path,
                                        local_dest,
                                    );
                                    return Ok(());
                                }
                                ReconcileResult::Merged { bytes, .. } => (Some(remote_etag), bytes),
                            }
                        }
                    }
                }
            };

            // 2. Check if `local_dest` already exists on remote (offline collision or interrupted
            //    prior 2-step PUT+DELETE recovery).
            if published_dest_etag.is_none() && self.remote_metas.contains_key(local_dest) {
                match self.inspect_existing_remote_local_move_dest(
                    base_path,
                    entity_id,
                    base_entry,
                    local_dest,
                    base_bytes.as_deref(),
                    &local_bytes,
                )? {
                    ExistingRemoteDestCheck::SameEntity(existing_etag, existing_bytes) => {
                        published_dest_etag = Some(existing_etag);
                        published_dest_bytes = Some(existing_bytes);
                    }
                    ExistingRemoteDestCheck::Vanished => {}
                    ExistingRemoteDestCheck::ConflictRecorded => {
                        self.handled_paths.insert(baseline_key.to_owned());
                        return Ok(());
                    }
                }
            }

            if let Some(ref existing_dest_bytes) = published_dest_bytes {
                if existing_dest_bytes.as_slice() != payload_bytes.as_slice() {
                    merged_from_remote = true;
                    let outcome = self.engine.reconcile_bytes(
                        self.core_access,
                        self.retention_days,
                        ReconcileBytesParams {
                            baseline: base_bytes.as_deref(),
                            entity_id: Some(entity_id),
                            local: &payload_bytes,
                            relative_path: local_dest,
                            remote: existing_dest_bytes,
                        },
                    )?;
                    match outcome {
                        ReconcileResult::Conflict(report) => {
                            let rebuilt = rebuild_conflict_with_paths(
                                &report,
                                RebuiltConflictPaths {
                                    base_bytes: base_bytes.as_deref(),
                                    local_bytes: Some(&payload_bytes),
                                    local_path: Some(local_dest.to_owned()),
                                    relative_path: local_dest,
                                    remote_bytes: Some(existing_dest_bytes),
                                    remote_etag: published_dest_etag
                                        .as_ref()
                                        .map(|etag| etag.as_str().to_owned()),
                                    remote_path: Some(local_dest.to_owned()),
                                },
                            );
                            self.record_conflict(
                                rebuilt,
                                base_bytes.as_deref(),
                                Some(&payload_bytes),
                                Some(existing_dest_bytes),
                            )?;
                            self.mark_local_move_paths_handled(baseline_key, base_path, local_dest);
                            return Ok(());
                        }
                        ReconcileResult::Merged { bytes, .. } => {
                            payload_bytes = bytes;
                        }
                    }
                }
            }

            // 3. Verify live local revision before mutating remote, then PUT `local_dest`.
            if !self.verify_live_local_revision(local_dest, &local_revision)? {
                self.summary.deferred_local_occ.push(local_dest.to_owned());
                self.mark_local_move_paths_handled(baseline_key, base_path, local_dest);
                return Ok(());
            }

            let final_dest_etag = match (&published_dest_etag, &published_dest_bytes) {
                (Some(existing_etag), Some(existing_bytes))
                    if existing_bytes.as_slice() == payload_bytes.as_slice() =>
                {
                    existing_etag.clone()
                }
                (Some(existing_etag), _) => {
                    match self.remote.put_object(
                        local_dest,
                        &payload_bytes,
                        PutCondition::IfMatch(existing_etag.clone()),
                    ) {
                        Ok(updated_etag) => updated_etag,
                        Err(RemoteError::PreconditionFailed { .. }) if attempt < max_attempts => {
                            let retry_etag = existing_etag.clone();
                            published_dest_etag = None;
                            published_dest_bytes = None;
                            self.remote_metas.insert(
                                local_dest.to_owned(),
                                RemoteObjectMeta {
                                    etag: retry_etag,
                                    modified_utc: None,
                                    path: local_dest.to_owned(),
                                    size_bytes: 0,
                                },
                            );
                            continue;
                        }
                        Err(RemoteError::PreconditionFailed { .. }) => {
                            return Err(SyncError::PublishRetriesExhausted {
                                attempts: attempt,
                                relative_path: local_dest.to_owned(),
                            });
                        }
                        Err(error) => return Err(SyncError::Remote(error)),
                    }
                }
                (None, _) => {
                    match self.remote.put_object(
                        local_dest,
                        &payload_bytes,
                        PutCondition::IfNoneMatch,
                    ) {
                        Ok(created_etag) => created_etag,
                        Err(RemoteError::PreconditionFailed { .. }) => {
                            match self.inspect_existing_remote_local_move_dest(
                                base_path,
                                entity_id,
                                base_entry,
                                local_dest,
                                base_bytes.as_deref(),
                                &local_bytes,
                            )? {
                                ExistingRemoteDestCheck::SameEntity(
                                    existing_etag,
                                    existing_bytes,
                                ) => {
                                    published_dest_etag = Some(existing_etag);
                                    published_dest_bytes = Some(existing_bytes);
                                    if attempt < max_attempts {
                                        continue;
                                    }
                                    return Err(SyncError::PublishRetriesExhausted {
                                        attempts: attempt,
                                        relative_path: local_dest.to_owned(),
                                    });
                                }
                                ExistingRemoteDestCheck::Vanished => {
                                    if attempt < max_attempts {
                                        continue;
                                    }
                                    return Err(SyncError::PublishRetriesExhausted {
                                        attempts: attempt,
                                        relative_path: local_dest.to_owned(),
                                    });
                                }
                                ExistingRemoteDestCheck::ConflictRecorded => {
                                    self.handled_paths.insert(baseline_key.to_owned());
                                    return Ok(());
                                }
                            }
                        }
                        Err(error) => return Err(SyncError::Remote(error)),
                    }
                }
            };
            published_dest_etag = Some(final_dest_etag.clone());
            published_dest_bytes = Some(payload_bytes.clone());

            // 4. Delete old remote `base_path` via CAS; on concurrent edit, loop and merge!
            let mut deleted_base_etag: Option<RemoteEtag> = None;
            if let Some(expected_base_etag) = current_base_etag {
                match self.remote.delete_object(base_path, &expected_base_etag) {
                    Ok(()) => {
                        deleted_base_etag = Some(expected_base_etag);
                        let _ = self.remote_metas.remove(base_path);
                        self.remove_remote_cache_entry(base_path);
                    }
                    Err(RemoteError::NotFound { .. }) => {
                        let _ = self.remote_metas.remove(base_path);
                        self.remove_remote_cache_entry(base_path);
                    }
                    Err(RemoteError::PreconditionFailed { .. }) if attempt < max_attempts => {
                        continue;
                    }
                    Err(RemoteError::PreconditionFailed { .. }) => {
                        return Err(SyncError::PublishRetriesExhausted {
                            attempts: attempt,
                            relative_path: base_path.to_owned(),
                        });
                    }
                    Err(error) => return Err(SyncError::Remote(error)),
                }
            }

            // 5. Commit merged bytes locally if needed, then update baseline and cycle maps.
            if payload_bytes != local_bytes {
                let write_outcome = self.core_access.with_core(|core| {
                    Ok(core.apply_sync_write(local_dest, &payload_bytes, Some(&local_revision)))
                })?;
                match write_outcome {
                    Ok(_) => {}
                    Err(CoreError::RevisionConflict { .. }) => {
                        self.remote_metas.remove(base_path);
                        self.remote_metas.insert(
                            local_dest.to_owned(),
                            RemoteObjectMeta {
                                etag: final_dest_etag,
                                modified_utc: None,
                                path: local_dest.to_owned(),
                                size_bytes: u64::try_from(payload_bytes.len()).unwrap_or(u64::MAX),
                            },
                        );
                        self.remove_baseline_entry_if_owned(baseline_key, entity_id);
                        if baseline_key != base_path && deleted_base_etag.is_some() {
                            let stale_placeholder = self
                                .baseline_state
                                .entries
                                .get(base_path)
                                .is_some_and(|entry| {
                                    entry.entity_id.is_none()
                                        && entry.resolved_remote_path.is_none()
                                });
                            if stale_placeholder {
                                self.remove_baseline_entry(base_path);
                            }
                        }
                        let mut transferred = base_entry.clone();
                        local_dest.clone_into(&mut transferred.relative_path);
                        transferred.resolved_remote_path = None;
                        self.baseline_state
                            .entries
                            .insert(local_dest.to_owned(), transferred);
                        self.baseline_dirty = true;
                        self.summary.deferred_local_occ.push(local_dest.to_owned());
                        self.handled_paths.insert(local_dest.to_owned());
                        if baseline_key != base_path
                            && !self.local_files.contains_key(baseline_key)
                            && !self.remote_metas.contains_key(baseline_key)
                        {
                            self.handled_paths.insert(baseline_key.to_owned());
                        }
                        if !source_reused_by_move
                            && !self.local_files.contains_key(base_path)
                            && (baseline_key == base_path
                                || !self.baseline_state.entries.contains_key(base_path))
                        {
                            self.handled_paths.insert(base_path.to_owned());
                        }
                        return Ok(());
                    }
                    Err(error) => return Err(SyncError::Core(error)),
                }
            }

            self.remote_metas.remove(base_path);
            self.remote_metas.insert(
                local_dest.to_owned(),
                RemoteObjectMeta {
                    etag: final_dest_etag.clone(),
                    modified_utc: None,
                    path: local_dest.to_owned(),
                    size_bytes: u64::try_from(payload_bytes.len()).unwrap_or(u64::MAX),
                },
            );
            self.remove_baseline_entry_if_owned(baseline_key, entity_id);
            if baseline_key != base_path && deleted_base_etag.is_some() {
                let stale_placeholder =
                    self.baseline_state
                        .entries
                        .get(base_path)
                        .is_some_and(|entry| {
                            entry.entity_id.is_none() && entry.resolved_remote_path.is_none()
                        });
                if stale_placeholder {
                    self.remove_baseline_entry(base_path);
                }
            }
            self.save_baseline_entry(
                local_dest,
                &payload_bytes,
                final_dest_etag,
                Some(base_entry),
            )?;
            self.summary.moved_remote.push(local_dest.to_owned());
            if merged_from_remote {
                self.summary.merged.push(local_dest.to_owned());
            } else {
                self.summary.pushed.push(local_dest.to_owned());
            }
            if deleted_base_etag.is_some() {
                self.summary.deleted_remote.push(base_path.to_owned());
            }
            self.cleanly_synced_paths.insert(baseline_key.to_owned());
            self.cleanly_synced_paths.insert(local_dest.to_owned());
            if baseline_key == base_path
                || (!self.local_files.contains_key(base_path)
                    && !self.baseline_state.entries.contains_key(base_path))
            {
                self.cleanly_synced_paths.insert(base_path.to_owned());
            }
            if baseline_key != base_path
                && !self.local_files.contains_key(baseline_key)
                && !self.remote_metas.contains_key(baseline_key)
            {
                self.handled_paths.insert(baseline_key.to_owned());
            }
            self.handled_paths.insert(local_dest.to_owned());
            if !source_reused_by_move
                && !self.local_files.contains_key(base_path)
                && (baseline_key == base_path
                    || !self.baseline_state.entries.contains_key(base_path))
            {
                self.handled_paths.insert(base_path.to_owned());
            }
            return Ok(());
        }

        Err(SyncError::PublishRetriesExhausted {
            attempts: max_attempts,
            relative_path: local_dest.to_owned(),
        })
    }

    /// Marks all paths tied to a deferred or conflicting local move as handled for this cycle so
    /// the post-move loop neither drops `baseline_key` nor re-processes `remote_source_path`.
    fn mark_local_move_paths_handled(
        &mut self,
        baseline_key: &str,
        remote_source_path: &str,
        local_dest: &str,
    ) {
        self.handled_paths.insert(baseline_key.to_owned());
        self.handled_paths.insert(remote_source_path.to_owned());
        self.handled_paths.insert(local_dest.to_owned());
    }

    /// Inspects an existing remote file at `local_dest` during `handle_local_move`:
    /// returns [`ExistingRemoteDestCheck::SameEntity`] when it carries the same `entity_id`
    /// (interrupted 2-step move recovery), [`ExistingRemoteDestCheck::Vanished`] when it disappeared
    /// before fetch, or records a conflict (`PathConflict`/`CorruptRemoteFile`/`Rollback`) and
    /// returns [`ExistingRemoteDestCheck::ConflictRecorded`].
    fn inspect_existing_remote_local_move_dest(
        &mut self,
        base_path: &str,
        entity_id: &str,
        base_entry: &PersistentBaselineEntry,
        local_dest: &str,
        base_bytes: Option<&[u8]>,
        local_bytes: &[u8],
    ) -> Result<ExistingRemoteDestCheck, SyncError> {
        let now_utc = self.now_utc()?;
        let Some(dest_download) = self.fetch_remote(local_dest, true)? else {
            self.remote_metas.remove(local_dest);
            return Ok(ExistingRemoteDestCheck::Vanished);
        };
        let dest_bytes = dest_download.object.bytes.clone();
        let dest_etag = dest_download.object.meta.etag.clone();
        let dest_parsed = dest_download.parsed_nom.clone();

        if let Err(parse_error) = &dest_parsed {
            let report = build_corrupt_remote_report_with_paths(CorruptRemoteReportParams {
                detected_at: now_utc,
                local_bytes: Some(local_bytes),
                local_path: Some(local_dest.to_owned()),
                parse_error,
                relative_path: local_dest,
                remote_bytes: &dest_bytes,
                remote_etag: &dest_etag,
                remote_path: Some(local_dest.to_owned()),
            });
            self.record_conflict(report, None, Some(local_bytes), Some(&dest_bytes))?;
            self.handled_paths.insert(base_path.to_owned());
            self.handled_paths.insert(local_dest.to_owned());
            return Ok(ExistingRemoteDestCheck::ConflictRecorded);
        }

        if let Ok(Some(ref dest_node)) = dest_parsed {
            if dest_node.entity.id == entity_id {
                let etag_rolled_back = base_entry.has_prior_etag(&dest_etag);
                let timestamp_rolled_back =
                    self.check_nom_timestamp_rollback(base_entry, Some(dest_node))?;
                if etag_rolled_back || timestamp_rolled_back {
                    self.rollback_detected = true;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes,
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at: now_utc,
                        detail: "Remote object at move destination regressed to a superseded revision; local file preserved.",
                        entity_id: Some(entity_id.to_owned()),
                        handler_id: SYNC_ENGINE_HANDLER_ID,
                        kind: ConflictKind::SyncGenerationRollback,
                        local_bytes: Some(local_bytes),
                        local_path: Some(local_dest.to_owned()),
                        relative_path: local_dest,
                        remote_bytes: Some(&dest_bytes),
                        remote_etag: Some(dest_etag.as_str().to_owned()),
                        remote_path: Some(local_dest.to_owned()),
                    });
                    self.record_conflict(report, base_bytes, Some(local_bytes), Some(&dest_bytes))?;
                    self.handled_paths.insert(base_path.to_owned());
                    self.handled_paths.insert(local_dest.to_owned());
                    return Ok(ExistingRemoteDestCheck::ConflictRecorded);
                }
                return Ok(ExistingRemoteDestCheck::SameEntity(dest_etag, dest_bytes));
            }
        }

        // Different entity ID (or non-.nom file) occupies `local_dest` on remote.
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes,
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at: now_utc,
            detail: "Local move target path is already occupied by a different remote file.",
            entity_id: Some(entity_id.to_owned()),
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::PathConflict,
            local_bytes: Some(local_bytes),
            local_path: Some(local_dest.to_owned()),
            relative_path: local_dest,
            remote_bytes: Some(&dest_bytes),
            remote_etag: Some(dest_etag.as_str().to_owned()),
            remote_path: Some(local_dest.to_owned()),
        });
        self.record_conflict(report, base_bytes, Some(local_bytes), Some(&dest_bytes))?;
        self.handled_paths.insert(base_path.to_owned());
        self.handled_paths.insert(local_dest.to_owned());
        Ok(ExistingRemoteDestCheck::ConflictRecorded)
    }

    /// Executes a closed local rename cycle (`p_0 -> p_1 -> ... -> p_{k-1} -> p_0`) on remote
    /// after validating, reconciling, and durably persisting any merged remote edits locally.
    fn handle_local_move_cycle(&mut self, cycle: &[LocalMoveOp]) -> Result<(), SyncError> {
        let mut prepared: Vec<PreparedLocalCycleMove> = Vec::with_capacity(cycle.len());
        for op in cycle {
            let Some(remote_meta_at_base) = self.remote_metas.get(&op.remote_source_path).cloned()
            else {
                return Ok(());
            };
            let Some(dest_remote_meta) = self.remote_metas.get(&op.local_dest).cloned() else {
                return Ok(());
            };
            let Some(local_revision) = self
                .local_files
                .get(&op.local_dest)
                .map(|snapshot| snapshot.revision.clone())
            else {
                return Ok(());
            };
            let local_bytes = match self.load_local_bytes_verified(&op.local_dest)? {
                LazyLocalRead::Loaded(bytes) => bytes,
                LazyLocalRead::ChangedOnDisk => {
                    for member in cycle {
                        self.summary
                            .deferred_local_occ
                            .push(member.local_dest.clone());
                        self.handled_paths.insert(member.base_path.clone());
                        self.handled_paths.insert(member.remote_source_path.clone());
                        self.handled_paths.insert(member.local_dest.clone());
                    }
                    return Ok(());
                }
                LazyLocalRead::NotTracked => return Ok(()),
            };
            let (final_bytes, merged_from_remote) = if remote_meta_at_base.etag
                == op.base_entry.remote_etag
            {
                (local_bytes.clone(), false)
            } else {
                let now_utc = self.now_utc()?;
                let Some(remote_download) = self.fetch_remote(&op.remote_source_path, false)?
                else {
                    return Ok(());
                };
                let remote_bytes = remote_download.object.bytes.clone();
                let remote_etag = remote_download.object.meta.etag.clone();
                let remote_parsed = remote_download.parsed_nom.clone();
                if let Err(parse_error) = &remote_parsed {
                    let report =
                        build_corrupt_remote_report_with_paths(CorruptRemoteReportParams {
                            detected_at: now_utc,
                            local_bytes: Some(&local_bytes),
                            local_path: Some(op.local_dest.clone()),
                            parse_error,
                            relative_path: &op.local_dest,
                            remote_bytes: &remote_bytes,
                            remote_etag: &remote_etag,
                            remote_path: Some(op.remote_source_path.clone()),
                        });
                    self.record_conflict(report, None, Some(&local_bytes), Some(&remote_bytes))?;
                    for member in cycle {
                        self.handled_paths.insert(member.base_path.clone());
                        self.handled_paths.insert(member.remote_source_path.clone());
                        self.handled_paths.insert(member.local_dest.clone());
                    }
                    return Ok(());
                }
                let base_bytes = self.load_baseline_bytes(Some(&op.base_entry))?;
                let etag_rolled_back = op.base_entry.has_prior_etag(&remote_etag);
                let timestamp_rolled_back = self.check_nom_timestamp_rollback(
                    &op.base_entry,
                    remote_parsed.as_ref().ok().and_then(Option::as_ref),
                )?;
                if etag_rolled_back || timestamp_rolled_back {
                    self.rollback_detected = true;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                            base_bytes: base_bytes.as_deref(),
                            block_ids: Vec::new(),
                            conflict_copy_path: None,
                            detected_at: now_utc,
                            detail: "Remote object regressed to a superseded revision; local swap preserved.",
                            entity_id: Some(op.entity_id.clone()),
                            handler_id: SYNC_ENGINE_HANDLER_ID,
                            kind: ConflictKind::SyncGenerationRollback,
                            local_bytes: Some(&local_bytes),
                            local_path: Some(op.local_dest.clone()),
                            relative_path: &op.local_dest,
                            remote_bytes: Some(&remote_bytes),
                            remote_etag: Some(remote_etag.as_str().to_owned()),
                            remote_path: Some(op.remote_source_path.clone()),
                        });
                    self.record_conflict(
                        report,
                        base_bytes.as_deref(),
                        Some(&local_bytes),
                        Some(&remote_bytes),
                    )?;
                    for member in cycle {
                        self.handled_paths.insert(member.base_path.clone());
                        self.handled_paths.insert(member.remote_source_path.clone());
                        self.handled_paths.insert(member.local_dest.clone());
                    }
                    return Ok(());
                }
                let outcome = self.engine.reconcile_bytes(
                    self.core_access,
                    self.retention_days,
                    ReconcileBytesParams {
                        baseline: base_bytes.as_deref(),
                        entity_id: Some(&op.entity_id),
                        local: &local_bytes,
                        relative_path: &op.local_dest,
                        remote: &remote_bytes,
                    },
                )?;
                match outcome {
                    ReconcileResult::Conflict(report) => {
                        let rebuilt = rebuild_conflict_with_paths(
                            &report,
                            RebuiltConflictPaths {
                                base_bytes: base_bytes.as_deref(),
                                local_bytes: Some(&local_bytes),
                                local_path: Some(op.local_dest.clone()),
                                relative_path: &op.local_dest,
                                remote_bytes: Some(&remote_bytes),
                                remote_etag: Some(remote_etag.as_str().to_owned()),
                                remote_path: Some(op.remote_source_path.clone()),
                            },
                        );
                        self.record_conflict(
                            rebuilt,
                            base_bytes.as_deref(),
                            Some(&local_bytes),
                            Some(&remote_bytes),
                        )?;
                        for member in cycle {
                            self.handled_paths.insert(member.base_path.clone());
                            self.handled_paths.insert(member.remote_source_path.clone());
                            self.handled_paths.insert(member.local_dest.clone());
                        }
                        return Ok(());
                    }
                    ReconcileResult::Merged { bytes, .. } => (bytes, true),
                }
            };
            if !self.verify_live_local_revision(&op.local_dest, &local_revision)? {
                for member in cycle {
                    self.summary
                        .deferred_local_occ
                        .push(member.local_dest.clone());
                    self.handled_paths.insert(member.base_path.clone());
                    self.handled_paths.insert(member.remote_source_path.clone());
                    self.handled_paths.insert(member.local_dest.clone());
                }
                return Ok(());
            }
            prepared.push(PreparedLocalCycleMove {
                base_entry: op.base_entry.clone(),
                base_path: op.base_path.clone(),
                dest_expected_etag: dest_remote_meta.etag,
                entity_id: op.entity_id.clone(),
                final_bytes,
                local_bytes,
                local_dest: op.local_dest.clone(),
                local_revision,
                merged_from_remote,
                remote_source_path: op.remote_source_path.clone(),
            });
        }

        // Persist every merged remote edit durably on local disk BEFORE issuing any destructive
        // remote swap PUTs so a mid-cycle remote failure can never destroy peer edits and OCC
        // aborts cleanly without advancing baseline.
        for item in &mut prepared {
            if item.final_bytes != item.local_bytes {
                let write_outcome = self.core_access.with_core(|core| {
                    Ok(core.apply_sync_write(
                        &item.local_dest,
                        &item.final_bytes,
                        Some(&item.local_revision),
                    ))
                })?;
                match write_outcome {
                    Ok(_) => {
                        item.local_bytes.clone_from(&item.final_bytes);
                        item.local_revision = Revision::from_bytes(&item.final_bytes);
                        self.refresh_local_tracked_meta(
                            &item.local_dest,
                            &item.final_bytes,
                            Some(item.entity_id.clone()),
                        )?;
                    }
                    Err(CoreError::RevisionConflict { .. }) => {
                        for member in &prepared {
                            self.summary
                                .deferred_local_occ
                                .push(member.local_dest.clone());
                            self.handled_paths.insert(member.base_path.clone());
                            self.handled_paths.insert(member.remote_source_path.clone());
                            self.handled_paths.insert(member.local_dest.clone());
                        }
                        return Ok(());
                    }
                    Err(error) => return Err(SyncError::Core(error)),
                }
            }
        }

        let mut new_etags = Vec::with_capacity(prepared.len());
        for item in &prepared {
            let updated_etag = self.remote.put_object(
                &item.local_dest,
                &item.final_bytes,
                PutCondition::IfMatch(item.dest_expected_etag.clone()),
            )?;
            new_etags.push(updated_etag);
        }

        for item in &prepared {
            self.remove_baseline_entry_if_owned(&item.base_path, &item.entity_id);
        }
        for (item, new_etag) in prepared.into_iter().zip(new_etags) {
            self.remote_metas.insert(
                item.local_dest.clone(),
                RemoteObjectMeta {
                    etag: new_etag.clone(),
                    modified_utc: None,
                    path: item.local_dest.clone(),
                    size_bytes: u64::try_from(item.final_bytes.len()).unwrap_or(u64::MAX),
                },
            );
            self.save_baseline_entry(
                &item.local_dest,
                &item.final_bytes,
                new_etag,
                Some(&item.base_entry),
            )?;
            self.summary.moved_remote.push(item.local_dest.clone());
            if item.merged_from_remote {
                self.summary.merged.push(item.local_dest.clone());
            } else {
                self.summary.pushed.push(item.local_dest.clone());
            }
            self.cleanly_synced_paths.insert(item.base_path.clone());
            self.cleanly_synced_paths.insert(item.local_dest.clone());
            if item.base_path == item.remote_source_path
                || (!self.local_files.contains_key(&item.base_path)
                    && !self.remote_metas.contains_key(&item.base_path))
            {
                self.handled_paths.insert(item.base_path);
            }
            self.handled_paths.insert(item.local_dest);
        }
        Ok(())
    }

    /// Applies a single-sided remote entity move locally (including Layer B/C rollback checks,
    /// deterministic `TargetPathExists` collision reporting, and concurrent local edit merging).
    fn handle_remote_move(
        &mut self,
        base_path: &str,
        entity_id: &str,
        base_entry: &PersistentBaselineEntry,
        remote_dest: &str,
        source_reused_by_move: bool,
    ) -> Result<(), SyncError> {
        let Some(local_revision) = self
            .local_files
            .get(base_path)
            .map(|snapshot| snapshot.revision.clone())
        else {
            return Ok(());
        };
        let now_utc = self.now_utc()?;
        let Some(remote_download) = self.fetch_remote(remote_dest, false)? else {
            return Ok(());
        };
        let remote_bytes = remote_download.object.bytes.clone();
        let remote_etag = remote_download.object.meta.etag.clone();
        let remote_parsed = remote_download.parsed_nom.clone();
        if let Err(parse_error) = &remote_parsed {
            let local_bytes = self.load_local_bytes_for_conflict(base_path)?;
            let report = build_corrupt_remote_report_with_paths(CorruptRemoteReportParams {
                detected_at: now_utc,
                local_bytes: local_bytes.as_deref(),
                local_path: Some(base_path.to_owned()),
                parse_error,
                relative_path: base_path,
                remote_bytes: &remote_bytes,
                remote_etag: &remote_etag,
                remote_path: Some(remote_dest.to_owned()),
            });
            self.record_conflict(report, None, local_bytes.as_deref(), Some(&remote_bytes))?;
            self.handled_paths.insert(base_path.to_owned());
            self.handled_paths.insert(remote_dest.to_owned());
            return Ok(());
        }

        // Layer B/C rollback gate before touching local or remote state.
        let etag_rolled_back = base_entry.has_prior_etag(&remote_etag);
        let timestamp_rolled_back = self.check_nom_timestamp_rollback(
            base_entry,
            remote_parsed.as_ref().ok().and_then(Option::as_ref),
        )?;
        if etag_rolled_back || timestamp_rolled_back {
            self.rollback_detected = true;
            let base_bytes = self.load_baseline_bytes(Some(base_entry))?;
            let local_bytes = self.load_local_bytes_for_conflict(base_path)?;
            let report = SyncConflictReport::build(SyncConflictBuilder {
                base_bytes: base_bytes.as_deref(),
                block_ids: Vec::new(),
                conflict_copy_path: None,
                detected_at: now_utc,
                detail: "Remote object regressed to an older backup path and revision; newer local file preserved.",
                entity_id: Some(entity_id.to_owned()),
                handler_id: SYNC_ENGINE_HANDLER_ID,
                kind: ConflictKind::SyncGenerationRollback,
                local_bytes: local_bytes.as_deref(),
                local_path: Some(base_path.to_owned()),
                relative_path: base_path,
                remote_bytes: Some(&remote_bytes),
                remote_etag: Some(remote_etag.as_str().to_owned()),
                remote_path: Some(remote_dest.to_owned()),
            });
            self.record_conflict(
                report,
                base_bytes.as_deref(),
                local_bytes.as_deref(),
                Some(&remote_bytes),
            )?;
            self.handled_paths.insert(base_path.to_owned());
            self.handled_paths.insert(remote_dest.to_owned());
            return Ok(());
        }

        // Check local destination occupancy BEFORE any remote mutation or local move attempt.
        if self.is_local_move_dest_occupied(base_path, remote_dest)? {
            let base_bytes = self.load_baseline_bytes(Some(base_entry))?;
            self.record_remote_move_target_exists_conflict(
                base_path,
                entity_id,
                remote_dest,
                base_bytes.as_deref(),
                &remote_bytes,
                &remote_etag,
            )?;
            return Ok(());
        }

        if local_revision == base_entry.source_digest {
            // NOM-SYNC-010 Step 1.3 entity directive identity gate before fast-forward move.
            if let Ok(Some(ref remote_file)) = remote_parsed {
                let expected_directive = self.expected_nom_directive(base_path, base_entry)?;
                if expected_directive
                    .as_deref()
                    .is_some_and(|expected| remote_file.entity.directive != expected)
                {
                    let base_bytes = self.load_baseline_bytes(Some(base_entry))?;
                    let local_bytes = self.load_local_bytes_for_conflict(base_path)?;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: base_bytes.as_deref(),
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at: now_utc,
                        detail: "Remote moved file declares a different entity directive.",
                        entity_id: Some(entity_id.to_owned()),
                        handler_id: SYNC_ENGINE_HANDLER_ID,
                        kind: ConflictKind::EntityMismatch,
                        local_bytes: local_bytes.as_deref(),
                        local_path: Some(base_path.to_owned()),
                        relative_path: base_path,
                        remote_bytes: Some(&remote_bytes),
                        remote_etag: Some(remote_etag.as_str().to_owned()),
                        remote_path: Some(remote_dest.to_owned()),
                    });
                    self.record_conflict(
                        report,
                        base_bytes.as_deref(),
                        local_bytes.as_deref(),
                        Some(&remote_bytes),
                    )?;
                    self.handled_paths.insert(base_path.to_owned());
                    self.handled_paths.insert(remote_dest.to_owned());
                    return Ok(());
                }
            }
            // Local file is unchanged since baseline: move via MutationCoordinator then update if needed.
            let move_outcome = self.core_access.with_core(|core| {
                Ok(core.apply_sync_move_entity_from(
                    entity_id,
                    base_path,
                    remote_dest,
                    Some(&local_revision),
                ))
            })?;
            let moved = match move_outcome {
                Ok(detail) => detail,
                Err(CoreError::RevisionConflict { .. }) => {
                    self.summary.deferred_local_occ.push(base_path.to_owned());
                    self.handled_paths.insert(base_path.to_owned());
                    self.handled_paths.insert(remote_dest.to_owned());
                    return Ok(());
                }
                Err(CoreError::TargetPathExists) => {
                    let base_bytes = self.load_baseline_bytes(Some(base_entry))?;
                    self.record_remote_move_target_exists_conflict(
                        base_path,
                        entity_id,
                        remote_dest,
                        base_bytes.as_deref(),
                        &remote_bytes,
                        &remote_etag,
                    )?;
                    return Ok(());
                }
                Err(error) => return Err(SyncError::Core(error)),
            };
            if moved.raw_nom.as_bytes() != remote_bytes.as_slice() {
                let moved_rev = Revision::from_bytes(moved.raw_nom.as_bytes());
                let write_outcome = self.core_access.with_core(|core| {
                    Ok(core.apply_sync_write(remote_dest, &remote_bytes, Some(&moved_rev)))
                })?;
                match write_outcome {
                    Ok(_) => {}
                    Err(CoreError::RevisionConflict { .. }) => {
                        self.finish_remote_move_with_deferred_write(
                            base_path,
                            entity_id,
                            base_entry,
                            remote_dest,
                            source_reused_by_move,
                        );
                        return Ok(());
                    }
                    Err(error) => return Err(SyncError::Core(error)),
                }
            }
            self.finish_remote_move_state(CompletedRemoteMove {
                base_entry,
                base_path,
                committed_bytes: &remote_bytes,
                entity_id,
                final_etag: remote_etag,
                remote_dest,
                source_reused_by_move,
                was_merged: false,
            })?;
            return Ok(());
        }

        // Local edited at `base_path` while remote moved to `remote_dest`.
        let local_bytes = match self.load_local_bytes_verified(base_path)? {
            LazyLocalRead::Loaded(bytes) => bytes,
            LazyLocalRead::ChangedOnDisk => {
                self.summary.deferred_local_occ.push(base_path.to_owned());
                self.handled_paths.insert(base_path.to_owned());
                self.handled_paths.insert(remote_dest.to_owned());
                return Ok(());
            }
            LazyLocalRead::NotTracked => return Ok(()),
        };
        let base_bytes = self.load_baseline_bytes(Some(base_entry))?;
        let max_attempts = self.engine.max_publish_attempts();
        let mut current_remote_bytes = remote_bytes;
        let mut current_remote_etag = remote_etag;
        let mut initial_attempt = 1usize;

        // Fast path: remote ETag matches baseline (either remote moved without changing bytes or
        // user resolved a previous move-merge conflict via KeepLocal/ApplyManualMerge/KeepBoth).
        if current_remote_etag == base_entry.remote_etag {
            if !self.verify_live_local_revision(base_path, &local_revision)? {
                self.summary.deferred_local_occ.push(base_path.to_owned());
                self.handled_paths.insert(base_path.to_owned());
                self.handled_paths.insert(remote_dest.to_owned());
                return Ok(());
            }
            if self.is_local_move_dest_occupied(base_path, remote_dest)? {
                self.record_remote_move_target_exists_conflict(
                    base_path,
                    entity_id,
                    remote_dest,
                    base_bytes.as_deref(),
                    &current_remote_bytes,
                    &current_remote_etag,
                )?;
                return Ok(());
            }
            match self.remote.put_object(
                remote_dest,
                &local_bytes,
                PutCondition::IfMatch(current_remote_etag.clone()),
            ) {
                Ok(new_etag) => {
                    let move_outcome = self.core_access.with_core(|core| {
                        Ok(core.apply_sync_move_entity_from(
                            entity_id,
                            base_path,
                            remote_dest,
                            Some(&local_revision),
                        ))
                    })?;
                    match move_outcome {
                        Ok(_) => {
                            self.finish_remote_move_state(CompletedRemoteMove {
                                base_entry,
                                base_path,
                                committed_bytes: &local_bytes,
                                entity_id,
                                final_etag: new_etag,
                                remote_dest,
                                source_reused_by_move,
                                was_merged: true,
                            })?;
                            return Ok(());
                        }
                        Err(CoreError::RevisionConflict { .. }) => {
                            self.summary.deferred_local_occ.push(base_path.to_owned());
                            self.handled_paths.insert(base_path.to_owned());
                            self.handled_paths.insert(remote_dest.to_owned());
                            return Ok(());
                        }
                        Err(CoreError::TargetPathExists) => {
                            self.record_remote_move_target_exists_conflict(
                                base_path,
                                entity_id,
                                remote_dest,
                                base_bytes.as_deref(),
                                &local_bytes,
                                &new_etag,
                            )?;
                            return Ok(());
                        }
                        Err(error) => return Err(SyncError::Core(error)),
                    }
                }
                Err(RemoteError::PreconditionFailed { .. }) if max_attempts > 1 => {
                    initial_attempt = 2;
                }
                Err(RemoteError::PreconditionFailed { .. }) => {
                    return Err(SyncError::PublishRetriesExhausted {
                        attempts: 1,
                        relative_path: remote_dest.to_owned(),
                    });
                }
                Err(error) => return Err(SyncError::Remote(error)),
            }
        }

        for attempt in initial_attempt..=max_attempts {
            if attempt > 1 {
                let retry_now = self.now_utc()?;
                let Some(refreshed) = self.fetch_remote(remote_dest, true)? else {
                    break;
                };
                let refreshed_bytes = refreshed.object.bytes.clone();
                let refreshed_etag = refreshed.object.meta.etag.clone();
                let refreshed_parsed = refreshed.parsed_nom.clone();
                if let Err(parse_error) = &refreshed_parsed {
                    let report =
                        build_corrupt_remote_report_with_paths(CorruptRemoteReportParams {
                            detected_at: retry_now,
                            local_bytes: Some(&local_bytes),
                            local_path: Some(base_path.to_owned()),
                            parse_error,
                            relative_path: base_path,
                            remote_bytes: &refreshed_bytes,
                            remote_etag: &refreshed_etag,
                            remote_path: Some(remote_dest.to_owned()),
                        });
                    self.record_conflict(report, None, Some(&local_bytes), Some(&refreshed_bytes))?;
                    break;
                }
                let retry_etag_rollback = base_entry.has_prior_etag(&refreshed_etag);
                let retry_ts_rollback = self.check_nom_timestamp_rollback(
                    base_entry,
                    refreshed_parsed.as_ref().ok().and_then(Option::as_ref),
                )?;
                if retry_etag_rollback || retry_ts_rollback {
                    self.rollback_detected = true;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: base_bytes.as_deref(),
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at: retry_now,
                        detail: "Remote object regressed to a superseded revision during move retry; local file preserved.",
                        entity_id: Some(entity_id.to_owned()),
                        handler_id: SYNC_ENGINE_HANDLER_ID,
                        kind: ConflictKind::SyncGenerationRollback,
                        local_bytes: Some(&local_bytes),
                        local_path: Some(base_path.to_owned()),
                        relative_path: base_path,
                        remote_bytes: Some(&refreshed_bytes),
                        remote_etag: Some(refreshed_etag.as_str().to_owned()),
                        remote_path: Some(remote_dest.to_owned()),
                    });
                    self.record_conflict(
                        report,
                        base_bytes.as_deref(),
                        Some(&local_bytes),
                        Some(&refreshed_bytes),
                    )?;
                    break;
                }
                current_remote_bytes = refreshed_bytes;
                current_remote_etag = refreshed_etag;
            }

            let outcome = self.engine.reconcile_bytes(
                self.core_access,
                self.retention_days,
                ReconcileBytesParams {
                    baseline: base_bytes.as_deref(),
                    entity_id: Some(entity_id),
                    local: &local_bytes,
                    relative_path: base_path,
                    remote: &current_remote_bytes,
                },
            )?;
            match outcome {
                ReconcileResult::Conflict(report) => {
                    let rebuilt = rebuild_conflict_with_paths(
                        &report,
                        RebuiltConflictPaths {
                            base_bytes: base_bytes.as_deref(),
                            local_bytes: Some(&local_bytes),
                            local_path: Some(base_path.to_owned()),
                            relative_path: base_path,
                            remote_bytes: Some(&current_remote_bytes),
                            remote_etag: Some(current_remote_etag.as_str().to_owned()),
                            remote_path: Some(remote_dest.to_owned()),
                        },
                    );
                    self.record_conflict(
                        rebuilt,
                        base_bytes.as_deref(),
                        Some(&local_bytes),
                        Some(&current_remote_bytes),
                    )?;
                    break;
                }
                ReconcileResult::Merged { bytes, .. } => {
                    if !self.verify_live_local_revision(base_path, &local_revision)? {
                        self.summary.deferred_local_occ.push(base_path.to_owned());
                        break;
                    }
                    if self.is_local_move_dest_occupied(base_path, remote_dest)? {
                        self.record_remote_move_target_exists_conflict(
                            base_path,
                            entity_id,
                            remote_dest,
                            base_bytes.as_deref(),
                            &current_remote_bytes,
                            &current_remote_etag,
                        )?;
                        return Ok(());
                    }
                    let final_etag = if bytes == current_remote_bytes {
                        current_remote_etag.clone()
                    } else {
                        match self.remote.put_object(
                            remote_dest,
                            &bytes,
                            PutCondition::IfMatch(current_remote_etag.clone()),
                        ) {
                            Ok(new_etag) => new_etag,
                            Err(RemoteError::PreconditionFailed { .. })
                                if attempt < max_attempts =>
                            {
                                continue;
                            }
                            Err(RemoteError::PreconditionFailed { .. }) => {
                                return Err(SyncError::PublishRetriesExhausted {
                                    attempts: attempt,
                                    relative_path: remote_dest.to_owned(),
                                });
                            }
                            Err(error) => return Err(SyncError::Remote(error)),
                        }
                    };

                    let move_outcome = self.core_access.with_core(|core| {
                        Ok(core.apply_sync_move_entity_from(
                            entity_id,
                            base_path,
                            remote_dest,
                            Some(&local_revision),
                        ))
                    })?;
                    let moved = match move_outcome {
                        Ok(detail) => detail,
                        Err(CoreError::RevisionConflict { .. }) => {
                            self.summary.deferred_local_occ.push(base_path.to_owned());
                            break;
                        }
                        Err(CoreError::TargetPathExists) => {
                            self.record_remote_move_target_exists_conflict(
                                base_path,
                                entity_id,
                                remote_dest,
                                base_bytes.as_deref(),
                                &bytes,
                                &final_etag,
                            )?;
                            return Ok(());
                        }
                        Err(error) => return Err(SyncError::Core(error)),
                    };
                    let moved_rev = Revision::from_bytes(moved.raw_nom.as_bytes());
                    if moved.raw_nom.as_bytes() != bytes.as_slice() {
                        let write_outcome = self.core_access.with_core(|core| {
                            Ok(core.apply_sync_write(remote_dest, &bytes, Some(&moved_rev)))
                        })?;
                        match write_outcome {
                            Ok(_) => {}
                            Err(CoreError::RevisionConflict { .. }) => {
                                self.finish_remote_move_with_deferred_write(
                                    base_path,
                                    entity_id,
                                    base_entry,
                                    remote_dest,
                                    source_reused_by_move,
                                );
                                return Ok(());
                            }
                            Err(error) => return Err(SyncError::Core(error)),
                        }
                    }
                    self.finish_remote_move_state(CompletedRemoteMove {
                        base_entry,
                        base_path,
                        committed_bytes: &bytes,
                        entity_id,
                        final_etag,
                        remote_dest,
                        source_reused_by_move,
                        was_merged: true,
                    })?;
                    return Ok(());
                }
            }
        }
        self.handled_paths.insert(base_path.to_owned());
        self.handled_paths.insert(remote_dest.to_owned());
        Ok(())
    }

    /// Records a deterministic [`ConflictKind::PathConflict`] when a remote move's destination
    /// `remote_dest` is already occupied by an independent local file.
    fn record_remote_move_target_exists_conflict(
        &mut self,
        base_path: &str,
        entity_id: &str,
        remote_dest: &str,
        base_bytes: Option<&[u8]>,
        remote_bytes: &[u8],
        remote_etag: &RemoteEtag,
    ) -> Result<(), SyncError> {
        let local_dest_bytes = self.load_local_bytes_for_conflict(remote_dest)?;
        let detected_at = self.now_utc()?;
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes,
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at,
            detail: "Remote move destination path is already occupied by another local file.",
            entity_id: Some(entity_id.to_owned()),
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::PathConflict,
            local_bytes: local_dest_bytes.as_deref(),
            local_path: Some(remote_dest.to_owned()),
            relative_path: remote_dest,
            remote_bytes: Some(remote_bytes),
            remote_etag: Some(remote_etag.as_str().to_owned()),
            remote_path: Some(remote_dest.to_owned()),
        });
        self.record_conflict(
            report,
            base_bytes,
            local_dest_bytes.as_deref(),
            Some(remote_bytes),
        )?;
        self.handled_paths.insert(base_path.to_owned());
        self.handled_paths.insert(remote_dest.to_owned());
        Ok(())
    }

    /// Updates cycle snapshots and transfers the pre-merge baseline entry after a local move
    /// succeeded but the subsequent `apply_sync_write` hit `RevisionConflict`, freeing `base_path`
    /// for subsequent moves in a rename chain while letting the next cycle 3-way merge `remote_dest`.
    fn finish_remote_move_with_deferred_write(
        &mut self,
        base_path: &str,
        entity_id: &str,
        base_entry: &PersistentBaselineEntry,
        remote_dest: &str,
        source_reused_by_move: bool,
    ) {
        let _ = self.local_files.remove(base_path);
        self.local_entity_paths
            .insert(entity_id.to_owned(), remote_dest.to_owned());
        self.remove_baseline_entry(base_path);
        let mut transferred = base_entry.clone();
        remote_dest.clone_into(&mut transferred.relative_path);
        self.baseline_state
            .entries
            .insert(remote_dest.to_owned(), transferred);
        self.baseline_dirty = true;
        self.summary.deferred_local_occ.push(remote_dest.to_owned());
        self.handled_paths.insert(remote_dest.to_owned());
        if !source_reused_by_move && !self.remote_metas.contains_key(base_path) {
            self.handled_paths.insert(base_path.to_owned());
        }
    }

    /// Updates local maps, baseline, summary, and handled paths after a remote move completes.
    fn finish_remote_move_state(
        &mut self,
        completed: CompletedRemoteMove<'_>,
    ) -> Result<(), SyncError> {
        let _ = self.local_files.remove(completed.base_path);
        self.refresh_local_tracked_meta(
            completed.remote_dest,
            completed.committed_bytes,
            Some(completed.entity_id.to_owned()),
        )?;
        self.local_entity_paths.insert(
            completed.entity_id.to_owned(),
            completed.remote_dest.to_owned(),
        );
        self.remove_baseline_entry_if_owned(completed.base_path, completed.entity_id);
        self.save_baseline_entry(
            completed.remote_dest,
            completed.committed_bytes,
            completed.final_etag,
            Some(completed.base_entry),
        )?;
        self.summary
            .moved_local
            .push(completed.remote_dest.to_owned());
        if completed.was_merged {
            self.summary.merged.push(completed.remote_dest.to_owned());
        } else {
            self.summary.pulled.push(completed.remote_dest.to_owned());
        }
        self.cleanly_synced_paths
            .insert(completed.base_path.to_owned());
        self.cleanly_synced_paths
            .insert(completed.remote_dest.to_owned());
        self.handled_paths.insert(completed.remote_dest.to_owned());
        if !completed.source_reused_by_move && !self.remote_metas.contains_key(completed.base_path)
        {
            self.handled_paths.insert(completed.base_path.to_owned());
        }
        Ok(())
    }

    /// Executes a closed remote rename cycle (`p_0 -> p_1 -> ... -> p_{k-1} -> p_0`) locally
    /// via a temporary `.nom` staging path through `MutationCoordinator`.
    fn handle_remote_move_cycle(&mut self, cycle: &[RemoteMoveOp]) -> Result<(), SyncError> {
        let mut prepared: Vec<PreparedRemoteCycleMove> = Vec::with_capacity(cycle.len());
        for op in cycle {
            let Some(local_revision) = self
                .local_files
                .get(&op.base_path)
                .map(|snapshot| snapshot.revision.clone())
            else {
                return Ok(());
            };
            let now_utc = self.now_utc()?;
            let Some(remote_download) = self.fetch_remote(&op.remote_dest, false)? else {
                return Ok(());
            };
            let remote_bytes = remote_download.object.bytes.clone();
            let remote_etag = remote_download.object.meta.etag.clone();
            let remote_parsed = remote_download.parsed_nom.clone();
            if let Err(parse_error) = &remote_parsed {
                let local_bytes = self.load_local_bytes_for_conflict(&op.base_path)?;
                let report = build_corrupt_remote_report_with_paths(CorruptRemoteReportParams {
                    detected_at: now_utc,
                    local_bytes: local_bytes.as_deref(),
                    local_path: Some(op.base_path.clone()),
                    parse_error,
                    relative_path: &op.base_path,
                    remote_bytes: &remote_bytes,
                    remote_etag: &remote_etag,
                    remote_path: Some(op.remote_dest.clone()),
                });
                self.record_conflict(report, None, local_bytes.as_deref(), Some(&remote_bytes))?;
                for member in cycle {
                    self.handled_paths.insert(member.base_path.clone());
                    self.handled_paths.insert(member.remote_dest.clone());
                }
                return Ok(());
            }
            let etag_rolled_back = op.base_entry.has_prior_etag(&remote_etag);
            let timestamp_rolled_back = self.check_nom_timestamp_rollback(
                &op.base_entry,
                remote_parsed.as_ref().ok().and_then(Option::as_ref),
            )?;
            if etag_rolled_back || timestamp_rolled_back {
                self.rollback_detected = true;
                let base_bytes = self.load_baseline_bytes(Some(&op.base_entry))?;
                let local_bytes = self.load_local_bytes_for_conflict(&op.base_path)?;
                let report = SyncConflictReport::build(SyncConflictBuilder {
                    base_bytes: base_bytes.as_deref(),
                    block_ids: Vec::new(),
                    conflict_copy_path: None,
                    detected_at: now_utc,
                    detail: "Remote object regressed to a superseded revision during swap; local files preserved.",
                    entity_id: Some(op.entity_id.clone()),
                    handler_id: SYNC_ENGINE_HANDLER_ID,
                    kind: ConflictKind::SyncGenerationRollback,
                    local_bytes: local_bytes.as_deref(),
                    local_path: Some(op.base_path.clone()),
                    relative_path: &op.base_path,
                    remote_bytes: Some(&remote_bytes),
                    remote_etag: Some(remote_etag.as_str().to_owned()),
                    remote_path: Some(op.remote_dest.clone()),
                });
                self.record_conflict(
                    report,
                    base_bytes.as_deref(),
                    local_bytes.as_deref(),
                    Some(&remote_bytes),
                )?;
                for member in cycle {
                    self.handled_paths.insert(member.base_path.clone());
                    self.handled_paths.insert(member.remote_dest.clone());
                }
                return Ok(());
            }

            let (final_bytes, merged_locally, needs_remote_put) =
                if local_revision == op.base_entry.source_digest {
                    if let Ok(Some(ref remote_file)) = remote_parsed {
                        let expected_directive =
                            self.expected_nom_directive(&op.base_path, &op.base_entry)?;
                        if expected_directive
                            .as_deref()
                            .is_some_and(|expected| remote_file.entity.directive != expected)
                        {
                            let base_bytes = self.load_baseline_bytes(Some(&op.base_entry))?;
                            let local_bytes = self.load_local_bytes_for_conflict(&op.base_path)?;
                            let report = SyncConflictReport::build(SyncConflictBuilder {
                                base_bytes: base_bytes.as_deref(),
                                block_ids: Vec::new(),
                                conflict_copy_path: None,
                                detected_at: now_utc,
                                detail: "Remote moved file declares a different entity directive.",
                                entity_id: Some(op.entity_id.clone()),
                                handler_id: SYNC_ENGINE_HANDLER_ID,
                                kind: ConflictKind::EntityMismatch,
                                local_bytes: local_bytes.as_deref(),
                                local_path: Some(op.base_path.clone()),
                                relative_path: &op.base_path,
                                remote_bytes: Some(&remote_bytes),
                                remote_etag: Some(remote_etag.as_str().to_owned()),
                                remote_path: Some(op.remote_dest.clone()),
                            });
                            self.record_conflict(
                                report,
                                base_bytes.as_deref(),
                                local_bytes.as_deref(),
                                Some(&remote_bytes),
                            )?;
                            for member in cycle {
                                self.handled_paths.insert(member.base_path.clone());
                                self.handled_paths.insert(member.remote_dest.clone());
                            }
                            return Ok(());
                        }
                    }
                    (remote_bytes, false, false)
                } else {
                    let local_bytes = match self.load_local_bytes_verified(&op.base_path)? {
                        LazyLocalRead::Loaded(bytes) => bytes,
                        LazyLocalRead::ChangedOnDisk => {
                            for member in cycle {
                                self.summary
                                    .deferred_local_occ
                                    .push(member.base_path.clone());
                                self.handled_paths.insert(member.base_path.clone());
                                self.handled_paths.insert(member.remote_dest.clone());
                            }
                            return Ok(());
                        }
                        LazyLocalRead::NotTracked => return Ok(()),
                    };
                    if remote_etag == op.base_entry.remote_etag {
                        let needs_put = local_bytes != remote_bytes;
                        (local_bytes, true, needs_put)
                    } else {
                        let base_bytes = self.load_baseline_bytes(Some(&op.base_entry))?;
                        let outcome = self.engine.reconcile_bytes(
                            self.core_access,
                            self.retention_days,
                            ReconcileBytesParams {
                                baseline: base_bytes.as_deref(),
                                entity_id: Some(&op.entity_id),
                                local: &local_bytes,
                                relative_path: &op.base_path,
                                remote: &remote_bytes,
                            },
                        )?;
                        match outcome {
                            ReconcileResult::Conflict(report) => {
                                let rebuilt = rebuild_conflict_with_paths(
                                    &report,
                                    RebuiltConflictPaths {
                                        base_bytes: base_bytes.as_deref(),
                                        local_bytes: Some(&local_bytes),
                                        local_path: Some(op.base_path.clone()),
                                        relative_path: &op.base_path,
                                        remote_bytes: Some(&remote_bytes),
                                        remote_etag: Some(remote_etag.as_str().to_owned()),
                                        remote_path: Some(op.remote_dest.clone()),
                                    },
                                );
                                self.record_conflict(
                                    rebuilt,
                                    base_bytes.as_deref(),
                                    Some(&local_bytes),
                                    Some(&remote_bytes),
                                )?;
                                for member in cycle {
                                    self.handled_paths.insert(member.base_path.clone());
                                    self.handled_paths.insert(member.remote_dest.clone());
                                }
                                return Ok(());
                            }
                            ReconcileResult::Merged { bytes, .. } => {
                                let needs_put = bytes != remote_bytes;
                                (bytes, true, needs_put)
                            }
                        }
                    }
                };
            if !self.verify_live_local_revision(&op.base_path, &local_revision)? {
                for member in cycle {
                    self.summary
                        .deferred_local_occ
                        .push(member.base_path.clone());
                    self.handled_paths.insert(member.base_path.clone());
                    self.handled_paths.insert(member.remote_dest.clone());
                }
                return Ok(());
            }
            prepared.push(PreparedRemoteCycleMove {
                base_entry: op.base_entry.clone(),
                base_path: op.base_path.clone(),
                entity_id: op.entity_id.clone(),
                final_bytes,
                local_revision,
                merged_locally,
                needs_remote_put,
                remote_dest: op.remote_dest.clone(),
                remote_etag,
            });
        }

        let Some(first) = prepared.first() else {
            return Ok(());
        };
        let Some(staging_path) =
            self.allocate_swap_staging_path(&first.base_path, &first.entity_id)?
        else {
            for member in &prepared {
                self.summary
                    .deferred_local_occ
                    .push(member.base_path.clone());
                self.handled_paths.insert(member.base_path.clone());
                self.handled_paths.insert(member.remote_dest.clone());
            }
            return Ok(());
        };

        // Push any merged bytes to remote first (so remote holds reconciled content).
        for item in &mut prepared {
            if item.needs_remote_put {
                item.remote_etag = self.remote.put_object(
                    &item.remote_dest,
                    &item.final_bytes,
                    PutCondition::IfMatch(item.remote_etag.clone()),
                )?;
            }
        }

        // Break local cycle by moving `prepared[0]` into `staging_path`.
        let first_moved = self.core_access.with_core(|core| {
            Ok(core.apply_sync_move_entity_from(
                &prepared[0].entity_id,
                &prepared[0].base_path,
                &staging_path,
                Some(&prepared[0].local_revision),
            ))
        })?;
        let staged_detail = match first_moved {
            Ok(detail) => detail,
            Err(CoreError::RevisionConflict { .. } | CoreError::TargetPathExists) => {
                for member in &prepared {
                    self.summary
                        .deferred_local_occ
                        .push(member.base_path.clone());
                    self.handled_paths.insert(member.base_path.clone());
                    self.handled_paths.insert(member.remote_dest.clone());
                }
                return Ok(());
            }
            Err(error) => return Err(SyncError::Core(error)),
        };
        let staged_revision = Revision::from_bytes(staged_detail.raw_nom.as_bytes());

        // Shift `prepared[k-1]`, ..., `prepared[1]` into their freed destinations, tracking each
        // completed shift so any mid-cycle error unwinds every member in exact reverse order.
        let mut moved_raw_bytes: Vec<Option<Vec<u8>>> = vec![None; prepared.len()];
        let mut shifted: Vec<(usize, Revision)> = Vec::with_capacity(prepared.len());
        for index in (1..prepared.len()).rev() {
            let item = &prepared[index];
            let outcome = self.core_access.with_core(|core| {
                Ok(core.apply_sync_move_entity_from(
                    &item.entity_id,
                    &item.base_path,
                    &item.remote_dest,
                    Some(&item.local_revision),
                ))
            })?;
            match outcome {
                Ok(detail) => {
                    let post_move_revision = Revision::from_bytes(detail.raw_nom.as_bytes());
                    shifted.push((index, post_move_revision));
                    moved_raw_bytes[index] = Some(detail.raw_nom.into_bytes());
                }
                Err(CoreError::RevisionConflict { .. } | CoreError::TargetPathExists) => {
                    self.unwind_remote_move_cycle(
                        &prepared,
                        &staging_path,
                        &staged_revision,
                        &shifted,
                    )?;
                    for member in &prepared {
                        self.summary
                            .deferred_local_occ
                            .push(member.base_path.clone());
                        self.handled_paths.insert(member.base_path.clone());
                        self.handled_paths.insert(member.remote_dest.clone());
                    }
                    return Ok(());
                }
                Err(error) => {
                    let _ = self.unwind_remote_move_cycle(
                        &prepared,
                        &staging_path,
                        &staged_revision,
                        &shifted,
                    );
                    return Err(SyncError::Core(error));
                }
            }
        }

        // Complete cycle by moving `prepared[0]` from `staging_path` -> `prepared[0].remote_dest`.
        let final_move = self.core_access.with_core(|core| {
            Ok(core.apply_sync_move_entity_from(
                &prepared[0].entity_id,
                &staging_path,
                &prepared[0].remote_dest,
                Some(&staged_revision),
            ))
        })?;
        match final_move {
            Ok(completed_first) => {
                moved_raw_bytes[0] = Some(completed_first.raw_nom.into_bytes());
            }
            Err(CoreError::RevisionConflict { .. } | CoreError::TargetPathExists) => {
                self.unwind_remote_move_cycle(
                    &prepared,
                    &staging_path,
                    &staged_revision,
                    &shifted,
                )?;
                for member in &prepared {
                    self.summary
                        .deferred_local_occ
                        .push(member.base_path.clone());
                    self.handled_paths.insert(member.base_path.clone());
                    self.handled_paths.insert(member.remote_dest.clone());
                }
                return Ok(());
            }
            Err(error) => {
                let _ = self.unwind_remote_move_cycle(
                    &prepared,
                    &staging_path,
                    &staged_revision,
                    &shifted,
                );
                return Err(SyncError::Core(error));
            }
        }

        // Write updated content where bytes differ, then atomically refresh local maps & baseline.
        for item in &prepared {
            self.remove_baseline_entry_if_owned(&item.base_path, &item.entity_id);
            let _ = self.local_files.remove(&item.base_path);
        }
        for (item, current_bytes) in prepared.into_iter().zip(moved_raw_bytes) {
            let mut deferred_occ = false;
            if current_bytes.as_deref() != Some(item.final_bytes.as_slice()) {
                let current_rev = current_bytes.as_deref().map(Revision::from_bytes);
                let write_outcome = self.core_access.with_core(|core| {
                    Ok(core.apply_sync_write(
                        &item.remote_dest,
                        &item.final_bytes,
                        current_rev.as_ref(),
                    ))
                })?;
                match write_outcome {
                    Ok(_) => {}
                    Err(CoreError::RevisionConflict { .. }) => {
                        deferred_occ = true;
                    }
                    Err(error) => return Err(SyncError::Core(error)),
                }
            }
            self.local_entity_paths
                .insert(item.entity_id.clone(), item.remote_dest.clone());
            self.handled_paths.insert(item.base_path);
            self.handled_paths.insert(item.remote_dest.clone());
            self.remove_remote_cache_entry(&item.remote_dest);

            if deferred_occ {
                // Keep pre-merge ancestor baseline at the moved path so the next sync cycle sees
                // both local and remote changed and executes a lossless 3-way merge.
                let mut transferred = item.base_entry;
                transferred.relative_path.clone_from(&item.remote_dest);
                self.baseline_state
                    .entries
                    .insert(item.remote_dest.clone(), transferred);
                self.baseline_dirty = true;
                self.summary.deferred_local_occ.push(item.remote_dest);
                continue;
            }

            self.refresh_local_tracked_meta(
                &item.remote_dest,
                &item.final_bytes,
                Some(item.entity_id),
            )?;
            self.save_baseline_entry(
                &item.remote_dest,
                &item.final_bytes,
                item.remote_etag,
                Some(&item.base_entry),
            )?;
            self.summary.moved_local.push(item.remote_dest.clone());
            if item.merged_locally {
                self.summary.merged.push(item.remote_dest.clone());
            } else {
                self.summary.pulled.push(item.remote_dest.clone());
            }
            self.cleanly_synced_paths.insert(item.remote_dest);
        }
        Ok(())
    }

    /// Unwinds already-shifted members of an aborted remote rename cycle in reverse execution
    /// order before restoring `prepared[0]` from `staging_path` to `prepared[0].base_path`.
    fn unwind_remote_move_cycle(
        &mut self,
        prepared: &[PreparedRemoteCycleMove],
        staging_path: &str,
        staged_revision: &Revision,
        shifted: &[(usize, Revision)],
    ) -> Result<(), SyncError> {
        for (undo_index, undo_revision) in shifted.iter().rev() {
            let item = &prepared[*undo_index];
            self.unwind_single_cycle_member(
                &item.entity_id,
                &item.remote_dest,
                &item.base_path,
                undo_revision,
            )?;
        }
        self.unwind_single_cycle_member(
            &prepared[0].entity_id,
            staging_path,
            &prepared[0].base_path,
            staged_revision,
        )
    }

    /// Restores one member of a failed remote rename cycle back to `restore_path`, tolerating
    /// concurrent content edits at `current_path` without overwriting content bytes.
    fn unwind_single_cycle_member(
        &mut self,
        entity_id: &str,
        current_path: &str,
        restore_path: &str,
        expected_revision: &Revision,
    ) -> Result<(), SyncError> {
        let outcome = self.core_access.with_core(|core| {
            match core.apply_sync_move_entity_from(
                entity_id,
                current_path,
                restore_path,
                Some(expected_revision),
            ) {
                Ok(_) => Ok(Ok(())),
                Err(CoreError::RevisionConflict { .. }) => {
                    // Retry without revision guard while still requiring `current_path` so a
                    // concurrent content edit never strands a `sync-swap-*` file on disk.
                    match core.apply_sync_move_entity_from(
                        entity_id,
                        current_path,
                        restore_path,
                        None,
                    ) {
                        Ok(_) => Ok(Ok(())),
                        Err(retry_error) => {
                            let detail =
                                format!("Failed to unwind remote move cycle member: {retry_error}");
                            core.record_sync_log_lazy(
                                LogLevel::Warn,
                                "sync.move_cycle.rollback_failed",
                                Some(&detail),
                                |fields| {
                                    fields.insert("from".to_owned(), current_path.to_owned());
                                    fields.insert("to".to_owned(), restore_path.to_owned());
                                },
                            );
                            Ok(Err(retry_error))
                        }
                    }
                }
                Err(error) => {
                    let detail = format!("Failed to unwind remote move cycle member: {error}");
                    core.record_sync_log_lazy(
                        LogLevel::Warn,
                        "sync.move_cycle.rollback_failed",
                        Some(&detail),
                        |fields| {
                            fields.insert("from".to_owned(), current_path.to_owned());
                            fields.insert("to".to_owned(), restore_path.to_owned());
                        },
                    );
                    Ok(Err(error))
                }
            }
        })?;
        outcome.map_err(SyncError::Core)
    }

    /// Allocates an unused temporary sibling `.nom` path for breaking a local rename cycle.
    fn allocate_swap_staging_path(
        &mut self,
        base_path: &str,
        entity_id: &str,
    ) -> Result<Option<String>, SyncError> {
        let short_id = entity_id.get(..6).unwrap_or(entity_id);
        for attempt in 1..=MAX_SWAP_STAGING_ATTEMPTS {
            let suffix = format!("sync-swap-{short_id}-{attempt}");
            let candidate = format_bounded_conflict_copy_path(base_path, &suffix)
                .unwrap_or_else(|| format!("sync-swap-{short_id}-{attempt}.nom"));
            if RelativeNomPath::parse(&candidate).is_err() {
                continue;
            }
            if !self.remote_metas.contains_key(&candidate)
                && !self.is_local_path_occupied(&candidate)?
            {
                return Ok(Some(candidate));
            }
        }
        Ok(None)
    }

    /// Reconciles one vault-relative `path` across local state, remote metadata, and baseline.
    fn sync_single_path(&mut self, path: &str) -> Result<(), SyncError> {
        let baseline = self.baseline_state.entries.get(path).cloned();
        let remote_meta = self.remote_metas.get(path).cloned();
        let has_local = self.local_files.contains_key(path);

        if self.rollback_detected || self.unresolved_rollback_paths.contains(path) {
            return self.handle_path_under_rollback(
                path,
                has_local,
                remote_meta.as_ref(),
                baseline.as_ref(),
            );
        }

        match (has_local, remote_meta, baseline) {
            (true, None, None) => self.push_new_local_file(path),
            (true, None, Some(base)) => self.handle_remote_deleted_file(path, &base),
            (false, Some(_), None) => self.pull_new_remote_file(path),
            (false, Some(meta), Some(base)) => self.handle_local_deleted_file(path, &meta, &base),
            (true, Some(meta), base) => self.sync_both_present(path, &meta, base.as_ref()),
            (false, None, Some(_)) => {
                self.remove_baseline_entry(path);
                self.cleanly_synced_paths.insert(path.to_owned());
                Ok(())
            }
            (false, None, None) => Ok(()),
        }
    }

    /// Marks `remote_path` handled under rollback unless another baseline entry owns it (or holds
    /// a chained anchor pointing elsewhere).
    fn mark_rollback_remote_path_handled(
        &mut self,
        remote_path: &str,
        expected_owner_id: Option<&str>,
    ) {
        let remote_owned_by_other =
            self.baseline_state
                .entries
                .get(remote_path)
                .is_some_and(|other| {
                    expected_owner_id.is_none()
                        || other.entity_id.as_deref() != expected_owner_id
                        || other
                            .resolved_remote_path
                            .as_deref()
                            .is_some_and(|resolved| resolved != remote_path)
                });
        if !remote_owned_by_other {
            self.handled_paths.insert(remote_path.to_owned());
        }
    }

    /// Records a rollback conflict when a tracked entity moved to `moved_remote_path` in the
    /// rolled-back remote snapshot, handling both Layer B/C per-entity regressions and vault-wide
    /// rollbacks with fresh `ETag`s.
    fn record_moved_path_under_rollback(
        &mut self,
        path: &str,
        actual_local_path: Option<&str>,
        base: &PersistentBaselineEntry,
        base_bytes: Option<&[u8]>,
        local_bytes: Option<&[u8]>,
        moved_remote_path: &str,
    ) -> Result<(), SyncError> {
        let recorded = self.detect_and_record_remote_move_rollback(
            path,
            actual_local_path,
            base,
            moved_remote_path,
        )?;
        if !recorded {
            if self.vault_rollback_detected {
                if let Some(moved_dl) = self.fetch_remote(moved_remote_path, false)? {
                    let moved_bytes = moved_dl.object.bytes.clone();
                    let moved_etag = moved_dl.object.meta.etag.clone();
                    let detected_at = self.now_utc()?;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes,
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at,
                        detail: "Remote object regressed to an older backup path and revision; newer local file preserved.",
                        entity_id: base.entity_id.clone(),
                        handler_id: SYNC_ENGINE_HANDLER_ID,
                        kind: ConflictKind::SyncGenerationRollback,
                        local_bytes,
                        local_path: actual_local_path
                            .filter(|_| local_bytes.is_some())
                            .map(str::to_owned),
                        relative_path: path,
                        remote_bytes: Some(&moved_bytes),
                        remote_etag: Some(moved_etag.as_str().to_owned()),
                        remote_path: Some(moved_remote_path.to_owned()),
                    });
                    self.record_conflict(report, base_bytes, local_bytes, Some(&moved_bytes))?;
                    self.remove_remote_cache_entry(moved_remote_path);
                    self.handled_paths.insert(path.to_owned());
                    if let Some(local_path) = actual_local_path.filter(|_| local_bytes.is_some()) {
                        if local_path == path
                            || !self.baseline_state.entries.contains_key(local_path)
                        {
                            self.handled_paths.insert(local_path.to_owned());
                        }
                    }
                    self.mark_rollback_remote_path_handled(
                        moved_remote_path,
                        base.entity_id.as_deref(),
                    );
                }
            } else {
                // Single-entity mid-cycle rollback: do not emit an untracked `base: None` conflict
                // for a cleanly moved peer's destination path.
                self.handled_paths.insert(path.to_owned());
                self.mark_rollback_remote_path_handled(
                    moved_remote_path,
                    base.entity_id.as_deref(),
                );
            }
        }
        Ok(())
    }

    /// Evaluates one `path` during a rollback-detected cycle without executing any remote
    /// `PUT`/`DELETE` mutations or local file writes/deletions.
    fn handle_path_under_rollback(
        &mut self,
        path: &str,
        has_local: bool,
        remote_meta: Option<&RemoteObjectMeta>,
        baseline: Option<&PersistentBaselineEntry>,
    ) -> Result<(), SyncError> {
        if let Some(base) = baseline {
            if let Some(resolved_path) = base
                .resolved_remote_path
                .as_deref()
                .filter(|resolved| *resolved != path)
            {
                return self.handle_anchored_entry_under_rollback(path, base, resolved_path);
            }
            let observed_etag = remote_meta.map(|meta| meta.etag.clone());
            if observed_etag.as_ref() != Some(&base.remote_etag) {
                if self.summary.conflicts.len() >= MAX_STORED_SYNC_CONFLICTS {
                    return Ok(());
                }
                let base_bytes = self.load_baseline_bytes(Some(base))?;
                let actual_local_path: Option<String> = match base.entity_id.as_deref() {
                    Some(base_id) => self.local_entity_paths.get(base_id).cloned(),
                    None => has_local.then(|| path.to_owned()),
                };
                let local_bytes = match actual_local_path.as_deref() {
                    Some(local_path) => self.load_local_bytes_for_conflict(local_path)?,
                    None => None,
                };
                let (remote_bytes, effective_etag) = if remote_meta.is_some() {
                    let downloaded = self.fetch_remote(path, false)?.map(|dl| {
                        let remote_id = dl
                            .parsed_nom
                            .as_ref()
                            .ok()
                            .and_then(Option::as_ref)
                            .map(|node| node.entity.id.clone());
                        (dl.object.bytes.clone(), remote_id)
                    });
                    if let Some((bytes, remote_entity_id)) = downloaded {
                        self.record_probed_remote_entity_id(path, remote_entity_id.as_deref());
                        let matches_base_entity = base.entity_id.is_none()
                            || remote_entity_id.as_deref() == base.entity_id.as_deref();
                        if matches_base_entity {
                            (Some(bytes), observed_etag)
                        } else {
                            if let Some(base_id) = base.entity_id.as_deref() {
                                if let Some(moved_remote_path) =
                                    self.find_remote_moved_path(base_id, path, None)?
                                {
                                    return self.record_moved_path_under_rollback(
                                        path,
                                        actual_local_path.as_deref(),
                                        base,
                                        base_bytes.as_deref(),
                                        local_bytes.as_deref(),
                                        &moved_remote_path,
                                    );
                                }
                            }
                            let remote_belongs_to_other_tracked_entity =
                                remote_entity_id.as_deref().is_some_and(|remote_id| {
                                    self.baseline_state
                                        .entries
                                        .values()
                                        .any(|entry| entry.entity_id.as_deref() == Some(remote_id))
                                });
                            if remote_belongs_to_other_tracked_entity {
                                (None, None)
                            } else {
                                (Some(bytes), observed_etag)
                            }
                        }
                    } else {
                        (None, None)
                    }
                } else {
                    if let Some(base_id) = base.entity_id.as_deref() {
                        if let Some(moved_remote_path) =
                            self.find_remote_moved_path(base_id, path, None)?
                        {
                            return self.record_moved_path_under_rollback(
                                path,
                                actual_local_path.as_deref(),
                                base,
                                base_bytes.as_deref(),
                                local_bytes.as_deref(),
                                &moved_remote_path,
                            );
                        }
                    }
                    (None, None)
                };
                let detail = if effective_etag.is_none() {
                    "Remote sync generation rolled back and this post-backup file is missing remotely; local file preserved."
                } else {
                    "Remote sync generation rolled back to an older snapshot; newer local file preserved."
                };
                let detected_at = self.now_utc()?;
                let report = SyncConflictReport::build(SyncConflictBuilder {
                    base_bytes: base_bytes.as_deref(),
                    block_ids: Vec::new(),
                    conflict_copy_path: None,
                    detected_at,
                    detail,
                    entity_id: base.entity_id.clone(),
                    handler_id: SYNC_ENGINE_HANDLER_ID,
                    kind: ConflictKind::SyncGenerationRollback,
                    local_bytes: local_bytes.as_deref(),
                    local_path: actual_local_path
                        .filter(|local_path| local_path != path && local_bytes.is_some()),
                    relative_path: path,
                    remote_bytes: remote_bytes.as_deref(),
                    remote_etag: effective_etag.map(|etag| etag.as_str().to_owned()),
                    remote_path: None,
                });
                self.record_conflict(
                    report,
                    base_bytes.as_deref(),
                    local_bytes.as_deref(),
                    remote_bytes.as_deref(),
                )?;
                return Ok(());
            }
            // Remote ETag matches baseline: report unchanged only if local is also unchanged;
            // never issue remote PUT/DELETE against a rolled-back server.
            if has_local
                && self
                    .local_files
                    .get(path)
                    .is_some_and(|snapshot| snapshot.revision == base.source_digest)
            {
                self.summary.unchanged.push(path.to_owned());
                self.cleanly_synced_paths.insert(path.to_owned());
            }
            return Ok(());
        }

        // Baseline is None: never resurrect remote-only files from a rolled-back backup and never
        // push new local files to a rolled-back remote.
        let Some(meta) = remote_meta else {
            return Ok(());
        };
        if self.summary.conflicts.len() >= MAX_STORED_SYNC_CONFLICTS {
            return Ok(());
        }
        let Some(remote_download) = self.fetch_remote(path, false)? else {
            return Ok(());
        };
        let remote_bytes = remote_download.object.bytes.clone();
        let remote_etag = remote_download.object.meta.etag.clone();
        let remote_entity_id = remote_download
            .parsed_nom
            .as_ref()
            .ok()
            .and_then(Option::as_ref)
            .map(|node| node.entity.id.clone());
        let local_bytes = if has_local {
            self.load_local_bytes_for_conflict(path)?
        } else {
            None
        };
        if local_bytes.as_deref() == Some(remote_bytes.as_slice()) {
            return Ok(());
        }
        let detail = if has_local {
            "Remote sync generation rolled back and an untracked file diverges from local disk; local file preserved."
        } else {
            "Remote sync generation rolled back and a previously deleted or untracked file reappeared remotely; local state preserved."
        };
        let detected_at = self.now_utc()?;
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: None,
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at,
            detail,
            entity_id: remote_entity_id,
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::SyncGenerationRollback,
            local_bytes: local_bytes.as_deref(),
            local_path: None,
            relative_path: path,
            remote_bytes: Some(&remote_bytes),
            remote_etag: Some(remote_etag.as_str().to_owned()),
            remote_path: Some(meta.path.clone()),
        });
        self.record_conflict(report, None, local_bytes.as_deref(), Some(&remote_bytes))?;
        Ok(())
    }

    /// Evaluates an anchored baseline entry (`base.resolved_remote_path == Some(resolved_path)`)
    /// during a rollback-detected cycle against its actual remote object at `resolved_path` so
    /// anchored baselines are neither falsely deleted as missing nor blinded to real rollbacks.
    fn handle_anchored_entry_under_rollback(
        &mut self,
        base_path: &str,
        base: &PersistentBaselineEntry,
        resolved_path: &str,
    ) -> Result<(), SyncError> {
        let actual_local_path = base
            .entity_id
            .as_deref()
            .and_then(|entity_id| self.local_entity_paths.get(entity_id).cloned());
        let base_bytes = self.load_baseline_bytes(Some(base))?;
        let expected_entity_id = resolve_baseline_entry_entity_id(base, base_bytes.as_deref());
        if let Some(resolved_meta) = self.remote_metas.get(resolved_path).cloned() {
            let downloaded = self.fetch_remote(resolved_path, false)?.map(|dl| {
                let remote_id = dl
                    .parsed_nom
                    .as_ref()
                    .ok()
                    .and_then(Option::as_ref)
                    .map(|node| node.entity.id.clone());
                (
                    dl.object.bytes.clone(),
                    dl.object.meta.etag.clone(),
                    remote_id,
                )
            });
            if let Some((bytes, etag, remote_entity_id)) = downloaded {
                self.record_probed_remote_entity_id(resolved_path, remote_entity_id.as_deref());
                let matches_anchored_entity = match expected_entity_id.as_deref() {
                    Some(expected_id) => remote_entity_id.as_deref() == Some(expected_id),
                    None => true,
                };
                if matches_anchored_entity {
                    self.mark_rollback_remote_path_handled(
                        resolved_path,
                        base.entity_id.as_deref(),
                    );
                    if resolved_meta.etag == base.remote_etag {
                        return Ok(());
                    }
                    if self.summary.conflicts.len() >= MAX_STORED_SYNC_CONFLICTS {
                        return Ok(());
                    }
                    let local_bytes = match actual_local_path.as_deref() {
                        Some(local_path) => self.load_local_bytes_for_conflict(local_path)?,
                        None => None,
                    };
                    let detected_at = self.now_utc()?;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: base_bytes.as_deref(),
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at,
                        detail: "Remote sync generation rolled back to an older snapshot; newer local file preserved.",
                        entity_id: base.entity_id.clone(),
                        handler_id: SYNC_ENGINE_HANDLER_ID,
                        kind: ConflictKind::SyncGenerationRollback,
                        local_bytes: local_bytes.as_deref(),
                        local_path: actual_local_path,
                        relative_path: base_path,
                        remote_bytes: Some(&bytes),
                        remote_etag: Some(etag.as_str().to_owned()),
                        remote_path: Some(resolved_path.to_owned()),
                    });
                    self.record_conflict(
                        report,
                        base_bytes.as_deref(),
                        local_bytes.as_deref(),
                        Some(&bytes),
                    )?;
                    self.remove_remote_cache_entry(resolved_path);
                    return Ok(());
                }
            }
        }

        if let Some(base_id) = base.entity_id.as_deref() {
            if let Some(moved_remote_path) =
                self.find_remote_moved_path(base_id, resolved_path, Some(base_path))?
            {
                if self.summary.conflicts.len() >= MAX_STORED_SYNC_CONFLICTS {
                    return Ok(());
                }
                if let Some(moved_dl) = self.fetch_remote(&moved_remote_path, false)? {
                    let moved_bytes = moved_dl.object.bytes.clone();
                    let moved_etag = moved_dl.object.meta.etag.clone();
                    let local_bytes = match actual_local_path.as_deref() {
                        Some(local_path) => self.load_local_bytes_for_conflict(local_path)?,
                        None => None,
                    };
                    let detected_at = self.now_utc()?;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: base_bytes.as_deref(),
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at,
                        detail: "Remote object regressed to an older backup path and revision; newer local file preserved.",
                        entity_id: base.entity_id.clone(),
                        handler_id: SYNC_ENGINE_HANDLER_ID,
                        kind: ConflictKind::SyncGenerationRollback,
                        local_bytes: local_bytes.as_deref(),
                        local_path: actual_local_path,
                        relative_path: base_path,
                        remote_bytes: Some(&moved_bytes),
                        remote_etag: Some(moved_etag.as_str().to_owned()),
                        remote_path: Some(moved_remote_path.clone()),
                    });
                    self.record_conflict(
                        report,
                        base_bytes.as_deref(),
                        local_bytes.as_deref(),
                        Some(&moved_bytes),
                    )?;
                    self.remove_remote_cache_entry(&moved_remote_path);
                    self.mark_rollback_remote_path_handled(
                        &moved_remote_path,
                        base.entity_id.as_deref(),
                    );
                    return Ok(());
                }
            }
        } else if actual_local_path.is_none() {
            // Unowned anchor whose prior remote object is already gone or replaced by another
            // entity under rollback: do not emit an empty conflict or hide `resolved_path`.
            return Ok(());
        }

        if self.summary.conflicts.len() >= MAX_STORED_SYNC_CONFLICTS {
            return Ok(());
        }
        let local_bytes = match actual_local_path.as_deref() {
            Some(local_path) => self.load_local_bytes_for_conflict(local_path)?,
            None => None,
        };
        let detected_at = self.now_utc()?;
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: base_bytes.as_deref(),
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at,
            detail: "Remote sync generation rolled back and this post-backup file is missing remotely; local file preserved.",
            entity_id: base.entity_id.clone(),
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::SyncGenerationRollback,
            local_bytes: local_bytes.as_deref(),
            local_path: actual_local_path,
            relative_path: base_path,
            remote_bytes: None,
            remote_etag: None,
            remote_path: None,
        });
        self.record_conflict(report, base_bytes.as_deref(), local_bytes.as_deref(), None)?;
        Ok(())
    }

    /// Pushes a brand-new local file with `IfNoneMatch`, falling into CAS retry if remote appeared concurrently.
    fn push_new_local_file(&mut self, path: &str) -> Result<(), SyncError> {
        let local_bytes = match self.load_local_bytes_verified(path)? {
            LazyLocalRead::Loaded(bytes) => bytes,
            LazyLocalRead::ChangedOnDisk => {
                self.summary.deferred_local_occ.push(path.to_owned());
                return Ok(());
            }
            LazyLocalRead::NotTracked => return Ok(()),
        };
        match self
            .remote
            .put_object(path, &local_bytes, PutCondition::IfNoneMatch)
        {
            Ok(new_etag) => {
                self.save_baseline_entry(path, &local_bytes, new_etag, None)?;
                self.summary.pushed.push(path.to_owned());
                self.cleanly_synced_paths.insert(path.to_owned());
                Ok(())
            }
            Err(RemoteError::PreconditionFailed { .. }) => {
                let max_attempts = self.engine.max_publish_attempts();
                if max_attempts <= 1 {
                    return Err(SyncError::PublishRetriesExhausted {
                        attempts: 1,
                        relative_path: path.to_owned(),
                    });
                }
                self.reconcile_and_publish_with_cas_retry(path, None, 2, false)
            }
            Err(error) => Err(SyncError::Remote(error)),
        }
    }

    /// Handles a tracked file absent on remote (delete locally if unchanged, else `FileEditDeleteConflict`).
    fn handle_remote_deleted_file(
        &mut self,
        path: &str,
        base: &PersistentBaselineEntry,
    ) -> Result<(), SyncError> {
        let Some(local_revision) = self.local_files.get(path).map(|s| s.revision.clone()) else {
            return Ok(());
        };
        if local_revision == base.source_digest {
            let delete_outcome = self.core_access.with_core(|core| {
                Ok(core.apply_sync_delete_file(path, Some(&base.source_digest)))
            })?;
            match delete_outcome {
                Ok(()) => {
                    if let Some(removed) = self.local_files.remove(path) {
                        if let Some(ref entity_id) = removed.entity_id {
                            if self
                                .local_entity_paths
                                .get(entity_id)
                                .is_some_and(|tracked| tracked == path)
                            {
                                let _ = self.local_entity_paths.remove(entity_id);
                            }
                        }
                    }
                    self.remove_baseline_entry(path);
                    self.summary.deleted_local.push(path.to_owned());
                    self.cleanly_synced_paths.insert(path.to_owned());
                }
                Err(CoreError::RevisionConflict { .. }) => {
                    self.summary.deferred_local_occ.push(path.to_owned());
                }
                Err(error) => return Err(SyncError::Core(error)),
            }
            return Ok(());
        }

        let base_bytes = self.load_baseline_bytes(Some(base))?;
        let local_bytes = self.load_local_bytes_for_conflict(path)?;
        let detected_at = self.now_utc()?;
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: base_bytes.as_deref(),
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at,
            detail: "File was modified locally and deleted remotely.",
            entity_id: base.entity_id.clone(),
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::FileEditDeleteConflict,
            local_bytes: local_bytes.as_deref(),
            local_path: None,
            relative_path: path,
            remote_bytes: None,
            remote_etag: None,
            remote_path: None,
        });
        self.record_conflict(report, base_bytes.as_deref(), local_bytes.as_deref(), None)?;
        Ok(())
    }

    /// Pulls a brand-new remote file via `MutationCoordinator::apply_sync_write` with corruption and duplicate-ID gates.
    fn pull_new_remote_file(&mut self, path: &str) -> Result<(), SyncError> {
        let now_utc = self.now_utc()?;
        let Some(remote_dl) = self.fetch_remote(path, false)? else {
            return Ok(());
        };
        let remote_bytes = remote_dl.object.bytes.clone();
        let remote_etag = remote_dl.object.meta.etag.clone();
        let remote_entity_id = match &remote_dl.parsed_nom {
            Ok(Some(file)) => Some(file.entity.id.clone()),
            Ok(None) => None,
            Err(parse_error) => {
                let report = build_corrupt_remote_report(
                    path,
                    parse_error,
                    None,
                    &remote_bytes,
                    &remote_etag,
                    now_utc,
                );
                self.record_conflict(report, None, None, Some(&remote_bytes))?;
                return Ok(());
            }
        };

        if let Some(ref entity_id) = remote_entity_id {
            let existing_local_path =
                self.local_entity_paths.get(entity_id).cloned().or_else(|| {
                    self.duplicate_local_entity_ids
                        .get(entity_id)
                        .and_then(|paths| paths.first().cloned())
                });
            if let Some(existing_local_path) = existing_local_path {
                if existing_local_path != path {
                    let local_bytes = self.load_local_bytes_for_conflict(&existing_local_path)?;
                    let detected_at = self.now_utc()?;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: None,
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at,
                        detail:
                            "Remote file declares an entity ID already owned by another local file.",
                        entity_id: Some(entity_id.clone()),
                        handler_id: SYNC_ENGINE_HANDLER_ID,
                        kind: ConflictKind::DuplicateEntityId,
                        local_bytes: local_bytes.as_deref(),
                        local_path: Some(existing_local_path),
                        relative_path: path,
                        remote_bytes: Some(&remote_bytes),
                        remote_etag: Some(remote_etag.as_str().to_owned()),
                        remote_path: Some(path.to_owned()),
                    });
                    self.record_conflict(
                        report,
                        None,
                        local_bytes.as_deref(),
                        Some(&remote_bytes),
                    )?;
                    return Ok(());
                }
            }
        }

        let write_outcome = self
            .core_access
            .with_core(|core| Ok(core.apply_sync_write(path, &remote_bytes, None)))?;
        match write_outcome {
            Ok(_) => {
                if let Some(entity_id) = remote_entity_id {
                    self.local_entity_paths.insert(entity_id, path.to_owned());
                }
                self.save_baseline_entry(path, &remote_bytes, remote_etag, None)?;
                self.summary.pulled.push(path.to_owned());
                self.cleanly_synced_paths.insert(path.to_owned());
                Ok(())
            }
            Err(CoreError::RevisionConflict { .. } | CoreError::TargetPathExists) => {
                self.summary.deferred_local_occ.push(path.to_owned());
                Ok(())
            }
            Err(CoreError::DuplicateEntityId) => {
                let detected_at = self.now_utc()?;
                let report = SyncConflictReport::build(SyncConflictBuilder {
                    base_bytes: None,
                    block_ids: Vec::new(),
                    conflict_copy_path: None,
                    detected_at,
                    detail: "Remote file declares a duplicate entity ID already indexed locally.",
                    entity_id: remote_entity_id,
                    handler_id: SYNC_ENGINE_HANDLER_ID,
                    kind: ConflictKind::DuplicateEntityId,
                    local_bytes: None,
                    local_path: None,
                    relative_path: path,
                    remote_bytes: Some(&remote_bytes),
                    remote_etag: Some(remote_etag.as_str().to_owned()),
                    remote_path: Some(path.to_owned()),
                });
                self.record_conflict(report, None, None, Some(&remote_bytes))?;
                Ok(())
            }
            Err(error) => Err(SyncError::Core(error)),
        }
    }

    /// Handles a tracked file deleted locally while still present on remote.
    fn handle_local_deleted_file(
        &mut self,
        path: &str,
        remote_meta: &RemoteObjectMeta,
        base: &PersistentBaselineEntry,
    ) -> Result<(), SyncError> {
        if remote_meta.etag == base.remote_etag {
            match self.remote.delete_object(path, &base.remote_etag) {
                Ok(()) => {
                    let _ = self.remote_metas.remove(path);
                    self.remove_remote_cache_entry(path);
                    self.remove_baseline_entry(path);
                    self.summary.deleted_remote.push(path.to_owned());
                    self.cleanly_synced_paths.insert(path.to_owned());
                    return Ok(());
                }
                Err(RemoteError::NotFound { .. }) => {
                    let _ = self.remote_metas.remove(path);
                    self.remove_remote_cache_entry(path);
                    self.remove_baseline_entry(path);
                    self.cleanly_synced_paths.insert(path.to_owned());
                    return Ok(());
                }
                Err(RemoteError::PreconditionFailed { .. }) => {}
                Err(error) => return Err(SyncError::Remote(error)),
            }
        }

        let Some(remote_download) = self.fetch_remote(path, true)? else {
            // Concurrent deletion on remote as well: both sides deleted cleanly.
            let _ = self.remote_metas.remove(path);
            self.remove_remote_cache_entry(path);
            self.remove_baseline_entry(path);
            self.cleanly_synced_paths.insert(path.to_owned());
            return Ok(());
        };
        let remote_bytes = remote_download.object.bytes.clone();
        let fresh_remote_etag = remote_download.object.meta.etag.clone();
        let remote_parsed = remote_download.parsed_nom.clone();
        let remote_entity_id = remote_parsed
            .as_ref()
            .ok()
            .and_then(Option::as_ref)
            .map(|node| node.entity.id.as_str());
        let base_bytes = self.load_baseline_bytes(Some(base))?;
        let detected_at = self.now_utc()?;

        let etag_rolled_back = base.has_prior_etag(&fresh_remote_etag);
        let timestamp_rolled_back = self.check_nom_timestamp_rollback(
            base,
            remote_parsed.as_ref().ok().and_then(Option::as_ref),
        )?;
        if etag_rolled_back || timestamp_rolled_back {
            self.rollback_detected = true;
            let report = SyncConflictReport::build(SyncConflictBuilder {
                base_bytes: base_bytes.as_deref(),
                block_ids: Vec::new(),
                conflict_copy_path: None,
                detected_at,
                detail: "Remote object regressed to an older revision while deleted locally; local state preserved.",
                entity_id: base.entity_id.clone(),
                handler_id: SYNC_ENGINE_HANDLER_ID,
                kind: ConflictKind::SyncGenerationRollback,
                local_bytes: None,
                local_path: None,
                relative_path: path,
                remote_bytes: Some(&remote_bytes),
                remote_etag: Some(fresh_remote_etag.as_str().to_owned()),
                remote_path: None,
            });
            self.record_conflict(report, base_bytes.as_deref(), None, Some(&remote_bytes))?;
            return Ok(());
        }

        if base.entity_id.is_none() {
            let expected_entity_id = resolve_baseline_entry_entity_id(base, base_bytes.as_deref());
            if expected_entity_id
                .as_deref()
                .zip(remote_entity_id)
                .is_some_and(|(expected, actual)| expected != actual)
            {
                self.remove_baseline_entry(path);
                return self.pull_new_remote_file(path);
            }
        }

        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: base_bytes.as_deref(),
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at,
            detail: "File was deleted locally and modified remotely.",
            entity_id: base.entity_id.clone(),
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::FileEditDeleteConflict,
            local_bytes: None,
            local_path: None,
            relative_path: path,
            remote_bytes: Some(&remote_bytes),
            remote_etag: Some(fresh_remote_etag.as_str().to_owned()),
            remote_path: None,
        });
        self.record_conflict(report, base_bytes.as_deref(), None, Some(&remote_bytes))?;
        Ok(())
    }

    /// Reconciles a path present on both local disk and remote storage.
    fn sync_both_present(
        &mut self,
        path: &str,
        remote_meta: &RemoteObjectMeta,
        baseline: Option<&PersistentBaselineEntry>,
    ) -> Result<(), SyncError> {
        let Some(local_revision) = self.local_files.get(path).map(|s| s.revision.clone()) else {
            return Ok(());
        };
        let local_changed = baseline.is_none_or(|base| base.source_digest != local_revision);
        let remote_changed = baseline.is_none_or(|base| base.remote_etag != remote_meta.etag);

        if !local_changed && !remote_changed {
            if let Some(entry) = self.baseline_state.entries.get_mut(path) {
                if entry.resolved_remote_path.is_some() {
                    entry.resolved_remote_path = None;
                    self.baseline_dirty = true;
                }
            }
            self.summary.unchanged.push(path.to_owned());
            self.cleanly_synced_paths.insert(path.to_owned());
            return Ok(());
        }

        if local_changed && !remote_changed {
            if let Some(base) = baseline {
                let local_bytes = match self.load_local_bytes_verified(path)? {
                    LazyLocalRead::Loaded(bytes) => bytes,
                    LazyLocalRead::ChangedOnDisk => {
                        self.summary.deferred_local_occ.push(path.to_owned());
                        return Ok(());
                    }
                    LazyLocalRead::NotTracked => return Ok(()),
                };
                match self.remote.put_object(
                    path,
                    &local_bytes,
                    PutCondition::IfMatch(base.remote_etag.clone()),
                ) {
                    Ok(new_etag) => {
                        self.save_baseline_entry(path, &local_bytes, new_etag, Some(base))?;
                        self.summary.pushed.push(path.to_owned());
                        self.cleanly_synced_paths.insert(path.to_owned());
                        return Ok(());
                    }
                    Err(RemoteError::PreconditionFailed { .. }) => {
                        let max_attempts = self.engine.max_publish_attempts();
                        if max_attempts <= 1 {
                            return Err(SyncError::PublishRetriesExhausted {
                                attempts: 1,
                                relative_path: path.to_owned(),
                            });
                        }
                        return self.reconcile_and_publish_with_cas_retry(
                            path,
                            Some(base),
                            2,
                            true,
                        );
                    }
                    Err(error) => return Err(SyncError::Remote(error)),
                }
            }
        }

        if !local_changed && remote_changed {
            if let Some(base) = baseline {
                return self.pull_single_sided_remote_update(path, base);
            }
        }

        self.reconcile_and_publish_with_cas_retry(path, baseline, 1, false)
    }

    /// Pulls a remote-only update with corruption, rollback, identity, and local OCC verification.
    fn pull_single_sided_remote_update(
        &mut self,
        path: &str,
        base: &PersistentBaselineEntry,
    ) -> Result<(), SyncError> {
        let Some(local_revision) = self.local_files.get(path).map(|s| s.revision.clone()) else {
            return Ok(());
        };
        let Some(remote_dl) = self.fetch_remote(path, false)? else {
            return Ok(());
        };
        let remote_bytes = remote_dl.object.bytes.clone();
        let remote_etag = remote_dl.object.meta.etag.clone();
        let remote_parsed = remote_dl.parsed_nom.clone();

        if let Err(parse_error) = &remote_parsed {
            let local_bytes = self.load_local_bytes_for_conflict(path)?;
            let detected_at = self.now_utc()?;
            let report = build_corrupt_remote_report(
                path,
                parse_error,
                local_bytes.as_deref(),
                &remote_bytes,
                &remote_etag,
                detected_at,
            );
            self.record_conflict(report, None, local_bytes.as_deref(), Some(&remote_bytes))?;
            return Ok(());
        }

        // Layer B (prior ETag ring) and Layer C (.nom monotonic timestamps) rollback check before
        // overwriting local disk.
        let etag_rolled_back = base.has_prior_etag(&remote_etag);
        let timestamp_rolled_back = self.check_nom_timestamp_rollback(
            base,
            remote_parsed.as_ref().ok().and_then(Option::as_ref),
        )?;
        if etag_rolled_back || timestamp_rolled_back {
            self.rollback_detected = true;
            let detail = if etag_rolled_back {
                "Remote object regressed to a superseded revision; local file preserved."
            } else {
                "Remote revision timestamp regressed below local baseline; local file preserved."
            };
            let base_bytes = self.load_baseline_bytes(Some(base))?;
            let local_bytes = self.load_local_bytes_for_conflict(path)?;
            let detected_at = self.now_utc()?;
            let report = SyncConflictReport::build(SyncConflictBuilder {
                base_bytes: base_bytes.as_deref(),
                block_ids: Vec::new(),
                conflict_copy_path: None,
                detected_at,
                detail,
                entity_id: base.entity_id.clone(),
                handler_id: SYNC_ENGINE_HANDLER_ID,
                kind: ConflictKind::SyncGenerationRollback,
                local_bytes: local_bytes.as_deref(),
                local_path: None,
                relative_path: path,
                remote_bytes: Some(&remote_bytes),
                remote_etag: Some(remote_etag.as_str().to_owned()),
                remote_path: None,
            });
            self.record_conflict(
                report,
                base_bytes.as_deref(),
                local_bytes.as_deref(),
                Some(&remote_bytes),
            )?;
            return Ok(());
        }

        // NOM-SYNC-010 Step 1.3 entity identity gate: both <entity_id> and <entity_directive>
        // must match across baseline/local and remote.
        if let Ok(Some(ref remote_file)) = remote_parsed {
            let expected_directive = self.expected_nom_directive(path, base)?;
            let id_mismatch = base
                .entity_id
                .as_deref()
                .is_some_and(|base_id| remote_file.entity.id != base_id);
            let directive_mismatch = expected_directive
                .as_deref()
                .is_some_and(|expected| remote_file.entity.directive != expected);
            if id_mismatch || directive_mismatch {
                let detail = if id_mismatch {
                    "Remote file at this path declares a different entity identifier."
                } else {
                    "Remote file at this path declares a different entity directive."
                };
                let base_bytes = self.load_baseline_bytes(Some(base))?;
                let local_bytes = self.load_local_bytes_for_conflict(path)?;
                let detected_at = self.now_utc()?;
                let report = SyncConflictReport::build(SyncConflictBuilder {
                    base_bytes: base_bytes.as_deref(),
                    block_ids: Vec::new(),
                    conflict_copy_path: None,
                    detected_at,
                    detail,
                    entity_id: base.entity_id.clone(),
                    handler_id: SYNC_ENGINE_HANDLER_ID,
                    kind: ConflictKind::EntityMismatch,
                    local_bytes: local_bytes.as_deref(),
                    local_path: None,
                    relative_path: path,
                    remote_bytes: Some(&remote_bytes),
                    remote_etag: Some(remote_etag.as_str().to_owned()),
                    remote_path: None,
                });
                self.record_conflict(
                    report,
                    base_bytes.as_deref(),
                    local_bytes.as_deref(),
                    Some(&remote_bytes),
                )?;
                return Ok(());
            }
        }

        if Revision::from_bytes(&remote_bytes) == local_revision {
            self.save_baseline_entry(path, &remote_bytes, remote_etag, Some(base))?;
            self.summary.unchanged.push(path.to_owned());
            self.cleanly_synced_paths.insert(path.to_owned());
            return Ok(());
        }

        let write_outcome = self.core_access.with_core(|core| {
            Ok(core.apply_sync_write(path, &remote_bytes, Some(&local_revision)))
        })?;
        match write_outcome {
            Ok(_) => {
                self.save_baseline_entry(path, &remote_bytes, remote_etag, Some(base))?;
                self.summary.pulled.push(path.to_owned());
                self.cleanly_synced_paths.insert(path.to_owned());
                Ok(())
            }
            Err(CoreError::RevisionConflict { .. }) => {
                self.summary.deferred_local_occ.push(path.to_owned());
                Ok(())
            }
            Err(error) => Err(SyncError::Core(error)),
        }
    }

    /// Executes the bounded CAS publish retry loop (`initial_attempt..=max_publish_attempts`):
    /// fetches current remote bytes, runs [`SyncHandler::reconcile`], publishes with `If-Match`,
    /// retries on `PreconditionFailed`, and commits merged bytes locally through `MutationCoordinator`.
    fn reconcile_and_publish_with_cas_retry(
        &mut self,
        path: &str,
        baseline: Option<&PersistentBaselineEntry>,
        initial_attempt: usize,
        treat_local_identical_as_push: bool,
    ) -> Result<(), SyncError> {
        let Some(local_revision) = self.local_files.get(path).map(|s| s.revision.clone()) else {
            return Ok(());
        };
        let local_entity_id = self.local_files.get(path).and_then(|s| s.entity_id.clone());
        let local_bytes = match self.load_local_bytes_verified(path)? {
            LazyLocalRead::Loaded(bytes) => bytes,
            LazyLocalRead::ChangedOnDisk => {
                self.summary.deferred_local_occ.push(path.to_owned());
                return Ok(());
            }
            LazyLocalRead::NotTracked => return Ok(()),
        };
        let base_bytes = self.load_baseline_bytes(baseline)?;
        let max_attempts = self.engine.max_publish_attempts();

        for attempt in initial_attempt..=max_attempts {
            let force_refresh = attempt > 1;
            let Some(remote_dl) = self.fetch_remote(path, force_refresh)? else {
                // Remote object vanished mid-retry.
                if baseline.is_some() {
                    let detected_at = self.now_utc()?;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: base_bytes.as_deref(),
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at,
                        detail: "File was modified locally and deleted remotely during sync.",
                        entity_id: local_entity_id,
                        handler_id: SYNC_ENGINE_HANDLER_ID,
                        kind: ConflictKind::FileEditDeleteConflict,
                        local_bytes: Some(&local_bytes),
                        local_path: None,
                        relative_path: path,
                        remote_bytes: None,
                        remote_etag: None,
                        remote_path: None,
                    });
                    self.record_conflict(report, base_bytes.as_deref(), Some(&local_bytes), None)?;
                    return Ok(());
                }
                match self
                    .remote
                    .put_object(path, &local_bytes, PutCondition::IfNoneMatch)
                {
                    Ok(new_etag) => {
                        self.save_baseline_entry(path, &local_bytes, new_etag, baseline)?;
                        self.summary.pushed.push(path.to_owned());
                        self.cleanly_synced_paths.insert(path.to_owned());
                        return Ok(());
                    }
                    Err(RemoteError::PreconditionFailed { .. }) if attempt < max_attempts => {
                        continue;
                    }
                    Err(RemoteError::PreconditionFailed { .. }) => {
                        return Err(SyncError::PublishRetriesExhausted {
                            attempts: attempt,
                            relative_path: path.to_owned(),
                        });
                    }
                    Err(error) => return Err(SyncError::Remote(error)),
                }
            };

            let remote_bytes = remote_dl.object.bytes.clone();
            let remote_etag = remote_dl.object.meta.etag.clone();
            let remote_parsed = remote_dl.parsed_nom.clone();

            if let Some(base) = baseline {
                let etag_rolled_back = base.has_prior_etag(&remote_etag);
                let ts_rolled_back = is_nom_timestamp_rollback_with_baseline_bytes(
                    base,
                    base_bytes.as_deref(),
                    remote_parsed.as_ref().ok().and_then(Option::as_ref),
                );
                if etag_rolled_back || ts_rolled_back {
                    self.rollback_detected = true;
                    let detected_at = self.now_utc()?;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: base_bytes.as_deref(),
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at,
                        detail: "Remote object regressed to a superseded revision; local file preserved.",
                        entity_id: base.entity_id.clone(),
                        handler_id: SYNC_ENGINE_HANDLER_ID,
                        kind: ConflictKind::SyncGenerationRollback,
                        local_bytes: Some(&local_bytes),
                        local_path: None,
                        relative_path: path,
                        remote_bytes: Some(&remote_bytes),
                        remote_etag: Some(remote_etag.as_str().to_owned()),
                        remote_path: None,
                    });
                    self.record_conflict(
                        report,
                        base_bytes.as_deref(),
                        Some(&local_bytes),
                        Some(&remote_bytes),
                    )?;
                    return Ok(());
                }
            }

            if local_bytes == remote_bytes {
                self.save_baseline_entry(path, &remote_bytes, remote_etag, baseline)?;
                self.summary.unchanged.push(path.to_owned());
                self.cleanly_synced_paths.insert(path.to_owned());
                return Ok(());
            }

            if let Err(parse_error) = &remote_parsed {
                let detected_at = self.now_utc()?;
                let report = build_corrupt_remote_report(
                    path,
                    parse_error,
                    Some(&local_bytes),
                    &remote_bytes,
                    &remote_etag,
                    detected_at,
                );
                self.record_conflict(report, None, Some(&local_bytes), Some(&remote_bytes))?;
                return Ok(());
            }

            let outcome = self.engine.reconcile_bytes(
                self.core_access,
                self.retention_days,
                ReconcileBytesParams {
                    baseline: base_bytes.as_deref(),
                    entity_id: local_entity_id.as_deref(),
                    local: &local_bytes,
                    relative_path: path,
                    remote: &remote_bytes,
                },
            )?;

            match outcome {
                ReconcileResult::Conflict(mut report) => {
                    if report.remote_etag.is_none() {
                        report.remote_etag = Some(remote_etag.as_str().to_owned());
                    }
                    self.record_conflict(
                        *report,
                        base_bytes.as_deref(),
                        Some(&local_bytes),
                        Some(&remote_bytes),
                    )?;
                    return Ok(());
                }
                ReconcileResult::Merged {
                    acknowledged_meta,
                    bytes: merged_bytes,
                } => {
                    // Check live local revision BEFORE remote upload to avoid publishing stale merges.
                    if !self.verify_live_local_revision(path, &local_revision)? {
                        self.summary.deferred_local_occ.push(path.to_owned());
                        return Ok(());
                    }

                    // Pre-resolve a collision-free path for any secondary file BEFORE mutating
                    // remote primary so unresolvable path-length collisions never clobber remote.
                    let resolved_extra_path = if let Some(extra) =
                        acknowledged_meta.extra_local_write.as_ref()
                    {
                        let Some(candidate) =
                            self.resolve_collision_free_extra_path(path, extra)?
                        else {
                            let detected_at = self.now_utc()?;
                            let report = SyncConflictReport::build(SyncConflictBuilder {
                                base_bytes: base_bytes.as_deref(),
                                block_ids: Vec::new(),
                                conflict_copy_path: None,
                                detected_at,
                                detail: "Could not allocate a collision-free conflict copy path; manual resolution required.",
                                entity_id: local_entity_id,
                                handler_id: SYNC_ENGINE_HANDLER_ID,
                                kind: ConflictKind::BinaryConflict,
                                local_bytes: Some(&local_bytes),
                                local_path: None,
                                relative_path: path,
                                remote_bytes: Some(&remote_bytes),
                                remote_etag: Some(remote_etag.as_str().to_owned()),
                                remote_path: None,
                            });
                            self.record_conflict(
                                report,
                                base_bytes.as_deref(),
                                Some(&local_bytes),
                                Some(&remote_bytes),
                            )?;
                            return Ok(());
                        };
                        Some(candidate)
                    } else {
                        None
                    };

                    // When the primary CAS PUT will overwrite the remote payload represented by
                    // `extra`, durably stage `extra.bytes` on local disk BEFORE executing the
                    // primary PUT so a transient failure on the second PUT can never lose remote data.
                    let staged_extra = if merged_bytes == remote_bytes {
                        None
                    } else if let (Some(extra), Some(initial_extra_path)) = (
                        acknowledged_meta.extra_local_write.as_ref(),
                        resolved_extra_path.as_deref(),
                    ) {
                        Some(self.stage_extra_file_locally(path, extra, initial_extra_path)?)
                    } else {
                        None
                    };

                    let final_etag = if merged_bytes == remote_bytes {
                        remote_etag
                    } else {
                        match self.remote.put_object(
                            path,
                            &merged_bytes,
                            PutCondition::IfMatch(remote_etag),
                        ) {
                            Ok(new_etag) => new_etag,
                            Err(RemoteError::PreconditionFailed { .. }) => {
                                // HTTP 412 guarantees remote was NOT overwritten; clean up our
                                // newly staged local copy (guarded by content revision) before retry.
                                if let (Some(staged), Some(extra)) = (
                                    staged_extra.as_ref(),
                                    acknowledged_meta.extra_local_write.as_ref(),
                                ) {
                                    if staged.created_by_us {
                                        let extra_revision = Revision::from_bytes(&extra.bytes);
                                        let _ = self.core_access.with_core(|core| {
                                            Ok(core.apply_sync_delete_file(
                                                &staged.path,
                                                Some(&extra_revision),
                                            ))
                                        });
                                    }
                                }
                                if attempt < max_attempts {
                                    continue;
                                }
                                return Err(SyncError::PublishRetriesExhausted {
                                    attempts: attempt,
                                    relative_path: path.to_owned(),
                                });
                            }
                            Err(error) => return Err(SyncError::Remote(error)),
                        }
                    };

                    // Publish secondary conflict copy AFTER primary CAS PUT succeeds (so CAS
                    // retries never leak superseded copies on remote) and BEFORE overwriting local
                    // primary (so secondary local bytes remain durable on crash).
                    if let (Some(extra), Some(initial_extra_path)) = (
                        acknowledged_meta.extra_local_write.as_ref(),
                        staged_extra
                            .as_ref()
                            .map(|staged| staged.path.as_str())
                            .or(resolved_extra_path.as_deref()),
                    ) {
                        self.persist_and_publish_extra_file_with_staged(
                            path,
                            extra,
                            initial_extra_path,
                            staged_extra.as_ref(),
                        )?;
                    }

                    if merged_bytes != local_bytes {
                        let write_outcome = self.core_access.with_core(|core| {
                            Ok(core.apply_sync_write(path, &merged_bytes, Some(&local_revision)))
                        })?;
                        match write_outcome {
                            Ok(_) => {}
                            Err(CoreError::RevisionConflict { .. }) => {
                                self.summary.deferred_local_occ.push(path.to_owned());
                                return Ok(());
                            }
                            Err(error) => return Err(SyncError::Core(error)),
                        }
                    }

                    // Commit confirmed baseline even when local changed during PUT if
                    // `merged_bytes == local_bytes`, because remote now holds `local_bytes` at
                    // `final_etag` as the exact ancestor of any subsequent local edit.
                    self.save_baseline_entry(path, &merged_bytes, final_etag, baseline)?;
                    if treat_local_identical_as_push && merged_bytes == local_bytes {
                        self.summary.pushed.push(path.to_owned());
                    } else {
                        self.summary.merged.push(path.to_owned());
                    }
                    self.cleanly_synced_paths.insert(path.to_owned());
                    return Ok(());
                }
            }
        }

        Err(SyncError::PublishRetriesExhausted {
            attempts: max_attempts,
            relative_path: path.to_owned(),
        })
    }

    /// Finds the first deterministic candidate path (starting with `extra.relative_path`) where
    /// neither local disk nor remote storage holds unrelated bytes differing from `extra.bytes`.
    fn resolve_collision_free_extra_path(
        &mut self,
        primary_path: &str,
        extra: &ExtraLocalFileWrite,
    ) -> Result<Option<String>, SyncError> {
        for attempt in 1..=MAX_EXTRA_FILE_COLLISION_ATTEMPTS {
            let Some(candidate) = build_suffixed_extra_path(
                primary_path,
                &extra.relative_path,
                &extra.bytes,
                attempt,
            ) else {
                continue;
            };
            if segments_eq_case_insensitive(&candidate, primary_path) {
                continue;
            }
            if self.extra_candidate_collides_locally(&candidate, &extra.bytes)? {
                continue;
            }
            if self.remote_metas.contains_key(&candidate) {
                if let Some(remote_obj) = self.remote.get_object(&candidate)? {
                    if remote_obj.bytes != extra.bytes {
                        continue;
                    }
                }
            }
            return Ok(Some(candidate));
        }
        Ok(None)
    }

    /// Returns `true` when `candidate` exists locally with bytes differing from `expected_bytes`.
    fn extra_candidate_collides_locally(
        &mut self,
        candidate: &str,
        expected_bytes: &[u8],
    ) -> Result<bool, SyncError> {
        let existing_handle =
            self.core_access
                .with_core(|core| match core.resolve_vault_file_handle(candidate) {
                    Ok(handle) => Ok(Some(handle)),
                    Err(CoreError::FileNotFound) => Ok(None),
                    Err(error) => Err(SyncError::Core(error)),
                })?;
        let Some(handle) = existing_handle else {
            return Ok(false);
        };
        match handle.read_bounded_bytes() {
            Ok(existing_bytes) => Ok(existing_bytes != expected_bytes),
            Err(CoreError::FileNotFound) => Ok(false),
            Err(CoreError::Io(ref io_error)) if io_error.kind() == ErrorKind::NotFound => Ok(false),
            Err(_) => Ok(true),
        }
    }

    /// Returns `true` when `candidate` currently exists on local disk with bytes identical to `expected_bytes`.
    fn is_local_file_identical(
        &mut self,
        candidate: &str,
        expected_bytes: &[u8],
    ) -> Result<bool, SyncError> {
        let existing_handle =
            self.core_access
                .with_core(|core| match core.resolve_vault_file_handle(candidate) {
                    Ok(handle) => Ok(Some(handle)),
                    Err(CoreError::FileNotFound) => Ok(None),
                    Err(error) => Err(SyncError::Core(error)),
                })?;
        let Some(handle) = existing_handle else {
            return Ok(false);
        };
        match handle.read_bounded_bytes() {
            Ok(existing_bytes) => Ok(existing_bytes == expected_bytes),
            Err(CoreError::FileNotFound) => Ok(false),
            Err(CoreError::Io(ref io_error)) if io_error.kind() == ErrorKind::NotFound => Ok(false),
            Err(error) => Err(SyncError::Core(error)),
        }
    }

    /// Durably writes a secondary `KeepBoth` conflict copy onto local disk (with collision
    /// avoidance) BEFORE the primary remote CAS PUT overwrites the sole remote copy.
    fn stage_extra_file_locally(
        &mut self,
        primary_path: &str,
        extra: &ExtraLocalFileWrite,
        initial_path: &str,
    ) -> Result<StagedExtraFile, SyncError> {
        for attempt in 1..=MAX_EXTRA_FILE_COLLISION_ATTEMPTS {
            let candidate = if attempt == 1 {
                initial_path.to_owned()
            } else {
                let Some(next) = build_suffixed_extra_path(
                    primary_path,
                    &extra.relative_path,
                    &extra.bytes,
                    attempt,
                ) else {
                    continue;
                };
                if next == initial_path {
                    continue;
                }
                next
            };
            if segments_eq_case_insensitive(&candidate, primary_path) {
                continue;
            }
            if self.is_local_file_identical(&candidate, &extra.bytes)? {
                return Ok(StagedExtraFile {
                    created_by_us: false,
                    path: candidate,
                });
            }
            if self.extra_candidate_collides_locally(&candidate, &extra.bytes)? {
                continue;
            }
            if attempt > 1 && self.remote_metas.contains_key(&candidate) {
                if let Some(remote_object) = self.remote.get_object(&candidate)? {
                    if remote_object.bytes != extra.bytes {
                        continue;
                    }
                }
            }
            let write_outcome = self
                .core_access
                .with_core(|core| Ok(core.apply_sync_write(&candidate, &extra.bytes, None)))?;
            match write_outcome {
                Ok(_) => {
                    return Ok(StagedExtraFile {
                        created_by_us: true,
                        path: candidate,
                    });
                }
                Err(CoreError::TargetPathExists | CoreError::RevisionConflict { .. }) => {
                    if self.is_local_file_identical(&candidate, &extra.bytes)? {
                        return Ok(StagedExtraFile {
                            created_by_us: false,
                            path: candidate,
                        });
                    }
                }
                Err(error) => return Err(SyncError::Core(error)),
            }
        }
        Err(SyncError::PublishRetriesExhausted {
            attempts: MAX_EXTRA_FILE_COLLISION_ATTEMPTS,
            relative_path: primary_path.to_owned(),
        })
    }

    /// Writes a deterministic secondary file (such as a `keep_both` binary conflict copy) through
    /// `MutationCoordinator` and publishes it idempotently to remote without clobbering unrelated
    /// colliding files or recording mismatched baseline `ETags`.
    #[cfg(test)]
    fn persist_and_publish_extra_file(
        &mut self,
        primary_path: &str,
        extra: &ExtraLocalFileWrite,
        initial_path: &str,
    ) -> Result<(), SyncError> {
        self.persist_and_publish_extra_file_with_staged(primary_path, extra, initial_path, None)
    }

    /// Publishes and ensures local durability for a secondary conflict copy, cleaning up any
    /// superseded pre-staged local copy if a racing remote collision forced a higher suffix.
    fn persist_and_publish_extra_file_with_staged(
        &mut self,
        primary_path: &str,
        extra: &ExtraLocalFileWrite,
        initial_path: &str,
        pre_staged: Option<&StagedExtraFile>,
    ) -> Result<(), SyncError> {
        for attempt in 1..=MAX_EXTRA_FILE_COLLISION_ATTEMPTS {
            let candidate = if attempt == 1 {
                initial_path.to_owned()
            } else {
                let Some(next) = build_suffixed_extra_path(
                    primary_path,
                    &extra.relative_path,
                    &extra.bytes,
                    attempt,
                ) else {
                    continue;
                };
                if next == initial_path {
                    continue;
                }
                next
            };
            if segments_eq_case_insensitive(&candidate, primary_path) {
                continue;
            }

            if self.extra_candidate_collides_locally(&candidate, &extra.bytes)? {
                continue;
            }

            // Confirm or publish identical bytes on remote FIRST so remote collisions skip cleanly
            // without creating orphaned local files.
            let confirmed_remote_etag =
                match self
                    .remote
                    .put_object(&candidate, &extra.bytes, PutCondition::IfNoneMatch)
                {
                    Ok(etag) => etag,
                    Err(RemoteError::PreconditionFailed { .. }) => {
                        let Some(remote_object) = self.remote.get_object(&candidate)? else {
                            continue;
                        };
                        if remote_object.bytes != extra.bytes {
                            continue;
                        }
                        remote_object.meta.etag
                    }
                    Err(error) => return Err(SyncError::Remote(error)),
                };

            // Persist locally through MutationCoordinator if not already identical on disk.
            let local_confirmed = if self.is_local_file_identical(&candidate, &extra.bytes)? {
                true
            } else {
                let write_outcome = self
                    .core_access
                    .with_core(|core| Ok(core.apply_sync_write(&candidate, &extra.bytes, None)))?;
                match write_outcome {
                    Ok(_) => true,
                    Err(CoreError::TargetPathExists | CoreError::RevisionConflict { .. }) => {
                        self.is_local_file_identical(&candidate, &extra.bytes)?
                    }
                    Err(error) => return Err(SyncError::Core(error)),
                }
            };

            if !local_confirmed {
                continue;
            }

            // If a racing remote collision forced a higher suffix after local pre-staging,
            // remove our now-superseded pre-staged file (guarded by exact content revision).
            if let Some(staged) = pre_staged {
                if staged.created_by_us && staged.path != candidate {
                    let extra_revision = Revision::from_bytes(&extra.bytes);
                    let _ = self.core_access.with_core(|core| {
                        Ok(core.apply_sync_delete_file(&staged.path, Some(&extra_revision)))
                    });
                }
            }

            let previous_baseline = self.baseline_state.entries.get(&candidate).cloned();
            self.save_baseline_entry(
                &candidate,
                &extra.bytes,
                confirmed_remote_etag.clone(),
                previous_baseline.as_ref(),
            )?;
            self.refresh_local_tracked_meta(&candidate, &extra.bytes, None)?;
            self.remote_metas.insert(
                candidate.clone(),
                RemoteObjectMeta {
                    etag: confirmed_remote_etag,
                    modified_utc: None,
                    path: candidate.clone(),
                    size_bytes: u64::try_from(extra.bytes.len()).unwrap_or(u64::MAX),
                },
            );
            self.cleanly_synced_paths.insert(candidate.clone());
            self.handled_paths.insert(candidate);
            return Ok(());
        }
        Err(SyncError::PublishRetriesExhausted {
            attempts: MAX_EXTRA_FILE_COLLISION_ATTEMPTS,
            relative_path: primary_path.to_owned(),
        })
    }
}

/// Constructs a standardized [`ConflictKind::CorruptRemoteFile`] report preserving local state.
fn build_corrupt_remote_report(
    relative_path: &str,
    parse_error: &str,
    local_bytes: Option<&[u8]>,
    remote_bytes: &[u8],
    remote_etag: &RemoteEtag,
    detected_at: NomUtcTimestamp,
) -> SyncConflictReport {
    build_corrupt_remote_report_with_paths(CorruptRemoteReportParams {
        detected_at,
        local_bytes,
        local_path: None,
        parse_error,
        relative_path,
        remote_bytes,
        remote_etag,
        remote_path: None,
    })
}

/// Constructs a [`ConflictKind::CorruptRemoteFile`] report carrying explicit local/remote paths.
fn build_corrupt_remote_report_with_paths(
    params: CorruptRemoteReportParams<'_>,
) -> SyncConflictReport {
    SyncConflictReport::build(SyncConflictBuilder {
        base_bytes: None,
        block_ids: Vec::new(),
        conflict_copy_path: None,
        detected_at: params.detected_at,
        detail: params.parse_error,
        entity_id: None,
        handler_id: SYNC_ENGINE_HANDLER_ID,
        kind: ConflictKind::CorruptRemoteFile,
        local_bytes: params.local_bytes,
        local_path: params.local_path,
        relative_path: params.relative_path,
        remote_bytes: Some(params.remote_bytes),
        remote_etag: Some(params.remote_etag.as_str().to_owned()),
        remote_path: params.remote_path,
    })
}

/// Builds attempt `1..=MAX_EXTRA_FILE_COLLISION_ATTEMPTS` deterministic path candidates for an
/// [`ExtraLocalFileWrite`] avoiding collisions with unrelated files.
fn build_suffixed_extra_path(
    primary_path: &str,
    default_extra_path: &str,
    extra_bytes: &[u8],
    attempt: usize,
) -> Option<String> {
    if attempt <= 1 {
        return Some(default_extra_path.to_owned());
    }
    let digest = sha256_hex(extra_bytes);
    let short_hash = digest.get(..8).unwrap_or(digest.as_str());
    let suffix = format!("conflict-{short_hash}-{attempt}");
    format_bounded_conflict_copy_path(primary_path, &suffix)
}

/// Computes the highest live UTC revision timestamp present in `file` (entity and surviving
/// Top-Level Blocks only; prunable `deleted` tombstones are excluded per `NOM-SYNC-008` #3).
fn compute_max_nom_timestamp(file: &FileNode) -> NomUtcTimestamp {
    let mut highest = file.entity.modified;
    for block in &file.entity.blocks {
        if let Some(modified) = block.modified {
            if modified > highest {
                highest = modified;
            }
        }
    }
    highest
}

/// Extracts one directed cycle (or singleton) starting from `start_key` out of `moves`.
fn extract_move_cycle<T>(
    moves: &mut BTreeMap<String, T>,
    start_key: &str,
    next_destination: impl Fn(&T) -> &str,
) -> Vec<T> {
    let mut visited_order = Vec::new();
    let mut visited_set = BTreeSet::new();
    let mut cursor = start_key.to_owned();
    while visited_set.insert(cursor.clone()) {
        let Some(operation) = moves.get(&cursor) else {
            break;
        };
        let next_key = next_destination(operation).to_owned();
        visited_order.push(cursor);
        cursor = next_key;
        if cursor == start_key {
            break;
        }
    }
    let mut cycle = Vec::with_capacity(visited_order.len());
    for key in visited_order {
        if let Some(operation) = moves.remove(&key) {
            cycle.push(operation);
        }
    }
    cycle
}

/// Extracts `(entity_id, entity_directive)` when `path` is a valid `.nom` file.
fn extract_nom_identity(path: &str, bytes: &[u8]) -> (Option<String>, Option<String>) {
    if !has_nom_extension(path) {
        return (None, None);
    }
    let Some(parsed) = parse_nom_bytes_opt(bytes) else {
        return (None, None);
    };
    (Some(parsed.entity.id), Some(parsed.entity.directive))
}

/// Extracts `(entity_id, entity_modified, max_block_modified)` when `path` is a valid `.nom` file.
fn extract_nom_metadata(
    path: &str,
    bytes: &[u8],
) -> (
    Option<String>,
    Option<NomUtcTimestamp>,
    Option<NomUtcTimestamp>,
) {
    if !has_nom_extension(path) {
        return (None, None, None);
    }
    let Some(parsed) = std::str::from_utf8(bytes)
        .ok()
        .and_then(|source| parse_nom_base_str(source).ok())
    else {
        return (None, None, None);
    };
    let entity_id = Some(parsed.entity.id.clone());
    let entity_modified = Some(parsed.entity.modified);
    let max_block_modified = Some(compute_max_nom_timestamp(&parsed));
    (entity_id, entity_modified, max_block_modified)
}

/// Normalizes a dotless lowercase extension key from a vault-relative file path.
fn extract_normalized_extension(relative_path: &str) -> String {
    let file_name = extract_relative_file_name(relative_path);
    let (_, extension) = split_file_name_stem_extension(file_name);
    normalize_extension_key(extension)
}

/// Maps local `<entity_id>`s to their normalized vault-relative paths while isolating duplicate
/// local `<entity_id>` collisions so external copies are never misclassified as moves.
fn index_local_entity_paths(local_files: &BTreeMap<String, LocalTrackedMeta>) -> LocalEntityIndex {
    let mut paths_by_id: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (path, snapshot) in local_files {
        if let Some(ref entity_id) = snapshot.entity_id {
            paths_by_id
                .entry(entity_id.clone())
                .or_default()
                .push(path.clone());
        }
    }
    let mut duplicate_ids = BTreeMap::new();
    let mut unique_paths = BTreeMap::new();
    for (entity_id, paths) in paths_by_id {
        if paths.len() > 1 {
            duplicate_ids.insert(entity_id, paths);
        } else if let Some(single_path) = paths.into_iter().next() {
            unique_paths.insert(entity_id, single_path);
        }
    }
    LocalEntityIndex {
        duplicate_ids,
        unique_paths,
    }
}

/// Returns `true` when `base_path` and `remote_dest` share the same parent folder, differ only
/// in leaf Unicode case, and resolve to the exact same physical file on disk.
#[must_use]
fn is_case_only_same_file_move_alias(
    base_path: &str,
    remote_dest: &str,
    source_canonical: &Path,
    dest_canonical: &Path,
) -> bool {
    if extract_relative_parent_folder(base_path) != extract_relative_parent_folder(remote_dest) {
        return false;
    }
    let source_name = extract_relative_file_name(base_path);
    let dest_name = extract_relative_file_name(remote_dest);
    source_name != dest_name
        && segments_eq_case_insensitive(source_name, dest_name)
        && FileStore::is_same_physical_file(source_canonical, dest_canonical)
}

/// Returns `true` when `remote_file` carries the same `<entity_id>` as `base` yet its monotonic
/// `.nom` entity timestamp or any surviving Top-Level Block timestamp regressed below baseline `B`.
///
/// Prunable `deleted` tombstones (`NOM-SYNC-008` #3) and removed blocks never trigger false
/// rollback signals.
fn is_nom_timestamp_rollback_with_baseline_bytes(
    base: &PersistentBaselineEntry,
    base_bytes: Option<&[u8]>,
    remote_file: Option<&FileNode>,
) -> bool {
    let Some(remote) = remote_file else {
        return false;
    };
    let expected_entity_id = resolve_baseline_entry_entity_id(base, base_bytes);
    if expected_entity_id.as_deref() != Some(remote.entity.id.as_str()) {
        return false;
    }
    if let Some(base_entity_mod) = base.entity_modified {
        if remote.entity.modified < base_entity_mod {
            return true;
        }
    }
    if let Some(base_doc) = base_bytes.and_then(parse_nom_bytes_opt) {
        if base_doc.entity.id == remote.entity.id {
            if remote.entity.modified < base_doc.entity.modified {
                return true;
            }
            let mut base_block_timestamps: HashMap<&str, NomUtcTimestamp> =
                HashMap::with_capacity(base_doc.entity.blocks.len());
            for block in &base_doc.entity.blocks {
                let effective_ts = block.modified.unwrap_or(base_doc.entity.modified);
                base_block_timestamps.insert(block.id.as_str(), effective_ts);
            }
            for remote_block in &remote.entity.blocks {
                if let Some(&base_ts) = base_block_timestamps.get(remote_block.id.as_str()) {
                    let remote_ts = remote_block.modified.unwrap_or(remote.entity.modified);
                    if remote_ts < base_ts {
                        return true;
                    }
                }
            }
            return false;
        }
    }
    if let Some(base_max_mod) = base.max_block_modified {
        if compute_max_nom_timestamp(remote) < base_max_mod {
            return true;
        }
    }
    false
}

/// Normalizes an extension token by stripping leading dots and converting to ASCII lowercase.
fn normalize_extension_key(raw: &str) -> String {
    raw.trim().trim_start_matches('.').to_ascii_lowercase()
}

/// Validates downloaded remote `.nom` bytes against UTF-8, `NOM Base 1.0.0` parsing, and structural bounds.
fn parse_and_validate_remote_nom(path: &str, bytes: &[u8]) -> Result<Option<FileNode>, String> {
    if !has_nom_extension(path) {
        return Ok(None);
    }
    let source = std::str::from_utf8(bytes)
        .map_err(|error| format!("Remote .nom payload is not valid UTF-8: {error}"))?;
    let parsed = parse_nom_base_str(source)
        .map_err(|error| format!("Remote .nom payload failed NOM Base 1.0.0 parsing: {error}"))?;
    validate_nom_base_in_memory(&parsed)
        .map_err(|error| format!("Remote .nom payload failed structural validation: {error}"))?;
    Ok(Some(parsed))
}

/// Parses optional UTF-8 `.nom` bytes into a [`FileNode`], returning `None` on invalid input.
fn parse_nom_bytes_opt(bytes: &[u8]) -> Option<FileNode> {
    std::str::from_utf8(bytes)
        .ok()
        .and_then(|source| parse_nom_base_str(source).ok())
}

/// Persists `baseline_state` and records a `LogLevel::Warn` entry when companion `conflicts.json`
/// failed to load and blob garbage collection was skipped to preserve blobs.
fn persist_baseline_with_gc_warning(
    core: &mut CoreApi,
    baseline_state: &PersistentBaselineState,
) -> Result<(), SyncError> {
    if let Some(warning) = core
        .sync_store()?
        .save_baseline_state_reporting_gc_warning(baseline_state)?
    {
        core.record_sync_log_lazy(
            LogLevel::Warn,
            "sync.store.blob_gc_skipped",
            Some(&warning),
            |_| {},
        );
    }
    Ok(())
}

/// Persists unresolved conflicts from `summary` (whose side blobs were already streamed directly
/// to content-addressed storage during the cycle) while pruning conflicts for paths cleanly
/// synchronized in this cycle, emitting [`crate::CoreEvent::SyncConflictsChanged`] on change.
fn persist_cycle_conflicts(
    core: &mut CoreApi,
    cleanly_synced_paths: &BTreeSet<String>,
    summary: &SyncCycleSummary,
    run_gc: bool,
) -> Result<(), SyncError> {
    let previous = core.sync_store()?.load_conflict_map()?;
    let mut next = previous.clone();

    let active_conflict_paths: BTreeSet<&str> = summary
        .conflicts
        .iter()
        .map(|report| report.relative_path.as_str())
        .collect();
    next.retain(|_, report| {
        if active_conflict_paths.contains(report.relative_path.as_str()) {
            return false;
        }
        !cleanly_synced_paths.contains(report.relative_path.as_str())
    });

    for report in &summary.conflicts {
        next.insert(report.conflict_id.clone(), report.clone());
    }

    if next != previous {
        if run_gc {
            if let Some(warning) = core
                .sync_store()?
                .save_conflict_map_reporting_gc_warning(&next)?
            {
                core.record_sync_log_lazy(
                    LogLevel::Warn,
                    "sync.store.blob_gc_skipped",
                    Some(&warning),
                    |_| {},
                );
            }
        } else {
            core.sync_store()?.save_conflict_map_without_gc(&next)?;
        }
        let exclusions = core.vault_exclusions_arc();
        let conflict_ids: Vec<String> = next
            .values()
            .filter(|report| !report.matches_exclusions(&exclusions))
            .map(|report| report.conflict_id.clone())
            .collect();
        core.emit_sync_conflicts_changed(conflict_ids);
    }
    Ok(())
}

/// Persists already-committed baseline and conflict updates on a best-effort basis after a
/// mid-cycle or post-cycle transport error without advancing `last_sync_generation` or
/// `last_synced_at`.
fn persist_partial_cycle_state<A: SyncCoreAccess>(
    core_access: &mut A,
    cycle_error: &SyncError,
    baseline_dirty: bool,
    baseline_state: &PersistentBaselineState,
    cleanly_synced: &BTreeSet<String>,
    summary: &SyncCycleSummary,
) {
    let can_persist_partial =
        !matches!(
            cycle_error,
            SyncError::Core(CoreError::StaleVaultEpoch | CoreError::VaultNotOpen)
        ) && (baseline_dirty || !summary.conflicts.is_empty() || !cleanly_synced.is_empty());
    if !can_persist_partial {
        return;
    }
    let _ = core_access.with_core(|core| {
        if !summary.conflicts.is_empty() || !cleanly_synced.is_empty() {
            if let Err(conflict_error) =
                persist_cycle_conflicts(core, cleanly_synced, summary, !baseline_dirty)
            {
                record_partial_persist_warning(core, "conflicts", &conflict_error);
            }
        }
        if baseline_dirty {
            if let Err(save_error) = persist_baseline_with_gc_warning(core, baseline_state) {
                record_partial_persist_warning(core, "baseline", &save_error);
            }
        }
        Ok(())
    });
}

/// Rebuilds an existing [`SyncConflictReport`] with updated local/remote paths and recomputed
/// deterministic `conflict_id`.
fn rebuild_conflict_with_paths(
    report: &SyncConflictReport,
    paths: RebuiltConflictPaths<'_>,
) -> SyncConflictReport {
    SyncConflictReport::build(SyncConflictBuilder {
        base_bytes: paths.base_bytes,
        block_ids: report.block_ids.clone(),
        conflict_copy_path: report.conflict_copy_path.clone(),
        detected_at: report.detected_at,
        detail: &report.detail,
        entity_id: report.entity_id.clone(),
        handler_id: &report.handler_id,
        kind: report.kind,
        local_bytes: paths.local_bytes,
        local_path: paths.local_path,
        relative_path: paths.relative_path,
        remote_bytes: paths.remote_bytes,
        remote_etag: paths.remote_etag.or_else(|| report.remote_etag.clone()),
        remote_path: paths.remote_path,
    })
}

/// Resolves the `.nom` `<entity_id>` tracked by `base`, falling back to parsing stored baseline
/// bytes `base_bytes` when `base.entity_id` was cleared for an unowned pending-delete record.
fn resolve_baseline_entry_entity_id(
    base: &PersistentBaselineEntry,
    base_bytes: Option<&[u8]>,
) -> Option<String> {
    if let Some(ref entity_id) = base.entity_id {
        return Some(entity_id.clone());
    }
    let is_nom = has_nom_extension(&base.relative_path)
        || base
            .resolved_remote_path
            .as_deref()
            .is_some_and(has_nom_extension);
    if !is_nom {
        return None;
    }
    base_bytes
        .and_then(parse_nom_bytes_opt)
        .map(|node| node.entity.id)
}

/// Logs a warning when best-effort persistence of partial sync progress after a mid-cycle error fails.
fn record_partial_persist_warning(core: &mut CoreApi, target: &str, error: &SyncError) {
    let detail = format!("Failed to persist partial sync {target} after mid-cycle error: {error}");
    core.record_sync_log_lazy(
        LogLevel::Warn,
        "sync.cycle.partial_persist_failed",
        Some(&detail),
        |fields| {
            fields.insert("target".to_owned(), target.to_owned());
        },
    );
}

/// Scans resolved vault file handles off-lock, streaming SHA-256 digests for non-`.nom` files and
/// immediately dropping `.nom` byte buffers after extracting `<entity_id>` and revision.
fn scan_local_vault_handles(
    handles: Vec<ResolvedVaultFileHandle>,
) -> Result<BTreeMap<String, LocalTrackedMeta>, SyncError> {
    let mut snapshots = BTreeMap::new();
    for handle in handles {
        let relative_path = handle.relative_path().to_owned();
        if has_nom_extension(&relative_path) {
            let bytes = match handle.read_bounded_bytes() {
                Ok(bytes) => bytes,
                Err(CoreError::FileNotFound) => continue,
                Err(CoreError::Io(ref io_error)) if io_error.kind() == ErrorKind::NotFound => {
                    continue;
                }
                Err(error) => return Err(SyncError::Core(error)),
            };
            let revision = Revision::from_bytes(&bytes);
            let (entity_id, entity_directive) = extract_nom_identity(&relative_path, &bytes);
            snapshots.insert(
                relative_path,
                LocalTrackedMeta {
                    entity_directive,
                    entity_id,
                    handle,
                    revision,
                },
            );
        } else {
            let Some(revision) = handle.compute_bounded_revision()? else {
                continue;
            };
            snapshots.insert(
                relative_path,
                LocalTrackedMeta {
                    entity_directive: None,
                    entity_id: None,
                    handle,
                    revision,
                },
            );
        }
    }
    Ok(snapshots)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};

    use crate::clock::SimulatedClock;
    use crate::runtime::RuntimeMode;
    use crate::sync::simulated_remote::SimulatedRemote;

    use super::*;

    static ENGINE_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn utc(raw: &str) -> NomUtcTimestamp {
        NomUtcTimestamp::parse_strict(raw).expect("valid utc")
    }

    fn sample_baseline_entry(
        entity_id: &str,
        entity_modified: NomUtcTimestamp,
        max_block_modified: NomUtcTimestamp,
    ) -> PersistentBaselineEntry {
        PersistentBaselineEntry {
            byte_size: 100,
            entity_id: Some(entity_id.to_owned()),
            entity_modified: Some(entity_modified),
            max_block_modified: Some(max_block_modified),
            previous_remote_etags: Vec::new(),
            relative_path: "doc.nom".to_owned(),
            remote_etag: RemoteEtag::new("\"e1\"").expect("etag"),
            resolved_remote_path: None,
            source_digest: Revision::from_bytes(b"base"),
            sync_generation: 1,
            synced_at: entity_modified,
        }
    }

    #[test]
    fn nom_timestamp_rollback_ignores_pruned_tombstones_but_catches_entity_and_live_block_regression(
    ) {
        let base_nom = "\
NOM 1.0.0

document 1234567890 2026-01-02T00:00:00Z {
    doc_spec 0.1.0

    text b1 2026-01-01T00:00:00Z {
        body \"Keep\"
    }
}

deleted {
    block b2 2026-01-02T00:00:01Z
}
";
        let pruned_nom = "\
NOM 1.0.0

document 1234567890 2026-01-02T00:00:00Z {
    doc_spec 0.1.0

    text b1 2026-01-01T00:00:00Z {
        body \"Keep\"
    }
}
";
        let regressed_block_nom = "\
NOM 1.0.0

document 1234567890 2026-01-02T00:00:00Z {
    doc_spec 0.1.0

    text b1 2025-12-31T23:59:59Z {
        body \"Older b1\"
    }
}
";
        let regressed_entity_nom = "\
NOM 1.0.0

document 1234567890 2026-01-01T00:00:00Z {
    doc_spec 0.1.0

    text b1 2026-01-01T00:00:00Z {
        body \"Keep\"
    }
}
";
        // Even with a legacy baseline entry whose max_block_modified recorded tombstone deleted_at,
        // pruning the expired tombstone MUST NOT trigger rollback.
        let legacy_entry = sample_baseline_entry(
            "1234567890",
            utc("2026-01-02T00:00:00Z"),
            utc("2026-01-02T00:00:01Z"),
        );
        let pruned_ast = parse_nom_base_str(pruned_nom).expect("parse pruned");
        assert!(
            !is_nom_timestamp_rollback_with_baseline_bytes(
                &legacy_entry,
                Some(base_nom.as_bytes()),
                Some(&pruned_ast),
            ),
            "pruning expired tombstone must not trigger false rollback"
        );

        let regressed_block_ast =
            parse_nom_base_str(regressed_block_nom).expect("parse regressed block");
        assert!(
            is_nom_timestamp_rollback_with_baseline_bytes(
                &legacy_entry,
                Some(base_nom.as_bytes()),
                Some(&regressed_block_ast),
            ),
            "surviving live block timestamp regression must trigger rollback"
        );

        let regressed_entity_ast =
            parse_nom_base_str(regressed_entity_nom).expect("parse regressed entity");
        assert!(
            is_nom_timestamp_rollback_with_baseline_bytes(
                &legacy_entry,
                Some(base_nom.as_bytes()),
                Some(&regressed_entity_ast),
            ),
            "entity.modified regression must trigger rollback"
        );

        // Freshly extracted metadata excludes deleted tombstones too.
        let (_, _, extracted_max) = extract_nom_metadata("doc.nom", base_nom.as_bytes());
        assert_eq!(extracted_max, Some(utc("2026-01-02T00:00:00Z")));
    }

    #[test]
    fn both_side_folder_rename_keeps_remote_cache_bounded_during_reconcile_entity_moves() {
        let seq = ENGINE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-engine-cache-bound-{}-{seq}",
            process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault_dir = root.join("vault");
        let app_dir = root.join("app");
        fs::create_dir_all(&vault_dir).expect("create vault");
        fs::create_dir_all(&app_dir).expect("create app");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_config_path(&app_dir.join("config.nom"))
            .expect("config");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");

        let remote = SimulatedRemote::with_default_clock();
        let file_count = 100usize;
        let mut baseline_state = PersistentBaselineState::default();
        let mut local_files = BTreeMap::new();
        let mut remote_metas = BTreeMap::new();

        fs::create_dir_all(vault_dir.join("b")).expect("create b/");
        for index in 0..file_count {
            let entity_id = format!("id{index:08}");
            let old_path = format!("a/file_{index:04}.nom");
            let new_path = format!("b/file_{index:04}.nom");
            let content = format!(
                "NOM 1.0.0\n\ndocument {entity_id} 2026-06-01T10:00:00Z {{\n    text blk1 2026-06-01T10:00:00Z {{\n        body \"Payload {index}\"\n    }}\n}}\n"
            );
            let abs_new = vault_dir.join(&new_path);
            fs::write(&abs_new, content.as_bytes()).expect("write local moved");
            let handle = core
                .resolve_vault_file_handle(&new_path)
                .expect("resolve handle");
            local_files.insert(
                new_path.clone(),
                LocalTrackedMeta {
                    entity_directive: Some("document".to_owned()),
                    entity_id: Some(entity_id.clone()),
                    handle,
                    revision: Revision::from_bytes(content.as_bytes()),
                },
            );
            let etag = remote
                .put_object(&new_path, content.as_bytes(), PutCondition::IfNoneMatch)
                .expect("put remote moved");
            remote_metas.insert(
                new_path.clone(),
                RemoteObjectMeta {
                    etag: etag.clone(),
                    modified_utc: None,
                    path: new_path,
                    size_bytes: u64::try_from(content.len()).unwrap_or(u64::MAX),
                },
            );
            baseline_state.entries.insert(
                old_path.clone(),
                PersistentBaselineEntry {
                    byte_size: u64::try_from(content.len()).unwrap_or(u64::MAX),
                    entity_id: Some(entity_id),
                    entity_modified: Some(utc("2026-06-01T10:00:00Z")),
                    max_block_modified: Some(utc("2026-06-01T10:00:00Z")),
                    previous_remote_etags: Vec::new(),
                    relative_path: old_path,
                    remote_etag: RemoteEtag::new(format!("\"old-{index}\"")).expect("old etag"),
                    resolved_remote_path: None,
                    source_digest: Revision::from_bytes(content.as_bytes()),
                    sync_generation: 1,
                    synced_at: utc("2026-06-01T10:00:00Z"),
                },
            );
        }

        let engine = SyncEngine::new();
        let local_entity_index = index_local_entity_paths(&local_files);
        let mut runner = SyncCycleRunner {
            baseline_dirty: false,
            baseline_state: &mut baseline_state,
            cleanly_synced_paths: BTreeSet::new(),
            core_access: &mut core,
            duplicate_local_entity_ids: local_entity_index.duplicate_ids,
            effective_generation: 1,
            engine: &engine,
            exclusions: Arc::new(PathExclusionSet::empty()),
            handled_paths: BTreeSet::new(),
            local_entity_paths: local_entity_index.unique_paths,
            local_files,
            remote: &remote,
            remote_cache: BTreeMap::new(),
            remote_cache_bytes: 0,
            remote_entity_ids: BTreeMap::new(),
            remote_metas,
            remote_nom_probe_initialized: false,
            remote_path_by_entity_id: BTreeMap::new(),
            retention_days: 30,
            rollback_detected: false,
            summary: SyncCycleSummary::default(),
            unprobed_remote_nom_paths: VecDeque::new(),
            unresolved_rollback_paths: BTreeSet::new(),
            vault_rollback_detected: false,
        };

        runner
            .reconcile_entity_moves()
            .expect("reconcile_entity_moves");
        assert_eq!(
            runner.remote_cache.len(),
            0,
            "both-side folder rename must evict payloads instead of pinning {file_count} files in remote_cache"
        );
        assert_eq!(runner.remote_cache_bytes, 0);
        assert_eq!(runner.baseline_state.entries.len(), file_count);
        assert!(runner
            .baseline_state
            .entries
            .keys()
            .all(|path| path.starts_with("b/")));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn extra_conflict_copy_helpers_reject_primary_path_and_fail_when_unpersistable() {
        let root = std::env::temp_dir().join(format!(
            "stratomicon-engine-extra-guard-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault_dir = root.join("vault");
        fs::create_dir_all(&vault_dir).expect("create vault dir");

        let clock = SimulatedClock::new(utc("2026-06-01T10:00:00Z"));
        let mut core = CoreApi::with_clock(RuntimeMode::LocalVault, Arc::new(clock.clone()));
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");
        let remote = SimulatedRemote::new(Arc::new(clock));
        let engine = SyncEngine::new();
        let mut baseline_state = PersistentBaselineState::default();

        let secondary_bytes = b"%PDF-1.5 secondary".to_vec();
        let digest = sha256_hex(&secondary_bytes);
        let short_hash = &digest[..8];
        let deep_parent = format!("{}/0123456789", vec!["abcdefghij"; 90].join("/"));
        let deep_path = format!("{deep_parent}/a.conflict-{short_hash}.pdf");
        assert_eq!(deep_path.len(), 1024);

        let extra = ExtraLocalFileWrite {
            bytes: secondary_bytes,
            relative_path: deep_path.clone(),
        };

        // Remote holds different bytes at deep_path so IfNoneMatch collides on attempt 1 and -2 does not fit.
        let _ = remote
            .put_object(&deep_path, b"remote-other", PutCondition::IfNoneMatch)
            .expect("seed remote");

        let mut runner = SyncCycleRunner {
            baseline_dirty: false,
            baseline_state: &mut baseline_state,
            cleanly_synced_paths: BTreeSet::new(),
            core_access: &mut core,
            duplicate_local_entity_ids: BTreeMap::new(),
            effective_generation: 1,
            engine: &engine,
            exclusions: Arc::new(PathExclusionSet::empty()),
            handled_paths: BTreeSet::new(),
            local_entity_paths: BTreeMap::new(),
            local_files: BTreeMap::new(),
            remote: &remote,
            remote_cache: BTreeMap::new(),
            remote_cache_bytes: 0,
            remote_entity_ids: BTreeMap::new(),
            remote_metas: BTreeMap::new(),
            remote_nom_probe_initialized: false,
            remote_path_by_entity_id: BTreeMap::new(),
            retention_days: 30,
            rollback_detected: false,
            summary: SyncCycleSummary::default(),
            unprobed_remote_nom_paths: VecDeque::new(),
            unresolved_rollback_paths: BTreeSet::new(),
            vault_rollback_detected: false,
        };

        let resolved = runner
            .resolve_collision_free_extra_path(&deep_path, &extra)
            .expect("resolve extra path");
        assert_eq!(
            resolved, None,
            "resolve_collision_free_extra_path must reject candidate equal to primary_path"
        );

        let persist_result = runner.persist_and_publish_extra_file(&deep_path, &extra, &deep_path);
        assert!(
            persist_result.is_err(),
            "persist_and_publish_extra_file must return Err when no conflict copy can be persisted"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rollback_across_many_files_does_not_pin_unbounded_payloads_in_memory() {
        let seq = ENGINE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-engine-rollback-mem-{}-{seq}",
            process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault_dir = root.join("vault");
        let app_dir = root.join("app");
        fs::create_dir_all(&vault_dir).expect("create vault");
        fs::create_dir_all(&app_dir).expect("create app");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_config_path(&app_dir.join("config.nom"))
            .expect("config");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8"), false)
            .expect("open vault");

        let remote = SimulatedRemote::with_default_clock();
        let file_count = 32usize;
        let payload_len = 256 * 1024;
        let mut baseline_state = PersistentBaselineState {
            entries: BTreeMap::new(),
            last_sync_generation: 5,
            last_synced_at: Some(utc("2026-06-01T10:00:00Z")),
        };
        let mut local_files = BTreeMap::new();
        let mut remote_metas = BTreeMap::new();

        for index in 0..file_count {
            let path = format!("media_{index:03}.bin");
            let base_bytes = vec![u8::try_from(index % 251).unwrap_or(0); payload_len];
            let local_bytes = vec![u8::try_from((index + 1) % 251).unwrap_or(1); payload_len];
            let remote_bytes = vec![u8::try_from((index + 2) % 251).unwrap_or(2); payload_len];

            let base_digest = core
                .sync_store()
                .expect("sync store")
                .write_baseline_blob(&base_bytes)
                .expect("write baseline blob");
            fs::write(vault_dir.join(&path), &local_bytes).expect("write local media");
            let handle = core
                .resolve_vault_file_handle(&path)
                .expect("resolve handle");
            local_files.insert(
                path.clone(),
                LocalTrackedMeta {
                    entity_directive: None,
                    entity_id: None,
                    handle,
                    revision: Revision::from_bytes(&local_bytes),
                },
            );
            let remote_etag = remote
                .put_object(&path, &remote_bytes, PutCondition::IfNoneMatch)
                .expect("put remote media");
            remote_metas.insert(
                path.clone(),
                RemoteObjectMeta {
                    etag: remote_etag,
                    modified_utc: None,
                    path: path.clone(),
                    size_bytes: u64::try_from(remote_bytes.len()).unwrap_or(u64::MAX),
                },
            );
            baseline_state.entries.insert(
                path.clone(),
                PersistentBaselineEntry {
                    byte_size: u64::try_from(base_bytes.len()).unwrap_or(u64::MAX),
                    entity_id: None,
                    entity_modified: None,
                    max_block_modified: None,
                    previous_remote_etags: Vec::new(),
                    relative_path: path,
                    remote_etag: RemoteEtag::new(format!("\"synced-{index}\"")).expect("etag"),
                    resolved_remote_path: None,
                    source_digest: base_digest,
                    sync_generation: 5,
                    synced_at: utc("2026-06-01T10:00:00Z"),
                },
            );
        }

        let engine = SyncEngine::new();
        let mut runner = SyncCycleRunner {
            baseline_dirty: false,
            baseline_state: &mut baseline_state,
            cleanly_synced_paths: BTreeSet::new(),
            core_access: &mut core,
            duplicate_local_entity_ids: BTreeMap::new(),
            effective_generation: 1,
            engine: &engine,
            exclusions: Arc::new(PathExclusionSet::empty()),
            handled_paths: BTreeSet::new(),
            local_entity_paths: BTreeMap::new(),
            local_files,
            remote: &remote,
            remote_cache: BTreeMap::new(),
            remote_cache_bytes: 0,
            remote_entity_ids: BTreeMap::new(),
            remote_metas,
            remote_nom_probe_initialized: false,
            remote_path_by_entity_id: BTreeMap::new(),
            retention_days: 30,
            rollback_detected: true,
            summary: SyncCycleSummary::default(),
            unprobed_remote_nom_paths: VecDeque::new(),
            unresolved_rollback_paths: BTreeSet::new(),
            vault_rollback_detected: true,
        };

        runner
            .run_cycle_steps()
            .expect("run rollback cycle across 32 files");
        assert_eq!(runner.summary.conflicts.len(), file_count);
        assert!(
            runner.remote_cache_bytes <= MAX_REMOTE_CACHE_BYTES,
            "remote_cache_bytes {} must remain bounded at <= {MAX_REMOTE_CACHE_BYTES}",
            runner.remote_cache_bytes
        );

        // Every conflict's base/local/remote blobs must already be streamed directly to
        // content-addressed storage on disk rather than pinned in SyncCycleRunner RAM.
        let summary_reports = runner.summary.conflicts.clone();
        drop(runner);
        let store = core.sync_store().expect("sync store");
        for report in &summary_reports {
            for revision in [
                report.base_revision.as_deref(),
                report.local_revision.as_deref(),
                report.remote_revision.as_deref(),
            ]
            .into_iter()
            .flatten()
            {
                let stored = store
                    .read_blob_by_revision(revision)
                    .expect("read streamed blob");
                assert!(
                    stored.as_ref().is_some_and(|bytes| bytes.len() == payload_len),
                    "conflict blob {revision} must already be streamed to disk during run_cycle_steps"
                );
            }
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn is_case_only_same_file_move_alias_allows_same_physical_file_and_rejects_distinct_files() {
        let sequence = ENGINE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-engine-case-alias-{}-{sequence}",
            process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let notes_dir = root.join("notes");
        let other_dir = root.join("other");
        fs::create_dir_all(&notes_dir).expect("create notes dir");
        fs::create_dir_all(&other_dir).expect("create other dir");

        let plan_file = notes_dir.join("plan.nom");
        let distinct_file = notes_dir.join("different.nom");
        let unicode_file = notes_dir.join("café.nom");
        let other_parent_file = other_dir.join("Plan.nom");
        fs::write(&plan_file, b"plan").expect("write plan.nom");
        fs::write(&distinct_file, b"distinct").expect("write different.nom");
        fs::write(&unicode_file, b"cafe").expect("write cafe.nom");
        fs::write(&other_parent_file, b"other").expect("write other/Plan.nom");

        let canonical_plan = fs::canonicalize(&plan_file).expect("canonical plan");
        let canonical_distinct = fs::canonicalize(&distinct_file).expect("canonical distinct");
        let canonical_unicode = fs::canonicalize(&unicode_file).expect("canonical unicode");

        // Same physical canonical path (NTFS / Android FUSE case-insensitive resolution) is allowed.
        assert!(
            is_case_only_same_file_move_alias(
                "notes/plan.nom",
                "notes/Plan.nom",
                &canonical_plan,
                &canonical_plan,
            ),
            "ASCII case-only rename of the same physical file must be recognized as self-alias"
        );
        assert!(
            is_case_only_same_file_move_alias(
                "notes/café.nom",
                "notes/CAFÉ.nom",
                &canonical_unicode,
                &canonical_unicode,
            ),
            "Unicode case-only rename of the same physical file must be recognized as self-alias"
        );

        // Distinct physical files, different parents, identical casing, and different names must be rejected.
        assert!(
            !is_case_only_same_file_move_alias(
                "notes/plan.nom",
                "notes/Plan.nom",
                &canonical_plan,
                &canonical_distinct,
            ),
            "distinct file occupying destination must remain occupied"
        );
        assert!(
            !is_case_only_same_file_move_alias(
                "notes/plan.nom",
                "other/Plan.nom",
                &canonical_plan,
                &canonical_plan,
            ),
            "cross-folder move must never be treated as a same-file leaf case-only alias"
        );
        assert!(
            !is_case_only_same_file_move_alias(
                "notes/plan.nom",
                "notes/plan.nom",
                &canonical_plan,
                &canonical_plan,
            ),
            "identical path must not match case-only rename"
        );
        assert!(
            !is_case_only_same_file_move_alias(
                "notes/plan.nom",
                "notes/other.nom",
                &canonical_plan,
                &canonical_plan,
            ),
            "unrelated filename must not match case-only rename"
        );

        #[cfg(unix)]
        {
            let distinct_case_sibling = notes_dir.join("Plan.nom");
            fs::write(&distinct_case_sibling, b"distinct-upper").expect("write Plan.nom");
            let canonical_upper =
                fs::canonicalize(&distinct_case_sibling).expect("canonical upper");
            assert!(
                !is_case_only_same_file_move_alias(
                    "notes/plan.nom",
                    "notes/Plan.nom",
                    &canonical_plan,
                    &canonical_upper,
                ),
                "distinct case-differing sibling on Unix must remain occupied"
            );

            let hard_link_source = notes_dir.join("alpha.nom");
            let hard_link_dest = notes_dir.join("Alpha.nom");
            fs::write(&hard_link_source, b"alpha").expect("write alpha.nom");
            fs::hard_link(&hard_link_source, &hard_link_dest).expect("hard link Alpha.nom");
            let canonical_source = fs::canonicalize(&hard_link_source).expect("canonical source");
            let canonical_dest = fs::canonicalize(&hard_link_dest).expect("canonical dest");
            assert!(
                !is_case_only_same_file_move_alias(
                    "notes/alpha.nom",
                    "notes/Alpha.nom",
                    &canonical_source,
                    &canonical_dest,
                ),
                "coexisting hard link on case-sensitive Unix must remain occupied"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }
}
