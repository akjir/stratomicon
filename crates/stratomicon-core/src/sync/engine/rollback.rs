// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Three-layer remote rollback detection (`sync_generation`, prior-`ETag` ring, monotonic `.nom`
//! revision timestamps), shared remote corruption/rollback verification, and read-only rollback
//! conflict reporting for [`SyncCycleRunner`].

use std::collections::HashMap;

use stratomicon_library::nom_base::FileNode;
use stratomicon_library::NomUtcTimestamp;
use stratomicon_plugin::has_nom_extension;

use crate::logging::LogLevel;
use crate::sync::conflict::{ConflictKind, SyncConflictBuilder, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::remote::{RemoteEtag, RemoteObjectMeta};
use crate::sync::store::{
    compute_max_nom_live_timestamp, PersistentBaselineEntry, MAX_STORED_SYNC_CONFLICTS,
};

use super::types::{
    build_corrupt_remote_report_with_paths, parse_nom_bytes_opt, resolve_baseline_entry_entity_id,
    CorruptRemoteReportParams, SyncCoreAccess, SyncCycleRunner, SYNC_ENGINE_HANDLER_ID,
};

/// Supplies local file bytes to [`SyncCycleRunner::check_remote_corruption_or_rollback`],
/// deferring disk reads via [`Self::LazyPath`] unless corruption or rollback actually triggers.
#[derive(Clone, Copy)]
pub(super) enum LocalBytesSource<'a> {
    LazyPath(&'a str),
    Loaded(Option<&'a [u8]>),
}

/// Shared parameters for validating a fetched remote payload against Layer 1 `.nom` corruption
/// and Layer B/C rollback signals, recording the corresponding conflict when triggered.
pub(super) struct RemoteIntegrityCheck<'a> {
    pub(super) base_bytes: Option<&'a [u8]>,
    pub(super) base_entry: Option<&'a PersistentBaselineEntry>,
    pub(super) check_corruption: bool,
    pub(super) entity_id: Option<String>,
    pub(super) local_bytes: LocalBytesSource<'a>,
    pub(super) local_path: Option<String>,
    pub(super) relative_path: &'a str,
    pub(super) remote_bytes: &'a [u8],
    pub(super) remote_etag: &'a RemoteEtag,
    pub(super) remote_parsed: &'a Result<Option<FileNode>, String>,
    pub(super) remote_path: Option<String>,
    pub(super) rollback_detail_etag: &'a str,
    pub(super) rollback_detail_timestamp: &'a str,
}

/// Outcome returned by [`SyncCycleRunner::check_remote_corruption_or_rollback`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum RemoteIntegrityOutcome {
    Clean,
    CorruptRecorded,
    RollbackRecorded,
}

