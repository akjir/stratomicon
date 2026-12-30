// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Post-resolution synchronization baseline reconciliation helpers updating in-memory
//! [`PersistentBaselineState`] before unified atomic store persistence and single-pass blob GC.
//!
//! Strictly imports only leaf `crate::sync::{conflict, error, remote, resolution, store}` modules
//! and sibling `strategy_exec` (never `sync::engine` or `sync::mod`).

use stratomicon_library::NomUtcTimestamp;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::revision::Revision;
use crate::sync::conflict::{ConflictKind, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::remote::RemoteEtag;
use crate::sync::resolution::SyncConflictResolutionStrategy;
use crate::sync::store::{
    extract_nom_baseline_metadata, PersistentBaselineEntry, PersistentBaselineState, SyncLocalStore,
};

use super::strategy_exec::{read_optional_vault_bytes, ResolvedMutationOutcome};

/// Shared inputs for updating baseline state after `KeepLocal`, `ApplyManualMerge`, or `KeepBoth`.
struct KeepLocalBaselineUpdate<'a> {
    now_utc: NomUtcTimestamp,
    outcome: &'a ResolvedMutationOutcome,
    parsed_remote_etag: Option<RemoteEtag>,
    remote_bytes: Option<&'a [u8]>,
    report: &'a SyncConflictReport,
    strategy: SyncConflictResolutionStrategy,
}

/// Shared inputs for recording a superseded remote baseline entry after conflict resolution.
struct SupersededRemoteBaselineInput<'a> {
    inherited_prior_entry: Option<&'a PersistentBaselineEntry>,
    local_entity_id: Option<&'a str>,
    now_utc: NomUtcTimestamp,
    path: &'a str,
    remote_bytes: Option<&'a [u8]>,
    remote_etag: RemoteEtag,
    remote_revision: Option<&'a str>,
    resolved_remote_path: Option<&'a str>,
}

