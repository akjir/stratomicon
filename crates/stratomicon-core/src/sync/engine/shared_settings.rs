// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Phase 0 multi-file shared vault settings synchronization (`STRAT-CONFIG-015`):
//! - `.stratomicon/settings.nom` (essential global vault settings)
//! - `.stratomicon/settings/plugins/<plugin_id>.nom` (isolated per-plugin synced settings)
//!
//! Executes before Phase 1 vault content synchronization so freshly synchronized
//! `core.excluded_paths` and `sync.tombstone_retention_days` govern the same sync cycle.
//! Routes exclusively through [`crate::settings`] (bypassing `SQLite` indexing, `HistoryStore`,
//! `core.excluded_paths`, and entity move planning), reconciles concurrent edits with
//! [`SettingsBlockMerger`] (`NOM-SYNC-017`), and strips disallowed privilege scopes and foreign
//! plugin blocks on every inbound payload.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::{parse_nom_base_str, FileNode, NomBaseErrorCode};

use crate::error::CoreError;
use crate::logging::LogLevel;
use crate::revision::Revision;
use crate::settings::{
    SettingsBlockMerger, StoredNomSettings, VaultSharedFileTarget, MAX_SETTINGS_SCOPES,
};
use crate::sync::conflict::{ConflictKind, SyncConflictBuilder, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::handler::{ReconcileInput, ReconcileResult};
use crate::sync::remote::{
    is_allowed_shared_settings_remote_path, shared_settings_plugin_id_from_remote_path,
    PutCondition, RemoteError, RemoteEtag, RemoteObject, RemoteObjectMeta, SyncRemote,
    SHARED_VAULT_SETTINGS_REMOTE_PATH,
};
use crate::sync::store::{
    extract_nom_baseline_metadata, PersistentBaselineEntry, PersistentBaselineState,
    SyncLocalStore, MAX_STORED_SYNC_CONFLICTS,
};

use super::rollback::{
    is_nom_timestamp_rollback_with_baseline_bytes, record_corrupt_remote_nom_log,
    record_rollback_detected_log,
};
use super::types::{
    SyncCoreAccess, SyncEngine, MAX_REMOTE_CACHE_BYTES, MAX_REMOTE_CACHE_ENTRIES,
    SYNC_ENGINE_HANDLER_ID,
};

/// Result produced by Phase 0 multi-file shared settings sync before Phase 1 content sync begins.
#[derive(Default)]
pub(super) struct Phase0Outcome {
    /// True when `baseline_state` was modified during Phase 0.
    pub(super) baseline_dirty: bool,
    /// Cumulative remote payload bytes downloaded during Phase 0.
    pub(super) bytes_downloaded: u64,
    /// Cumulative remote payload bytes uploaded during Phase 0.
    pub(super) bytes_uploaded: u64,
    /// Allowlisted shared settings paths that synchronized cleanly and may clear prior conflicts.
    pub(super) cleanly_synced: BTreeSet<String>,
    /// True once a `sync.conflict.limit_dropped` warning has been emitted in Phase 0.
    pub(super) conflict_limit_warned: bool,
    /// Unresolved conflicts recorded during Phase 0 (with blobs already streamed to store).
    pub(super) conflicts: Vec<SyncConflictReport>,
    /// Allowlisted shared settings paths deferred due to concurrent local OCC edits.
    pub(super) deferred_occ: Vec<String>,
    /// Shared settings paths deleted on remote via CAS to match an unconflicted local deletion.
    pub(super) deleted_remote: Vec<String>,
    /// All shared settings paths handled in Phase 0 so Phase 1 never re-processes them.
    pub(super) handled_paths: BTreeSet<String>,
    /// Shared settings paths reconciled and merged across local and remote.
    pub(super) merged: Vec<String>,
    /// Shared settings paths pulled from remote to local.
    pub(super) pulled: Vec<String>,
    /// Shared settings paths pushed from local to remote.
    pub(super) pushed: Vec<String>,
    /// True when Phase 0 detected Layer A/B/C rollback on any shared settings file.
    pub(super) rollback_detected: bool,
    /// Shared settings paths already identical across local and remote.
    pub(super) unchanged: Vec<String>,
}

/// Parameters passed into [`sync_shared_vault_settings_phase0`].
pub(super) struct Phase0Context<'a, A: SyncCoreAccess> {
    pub(super) baseline_state: &'a mut PersistentBaselineState,
    pub(super) core_access: &'a mut A,
    pub(super) effective_generation: u64,
    pub(super) engine: &'a SyncEngine,
    pub(super) remote: &'a dyn SyncRemote,
    pub(super) retention_days: i64,
    pub(super) sync_store: &'a SyncLocalStore,
    pub(super) unresolved_rollback_paths: &'a BTreeSet<String>,
    pub(super) vault_rollback_detected: bool,
}

/// Live disk inspection result for one local `vault_shared` file.
enum LiveLocalShared {
    Absent,
    Corrupt,
    Valid(Vec<u8>),
}

/// Bundled parameters for [`reconcile_shared_with_cas_retry`].
struct SharedCasRetryRequest<'a> {
    baseline: Option<&'a PersistentBaselineEntry>,
    local_bytes: &'a [u8],
    prefetched_remote: Option<RemoteObject>,
    remote_path: &'a str,
    start_attempt: usize,
    treat_local_identical_as_push: bool,
}

/// Runs Phase 0 synchronization across `.stratomicon/settings.nom` and all allowlisted
/// `.stratomicon/settings/plugins/<plugin_id>.nom` files before Phase 1 vault sync, updating
/// `outcome` incrementally so partial-cycle progress can be persisted if a later file fails.
pub(super) fn sync_shared_vault_settings_phase0<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
) -> Result<(), SyncError> {
    let local_paths = ctx.core_access.with_core(|core| {
        core.list_local_vault_shared_remote_paths()
            .map_err(SyncError::Core)
    })?;
    let remote_list = ctx.remote.list_shared_settings_objects()?;
    let remote_metas: BTreeMap<String, RemoteObjectMeta> = remote_list
        .into_iter()
        .filter(|meta| is_allowed_shared_settings_remote_path(&meta.path))
        .map(|meta| (meta.path.clone(), meta))
        .collect();

    let mut all_paths: BTreeSet<String> = BTreeSet::new();
    all_paths.insert(SHARED_VAULT_SETTINGS_REMOTE_PATH.to_owned());
    all_paths.extend(local_paths);
    all_paths.extend(remote_metas.keys().cloned());
    for path in ctx.baseline_state.entries.keys() {
        if is_allowed_shared_settings_remote_path(path) {
            all_paths.insert(path.clone());
        }
    }

    let ordered_paths: Vec<String> = all_paths
        .into_iter()
        .take(MAX_SETTINGS_SCOPES.saturating_add(1))
        .collect();

    // Read-only Layer B (`prior_etag`) and Layer C (`nom_timestamp`) pre-scan across all
    // discovered shared settings files BEFORE any mutation or deletion runs, so a post-backup
    // plugin file sorting earlier is never deleted when another shared settings file rolled back.
    let mut prefetched_remotes =
        prescan_shared_settings_rollbacks(ctx, outcome, &ordered_paths, &remote_metas)?;

    for remote_path in ordered_paths {
        outcome.handled_paths.insert(remote_path.clone());
        let remote_meta = remote_metas.get(&remote_path).cloned();
        let prefetched_remote = prefetched_remotes.remove(&remote_path);
        sync_one_shared_settings_file(ctx, outcome, &remote_path, remote_meta, prefetched_remote)?;
    }

    Ok(())
}

