// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-sided remote entity move execution, indexed Kahn topological move-graph drain,
//! locally staged remote rename cycles with bounded CAS retries and reverse unwind, and
//! anchored remote deletion handling for [`SyncCycleRunner`].

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};

use crate::error::CoreError;
use crate::logging::LogLevel;
use crate::revision::Revision;
use crate::sync::conflict::{ConflictKind, SyncConflictBuilder, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::handler::ReconcileResult;
use crate::sync::remote::{PutCondition, RemoteError, RemoteEtag};
use crate::sync::store::PersistentBaselineEntry;

use super::rollback::{RemoteIntegrityCheck, RemoteIntegrityOutcome};
use super::types::{
    extract_move_cycle, rebuild_conflict_with_paths, AnchoredRemoteDeleteOp, CompletedRemoteMove,
    LazyLocalRead, PreparedRemoteCycleMove, RebuiltConflictPaths, ReconcileBytesParams,
    RemoteMoveOp, SyncCoreAccess, SyncCycleRunner, SYNC_ENGINE_HANDLER_ID,
};

impl<A: SyncCoreAccess> SyncCycleRunner<'_, A> {
    /// Reconciles an anchored entity whose remote copy at `resolved_remote_path` was deleted
    /// while the local entity remained at that exact synced path (`op.local_path`), deleting
    /// locally if unchanged or recording `FileEditDeleteConflict` if modified locally.
    pub(super) fn execute_anchored_remote_delete(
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

    /// Executes all pending single-sided remote moves in indexed Kahn topological order, applying
    /// clean remote deletions that free local destinations first and breaking cycles via temp staging.
    pub(super) fn execute_remote_move_graph(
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

        // Step 4b: Drain acyclic chains (`b -> c` before `a -> b`) via indexed `VecDeque` Kahn queue.
        let mut incoming_by_dest: HashMap<String, Vec<String>> =
            HashMap::with_capacity(remote_moves.len());
        let mut dest_ref_count: HashMap<String, usize> = HashMap::with_capacity(remote_moves.len());
        for (src, op) in remote_moves.iter() {
            incoming_by_dest
                .entry(op.remote_dest.clone())
                .or_default()
                .push(src.clone());
            *dest_ref_count.entry(op.remote_dest.clone()).or_insert(0) += 1;
        }
        let mut ready_queue: VecDeque<String> = remote_moves
            .iter()
            .filter(|(_, op)| !remote_moves.contains_key(&op.remote_dest))
            .map(|(src, _)| src.clone())
            .collect();

        while let Some(ready_src) = ready_queue.pop_front() {
            let Some(op) = remote_moves.remove(&ready_src) else {
                continue;
            };
            if let Some(count) = dest_ref_count.get_mut(&op.remote_dest) {
                *count = count.saturating_sub(1);
            }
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
                self.handled_paths.insert(op.base_path.clone());
                self.handled_paths.insert(op.remote_dest.clone());
            } else {
                let source_reused_by_move =
                    dest_ref_count.get(&op.base_path).copied().unwrap_or(0) > 0;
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
            if let Some(waiters) = incoming_by_dest.remove(&op.base_path) {
                for waiter in waiters {
                    if remote_moves
                        .get(&waiter)
                        .is_some_and(|pending| !remote_moves.contains_key(&pending.remote_dest))
                    {
                        ready_queue.push_back(waiter);
                    }
                }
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
        let Some(remote_download) = self.fetch_remote(remote_dest, false)? else {
            return Ok(());
        };
        let remote_bytes = remote_download.object.bytes.clone();
        let remote_etag = remote_download.object.meta.etag.clone();
        let remote_parsed = remote_download.parsed_nom.clone();

        // Layer 1 corruption + Layer B/C rollback gate before touching local or remote state.
        let local_conflict_bytes = if remote_parsed.is_err()
            || base_entry.has_prior_etag(&remote_etag)
            || self.check_nom_timestamp_rollback(
                base_entry,
                remote_parsed.as_ref().ok().and_then(Option::as_ref),
            )? {
            self.load_local_bytes_for_conflict(base_path)?
        } else {
            None
        };
        let integrity = self.check_remote_corruption_or_rollback(RemoteIntegrityCheck {
            base_bytes: None,
            base_entry: Some(base_entry),
            check_corruption: true,
            entity_id: Some(entity_id.to_owned()),
            local_bytes: local_conflict_bytes.as_deref(),
            local_path: Some(base_path.to_owned()),
            relative_path: base_path,
            remote_bytes: &remote_bytes,
            remote_etag: &remote_etag,
            remote_parsed: &remote_parsed,
            remote_path: Some(remote_dest.to_owned()),
            rollback_detail_etag: "Remote object regressed to an older backup path and revision; newer local file preserved.",
            rollback_detail_timestamp: "Remote object regressed to an older backup path and revision; newer local file preserved.",
        })?;
        if integrity != RemoteIntegrityOutcome::Clean {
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
                    let now_utc = self.now_utc()?;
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
                let Some(refreshed) = self.fetch_remote(remote_dest, true)? else {
                    break;
                };
                let refreshed_bytes = refreshed.object.bytes.clone();
                let refreshed_etag = refreshed.object.meta.etag.clone();
                let refreshed_parsed = refreshed.parsed_nom.clone();
                let integrity = self.check_remote_corruption_or_rollback(RemoteIntegrityCheck {
                    base_bytes: base_bytes.as_deref(),
                    base_entry: Some(base_entry),
                    check_corruption: true,
                    entity_id: Some(entity_id.to_owned()),
                    local_bytes: Some(&local_bytes),
                    local_path: Some(base_path.to_owned()),
                    relative_path: base_path,
                    remote_bytes: &refreshed_bytes,
                    remote_etag: &refreshed_etag,
                    remote_parsed: &refreshed_parsed,
                    remote_path: Some(remote_dest.to_owned()),
                    rollback_detail_etag: "Remote object regressed to a superseded revision during move retry; local file preserved.",
                    rollback_detail_timestamp: "Remote object regressed to a superseded revision during move retry; local file preserved.",
                })?;
                if integrity != RemoteIntegrityOutcome::Clean {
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

    /// Executes a closed remote rename cycle (`p_0 -> p_1 -> ... -> p_{k-1} -> p_0`) locally
    /// via a temporary `.nom` staging path through `MutationCoordinator`, wrapping merged remote
    /// `PUT`s in bounded `max_publish_attempts` CAS retry before touching local disk.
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
            let Some(remote_download) = self.fetch_remote(&op.remote_dest, false)? else {
                return Ok(());
            };
            let remote_bytes = remote_download.object.bytes.clone();
            let remote_etag = remote_download.object.meta.etag.clone();
            let remote_parsed = remote_download.parsed_nom.clone();
            let local_conflict_bytes = if remote_parsed.is_err()
                || op.base_entry.has_prior_etag(&remote_etag)
                || self.check_nom_timestamp_rollback(
                    &op.base_entry,
                    remote_parsed.as_ref().ok().and_then(Option::as_ref),
                )? {
                self.load_local_bytes_for_conflict(&op.base_path)?
            } else {
                None
            };
            let integrity = self.check_remote_corruption_or_rollback(RemoteIntegrityCheck {
                base_bytes: None,
                base_entry: Some(&op.base_entry),
                check_corruption: true,
                entity_id: Some(op.entity_id.clone()),
                local_bytes: local_conflict_bytes.as_deref(),
                local_path: Some(op.base_path.clone()),
                relative_path: &op.base_path,
                remote_bytes: &remote_bytes,
                remote_etag: &remote_etag,
                remote_parsed: &remote_parsed,
                remote_path: Some(op.remote_dest.clone()),
                rollback_detail_etag: "Remote object regressed to a superseded revision during swap; local files preserved.",
                rollback_detail_timestamp: "Remote object regressed to a superseded revision during swap; local files preserved.",
            })?;
            if integrity != RemoteIntegrityOutcome::Clean {
                self.mark_remote_move_cycle_handled(cycle);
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
                            let now_utc = self.now_utc()?;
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
                            self.mark_remote_move_cycle_handled(cycle);
                            return Ok(());
                        }
                    }
                    (remote_bytes, false, false)
                } else {
                    let local_bytes = match self.load_local_bytes_verified(&op.base_path)? {
                        LazyLocalRead::Loaded(bytes) => bytes,
                        LazyLocalRead::ChangedOnDisk => {
                            self.defer_remote_move_cycle(cycle);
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
                                self.mark_remote_move_cycle_handled(cycle);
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
                self.defer_remote_move_cycle(cycle);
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
            self.defer_remote_move_cycle(cycle);
            return Ok(());
        };

        // Push any merged bytes to remote first with bounded CAS retry (so remote holds reconciled
        // content before any local files are shifted).
        let max_attempts = self.engine.max_publish_attempts();
        for item in &mut prepared {
            if !item.needs_remote_put {
                continue;
            }
            if !self.publish_remote_cycle_member_with_cas_retry(item, max_attempts)? {
                self.mark_remote_move_cycle_handled(cycle);
                return Ok(());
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
                self.defer_remote_move_cycle(cycle);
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
                    self.defer_remote_move_cycle(cycle);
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
                self.defer_remote_move_cycle(cycle);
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

    /// Publishes one merged remote-cycle member with bounded `IfMatch` CAS retry, re-fetching and
    /// reconciling on `412 PreconditionFailed`. Returns `Ok(false)` when a conflict, rollback, or
    /// local OCC deferral aborts the cycle before any local files move.
    fn publish_remote_cycle_member_with_cas_retry(
        &mut self,
        item: &mut PreparedRemoteCycleMove,
        max_attempts: usize,
    ) -> Result<bool, SyncError> {
        for attempt in 1..=max_attempts {
            match self.remote.put_object(
                &item.remote_dest,
                &item.final_bytes,
                PutCondition::IfMatch(item.remote_etag.clone()),
            ) {
                Ok(new_etag) => {
                    item.remote_etag = new_etag;
                    return Ok(true);
                }
                Err(RemoteError::PreconditionFailed { .. }) if attempt < max_attempts => {
                    let Some(refreshed) = self.fetch_remote(&item.remote_dest, true)? else {
                        return Err(SyncError::PublishRetriesExhausted {
                            attempts: attempt,
                            relative_path: item.remote_dest.clone(),
                        });
                    };
                    let fresh_bytes = refreshed.object.bytes.clone();
                    let fresh_etag = refreshed.object.meta.etag.clone();
                    let fresh_parsed = refreshed.parsed_nom.clone();
                    let base_bytes = self.load_baseline_bytes(Some(&item.base_entry))?;
                    let local_bytes = match self.load_local_bytes_verified(&item.base_path)? {
                        LazyLocalRead::Loaded(bytes) => bytes,
                        LazyLocalRead::ChangedOnDisk => {
                            self.summary.deferred_local_occ.push(item.base_path.clone());
                            return Ok(false);
                        }
                        LazyLocalRead::NotTracked => return Ok(false),
                    };
                    let integrity = self.check_remote_corruption_or_rollback(RemoteIntegrityCheck {
                        base_bytes: base_bytes.as_deref(),
                        base_entry: Some(&item.base_entry),
                        check_corruption: true,
                        entity_id: Some(item.entity_id.clone()),
                        local_bytes: Some(&local_bytes),
                        local_path: Some(item.base_path.clone()),
                        relative_path: &item.base_path,
                        remote_bytes: &fresh_bytes,
                        remote_etag: &fresh_etag,
                        remote_parsed: &fresh_parsed,
                        remote_path: Some(item.remote_dest.clone()),
                        rollback_detail_etag: "Remote object regressed to a superseded revision during swap retry; local files preserved.",
                        rollback_detail_timestamp: "Remote object regressed to a superseded revision during swap retry; local files preserved.",
                    })?;
                    if integrity != RemoteIntegrityOutcome::Clean {
                        return Ok(false);
                    }
                    let same_entity = fresh_parsed
                        .as_ref()
                        .ok()
                        .and_then(Option::as_ref)
                        .is_some_and(|node| node.entity.id == item.entity_id);
                    if !same_entity {
                        return Err(SyncError::PublishRetriesExhausted {
                            attempts: attempt,
                            relative_path: item.remote_dest.clone(),
                        });
                    }
                    let outcome = self.engine.reconcile_bytes(
                        self.core_access,
                        self.retention_days,
                        ReconcileBytesParams {
                            baseline: base_bytes.as_deref(),
                            entity_id: Some(&item.entity_id),
                            local: &local_bytes,
                            relative_path: &item.base_path,
                            remote: &fresh_bytes,
                        },
                    )?;
                    match outcome {
                        ReconcileResult::Conflict(report) => {
                            let rebuilt = rebuild_conflict_with_paths(
                                &report,
                                RebuiltConflictPaths {
                                    base_bytes: base_bytes.as_deref(),
                                    local_bytes: Some(&local_bytes),
                                    local_path: Some(item.base_path.clone()),
                                    relative_path: &item.base_path,
                                    remote_bytes: Some(&fresh_bytes),
                                    remote_etag: Some(fresh_etag.as_str().to_owned()),
                                    remote_path: Some(item.remote_dest.clone()),
                                },
                            );
                            self.record_conflict(
                                rebuilt,
                                base_bytes.as_deref(),
                                Some(&local_bytes),
                                Some(&fresh_bytes),
                            )?;
                            return Ok(false);
                        }
                        ReconcileResult::Merged { bytes, .. } => {
                            item.final_bytes = bytes;
                            item.remote_etag = fresh_etag;
                            if item.final_bytes == fresh_bytes {
                                return Ok(true);
                            }
                        }
                    }
                }
                Err(RemoteError::PreconditionFailed { .. }) => {
                    return Err(SyncError::PublishRetriesExhausted {
                        attempts: attempt,
                        relative_path: item.remote_dest.clone(),
                    });
                }
                Err(error) => return Err(SyncError::Remote(error)),
            }
        }
        Err(SyncError::PublishRetriesExhausted {
            attempts: max_attempts,
            relative_path: item.remote_dest.clone(),
        })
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

    /// Defers all members of a remote rename cycle via `deferred_local_occ` and marks them handled.
    fn defer_remote_move_cycle(&mut self, cycle: &[RemoteMoveOp]) {
        for member in cycle {
            self.summary
                .deferred_local_occ
                .push(member.base_path.clone());
        }
        self.mark_remote_move_cycle_handled(cycle);
    }

    /// Marks every path belonging to a remote rename cycle as handled for this sync cycle.
    fn mark_remote_move_cycle_handled(&mut self, cycle: &[RemoteMoveOp]) {
        for member in cycle {
            self.handled_paths.insert(member.base_path.clone());
            self.handled_paths.insert(member.remote_dest.clone());
        }
    }
}