impl CoreApi {
    /// Computes the updated in-memory [`PersistentBaselineState`] after resolving `report`,
    /// writing any newly referenced baseline blobs and returning `(baseline, dirty)` so the caller
    /// can commit `baseline.json` + `conflicts.json` with a single unified blob GC pass.
    pub(super) fn update_baseline_after_resolution(
        &self,
        report: &SyncConflictReport,
        strategy: SyncConflictResolutionStrategy,
        outcome: &ResolvedMutationOutcome,
        displaced_local_entity_id: Option<&str>,
        remote_bytes: Option<&[u8]>,
        now_utc: NomUtcTimestamp,
    ) -> Result<(PersistentBaselineState, bool), CoreError> {
        let store = self.sync_store()?;
        let mut baseline = store
            .load_baseline_state()
            .map_err(SyncError::into_core_error)?;
        let parsed_remote_etag = report.remote_etag.as_deref().and_then(RemoteEtag::new);
        let mut dirty = false;

        match strategy {
            SyncConflictResolutionStrategy::KeepRemote => {
                let target_entity_id = outcome.entity_id.as_deref().or(report.entity_id.as_deref());
                let remote_baseline_target: Option<(String, Option<String>)> = report
                    .remote_path
                    .as_deref()
                    .filter(|remote_path| *remote_path != outcome.effective_path)
                    .and_then(|remote_path| {
                        let direct_match = match target_entity_id {
                            Some(entity_id) => {
                                let remote_owned =
                                    baseline.entries.get(remote_path).is_some_and(|entry| {
                                        entry.entity_id.as_deref() == Some(entity_id)
                                    });
                                let effective_owned =
                                    baseline.entries.get(&outcome.effective_path).is_some_and(
                                        |entry| entry.entity_id.as_deref() == Some(entity_id),
                                    );
                                remote_owned && !effective_owned
                            }
                            None => {
                                baseline.entries.contains_key(remote_path)
                                    && !baseline.entries.contains_key(&outcome.effective_path)
                            }
                        };
                        if direct_match {
                            return Some((remote_path.to_owned(), None));
                        }
                        let entity_id = target_entity_id?;
                        let anchor_path = baseline
                            .entries
                            .iter()
                            .find(|(_, entry)| {
                                entry.entity_id.as_deref() == Some(entity_id)
                                    && entry.resolved_remote_path.as_deref() == Some(remote_path)
                            })
                            .map(|(path, _)| path.clone())?;
                        Some((anchor_path, Some(remote_path.to_owned())))
                    });

                if let Some((baseline_path, resolved_remote_path)) = remote_baseline_target {
                    // Local moved the file while remote stayed at `remote_path`; update the
                    // tracked baseline entry (direct or anchored) without creating a duplicate.
                    if let (Some(bytes), Some(etag)) = (remote_bytes, parsed_remote_etag) {
                        let digest = store
                            .write_baseline_blob(bytes)
                            .map_err(SyncError::into_core_error)?;
                        let previous = baseline.entries.get(&baseline_path).cloned();
                        let (entity_id, entity_modified, max_block_modified) =
                            extract_nom_baseline_metadata(&baseline_path, bytes);
                        let mut entry = PersistentBaselineEntry {
                            byte_size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
                            entity_id,
                            entity_modified,
                            max_block_modified,
                            previous_remote_etags: Vec::new(),
                            relative_path: baseline_path.clone(),
                            remote_etag: etag,
                            resolved_remote_path,
                            source_digest: digest,
                            sync_generation: baseline.last_sync_generation,
                            synced_at: now_utc,
                        };
                        if let Some(prev) = previous.as_ref() {
                            entry.inherit_prior_etags(prev);
                        }
                        baseline.entries.insert(baseline_path, entry);
                        dirty = true;
                    }
                } else {
                    let removed_previous =
                        if let Some(ref relocated_from) = outcome.relocated_from_path {
                            baseline.entries.remove(relocated_from)
                        } else if report.relative_path == outcome.effective_path {
                            None
                        } else {
                            remove_matching_baseline_entry(
                                &mut baseline,
                                &report.relative_path,
                                report.entity_id.as_deref(),
                                false,
                            )
                        };
                    if removed_previous.is_some() {
                        dirty = true;
                    }
                    let local_entity_id_at_path = |relative_path: &str| {
                        read_optional_vault_bytes(self, relative_path)
                            .ok()
                            .flatten()
                            .and_then(|bytes| {
                                extract_nom_baseline_metadata(relative_path, &bytes).0
                            })
                    };
                    if reconcile_keep_remote_baseline_move_sources(
                        &mut baseline,
                        report,
                        outcome,
                        displaced_local_entity_id,
                        &local_entity_id_at_path,
                    ) {
                        dirty = true;
                    }
                    if outcome.revision.is_none() {
                        if remove_matching_baseline_entry(
                            &mut baseline,
                            &outcome.effective_path,
                            report.entity_id.as_deref(),
                            true,
                        )
                        .is_some()
                        {
                            dirty = true;
                        }
                    } else if let (Some(bytes), Some(etag)) = (remote_bytes, parsed_remote_etag) {
                        let digest = store
                            .write_baseline_blob(bytes)
                            .map_err(SyncError::into_core_error)?;
                        let (entity_id, entity_modified, max_block_modified) =
                            extract_nom_baseline_metadata(&outcome.effective_path, bytes);
                        let target_owned_by_other = entity_id.as_deref().is_some()
                            && baseline
                                .entries
                                .get(&outcome.effective_path)
                                .is_some_and(|existing| existing.entity_id != entity_id);
                        let (insert_path, resolved_remote_path, mut previous) =
                            if target_owned_by_other
                                && report.relative_path != outcome.effective_path
                                && baseline
                                    .entries
                                    .get(&report.relative_path)
                                    .is_none_or(|existing| existing.entity_id == entity_id)
                            {
                                let prior = baseline
                                    .entries
                                    .get(&report.relative_path)
                                    .cloned()
                                    .or(removed_previous);
                                (
                                    report.relative_path.clone(),
                                    Some(outcome.effective_path.clone()),
                                    prior,
                                )
                            } else {
                                let existing_same = baseline
                                    .entries
                                    .get(&outcome.effective_path)
                                    .filter(|existing| {
                                        entity_id.is_none() || existing.entity_id == entity_id
                                    })
                                    .cloned();
                                (
                                    outcome.effective_path.clone(),
                                    None,
                                    existing_same.or(removed_previous),
                                )
                            };
                        if report.kind != ConflictKind::DuplicateEntityId {
                            if let Some(ref tracked_id) = entity_id {
                                let (_, inherited_dup) = reconcile_duplicate_entity_baselines(
                                    &mut baseline,
                                    tracked_id,
                                    &insert_path,
                                    &local_entity_id_at_path,
                                );
                                if previous.is_none() {
                                    previous = inherited_dup;
                                }
                            }
                        }
                        let mut entry = PersistentBaselineEntry {
                            byte_size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
                            entity_id,
                            entity_modified,
                            max_block_modified,
                            previous_remote_etags: Vec::new(),
                            relative_path: insert_path.clone(),
                            remote_etag: etag,
                            resolved_remote_path,
                            source_digest: digest,
                            sync_generation: baseline.last_sync_generation,
                            synced_at: now_utc,
                        };
                        if let Some(prev) = previous.as_ref() {
                            entry.inherit_prior_etags(prev);
                        }
                        baseline.entries.insert(insert_path, entry);
                        dirty = true;
                    }
                }
            }
            SyncConflictResolutionStrategy::KeepLocal
            | SyncConflictResolutionStrategy::ApplyManualMerge
            | SyncConflictResolutionStrategy::KeepBoth => {
                dirty = update_baseline_after_keep_local_or_merge(
                    store,
                    &mut baseline,
                    KeepLocalBaselineUpdate {
                        now_utc,
                        outcome,
                        parsed_remote_etag,
                        remote_bytes,
                        report,
                        strategy,
                    },
                    |relative_path| {
                        read_optional_vault_bytes(self, relative_path)
                            .ok()
                            .flatten()
                            .and_then(|bytes| {
                                extract_nom_baseline_metadata(relative_path, &bytes).0
                            })
                    },
                )?;
            }
        }

        Ok((baseline, dirty))
    }
}