/// Runs a read-only Layer B (`prior_etag`) and Layer C (`nom_timestamp`) rollback pre-scan over
/// `ordered_paths`, propagating any detected rollback into `ctx.vault_rollback_detected` and
/// returning a bounded cache of fetched remote objects so Phase 0 avoids double-fetching.
fn prescan_shared_settings_rollbacks<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    ordered_paths: &[String],
    remote_metas: &BTreeMap<String, RemoteObjectMeta>,
) -> Result<BTreeMap<String, RemoteObject>, SyncError> {
    let mut prefetched_remotes: BTreeMap<String, RemoteObject> = BTreeMap::new();
    if ctx.vault_rollback_detected {
        return Ok(prefetched_remotes);
    }

    // Layer B (`prior_etag`) check uses already-listed metadata with zero network GETs.
    for remote_path in ordered_paths {
        let Some(base) = ctx.baseline_state.entries.get(remote_path) else {
            continue;
        };
        let Some(meta) = remote_metas.get(remote_path) else {
            continue;
        };
        if base.has_prior_etag(&meta.etag) {
            ctx.vault_rollback_detected = true;
            outcome.rollback_detected = true;
            record_rollback_detected_log(
                ctx.core_access,
                "prior_etag",
                Some(remote_path),
                base.entity_id.as_deref(),
                None,
                None,
            )?;
            return Ok(prefetched_remotes);
        }
    }

    // Layer C (`nom_timestamp`) check fetches only baseline-tracked files whose remote ETag changed.
    let mut prefetched_bytes: usize = 0;
    for remote_path in ordered_paths {
        let Some(base) = ctx.baseline_state.entries.get(remote_path).cloned() else {
            continue;
        };
        let Some(meta) = remote_metas.get(remote_path) else {
            continue;
        };
        if meta.etag == base.remote_etag {
            continue;
        }
        let Some(remote_obj) = ctx.remote.get_object(remote_path)? else {
            continue;
        };
        outcome.bytes_downloaded = outcome
            .bytes_downloaded
            .saturating_add(u64::try_from(remote_obj.bytes.len()).unwrap_or(u64::MAX));
        let etag_rolled_back = base.has_prior_etag(&remote_obj.meta.etag);
        let remote_ast: Option<FileNode> = std::str::from_utf8(&remote_obj.bytes)
            .ok()
            .and_then(|text| parse_nom_base_str(text).ok());
        let timestamp_rolled_back = if etag_rolled_back || remote_ast.is_none() {
            false
        } else {
            let base_bytes = load_shared_baseline_bytes(ctx, Some(&base))?;
            is_nom_timestamp_rollback_with_baseline_bytes(
                &base,
                base_bytes.as_deref(),
                remote_ast.as_ref(),
            )
        };
        if prefetched_remotes.len() < MAX_REMOTE_CACHE_ENTRIES
            && prefetched_bytes.saturating_add(remote_obj.bytes.len()) <= MAX_REMOTE_CACHE_BYTES
        {
            prefetched_bytes = prefetched_bytes.saturating_add(remote_obj.bytes.len());
            prefetched_remotes.insert(remote_path.clone(), remote_obj);
        }
        if etag_rolled_back || timestamp_rolled_back {
            ctx.vault_rollback_detected = true;
            outcome.rollback_detected = true;
            let layer = if etag_rolled_back {
                "prior_etag"
            } else {
                "nom_timestamp"
            };
            record_rollback_detected_log(
                ctx.core_access,
                layer,
                Some(remote_path),
                base.entity_id.as_deref(),
                None,
                None,
            )?;
            break;
        }
    }

    Ok(prefetched_remotes)
}

/// Synchronizes one allowlisted shared settings file (`.stratomicon/settings.nom` or
/// `.stratomicon/settings/plugins/<plugin_id>.nom`).
fn sync_one_shared_settings_file<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    remote_path: &str,
    remote_meta: Option<RemoteObjectMeta>,
    prefetched_remote: Option<RemoteObject>,
) -> Result<(), SyncError> {
    let target = target_for_remote_path(remote_path);

    // 1. Inspect live disk bytes directly; skip only when live disk is corrupt or oversized.
    //    If a previously warned file now parses cleanly (or was deleted), reload it into memory.
    let live_local = ctx.core_access.with_core(|core| {
        let had_cached_warning = core.vault_shared_file_warning(remote_path).is_some();
        let bytes = match core.read_vault_shared_file_bytes(remote_path) {
            Ok(bytes) => bytes,
            Err(CoreError::ConfigFileTooLarge { .. }) => {
                core.record_sync_log_lazy(
                    LogLevel::Warn,
                    "sync.shared_settings.local_corrupt",
                    Some("Local synced settings file exceeds maximum allowed size."),
                    |fields| {
                        fields.insert("path".to_owned(), remote_path.to_owned());
                    },
                );
                return Ok(LiveLocalShared::Corrupt);
            }
            Err(error) => return Err(SyncError::Core(error)),
        };
        if let Some(raw) = bytes {
            if StoredNomSettings::parse_bytes_for(&raw, target).is_err() {
                core.record_sync_log_lazy(
                    LogLevel::Warn,
                    "sync.shared_settings.local_corrupt",
                    Some("Skipping Phase 0 sync because local synced settings file failed validation."),
                    |fields| {
                        fields.insert("path".to_owned(), remote_path.to_owned());
                    },
                );
                return Ok(LiveLocalShared::Corrupt);
            }
            if had_cached_warning {
                let _ = core.reload_vault_shared_settings();
            }
            Ok(LiveLocalShared::Valid(raw))
        } else {
            if had_cached_warning {
                let _ = core.reload_vault_shared_settings();
            }
            Ok(LiveLocalShared::Absent)
        }
    })?;

    let local_bytes = match live_local {
        LiveLocalShared::Corrupt => return Ok(()),
        LiveLocalShared::Absent => None,
        LiveLocalShared::Valid(bytes) => Some(bytes),
    };

    let baseline = ctx.baseline_state.entries.get(remote_path).cloned();
    let unresolved_rollback = ctx.unresolved_rollback_paths.contains(remote_path);

    let etag_rolled_back = baseline.as_ref().is_some_and(|base| {
        remote_meta
            .as_ref()
            .is_some_and(|meta| base.has_prior_etag(&meta.etag))
    });
    if ctx.vault_rollback_detected || unresolved_rollback || etag_rolled_back {
        if !ctx.vault_rollback_detected && !unresolved_rollback && etag_rolled_back {
            ctx.vault_rollback_detected = true;
            record_rollback_detected_log(
                ctx.core_access,
                "prior_etag",
                Some(remote_path),
                baseline
                    .as_ref()
                    .and_then(|entry| entry.entity_id.as_deref()),
                None,
                None,
            )?;
        }
        handle_shared_under_rollback(
            ctx,
            outcome,
            remote_path,
            local_bytes.as_deref(),
            remote_meta.as_ref(),
            baseline.as_ref(),
            prefetched_remote,
        )?;
        return Ok(());
    }

    match (local_bytes, remote_meta, baseline) {
        (None, None, None) => Ok(()),
        (None, None, Some(_)) => {
            let _ = ctx.baseline_state.entries.remove(remote_path);
            outcome.baseline_dirty = true;
            outcome.cleanly_synced.insert(remote_path.to_owned());
            Ok(())
        }
        (Some(local), None, base) => {
            handle_local_only_shared(ctx, outcome, remote_path, &local, base.as_ref())
        }
        (None, Some(meta), base) => handle_remote_only_shared(
            ctx,
            outcome,
            remote_path,
            &meta,
            base.as_ref(),
            prefetched_remote,
        ),
        (Some(local), Some(meta), base) => handle_both_present_shared(
            ctx,
            outcome,
            remote_path,
            &local,
            &meta,
            base.as_ref(),
            prefetched_remote,
        ),
    }
}

