// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Phase 0 shared vault settings synchronization (`.stratomicon/config.nom`, `STRAT-CONFIG-015`).
//!
//! Executes before Phase 1 vault content synchronization so freshly synchronized
//! `core.excluded_paths` and `sync.tombstone_retention_days` govern the same sync cycle.
//! Routes exclusively through [`crate::settings`] (bypassing `SQLite` indexing, `HistoryStore`,
//! `core.excluded_paths`, and entity move planning), reconciles concurrent edits with
//! [`SettingsBlockMerger`] (`NOM-SYNC-017`), and strips disallowed privilege scopes on every
//! inbound payload.

use std::collections::BTreeMap;

use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};

use crate::error::CoreError;
use crate::logging::LogLevel;
use crate::revision::Revision;
use crate::settings::{SettingsBlockMerger, StoredNomSettings};
use crate::sync::conflict::{ConflictKind, SyncConflictBuilder, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::handler::{ReconcileInput, ReconcileResult};
use crate::sync::remote::{
    PutCondition, RemoteError, RemoteEtag, RemoteObjectMeta, SyncRemote,
    SHARED_VAULT_CONFIG_REMOTE_PATH,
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

/// Result produced by Phase 0 shared settings sync before Phase 1 content sync begins.
#[derive(Default)]
pub(super) struct Phase0Outcome {
    /// True when `baseline_state` was modified during Phase 0.
    pub(super) baseline_dirty: bool,
    /// True when `.stratomicon/config.nom` synchronized cleanly and prior conflicts may clear.
    pub(super) cleanly_synced: bool,
    /// Unresolved conflicts recorded during Phase 0 (with blobs already streamed to store).
    pub(super) conflicts: Vec<SyncConflictReport>,
    /// True when a concurrent local settings edit triggered OCC deferral.
    pub(super) deferred_occ: bool,
    /// True when local and remote `.stratomicon/config.nom` were reconciled and merged.
    pub(super) merged: bool,
    /// True when remote `.stratomicon/config.nom` was pulled locally.
    pub(super) pulled: bool,
    /// True when local `.stratomicon/config.nom` was pushed remotely.
    pub(super) pushed: bool,
    /// True when Phase 0 detected Layer A/B/C rollback on `.stratomicon/config.nom`.
    pub(super) rollback_detected: bool,
    /// True when `.stratomicon/config.nom` was already identical across local and remote.
    pub(super) unchanged: bool,
}

/// Parameters passed into [`sync_shared_vault_settings_phase0`].
pub(super) struct Phase0Context<'a, A: SyncCoreAccess> {
    pub(super) baseline_state: &'a mut PersistentBaselineState,
    pub(super) core_access: &'a mut A,
    pub(super) effective_generation: u64,
    pub(super) engine: &'a SyncEngine,
    pub(super) remote: &'a dyn SyncRemote,
    pub(super) retention_days: i64,
    pub(super) unresolved_rollback: bool,
    pub(super) vault_rollback_detected: bool,
}

/// Runs Phase 0 synchronization for `<vault>/.stratomicon/config.nom` before Phase 1 vault sync.
pub(super) fn sync_shared_vault_settings_phase0<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
) -> Result<Phase0Outcome, SyncError> {
    let mut outcome = Phase0Outcome::default();

    // 1. Read local `.stratomicon/config.nom` safely; fail closed without deleting or pushing on corrupt local file.
    let (local_bytes, local_warning) = ctx.core_access.with_core(|core| {
        let warning = core.vault_shared_settings_warning();
        let bytes = match core.read_vault_shared_settings_bytes() {
            Ok(bytes) => bytes,
            Err(CoreError::ConfigFileTooLarge { .. }) => {
                core.record_sync_log_lazy(
                    LogLevel::Warn,
                    "sync.shared_settings.local_corrupt",
                    Some("Local .stratomicon/config.nom exceeds maximum synced settings size."),
                    |_| {},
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
            .is_some_and(|bytes| StoredNomSettings::parse_bytes(bytes).is_err())
    {
        let _ = ctx.core_access.with_core(|core| {
            core.record_sync_log_lazy(
                LogLevel::Warn,
                "sync.shared_settings.local_corrupt",
                Some("Skipping Phase 0 sync because local .stratomicon/config.nom failed validation."),
                |_| {},
            );
            Ok(())
        });
        return Ok(outcome);
    }

    let baseline = ctx
        .baseline_state
        .entries
        .get(SHARED_VAULT_CONFIG_REMOTE_PATH)
        .cloned();

    // 2. Lightweight metadata probe (`HEAD` / O(1) map lookup) avoiding body transfers when absent/unchanged.
    let remote_meta = ctx.remote.head_object(SHARED_VAULT_CONFIG_REMOTE_PATH)?;

    let etag_rolled_back = baseline.as_ref().is_some_and(|base| {
        remote_meta
            .as_ref()
            .is_some_and(|meta| base.has_prior_etag(&meta.etag))
    });
    if ctx.vault_rollback_detected || ctx.unresolved_rollback || etag_rolled_back {
        if !ctx.vault_rollback_detected && !ctx.unresolved_rollback && etag_rolled_back {
            record_rollback_detected_log(
                ctx.core_access,
                "prior_etag",
                Some(SHARED_VAULT_CONFIG_REMOTE_PATH),
                baseline
                    .as_ref()
                    .and_then(|entry| entry.entity_id.as_deref()),
                None,
                None,
            )?;
        }
        handle_shared_under_rollback(
            ctx,
            &mut outcome,
            local_bytes.as_deref(),
            remote_meta.as_ref(),
            baseline.as_ref(),
        )?;
        return Ok(outcome);
    }

    match (local_bytes, remote_meta, baseline) {
        (None, None, None) => Ok(outcome),
        (None, None, Some(_)) => {
            let _ = ctx
                .baseline_state
                .entries
                .remove(SHARED_VAULT_CONFIG_REMOTE_PATH);
            outcome.baseline_dirty = true;
            outcome.cleanly_synced = true;
            Ok(outcome)
        }
        (Some(local), None, base) => {
            handle_local_only_shared(ctx, &mut outcome, &local, base.as_ref())?;
            Ok(outcome)
        }
        (None, Some(_), base) => {
            handle_remote_only_shared(ctx, &mut outcome, base.as_ref())?;
            Ok(outcome)
        }
        (Some(local), Some(meta), base) => {
            handle_both_present_shared(ctx, &mut outcome, &local, &meta, base.as_ref())?;
            Ok(outcome)
        }
    }
}

/// Handles `.stratomicon/config.nom` when both local and remote copies are present.
fn handle_both_present_shared<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    local_bytes: &[u8],
    remote_meta: &RemoteObjectMeta,
    baseline: Option<&PersistentBaselineEntry>,
) -> Result<(), SyncError> {
    let local_rev = Revision::from_bytes(local_bytes);
    let local_changed = baseline.is_none_or(|base| base.source_digest != local_rev);
    let remote_changed = baseline.is_none_or(|base| base.remote_etag != remote_meta.etag);

    if !local_changed && !remote_changed {
        outcome.unchanged = true;
        outcome.cleanly_synced = true;
        return Ok(());
    }

    if local_changed && !remote_changed {
        if let Some(base) = baseline {
            let sanitized = sanitize_local_shared_bytes(local_bytes)?;
            match ctx.remote.put_object(
                SHARED_VAULT_CONFIG_REMOTE_PATH,
                &sanitized,
                PutCondition::IfMatch(base.remote_etag.clone()),
            ) {
                Ok(new_etag) => {
                    save_shared_baseline(ctx, outcome, &sanitized, new_etag, Some(base))?;
                    outcome.pushed = true;
                    outcome.cleanly_synced = true;
                    return Ok(());
                }
                Err(RemoteError::PreconditionFailed { .. }) => {
                    let max_attempts = ctx.engine.max_publish_attempts();
                    if max_attempts <= 1 {
                        return Err(SyncError::PublishRetriesExhausted {
                            attempts: 1,
                            relative_path: SHARED_VAULT_CONFIG_REMOTE_PATH.to_owned(),
                        });
                    }
                    return reconcile_shared_with_cas_retry(
                        ctx,
                        outcome,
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

    reconcile_shared_with_cas_retry(ctx, outcome, local_bytes, baseline, 1, false)
}

/// Handles `.stratomicon/config.nom` present locally while absent remotely.
fn handle_local_only_shared<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    local_bytes: &[u8],
    baseline: Option<&PersistentBaselineEntry>,
) -> Result<(), SyncError> {
    let local_rev = Revision::from_bytes(local_bytes);
    if let Some(base) = baseline {
        if base.source_digest == local_rev {
            let delete_result = ctx
                .core_access
                .with_core(|core| Ok(core.delete_synced_vault_shared_file(Some(&local_rev))))?;
            match delete_result {
                Ok(()) => {
                    let _ = ctx
                        .baseline_state
                        .entries
                        .remove(SHARED_VAULT_CONFIG_REMOTE_PATH);
                    outcome.baseline_dirty = true;
                    outcome.cleanly_synced = true;
                }
                Err(CoreError::RevisionConflict { .. }) => {
                    outcome.deferred_occ = true;
                }
                Err(error) => return Err(SyncError::Core(error)),
            }
            return Ok(());
        }
    }

    let sanitized = sanitize_local_shared_bytes(local_bytes)?;
    match ctx.remote.put_object(
        SHARED_VAULT_CONFIG_REMOTE_PATH,
        &sanitized,
        PutCondition::IfNoneMatch,
    ) {
        Ok(new_etag) => {
            save_shared_baseline(ctx, outcome, &sanitized, new_etag, baseline)?;
            outcome.pushed = true;
            outcome.cleanly_synced = true;
            Ok(())
        }
        Err(RemoteError::PreconditionFailed { .. }) => {
            let max_attempts = ctx.engine.max_publish_attempts();
            if max_attempts <= 1 {
                return Err(SyncError::PublishRetriesExhausted {
                    attempts: 1,
                    relative_path: SHARED_VAULT_CONFIG_REMOTE_PATH.to_owned(),
                });
            }
            reconcile_shared_with_cas_retry(ctx, outcome, local_bytes, baseline, 2, true)
        }
        Err(error) => Err(SyncError::Remote(error)),
    }
}

/// Pulls `.stratomicon/config.nom` onto a device that does not yet have a local copy.
fn handle_remote_only_shared<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    baseline: Option<&PersistentBaselineEntry>,
) -> Result<(), SyncError> {
    let Some(remote_obj) = ctx.remote.get_object(SHARED_VAULT_CONFIG_REMOTE_PATH)? else {
        return Ok(());
    };
    let remote_bytes = remote_obj.bytes;
    let remote_etag = remote_obj.meta.etag;

    if let Some(base) = baseline {
        if check_and_record_shared_rollback(ctx, outcome, base, None, &remote_bytes, &remote_etag)?
        {
            return Ok(());
        }
    }

    let sanitized = match parse_and_sanitize_remote_shared(&remote_bytes) {
        Ok(bytes) => bytes,
        Err(detail) => {
            record_corrupt_remote_shared(ctx, outcome, None, &remote_bytes, &remote_etag, &detail)?;
            return Ok(());
        }
    };

    // Guard against a concurrent local settings creation while the GET was in flight.
    let applied = ctx.core_access.with_core(|core| {
        if core
            .read_vault_shared_settings_bytes()
            .map_err(SyncError::Core)?
            .is_some()
        {
            return Ok(false);
        }
        let _ = core
            .apply_synced_vault_shared_bytes(&sanitized, None)
            .map_err(SyncError::Core)?;
        Ok(true)
    })?;
    if !applied {
        outcome.deferred_occ = true;
        return Ok(());
    }

    save_shared_baseline(ctx, outcome, &sanitized, remote_etag, baseline)?;
    outcome.pulled = true;
    outcome.cleanly_synced = true;
    Ok(())
}

/// Evaluates `.stratomicon/config.nom` under rollback without mutating local or remote state.
fn handle_shared_under_rollback<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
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
                outcome.unchanged = true;
                outcome.cleanly_synced = true;
            }
        }
        return Ok(());
    }
    let remote_dl = if remote_meta.is_some() {
        ctx.remote.get_object(SHARED_VAULT_CONFIG_REMOTE_PATH)?
    } else {
        None
    };
    let base_bytes = load_shared_baseline_bytes(ctx, Some(base))?;
    let detected_at = ctx.core_access.with_core(|core| Ok(core.now_utc()))?;
    let detail = if remote_dl.is_none() {
        "Remote sync generation rolled back and .stratomicon/config.nom is missing remotely; local synced settings preserved."
    } else {
        "Remote sync generation rolled back for .stratomicon/config.nom; newer local synced settings preserved."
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
        detail,
        entity_id: base.entity_id.clone(),
        handler_id: SYNC_ENGINE_HANDLER_ID,
        kind: ConflictKind::SyncGenerationRollback,
        local_bytes,
        local_path: None,
        relative_path: SHARED_VAULT_CONFIG_REMOTE_PATH,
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

/// Reconciles local and remote `.stratomicon/config.nom` via [`SettingsBlockMerger`] with bounded
/// CAS retry (`If-Match` / `If-None-Match`), security scope stripping, and local OCC checks.
fn reconcile_shared_with_cas_retry<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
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
        let Some(remote_obj) = ctx.remote.get_object(SHARED_VAULT_CONFIG_REMOTE_PATH)? else {
            let sanitized = sanitize_local_shared_bytes(local_bytes)?;
            match ctx.remote.put_object(
                SHARED_VAULT_CONFIG_REMOTE_PATH,
                &sanitized,
                PutCondition::IfNoneMatch,
            ) {
                Ok(new_etag) => {
                    save_shared_baseline(ctx, outcome, &sanitized, new_etag, baseline)?;
                    outcome.pushed = true;
                    outcome.cleanly_synced = true;
                    return Ok(());
                }
                Err(RemoteError::PreconditionFailed { .. }) if attempt < max_attempts => continue,
                Err(RemoteError::PreconditionFailed { .. }) => {
                    return Err(SyncError::PublishRetriesExhausted {
                        attempts: attempt,
                        relative_path: SHARED_VAULT_CONFIG_REMOTE_PATH.to_owned(),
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
                base,
                Some(local_bytes),
                &remote_bytes,
                &remote_etag,
            )? {
                return Ok(());
            }
        }

        let sanitized_remote = match parse_and_sanitize_remote_shared(&remote_bytes) {
            Ok(bytes) => bytes,
            Err(detail) => {
                record_corrupt_remote_shared(
                    ctx,
                    outcome,
                    Some(local_bytes),
                    &remote_bytes,
                    &remote_etag,
                    &detail,
                )?;
                return Ok(());
            }
        };

        if local_bytes == remote_bytes {
            save_shared_baseline(ctx, outcome, &sanitized_remote, remote_etag, baseline)?;
            outcome.unchanged = true;
            outcome.cleanly_synced = true;
            return Ok(());
        }

        // Single-sided remote update: local unchanged since baseline.
        if baseline.is_some_and(|base| base.source_digest == local_rev) {
            let apply_result = ctx.core_access.with_core(|core| {
                Ok(core.apply_synced_vault_shared_bytes(&sanitized_remote, Some(&local_rev)))
            })?;
            match apply_result {
                Ok(_) => {
                    save_shared_baseline(ctx, outcome, &sanitized_remote, remote_etag, baseline)?;
                    outcome.pulled = true;
                    outcome.cleanly_synced = true;
                }
                Err(CoreError::RevisionConflict { .. }) => {
                    outcome.deferred_occ = true;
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
            relative_path: SHARED_VAULT_CONFIG_REMOTE_PATH,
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
                let final_bytes = sanitize_local_shared_bytes(&merged_bytes)?;
                if !verify_live_local_shared_revision(ctx, &local_rev)? {
                    outcome.deferred_occ = true;
                    return Ok(());
                }

                let final_etag = if final_bytes == remote_bytes {
                    remote_etag
                } else {
                    match ctx.remote.put_object(
                        SHARED_VAULT_CONFIG_REMOTE_PATH,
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
                                relative_path: SHARED_VAULT_CONFIG_REMOTE_PATH.to_owned(),
                            });
                        }
                        Err(error) => return Err(SyncError::Remote(error)),
                    }
                };

                if final_bytes != local_bytes {
                    let apply_result = ctx.core_access.with_core(|core| {
                        Ok(core.apply_synced_vault_shared_bytes(&final_bytes, Some(&local_rev)))
                    })?;
                    match apply_result {
                        Ok(_) => {}
                        Err(CoreError::RevisionConflict { .. }) => {
                            outcome.deferred_occ = true;
                            return Ok(());
                        }
                        Err(error) => return Err(SyncError::Core(error)),
                    }
                }

                save_shared_baseline(ctx, outcome, &final_bytes, final_etag, baseline)?;
                if treat_local_identical_as_push && final_bytes == local_bytes {
                    outcome.pushed = true;
                } else {
                    outcome.merged = true;
                }
                outcome.cleanly_synced = true;
                return Ok(());
            }
        }
    }

    Err(SyncError::PublishRetriesExhausted {
        attempts: max_attempts,
        relative_path: SHARED_VAULT_CONFIG_REMOTE_PATH.to_owned(),
    })
}

/// Checks Layer B prior-`ETag` and Layer C `.nom` monotonic timestamp rollback on remote bytes.
fn check_and_record_shared_rollback<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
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
        Some(SHARED_VAULT_CONFIG_REMOTE_PATH),
        base.entity_id.as_deref(),
        None,
        None,
    )?;
    let detected_at = ctx.core_access.with_core(|core| Ok(core.now_utc()))?;
    let report = SyncConflictReport::build(SyncConflictBuilder {
        base_bytes: base_bytes.as_deref(),
        block_ids: Vec::new(),
        conflict_copy_path: None,
        detected_at,
        detail: "Remote .stratomicon/config.nom regressed to an older revision; local synced settings preserved.",
        entity_id: base.entity_id.clone(),
        handler_id: SYNC_ENGINE_HANDLER_ID,
        kind: ConflictKind::SyncGenerationRollback,
        local_bytes,
        local_path: None,
        relative_path: SHARED_VAULT_CONFIG_REMOTE_PATH,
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

/// Loads stored baseline bytes for `.stratomicon/config.nom` when tracked.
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

/// Validates and security-strips an inbound remote `.stratomicon/config.nom` payload.
fn parse_and_sanitize_remote_shared(bytes: &[u8]) -> Result<Vec<u8>, String> {
    let parsed = StoredNomSettings::parse_bytes(bytes)
        .map_err(|error| format!("Remote .stratomicon/config.nom failed validation: {error}"))?;
    let stripped = parsed.strip_disallowed_scopes();
    let canonical = stripped
        .to_canonical_nom()
        .map_err(|error| format!("Remote .stratomicon/config.nom exceeded bounds: {error}"))?;
    Ok(canonical.into_bytes())
}

/// Records a `CorruptRemoteFile` conflict for an invalid or forged remote `.stratomicon/config.nom`.
fn record_corrupt_remote_shared<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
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
        relative_path: SHARED_VAULT_CONFIG_REMOTE_PATH,
        remote_bytes: Some(remote_bytes),
        remote_etag: Some(remote_etag.as_str().to_owned()),
        remote_path: None,
    });
    record_corrupt_remote_nom_log(
        ctx.core_access,
        SHARED_VAULT_CONFIG_REMOTE_PATH,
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

/// Validates and security-strips local or merged `.stratomicon/config.nom` bytes before upload.
fn sanitize_local_shared_bytes(bytes: &[u8]) -> Result<Vec<u8>, SyncError> {
    let parsed = StoredNomSettings::parse_bytes(bytes).map_err(SyncError::Core)?;
    let stripped = parsed.strip_disallowed_scopes();
    let canonical = stripped.to_canonical_nom().map_err(SyncError::Core)?;
    Ok(canonical.into_bytes())
}

/// Writes baseline blob and updates `baseline_state.entries` for `.stratomicon/config.nom`.
fn save_shared_baseline<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    outcome: &mut Phase0Outcome,
    bytes: &[u8],
    remote_etag: RemoteEtag,
    previous_entry: Option<&PersistentBaselineEntry>,
) -> Result<(), SyncError> {
    let (source_digest, synced_at) = ctx.core_access.with_core(|core| {
        let digest = core.sync_store()?.write_baseline_blob(bytes)?;
        Ok((digest, core.now_utc()))
    })?;
    let (entity_id, entity_modified, max_block_modified) =
        extract_nom_baseline_metadata(SHARED_VAULT_CONFIG_REMOTE_PATH, bytes);
    let mut entry = PersistentBaselineEntry {
        byte_size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
        entity_id,
        entity_modified,
        max_block_modified,
        previous_remote_etags: Vec::new(),
        relative_path: SHARED_VAULT_CONFIG_REMOTE_PATH.to_owned(),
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
        .insert(SHARED_VAULT_CONFIG_REMOTE_PATH.to_owned(), entry);
    outcome.baseline_dirty = true;
    Ok(())
}

/// Verifies live local `<vault>/.stratomicon/config.nom` still matches `expected_revision` (OCC).
fn verify_live_local_shared_revision<A: SyncCoreAccess>(
    ctx: &mut Phase0Context<'_, A>,
    expected_revision: &Revision,
) -> Result<bool, SyncError> {
    ctx.core_access.with_core(|core| {
        let live = core
            .read_vault_shared_settings_bytes()
            .map_err(SyncError::Core)?
            .map(|bytes| Revision::from_bytes(&bytes));
        Ok(live.as_ref() == Some(expected_revision))
    })
}