/// Advances an existing baseline entry's `remote_etag` while recording its prior `ETag` history.
fn advance_baseline_entry_etag(
    baseline: &mut PersistentBaselineState,
    key: &str,
    etag: RemoteEtag,
) -> bool {
    let Some(entry) = baseline.entries.get_mut(key) else {
        return false;
    };
    if entry.remote_etag == etag {
        return false;
    }
    let previous = entry.clone();
    entry.remote_etag = etag;
    entry.inherit_prior_etags(&previous);
    true
}

/// Locates the baseline map key owned by `target_entity_id` across preferred `candidates` and any
/// anchored `resolved_remote_path` entry matching `remote_target_path`.
fn find_baseline_key_for_entity(
    baseline: &PersistentBaselineState,
    candidates: &[&str],
    target_entity_id: Option<&str>,
    remote_target_path: &str,
) -> Option<String> {
    if let Some(entity_id) = target_entity_id {
        if let Some(found) = candidates.iter().find(|candidate| {
            baseline
                .entries
                .get(**candidate)
                .is_some_and(|entry| entry.entity_id.as_deref() == Some(entity_id))
        }) {
            return Some((*found).to_owned());
        }
        if let Some((path, _)) = baseline.entries.iter().find(|(_, entry)| {
            entry.entity_id.as_deref() == Some(entity_id)
                && entry.resolved_remote_path.as_deref() == Some(remote_target_path)
        }) {
            return Some(path.clone());
        }
        return baseline
            .entries
            .iter()
            .find(|(_, entry)| entry.entity_id.as_deref() == Some(entity_id))
            .map(|(path, _)| path.clone());
    }
    if let Some(found) = candidates.iter().find(|candidate| {
        baseline
            .entries
            .get(**candidate)
            .is_some_and(|entry| entry.resolved_remote_path.as_deref() == Some(remote_target_path))
    }) {
        return Some((*found).to_owned());
    }
    candidates
        .iter()
        .find(|candidate| baseline.entries.contains_key(**candidate))
        .map(|candidate| (*candidate).to_owned())
}