/// Handles one shared settings file when both local and remote copies are present.
fn handle_both_present_shared<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    remote_path: &str,
    local_bytes: &[u8],
    remote_meta: &RemoteObjectMeta,
    baseline: Option<&PersistentBaselineEntry>,
    prefetched_remote: Option<RemoteObject>,
) -> Result<(), SyncError> {
    let local_rev = Revision::from_bytes(local_bytes);
    let local_changed = baseline.is_none_or(|base| base.source_digest != local_rev);
    let remote_changed = baseline.is_none_or(|base| base.remote_etag != remote_meta.etag);

    if !local_changed && !remote_changed {
        outcome.unchanged.push(remote_path.to_owned());
        outcome.cleanly_synced.insert(remote_path.to_owned());
        return Ok(());
    }

    if local_changed && !remote_changed {
        if let Some(base) = baseline {
            let sanitized = sanitize_local_shared_bytes(remote_path, local_bytes)?;
            if sanitized != local_bytes
                && !verify_live_local_shared_revision(ctx, remote_path, &local_rev)?
            {
                outcome.deferred_occ.push(remote_path.to_owned());
                return Ok(());
            }
            match ctx.remote.put_object(
                remote_path,
                &sanitized,
                PutCondition::IfMatch(base.remote_etag.clone()),
            ) {
                Ok(new_etag) => {
                    outcome.bytes_uploaded = outcome
                        .bytes_uploaded
                        .saturating_add(u64::try_from(sanitized.len()).unwrap_or(u64::MAX));
                    if !write_sanitized_local_if_changed(
                        ctx,
                        outcome,
                        remote_path,
                        local_bytes,
                        &sanitized,
                        &local_rev,
                    )? {
                        return Ok(());
                    }
                    save_shared_baseline(
                        ctx,
                        outcome,
                        remote_path,
                        &sanitized,
                        new_etag,
                        Some(base),
                    )?;
                    outcome.pushed.push(remote_path.to_owned());
                    outcome.cleanly_synced.insert(remote_path.to_owned());
                    return Ok(());
                }
                Err(RemoteError::PreconditionFailed { .. }) => {
                    let max_attempts = ctx.engine.max_publish_attempts();
                    if max_attempts <= 1 {
                        return Err(SyncError::PublishRetriesExhausted {
                            attempts: 1,
                            relative_path: remote_path.to_owned(),
                        });
                    }
                    return reconcile_shared_with_cas_retry(
                        ctx,
                        outcome,
                        SharedCasRetryRequest {
                            baseline: Some(base),
                            local_bytes,
                            prefetched_remote: None,
                            remote_path,
                            start_attempt: 2,
                            treat_local_identical_as_push: true,
                        },
                    );
                }
                Err(error) => return Err(SyncError::Remote(error)),
            }
        }
    }

    reconcile_shared_with_cas_retry(
        ctx,
        outcome,
        SharedCasRetryRequest {
            baseline,
            local_bytes,
            prefetched_remote,
            remote_path,
            start_attempt: 1,
            treat_local_identical_as_push: false,
        },
    )
}

/// Handles one shared settings file present locally while absent remotely.
fn handle_local_only_shared<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    remote_path: &str,
    local_bytes: &[u8],
    baseline: Option<&PersistentBaselineEntry>,
) -> Result<(), SyncError> {
    let local_rev = Revision::from_bytes(local_bytes);
    if let Some(base) = baseline {
        if base.source_digest == local_rev {
            let delete_result = ctx.core_access.with_core(|core| {
                Ok(core.delete_synced_vault_shared_file_at(remote_path, Some(&local_rev)))
            })?;
            match delete_result {
                Ok(()) => {
                    let _ = ctx.baseline_state.entries.remove(remote_path);
                    outcome.baseline_dirty = true;
                    outcome.cleanly_synced.insert(remote_path.to_owned());
                }
                Err(CoreError::RevisionConflict { .. }) => {
                    outcome.deferred_occ.push(remote_path.to_owned());
                }
                Err(error) => return Err(SyncError::Core(error)),
            }
            return Ok(());
        }
    }

    let sanitized = sanitize_local_shared_bytes(remote_path, local_bytes)?;
    if sanitized != local_bytes && !verify_live_local_shared_revision(ctx, remote_path, &local_rev)?
    {
        outcome.deferred_occ.push(remote_path.to_owned());
        return Ok(());
    }
    match ctx
        .remote
        .put_object(remote_path, &sanitized, PutCondition::IfNoneMatch)
    {
        Ok(new_etag) => {
            outcome.bytes_uploaded = outcome
                .bytes_uploaded
                .saturating_add(u64::try_from(sanitized.len()).unwrap_or(u64::MAX));
            if !write_sanitized_local_if_changed(
                ctx,
                outcome,
                remote_path,
                local_bytes,
                &sanitized,
                &local_rev,
            )? {
                return Ok(());
            }
            save_shared_baseline(ctx, outcome, remote_path, &sanitized, new_etag, baseline)?;
            outcome.pushed.push(remote_path.to_owned());
            outcome.cleanly_synced.insert(remote_path.to_owned());
            Ok(())
        }
        Err(RemoteError::PreconditionFailed { .. }) => {
            let max_attempts = ctx.engine.max_publish_attempts();
            if max_attempts <= 1 {
                return Err(SyncError::PublishRetriesExhausted {
                    attempts: 1,
                    relative_path: remote_path.to_owned(),
                });
            }
            reconcile_shared_with_cas_retry(
                ctx,
                outcome,
                SharedCasRetryRequest {
                    baseline,
                    local_bytes,
                    prefetched_remote: None,
                    remote_path,
                    start_attempt: 2,
                    treat_local_identical_as_push: true,
                },
            )
        }
        Err(error) => Err(SyncError::Remote(error)),
    }
}

