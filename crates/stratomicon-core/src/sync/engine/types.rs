// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Public configuration/summary types, [`SyncCoreAccess`], [`SyncEngine`] state, internal cycle
//! runner models, and pure leaf helpers for `crate::sync::engine`.

use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};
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
use crate::revision::Revision;
use crate::services::ResolvedVaultFileHandle;
use crate::storage::files::FileStore;
use crate::sync::conflict::{ConflictKind, SyncConflictBuilder, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::handler::{
    AcknowledgedMeta, CleanupMode, DeletionResolution, ReconcileInput, ReconcileResult, SyncHandler,
};
use crate::sync::handlers_builtin::{
    reconcile_via_plugin_callback, BinaryAtomicHandler, PLUGIN_SYNC_HANDLER_PREFIX,
};
use crate::sync::nom_reconcile::NomSyncHandler;
use crate::sync::remote::{RemoteEtag, RemoteObject, RemoteObjectMeta, SyncRemote};
use crate::sync::resolution::format_bounded_conflict_copy_path;
use crate::sync::store::{
    compute_max_nom_live_timestamp, PersistentBaselineEntry, PersistentBaselineState,
    SyncLocalStore,
};
use crate::sync::xmp_merge::XmpTagMergeHandler;

/// Default upper bound on compare-and-swap (`If-Match` / `If-None-Match`) publish retry attempts.
pub const MAX_PUBLISH_RETRIES: usize = 5;

/// Stable handler identifier recorded on engine-level conflicts (moves, rollbacks, duplicate IDs).
pub const SYNC_ENGINE_HANDLER_ID: &str = "sync-engine";

/// Maximum deterministic suffix attempts when avoiding path collisions for secondary conflict copies.
pub(super) const MAX_EXTRA_FILE_COLLISION_ATTEMPTS: usize = 1_000;

/// Maximum cumulative remote payload bytes retained simultaneously in the per-cycle cache (`4 MiB`).
pub(super) const MAX_REMOTE_CACHE_BYTES: usize = 4 * 1024 * 1024;

/// Maximum number of remote objects retained simultaneously in the per-cycle cache.
pub(super) const MAX_REMOTE_CACHE_ENTRIES: usize = 64;

/// Maximum deterministic suffix attempts when allocating a temporary staging path for swaps.
pub(super) const MAX_SWAP_STAGING_ATTEMPTS: usize = 1_000;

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
    pub(super) config: SyncEngineConfig,
    pub(super) deletion_resolutions: BTreeMap<String, BTreeMap<String, DeletionResolution>>,
    pub(super) extension_handlers: BTreeMap<String, Arc<dyn SyncHandler>>,
    pub(super) nom_handler: NomSyncHandler,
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
        let mut extension_handlers: BTreeMap<String, Arc<dyn SyncHandler>> = BTreeMap::new();
        extension_handlers.insert("xmp".to_owned(), Arc::new(XmpTagMergeHandler::new()));
        Self {
            config,
            deletion_resolutions: BTreeMap::new(),
            extension_handlers,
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

    /// Returns `true` when `path` is excluded by vault path exclusions or an active plugin
    /// `sync_strategy ignore` rule.
    pub(super) fn is_path_ignored_by_core(&self, core: &CoreApi, path: &str) -> bool {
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

    /// Returns the effective bounded CAS publish retry count (minimum `1`).
    pub(super) const fn max_publish_attempts(&self) -> usize {
        if self.config.max_publish_retries == 0 {
            1
        } else {
            self.config.max_publish_retries
        }
    }

    /// Dispatches byte-based 3-way reconciliation to the appropriate [`SyncHandler`].
    pub(super) fn reconcile_bytes<A: SyncCoreAccess>(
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
}

impl Default for SyncEngine {
    fn default() -> Self {
        Self::new()
    }
}

/// Pending remote deletion for an anchored baseline entry whose remote object sits at a distinct path.
pub(super) struct AnchoredLocalDeleteOp {
    pub(super) base_entry: PersistentBaselineEntry,
    pub(super) base_path: String,
    pub(super) entity_id: Option<String>,
    pub(super) remote_source_path: String,
}

/// Pending local deletion/edit-delete reconciliation for an anchored baseline entry whose remote
/// copy at `resolved_remote_path` disappeared while the local entity remained at that synced path.
pub(super) struct AnchoredRemoteDeleteOp {
    pub(super) base_entry: PersistentBaselineEntry,
    pub(super) base_path: String,
    pub(super) entity_id: String,
    pub(super) local_path: String,
}

/// Cached remote object download alongside validated optional `.nom` AST.
pub(super) struct CachedRemoteObject {
    pub(super) object: RemoteObject,
    pub(super) parsed_nom: Result<Option<FileNode>, String>,
}

/// Parameters for finalizing local maps, baseline, and summary after a completed remote move.
pub(super) struct CompletedRemoteMove<'a> {
    pub(super) base_entry: &'a PersistentBaselineEntry,
    pub(super) base_path: &'a str,
    pub(super) committed_bytes: &'a [u8],
    pub(super) entity_id: &'a str,
    pub(super) final_etag: RemoteEtag,
    pub(super) remote_dest: &'a str,
    pub(super) source_reused_by_move: bool,
    pub(super) was_merged: bool,
}

/// Parameters for constructing a [`ConflictKind::CorruptRemoteFile`] report with explicit paths.
pub(super) struct CorruptRemoteReportParams<'a> {
    pub(super) detected_at: NomUtcTimestamp,
    pub(super) local_bytes: Option<&'a [u8]>,
    pub(super) local_path: Option<String>,
    pub(super) parse_error: &'a str,
    pub(super) relative_path: &'a str,
    pub(super) remote_bytes: &'a [u8],
    pub(super) remote_etag: &'a RemoteEtag,
    pub(super) remote_path: Option<String>,
}

/// Outcome of inspecting an existing remote object at a local move destination.
pub(super) enum ExistingRemoteDestCheck {
    ConflictRecorded,
    SameEntity(RemoteEtag, Vec<u8>),
    Vanished,
}

/// Outcome of lazily reading a tracked local file and verifying its revision matches the cycle snapshot.
pub(super) enum LazyLocalRead {
    ChangedOnDisk,
    Loaded(Vec<u8>),
    NotTracked,
}

/// Partitioned local `.nom` `<entity_id>` index separating unique owners from duplicate-ID copies.
pub(super) struct LocalEntityIndex {
    pub(super) duplicate_ids: BTreeMap<String, Vec<String>>,
    pub(super) unique_paths: BTreeMap<String, String>,
}

/// Classification of one baseline-tracked `.nom` entity's current local location.
pub(super) enum LocalEntityState {
    Deleted,
    Moved(String),
    Stayed,
}

/// Pending single-sided local entity move waiting for topological or cycle execution.
pub(super) struct LocalMoveOp {
    pub(super) base_entry: PersistentBaselineEntry,
    pub(super) base_path: String,
    pub(super) entity_id: String,
    pub(super) local_dest: String,
    pub(super) remote_source_path: String,
}

/// Lightweight metadata snapshot of one tracked vault file (bytes loaded lazily on demand).
pub(super) struct LocalTrackedMeta {
    pub(super) entity_directive: Option<String>,
    pub(super) entity_id: Option<String>,
    pub(super) handle: ResolvedVaultFileHandle,
    pub(super) revision: Revision,
}

/// Pre-extracted `.nom` baseline metadata passed directly into baseline persistence to avoid
/// re-parsing already parsed or reconciled `.nom` documents.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(super) struct NomBaselineMeta {
    pub(super) entity_id: Option<String>,
    pub(super) entity_modified: Option<NomUtcTimestamp>,
    pub(super) max_block_modified: Option<NomUtcTimestamp>,
}