/// Enforces the single-owner baseline invariant for `tracked_entity_id` before writing a baseline
/// entry at `owner_path`: removes duplicate entries referencing `owner_path` or the same live
/// local entity, and demotes distinct orphaned remote copies to unowned pending-delete entries
/// (`entity_id = None`) while returning one prior entry for `ETag` history inheritance.
fn reconcile_duplicate_entity_baselines(
    baseline: &mut PersistentBaselineState,
    tracked_entity_id: &str,
    owner_path: &str,
    local_entity_id_at_path: &impl Fn(&str) -> Option<String>,
) -> (bool, Option<PersistentBaselineEntry>) {
    let duplicate_keys: Vec<String> = baseline
        .entries
        .iter()
        .filter(|(path, entry)| {
            path.as_str() != owner_path && entry.entity_id.as_deref() == Some(tracked_entity_id)
        })
        .map(|(path, _)| path.clone())
        .collect();
    if duplicate_keys.is_empty() {
        return (false, None);
    }
    let mut changed = false;
    let mut inherited_prior: Option<PersistentBaselineEntry> = None;
    for old_path in duplicate_keys {
        if let Some(remote_path) = baseline
            .entries
            .get(&old_path)
            .and_then(|entry| entry.resolved_remote_path.clone())
        {
            if remote_path == owner_path {
                if let Some(removed) = baseline.entries.remove(&old_path) {
                    if inherited_prior.is_none() {
                        inherited_prior = Some(removed);
                    }
                    changed = true;
                }
                continue;
            }
            if !baseline.entries.contains_key(&remote_path) {
                if let Some(mut moved_entry) = baseline.entries.remove(&old_path) {
                    if inherited_prior.is_none() {
                        inherited_prior = Some(moved_entry.clone());
                    }
                    if local_entity_id_at_path(&remote_path).as_deref() != Some(tracked_entity_id) {
                        moved_entry.relative_path.clone_from(&remote_path);
                        moved_entry.resolved_remote_path = None;
                        moved_entry.entity_id = None;
                        baseline.entries.insert(remote_path, moved_entry);
                    }
                    changed = true;
                }
                continue;
            }
            if let Some(entry) = baseline.entries.get_mut(&old_path) {
                if inherited_prior.is_none() {
                    inherited_prior = Some(entry.clone());
                }
                entry.entity_id = None;
                changed = true;
            }
            continue;
        }
        if local_entity_id_at_path(&old_path).as_deref() == Some(tracked_entity_id) {
            if let Some(removed) = baseline.entries.remove(&old_path) {
                if inherited_prior.is_none() {
                    inherited_prior = Some(removed);
                }
                changed = true;
            }
        } else if let Some(entry) = baseline.entries.get_mut(&old_path) {
            if inherited_prior.is_none() {
                inherited_prior = Some(entry.clone());
            }
            entry.entity_id = None;
            changed = true;
        }
    }
    (changed, inherited_prior)
}

/// Reconciles distinct source baseline entries after `KeepRemote` so entity-ID uniqueness is
/// preserved without triggering unintended deletions of a replaced move source or false rollbacks.
fn reconcile_keep_remote_baseline_move_sources(
    baseline: &mut PersistentBaselineState,
    report: &SyncConflictReport,
    outcome: &ResolvedMutationOutcome,
    displaced_local_entity_id: Option<&str>,
    local_entity_id_at_path: &impl Fn(&str) -> Option<String>,
) -> bool {
    if report.kind == ConflictKind::DuplicateEntityId {
        let Some(local_path) = report
            .local_path
            .as_deref()
            .filter(|path| *path != outcome.effective_path.as_str())
        else {
            return false;
        };
        let Some(tracked_entity_id) = outcome.entity_id.as_deref().or(report.entity_id.as_deref())
        else {
            return false;
        };
        let Some(entry) = baseline.entries.get_mut(local_path) else {
            return false;
        };
        if entry.entity_id.as_deref() != Some(tracked_entity_id) {
            return false;
        }
        entry.entity_id = None;
        return true;
    }

    if report.relative_path != outcome.effective_path {
        return false;
    }

    if report.kind == ConflictKind::PathConflict {
        let Some(tracked_entity_id) = displaced_local_entity_id.or(report.entity_id.as_deref())
        else {
            return false;
        };
        if outcome.entity_id.as_deref() == Some(tracked_entity_id) {
            return false;
        }
        let stale_source_path = baseline
            .entries
            .iter()
            .find(|(path, entry)| {
                path.as_str() != outcome.effective_path
                    && entry.entity_id.as_deref() == Some(tracked_entity_id)
            })
            .map(|(path, _)| path.clone());
        return stale_source_path
            .is_some_and(|old_path| baseline.entries.remove(&old_path).is_some());
    }

    if outcome.relocated_from_path.is_some() {
        return false;
    }

    if report.kind == ConflictKind::SyncGenerationRollback {
        return reconcile_same_path_conflict_move_source(
            baseline,
            report,
            &outcome.effective_path,
            outcome.entity_id.as_deref(),
            local_entity_id_at_path,
        );
    }

    false
}