impl<A: SyncCoreAccess> SyncCycleRunner<'_, A> {
    /// Returns `true` when any tracked baseline entry owns `entity_id`, computing the lookup set
    /// once in `O(N)` and answering subsequent queries in `O(1)`.
    pub(super) fn baseline_contains_entity_id(&mut self, entity_id: &str) -> bool {
        let ids = self.baseline_entity_ids.get_or_insert_with(|| {
            self.baseline_state
                .entries
                .values()
                .filter_map(|entry| entry.entity_id.clone())
                .collect()
        });
        ids.contains(entity_id)
    }

    /// Evaluates Layer C `.nom` monotonic timestamp rollback against `base` and its stored
    /// baseline bytes `B`, excluding prunable `deleted` tombstones per `NOM-SYNC-008` #3.
    pub(super) fn check_nom_timestamp_rollback(
        &self,
        base: &PersistentBaselineEntry,
        remote_file: Option<&FileNode>,
    ) -> Result<bool, SyncError> {
        let Some(remote) = remote_file else {
            return Ok(false);
        };
        if let Some(expected_entity_id) = base.entity_id.as_deref() {
            if expected_entity_id != remote.entity.id.as_str() {
                return Ok(false);
            }
            if let Some(base_entity_modified) = base.entity_modified {
                if remote.entity.modified < base_entity_modified {
                    return Ok(true);
                }
            }
        }
        let base_bytes = self.load_baseline_bytes(Some(base))?;
        let expected_entity_id = resolve_baseline_entry_entity_id(base, base_bytes.as_deref());
        if expected_entity_id.as_deref() != Some(remote.entity.id.as_str()) {
            return Ok(false);
        }
        if let Some(base_entity_modified) = base.entity_modified {
            if remote.entity.modified < base_entity_modified {
                return Ok(true);
            }
        }
        Ok(is_nom_timestamp_rollback_with_baseline_bytes(
            base,
            base_bytes.as_deref(),
            Some(remote),
        ))
    }

    /// Validates a downloaded remote object against Layer 1 `.nom` corruption (when
    /// `check.check_corruption` is `true`) and Layer B prior-`ETag` / Layer C monotonic timestamp
    /// rollback (when `check.base_entry` is `Some`), reading baseline and local conflict snapshots
    /// at most once and only when needed.
    pub(super) fn check_remote_corruption_or_rollback(
        &mut self,
        check: RemoteIntegrityCheck<'_>,
    ) -> Result<RemoteIntegrityOutcome, SyncError> {
        if check.check_corruption {
            if let Err(parse_error) = check.remote_parsed {
                let lazy_local = match check.local_bytes {
                    LocalBytesSource::Loaded(_) => None,
                    LocalBytesSource::LazyPath(path) => self.load_local_bytes_for_conflict(path)?,
                };
                let effective_local = match check.local_bytes {
                    LocalBytesSource::Loaded(bytes) => bytes,
                    LocalBytesSource::LazyPath(_) => lazy_local.as_deref(),
                };
                let detected_at = self.now_utc()?;
                let report = build_corrupt_remote_report_with_paths(CorruptRemoteReportParams {
                    detected_at,
                    local_bytes: effective_local,
                    local_path: check.local_path,
                    parse_error,
                    relative_path: check.relative_path,
                    remote_bytes: check.remote_bytes,
                    remote_etag: check.remote_etag,
                    remote_path: check.remote_path,
                });
                record_corrupt_remote_nom_log(
                    self.core_access,
                    check.relative_path,
                    &report.conflict_id,
                    check.remote_bytes.len(),
                )?;
                self.record_conflict(report, None, effective_local, Some(check.remote_bytes))?;
                return Ok(RemoteIntegrityOutcome::CorruptRecorded);
            }
        }

        let Some(base_entry) = check.base_entry else {
            return Ok(RemoteIntegrityOutcome::Clean);
        };
        let remote_ast = check.remote_parsed.as_ref().ok().and_then(Option::as_ref);
        let etag_rolled_back = base_entry.has_prior_etag(check.remote_etag);
        let mut owned_base_bytes: Option<Vec<u8>> = None;
        let timestamp_rolled_back = if etag_rolled_back {
            false
        } else if let Some(remote) = remote_ast {
            let entity_mismatch_fast = base_entry
                .entity_id
                .as_deref()
                .is_some_and(|expected_id| expected_id != remote.entity.id.as_str());
            if entity_mismatch_fast {
                false
            } else if base_entry.entity_id.is_some()
                && base_entry
                    .entity_modified
                    .is_some_and(|base_mod| remote.entity.modified < base_mod)
            {
                true
            } else if let Some(provided) = check.base_bytes {
                is_nom_timestamp_rollback_with_baseline_bytes(
                    base_entry,
                    Some(provided),
                    Some(remote),
                )
            } else {
                owned_base_bytes = self.load_baseline_bytes(Some(base_entry))?;
                is_nom_timestamp_rollback_with_baseline_bytes(
                    base_entry,
                    owned_base_bytes.as_deref(),
                    Some(remote),
                )
            }
        } else {
            false
        };
        if !etag_rolled_back && !timestamp_rolled_back {
            return Ok(RemoteIntegrityOutcome::Clean);
        }

        self.rollback_detected = true;
        let layer = if etag_rolled_back {
            "prior_etag"
        } else {
            "nom_timestamp"
        };
        let resolved_entity_id = check.entity_id.or_else(|| base_entry.entity_id.clone());
        record_rollback_detected_log(
            self.core_access,
            layer,
            Some(check.relative_path),
            resolved_entity_id.as_deref(),
            None,
            None,
        )?;
        if check.base_bytes.is_none() && owned_base_bytes.is_none() {
            owned_base_bytes = self.load_baseline_bytes(Some(base_entry))?;
        }
        let effective_base_bytes = check.base_bytes.or(owned_base_bytes.as_deref());
        let lazy_local = match check.local_bytes {
            LocalBytesSource::Loaded(_) => None,
            LocalBytesSource::LazyPath(path) => self.load_local_bytes_for_conflict(path)?,
        };
        let effective_local = match check.local_bytes {
            LocalBytesSource::Loaded(bytes) => bytes,
            LocalBytesSource::LazyPath(_) => lazy_local.as_deref(),
        };
        let detail = if etag_rolled_back {
            check.rollback_detail_etag
        } else {
            check.rollback_detail_timestamp
        };
        let detected_at = self.now_utc()?;
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: effective_base_bytes,
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at,
            detail,
            entity_id: resolved_entity_id,
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::SyncGenerationRollback,
            local_bytes: effective_local,
            local_path: check.local_path,
            relative_path: check.relative_path,
            remote_bytes: Some(check.remote_bytes),
            remote_etag: Some(check.remote_etag.as_str().to_owned()),
            remote_path: check.remote_path,
        });
        self.record_conflict(
            report,
            effective_base_bytes,
            effective_local,
            Some(check.remote_bytes),
        )?;
        Ok(RemoteIntegrityOutcome::RollbackRecorded)
    }

    /// Checks a remote move target against Layer B prior-`ETag` and Layer C timestamp rollback.
    /// Returns `true` when rollback was detected and recorded (caller must abort move mutations).
    pub(super) fn detect_and_record_remote_move_rollback(
        &mut self,
        base_path: &str,
        actual_local_path: Option<&str>,
        base_entry: &PersistentBaselineEntry,
        remote_dest: &str,
    ) -> Result<bool, SyncError> {
        let Some(remote_download) = self.fetch_remote(remote_dest, false)? else {
            return Ok(false);
        };
        let remote_bytes = remote_download.object.bytes.as_slice();
        let remote_etag = &remote_download.object.meta.etag;
        let remote_ast = remote_download
            .parsed_nom
            .as_ref()
            .ok()
            .and_then(Option::as_ref);
        let etag_rolled_back = base_entry.has_prior_etag(remote_etag);
        let mut base_bytes: Option<Vec<u8>> = None;
        let timestamp_rolled_back = if etag_rolled_back || remote_ast.is_none() {
            false
        } else {
            base_bytes = self.load_baseline_bytes(Some(base_entry))?;
            is_nom_timestamp_rollback_with_baseline_bytes(
                base_entry,
                base_bytes.as_deref(),
                remote_ast,
            )
        };
        if !etag_rolled_back && !timestamp_rolled_back {
            return Ok(false);
        }
        self.rollback_detected = true;
        let layer = if etag_rolled_back {
            "prior_etag"
        } else {
            "nom_timestamp"
        };
        record_rollback_detected_log(
            self.core_access,
            layer,
            Some(base_path),
            base_entry.entity_id.as_deref(),
            None,
            None,
        )?;
        if base_bytes.is_none() {
            base_bytes = self.load_baseline_bytes(Some(base_entry))?;
        }
        let local_bytes = match actual_local_path {
            Some(local_path) => self.load_local_bytes_for_conflict(local_path)?,
            None => None,
        };
        let detected_at = self.now_utc()?;
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: base_bytes.as_deref(),
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at,
            detail: "Remote object regressed to an older backup path and revision; newer local file preserved.",
            entity_id: base_entry.entity_id.clone(),
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::SyncGenerationRollback,
            local_bytes: local_bytes.as_deref(),
            local_path: actual_local_path
                .filter(|_| local_bytes.is_some())
                .map(str::to_owned),
            relative_path: base_path,
            remote_bytes: Some(remote_bytes),
            remote_etag: Some(remote_etag.as_str().to_owned()),
            remote_path: Some(remote_dest.to_owned()),
        });
        self.record_conflict(
            report,
            base_bytes.as_deref(),
            local_bytes.as_deref(),
            Some(remote_bytes),
        )?;
        self.remove_remote_cache_entry(remote_dest);
        self.handled_paths.insert(base_path.to_owned());
        if let Some(local_path) = actual_local_path.filter(|_| local_bytes.is_some()) {
            if local_path == base_path || !self.baseline_state.entries.contains_key(local_path) {
                self.handled_paths.insert(local_path.to_owned());
            }
        }
        self.mark_rollback_remote_path_handled(remote_dest, base_entry.entity_id.as_deref());
        Ok(true)
    }

    /// Evaluates one `path` during a rollback-detected cycle without executing any remote
    /// `PUT`/`DELETE` mutations or local file writes/deletions.
    pub(super) fn handle_path_under_rollback(
        &mut self,
        path: &str,
        has_local: bool,
        remote_meta: Option<&RemoteObjectMeta>,
        baseline: Option<&PersistentBaselineEntry>,
    ) -> Result<(), SyncError> {
        if let Some(base) = baseline {
            if let Some(resolved_path) = base
                .resolved_remote_path
                .as_deref()
                .filter(|resolved| *resolved != path)
            {
                return self.handle_anchored_entry_under_rollback(path, base, resolved_path);
            }
            let observed_etag = remote_meta.map(|meta| meta.etag.clone());
            if observed_etag.as_ref() != Some(&base.remote_etag) {
                if self.summary.conflicts.len() >= MAX_STORED_SYNC_CONFLICTS {
                    self.warn_conflict_limit_dropped_once(path);
                    return Ok(());
                }
                let base_bytes = self.load_baseline_bytes(Some(base))?;
                let actual_local_path: Option<String> = match base.entity_id.as_deref() {
                    Some(base_id) => self.local_entity_paths.get(base_id).cloned(),
                    None => has_local.then(|| path.to_owned()),
                };
                let local_bytes = match actual_local_path.as_deref() {
                    Some(local_path) => self.load_local_bytes_for_conflict(local_path)?,
                    None => None,
                };
                let (remote_download, effective_etag) = if remote_meta.is_some() {
                    if let Some(dl) = self.fetch_remote(path, false)? {
                        let remote_entity_id = dl
                            .parsed_nom
                            .as_ref()
                            .ok()
                            .and_then(Option::as_ref)
                            .map(|node| node.entity.id.clone());
                        self.record_probed_remote_entity_id(path, remote_entity_id.as_deref());
                        let matches_base_entity = base.entity_id.is_none()
                            || remote_entity_id.as_deref() == base.entity_id.as_deref();
                        if matches_base_entity {
                            (Some(dl), observed_etag)
                        } else {
                            if let Some(base_id) = base.entity_id.as_deref() {
                                if let Some(moved_remote_path) =
                                    self.find_remote_moved_path(base_id, path, None)?
                                {
                                    return self.record_moved_path_under_rollback(
                                        path,
                                        actual_local_path.as_deref(),
                                        base,
                                        base_bytes.as_deref(),
                                        local_bytes.as_deref(),
                                        &moved_remote_path,
                                    );
                                }
                            }
                            let remote_belongs_to_other_tracked_entity =
                                remote_entity_id.as_deref().is_some_and(|remote_id| {
                                    self.baseline_contains_entity_id(remote_id)
                                });
                            if remote_belongs_to_other_tracked_entity {
                                (None, None)
                            } else {
                                (Some(dl), observed_etag)
                            }
                        }
                    } else {
                        (None, None)
                    }
                } else {
                    if let Some(base_id) = base.entity_id.as_deref() {
                        if let Some(moved_remote_path) =
                            self.find_remote_moved_path(base_id, path, None)?
                        {
                            return self.record_moved_path_under_rollback(
                                path,
                                actual_local_path.as_deref(),
                                base,
                                base_bytes.as_deref(),
                                local_bytes.as_deref(),
                                &moved_remote_path,
                            );
                        }
                    }
                    (None, None)
                };
                let remote_bytes = remote_download
                    .as_ref()
                    .map(|dl| dl.object.bytes.as_slice());
                let detail = if effective_etag.is_none() {
                    "Remote sync generation rolled back and this post-backup file is missing remotely; local file preserved."
                } else {
                    "Remote sync generation rolled back to an older snapshot; newer local file preserved."
                };
                let detected_at = self.now_utc()?;
                let report = SyncConflictReport::build(SyncConflictBuilder {
                    base_bytes: base_bytes.as_deref(),
                    block_ids: Vec::new(),
                    conflict_copy_path: None,
                    detected_at,
                    detail,
                    entity_id: base.entity_id.clone(),
                    handler_id: SYNC_ENGINE_HANDLER_ID,
                    kind: ConflictKind::SyncGenerationRollback,
                    local_bytes: local_bytes.as_deref(),
                    local_path: actual_local_path
                        .filter(|local_path| local_path != path && local_bytes.is_some()),
                    relative_path: path,
                    remote_bytes,
                    remote_etag: effective_etag.map(|etag| etag.as_str().to_owned()),
                    remote_path: None,
                });
                self.record_conflict(
                    report,
                    base_bytes.as_deref(),
                    local_bytes.as_deref(),
                    remote_bytes,
                )?;
                return Ok(());
            }
            // Remote ETag matches baseline: report unchanged only if local is also unchanged;
            // never issue remote PUT/DELETE against a rolled-back server.
            if has_local
                && self
                    .local_files
                    .get(path)
                    .is_some_and(|snapshot| snapshot.revision == base.source_digest)
            {
                self.summary.unchanged.push(path.to_owned());
                self.cleanly_synced_paths.insert(path.to_owned());
            }
            return Ok(());
        }

        // Baseline is None: never resurrect remote-only files from a rolled-back backup and never
        // push new local files to a rolled-back remote.
        let Some(meta) = remote_meta else {
            return Ok(());
        };
        if self.summary.conflicts.len() >= MAX_STORED_SYNC_CONFLICTS {
            self.warn_conflict_limit_dropped_once(path);
            return Ok(());
        }
        let Some(remote_download) = self.fetch_remote(path, false)? else {
            return Ok(());
        };
        let remote_bytes = remote_download.object.bytes.as_slice();
        let remote_etag = &remote_download.object.meta.etag;
        let remote_entity_id = remote_download
            .parsed_nom
            .as_ref()
            .ok()
            .and_then(Option::as_ref)
            .map(|node| node.entity.id.clone());
        let local_bytes = if has_local {
            self.load_local_bytes_for_conflict(path)?
        } else {
            None
        };
        if local_bytes.as_deref() == Some(remote_bytes) {
            return Ok(());
        }
        let detail = if has_local {
            "Remote sync generation rolled back and an untracked file diverges from local disk; local file preserved."
        } else {
            "Remote sync generation rolled back and a previously deleted or untracked file reappeared remotely; local state preserved."
        };
        let detected_at = self.now_utc()?;
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: None,
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at,
            detail,
            entity_id: remote_entity_id,
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::SyncGenerationRollback,
            local_bytes: local_bytes.as_deref(),
            local_path: None,
            relative_path: path,
            remote_bytes: Some(remote_bytes),
            remote_etag: Some(remote_etag.as_str().to_owned()),
            remote_path: Some(meta.path.clone()),
        });
        self.record_conflict(report, None, local_bytes.as_deref(), Some(remote_bytes))?;
        Ok(())
    }

    /// Marks `remote_path` handled under rollback unless another baseline entry owns it (or holds
    /// a chained anchor pointing elsewhere).
    pub(super) fn mark_rollback_remote_path_handled(
        &mut self,
        remote_path: &str,
        expected_owner_id: Option<&str>,
    ) {
        let remote_owned_by_other =
            self.baseline_state
                .entries
                .get(remote_path)
                .is_some_and(|other| {
                    expected_owner_id.is_none()
                        || other.entity_id.as_deref() != expected_owner_id
                        || other
                            .resolved_remote_path
                            .as_deref()
                            .is_some_and(|resolved| resolved != remote_path)
                });
        if !remote_owned_by_other {
            self.handled_paths.insert(remote_path.to_owned());
        }
    }

    /// Performs a read-only Layer B/C rollback pre-scan across changed baseline `.nom` files
    /// before any destructive local deletions or moves execute, so alphabetical path ordering
    /// never deletes post-backup local files before rollback detection triggers.
    pub(super) fn prescan_remote_nom_rollbacks(&mut self) -> Result<(), SyncError> {
        if self.rollback_detected {
            return Ok(());
        }
        let changed_nom_entries: Vec<(String, PersistentBaselineEntry)> = self
            .baseline_state
            .entries
            .iter()
            .filter_map(|(path, entry)| {
                if self.is_baseline_entry_excluded(path, entry) {
                    return None;
                }
                let remote_path = entry.effective_remote_path(path);
                if has_nom_extension(remote_path)
                    && self
                        .remote_metas
                        .get(remote_path)
                        .is_some_and(|meta| meta.etag != entry.remote_etag)
                {
                    Some((remote_path.to_owned(), entry.clone()))
                } else {
                    None
                }
            })
            .collect();

        for (remote_path, base_entry) in changed_nom_entries {
            let Some(remote_download) = self.fetch_remote(&remote_path, false)? else {
                continue;
            };
            let remote_etag = &remote_download.object.meta.etag;
            let remote_ast = remote_download
                .parsed_nom
                .as_ref()
                .ok()
                .and_then(Option::as_ref);
            let discovered_id = remote_ast.map(|node| node.entity.id.clone());
            self.record_probed_remote_entity_id(&remote_path, discovered_id.as_deref());

            let etag_rolled_back = base_entry.has_prior_etag(remote_etag);
            let timestamp_rolled_back =
                !etag_rolled_back && self.check_nom_timestamp_rollback(&base_entry, remote_ast)?;
            if etag_rolled_back || timestamp_rolled_back {
                self.rollback_detected = true;
                self.vault_rollback_detected = true;
                let layer = if etag_rolled_back {
                    "prior_etag"
                } else {
                    "nom_timestamp"
                };
                record_rollback_detected_log(
                    self.core_access,
                    layer,
                    Some(&remote_path),
                    base_entry.entity_id.as_deref(),
                    None,
                    None,
                )?;
                break;
            }
            self.trim_remote_cache_if_needed(None);
        }
        Ok(())
    }

    /// Evaluates an anchored baseline entry (`base.resolved_remote_path == Some(resolved_path)`)
    /// during a rollback-detected cycle against its actual remote object at `resolved_path` so
    /// anchored baselines are neither falsely deleted as missing nor blinded to real rollbacks.
    fn handle_anchored_entry_under_rollback(
        &mut self,
        base_path: &str,
        base: &PersistentBaselineEntry,
        resolved_path: &str,
    ) -> Result<(), SyncError> {
        let actual_local_path = base
            .entity_id
            .as_deref()
            .and_then(|entity_id| self.local_entity_paths.get(entity_id).cloned());
        let base_bytes = self.load_baseline_bytes(Some(base))?;
        let expected_entity_id = resolve_baseline_entry_entity_id(base, base_bytes.as_deref());
        if let Some(resolved_meta) = self.remote_metas.get(resolved_path).cloned() {
            if let Some(dl) = self.fetch_remote(resolved_path, false)? {
                let remote_entity_id = dl
                    .parsed_nom
                    .as_ref()
                    .ok()
                    .and_then(Option::as_ref)
                    .map(|node| node.entity.id.clone());
                self.record_probed_remote_entity_id(resolved_path, remote_entity_id.as_deref());
                let matches_anchored_entity = match expected_entity_id.as_deref() {
                    Some(expected_id) => remote_entity_id.as_deref() == Some(expected_id),
                    None => true,
                };
                if matches_anchored_entity {
                    self.mark_rollback_remote_path_handled(
                        resolved_path,
                        base.entity_id.as_deref(),
                    );
                    if resolved_meta.etag == base.remote_etag {
                        return Ok(());
                    }
                    if self.summary.conflicts.len() >= MAX_STORED_SYNC_CONFLICTS {
                        self.warn_conflict_limit_dropped_once(base_path);
                        return Ok(());
                    }
                    let local_bytes = match actual_local_path.as_deref() {
                        Some(local_path) => self.load_local_bytes_for_conflict(local_path)?,
                        None => None,
                    };
                    let bytes = dl.object.bytes.as_slice();
                    let etag = &dl.object.meta.etag;
                    let detected_at = self.now_utc()?;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: base_bytes.as_deref(),
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at,
                        detail: "Remote sync generation rolled back to an older snapshot; newer local file preserved.",
                        entity_id: base.entity_id.clone(),
                        handler_id: SYNC_ENGINE_HANDLER_ID,
                        kind: ConflictKind::SyncGenerationRollback,
                        local_bytes: local_bytes.as_deref(),
                        local_path: actual_local_path,
                        relative_path: base_path,
                        remote_bytes: Some(bytes),
                        remote_etag: Some(etag.as_str().to_owned()),
                        remote_path: Some(resolved_path.to_owned()),
                    });
                    self.record_conflict(
                        report,
                        base_bytes.as_deref(),
                        local_bytes.as_deref(),
                        Some(bytes),
                    )?;
                    self.remove_remote_cache_entry(resolved_path);
                    return Ok(());
                }
            }
        }

        if let Some(base_id) = base.entity_id.as_deref() {
            if let Some(moved_remote_path) =
                self.find_remote_moved_path(base_id, resolved_path, Some(base_path))?
            {
                if self.summary.conflicts.len() >= MAX_STORED_SYNC_CONFLICTS {
                    self.warn_conflict_limit_dropped_once(base_path);
                    return Ok(());
                }
                if let Some(moved_dl) = self.fetch_remote(&moved_remote_path, false)? {
                    let moved_bytes = moved_dl.object.bytes.as_slice();
                    let moved_etag = &moved_dl.object.meta.etag;
                    let local_bytes = match actual_local_path.as_deref() {
                        Some(local_path) => self.load_local_bytes_for_conflict(local_path)?,
                        None => None,
                    };
                    let detected_at = self.now_utc()?;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: base_bytes.as_deref(),
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at,
                        detail: "Remote object regressed to an older backup path and revision; newer local file preserved.",
                        entity_id: base.entity_id.clone(),
                        handler_id: SYNC_ENGINE_HANDLER_ID,
                        kind: ConflictKind::SyncGenerationRollback,
                        local_bytes: local_bytes.as_deref(),
                        local_path: actual_local_path,
                        relative_path: base_path,
                        remote_bytes: Some(moved_bytes),
                        remote_etag: Some(moved_etag.as_str().to_owned()),
                        remote_path: Some(moved_remote_path.clone()),
                    });
                    self.record_conflict(
                        report,
                        base_bytes.as_deref(),
                        local_bytes.as_deref(),
                        Some(moved_bytes),
                    )?;
                    self.remove_remote_cache_entry(&moved_remote_path);
                    self.mark_rollback_remote_path_handled(
                        &moved_remote_path,
                        base.entity_id.as_deref(),
                    );
                    return Ok(());
                }
            }
        } else if actual_local_path.is_none() {
            // Unowned anchor whose prior remote object is already gone or replaced by another
            // entity under rollback: do not emit an empty conflict or hide `resolved_path`.
            return Ok(());
        }

        if self.summary.conflicts.len() >= MAX_STORED_SYNC_CONFLICTS {
            self.warn_conflict_limit_dropped_once(base_path);
            return Ok(());
        }
        let local_bytes = match actual_local_path.as_deref() {
            Some(local_path) => self.load_local_bytes_for_conflict(local_path)?,
            None => None,
        };
        let detected_at = self.now_utc()?;
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: base_bytes.as_deref(),
            block_ids: Vec::new(),
            conflict_copy_path: None,
            detected_at,
            detail: "Remote sync generation rolled back and this post-backup file is missing remotely; local file preserved.",
            entity_id: base.entity_id.clone(),
            handler_id: SYNC_ENGINE_HANDLER_ID,
            kind: ConflictKind::SyncGenerationRollback,
            local_bytes: local_bytes.as_deref(),
            local_path: actual_local_path,
            relative_path: base_path,
            remote_bytes: None,
            remote_etag: None,
            remote_path: None,
        });
        self.record_conflict(report, base_bytes.as_deref(), local_bytes.as_deref(), None)?;
        Ok(())
    }

    /// Records a rollback conflict when a tracked entity moved to `moved_remote_path` in the
    /// rolled-back remote snapshot, handling both Layer B/C per-entity regressions and vault-wide
    /// rollbacks with fresh `ETag`s.
    fn record_moved_path_under_rollback(
        &mut self,
        path: &str,
        actual_local_path: Option<&str>,
        base: &PersistentBaselineEntry,
        base_bytes: Option<&[u8]>,
        local_bytes: Option<&[u8]>,
        moved_remote_path: &str,
    ) -> Result<(), SyncError> {
        let recorded = self.detect_and_record_remote_move_rollback(
            path,
            actual_local_path,
            base,
            moved_remote_path,
        )?;
        if !recorded {
            if self.vault_rollback_detected {
                if let Some(moved_dl) = self.fetch_remote(moved_remote_path, false)? {
                    let moved_bytes = moved_dl.object.bytes.as_slice();
                    let moved_etag = &moved_dl.object.meta.etag;
                    let detected_at = self.now_utc()?;
                    let report = SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes,
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at,
                        detail: "Remote object regressed to an older backup path and revision; newer local file preserved.",
                        entity_id: base.entity_id.clone(),
                        handler_id: SYNC_ENGINE_HANDLER_ID,
                        kind: ConflictKind::SyncGenerationRollback,
                        local_bytes,
                        local_path: actual_local_path
                            .filter(|_| local_bytes.is_some())
                            .map(str::to_owned),
                        relative_path: path,
                        remote_bytes: Some(moved_bytes),
                        remote_etag: Some(moved_etag.as_str().to_owned()),
                        remote_path: Some(moved_remote_path.to_owned()),
                    });
                    self.record_conflict(report, base_bytes, local_bytes, Some(moved_bytes))?;
                    self.remove_remote_cache_entry(moved_remote_path);
                    self.handled_paths.insert(path.to_owned());
                    if let Some(local_path) = actual_local_path.filter(|_| local_bytes.is_some()) {
                        if local_path == path
                            || !self.baseline_state.entries.contains_key(local_path)
                        {
                            self.handled_paths.insert(local_path.to_owned());
                        }
                    }
                    self.mark_rollback_remote_path_handled(
                        moved_remote_path,
                        base.entity_id.as_deref(),
                    );
                }
            } else {
                // Single-entity mid-cycle rollback: do not emit an untracked `base: None` conflict
                // for a cleanly moved peer's destination path.
                self.handled_paths.insert(path.to_owned());
                self.mark_rollback_remote_path_handled(
                    moved_remote_path,
                    base.entity_id.as_deref(),
                );
            }
        }
        Ok(())
    }
}

