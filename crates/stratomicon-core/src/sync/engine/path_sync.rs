// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Per-path synchronization (push, pull, single-sided updates, local/remote deletion, bounded CAS
//! publish retry loops, and secondary conflict-copy persistence) for [`SyncCycleRunner`].

use crate::error::CoreError;
use crate::fs_util::segments_eq_case_insensitive;
use crate::revision::Revision;
use crate::sync::conflict::{ConflictKind, SyncConflictBuilder, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::handler::{ExtraLocalFileWrite, ReconcileResult};
use crate::sync::remote::{PutCondition, RemoteError, RemoteObjectMeta};
use crate::sync::store::PersistentBaselineEntry;

use super::rollback::{
    record_corrupt_remote_nom_log, LocalBytesSource, RemoteIntegrityCheck, RemoteIntegrityOutcome,
};
use super::types::{
    build_corrupt_remote_report, build_suffixed_extra_path, resolve_baseline_entry_entity_id,
    LazyLocalRead, NomBaselineMeta, ReconcileBytesParams, StagedExtraFile, SyncCoreAccess,
    SyncCycleRunner, MAX_EXTRA_FILE_COLLISION_ATTEMPTS, SYNC_ENGINE_HANDLER_ID,
};

impl<A: SyncCoreAccess> SyncCycleRunner<'_, A> {
    /// Handles a tracked file deleted locally while still present on remote.
    pub(super) fn handle_local_deleted_file(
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
        let remote_bytes = remote_download.object.bytes.as_slice();
        let fresh_remote_etag = &remote_download.object.meta.etag;
        let remote_parsed = &remote_download.parsed_nom;
        let remote_entity_id = remote_parsed
            .as_ref()
            .ok()
            .and_then(Option::as_ref)
            .map(|node| node.entity.id.as_str());
        let base_bytes = self.load_baseline_bytes(Some(base))?;
        let integrity = self.check_remote_corruption_or_rollback(RemoteIntegrityCheck {
            base_bytes: base_bytes.as_deref(),
            base_entry: Some(base),
            check_corruption: false,
            entity_id: base.entity_id.clone(),
            local_bytes: LocalBytesSource::Loaded(None),
            local_path: None,
            relative_path: path,
            remote_bytes,
            remote_etag: fresh_remote_etag,
            remote_parsed,
            remote_path: None,
            rollback_detail_etag: "Remote object regressed to an older revision while deleted locally; local state preserved.",
            rollback_detail_timestamp: "Remote object regressed to an older revision while deleted locally; local state preserved.",
        })?;
        if integrity != RemoteIntegrityOutcome::Clean {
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

        let detected_at = self.now_utc()?;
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
            remote_bytes: Some(remote_bytes),
            remote_etag: Some(fresh_remote_etag.as_str().to_owned()),
            remote_path: None,
        });
        self.record_conflict(report, base_bytes.as_deref(), None, Some(remote_bytes))?;
        Ok(())
    }

    /// Handles a tracked file absent on remote (delete locally if unchanged, else `FileEditDeleteConflict`).
    pub(super) fn handle_remote_deleted_file(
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

    /// Writes a deterministic secondary file (such as a `keep_both` binary conflict copy) through
    /// `MutationCoordinator` and publishes it idempotently to remote without clobbering unrelated
    /// colliding files or recording mismatched baseline `ETags`.
    #[cfg(test)]
    pub(super) fn persist_and_publish_extra_file(
        &mut self,
        primary_path: &str,
        extra: &ExtraLocalFileWrite,
        initial_path: &str,
    ) -> Result<(), SyncError> {
        self.persist_and_publish_extra_file_with_staged(primary_path, extra, initial_path, None)
    }

    /// Finds the first deterministic candidate path (starting with `extra.relative_path`) where
    /// neither local disk nor remote storage holds unrelated bytes differing from `extra.bytes`.
    pub(super) fn resolve_collision_free_extra_path(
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
                    self.bytes_downloaded = self
                        .bytes_downloaded
                        .saturating_add(u64::try_from(remote_obj.bytes.len()).unwrap_or(u64::MAX));
                    if remote_obj.bytes != extra.bytes {
                        continue;
                    }
                }
            }
            return Ok(Some(candidate));
        }
        Ok(None)
    }

    /// Reconciles one vault-relative `path` across local state, remote metadata, and baseline.
    pub(super) fn sync_single_path(&mut self, path: &str) -> Result<(), SyncError> {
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
                match self.put_remote_object(&candidate, &extra.bytes, PutCondition::IfNoneMatch) {
                    Ok(etag) => etag,
                    Err(RemoteError::PreconditionFailed { .. }) => {
                        let Some(remote_object) = self.remote.get_object(&candidate)? else {
                            continue;
                        };
                        self.bytes_downloaded = self.bytes_downloaded.saturating_add(
                            u64::try_from(remote_object.bytes.len()).unwrap_or(u64::MAX),
                        );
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

    /// Pulls a brand-new remote file via `MutationCoordinator::apply_sync_write` with corruption and duplicate-ID gates.
    fn pull_new_remote_file(&mut self, path: &str) -> Result<(), SyncError> {
        let now_utc = self.now_utc()?;
        let Some(remote_dl) = self.fetch_remote(path, false)? else {
            return Ok(());
        };
        let remote_bytes = remote_dl.object.bytes.as_slice();
        let remote_etag = &remote_dl.object.meta.etag;
        let (remote_entity_id, precomputed_meta) = match &remote_dl.parsed_nom {
            Ok(Some(file)) => (
                Some(file.entity.id.clone()),
                Some(NomBaselineMeta::from_file_node(file)),
            ),
            Ok(None) => (None, Some(NomBaselineMeta::default())),
            Err(parse_error) => {
                let report = build_corrupt_remote_report(
                    path,
                    parse_error,
                    None,
                    remote_bytes,
                    remote_etag,
                    now_utc,
                );
                record_corrupt_remote_nom_log(
                    self.core_access,
                    path,
                    &report.conflict_id,
                    remote_bytes.len(),
                )?;
                self.record_conflict(report, None, None, Some(remote_bytes))?;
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
                        remote_bytes: Some(remote_bytes),
                        remote_etag: Some(remote_etag.as_str().to_owned()),
                        remote_path: Some(path.to_owned()),
                    });
                    self.record_conflict(report, None, local_bytes.as_deref(), Some(remote_bytes))?;
                    return Ok(());
                }
            }
        }

        let write_outcome = self
            .core_access
            .with_core(|core| Ok(core.apply_sync_write(path, remote_bytes, None)))?;
        match write_outcome {
            Ok(_) => {
                self.refresh_local_tracked_meta(path, remote_bytes, remote_entity_id.clone())?;
                if let Some(entity_id) = remote_entity_id {
                    self.local_entity_paths.insert(entity_id, path.to_owned());
                }
                self.save_baseline_entry_with_meta(
                    path,
                    remote_bytes,
                    remote_etag.clone(),
                    None,
                    precomputed_meta,
                )?;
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
                    remote_bytes: Some(remote_bytes),
                    remote_etag: Some(remote_etag.as_str().to_owned()),
                    remote_path: Some(path.to_owned()),
                });
                self.record_conflict(report, None, None, Some(remote_bytes))?;
                Ok(())
            }
            Err(error) => Err(SyncError::Core(error)),
        }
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
        let remote_bytes = remote_dl.object.bytes.as_slice();
        let remote_etag = &remote_dl.object.meta.etag;
        let remote_parsed = &remote_dl.parsed_nom;

        let integrity = self.check_remote_corruption_or_rollback(RemoteIntegrityCheck {
            base_bytes: None,
            base_entry: Some(base),
            check_corruption: true,
            entity_id: base.entity_id.clone(),
            local_bytes: LocalBytesSource::LazyPath(path),
            local_path: None,
            relative_path: path,
            remote_bytes,
            remote_etag,
            remote_parsed,
            remote_path: None,
            rollback_detail_etag:
                "Remote object regressed to a superseded revision; local file preserved.",
            rollback_detail_timestamp:
                "Remote revision timestamp regressed below local baseline; local file preserved.",
        })?;
        if integrity != RemoteIntegrityOutcome::Clean {
            return Ok(());
        }

        // NOM-SYNC-010 Step 1.3 entity identity gate: both <entity_id> and <entity_directive>
        // must match across baseline/local and remote.
        let precomputed_meta = match remote_parsed {
            Ok(Some(remote_file)) => {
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
                        remote_bytes: Some(remote_bytes),
                        remote_etag: Some(remote_etag.as_str().to_owned()),
                        remote_path: None,
                    });
                    self.record_conflict(
                        report,
                        base_bytes.as_deref(),
                        local_bytes.as_deref(),
                        Some(remote_bytes),
                    )?;
                    return Ok(());
                }
                Some(NomBaselineMeta::from_file_node(remote_file))
            }
            Ok(None) => Some(NomBaselineMeta::default()),
            Err(_) => None,
        };

        if Revision::from_bytes(remote_bytes) == local_revision {
            self.save_baseline_entry_with_meta(
                path,
                remote_bytes,
                remote_etag.clone(),
                Some(base),
                precomputed_meta,
            )?;
            self.summary.unchanged.push(path.to_owned());
            self.cleanly_synced_paths.insert(path.to_owned());
            return Ok(());
        }

        let write_outcome = self.core_access.with_core(|core| {
            Ok(core.apply_sync_write(path, remote_bytes, Some(&local_revision)))
        })?;
        match write_outcome {
            Ok(_) => {
                self.save_baseline_entry_with_meta(
                    path,
                    remote_bytes,
                    remote_etag.clone(),
                    Some(base),
                    precomputed_meta,
                )?;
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
        match self.put_remote_object(path, &local_bytes, PutCondition::IfNoneMatch) {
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

    /// Executes the bounded CAS publish retry loop (`initial_attempt..=max_publish_attempts`):
    /// fetches current remote bytes, runs [`crate::sync::handler::SyncHandler::reconcile`],
    /// publishes with `If-Match`, retries on `PreconditionFailed`, and commits merged bytes
    /// locally through `MutationCoordinator`.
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
                match self.put_remote_object(path, &local_bytes, PutCondition::IfNoneMatch) {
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

            let remote_bytes = remote_dl.object.bytes.as_slice();
            let remote_etag = &remote_dl.object.meta.etag;
            let remote_parsed = &remote_dl.parsed_nom;

            if baseline.is_some() {
                let rollback_check = self
                    .check_remote_corruption_or_rollback(RemoteIntegrityCheck {
                    base_bytes: base_bytes.as_deref(),
                    base_entry: baseline,
                    check_corruption: false,
                    entity_id: baseline.and_then(|entry| entry.entity_id.clone()),
                    local_bytes: LocalBytesSource::Loaded(Some(&local_bytes)),
                    local_path: None,
                    relative_path: path,
                    remote_bytes,
                    remote_etag,
                    remote_parsed,
                    remote_path: None,
                    rollback_detail_etag:
                        "Remote object regressed to a superseded revision; local file preserved.",
                    rollback_detail_timestamp:
                        "Remote object regressed to a superseded revision; local file preserved.",
                })?;
                if rollback_check != RemoteIntegrityOutcome::Clean {
                    return Ok(());
                }
            }

            if local_bytes.as_slice() == remote_bytes {
                let precomputed_meta = match remote_parsed {
                    Ok(Some(file)) => Some(NomBaselineMeta::from_file_node(file)),
                    Ok(None) => Some(NomBaselineMeta::default()),
                    Err(_) => None,
                };
                self.save_baseline_entry_with_meta(
                    path,
                    remote_bytes,
                    remote_etag.clone(),
                    baseline,
                    precomputed_meta,
                )?;
                self.summary.unchanged.push(path.to_owned());
                self.cleanly_synced_paths.insert(path.to_owned());
                return Ok(());
            }

            let corrupt_check = self.check_remote_corruption_or_rollback(RemoteIntegrityCheck {
                base_bytes: None,
                base_entry: None,
                check_corruption: true,
                entity_id: None,
                local_bytes: LocalBytesSource::Loaded(Some(&local_bytes)),
                local_path: None,
                relative_path: path,
                remote_bytes,
                remote_etag,
                remote_parsed,
                remote_path: None,
                rollback_detail_etag: "",
                rollback_detail_timestamp: "",
            })?;
            if corrupt_check != RemoteIntegrityOutcome::Clean {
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
                    remote: remote_bytes,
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
                        Some(remote_bytes),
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
                                remote_bytes: Some(remote_bytes),
                                remote_etag: Some(remote_etag.as_str().to_owned()),
                                remote_path: None,
                            });
                            self.record_conflict(
                                report,
                                base_bytes.as_deref(),
                                Some(&local_bytes),
                                Some(remote_bytes),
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
                    let staged_extra = if merged_bytes.as_slice() == remote_bytes {
                        None
                    } else if let (Some(extra), Some(initial_extra_path)) = (
                        acknowledged_meta.extra_local_write.as_ref(),
                        resolved_extra_path.as_deref(),
                    ) {
                        Some(self.stage_extra_file_locally(path, extra, initial_extra_path)?)
                    } else {
                        None
                    };

                    let final_etag = if merged_bytes.as_slice() == remote_bytes {
                        remote_etag.clone()
                    } else {
                        match self.put_remote_object(
                            path,
                            &merged_bytes,
                            PutCondition::IfMatch(remote_etag.clone()),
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
                    let precomputed_meta = if acknowledged_meta.entity_id.is_some() {
                        Some(NomBaselineMeta::from_acknowledged_meta(&acknowledged_meta))
                    } else {
                        None
                    };
                    self.save_baseline_entry_with_meta(
                        path,
                        &merged_bytes,
                        final_etag,
                        baseline,
                        precomputed_meta,
                    )?;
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
                    self.bytes_downloaded = self.bytes_downloaded.saturating_add(
                        u64::try_from(remote_object.bytes.len()).unwrap_or(u64::MAX),
                    );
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
                match self.put_remote_object(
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
}