/// Updates or removes a distinct baseline source entry tracked under `report.entity_id` (or
/// `outcome_entity_id`) after resolving a same-path conflict at a local move destination.
fn reconcile_same_path_conflict_move_source(
    baseline: &mut PersistentBaselineState,
    report: &SyncConflictReport,
    effective_path: &str,
    outcome_entity_id: Option<&str>,
    local_entity_id_at_path: &impl Fn(&str) -> Option<String>,
) -> bool {
    if !matches!(
        report.kind,
        ConflictKind::PathConflict
            | ConflictKind::SyncGenerationRollback
            | ConflictKind::CorruptRemoteFile
            | ConflictKind::DeletionConflict
            | ConflictKind::BlockContentConflict
            | ConflictKind::ExpiredTombstone
    ) {
        return false;
    }
    let Some(tracked_entity_id) = report.entity_id.as_deref().or(outcome_entity_id) else {
        return false;
    };
    reconcile_duplicate_entity_baselines(
        baseline,
        tracked_entity_id,
        effective_path,
        local_entity_id_at_path,
    )
    .0
}

/// Removes `baseline.entries[path]` only when it belongs to `expected_entity_id` (or when
/// `allow_unowned_placeholder` permits clearing an unowned `entity_id: None` superseded-remote
/// placeholder, or when `expected_entity_id` is `None`), preventing cross-entity clobbering.
fn remove_matching_baseline_entry(
    baseline: &mut PersistentBaselineState,
    path: &str,
    expected_entity_id: Option<&str>,
    allow_unowned_placeholder: bool,
) -> Option<PersistentBaselineEntry> {
    let owned_by_expected =
        baseline
            .entries
            .get(path)
            .is_some_and(|entry| match expected_entity_id {
                Some(entity_id) => {
                    entry.entity_id.as_deref() == Some(entity_id)
                        || (allow_unowned_placeholder
                            && entry.entity_id.is_none()
                            && entry.resolved_remote_path.is_none())
                }
                None => true,
            });
    if owned_by_expected {
        baseline.entries.remove(path)
    } else {
        None
    }
}