/// Returns `true` when `remote_file` carries the same `<entity_id>` as `base` yet its monotonic
/// `.nom` entity timestamp or any surviving Top-Level Block timestamp regressed below baseline `B`.
///
/// Prunable `deleted` tombstones (`NOM-SYNC-008` #3) and removed blocks never trigger false
/// rollback signals.
pub(super) fn is_nom_timestamp_rollback_with_baseline_bytes(
    base: &PersistentBaselineEntry,
    base_bytes: Option<&[u8]>,
    remote_file: Option<&FileNode>,
) -> bool {
    let Some(remote) = remote_file else {
        return false;
    };
    let expected_entity_id = resolve_baseline_entry_entity_id(base, base_bytes);
    if expected_entity_id.as_deref() != Some(remote.entity.id.as_str()) {
        return false;
    }
    if let Some(base_entity_mod) = base.entity_modified {
        if remote.entity.modified < base_entity_mod {
            return true;
        }
    }
    if let Some(base_doc) = base_bytes.and_then(parse_nom_bytes_opt) {
        if base_doc.entity.id == remote.entity.id {
            if remote.entity.modified < base_doc.entity.modified {
                return true;
            }
            let mut base_block_timestamps: HashMap<&str, NomUtcTimestamp> =
                HashMap::with_capacity(base_doc.entity.blocks.len());
            for block in &base_doc.entity.blocks {
                let effective_ts = block.modified.unwrap_or(base_doc.entity.modified);
                base_block_timestamps.insert(block.id.as_str(), effective_ts);
            }
            for remote_block in &remote.entity.blocks {
                if let Some(&base_ts) = base_block_timestamps.get(remote_block.id.as_str()) {
                    let remote_ts = remote_block.modified.unwrap_or(remote.entity.modified);
                    if remote_ts < base_ts {
                        return true;
                    }
                }
            }
            return false;
        }
    }
    if let Some(base_max_mod) = base.max_block_modified {
        if compute_max_nom_live_timestamp(remote) < base_max_mod {
            return true;
        }
    }
    false
}