impl NomBaselineMeta {
    /// Converts handler-computed [`AcknowledgedMeta`] into [`NomBaselineMeta`].
    #[must_use]
    pub(super) fn from_acknowledged_meta(meta: &AcknowledgedMeta) -> Self {
        Self {
            entity_id: meta.entity_id.clone(),
            entity_modified: meta.entity_modified,
            max_block_modified: meta.max_block_modified,
        }
    }

    /// Extracts [`NomBaselineMeta`] directly from an already parsed [`FileNode`].
    #[must_use]
    pub(super) fn from_file_node(file: &FileNode) -> Self {
        Self {
            entity_id: Some(file.entity.id.clone()),
            entity_modified: Some(file.entity.modified),
            max_block_modified: Some(compute_max_nom_live_timestamp(file)),
        }
    }
}

/// Pre-validated member of a local rename cycle (such as `a.nom <-> b.nom`).
pub(super) struct PreparedLocalCycleMove {
    pub(super) base_entry: PersistentBaselineEntry,
    pub(super) base_path: String,
    pub(super) dest_expected_etag: RemoteEtag,
    pub(super) entity_id: String,
    pub(super) final_bytes: Vec<u8>,
    pub(super) local_bytes: Vec<u8>,
    pub(super) local_dest: String,
    pub(super) local_revision: Revision,
    pub(super) merged_from_remote: bool,
    pub(super) remote_source_path: String,
}