/// Inserts or updates a baseline entry recording the superseded remote object's `ETag` and
/// content digest so the next `sync_once` sees `local_changed = true && remote_changed = false`
/// whenever local content differs from remote and publishes cleanly via `PUT If-Match`.
fn seed_superseded_remote_baseline(
    store: &SyncLocalStore,
    baseline: &mut PersistentBaselineState,
    input: SupersededRemoteBaselineInput<'_>,
) -> Result<bool, CoreError> {
    let previous = baseline.entries.get(input.path).cloned();
    let (digest, byte_size, remote_meta) = if let Some(bytes) = input.remote_bytes {
        let written_digest = store
            .write_baseline_blob(bytes)
            .map_err(SyncError::into_core_error)?;
        let size = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        (
            written_digest,
            size,
            extract_nom_baseline_metadata(input.path, bytes),
        )
    } else if let Some(parsed_revision) = input
        .remote_revision
        .and_then(|raw| Revision::parse(raw).ok())
    {
        let size = previous.as_ref().map_or(0, |entry| entry.byte_size);
        (parsed_revision, size, (None, None, None))
    } else {
        if let Some(entry) = baseline.entries.get_mut(input.path) {
            let next_resolved = input.resolved_remote_path.map(ToOwned::to_owned);
            let changed = entry.remote_etag != input.remote_etag
                || entry.resolved_remote_path != next_resolved;
            if changed {
                let prior = entry.clone();
                entry.remote_etag = input.remote_etag;
                entry.resolved_remote_path = next_resolved;
                entry.inherit_prior_etags(&prior);
                return Ok(true);
            }
        }
        return Ok(false);
    };

    // Only preserve `.nom` entity identity metadata when remote and local share the same entity ID
    // so `reconcile_entity_moves` never misinterprets an EntityMismatch or KeepBoth copy as a move.
    let (entity_id, entity_modified, max_block_modified) =
        match (input.local_entity_id, remote_meta.0.as_deref()) {
            (Some(local_id), Some(remote_id)) if local_id == remote_id => remote_meta,
            _ => (None, None, None),
        };

    let mut entry = PersistentBaselineEntry {
        byte_size,
        entity_id,
        entity_modified,
        max_block_modified,
        previous_remote_etags: Vec::new(),
        relative_path: input.path.to_owned(),
        remote_etag: input.remote_etag,
        resolved_remote_path: input.resolved_remote_path.map(ToOwned::to_owned),
        source_digest: digest,
        sync_generation: baseline.last_sync_generation,
        synced_at: input.now_utc,
    };
    let matching_previous = previous.as_ref().filter(|prev| {
        match (entry.entity_id.as_deref(), prev.entity_id.as_deref()) {
            (Some(next_id), Some(prev_id)) => next_id == prev_id,
            (None, Some(_)) => false,
            _ => true,
        }
    });
    if let Some(prior) = matching_previous.or(input.inherited_prior_entry) {
        entry.inherit_prior_etags(prior);
    }
    baseline.entries.insert(input.path.to_owned(), entry);
    Ok(true)
}

