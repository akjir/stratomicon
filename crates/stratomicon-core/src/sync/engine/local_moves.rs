// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-sided local entity move execution, indexed Kahn topological move-graph drain,
//! remote-staged local rename cycles with bounded CAS retries, and anchored local deletion
//! handling for [`SyncCycleRunner`].

use std::collections::btree_map::Entry as BTreeEntry;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};

use crate::error::CoreError;
use crate::revision::Revision;
use crate::runtime::RelativeNomPath;
use crate::sync::conflict::{ConflictKind, SyncConflictBuilder, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::handler::ReconcileResult;
use crate::sync::remote::{PutCondition, RemoteError, RemoteEtag, RemoteObjectMeta};
use crate::sync::resolution::format_bounded_conflict_copy_path;
use crate::sync::store::PersistentBaselineEntry;

use super::rollback::{LocalBytesSource, RemoteIntegrityCheck, RemoteIntegrityOutcome};
use super::types::{
    extract_move_cycle, rebuild_conflict_with_paths, resolve_baseline_entry_entity_id,
    AnchoredLocalDeleteOp, ExistingRemoteDestCheck, LazyLocalRead, LocalMoveOp,
    PreparedLocalCycleMove, RebuiltConflictPaths, ReconcileBytesParams, SyncCoreAccess,
    SyncCycleRunner, MAX_SWAP_STAGING_ATTEMPTS, SYNC_ENGINE_HANDLER_ID,
};

/// Outcome of the reverse-shifted remote CAS `PUT` loop inside a staged local rename cycle.
enum StagedCyclePutOutcome {
    AbortedCleanly,
    Completed,
}

impl<A: SyncCoreAccess> SyncCycleRunner<'_, A> {
    /// Executes a pending remote deletion for an anchored baseline entry whose remote copy sits at
    /// `op.remote_source_path`, removing only `op.base_path`'s baseline without clobbering any
    /// unrelated peer baseline stored at `op.remote_source_path`.
    pub(super) fn execute_anchored_local_delete(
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
                    self.finalize_anchored_local_delete_cleanup(
                        &op.base_path,
                        op.entity_id.as_deref(),
                        &op.remote_source_path,
                        true,
                    );
                    return Ok(());
                }
                Err(RemoteError::NotFound { .. }) => {
                    self.finalize_anchored_local_delete_cleanup(
                        &op.base_path,
                        op.entity_id.as_deref(),
                        &op.remote_source_path,
                        false,
                    );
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
        let remote_bytes = remote_download.object.bytes.as_slice();
        let remote_etag = &remote_download.object.meta.etag;
        let remote_parsed = &remote_download.parsed_nom;
        let remote_entity_id = remote_parsed
            .as_ref()
            .ok()
            .and_then(Option::as_ref)
            .map(|node| node.entity.id.as_str());
        self.record_probed_remote_entity_id(&op.remote_source_path, remote_entity_id);
        let base_bytes = self.load_baseline_bytes(Some(&op.base_entry))?;
        let expected_entity_id =
            resolve_baseline_entry_entity_id(&op.base_entry, base_bytes.as_deref());
        let integrity = self.check_remote_corruption_or_rollback(RemoteIntegrityCheck {
            base_bytes: base_bytes.as_deref(),
            base_entry: Some(&op.base_entry),
            check_corruption: false,
            entity_id: op.entity_id.clone(),
            local_bytes: LocalBytesSource::Loaded(None),
            local_path: None,
            relative_path: &op.base_path,
            remote_bytes,
            remote_etag,
            remote_parsed,
            remote_path: Some(op.remote_source_path.clone()),
            rollback_detail_etag: "Remote object regressed to an older revision after local deletion; remote delete aborted.",
            rollback_detail_timestamp: "Remote object regressed to an older revision after local deletion; remote delete aborted.",
        })?;
        if integrity != RemoteIntegrityOutcome::Clean {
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

        let detected_at = self.now_utc()?;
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
            remote_bytes: Some(remote_bytes),
            remote_etag: Some(remote_etag.as_str().to_owned()),
            remote_path: Some(op.remote_source_path.clone()),
        });
        self.record_conflict(report, base_bytes.as_deref(), None, Some(remote_bytes))?;
        self.handled_paths.insert(op.base_path);
        self.handled_paths.insert(op.remote_source_path);
        Ok(())
    }

    /// Executes all pending single-sided local moves in indexed Kahn topological order, deleting
    /// cleanly removed local destinations first and applying pure rename cycles via remote staging.
    pub(super) fn execute_local_move_graph(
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

        // Step 3b: Drain acyclic chains (`b -> c` before `a -> b`) via indexed `VecDeque` Kahn
        // queues, preferring moves whose destination does not collide with another pending move's `base_path`.
        let mut incoming_by_dest: HashMap<String, Vec<String>> =
            HashMap::with_capacity(local_moves.len());
        let mut pending_by_base_path: HashMap<String, BTreeSet<String>> =
            HashMap::with_capacity(local_moves.len());
        let mut dest_ref_count: HashMap<String, usize> = HashMap::with_capacity(local_moves.len());
        for (src, op) in local_moves.iter() {
            incoming_by_dest
                .entry(op.local_dest.clone())
                .or_default()
                .push(src.clone());
            pending_by_base_path
                .entry(op.base_path.clone())
                .or_default()
                .insert(src.clone());
            *dest_ref_count.entry(op.local_dest.clone()).or_insert(0) += 1;
        }

        let mut preferred_ready: VecDeque<String> = VecDeque::new();
        let mut fallback_ready: VecDeque<String> = VecDeque::new();
        for (src, op) in local_moves.iter() {
            if !local_moves.contains_key(&op.local_dest) {
                if has_other_pending_base_owner(&pending_by_base_path, src, &op.local_dest) {
                    fallback_ready.push_back(src.clone());
                } else {
                    preferred_ready.push_back(src.clone());
                }
            }
        }

        while let Some(ready_src) =
            pop_next_ready_local_move(&mut preferred_ready, &mut fallback_ready, local_moves)
        {
            let Some(op) = local_moves.remove(&ready_src) else {
                continue;
            };
            if let Some(count) = dest_ref_count.get_mut(&op.local_dest) {
                *count = count.saturating_sub(1);
            }
            remove_pending_base_owner(&mut pending_by_base_path, &op.base_path, &ready_src);

            let dest_holds_non_pending_anchor = self
                .baseline_state
                .entries
                .get(&op.local_dest)
                .is_some_and(|existing| {
                    existing.resolved_remote_path.is_some()
                        && existing.entity_id.as_deref() != Some(op.entity_id.as_str())
                        && !pending_by_base_path.contains_key(&op.local_dest)
                });
            if dest_holds_non_pending_anchor {
                self.mark_local_move_paths_handled(
                    &op.base_path,
                    &op.remote_source_path,
                    &op.local_dest,
                );
            } else {
                let source_reused_by_move = dest_ref_count
                    .get(&op.remote_source_path)
                    .copied()
                    .unwrap_or(0)
                    > 0;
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
                if let Some(colliding_srcs) = pending_by_base_path.get(&op.local_dest).cloned() {
                    let mut vacated_bases = Vec::new();
                    for pending_src in colliding_srcs {
                        let Some(pending) = local_moves.get_mut(&pending_src) else {
                            continue;
                        };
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
                        let old_base = pending.base_path.clone();
                        let mut new_base: Option<String> = None;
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
                            new_base = Some(pending.base_path.clone());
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
                            new_base = Some(pending.base_path.clone());
                        }
                        if let Some(updated_base) = new_base {
                            remove_pending_base_owner(
                                &mut pending_by_base_path,
                                &old_base,
                                &pending_src,
                            );
                            pending_by_base_path
                                .entry(updated_base)
                                .or_default()
                                .insert(pending_src);
                            vacated_bases.push(old_base);
                        }
                    }
                    for vacated in vacated_bases {
                        enqueue_unblocked_local_waiters(
                            &vacated,
                            &incoming_by_dest,
                            &pending_by_base_path,
                            local_moves,
                            &mut preferred_ready,
                            &mut fallback_ready,
                        );
                    }
                }
                if self.rollback_detected {
                    return Ok(());
                }
            }

            enqueue_unblocked_local_waiters(
                &ready_src,
                &incoming_by_dest,
                &pending_by_base_path,
                local_moves,
                &mut preferred_ready,
                &mut fallback_ready,
            );
            if op.base_path != ready_src {
                enqueue_unblocked_local_waiters(
                    &op.base_path,
                    &incoming_by_dest,
                    &pending_by_base_path,
                    local_moves,
                    &mut preferred_ready,
                    &mut fallback_ready,
                );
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

    /// Marks all paths tied to a deferred or conflicting local move as handled for this cycle so
    /// the post-move loop neither drops `baseline_key` nor re-processes `remote_source_path`.
    pub(super) fn mark_local_move_paths_handled(
        &mut self,
        baseline_key: &str,
        remote_source_path: &str,
        local_dest: &str,
    ) {
        self.handled_paths.insert(baseline_key.to_owned());
        self.handled_paths.insert(remote_source_path.to_owned());
        self.handled_paths.insert(local_dest.to_owned());
    }

    /// Shared post-delete state cleanup for [`Self::execute_anchored_local_delete`] across both
    /// `Ok(())` and `RemoteError::NotFound` outcomes.
    fn finalize_anchored_local_delete_cleanup(
        &mut self,
        base_path: &str,
        entity_id: Option<&str>,
        remote_source_path: &str,
        record_deleted_remote: bool,
    ) {
        let _ = self.remote_metas.remove(remote_source_path);
        self.remove_remote_cache_entry(remote_source_path);
        self.remove_anchored_baseline_entry(base_path, entity_id, remote_source_path);
        if base_path != remote_source_path {
            let stale_placeholder = self
                .baseline_state
                .entries
                .get(remote_source_path)
                .is_some_and(|entry| {
                    entry.entity_id.is_none() && entry.resolved_remote_path.is_none()
                });
            if stale_placeholder {
                self.remove_baseline_entry(remote_source_path);
            }
        }
        if record_deleted_remote {
            self.summary
                .deleted_remote
                .push(remote_source_path.to_owned());
        }
        self.cleanly_synced_paths.insert(base_path.to_owned());
        if !self.local_files.contains_key(base_path) && !self.remote_metas.contains_key(base_path) {
            self.handled_paths.insert(base_path.to_owned());
        }
        if !self.local_files.contains_key(remote_source_path)
            && !self.baseline_state.entries.contains_key(remote_source_path)
        {
            self.cleanly_synced_paths
                .insert(remote_source_path.to_owned());
            self.handled_paths.insert(remote_source_path.to_owned());
        }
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
                let force_refresh = attempt > 1;
                match self.fetch_remote(base_path, force_refresh)? {
                    None => (None, local_bytes.clone()),
                    Some(remote_download) => {
                        let remote_bytes = remote_download.object.bytes.as_slice();
                        let remote_etag = &remote_download.object.meta.etag;
                        let remote_parsed = &remote_download.parsed_nom;
                        let integrity =
                            self.check_remote_corruption_or_rollback(RemoteIntegrityCheck {
                                base_bytes: base_bytes.as_deref(),
                                base_entry: Some(base_entry),
                                check_corruption: true,
                                entity_id: Some(entity_id.to_owned()),
                                local_bytes: LocalBytesSource::Loaded(Some(&local_bytes)),
                                local_path: Some(local_dest.to_owned()),
                                relative_path: local_dest,
                                remote_bytes,
                                remote_etag,
                                remote_parsed,
                                remote_path: Some(base_path.to_owned()),
                                rollback_detail_etag: "Remote object regressed to a superseded revision; local move preserved.",
                                rollback_detail_timestamp: "Remote object regressed to a superseded revision; local move preserved.",
                            })?;
                        if integrity != RemoteIntegrityOutcome::Clean {
                            self.mark_local_move_paths_handled(baseline_key, base_path, local_dest);
                            return Ok(());
                        }

                        if *remote_etag == base_entry.remote_etag {
                            (Some(remote_etag.clone()), local_bytes.clone())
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
                                    remote: remote_bytes,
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
                                            remote_bytes: Some(remote_bytes),
                                            remote_etag: Some(remote_etag.as_str().to_owned()),
                                            remote_path: Some(base_path.to_owned()),
                                        },
                                    );
                                    self.record_conflict(
                                        rebuilt,
                                        base_bytes.as_deref(),
                                        Some(&local_bytes),
                                        Some(remote_bytes),
                                    )?;
                                    self.mark_local_move_paths_handled(
                                        baseline_key,
                                        base_path,
                                        local_dest,
                                    );
                                    return Ok(());
                                }
                                ReconcileResult::Merged { bytes, .. } => {
                                    (Some(remote_etag.clone()), bytes)
                                }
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
                    match self.put_remote_object(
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
                    match self.put_remote_object(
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

            // 4. Delete old remote `base_path` via CAS; on concurrent edit, loop and merge.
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

    /// Executes a closed local rename cycle (`p_0 -> p_1 -> ... -> p_{k-1} -> p_0`) on remote
    /// after validating, reconciling, and durably persisting any merged remote edits locally.
    ///
    /// Stages `prepared[0]` to a unique temporary remote path via `IfNoneMatch` before executing
    /// reverse-shifted CAS `PUT`s (`k-1, ..., 1, 0`) with bounded `max_publish_attempts` retries,
    /// guaranteeing every entity in the cycle remains durably present on remote across mid-swap
    /// `412 PreconditionFailed` or `InterruptedWrite` faults before deleting the staging copy.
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
                    self.defer_local_move_cycle(cycle);
                    return Ok(());
                }
                LazyLocalRead::NotTracked => return Ok(()),
            };
            let (final_bytes, merged_from_remote) =
                if remote_meta_at_base.etag == op.base_entry.remote_etag {
                    (local_bytes.clone(), false)
                } else {
                    let Some(remote_download) = self.fetch_remote(&op.remote_source_path, false)?
                    else {
                        return Ok(());
                    };
                    let remote_bytes = remote_download.object.bytes.as_slice();
                    let remote_etag = &remote_download.object.meta.etag;
                    let remote_parsed = &remote_download.parsed_nom;
                    let base_bytes = self.load_baseline_bytes(Some(&op.base_entry))?;
                    let integrity = self.check_remote_corruption_or_rollback(RemoteIntegrityCheck {
                    base_bytes: base_bytes.as_deref(),
                    base_entry: Some(&op.base_entry),
                    check_corruption: true,
                    entity_id: Some(op.entity_id.clone()),
                    local_bytes: LocalBytesSource::Loaded(Some(&local_bytes)),
                    local_path: Some(op.local_dest.clone()),
                    relative_path: &op.local_dest,
                    remote_bytes,
                    remote_etag,
                    remote_parsed,
                    remote_path: Some(op.remote_source_path.clone()),
                    rollback_detail_etag:
                        "Remote object regressed to a superseded revision; local swap preserved.",
                    rollback_detail_timestamp:
                        "Remote object regressed to a superseded revision; local swap preserved.",
                })?;
                    if integrity != RemoteIntegrityOutcome::Clean {
                        self.mark_local_move_cycle_handled(cycle);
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
                            remote: remote_bytes,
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
                                    remote_bytes: Some(remote_bytes),
                                    remote_etag: Some(remote_etag.as_str().to_owned()),
                                    remote_path: Some(op.remote_source_path.clone()),
                                },
                            );
                            self.record_conflict(
                                rebuilt,
                                base_bytes.as_deref(),
                                Some(&local_bytes),
                                Some(remote_bytes),
                            )?;
                            self.mark_local_move_cycle_handled(cycle);
                            return Ok(());
                        }
                        ReconcileResult::Merged { bytes, .. } => (bytes, true),
                    }
                };
            if !self.verify_live_local_revision(&op.local_dest, &local_revision)? {
                self.defer_local_move_cycle(cycle);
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

        if prepared.is_empty() {
            return Ok(());
        }

        // Persist every merged remote edit durably on local disk BEFORE issuing any remote swap
        // PUTs so a mid-cycle remote failure can never destroy peer edits and OCC aborts cleanly.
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
                        self.defer_local_move_cycle(cycle);
                        return Ok(());
                    }
                    Err(error) => return Err(SyncError::Core(error)),
                }
            }
        }

        // Stage `prepared[0]` to a unique remote path via `IfNoneMatch` before overwriting any
        // cycle destination, then shift `prepared[k-1]`, ..., `prepared[1]`, `prepared[0]` so
        // every entity in the cycle stays durably present on remote at every intermediate step.
        let Some((staging_path, mut staging_etag)) = self.stage_remote_swap_copy(
            &prepared[0].base_path,
            &prepared[0].entity_id,
            &prepared[0].final_bytes,
        )?
        else {
            self.defer_local_move_cycle(cycle);
            return Ok(());
        };

        let mut new_etags: Vec<Option<RemoteEtag>> = vec![None; prepared.len()];
        let mut overwritten_count: usize = 0;
        let put_outcome = self.execute_staged_local_move_cycle_puts(
            &mut prepared,
            &staging_path,
            &mut staging_etag,
            &mut new_etags,
            &mut overwritten_count,
        );
        match put_outcome {
            Ok(StagedCyclePutOutcome::Completed) => {
                // All swap destinations are now durably committed on remote; remove temporary staging copy.
                let _ = self.remote.delete_object(&staging_path, &staging_etag);
            }
            Ok(StagedCyclePutOutcome::AbortedCleanly) => {
                if overwritten_count == 0 {
                    let _ = self.remote.delete_object(&staging_path, &staging_etag);
                }
                self.refresh_committed_cycle_remote_metas(&prepared, &new_etags);
                self.mark_local_move_cycle_handled(cycle);
                return Ok(());
            }
            Err(error) => {
                if overwritten_count == 0 {
                    let _ = self.remote.delete_object(&staging_path, &staging_etag);
                }
                self.refresh_committed_cycle_remote_metas(&prepared, &new_etags);
                return Err(error);
            }
        }

        for item in &prepared {
            self.remove_baseline_entry_if_owned(&item.base_path, &item.entity_id);
        }
        for (item, maybe_etag) in prepared.into_iter().zip(new_etags) {
            let Some(new_etag) = maybe_etag else {
                continue;
            };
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

    /// Executes the reverse-shifted remote CAS `PUT` sequence for a staged local rename cycle so
    /// [`Self::handle_local_move_cycle`] can enforce uniform staging cleanup, `remote_metas`
    /// refresh, and handled-path marking across every early `Ok` and `Err` exit.
    fn execute_staged_local_move_cycle_puts(
        &mut self,
        prepared: &mut [PreparedLocalCycleMove],
        staging_path: &str,
        staging_etag: &mut RemoteEtag,
        new_etags: &mut [Option<RemoteEtag>],
        overwritten_count: &mut usize,
    ) -> Result<StagedCyclePutOutcome, SyncError> {
        let cycle_len = prepared.len();
        let max_attempts = self.engine.max_publish_attempts();

        for idx in (0..cycle_len).rev() {
            let mut condition = PutCondition::IfMatch(prepared[idx].dest_expected_etag.clone());
            let mut committed_etag: Option<RemoteEtag> = None;

            for attempt in 1..=max_attempts {
                let put_result = self.put_remote_object(
                    &prepared[idx].local_dest,
                    &prepared[idx].final_bytes,
                    condition.clone(),
                );
                match put_result {
                    Ok(updated_etag) => {
                        committed_etag = Some(updated_etag);
                        *overwritten_count += 1;
                        break;
                    }
                    Err(RemoteError::PreconditionFailed { .. }) if attempt < max_attempts => {
                        let dest_path = prepared[idx].local_dest.clone();
                        let Some(refreshed) = self.fetch_remote(&dest_path, true)? else {
                            condition = PutCondition::IfNoneMatch;
                            continue;
                        };
                        let fresh_bytes = refreshed.object.bytes.as_slice();
                        let fresh_etag = &refreshed.object.meta.etag;
                        let fresh_parsed = &refreshed.parsed_nom;
                        let fresh_entity_id = fresh_parsed
                            .as_ref()
                            .ok()
                            .and_then(Option::as_ref)
                            .map(|node| node.entity.id.as_str());

                        let occupant_idx = (idx + 1) % cycle_len;
                        let matches_mover =
                            fresh_entity_id == Some(prepared[idx].entity_id.as_str());
                        let matches_unmoved_occupant = new_etags[occupant_idx].is_none()
                            && fresh_entity_id == Some(prepared[occupant_idx].entity_id.as_str());

                        let check_idx = if matches_unmoved_occupant {
                            occupant_idx
                        } else {
                            idx
                        };
                        let base_entry_for_check = prepared[check_idx].base_entry.clone();
                        let base_bytes = self.load_baseline_bytes(Some(&base_entry_for_check))?;
                        let integrity =
                            self.check_remote_corruption_or_rollback(RemoteIntegrityCheck {
                                base_bytes: base_bytes.as_deref(),
                                base_entry: (matches_mover || matches_unmoved_occupant)
                                    .then_some(&base_entry_for_check),
                                check_corruption: true,
                                entity_id: Some(prepared[check_idx].entity_id.clone()),
                                local_bytes: LocalBytesSource::Loaded(Some(
                                    &prepared[check_idx].final_bytes,
                                )),
                                local_path: Some(prepared[check_idx].local_dest.clone()),
                                relative_path: &prepared[check_idx].local_dest,
                                remote_bytes: fresh_bytes,
                                remote_etag: fresh_etag,
                                remote_parsed: fresh_parsed,
                                remote_path: Some(dest_path.clone()),
                                rollback_detail_etag: "Remote object regressed to a superseded revision during local swap retry; local swap preserved.",
                                rollback_detail_timestamp: "Remote object regressed to a superseded revision during local swap retry; local swap preserved.",
                            })?;
                        if integrity != RemoteIntegrityOutcome::Clean {
                            return Ok(StagedCyclePutOutcome::AbortedCleanly);
                        }

                        if matches_mover {
                            if fresh_bytes == prepared[idx].final_bytes.as_slice() {
                                committed_etag = Some(fresh_etag.clone());
                                break;
                            }
                            let reconciled = self.reconcile_local_cycle_member(
                                &mut prepared[idx],
                                base_bytes.as_deref(),
                                fresh_bytes,
                                fresh_etag,
                                &dest_path,
                            )?;
                            if !reconciled {
                                return Ok(StagedCyclePutOutcome::AbortedCleanly);
                            }
                            condition = PutCondition::IfMatch(fresh_etag.clone());
                            continue;
                        }

                        if matches_unmoved_occupant {
                            let reconciled = self.reconcile_local_cycle_member(
                                &mut prepared[occupant_idx],
                                base_bytes.as_deref(),
                                fresh_bytes,
                                fresh_etag,
                                &dest_path,
                            )?;
                            if !reconciled {
                                return Ok(StagedCyclePutOutcome::AbortedCleanly);
                            }
                            if occupant_idx == 0 {
                                *staging_etag = self.put_remote_object(
                                    staging_path,
                                    &prepared[0].final_bytes,
                                    PutCondition::IfMatch(staging_etag.clone()),
                                )?;
                            }
                            condition = PutCondition::IfMatch(fresh_etag.clone());
                            continue;
                        }

                        return Err(SyncError::PublishRetriesExhausted {
                            attempts: attempt,
                            relative_path: dest_path,
                        });
                    }
                    Err(RemoteError::PreconditionFailed { .. }) => {
                        return Err(SyncError::PublishRetriesExhausted {
                            attempts: attempt,
                            relative_path: prepared[idx].local_dest.clone(),
                        });
                    }
                    Err(error) => return Err(SyncError::Remote(error)),
                }
            }

            let Some(etag) = committed_etag else {
                return Err(SyncError::PublishRetriesExhausted {
                    attempts: max_attempts,
                    relative_path: prepared[idx].local_dest.clone(),
                });
            };
            new_etags[idx] = Some(etag);
        }

        Ok(StagedCyclePutOutcome::Completed)
    }

    /// Updates `self.remote_metas` for every cycle destination already committed on remote before
    /// an early abort or transport error.
    fn refresh_committed_cycle_remote_metas(
        &mut self,
        prepared: &[PreparedLocalCycleMove],
        new_etags: &[Option<RemoteEtag>],
    ) {
        for (item, maybe_etag) in prepared.iter().zip(new_etags) {
            let Some(new_etag) = maybe_etag else {
                continue;
            };
            self.remote_metas.insert(
                item.local_dest.clone(),
                RemoteObjectMeta {
                    etag: new_etag.clone(),
                    modified_utc: None,
                    path: item.local_dest.clone(),
                    size_bytes: u64::try_from(item.final_bytes.len()).unwrap_or(u64::MAX),
                },
            );
        }
    }

    /// Reconciles one local swap cycle member against concurrently modified remote bytes and
    /// persists the merged bytes locally via OCC; returns `Ok(false)` when a conflict or OCC
    /// deferral aborted the cycle cleanly.
    fn reconcile_local_cycle_member(
        &mut self,
        member: &mut PreparedLocalCycleMove,
        base_bytes: Option<&[u8]>,
        fresh_bytes: &[u8],
        fresh_etag: &RemoteEtag,
        remote_path: &str,
    ) -> Result<bool, SyncError> {
        let outcome = self.engine.reconcile_bytes(
            self.core_access,
            self.retention_days,
            ReconcileBytesParams {
                baseline: base_bytes,
                entity_id: Some(&member.entity_id),
                local: &member.final_bytes,
                relative_path: &member.local_dest,
                remote: fresh_bytes,
            },
        )?;
        match outcome {
            ReconcileResult::Conflict(report) => {
                let rebuilt = rebuild_conflict_with_paths(
                    &report,
                    RebuiltConflictPaths {
                        base_bytes,
                        local_bytes: Some(&member.final_bytes),
                        local_path: Some(member.local_dest.clone()),
                        relative_path: &member.local_dest,
                        remote_bytes: Some(fresh_bytes),
                        remote_etag: Some(fresh_etag.as_str().to_owned()),
                        remote_path: Some(remote_path.to_owned()),
                    },
                );
                self.record_conflict(
                    rebuilt,
                    base_bytes,
                    Some(&member.final_bytes),
                    Some(fresh_bytes),
                )?;
                Ok(false)
            }
            ReconcileResult::Merged { bytes, .. } => {
                if bytes != member.final_bytes {
                    let write_outcome = self.core_access.with_core(|core| {
                        Ok(core.apply_sync_write(
                            &member.local_dest,
                            &bytes,
                            Some(&member.local_revision),
                        ))
                    })?;
                    match write_outcome {
                        Ok(_) => {
                            member.final_bytes = bytes;
                            member.local_bytes.clone_from(&member.final_bytes);
                            member.local_revision = Revision::from_bytes(&member.final_bytes);
                            member.merged_from_remote = true;
                            self.refresh_local_tracked_meta(
                                &member.local_dest,
                                &member.final_bytes,
                                Some(member.entity_id.clone()),
                            )?;
                        }
                        Err(CoreError::RevisionConflict { .. }) => {
                            self.summary
                                .deferred_local_occ
                                .push(member.local_dest.clone());
                            return Ok(false);
                        }
                        Err(error) => return Err(SyncError::Core(error)),
                    }
                }
                Ok(true)
            }
        }
    }

    /// Allocates and uploads a unique temporary remote staging object via `IfNoneMatch` before
    /// executing a remote local-move swap cycle.
    fn stage_remote_swap_copy(
        &mut self,
        base_path: &str,
        entity_id: &str,
        bytes: &[u8],
    ) -> Result<Option<(String, RemoteEtag)>, SyncError> {
        let short_id = entity_id.get(..6).unwrap_or(entity_id);
        for attempt in 1..=MAX_SWAP_STAGING_ATTEMPTS {
            let suffix = format!("sync-swap-{short_id}-{attempt}");
            let candidate = format_bounded_conflict_copy_path(base_path, &suffix)
                .unwrap_or_else(|| format!("sync-swap-{short_id}-{attempt}.nom"));
            if RelativeNomPath::parse(&candidate).is_err() {
                continue;
            }
            if self.remote_metas.contains_key(&candidate)
                || self.is_local_path_occupied(&candidate)?
            {
                continue;
            }
            match self.put_remote_object(&candidate, bytes, PutCondition::IfNoneMatch) {
                Ok(etag) => return Ok(Some((candidate, etag))),
                Err(RemoteError::PreconditionFailed { .. }) => {}
                Err(error) => return Err(SyncError::Remote(error)),
            }
        }
        Ok(None)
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
        let Some(dest_download) = self.fetch_remote(local_dest, true)? else {
            self.remote_metas.remove(local_dest);
            return Ok(ExistingRemoteDestCheck::Vanished);
        };
        let dest_bytes = dest_download.object.bytes.as_slice();
        let dest_etag = &dest_download.object.meta.etag;
        let dest_parsed = &dest_download.parsed_nom;

        let is_same_entity = dest_parsed
            .as_ref()
            .ok()
            .and_then(Option::as_ref)
            .is_some_and(|node| node.entity.id == entity_id);
        let integrity = self.check_remote_corruption_or_rollback(RemoteIntegrityCheck {
            base_bytes,
            base_entry: is_same_entity.then_some(base_entry),
            check_corruption: true,
            entity_id: Some(entity_id.to_owned()),
            local_bytes: LocalBytesSource::Loaded(Some(local_bytes)),
            local_path: Some(local_dest.to_owned()),
            relative_path: local_dest,
            remote_bytes: dest_bytes,
            remote_etag: dest_etag,
            remote_parsed: dest_parsed,
            remote_path: Some(local_dest.to_owned()),
            rollback_detail_etag: "Remote object at move destination regressed to a superseded revision; local file preserved.",
            rollback_detail_timestamp: "Remote object at move destination regressed to a superseded revision; local file preserved.",
        })?;
        if integrity != RemoteIntegrityOutcome::Clean {
            self.handled_paths.insert(base_path.to_owned());
            self.handled_paths.insert(local_dest.to_owned());
            return Ok(ExistingRemoteDestCheck::ConflictRecorded);
        }

        if is_same_entity {
            return Ok(ExistingRemoteDestCheck::SameEntity(
                dest_etag.clone(),
                dest_bytes.to_vec(),
            ));
        }

        // Different entity ID (or non-.nom file) occupies `local_dest` on remote.
        let now_utc = self.now_utc()?;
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
            remote_bytes: Some(dest_bytes),
            remote_etag: Some(dest_etag.as_str().to_owned()),
            remote_path: Some(local_dest.to_owned()),
        });
        self.record_conflict(report, base_bytes, Some(local_bytes), Some(dest_bytes))?;
        self.handled_paths.insert(base_path.to_owned());
        self.handled_paths.insert(local_dest.to_owned());
        Ok(ExistingRemoteDestCheck::ConflictRecorded)
    }

    /// Defers all members of a local rename cycle via `deferred_local_occ` and marks them handled.
    fn defer_local_move_cycle(&mut self, cycle: &[LocalMoveOp]) {
        for member in cycle {
            self.summary
                .deferred_local_occ
                .push(member.local_dest.clone());
        }
        self.mark_local_move_cycle_handled(cycle);
    }

    /// Marks every path belonging to a local rename cycle as handled for this sync cycle.
    fn mark_local_move_cycle_handled(&mut self, cycle: &[LocalMoveOp]) {
        for member in cycle {
            self.mark_local_move_paths_handled(
                &member.base_path,
                &member.remote_source_path,
                &member.local_dest,
            );
        }
    }
}

