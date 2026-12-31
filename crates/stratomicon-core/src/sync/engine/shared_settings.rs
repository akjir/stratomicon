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

use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};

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
    PutCondition, RemoteError, RemoteEtag, RemoteObjectMeta, SyncRemote,
    SHARED_VAULT_SETTINGS_REMOTE_PATH,
};
use crate::sync::store::{
    extract_nom_baseline_metadata, PersistentBaselineEntry, PersistentBaselineState,
    MAX_STORED_SYNC_CONFLICTS,
};

use super::rollback::{
    is_nom_timestamp_rollback_with_baseline_bytes, record_corrupt_remote_nom_log,
    record_rollback_detected_log,
};
use super::types::{SyncCoreAccess, SyncEngine, SYNC_ENGINE_HANDLER_ID};

/// Result produced by Phase 0 multi-file shared settings sync before Phase 1 content sync begins.
#[derive(Default)]
pub(super) struct Phase0Outcome {
    /// True when `baseline_state` was modified during Phase 0.
    pub(super) baseline_dirty: bool,
    /// Allowlisted shared settings paths that synchronized cleanly and may clear prior conflicts.
    pub(super) cleanly_synced: BTreeSet<String>,
    /// Unresolved conflicts recorded during Phase 0 (with blobs already streamed to store).
    pub(super) conflicts: Vec<SyncConflictReport>,
    /// Allowlisted shared settings paths deferred due to concurrent local OCC edits.
    pub(super) deferred_occ: Vec<String>,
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
    pub(super) unresolved_rollback_paths: &'a BTreeSet<String>,
    pub(super) vault_rollback_detected: bool,
}

/// Runs Phase 0 synchronization across `.stratomicon/settings.nom` and all allowlisted
/// `.stratomicon/settings/plugins/<plugin_id>.nom` files before Phase 1 vault sync.
pub(super) fn sync_shared_vault_settings_phase0<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
) -> Result<Phase0Outcome, SyncError> {
    let mut outcome = Phase0Outcome::default();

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

    for remote_path in all_paths
        .into_iter()
        .take(MAX_SETTINGS_SCOPES.saturating_add(1))
    {
        outcome.handled_paths.insert(remote_path.clone());
        let remote_meta = remote_metas.get(&remote_path).cloned();
        sync_one_shared_settings_file(ctx, &mut outcome, &remote_path, remote_meta)?;
    }

    Ok(outcome)
}

/// Synchronizes one allowlisted shared settings file (`.stratomicon/settings.nom` or
/// `.stratomicon/settings/plugins/<plugin_id>.nom`).
fn sync_one_shared_settings_file<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    remote_path: &str,
    remote_meta: Option<RemoteObjectMeta>,
) -> Result<(), SyncError> {
    let target = target_for_remote_path(remote_path);

    // 1. Read local bytes safely; fail closed without deleting or pushing on corrupt local file.
    let (local_bytes, local_warning) = ctx.core_access.with_core(|core| {
        let warning = core.vault_shared_file_warning(remote_path);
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
                return Ok((None, Some("vault_shared_too_large")));
            }
            Err(error) => return Err(SyncError::Core(error)),
        };
        Ok((bytes, warning))
    })?;

    if local_warning.is_some()
        || local_bytes
            .as_deref()
            .is_some_and(|bytes| StoredNomSettings::parse_bytes_for(bytes, target).is_err())
    {
        let _ = ctx.core_access.with_core(|core| {
            core.record_sync_log_lazy(
                LogLevel::Warn,
                "sync.shared_settings.local_corrupt",
                Some("Skipping Phase 0 sync because local synced settings file failed validation."),
                |fields| {
                    fields.insert("path".to_owned(), remote_path.to_owned());
                },
            );
            Ok(())
        });
        return Ok(());
    }

    let baseline = ctx.baseline_state.entries.get(remote_path).cloned();
    let unresolved_rollback = ctx.unresolved_rollback_paths.contains(remote_path);

    let etag_rolled_back = baseline.as_ref().is_some_and(|base| {
        remote_meta
            .as_ref()
            .is_some_and(|meta| base.has_prior_etag(&meta.etag))
    });
    if ctx.vault_rollback_detected || unresolved_rollback || etag_rolled_back {
        if !ctx.vault_rollback_detected && !unresolved_rollback && etag_rolled_back {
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
        (None, Some(_), base) => {
            handle_remote_only_shared(ctx, outcome, remote_path, base.as_ref())
        }
        (Some(local), Some(meta), base) => {
            handle_both_present_shared(ctx, outcome, remote_path, &local, &meta, base.as_ref())
        }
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
            match ctx.remote.put_object(
                remote_path,
                &sanitized,
                PutCondition::IfMatch(base.remote_etag.clone()),
            ) {
                Ok(new_etag) => {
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
                        remote_path,
                        local_bytes,
                        Some(base),
                        2,
                        true,
                    );
                }
                Err(error) => return Err(SyncError::Remote(error)),
            }
        }
    }

    reconcile_shared_with_cas_retry(ctx, outcome, remote_path, local_bytes, baseline, 1, false)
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
    match ctx
        .remote
        .put_object(remote_path, &sanitized, PutCondition::IfNoneMatch)
    {
        Ok(new_etag) => {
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
                remote_path,
                local_bytes,
                baseline,
                2,
                true,
            )
        }
        Err(error) => Err(SyncError::Remote(error)),
    }
}