/// Handles one shared settings file present remotely while absent locally:
/// - When previously synchronized (`baseline == Some(base)`), propagates an unconflicted local
///   deletion via CAS `delete_object` if remote `ETag` is unchanged, or emits a
///   [`ConflictKind::FileEditDeleteConflict`] if remote changed concurrently.
/// - When never previously synchronized (`baseline == None`), pulls the remote file locally.
fn handle_remote_only_shared<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    remote_path: &str,
    remote_meta: &RemoteObjectMeta,
    baseline: Option<&PersistentBaselineEntry>,
    prefetched_remote: Option<RemoteObject>,
) -> Result<(), SyncError> {
    if let Some(base) = baseline {
        let mut stale_prefetched = false;
        if remote_meta.etag == base.remote_etag {
            match ctx.remote.delete_object(remote_path, &base.remote_etag) {
                Ok(()) => {
                    let _ = ctx.baseline_state.entries.remove(remote_path);
                    outcome.baseline_dirty = true;
                    outcome.deleted_remote.push(remote_path.to_owned());
                    outcome.cleanly_synced.insert(remote_path.to_owned());
                    return Ok(());
                }
                Err(RemoteError::NotFound { .. }) => {
                    let _ = ctx.baseline_state.entries.remove(remote_path);
                    outcome.baseline_dirty = true;
                    outcome.cleanly_synced.insert(remote_path.to_owned());
                    return Ok(());
                }
                Err(RemoteError::PreconditionFailed { .. }) => {
                    stale_prefetched = true;
                }
                Err(error) => return Err(SyncError::Remote(error)),
            }
        }

        let remote_obj_opt = if stale_prefetched {
            fetch_shared_remote_object(ctx, outcome, remote_path)?
        } else {
            match prefetched_remote {
                Some(obj) => Some(obj),
                None => fetch_shared_remote_object(ctx, outcome, remote_path)?,
            }
        };
        let Some(remote_obj) = remote_obj_opt else {
            // Concurrent deletion on remote as well: both sides deleted cleanly.
            let _ = ctx.baseline_state.entries.remove(remote_path);
            outcome.baseline_dirty = true;
            outcome.cleanly_synced.insert(remote_path.to_owned());
            return Ok(());
        };
        let remote_bytes = remote_obj.bytes;
        let remote_etag = remote_obj.meta.etag;

        if check_and_record_shared_rollback(
            ctx,
            outcome,
            remote_path,
            base,
            None,
            &remote_bytes,
            &remote_etag,
        )? {
            return Ok(());
        }

        let base_bytes = load_shared_baseline_bytes(ctx, Some(base))?;
        let detected_at = ctx.core_access.with_core(|core| Ok(core.now_utc()))?;
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: base_bytes.as_deref(),
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at,
            detail: "Synced settings file was deleted locally and modified remotely.",
            entity_id: base.entity_id.clone(),
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::FileEditDeleteConflict,
            local_bytes: None,
            local_path: None,
            relative_path: remote_path,
            remote_bytes: Some(&remote_bytes),
            remote_etag: Some(remote_etag.as_str().to_owned()),
            remote_path: None,
        });
        record_shared_conflict(
            ctx,
            outcome,
            report,
            base_bytes.as_deref(),
            None,
            Some(&remote_bytes),
        )?;
        return Ok(());
    }

    let Some(remote_obj) = (match prefetched_remote {
        Some(obj) => Some(obj),
        None => fetch_shared_remote_object(ctx, outcome, remote_path)?,
    }) else {
        return Ok(());
    };
    let remote_bytes = remote_obj.bytes;
    let remote_etag = remote_obj.meta.etag;

    let sanitized = match parse_and_sanitize_remote_shared(remote_path, &remote_bytes) {
        Ok(bytes) => bytes,
        Err(detail) => {
            record_corrupt_remote_shared(
                ctx,
                outcome,
                remote_path,
                None,
                &remote_bytes,
                &remote_etag,
                &detail,
            )?;
            return Ok(());
        }
    };

    // Guard against a concurrent local settings creation while the GET was in flight.
    let applied = ctx.core_access.with_core(|core| {
        if core
            .read_vault_shared_file_bytes(remote_path)
            .map_err(SyncError::Core)?
            .is_some()
        {
            return Ok(false);
        }
        let _ = core
            .apply_synced_vault_shared_file_bytes(remote_path, &sanitized, None)
            .map_err(SyncError::Core)?;
        Ok(true)
    })?;
    if !applied {
        outcome.deferred_occ.push(remote_path.to_owned());
        return Ok(());
    }

    save_shared_baseline(ctx, outcome, remote_path, &sanitized, remote_etag, None)?;
    outcome.pulled.push(remote_path.to_owned());
    outcome.cleanly_synced.insert(remote_path.to_owned());
    Ok(())
}

/// Evaluates one shared settings file under rollback without mutating local or remote state.
fn handle_shared_under_rollback<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    remote_path: &str,
    local_bytes: Option<&[u8]>,
    remote_meta: Option<&RemoteObjectMeta>,
    baseline: Option<&PersistentBaselineEntry>,
    prefetched_remote: Option<RemoteObject>,
) -> Result<(), SyncError> {
    outcome.rollback_detected = true;
    let Some(base) = baseline else {
        return Ok(());
    };
    let observed_etag = remote_meta.map(|meta| &meta.etag);
    if observed_etag == Some(&base.remote_etag) {
        if let Some(local) = local_bytes {
            if Revision::from_bytes(local) == base.source_digest {
                outcome.unchanged.push(remote_path.to_owned());
                outcome.cleanly_synced.insert(remote_path.to_owned());
            }
        }
        return Ok(());
    }
    let remote_dl = if remote_meta.is_some() {
        match prefetched_remote {
            Some(obj) => Some(obj),
            None => fetch_shared_remote_object(ctx, outcome, remote_path)?,
        }
    } else {
        None
    };
    let base_bytes = load_shared_baseline_bytes(ctx, Some(base))?;
    let detected_at = ctx.core_access.with_core(|core| Ok(core.now_utc()))?;
    let detail = if remote_dl.is_none() {
        format!("Remote sync generation rolled back and {remote_path} is missing remotely; local synced settings preserved.")
    } else {
        format!("Remote sync generation rolled back for {remote_path}; newer local synced settings preserved.")
    };
    let remote_bytes = remote_dl.as_ref().map(|obj| obj.bytes.as_slice());
    let remote_etag = remote_dl
        .as_ref()
        .map(|obj| obj.meta.etag.as_str().to_owned());
    let report = SyncConflictReport::build(SyncConflictBuilder {
        base_bytes: base_bytes.as_deref(),
        block_ids: Vec::new(),
        conflict_copy_path: None,
        detected_at,
        detail: &detail,
        entity_id: base.entity_id.clone(),
        handler_id: SYNC_ENGINE_HANDLER_ID,
        kind: ConflictKind::SyncGenerationRollback,
        local_bytes,
        local_path: None,
        relative_path: remote_path,
        remote_bytes,
        remote_etag,
        remote_path: None,
    });
    record_shared_conflict(
        ctx,
        outcome,
        report,
        base_bytes.as_deref(),
        local_bytes,
        remote_bytes,
    )
}

