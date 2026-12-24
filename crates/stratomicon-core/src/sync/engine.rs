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

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use stratomicon_library::nom_base::{parse_nom_base_str, validate_nom_base_in_memory, FileNode};
use stratomicon_library::{
    extract_relative_file_name, split_file_name_stem_extension, NomUtcTimestamp,
};
use stratomicon_plugin::{has_nom_extension, ConflictResolutionPolicy, PluginError, SyncStrategy};

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::logging::LogLevel;
use crate::revision::Revision;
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
use crate::sync::store::{PersistentBaselineEntry, PersistentBaselineState};

/// Default upper bound on compare-and-swap (`If-Match` / `If-None-Match`) publish retry attempts.
pub const MAX_PUBLISH_RETRIES: usize = 5;

/// Stable handler identifier recorded on engine-level conflicts (moves, rollbacks, duplicate IDs).
pub const SYNC_ENGINE_HANDLER_ID: &str = "sync-engine";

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
        let remote_list = remote.list_objects()?;
        let observed_generation = remote.sync_generation()?;
        let mut baseline_state = core.sync_store()?.load_baseline_state()?;

        let remote_metas: BTreeMap<String, RemoteObjectMeta> = remote_list
            .into_iter()
            .map(|meta| (meta.path.clone(), meta))
            .collect();
        let local_files = scan_local_vault_files(core)?;
        let local_entity_paths = index_local_entity_paths(&local_files);

        // Layer A (vault-wide sync_generation) + Layer B (per-file prior ETag ring) rollback check.
        let mut rollback_detected = observed_generation
            .is_some_and(|generation| generation < baseline_state.last_sync_generation);
        if !rollback_detected {
            for (path, entry) in &baseline_state.entries {
                if let Some(meta) = remote_metas.get(path) {
                    if entry.has_prior_etag(&meta.etag) {
                        rollback_detected = true;
                        break;
                    }
                }
            }
        }

        let effective_generation =
            observed_generation.unwrap_or(baseline_state.last_sync_generation);
        let mut cycle = SyncCycleRunner {
            baseline_state: &mut baseline_state,
            cleanly_synced_paths: BTreeSet::new(),
            conflict_payloads: BTreeMap::new(),
            core,
            effective_generation,
            engine: self,
            handled_paths: BTreeSet::new(),
            local_entity_paths,
            local_files,
            remote,
            remote_cache: BTreeMap::new(),
            remote_metas,
            rollback_detected,
            summary: SyncCycleSummary::default(),
        };

        cycle.reconcile_entity_moves()?;

        let candidate_paths: Vec<String> = cycle
            .local_files
            .keys()
            .chain(cycle.remote_metas.keys())
            .chain(cycle.baseline_state.entries.keys())
            .filter(|path| !cycle.handled_paths.contains(path.as_str()))
            .cloned()
            .collect::<BTreeSet<String>>()
            .into_iter()
            .collect();

        for path in candidate_paths {
            if cycle.should_ignore_path(&path) {
                continue;
            }
            cycle.sync_single_path(&path)?;
        }

        let finished_rollback = cycle.rollback_detected;
        let cleanly_synced = cycle.cleanly_synced_paths;
        let conflict_payloads = cycle.conflict_payloads;
        let summary = cycle.summary;

        let now_utc = core.now_utc();
        baseline_state.last_synced_at = Some(now_utc);
        if !finished_rollback {
            if let Some(post_generation) = remote.sync_generation()? {
                baseline_state.record_sync_generation(post_generation);
            }
        }
        core.sync_store()?.save_baseline_state(&baseline_state)?;

        persist_cycle_conflicts(core, &cleanly_synced, &summary, &conflict_payloads)?;
        record_cycle_summary_log(core, &summary);
        Ok(summary)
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
    fn reconcile_bytes(
        &self,
        core: &CoreApi,
        relative_path: &str,
        entity_id: Option<&str>,
        baseline: Option<&[u8]>,
        local: &[u8],
        remote: &[u8],
    ) -> Result<ReconcileResult, SyncError> {
        let resolutions = self.resolutions_for(relative_path, entity_id);
        let input = ReconcileInput {
            baseline,
            deletion_resolutions: &resolutions,
            local,
            mode: self.config.cleanup_mode,
            now_utc: core.now_utc().to_utc_seconds(),
            relative_path,
            remote,
            retention_days: core.config_document().tombstone_retention_days(),
        };

        if has_nom_extension(relative_path) {
            return self.nom_handler.reconcile(input);
        }

        let extension = extract_normalized_extension(relative_path);
        if let Some(handler) = self.extension_handlers.get(&extension) {
            return handler.reconcile(input);
        }

        let resolved = core.sync_rules_for_path(relative_path);
        if resolved.rules.on_conflict == ConflictResolutionPolicy::DelegatePlugin {
            if let Some(plugin_id) = resolved.plugin_id {
                let handler_id = format!("{PLUGIN_SYNC_HANDLER_PREFIX}{plugin_id}");
                return reconcile_via_plugin_callback(
                    &plugin_id,
                    &handler_id,
                    input,
                    |id, request| {
                        core.invoke_plugin_sync_hook(id, request)
                            .map_err(|error| match error {
                                CoreError::Plugin(plugin_error) => plugin_error,
                                other => PluginError::WasmExecutionFailed {
                                    reason: other.to_string(),
                                },
                            })
                    },
                );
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

/// Local snapshot of one tracked vault file read through `CoreApi` at cycle start.
struct LocalTrackedSnapshot {
    bytes: Vec<u8>,
    entity_id: Option<String>,
    revision: Revision,
}

/// Cached remote object download alongside validated optional `.nom` AST.
struct CachedRemoteObject {
    object: RemoteObject,
    parsed_nom: Result<Option<FileNode>, String>,
}

/// Captured lossless side byte payloads recorded alongside a conflict for durable blob storage.
struct CapturedConflictPayload {
    base: Option<Vec<u8>>,
    local: Option<Vec<u8>>,
    remote: Option<Vec<u8>>,
}

/// Stateful per-cycle runner executing moves, pulls, pushes, merges, and CAS retries.
struct SyncCycleRunner<'a> {
    baseline_state: &'a mut PersistentBaselineState,
    cleanly_synced_paths: BTreeSet<String>,
    conflict_payloads: BTreeMap<String, CapturedConflictPayload>,
    core: &'a mut CoreApi,
    effective_generation: u64,
    engine: &'a SyncEngine,
    handled_paths: BTreeSet<String>,
    local_entity_paths: BTreeMap<String, String>,
    local_files: BTreeMap<String, LocalTrackedSnapshot>,
    remote: &'a dyn SyncRemote,
    remote_cache: BTreeMap<String, CachedRemoteObject>,
    remote_metas: BTreeMap<String, RemoteObjectMeta>,
    rollback_detected: bool,
    summary: SyncCycleSummary,
}

impl SyncCycleRunner<'_> {
    /// Records an unresolved conflict report alongside its lossless base/local/remote byte payloads.
    fn record_conflict(
        &mut self,
        report: SyncConflictReport,
        base: Option<&[u8]>,
        local: Option<&[u8]>,
        remote: Option<&[u8]>,
    ) {
        self.conflict_payloads.insert(
            report.conflict_id.clone(),
            CapturedConflictPayload {
                base: base.map(ToOwned::to_owned),
                local: local.map(ToOwned::to_owned),
                remote: remote.map(ToOwned::to_owned),
            },
        );
        self.summary.conflicts.push(report);
    }

    /// Returns `true` when `path` is excluded by an active plugin `sync_strategy ignore` rule.
    fn should_ignore_path(&self, path: &str) -> bool {
        if has_nom_extension(path) {
            return false;
        }
        let extension = extract_normalized_extension(path);
        if self.engine.extension_handlers.contains_key(&extension) {
            return false;
        }
        self.core.sync_rules_for_path(path).rules.strategy == SyncStrategy::Ignore
    }

    /// Downloads and caches `path` from remote at most once unless `force_refresh` is set.
    fn fetch_remote(
        &mut self,
        path: &str,
        force_refresh: bool,
    ) -> Result<Option<&CachedRemoteObject>, SyncError> {
        if force_refresh || !self.remote_cache.contains_key(path) {
            let Some(object) = self.remote.get_object(path)? else {
                let _ = self.remote_cache.remove(path);
                return Ok(None);
            };
            let parsed_nom = parse_and_validate_remote_nom(path, &object.bytes);
            self.remote_cache
                .insert(path.to_owned(), CachedRemoteObject { object, parsed_nom });
        }
        Ok(self.remote_cache.get(path))
    }

    /// Writes `bytes` into the baseline blob store and records an updated baseline entry for `path`.
    fn save_baseline_entry(
        &mut self,
        path: &str,
        bytes: &[u8],
        remote_etag: RemoteEtag,
        previous_entry: Option<&PersistentBaselineEntry>,
    ) -> Result<(), SyncError> {
        let source_digest = self.core.sync_store()?.write_baseline_blob(bytes)?;
        let (entity_id, entity_modified, max_block_modified) = extract_nom_metadata(path, bytes);
        let synced_at = self.core.now_utc();
        let mut entry = PersistentBaselineEntry {
            byte_size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
            entity_id,
            entity_modified,
            max_block_modified,
            previous_remote_etags: Vec::new(),
            relative_path: path.to_owned(),
            remote_etag,
            source_digest,
            sync_generation: self.effective_generation,
            synced_at,
        };
        if let Some(previous) = previous_entry {
            entry.inherit_prior_etags(previous);
        }
        self.baseline_state.entries.insert(path.to_owned(), entry);
        Ok(())
    }

    /// Loads baseline bytes `B` for `entry` from `.stratomicon/sync/blobs/`.
    fn load_baseline_bytes(
        &self,
        entry: Option<&PersistentBaselineEntry>,
    ) -> Result<Option<Vec<u8>>, SyncError> {
        match entry {
            Some(base) => self.core.sync_store()?.read_baseline_bytes(base),
            None => Ok(None),
        }
    }

    /// Detects single-sided and concurrent moves/renames of baseline-tracked `.nom` entities.
    fn reconcile_entity_moves(&mut self) -> Result<(), SyncError> {
        if self.rollback_detected {
            return Ok(());
        }
        let tracked: Vec<(String, String, PersistentBaselineEntry)> = self
            .baseline_state
            .entries
            .iter()
            .filter_map(|(path, entry)| {
                entry
                    .entity_id
                    .as_ref()
                    .map(|entity_id| (path.clone(), entity_id.clone(), entry.clone()))
            })
            .collect();

        for (base_path, entity_id, base_entry) in tracked {
            if self.handled_paths.contains(&base_path) {
                continue;
            }
            let local_missing = !self.local_files.contains_key(&base_path);
            let remote_missing = !self.remote_metas.contains_key(&base_path);
            if !local_missing && !remote_missing {
                continue;
            }

            let local_moved_to = if local_missing {
                self.local_entity_paths
                    .get(&entity_id)
                    .filter(|dest| {
                        dest.as_str() != base_path.as_str()
                            && !self.baseline_state.entries.contains_key(dest.as_str())
                    })
                    .cloned()
            } else {
                None
            };
            let remote_moved_to = if remote_missing {
                self.find_remote_moved_path(&entity_id)?
            } else {
                None
            };

            match (local_moved_to, remote_moved_to) {
                (Some(local_dest), Some(remote_dest)) if local_dest != remote_dest => {
                    let base_bytes = self.load_baseline_bytes(Some(&base_entry))?;
                    let local_bytes = self
                        .local_files
                        .get(&local_dest)
                        .map(|snapshot| snapshot.bytes.clone());
                    let remote_dl = self.fetch_remote(&remote_dest, false)?;
                    let remote_bytes = remote_dl.map(|dl| dl.object.bytes.clone());
                    let remote_etag = remote_dl.map(|dl| dl.object.meta.etag.as_str().to_owned());
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: base_bytes.as_deref(),
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at: self.core.now_utc(),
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
                    );
                    self.handled_paths.insert(base_path);
                    self.handled_paths.insert(local_dest);
                    self.handled_paths.insert(remote_dest);
                }
                (Some(local_dest), Some(remote_dest)) if local_dest == remote_dest => {
                    // Both devices moved to the same destination; transfer baseline for 3-way merge.
                    let mut transferred = base_entry;
                    transferred.relative_path.clone_from(&local_dest);
                    self.baseline_state.entries.remove(&base_path);
                    self.baseline_state.entries.insert(local_dest, transferred);
                    self.handled_paths.insert(base_path);
                }
                (Some(local_dest), None) => {
                    self.handle_local_move(&base_path, &entity_id, &base_entry, &local_dest)?;
                }
                (None, Some(remote_dest)) => {
                    self.handle_remote_move(&base_path, &entity_id, &base_entry, &remote_dest)?;
                }
                _ => {}
            }
        }
        Ok(())
    }

    /// Searches newly-appearing remote `.nom` paths for a moved file carrying `entity_id`.
    fn find_remote_moved_path(&mut self, entity_id: &str) -> Result<Option<String>, SyncError> {
        let candidates: Vec<String> = self
            .remote_metas
            .keys()
            .filter(|path| {
                has_nom_extension(path)
                    && !self.baseline_state.entries.contains_key(path.as_str())
                    && !self.handled_paths.contains(path.as_str())
            })
            .cloned()
            .collect();
        for candidate in candidates {
            let matches = self
                .fetch_remote(&candidate, false)?
                .and_then(|dl| dl.parsed_nom.as_ref().ok())
                .and_then(Option::as_ref)
                .is_some_and(|node| node.entity.id == entity_id);
            if matches {
                return Ok(Some(candidate));
            }
        }
        Ok(None)
    }

    /// Propagates a single-sided local entity move (including move + concurrent remote content edit).
    fn handle_local_move(
        &mut self,
        base_path: &str,
        entity_id: &str,
        base_entry: &PersistentBaselineEntry,
        local_dest: &str,
    ) -> Result<(), SyncError> {
        let Some(remote_meta_at_base) = self.remote_metas.get(base_path).cloned() else {
            return Ok(());
        };
        let Some(local_bytes) = self
            .local_files
            .get(local_dest)
            .map(|snapshot| snapshot.bytes.clone())
        else {
            return Ok(());
        };
        let Some(local_revision) = self
            .local_files
            .get(local_dest)
            .map(|snapshot| snapshot.revision.clone())
        else {
            return Ok(());
        };

        if remote_meta_at_base.etag == base_entry.remote_etag {
            let new_etag =
                self.remote
                    .put_object(local_dest, &local_bytes, PutCondition::IfNoneMatch)?;
            self.remote
                .delete_object(base_path, &base_entry.remote_etag)?;
            self.baseline_state.entries.remove(base_path);
            self.save_baseline_entry(local_dest, &local_bytes, new_etag, Some(base_entry))?;
            self.summary.moved_remote.push(local_dest.to_owned());
            self.summary.pushed.push(local_dest.to_owned());
            self.summary.deleted_remote.push(base_path.to_owned());
            self.cleanly_synced_paths.insert(base_path.to_owned());
            self.cleanly_synced_paths.insert(local_dest.to_owned());
            self.handled_paths.insert(base_path.to_owned());
            self.handled_paths.insert(local_dest.to_owned());
            return Ok(());
        }

        // Remote edited the file at `base_path` while local moved it to `local_dest`.
        let now_utc = self.core.now_utc();
        let Some(remote_dl) = self.fetch_remote(base_path, false)? else {
            return Ok(());
        };
        let remote_bytes = remote_dl.object.bytes.clone();
        let remote_etag = remote_dl.object.meta.etag.clone();
        if let Err(parse_error) = &remote_dl.parsed_nom {
            let report = build_corrupt_remote_report(
                base_path,
                parse_error,
                Some(&local_bytes),
                &remote_bytes,
                &remote_etag,
                now_utc,
            );
            self.record_conflict(report, None, Some(&local_bytes), Some(&remote_bytes));
            self.handled_paths.insert(base_path.to_owned());
            self.handled_paths.insert(local_dest.to_owned());
            return Ok(());
        }

        let base_bytes = self.load_baseline_bytes(Some(base_entry))?;
        let outcome = self.engine.reconcile_bytes(
            self.core,
            local_dest,
            Some(entity_id),
            base_bytes.as_deref(),
            &local_bytes,
            &remote_bytes,
        )?;
        match outcome {
            ReconcileResult::Conflict(mut report) => {
                report.remote_etag = Some(remote_etag.as_str().to_owned());
                self.record_conflict(
                    *report,
                    base_bytes.as_deref(),
                    Some(&local_bytes),
                    Some(&remote_bytes),
                );
            }
            ReconcileResult::Merged { bytes, .. } => {
                if !verify_live_local_revision(self.core, local_dest, &local_revision)? {
                    self.summary.deferred_local_occ.push(local_dest.to_owned());
                    self.handled_paths.insert(base_path.to_owned());
                    self.handled_paths.insert(local_dest.to_owned());
                    return Ok(());
                }
                let new_etag =
                    self.remote
                        .put_object(local_dest, &bytes, PutCondition::IfNoneMatch)?;
                self.remote.delete_object(base_path, &remote_etag)?;
                if bytes != local_bytes {
                    match self
                        .core
                        .apply_sync_write(local_dest, &bytes, Some(&local_revision))
                    {
                        Ok(_) => {}
                        Err(CoreError::RevisionConflict { .. }) => {
                            self.summary.deferred_local_occ.push(local_dest.to_owned());
                            self.handled_paths.insert(base_path.to_owned());
                            self.handled_paths.insert(local_dest.to_owned());
                            return Ok(());
                        }
                        Err(error) => return Err(SyncError::Core(error)),
                    }
                }
                self.baseline_state.entries.remove(base_path);
                self.save_baseline_entry(local_dest, &bytes, new_etag, Some(base_entry))?;
                self.summary.moved_remote.push(local_dest.to_owned());
                self.summary.merged.push(local_dest.to_owned());
                self.summary.deleted_remote.push(base_path.to_owned());
                self.cleanly_synced_paths.insert(base_path.to_owned());
                self.cleanly_synced_paths.insert(local_dest.to_owned());
            }
        }
        self.handled_paths.insert(base_path.to_owned());
        self.handled_paths.insert(local_dest.to_owned());
        Ok(())
    }

    /// Applies a single-sided remote entity move locally (including move + concurrent local edit).
    fn handle_remote_move(
        &mut self,
        base_path: &str,
        entity_id: &str,
        base_entry: &PersistentBaselineEntry,
        remote_dest: &str,
    ) -> Result<(), SyncError> {
        let Some(local_bytes) = self
            .local_files
            .get(base_path)
            .map(|snapshot| snapshot.bytes.clone())
        else {
            return Ok(());
        };
        let Some(local_revision) = self
            .local_files
            .get(base_path)
            .map(|snapshot| snapshot.revision.clone())
        else {
            return Ok(());
        };
        let now_utc = self.core.now_utc();
        let Some(remote_dl) = self.fetch_remote(remote_dest, false)? else {
            return Ok(());
        };
        let remote_bytes = remote_dl.object.bytes.clone();
        let remote_etag = remote_dl.object.meta.etag.clone();
        if let Err(parse_error) = &remote_dl.parsed_nom {
            let report = build_corrupt_remote_report(
                remote_dest,
                parse_error,
                Some(&local_bytes),
                &remote_bytes,
                &remote_etag,
                now_utc,
            );
            self.record_conflict(report, None, Some(&local_bytes), Some(&remote_bytes));
            self.handled_paths.insert(base_path.to_owned());
            self.handled_paths.insert(remote_dest.to_owned());
            return Ok(());
        }

        if local_revision == base_entry.source_digest {
            // Local file is unchanged since baseline: move via MutationCoordinator then update if needed.
            let moved = match self.core.apply_sync_move_entity(
                entity_id,
                remote_dest,
                Some(&local_revision),
            ) {
                Ok(detail) => detail,
                Err(CoreError::RevisionConflict { .. } | CoreError::TargetPathExists) => {
                    self.summary.deferred_local_occ.push(base_path.to_owned());
                    self.handled_paths.insert(base_path.to_owned());
                    self.handled_paths.insert(remote_dest.to_owned());
                    return Ok(());
                }
                Err(error) => return Err(SyncError::Core(error)),
            };
            if moved.raw_nom.as_bytes() != remote_bytes.as_slice() {
                let moved_rev = Revision::from_bytes(moved.raw_nom.as_bytes());
                match self
                    .core
                    .apply_sync_write(remote_dest, &remote_bytes, Some(&moved_rev))
                {
                    Ok(_) => {}
                    Err(CoreError::RevisionConflict { .. }) => {
                        self.summary.deferred_local_occ.push(remote_dest.to_owned());
                        self.handled_paths.insert(base_path.to_owned());
                        self.handled_paths.insert(remote_dest.to_owned());
                        return Ok(());
                    }
                    Err(error) => return Err(SyncError::Core(error)),
                }
            }
            self.local_entity_paths
                .insert(entity_id.to_owned(), remote_dest.to_owned());
            self.baseline_state.entries.remove(base_path);
            self.save_baseline_entry(remote_dest, &remote_bytes, remote_etag, Some(base_entry))?;
            self.summary.moved_local.push(remote_dest.to_owned());
            self.summary.pulled.push(remote_dest.to_owned());
            self.cleanly_synced_paths.insert(base_path.to_owned());
            self.cleanly_synced_paths.insert(remote_dest.to_owned());
            self.handled_paths.insert(base_path.to_owned());
            self.handled_paths.insert(remote_dest.to_owned());
            return Ok(());
        }

        // Local edited at `base_path` while remote moved to `remote_dest`.
        let base_bytes = self.load_baseline_bytes(Some(base_entry))?;
        let max_attempts = self.engine.max_publish_attempts();
        let mut current_remote_bytes = remote_bytes;
        let mut current_remote_etag = remote_etag;
        for attempt in 1..=max_attempts {
            if attempt > 1 {
                let retry_now = self.core.now_utc();
                let Some(refreshed) = self.fetch_remote(remote_dest, true)? else {
                    break;
                };
                if let Err(parse_error) = &refreshed.parsed_nom {
                    let corrupt_remote_bytes = refreshed.object.bytes.clone();
                    let report = build_corrupt_remote_report(
                        remote_dest,
                        parse_error,
                        Some(&local_bytes),
                        &corrupt_remote_bytes,
                        &refreshed.object.meta.etag,
                        retry_now,
                    );
                    self.record_conflict(
                        report,
                        None,
                        Some(&local_bytes),
                        Some(&corrupt_remote_bytes),
                    );
                    break;
                }
                current_remote_bytes.clone_from(&refreshed.object.bytes);
                current_remote_etag = refreshed.object.meta.etag.clone();
            }

            let outcome = self.engine.reconcile_bytes(
                self.core,
                remote_dest,
                Some(entity_id),
                base_bytes.as_deref(),
                &local_bytes,
                &current_remote_bytes,
            )?;
            match outcome {
                ReconcileResult::Conflict(mut report) => {
                    report.remote_etag = Some(current_remote_etag.as_str().to_owned());
                    self.record_conflict(
                        *report,
                        base_bytes.as_deref(),
                        Some(&local_bytes),
                        Some(&current_remote_bytes),
                    );
                    break;
                }
                ReconcileResult::Merged { bytes, .. } => {
                    if !verify_live_local_revision(self.core, base_path, &local_revision)? {
                        self.summary.deferred_local_occ.push(base_path.to_owned());
                        break;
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

                    let moved = match self.core.apply_sync_move_entity(
                        entity_id,
                        remote_dest,
                        Some(&local_revision),
                    ) {
                        Ok(detail) => detail,
                        Err(CoreError::RevisionConflict { .. } | CoreError::TargetPathExists) => {
                            self.summary.deferred_local_occ.push(base_path.to_owned());
                            break;
                        }
                        Err(error) => return Err(SyncError::Core(error)),
                    };
                    let moved_rev = Revision::from_bytes(moved.raw_nom.as_bytes());
                    if moved.raw_nom.as_bytes() != bytes.as_slice() {
                        match self
                            .core
                            .apply_sync_write(remote_dest, &bytes, Some(&moved_rev))
                        {
                            Ok(_) => {}
                            Err(CoreError::RevisionConflict { .. }) => {
                                self.summary.deferred_local_occ.push(remote_dest.to_owned());
                                break;
                            }
                            Err(error) => return Err(SyncError::Core(error)),
                        }
                    }
                    self.local_entity_paths
                        .insert(entity_id.to_owned(), remote_dest.to_owned());
                    self.baseline_state.entries.remove(base_path);
                    self.save_baseline_entry(remote_dest, &bytes, final_etag, Some(base_entry))?;
                    self.summary.moved_local.push(remote_dest.to_owned());
                    self.summary.merged.push(remote_dest.to_owned());
                    self.cleanly_synced_paths.insert(base_path.to_owned());
                    self.cleanly_synced_paths.insert(remote_dest.to_owned());
                    break;
                }
            }
        }
        self.handled_paths.insert(base_path.to_owned());
        self.handled_paths.insert(remote_dest.to_owned());
        Ok(())
    }

    /// Reconciles one vault-relative `path` across local state, remote metadata, and baseline.
    fn sync_single_path(&mut self, path: &str) -> Result<(), SyncError> {
        let baseline = self.baseline_state.entries.get(path).cloned();
        let remote_meta = self.remote_metas.get(path).cloned();
        let has_local = self.local_files.contains_key(path);

        if self.rollback_detected {
            if let Some(ref base) = baseline {
                let observed_etag = remote_meta.as_ref().map(|meta| meta.etag.clone());
                if observed_etag.as_ref() != Some(&base.remote_etag) {
                    let base_bytes = self.load_baseline_bytes(Some(base))?;
                    let local_bytes = self.local_files.get(path).map(|s| s.bytes.clone());
                    let remote_bytes = if remote_meta.is_some() {
                        self.fetch_remote(path, false)?
                            .map(|dl| dl.object.bytes.clone())
                    } else {
                        None
                    };
                    let detail = if observed_etag.is_none() {
                        "Remote sync generation rolled back and this post-backup file is missing remotely; local file preserved."
                    } else {
                        "Remote sync generation rolled back to an older snapshot; newer local file preserved."
                    };
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: base_bytes.as_deref(),
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at: self.core.now_utc(),
                        detail,
                        entity_id: base.entity_id.clone(),
                        handler_id: SYNC_ENGINE_HANDLER_ID,
                        kind: ConflictKind::SyncGenerationRollback,
                        local_bytes: local_bytes.as_deref(),
                        local_path: None,
                        relative_path: path,
                        remote_bytes: remote_bytes.as_deref(),
                        remote_etag: observed_etag.map(|etag| etag.as_str().to_owned()),
                        remote_path: None,
                    });
                    self.record_conflict(
                        report,
                        base_bytes.as_deref(),
                        local_bytes.as_deref(),
                        remote_bytes.as_deref(),
                    );
                    return Ok(());
                }
            }
        }

        match (has_local, remote_meta, baseline) {
            (true, None, None) => self.push_new_local_file(path),
            (true, None, Some(base)) => self.handle_remote_deleted_file(path, &base),
            (false, Some(_), None) => self.pull_new_remote_file(path),
            (false, Some(meta), Some(base)) => self.handle_local_deleted_file(path, &meta, &base),
            (true, Some(meta), base) => self.sync_both_present(path, &meta, base.as_ref()),
            (false, None, Some(_)) => {
                self.baseline_state.entries.remove(path);
                self.cleanly_synced_paths.insert(path.to_owned());
                Ok(())
            }
            (false, None, None) => Ok(()),
        }
    }

    /// Pushes a brand-new local file with `IfNoneMatch`, falling into CAS retry if remote appeared concurrently.
    fn push_new_local_file(&mut self, path: &str) -> Result<(), SyncError> {
        let Some(local_bytes) = self.local_files.get(path).map(|s| s.bytes.clone()) else {
            return Ok(());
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
            match self
                .core
                .apply_sync_delete_file(path, Some(&base.source_digest))
            {
                Ok(()) => {
                    self.baseline_state.entries.remove(path);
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
        let local_bytes = self.local_files.get(path).map(|s| s.bytes.clone());
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: base_bytes.as_deref(),
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at: self.core.now_utc(),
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
        self.record_conflict(report, base_bytes.as_deref(), local_bytes.as_deref(), None);
        Ok(())
    }

    /// Pulls a brand-new remote file via `MutationCoordinator::apply_sync_write` with corruption and duplicate-ID gates.
    fn pull_new_remote_file(&mut self, path: &str) -> Result<(), SyncError> {
        let now_utc = self.core.now_utc();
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
                self.record_conflict(report, None, None, Some(&remote_bytes));
                return Ok(());
            }
        };

        if let Some(ref entity_id) = remote_entity_id {
            if let Some(existing_local_path) = self.local_entity_paths.get(entity_id).cloned() {
                if existing_local_path != path {
                    let local_bytes = self
                        .local_files
                        .get(&existing_local_path)
                        .map(|s| s.bytes.clone());
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: None,
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at: self.core.now_utc(),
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
                    self.record_conflict(report, None, local_bytes.as_deref(), Some(&remote_bytes));
                    return Ok(());
                }
            }
        }

        match self.core.apply_sync_write(path, &remote_bytes, None) {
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
                let report = SyncConflictReport::build(SyncConflictBuilder {
                    base_bytes: None,
                    block_ids: Vec::new(),
                    conflict_copy_path: None,
                    detected_at: self.core.now_utc(),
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
                self.record_conflict(report, None, None, Some(&remote_bytes));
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
                    self.baseline_state.entries.remove(path);
                    self.summary.deleted_remote.push(path.to_owned());
                    self.cleanly_synced_paths.insert(path.to_owned());
                    return Ok(());
                }
                Err(RemoteError::PreconditionFailed { .. }) => {}
                Err(error) => return Err(SyncError::Remote(error)),
            }
        }

        let base_bytes = self.load_baseline_bytes(Some(base))?;
        let remote_bytes = self
            .fetch_remote(path, false)?
            .map(|dl| dl.object.bytes.clone());
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: base_bytes.as_deref(),
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at: self.core.now_utc(),
            detail: "File was deleted locally and modified remotely.",
            entity_id: base.entity_id.clone(),
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::FileEditDeleteConflict,
            local_bytes: None,
            local_path: None,
            relative_path: path,
            remote_bytes: remote_bytes.as_deref(),
            remote_etag: Some(remote_meta.etag.as_str().to_owned()),
            remote_path: None,
        });
        self.record_conflict(report, base_bytes.as_deref(), None, remote_bytes.as_deref());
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
            self.summary.unchanged.push(path.to_owned());
            self.cleanly_synced_paths.insert(path.to_owned());
            return Ok(());
        }

        if local_changed && !remote_changed {
            if let Some(base) = baseline {
                let Some(local_bytes) = self.local_files.get(path).map(|s| s.bytes.clone()) else {
                    return Ok(());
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
        let Some(local_bytes) = self.local_files.get(path).map(|s| s.bytes.clone()) else {
            return Ok(());
        };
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
            let report = build_corrupt_remote_report(
                path,
                parse_error,
                Some(&local_bytes),
                &remote_bytes,
                &remote_etag,
                self.core.now_utc(),
            );
            self.record_conflict(report, None, Some(&local_bytes), Some(&remote_bytes));
            return Ok(());
        }

        // Layer B/C rollback check before overwriting local disk.
        if is_nom_timestamp_rollback(base, remote_parsed.as_ref().ok().and_then(Option::as_ref)) {
            self.rollback_detected = true;
            let base_bytes = self.load_baseline_bytes(Some(base))?;
            let report = SyncConflictReport::build(SyncConflictBuilder {
                base_bytes: base_bytes.as_deref(),
                block_ids: Vec::new(),
                conflict_copy_path: None,
                detected_at: self.core.now_utc(),
                detail: "Remote revision timestamp regressed below local baseline; local file preserved.",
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
            );
            return Ok(());
        }

        // Entity identity gate when remote replaced path with a different entity ID.
        if let Ok(Some(ref remote_file)) = remote_parsed {
            if let Some(ref base_id) = base.entity_id {
                if &remote_file.entity.id != base_id {
                    let base_bytes = self.load_baseline_bytes(Some(base))?;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: base_bytes.as_deref(),
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at: self.core.now_utc(),
                        detail: "Remote file at this path declares a different entity identifier.",
                        entity_id: Some(base_id.clone()),
                        handler_id: SYNC_ENGINE_HANDLER_ID,
                        kind: ConflictKind::EntityMismatch,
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
                    );
                    return Ok(());
                }
            }
        }

        if local_bytes == remote_bytes {
            self.save_baseline_entry(path, &remote_bytes, remote_etag, Some(base))?;
            self.summary.unchanged.push(path.to_owned());
            self.cleanly_synced_paths.insert(path.to_owned());
            return Ok(());
        }

        match self
            .core
            .apply_sync_write(path, &remote_bytes, Some(&local_revision))
        {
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
        let Some(local_bytes) = self.local_files.get(path).map(|s| s.bytes.clone()) else {
            return Ok(());
        };
        let Some(local_revision) = self.local_files.get(path).map(|s| s.revision.clone()) else {
            return Ok(());
        };
        let local_entity_id = self.local_files.get(path).and_then(|s| s.entity_id.clone());
        let base_bytes = self.load_baseline_bytes(baseline)?;
        let max_attempts = self.engine.max_publish_attempts();

        for attempt in initial_attempt..=max_attempts {
            let force_refresh = attempt > 1;
            let Some(remote_dl) = self.fetch_remote(path, force_refresh)? else {
                // Remote object vanished mid-retry.
                if baseline.is_some() {
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: base_bytes.as_deref(),
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at: self.core.now_utc(),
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
                    self.record_conflict(report, base_bytes.as_deref(), Some(&local_bytes), None);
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
                let ts_rolled_back = is_nom_timestamp_rollback(
                    base,
                    remote_parsed.as_ref().ok().and_then(Option::as_ref),
                );
                if etag_rolled_back || ts_rolled_back {
                    self.rollback_detected = true;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: base_bytes.as_deref(),
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at: self.core.now_utc(),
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
                    );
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
                let report = build_corrupt_remote_report(
                    path,
                    parse_error,
                    Some(&local_bytes),
                    &remote_bytes,
                    &remote_etag,
                    self.core.now_utc(),
                );
                self.record_conflict(report, None, Some(&local_bytes), Some(&remote_bytes));
                return Ok(());
            }

            let outcome = self.engine.reconcile_bytes(
                self.core,
                path,
                local_entity_id.as_deref(),
                base_bytes.as_deref(),
                &local_bytes,
                &remote_bytes,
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
                    );
                    return Ok(());
                }
                ReconcileResult::Merged {
                    acknowledged_meta,
                    bytes: merged_bytes,
                } => {
                    // Check live local revision BEFORE remote upload to avoid publishing stale merges.
                    if !verify_live_local_revision(self.core, path, &local_revision)? {
                        self.summary.deferred_local_occ.push(path.to_owned());
                        return Ok(());
                    }

                    if let Some(extra) = acknowledged_meta.extra_local_write.as_ref() {
                        self.persist_and_publish_extra_file(extra)?;
                    }

                    let final_etag = if merged_bytes == remote_bytes {
                        remote_etag
                    } else {
                        match self.remote.put_object(
                            path,
                            &merged_bytes,
                            PutCondition::IfMatch(remote_etag),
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
                                    relative_path: path.to_owned(),
                                });
                            }
                            Err(error) => return Err(SyncError::Remote(error)),
                        }
                    };

                    if merged_bytes != local_bytes {
                        match self
                            .core
                            .apply_sync_write(path, &merged_bytes, Some(&local_revision))
                        {
                            Ok(_) => {}
                            Err(CoreError::RevisionConflict { .. }) => {
                                self.summary.deferred_local_occ.push(path.to_owned());
                                return Ok(());
                            }
                            Err(error) => return Err(SyncError::Core(error)),
                        }
                    } else if !verify_live_local_revision(self.core, path, &local_revision)? {
                        self.summary.deferred_local_occ.push(path.to_owned());
                        return Ok(());
                    }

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

    /// Writes a deterministic secondary file (such as a `keep_both` binary conflict copy) through
    /// `MutationCoordinator` and publishes it idempotently to remote.
    fn persist_and_publish_extra_file(
        &mut self,
        extra: &ExtraLocalFileWrite,
    ) -> Result<(), SyncError> {
        let already_identical_local = self
            .core
            .resolve_vault_file_handle(&extra.relative_path)
            .and_then(|handle| handle.read_bounded_bytes())
            .is_ok_and(|existing| existing == extra.bytes);
        if !already_identical_local {
            match self
                .core
                .apply_sync_write(&extra.relative_path, &extra.bytes, None)
            {
                Ok(_) | Err(CoreError::TargetPathExists | CoreError::RevisionConflict { .. }) => {}
                Err(error) => return Err(SyncError::Core(error)),
            }
        }

        let remote_etag = match self.remote.put_object(
            &extra.relative_path,
            &extra.bytes,
            PutCondition::IfNoneMatch,
        ) {
            Ok(etag) => Some(etag),
            Err(RemoteError::PreconditionFailed { .. }) => self
                .remote
                .get_object(&extra.relative_path)?
                .map(|obj| obj.meta.etag),
            Err(error) => return Err(SyncError::Remote(error)),
        };
        if let Some(etag) = remote_etag {
            self.save_baseline_entry(&extra.relative_path, &extra.bytes, etag, None)?;
        }
        self.handled_paths.insert(extra.relative_path.clone());
        Ok(())
    }
}

/// Persists unresolved conflicts from `summary` alongside their lossless content-addressed side
/// blobs while automatically pruning conflicts for paths cleanly synchronized in this cycle,
/// emitting [`crate::CoreEvent::SyncConflictsChanged`] on change.
fn persist_cycle_conflicts(
    core: &mut CoreApi,
    cleanly_synced_paths: &BTreeSet<String>,
    summary: &SyncCycleSummary,
    conflict_payloads: &BTreeMap<String, CapturedConflictPayload>,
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
        if let Some(payload) = conflict_payloads.get(&report.conflict_id) {
            core.sync_store()?.write_conflict_blobs(
                payload.base.as_deref(),
                payload.local.as_deref(),
                payload.remote.as_deref(),
            )?;
        }
        next.insert(report.conflict_id.clone(), report.clone());
    }

    if next != previous {
        core.sync_store()?.save_conflict_map(&next)?;
        let conflict_ids: Vec<String> = next.keys().cloned().collect();
        core.emit_sync_conflicts_changed(conflict_ids);
    }
    Ok(())
}