/// Emits a redacted `Warn` diagnostic entry when a remote `.nom` payload fails syntax or
/// structural validation and is quarantined instead of written locally.
pub(super) fn record_corrupt_remote_nom_log<A: SyncCoreAccess>(
    core_access: &mut A,
    relative_path: &str,
    conflict_id: &str,
    remote_byte_len: usize,
) -> Result<(), SyncError> {
    core_access.with_core(|core| {
        core.record_sync_log_lazy(LogLevel::Warn, "sync.remote.corrupt_nom", None, |fields| {
            fields.insert("conflict_id".to_owned(), conflict_id.to_owned());
            fields.insert("path".to_owned(), relative_path.to_owned());
            fields.insert("remote_bytes".to_owned(), remote_byte_len.to_string());
        });
        Ok(())
    })
}

/// Emits a redacted `Warn` diagnostic entry when Layer A (`sync_generation`), Layer B
/// (`prior_etag`), or Layer C (`nom_timestamp`) rollback protection triggers.
pub(super) fn record_rollback_detected_log<A: SyncCoreAccess>(
    core_access: &mut A,
    layer: &'static str,
    relative_path: Option<&str>,
    entity_id: Option<&str>,
    baseline_generation: Option<u64>,
    observed_generation: Option<u64>,
) -> Result<(), SyncError> {
    core_access.with_core(|core| {
        core.record_sync_log_lazy(LogLevel::Warn, "sync.rollback.detected", None, |fields| {
            fields.insert("layer".to_owned(), layer.to_owned());
            if let Some(path) = relative_path {
                fields.insert("path".to_owned(), path.to_owned());
            }
            if let Some(id) = entity_id {
                fields.insert("entity_id".to_owned(), id.to_owned());
            }
            if let Some(baseline_gen) = baseline_generation {
                fields.insert("baseline_generation".to_owned(), baseline_gen.to_string());
            }
            if let Some(observed_gen) = observed_generation {
                fields.insert("observed_generation".to_owned(), observed_gen.to_string());
            }
        });
        Ok(())
    })
}