/// Reconciles local and remote copies of one shared settings file via [`SettingsBlockMerger`]
/// with bounded CAS retry (`If-Match` / `If-None-Match`), security stripping, and local OCC checks.
fn reconcile_shared_with_cas_retry<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    mut request: SharedCasRetryRequest<'_>,
) -> Result<(), SyncError> {
    let remote_path = request.remote_path;
    let local_bytes = request.local_bytes;
    let baseline = request.baseline;
    let max_attempts = ctx.engine.max_publish_attempts();
    let local_rev = Revision::from_bytes(local_bytes);
    let base_bytes = load_shared_baseline_bytes(ctx, baseline)?;
    let merger = SettingsBlockMerger::new();
    let empty_resolutions = BTreeMap::new();

    for attempt in request.start_attempt..=max_attempts {
        let remote_obj_opt = match request.prefetched_remote.take() {
            Some(obj) => Some(obj),
            None => fetch_shared_remote_object(ctx, outcome, remote_path)?,
        };
        let Some(remote_obj) = remote_obj_opt else {
            let sanitized = sanitize_local_shared_bytes(remote_path, local_bytes)?;
            if sanitized != local_bytes
                && !verify_live_local_shared_revision(ctx, remote_path, &local_rev)?
            {
                outcome.deferred_occ.push(remote_path.to_owned());
                return Ok(());
            }
            match ctx
                .remote
                .put_object(remote_path, &sanitized, PutCondition::IfNoneMatch)
            {
                Ok(new_etag) => {
                    outcome.bytes_uploaded = outcome
                        .bytes_uploaded
                        .saturating_add(u64::try_from(sanitized.len()).unwrap_or(u64::MAX));
                    if !write_sanitized_local_if_changed(
                        ctx,
                        outcome,
                        remote_path,
                        local_bytes,
                        &sanitized,
                        &local_rev,
                    )? {
                        return Ok(());
                    }
                    save_shared_baseline(
                        ctx,
                        outcome,
                        remote_path,
                        &sanitized,
                        new_etag,
                        baseline,
                    )?;
                    outcome.pushed.push(remote_path.to_owned());
                    outcome.cleanly_synced.insert(remote_path.to_owned());
                    return Ok(());
                }
                Err(RemoteError::PreconditionFailed { .. }) if attempt < max_attempts => continue,
                Err(RemoteError::PreconditionFailed { .. }) => {
                    return Err(SyncError::PublishRetriesExhausted {
                        attempts: attempt,
                        relative_path: remote_path.to_owned(),
                    });
                }
                Err(error) => return Err(SyncError::Remote(error)),
            }
        };

        let remote_bytes = remote_obj.bytes;
        let remote_etag = remote_obj.meta.etag;

        if let Some(base) = baseline {
            if check_and_record_shared_rollback(
                ctx,
                outcome,
                remote_path,
                base,
                Some(local_bytes),
                &remote_bytes,
                &remote_etag,
            )? {
                return Ok(());
            }
        }

        let sanitized_remote = match parse_and_sanitize_remote_shared(remote_path, &remote_bytes) {
            Ok(bytes) => bytes,
            Err(detail) => {
                record_corrupt_remote_shared(
                    ctx,
                    outcome,
                    remote_path,
                    Some(local_bytes),
                    &remote_bytes,
                    &remote_etag,
                    &detail,
                )?;
                return Ok(());
            }
        };

        if local_bytes == remote_bytes {
            if sanitized_remote == remote_bytes {
                save_shared_baseline(
                    ctx,
                    outcome,
                    remote_path,
                    &sanitized_remote,
                    remote_etag,
                    baseline,
                )?;
                outcome.unchanged.push(remote_path.to_owned());
                outcome.cleanly_synced.insert(remote_path.to_owned());
                return Ok(());
            }
            if !verify_live_local_shared_revision(ctx, remote_path, &local_rev)? {
                outcome.deferred_occ.push(remote_path.to_owned());
                return Ok(());
            }
            let new_etag = match ctx.remote.put_object(
                remote_path,
                &sanitized_remote,
                PutCondition::IfMatch(remote_etag),
            ) {
                Ok(etag) => {
                    outcome.bytes_uploaded = outcome
                        .bytes_uploaded
                        .saturating_add(u64::try_from(sanitized_remote.len()).unwrap_or(u64::MAX));
                    etag
                }
                Err(RemoteError::PreconditionFailed { .. }) if attempt < max_attempts => continue,
                Err(RemoteError::PreconditionFailed { .. }) => {
                    return Err(SyncError::PublishRetriesExhausted {
                        attempts: attempt,
                        relative_path: remote_path.to_owned(),
                    });
                }
                Err(error) => return Err(SyncError::Remote(error)),
            };
            if !write_sanitized_local_if_changed(
                ctx,
                outcome,
                remote_path,
                local_bytes,
                &sanitized_remote,
                &local_rev,
            )? {
                return Ok(());
            }
            save_shared_baseline(
                ctx,
                outcome,
                remote_path,
                &sanitized_remote,
                new_etag,
                baseline,
            )?;
            outcome.pushed.push(remote_path.to_owned());
            outcome.cleanly_synced.insert(remote_path.to_owned());
            return Ok(());
        }

        // Single-sided remote update: local unchanged since baseline.
        if baseline.is_some_and(|base| base.source_digest == local_rev) {
            let apply_result = ctx.core_access.with_core(|core| {
                Ok(core.apply_synced_vault_shared_file_bytes(
                    remote_path,
                    &sanitized_remote,
                    Some(&local_rev),
                ))
            })?;
            match apply_result {
                Ok(_) => {
                    save_shared_baseline(
                        ctx,
                        outcome,
                        remote_path,
                        &sanitized_remote,
                        remote_etag,
                        baseline,
                    )?;
                    outcome.pulled.push(remote_path.to_owned());
                    outcome.cleanly_synced.insert(remote_path.to_owned());
                }
                Err(CoreError::RevisionConflict { .. }) => {
                    outcome.deferred_occ.push(remote_path.to_owned());
                }
                Err(error) => return Err(SyncError::Core(error)),
            }
            return Ok(());
        }

        // Concurrent edits or concurrent offline first-create: 3-way/2-way merge via SettingsBlockMerger.
        let sanitized_local = sanitize_local_shared_bytes(remote_path, local_bytes)?;
        let now_utc = ctx.core_access.with_core(|core| Ok(core.now_utc()))?;
        let reconcile_input = ReconcileInput {
            baseline: base_bytes.as_deref(),
            deletion_resolutions: &empty_resolutions,
            local: &sanitized_local,
            mode: ctx.engine.config.cleanup_mode,
            now_utc: now_utc.to_utc_seconds(),
            relative_path: remote_path,
            remote: &sanitized_remote,
            retention_days: ctx.retention_days,
        };
        let final_bytes = match ctx
            .engine
            .nom_handler
            .reconcile_with_layer2_merger(reconcile_input, Some(&merger))
        {
            Ok(ReconcileResult::Conflict(mut report)) => {
                if report.remote_etag.is_none() {
                    report.remote_etag = Some(remote_etag.as_str().to_owned());
                }
                record_shared_conflict(
                    ctx,
                    outcome,
                    *report,
                    base_bytes.as_deref(),
                    Some(local_bytes),
                    Some(&remote_bytes),
                )?;
                return Ok(());
            }
            Ok(ReconcileResult::Merged {
                bytes: merged_bytes,
                ..
            }) => match sanitize_local_shared_bytes(remote_path, &merged_bytes) {
                Ok(bytes) => bytes,
                Err(SyncError::Core(
                    CoreError::ConfigValueTooLarge { .. }
                    | CoreError::ConfigFileTooLarge { .. }
                    | CoreError::ConfigMaxScopesExceeded { .. }
                    | CoreError::ConfigMaxOptionsExceeded { .. },
                )) => fallback_shared_merged_bytes_on_overflow(
                    ctx,
                    remote_path,
                    reconcile_input,
                    &sanitized_local,
                    &sanitized_remote,
                ),
                Err(error) => return Err(error),
            },
            Err(SyncError::NomBase(nom_err)) if nom_err.code == NomBaseErrorCode::LimitExceeded => {
                fallback_shared_merged_bytes_on_overflow(
                    ctx,
                    remote_path,
                    reconcile_input,
                    &sanitized_local,
                    &sanitized_remote,
                )
            }
            Err(error) => return Err(error),
        };

        if !verify_live_local_shared_revision(ctx, remote_path, &local_rev)? {
            outcome.deferred_occ.push(remote_path.to_owned());
            return Ok(());
        }

        let final_etag = if final_bytes == remote_bytes {
            remote_etag
        } else {
            match ctx.remote.put_object(
                remote_path,
                &final_bytes,
                PutCondition::IfMatch(remote_etag),
            ) {
                Ok(new_etag) => {
                    outcome.bytes_uploaded = outcome
                        .bytes_uploaded
                        .saturating_add(u64::try_from(final_bytes.len()).unwrap_or(u64::MAX));
                    new_etag
                }
                Err(RemoteError::PreconditionFailed { .. }) if attempt < max_attempts => {
                    continue;
                }
                Err(RemoteError::PreconditionFailed { .. }) => {
                    return Err(SyncError::PublishRetriesExhausted {
                        attempts: attempt,
                        relative_path: remote_path.to_owned(),
                    });
                }
                Err(error) => return Err(SyncError::Remote(error)),
            }
        };

        if !write_sanitized_local_if_changed(
            ctx,
            outcome,
            remote_path,
            local_bytes,
            &final_bytes,
            &local_rev,
        )? {
            return Ok(());
        }

        save_shared_baseline(
            ctx,
            outcome,
            remote_path,
            &final_bytes,
            final_etag,
            baseline,
        )?;
        if request.treat_local_identical_as_push && final_bytes == local_bytes {
            outcome.pushed.push(remote_path.to_owned());
        } else {
            outcome.merged.push(remote_path.to_owned());
        }
        outcome.cleanly_synced.insert(remote_path.to_owned());
        return Ok(());
    }

    Err(SyncError::PublishRetriesExhausted {
        attempts: max_attempts,
        relative_path: remote_path.to_owned(),
    })
}