/// Pre-validated member of a remote rename cycle (such as `a.nom <-> b.nom`).
pub(super) struct PreparedRemoteCycleMove {
    pub(super) base_entry: PersistentBaselineEntry,
    pub(super) base_path: String,
    pub(super) entity_id: String,
    pub(super) final_bytes: Vec<u8>,
    pub(super) local_revision: Revision,
    pub(super) merged_locally: bool,
    pub(super) needs_remote_put: bool,
    pub(super) remote_dest: String,
    pub(super) remote_etag: RemoteEtag,
}

/// Parameters for rebuilding a conflict report with explicit local/remote paths and side payloads.
pub(super) struct RebuiltConflictPaths<'a> {
    pub(super) base_bytes: Option<&'a [u8]>,
    pub(super) local_bytes: Option<&'a [u8]>,
    pub(super) local_path: Option<String>,
    pub(super) relative_path: &'a str,
    pub(super) remote_bytes: Option<&'a [u8]>,
    pub(super) remote_etag: Option<String>,
    pub(super) remote_path: Option<String>,
}

/// Borrowed inputs for [`SyncEngine::reconcile_bytes`].
#[derive(Clone, Copy)]
pub(super) struct ReconcileBytesParams<'a> {
    pub(super) baseline: Option<&'a [u8]>,
    pub(super) entity_id: Option<&'a str>,
    pub(super) local: &'a [u8],
    pub(super) relative_path: &'a str,
    pub(super) remote: &'a [u8],
}

/// Classification of one baseline-tracked `.nom` entity's current remote location.
pub(super) enum RemoteEntityState {
    Deleted,
    Moved(String),
    Stayed,
}

/// Pending single-sided remote entity move waiting for topological or cycle execution.
pub(super) struct RemoteMoveOp {
    pub(super) base_entry: PersistentBaselineEntry,
    pub(super) base_path: String,
    pub(super) entity_id: String,
    pub(super) remote_dest: String,
}

/// Deferred baseline transfer for an entity moved to the exact same path on both devices.
pub(super) struct SameDestTransfer {
    pub(super) base_entry: PersistentBaselineEntry,
    pub(super) base_path: String,
    pub(super) destination: String,
}

/// Locally staged secondary `KeepBoth` conflict copy written before overwriting remote primary.
pub(super) struct StagedExtraFile {
    pub(super) created_by_us: bool,
    pub(super) path: String,
}