/// Pulls one shared settings file onto a device that does not yet have a local copy.
fn handle_remote_only_shared<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    remote_path: &str,
    baseline: Option<&PersistentBaselineEntry>,
) -> Result<(), SyncError> {
    let Some(remote_obj) = ctx.remote.get_object(remote_path)? else {
        return Ok(());
    };
    let remote_bytes = remote_obj.bytes;
    let remote_etag = remote_obj.meta.etag;

    if let Some(base) = baseline {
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
    }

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

    save_shared_baseline(ctx, outcome, remote_path, &sanitized, remote_etag, baseline)?;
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
        ctx.remote.get_object(remote_path)?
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
    remote_path: &str,
    local_bytes: &[u8],
    baseline: Option<&PersistentBaselineEntry>,
    start_attempt: usize,
    treat_local_identical_as_push: bool,
) -> Result<(), SyncError> {
    let max_attempts = ctx.engine.max_publish_attempts();
    let local_rev = Revision::from_bytes(local_bytes);
    let base_bytes = load_shared_baseline_bytes(ctx, baseline)?;
    let merger = SettingsBlockMerger::new();
    let empty_resolutions = BTreeMap::new();

    for attempt in start_attempt..=max_attempts {
        let Some(remote_obj) = ctx.remote.get_object(remote_path)? else {
            let sanitized = sanitize_local_shared_bytes(remote_path, local_bytes)?;
            match ctx
                .remote
                .put_object(remote_path, &sanitized, PutCondition::IfNoneMatch)
            {
                Ok(new_etag) => {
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
        let now_utc = ctx.core_access.with_core(|core| Ok(core.now_utc()))?;
        let reconcile_input = ReconcileInput {
            baseline: base_bytes.as_deref(),
            deletion_resolutions: &empty_resolutions,
            local: local_bytes,
            mode: ctx.engine.config.cleanup_mode,
            now_utc: now_utc.to_utc_seconds(),
            relative_path: remote_path,
            remote: &sanitized_remote,
            retention_days: ctx.retention_days,
        };
        let reconciled = ctx
            .engine
            .nom_handler
            .reconcile_with_layer2_merger(reconcile_input, Some(&merger))?;

        match reconciled {
            ReconcileResult::Conflict(mut report) => {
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
            ReconcileResult::Merged {
                bytes: merged_bytes,
                ..
            } => {
                let final_bytes = sanitize_local_shared_bytes(remote_path, &merged_bytes)?;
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
                        Ok(new_etag) => new_etag,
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

                if final_bytes != local_bytes {
                    let apply_result = ctx.core_access.with_core(|core| {
                        Ok(core.apply_synced_vault_shared_file_bytes(
                            remote_path,
                            &final_bytes,
                            Some(&local_rev),
                        ))
                    })?;
                    match apply_result {
                        Ok(_) => {}
                        Err(CoreError::RevisionConflict { .. }) => {
                            outcome.deferred_occ.push(remote_path.to_owned());
                            return Ok(());
                        }
                        Err(error) => return Err(SyncError::Core(error)),
                    }
                }

                save_shared_baseline(
                    ctx,
                    outcome,
                    remote_path,
                    &final_bytes,
                    final_etag,
                    baseline,
                )?;
                if treat_local_identical_as_push && final_bytes == local_bytes {
                    outcome.pushed.push(remote_path.to_owned());
                } else {
                    outcome.merged.push(remote_path.to_owned());
                }
                outcome.cleanly_synced.insert(remote_path.to_owned());
                return Ok(());
            }
        }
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
    let base_bytes = load_shared_baseline_bytes(ctx, Some(base))?;
    let timestamp_rolled_back = !etag_rolled_back
        && is_nom_timestamp_rollback_with_baseline_bytes(
            base,
            base_bytes.as_deref(),
            remote_ast.as_ref(),
        );
    if !etag_rolled_back && !timestamp_rolled_back {
        return Ok(false);
    }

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

/// Loads stored baseline bytes for one shared settings file when tracked.
fn load_shared_baseline_bytes<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    baseline: Option<&PersistentBaselineEntry>,
) -> Result<Option<Vec<u8>>, SyncError> {
    match baseline {
        Some(entry) => ctx
            .core_access
            .with_core(|core| core.sync_store()?.read_baseline_bytes(entry)),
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

/// Streams conflict side blobs to content-addressed storage and appends `report` to `outcome`.
fn record_shared_conflict<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    report: SyncConflictReport,
    base: Option<&[u8]>,
    local: Option<&[u8]>,
    remote: Option<&[u8]>,
) -> Result<(), SyncError> {
    if outcome.conflicts.len() < MAX_STORED_SYNC_CONFLICTS {
        ctx.core_access.with_core(|core| {
            core.sync_store()?
                .write_conflict_blobs(base, local, remote)?;
            Ok(())
        })?;
        outcome.conflicts.push(report);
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

/// Writes baseline blob and updates `baseline_state.entries` for one shared settings file.
fn save_shared_baseline<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    remote_path: &str,
    bytes: &[u8],
    remote_etag: RemoteEtag,
    previous_entry: Option<&PersistentBaselineEntry>,
) -> Result<(), SyncError> {
    let (source_digest, synced_at) = ctx.core_access.with_core(|core| {
        let digest = core.sync_store()?.write_baseline_blob(bytes)?;
        Ok((digest, core.now_utc()))
    })?;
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