/// Enqueues any pending local moves waiting on `freed_path` whose primary dependency is now clear.
fn enqueue_unblocked_local_waiters(
    freed_path: &str,
    incoming_by_dest: &HashMap<String, Vec<String>>,
    pending_by_base_path: &HashMap<String, BTreeSet<String>>,
    local_moves: &BTreeMap<String, LocalMoveOp>,
    preferred_ready: &mut VecDeque<String>,
    fallback_ready: &mut VecDeque<String>,
) {
    let Some(waiters) = incoming_by_dest.get(freed_path) else {
        return;
    };
    for waiter in waiters {
        if let Some(waiter_op) = local_moves.get(waiter) {
            if !local_moves.contains_key(&waiter_op.local_dest) {
                if has_other_pending_base_owner(pending_by_base_path, waiter, &waiter_op.local_dest)
                {
                    fallback_ready.push_back(waiter.clone());
                } else {
                    preferred_ready.push_back(waiter.clone());
                }
            }
        }
    }
}

/// Returns `true` when any pending local move other than `src` owns `dest` as its `base_path`.
fn has_other_pending_base_owner(
    pending_by_base_path: &HashMap<String, BTreeSet<String>>,
    src: &str,
    dest: &str,
) -> bool {
    pending_by_base_path
        .get(dest)
        .is_some_and(|owners| owners.len() > 1 || (owners.len() == 1 && !owners.contains(src)))
}

/// Pops the next still-pending ready local move key from `preferred_ready` first, else `fallback_ready`.
fn pop_next_ready_local_move(
    preferred_ready: &mut VecDeque<String>,
    fallback_ready: &mut VecDeque<String>,
    local_moves: &BTreeMap<String, LocalMoveOp>,
) -> Option<String> {
    while let Some(candidate) = preferred_ready.pop_front() {
        if local_moves
            .get(&candidate)
            .is_some_and(|op| !local_moves.contains_key(&op.local_dest))
        {
            return Some(candidate);
        }
    }
    while let Some(candidate) = fallback_ready.pop_front() {
        if local_moves
            .get(&candidate)
            .is_some_and(|op| !local_moves.contains_key(&op.local_dest))
        {
            return Some(candidate);
        }
    }
    None
}

/// Removes `src` from the `pending_by_base_path` reverse index for `base_path`.
fn remove_pending_base_owner(
    pending_by_base_path: &mut HashMap<String, BTreeSet<String>>,
    base_path: &str,
    src: &str,
) {
    if let Some(owners) = pending_by_base_path.get_mut(base_path) {
        owners.remove(src);
        if owners.is_empty() {
            pending_by_base_path.remove(base_path);
        }
    }
}