/// Records a structured `LogSubsystem::Sync` summary line for the completed synchronization cycle.
fn record_cycle_summary_log(core: &mut CoreApi, summary: &SyncCycleSummary) {
    let mut fields = BTreeMap::new();
    fields.insert("pushed".to_owned(), summary.pushed.len().to_string());
    fields.insert("pulled".to_owned(), summary.pulled.len().to_string());
    fields.insert("merged".to_owned(), summary.merged.len().to_string());
    fields.insert("conflicts".to_owned(), summary.conflicts.len().to_string());
    fields.insert(
        "deferred_occ".to_owned(),
        summary.deferred_local_occ.len().to_string(),
    );
    let level = if summary.conflicts.is_empty() {
        LogLevel::Info
    } else {
        LogLevel::Warn
    };
    core.record_sync_log(level, "sync.cycle.complete", None, &fields);
}

/// Scans all non-hidden regular files in the active vault strictly through `CoreApi`.
fn scan_local_vault_files(
    core: &CoreApi,
) -> Result<BTreeMap<String, LocalTrackedSnapshot>, SyncError> {
    let listed = core.list_vault_files()?;
    let mut snapshots = BTreeMap::new();
    for entry in listed {
        let bytes = core
            .resolve_vault_file_handle(&entry.relative_path)?
            .read_bounded_bytes()?;
        let revision = Revision::from_bytes(&bytes);
        let (entity_id, _, _) = extract_nom_metadata(&entry.relative_path, &bytes);
        snapshots.insert(
            entry.relative_path,
            LocalTrackedSnapshot {
                bytes,
                entity_id,
                revision,
            },
        );
    }
    Ok(snapshots)
}