/// Checks Layer B prior-`ETag` and Layer C `.nom` monotonic timestamp rollback on remote bytes.
fn check_and_record_shared_rollback<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    remote_path: &str,
    base: &PersistentBaselineEntry,
    local_bytes: Option<&[u8]>,
    remote_bytes: &[u8],
    remote_etag: &RemoteEtag,
) -> Result<bool, SyncError> {
    let remote_ast: Option<FileNode> = std::str::from_utf8(remote_bytes)
        .ok()
        .and_then(|text| parse_nom_base_str(text).ok());
    let etag_rolled_back = base.has_prior_etag(remote_etag);
    let mut base_bytes: Option<Vec<u8>> = None;
    let timestamp_rolled_back = if etag_rolled_back || remote_ast.is_none() {
        false
    } else {
        base_bytes = load_shared_baseline_bytes(ctx, Some(base))?;
        is_nom_timestamp_rollback_with_baseline_bytes(
            base,
            base_bytes.as_deref(),
            remote_ast.as_ref(),
        )
    };
    if !etag_rolled_back && !timestamp_rolled_back {
        return Ok(false);
    }

    ctx.vault_rollback_detected = true;
    outcome.rollback_detected = true;
    let layer = if etag_rolled_back {
        "prior_etag"
    } else {
        "nom_timestamp"
    };
    record_rollback_detected_log(
        ctx.core_access,
        layer,
        Some(remote_path),
        base.entity_id.as_deref(),
        None,
        None,
    )?;
    if base_bytes.is_none() {
        base_bytes = load_shared_baseline_bytes(ctx, Some(base))?;
    }
    let detected_at = ctx.core_access.with_core(|core| Ok(core.now_utc()))?;
    let detail = format!(
        "Remote {remote_path} regressed to an older revision; local synced settings preserved."
    );
    let report = SyncConflictReport::build(SyncConflictBuilder {
        base_bytes: base_bytes.as_deref(),
        block_ids: Vec::new(),
        conflict_copy_path: None,
        detected_at,
        detail: &detail,
        entity_id: base.entity_id.clone(),
        handler_id: SYNC_ENGINE_HANDLER_ID,
        kind: ConflictKind::SyncGenerationRollback,
        local_bytes,
        local_path: None,
        relative_path: remote_path,
        remote_bytes: Some(remote_bytes),
        remote_etag: Some(remote_etag.as_str().to_owned()),
        remote_path: None,
    });
    record_shared_conflict(
        ctx,
        outcome,
        report,
        base_bytes.as_deref(),
        local_bytes,
        Some(remote_bytes),
    )?;
    Ok(true)
}

/// Downloads one remote shared settings object and accounts for its payload bytes in `outcome`.
fn fetch_shared_remote_object<A: SyncCoreAccess>(
    ctx: &Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    remote_path: &str,
) -> Result<Option<RemoteObject>, SyncError> {
    let fetched = ctx.remote.get_object(remote_path)?;
    if let Some(ref object) = fetched {
        outcome.bytes_downloaded = outcome
            .bytes_downloaded
            .saturating_add(u64::try_from(object.bytes.len()).unwrap_or(u64::MAX));
    }
    Ok(fetched)
}

/// Loads stored baseline bytes for one shared settings file off-lock via `ctx.sync_store`.
fn load_shared_baseline_bytes<A: SyncCoreAccess>(
    ctx: &Phase0Context<'_, A>,
    baseline: Option<&PersistentBaselineEntry>,
) -> Result<Option<Vec<u8>>, SyncError> {
    match baseline {
        Some(entry) => ctx.sync_store.read_baseline_bytes(entry),
        None => Ok(None),
    }
}

/// Validates and security-strips an inbound remote shared settings payload against its file target.
fn parse_and_sanitize_remote_shared(remote_path: &str, bytes: &[u8]) -> Result<Vec<u8>, String> {
    let target = target_for_remote_path(remote_path);
    let parsed = StoredNomSettings::parse_bytes_for(bytes, target)
        .map_err(|error| format!("Remote {remote_path} failed validation: {error}"))?;
    let stripped = parsed.strip_disallowed_scopes_for(target);
    let canonical = stripped
        .to_canonical_nom_for(target)
        .map_err(|error| format!("Remote {remote_path} exceeded bounds: {error}"))?;
    Ok(canonical.into_bytes())
}