/// Updates `baseline` after `KeepLocal`, `ApplyManualMerge`, or `KeepBoth`, returning `true` when
/// `baseline` changed and must be persisted.
fn update_baseline_after_keep_local_or_merge(
    store: &SyncLocalStore,
    baseline: &mut PersistentBaselineState,
    update: KeepLocalBaselineUpdate<'_>,
    local_entity_id_at_path: impl Fn(&str) -> Option<String>,
) -> Result<bool, CoreError> {
    let KeepLocalBaselineUpdate {
        now_utc,
        outcome,
        parsed_remote_etag,
        remote_bytes,
        report,
        strategy,
    } = update;
    let remote_target_path = report
        .remote_path
        .as_deref()
        .unwrap_or(&report.relative_path);

    if matches!(
        report.kind,
        ConflictKind::FileEditDeleteConflict | ConflictKind::SyncGenerationRollback
    ) && report.remote_revision.is_none()
    {
        return Ok(remove_matching_baseline_entry(
            baseline,
            &report.relative_path,
            report.entity_id.as_deref(),
            true,
        )
        .is_some());
    }

    let is_cross_path_conflict = report.kind == ConflictKind::DuplicateEntityId
        || (report.kind == ConflictKind::PathConflict
            && report.relative_path != outcome.effective_path);
    if is_cross_path_conflict {
        let target_entity_id = outcome.entity_id.as_deref().or(report.entity_id.as_deref());
        let remote_path_owned_by_other = report.kind == ConflictKind::PathConflict
            && target_entity_id.is_some()
            && baseline
                .entries
                .get(remote_target_path)
                .is_some_and(|entry| entry.entity_id.as_deref() != target_entity_id);
        if remote_path_owned_by_other {
            // Preserve the unrelated entity's baseline at `remote_target_path` so peer deletions
            // and sibling move conflicts stay intact; keep this entity anchored at
            // `report.relative_path` with `resolved_remote_path` pointing to `remote_target_path`.
            let Some(etag) = parsed_remote_etag else {
                return Ok(false);
            };
            let tracked_local_entity_id =
                outcome.revision.as_ref().and(outcome.entity_id.as_deref());
            let seeded = seed_superseded_remote_baseline(
                store,
                baseline,
                SupersededRemoteBaselineInput {
                    inherited_prior_entry: None,
                    local_entity_id: tracked_local_entity_id,
                    now_utc,
                    path: &report.relative_path,
                    remote_bytes,
                    remote_etag: etag,
                    remote_revision: report.remote_revision.as_deref(),
                    resolved_remote_path: Some(remote_target_path),
                },
            )?;
            return Ok(seeded);
        }

        let removed_old_entry = if report.kind == ConflictKind::PathConflict {
            remove_matching_baseline_entry(baseline, &report.relative_path, target_entity_id, false)
        } else {
            None
        };
        let removed_old = removed_old_entry.is_some();
        // Never overwrite `outcome.effective_path`'s baseline entry with the distinct remote path's
        // ETag. Seed `remote_target_path` when `KeepBoth` wrote the fresh-ID conflict copy there,
        // or when divergent `PathConflict` resolved via `KeepLocal`, `ApplyManualMerge`, or a
        // fallback `KeepBoth` sibling copy so the next sync executes a single-sided local move
        // instead of duplicating the entity on remote.
        let seeded_remote = match parsed_remote_etag {
            Some(etag)
                if strategy == SyncConflictResolutionStrategy::KeepBoth
                    && outcome.conflict_copy_path.as_deref() == Some(remote_target_path) =>
            {
                seed_superseded_remote_baseline(
                    store,
                    baseline,
                    SupersededRemoteBaselineInput {
                        inherited_prior_entry: removed_old_entry.as_ref(),
                        local_entity_id: None,
                        now_utc,
                        path: remote_target_path,
                        remote_bytes,
                        remote_etag: etag,
                        remote_revision: report.remote_revision.as_deref(),
                        resolved_remote_path: None,
                    },
                )?
            }
            Some(etag)
                if report.kind == ConflictKind::PathConflict
                    && matches!(
                        strategy,
                        SyncConflictResolutionStrategy::KeepLocal
                            | SyncConflictResolutionStrategy::ApplyManualMerge
                            | SyncConflictResolutionStrategy::KeepBoth
                    ) =>
            {
                let tracked_local_entity_id =
                    outcome.revision.as_ref().and(outcome.entity_id.as_deref());
                seed_superseded_remote_baseline(
                    store,
                    baseline,
                    SupersededRemoteBaselineInput {
                        inherited_prior_entry: removed_old_entry.as_ref(),
                        local_entity_id: tracked_local_entity_id,
                        now_utc,
                        path: remote_target_path,
                        remote_bytes,
                        remote_etag: etag,
                        remote_revision: report.remote_revision.as_deref(),
                        resolved_remote_path: None,
                    },
                )?
            }
            _ => false,
        };
        return Ok(removed_old || seeded_remote);
    }

    let Some(etag) = parsed_remote_etag else {
        return Ok(false);
    };

    if remote_target_path == outcome.effective_path {
        let updated_tracked_move_source = reconcile_same_path_conflict_move_source(
            baseline,
            report,
            &outcome.effective_path,
            outcome.entity_id.as_deref(),
            &local_entity_id_at_path,
        );

        if outcome.revision.is_none() {
            let updated_target = if baseline.entries.contains_key(&outcome.effective_path)
                && report.kind != ConflictKind::SyncGenerationRollback
            {
                advance_baseline_entry_etag(baseline, &outcome.effective_path, etag)
            } else {
                seed_superseded_remote_baseline(
                    store,
                    baseline,
                    SupersededRemoteBaselineInput {
                        inherited_prior_entry: None,
                        local_entity_id: None,
                        now_utc,
                        path: &outcome.effective_path,
                        remote_bytes,
                        remote_etag: etag,
                        remote_revision: report.remote_revision.as_deref(),
                        resolved_remote_path: None,
                    },
                )?
            };
            return Ok(updated_tracked_move_source || updated_target);
        }

        let seeded = seed_superseded_remote_baseline(
            store,
            baseline,
            SupersededRemoteBaselineInput {
                inherited_prior_entry: None,
                local_entity_id: outcome.entity_id.as_deref(),
                now_utc,
                path: &outcome.effective_path,
                remote_bytes,
                remote_etag: etag,
                remote_revision: report.remote_revision.as_deref(),
                resolved_remote_path: None,
            },
        )?;
        return Ok(updated_tracked_move_source || seeded);
    }

    let target_entity_id = outcome.entity_id.as_deref().or(report.entity_id.as_deref());

    if report.kind == ConflictKind::SyncGenerationRollback
        || (report.kind == ConflictKind::EntityMismatch
            && !baseline.entries.contains_key(remote_target_path))
    {
        let tracked_local_entity_id = outcome.revision.as_ref().and(outcome.entity_id.as_deref());
        let remote_path_owned_by_other =
            baseline
                .entries
                .get(remote_target_path)
                .is_some_and(|entry| match target_entity_id {
                    Some(entity_id) => entry.entity_id.as_deref() != Some(entity_id),
                    None => {
                        entry.entity_id.is_some()
                            || entry
                                .resolved_remote_path
                                .as_deref()
                                .is_some_and(|path| path != remote_target_path)
                    }
                });
        if remote_path_owned_by_other {
            let seed_path = find_baseline_key_for_entity(
                baseline,
                &[
                    outcome.effective_path.as_str(),
                    report.relative_path.as_str(),
                ],
                target_entity_id,
                remote_target_path,
            )
            .unwrap_or_else(|| outcome.effective_path.clone());
            let seeded = seed_superseded_remote_baseline(
                store,
                baseline,
                SupersededRemoteBaselineInput {
                    inherited_prior_entry: None,
                    local_entity_id: tracked_local_entity_id,
                    now_utc,
                    path: &seed_path,
                    remote_bytes,
                    remote_etag: etag,
                    remote_revision: report.remote_revision.as_deref(),
                    resolved_remote_path: Some(remote_target_path),
                },
            )?;
            return Ok(seeded);
        }

        let mut removed_local_entry = if baseline
            .entries
            .get(&outcome.effective_path)
            .is_some_and(|entry| entry.entity_id.as_deref() == target_entity_id)
        {
            baseline.entries.remove(&outcome.effective_path)
        } else {
            None
        };
        if report.relative_path != outcome.effective_path
            && baseline
                .entries
                .get(&report.relative_path)
                .is_some_and(|entry| entry.entity_id.as_deref() == target_entity_id)
        {
            let removed_anchor = baseline.entries.remove(&report.relative_path);
            if removed_local_entry.is_none() {
                removed_local_entry = removed_anchor;
            }
        }
        if let Some(entity_id) = target_entity_id {
            if let Some(anchored_key) = baseline
                .entries
                .iter()
                .find(|(path, entry)| {
                    path.as_str() != remote_target_path
                        && entry.entity_id.as_deref() == Some(entity_id)
                })
                .map(|(path, _)| path.clone())
            {
                let removed_anchor = baseline.entries.remove(&anchored_key);
                if removed_local_entry.is_none() {
                    removed_local_entry = removed_anchor;
                }
            }
        }
        let seeded = seed_superseded_remote_baseline(
            store,
            baseline,
            SupersededRemoteBaselineInput {
                inherited_prior_entry: removed_local_entry.as_ref(),
                local_entity_id: tracked_local_entity_id,
                now_utc,
                path: remote_target_path,
                remote_bytes,
                remote_etag: etag,
                remote_revision: report.remote_revision.as_deref(),
                resolved_remote_path: None,
            },
        )?;
        return Ok(removed_local_entry.is_some() || seeded);
    }

    // Single-entity move-plus-merge conflict (`handle_remote_move`, `handle_local_move`, or
    // anchored `FileEditDeleteConflict`): advance the tracked baseline entry owned by
    // `target_entity_id` (including anchored entries) without clobbering sibling ETag history.
    let target_key = find_baseline_key_for_entity(
        baseline,
        &[
            outcome.effective_path.as_str(),
            remote_target_path,
            report.relative_path.as_str(),
        ],
        target_entity_id,
        remote_target_path,
    );
    Ok(target_key.is_some_and(|key| advance_baseline_entry_etag(baseline, &key, etag)))
}
