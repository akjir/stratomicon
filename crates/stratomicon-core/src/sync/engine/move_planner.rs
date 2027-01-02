// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Multi-phase `.nom` entity move classification, divergent-move blocking, anchored deletion
//! scheduling, and same-destination baseline transfer orchestration for [`SyncCycleRunner`].

use std::collections::{BTreeMap, BTreeSet};

use crate::sync::conflict::{ConflictKind, SyncConflictBuilder, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::store::PersistentBaselineEntry;

use super::types::{
    AnchoredLocalDeleteOp, AnchoredRemoteDeleteOp, LocalEntityState, LocalMoveOp,
    RemoteEntityState, RemoteMoveOp, SameDestTransfer, SyncCoreAccess, SyncCycleRunner,
    SYNC_ENGINE_HANDLER_ID,
};

impl<A: SyncCoreAccess> SyncCycleRunner<'_, A> {
    /// Detects and executes single-sided moves, concurrent move conflicts, path reuses, rename
    /// chains, and swaps across all baseline-tracked `.nom` entities in topological order.
    pub(super) fn reconcile_entity_moves(&mut self) -> Result<(), SyncError> {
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
            let remote_bytes = remote_download
                .as_ref()
                .map(|dl| dl.object.bytes.as_slice());
            let remote_etag = remote_download
                .as_ref()
                .map(|dl| dl.object.meta.etag.as_str().to_owned());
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
                remote_bytes,
                remote_etag,
                remote_path: Some(remote_dest.clone()),
            });
            self.record_conflict(
                report,
                base_bytes.as_deref(),
                local_bytes.as_deref(),
                remote_bytes,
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
}