/// Records a `CorruptRemoteFile` conflict for an invalid or forged remote shared settings file.
fn record_corrupt_remote_shared<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    remote_path: &str,
    local_bytes: Option<&[u8]>,
    remote_bytes: &[u8],
    remote_etag: &RemoteEtag,
    detail: &str,
) -> Result<(), SyncError> {
    let detected_at = ctx.core_access.with_core(|core| Ok(core.now_utc()))?;
    let report = SyncConflictReport::build(SyncConflictBuilder {
        base_bytes: None,
        block_ids: Vec::new(),
        conflict_copy_path: None,
        detected_at,
        detail,
        entity_id: None,
        handler_id: SYNC_ENGINE_HANDLER_ID,
        kind: ConflictKind::CorruptRemoteFile,
        local_bytes,
        local_path: None,
        relative_path: remote_path,
        remote_bytes: Some(remote_bytes),
        remote_etag: Some(remote_etag.as_str().to_owned()),
        remote_path: None,
    });
    record_corrupt_remote_nom_log(
        ctx.core_access,
        remote_path,
        &report.conflict_id,
        remote_bytes.len(),
    )?;
    record_shared_conflict(ctx, outcome, report, None, local_bytes, Some(remote_bytes))
}

/// Streams conflict side blobs off-lock to content-addressed storage and appends `report` to `outcome`.
fn record_shared_conflict<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    report: SyncConflictReport,
    base: Option<&[u8]>,
    local: Option<&[u8]>,
    remote: Option<&[u8]>,
) -> Result<(), SyncError> {
    if outcome.conflicts.len() < MAX_STORED_SYNC_CONFLICTS {
        ctx.sync_store.write_conflict_blobs(base, local, remote)?;
        outcome.conflicts.push(report);
    } else if !outcome.conflict_limit_warned {
        outcome.conflict_limit_warned = true;
        let path = report.relative_path.clone();
        let _ = ctx.core_access.with_core(|core| {
            core.record_sync_log_lazy(
                LogLevel::Warn,
                "sync.conflict.limit_dropped",
                Some("Unresolved sync conflict limit reached; additional conflicts were dropped."),
                |fields| {
                    fields.insert("limit".to_owned(), MAX_STORED_SYNC_CONFLICTS.to_string());
                    fields.insert("path".to_owned(), path.clone());
                },
            );
            Ok(())
        });
    }
    Ok(())
}

/// Validates and security-strips local or merged shared settings bytes before upload.
fn sanitize_local_shared_bytes(remote_path: &str, bytes: &[u8]) -> Result<Vec<u8>, SyncError> {
    let target = target_for_remote_path(remote_path);
    let parsed = StoredNomSettings::parse_bytes_for(bytes, target).map_err(SyncError::Core)?;
    let stripped = parsed.strip_disallowed_scopes_for(target);
    let canonical = stripped
        .to_canonical_nom_for(target)
        .map_err(SyncError::Core)?;
    Ok(canonical.into_bytes())
}

/// Writes baseline blob off-lock and updates `baseline_state.entries` for one shared settings file.
fn save_shared_baseline<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    remote_path: &str,
    bytes: &[u8],
    remote_etag: RemoteEtag,
    previous_entry: Option<&PersistentBaselineEntry>,
) -> Result<(), SyncError> {
    let source_digest = ctx.sync_store.write_baseline_blob(bytes)?;
    let synced_at = ctx.core_access.with_core(|core| Ok(core.now_utc()))?;
    let (entity_id, entity_modified, max_block_modified) =
        extract_nom_baseline_metadata(remote_path, bytes);
    let mut entry = PersistentBaselineEntry {
        byte_size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
        entity_id,
        entity_modified,
        max_block_modified,
        previous_remote_etags: Vec::new(),
        relative_path: remote_path.to_owned(),
        remote_etag,
        resolved_remote_path: None,
        source_digest,
        sync_generation: ctx.effective_generation,
        synced_at,
    };
    if let Some(previous) = previous_entry {
        entry.inherit_prior_etags(previous);
    }
    ctx.baseline_state
        .entries
        .insert(remote_path.to_owned(), entry);
    outcome.baseline_dirty = true;
    Ok(())
}

/// Maps an allowlisted Phase 0 remote path to its [`VaultSharedFileTarget`].
#[must_use]
fn target_for_remote_path(remote_path: &str) -> VaultSharedFileTarget<'_> {
    match shared_settings_plugin_id_from_remote_path(remote_path) {
        Some(plugin_id) => VaultSharedFileTarget::Plugin(plugin_id),
        None => VaultSharedFileTarget::Global,
    }
}

/// Deterministically resolves a merged shared settings candidate that exceeded synced size or
/// block bounds by falling back first to standard `NOM Sync 1.0.0` (Layer 2 winner per Top-Level
/// Block without block-internal merge) and then to the deterministic file-level winner between
/// `sanitized_local` and `sanitized_remote`.
fn fallback_shared_merged_bytes_on_overflow<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    remote_path: &str,
    reconcile_input: ReconcileInput<'_>,
    sanitized_local: &[u8],
    sanitized_remote: &[u8],
) -> Vec<u8> {
    let _ = ctx.core_access.with_core(|core| {
        core.record_sync_log_lazy(
            LogLevel::Warn,
            "sync.shared_settings.merge_limit_fallback",
            Some(
                "Merged synced settings exceeded size or block limits; falling back to deterministic winner.",
            ),
            |fields| {
                fields.insert("path".to_owned(), remote_path.to_owned());
            },
        );
        Ok(())
    });
    if let Ok(ReconcileResult::Merged { bytes, .. }) = ctx
        .engine
        .nom_handler
        .reconcile_with_layer2_merger(reconcile_input, None)
    {
        if let Ok(sanitized) = sanitize_local_shared_bytes(remote_path, &bytes) {
            return sanitized;
        }
    }
    select_deterministic_shared_file_winner(remote_path, sanitized_local, sanitized_remote)
}

/// Selects the deterministic, commutative file-level winner between validated local and remote
/// shared settings payloads when merged output exceeds synced file size or block bounds.
#[must_use]
fn select_deterministic_shared_file_winner(
    remote_path: &str,
    sanitized_local: &[u8],
    sanitized_remote: &[u8],
) -> Vec<u8> {
    let (_, local_entity_mod, local_max_mod) =
        extract_nom_baseline_metadata(remote_path, sanitized_local);
    let (_, remote_entity_mod, remote_max_mod) =
        extract_nom_baseline_metadata(remote_path, sanitized_remote);
    let local_key = (local_max_mod, local_entity_mod, sanitized_local);
    let remote_key = (remote_max_mod, remote_entity_mod, sanitized_remote);
    if local_key >= remote_key {
        sanitized_local.to_vec()
    } else {
        sanitized_remote.to_vec()
    }
}