/// Maps local `<entity_id>` to its normalized vault-relative path.
fn index_local_entity_paths(
    local_files: &BTreeMap<String, LocalTrackedSnapshot>,
) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for (path, snapshot) in local_files {
        if let Some(ref entity_id) = snapshot.entity_id {
            map.insert(entity_id.clone(), path.clone());
        }
    }
    map
}

/// Checks whether the live on-disk file at `relative_path` still matches `expected_revision`.
fn verify_live_local_revision(
    core: &CoreApi,
    relative_path: &str,
    expected_revision: &Revision,
) -> Result<bool, SyncError> {
    match core.resolve_vault_file_handle(relative_path) {
        Ok(handle) => {
            let live_bytes = handle.read_bounded_bytes()?;
            Ok(&Revision::from_bytes(&live_bytes) == expected_revision)
        }
        Err(CoreError::FileNotFound) => Ok(false),
        Err(error) => Err(SyncError::Core(error)),
    }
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

/// Computes the highest UTC revision timestamp present in `file` (entity, live blocks, tombstones).
fn compute_max_nom_timestamp(file: &FileNode) -> NomUtcTimestamp {
    let mut highest = file.entity.modified;
    for block in &file.entity.blocks {
        if let Some(modified) = block.modified {
            if modified > highest {
                highest = modified;
            }
        }
    }
    for tombstone in &file.deleted {
        if tombstone.deleted_at > highest {
            highest = tombstone.deleted_at;
        }
    }
    highest
}

/// Returns `true` when `remote_file` carries the same `<entity_id>` as `base` yet its monotonic
/// `.nom` revision timestamp regressed below the last confirmed baseline.
fn is_nom_timestamp_rollback(
    base: &PersistentBaselineEntry,
    remote_file: Option<&FileNode>,
) -> bool {
    let Some(remote) = remote_file else {
        return false;
    };
    if base.entity_id.as_deref() != Some(remote.entity.id.as_str()) {
        return false;
    }
    if let Some(base_entity_mod) = base.entity_modified {
        if remote.entity.modified < base_entity_mod {
            return true;
        }
    }
    if let Some(base_max_mod) = base.max_block_modified {
        if compute_max_nom_timestamp(remote) < base_max_mod {
            return true;
        }
    }
    false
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
    SyncConflictReport::build(SyncConflictBuilder {
        base_bytes: None,
        block_ids: Vec::new(),
        conflict_copy_path: None,
        detected_at,
        detail: parse_error,
        entity_id: None,
        handler_id: SYNC_ENGINE_HANDLER_ID,
        kind: ConflictKind::CorruptRemoteFile,
        local_bytes,
        local_path: None,
        relative_path,
        remote_bytes: Some(remote_bytes),
        remote_etag: Some(remote_etag.as_str().to_owned()),
        remote_path: None,
    })
}

/// Normalizes a dotless lowercase extension key from a vault-relative file path.
fn extract_normalized_extension(relative_path: &str) -> String {
    let file_name = extract_relative_file_name(relative_path);
    let (_, extension) = split_file_name_stem_extension(file_name);
    normalize_extension_key(extension)
}

/// Normalizes an extension token by stripping leading dots and converting to ASCII lowercase.
fn normalize_extension_key(raw: &str) -> String {
    raw.trim().trim_start_matches('.').to_ascii_lowercase()
}