/// Stateful per-cycle runner executing moves, pulls, pushes, merges, and CAS retries.
pub(super) struct SyncCycleRunner<'a, A: SyncCoreAccess> {
    pub(super) baseline_dirty: bool,
    pub(super) baseline_entity_ids: Option<HashSet<String>>,
    pub(super) baseline_state: &'a mut PersistentBaselineState,
    pub(super) bytes_downloaded: u64,
    pub(super) bytes_uploaded: u64,
    pub(super) cleanly_synced_paths: BTreeSet<String>,
    pub(super) conflict_limit_warned: bool,
    pub(super) core_access: &'a mut A,
    pub(super) duplicate_local_entity_ids: BTreeMap<String, Vec<String>>,
    pub(super) effective_generation: u64,
    pub(super) engine: &'a SyncEngine,
    pub(super) exclusions: Arc<PathExclusionSet>,
    pub(super) handled_paths: BTreeSet<String>,
    pub(super) local_entity_paths: BTreeMap<String, String>,
    pub(super) local_files: BTreeMap<String, LocalTrackedMeta>,
    pub(super) remote: &'a dyn SyncRemote,
    pub(super) remote_cache: BTreeMap<String, Arc<CachedRemoteObject>>,
    pub(super) remote_cache_bytes: usize,
    pub(super) remote_entity_ids: BTreeMap<String, Option<String>>,
    pub(super) remote_metas: BTreeMap<String, RemoteObjectMeta>,
    pub(super) remote_nom_probe_initialized: bool,
    pub(super) remote_path_by_entity_id: BTreeMap<String, String>,
    pub(super) retention_days: i64,
    pub(super) rollback_detected: bool,
    pub(super) summary: SyncCycleSummary,
    pub(super) sync_store: SyncLocalStore,
    pub(super) unprobed_remote_nom_paths: VecDeque<String>,
    pub(super) unresolved_rollback_paths: BTreeSet<String>,
    pub(super) vault_rollback_detected: bool,
}

/// Constructs a standardized [`ConflictKind::CorruptRemoteFile`] report preserving local state.
pub(super) fn build_corrupt_remote_report(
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
pub(super) fn build_corrupt_remote_report_with_paths(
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
/// [`crate::sync::handler::ExtraLocalFileWrite`] avoiding collisions with unrelated files.
pub(super) fn build_suffixed_extra_path(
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

/// Extracts one directed cycle (or singleton) starting from `start_key` out of `moves`.
pub(super) fn extract_move_cycle<T>(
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
pub(super) fn extract_nom_identity(path: &str, bytes: &[u8]) -> (Option<String>, Option<String>) {
    if !has_nom_extension(path) {
        return (None, None);
    }
    let Some(parsed) = parse_nom_bytes_opt(bytes) else {
        return (None, None);
    };
    (Some(parsed.entity.id), Some(parsed.entity.directive))
}

/// Normalizes a dotless lowercase extension key from a vault-relative file path.
pub(super) fn extract_normalized_extension(relative_path: &str) -> String {
    let file_name = extract_relative_file_name(relative_path);
    let (_, extension) = split_file_name_stem_extension(file_name);
    normalize_extension_key(extension)
}

/// Maps local `<entity_id>`s to their normalized vault-relative paths while isolating duplicate
/// local `<entity_id>` collisions so external copies are never misclassified as moves.
pub(super) fn index_local_entity_paths(
    local_files: &BTreeMap<String, LocalTrackedMeta>,
) -> LocalEntityIndex {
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
pub(super) fn is_case_only_same_file_move_alias(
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

/// Normalizes an extension token by stripping leading dots and converting to ASCII lowercase.
pub(super) fn normalize_extension_key(raw: &str) -> String {
    raw.trim().trim_start_matches('.').to_ascii_lowercase()
}

/// Validates downloaded remote `.nom` bytes against UTF-8, `NOM Base 1.0.0` parsing, and structural bounds.
pub(super) fn parse_and_validate_remote_nom(
    path: &str,
    bytes: &[u8],
) -> Result<Option<FileNode>, String> {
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
pub(super) fn parse_nom_bytes_opt(bytes: &[u8]) -> Option<FileNode> {
    std::str::from_utf8(bytes)
        .ok()
        .and_then(|source| parse_nom_base_str(source).ok())
}

/// Rebuilds an existing [`SyncConflictReport`] with updated local/remote paths and recomputed
/// deterministic `conflict_id`.
pub(super) fn rebuild_conflict_with_paths(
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
pub(super) fn resolve_baseline_entry_entity_id(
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