/// Verifies live local shared settings file still matches `expected_revision` (OCC).
fn verify_live_local_shared_revision<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    remote_path: &str,
    expected_revision: &Revision,
) -> Result<bool, SyncError> {
    ctx.core_access.with_core(|core| {
        let live = core
            .read_vault_shared_file_bytes(remote_path)
            .map_err(SyncError::Core)?
            .map(|bytes| Revision::from_bytes(&bytes));
        Ok(live.as_ref() == Some(expected_revision))
    })
}

/// Writes `sanitized` back to local disk with OCC when `sanitized != local_bytes` so
/// non-canonical or disallowed-scope local files converge without infinite re-pushes.
/// Returns `Ok(false)` when a concurrent local edit triggered OCC deferral.
fn write_sanitized_local_if_changed<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    remote_path: &str,
    local_bytes: &[u8],
    sanitized: &[u8],
    local_rev: &Revision,
) -> Result<bool, SyncError> {
    if sanitized == local_bytes {
        return Ok(true);
    }
    let apply_result = ctx.core_access.with_core(|core| {
        Ok(core.apply_synced_vault_shared_file_bytes(remote_path, sanitized, Some(local_rev)))
    })?;
    match apply_result {
        Ok(_) => Ok(true),
        Err(CoreError::RevisionConflict { .. }) => {
            outcome.deferred_occ.push(remote_path.to_owned());
            Ok(false)
        }
        Err(error) => Err(SyncError::Core(error)),
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Arc;

    use stratomicon_library::NomUtcTimestamp;

    use crate::api::CoreApi;
    use crate::clock::{SimulatedClock, SyncClock};
    use crate::runtime::RuntimeMode;
    use crate::settings::{SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions};
    use crate::sync::simulated_remote::SimulatedRemote;

    use super::*;

    static PHASE0_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn utc(raw: &str) -> NomUtcTimestamp {
        NomUtcTimestamp::parse_strict(raw).expect("valid utc")
    }

    #[test]
    fn phase0_local_deletion_of_synced_plugin_settings_propagates_remote_delete_and_detects_edit_delete_conflict(
    ) {
        let seq = PHASE0_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("stratomicon-phase0-delete-{}-{seq}", process::id()));
        let _ = fs::remove_dir_all(&root);
        let vault_dir = root.join("vault");
        let app_dir = root.join("app");
        fs::create_dir_all(&vault_dir).expect("create vault");
        fs::create_dir_all(&app_dir).expect("create app");

        let clock = Arc::new(SimulatedClock::new(utc("2026-06-15T10:00:00Z")));
        let sync_clock: Arc<dyn SyncClock> = clock.clone();
        let mut core = CoreApi::with_clock(RuntimeMode::LocalVault, Arc::clone(&sync_clock));
        let _ = core
            .configure_settings_path(&app_dir.join("settings.json"))
            .expect("configure settings");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");

        let remote = SimulatedRemote::new(Arc::clone(&sync_clock));
        let engine = SyncEngine::new();
        let plugin_remote_path = ".stratomicon/settings/plugins/app-docs.nom";
        let plugin_scope = SettingsScope::plugin("app-docs").expect("plugin scope");

        // 1. Seed a synced per-plugin settings file locally and synchronize it to remote.
        let _ = core
            .settings_set(
                &plugin_scope,
                "editor_mode",
                SettingsValue::String("rich".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("write shared plugin setting");
        let first_summary = engine.sync_once(&mut core, &remote).expect("initial sync");
        assert!(
            first_summary.pushed.iter().any(|p| p == plugin_remote_path),
            "initial sync must push {plugin_remote_path}: {first_summary:?}"
        );
        assert!(
            remote
                .get_object(plugin_remote_path)
                .expect("check seeded remote")
                .is_some(),
            "remote must store synced plugin settings file"
        );

        // 2. Delete the local per-plugin settings file and sync again -> remote MUST be deleted
        //    instead of resurrecting the deleted file locally!
        let local_plugin_file = vault_dir
            .join(".stratomicon")
            .join("settings")
            .join("plugins")
            .join("app-docs.nom");
        assert!(local_plugin_file.is_file());
        fs::remove_file(&local_plugin_file).expect("delete local plugin settings file");

        let delete_summary = engine
            .sync_once(&mut core, &remote)
            .expect("sync after local delete");
        assert!(
            delete_summary
                .deleted_remote
                .iter()
                .any(|p| p == plugin_remote_path),
            "local delete must propagate remote deletion: {delete_summary:?}"
        );
        assert!(
            !delete_summary
                .pulled
                .iter()
                .any(|p| p == plugin_remote_path),
            "local delete must NOT resurrect remote file via pull: {delete_summary:?}"
        );
        assert!(
            !local_plugin_file.exists(),
            "deleted local plugin settings file must stay absent"
        );
        assert!(
            remote
                .get_object(plugin_remote_path)
                .expect("check deleted remote")
                .is_none(),
            "remote plugin settings file must be deleted"
        );
        let baseline_after_delete = core
            .sync_store()
            .expect("sync store")
            .load_baseline_state()
            .expect("load baseline");
        assert!(
            !baseline_after_delete
                .entries
                .contains_key(plugin_remote_path),
            "baseline entry must be removed after propagating delete"
        );

        // 3. Re-seed, sync, then concurrently edit remotely AND delete locally -> must emit
        //    FileEditDeleteConflict without deleting remote or resurrecting locally.
        let _ = clock.advance_seconds(60);
        let _ = core
            .settings_set(
                &plugin_scope,
                "editor_mode",
                SettingsValue::String("rich".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("re-seed shared plugin setting");
        let _ = engine.sync_once(&mut core, &remote).expect("re-sync");
        let remote_v1 = remote
            .get_object(plugin_remote_path)
            .expect("get remote v1")
            .expect("present");

        let _ = clock.advance_seconds(60);
        let remote_v2_text = String::from_utf8(remote_v1.bytes.clone())
            .expect("utf8")
            .replace("2026-06-15T10:01:00Z", "2026-06-15T10:02:00Z")
            .replace("\"rich\"", "\"raw\"");
        let _ = remote
            .put_object(
                plugin_remote_path,
                remote_v2_text.as_bytes(),
                PutCondition::IfMatch(remote_v1.meta.etag),
            )
            .expect("concurrent remote edit");
        fs::remove_file(&local_plugin_file).expect("local delete concurrent with remote edit");

        let conflict_summary = engine
            .sync_once(&mut core, &remote)
            .expect("sync edit/delete conflict");
        assert!(
            conflict_summary.conflicts.iter().any(|report| {
                report.relative_path == plugin_remote_path
                    && report.kind == ConflictKind::FileEditDeleteConflict
            }),
            "concurrent remote edit + local delete must record FileEditDeleteConflict: {conflict_summary:?}"
        );
        assert!(
            !local_plugin_file.exists(),
            "edit/delete conflict must not resurrect local file automatically"
        );
        assert!(
            remote
                .get_object(plugin_remote_path)
                .expect("check remote preserved")
                .is_some(),
            "edit/delete conflict must preserve concurrently edited remote file"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
