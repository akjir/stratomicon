// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bounded per-cycle remote caching, remote entity-ID probing, lazy verified local file I/O,
//! baseline/conflict store persistence, and swap staging path allocation for [`SyncCycleRunner`].

use std::collections::{BTreeMap, BTreeSet};
use std::io::ErrorKind;
use std::sync::Arc;

use rayon::prelude::{IntoParallelIterator, ParallelIterator};
use stratomicon_library::NomUtcTimestamp;
use stratomicon_plugin::has_nom_extension;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::fs_util::run_bounded_parallel;
use crate::logging::LogLevel;
use crate::revision::Revision;
use crate::runtime::RelativeNomPath;
use crate::services::ResolvedVaultFileHandle;
use crate::sync::conflict::{ConflictKind, SyncConflictBuilder, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::remote::{PutCondition, RemoteError, RemoteEtag};
use crate::sync::resolution::format_bounded_conflict_copy_path;
use crate::sync::store::{
    extract_nom_baseline_metadata, PersistentBaselineEntry, PersistentBaselineState,
    SyncLocalStore, MAX_STORED_SYNC_CONFLICTS,
};

use super::types::{
    extract_nom_identity, extract_normalized_extension, is_case_only_same_file_move_alias,
    parse_and_validate_remote_nom, parse_nom_bytes_opt, CachedRemoteObject, LazyLocalRead,
    LocalTrackedMeta, NomBaselineMeta, SyncCoreAccess, SyncCycleRunner, SyncCycleSummary,
    MAX_REMOTE_CACHE_BYTES, MAX_REMOTE_CACHE_ENTRIES, MAX_SWAP_STAGING_ATTEMPTS,
    SYNC_ENGINE_HANDLER_ID,
};

impl<A: SyncCoreAccess> SyncCycleRunner<'_, A> {
    /// Allocates an unused temporary sibling `.nom` path for breaking a rename cycle.
    pub(super) fn allocate_swap_staging_path(
        &mut self,
        base_path: &str,
        entity_id: &str,
    ) -> Result<Option<String>, SyncError> {
        let short_id = entity_id.get(..6).unwrap_or(entity_id);
        for attempt in 1..=MAX_SWAP_STAGING_ATTEMPTS {
            let suffix = format!("sync-swap-{short_id}-{attempt}");
            let candidate = format_bounded_conflict_copy_path(base_path, &suffix)
                .unwrap_or_else(|| format!("sync-swap-{short_id}-{attempt}.nom"));
            if RelativeNomPath::parse(&candidate).is_err() {
                continue;
            }
            if !self.remote_metas.contains_key(&candidate)
                && !self.is_local_path_occupied(&candidate)?
            {
                return Ok(Some(candidate));
            }
        }
        Ok(None)
    }

    /// Populates the single-pass queue of unprobed remote `.nom` paths once per cycle so
    /// [`Self::find_remote_moved_path`] executes in `O(M + K)` total time across folder renames.
    pub(super) fn ensure_remote_nom_probe_queue(&mut self) {
        if self.remote_nom_probe_initialized {
            return;
        }
        self.remote_nom_probe_initialized = true;
        for (path, meta) in &self.remote_metas {
            if !has_nom_extension(path) || self.remote_entity_ids.contains_key(path.as_str()) {
                continue;
            }
            let unchanged_baseline =
                self.baseline_state
                    .entries
                    .get(path.as_str())
                    .is_some_and(|base| {
                        base.resolved_remote_path.is_none()
                            && base.entity_id.is_some()
                            && base.remote_etag == meta.etag
                    });
            if !unchanged_baseline {
                self.unprobed_remote_nom_paths.push_back(path.clone());
            }
        }
    }

    /// Resolves the expected `<entity_directive>` for a baseline-tracked local `.nom` file
    /// from the cycle snapshot, falling back to stored baseline bytes when absent.
    pub(super) fn expected_nom_directive(
        &mut self,
        local_path: &str,
        base: &PersistentBaselineEntry,
    ) -> Result<Option<String>, SyncError> {
        if let Some(directive) = self
            .local_files
            .get(local_path)
            .and_then(|meta| meta.entity_directive.clone())
        {
            return Ok(Some(directive));
        }
        let base_bytes = self.load_baseline_bytes(Some(base))?;
        Ok(base_bytes
            .as_deref()
            .and_then(parse_nom_bytes_opt)
            .map(|node| node.entity.directive))
    }

    /// Returns `true` when `candidate` exists locally with bytes differing from `expected_bytes`.
    pub(super) fn extra_candidate_collides_locally(
        &mut self,
        candidate: &str,
        expected_bytes: &[u8],
    ) -> Result<bool, SyncError> {
        let existing_handle =
            self.core_access
                .with_core(|core| match core.resolve_vault_file_handle(candidate) {
                    Ok(handle) => Ok(Some(handle)),
                    Err(CoreError::FileNotFound) => Ok(None),
                    Err(error) => Err(SyncError::Core(error)),
                })?;
        let Some(handle) = existing_handle else {
            return Ok(false);
        };
        match handle.read_bounded_bytes() {
            Ok(existing_bytes) => Ok(existing_bytes != expected_bytes),
            Err(CoreError::FileNotFound) => Ok(false),
            Err(CoreError::Io(ref io_error)) if io_error.kind() == ErrorKind::NotFound => Ok(false),
            Err(_) => Ok(true),
        }
    }

    /// Downloads `path` from remote, returning an [`Arc<CachedRemoteObject>`] without cloning
    /// payloads, caching entries only when their byte length fits within [`MAX_REMOTE_CACHE_BYTES`].
    pub(super) fn fetch_remote(
        &mut self,
        path: &str,
        force_refresh: bool,
    ) -> Result<Option<Arc<CachedRemoteObject>>, SyncError> {
        if !force_refresh {
            if let Some(existing) = self.remote_cache.get(path) {
                return Ok(Some(Arc::clone(existing)));
            }
        }
        let Some(object) = self.remote.get_object(path)? else {
            self.remove_remote_cache_entry(path);
            return Ok(None);
        };
        let payload_len = object.bytes.len();
        self.bytes_downloaded = self
            .bytes_downloaded
            .saturating_add(u64::try_from(payload_len).unwrap_or(u64::MAX));
        let parsed_nom = parse_and_validate_remote_nom(path, &object.bytes);
        let cached = Arc::new(CachedRemoteObject { object, parsed_nom });
        if payload_len <= MAX_REMOTE_CACHE_BYTES {
            self.insert_remote_cache_entry(path.to_owned(), Arc::clone(&cached));
            self.trim_remote_cache_if_needed(Some(path));
        } else {
            self.remove_remote_cache_entry(path);
        }
        Ok(Some(cached))
    }

    /// Searches probed and unprobed remote `.nom` paths for a moved file carrying `entity_id` at
    /// a path distinct from `base_path`, visiting each candidate at most once per cycle while
    /// keeping `remote_cache` strictly bounded.
    pub(super) fn find_remote_moved_path(
        &mut self,
        entity_id: &str,
        base_path: &str,
        preferred_path: Option<&str>,
    ) -> Result<Option<String>, SyncError> {
        if let Some(known_path) = self.remote_path_by_entity_id.get(entity_id).cloned() {
            if known_path != base_path && self.remote_metas.contains_key(known_path.as_str()) {
                return Ok(Some(known_path));
            }
        }

        if let Some(preferred) = preferred_path {
            if preferred != base_path
                && has_nom_extension(preferred)
                && self.remote_metas.contains_key(preferred)
            {
                if let Some(cached_id) = self.remote_entity_ids.get(preferred) {
                    if cached_id.as_deref() == Some(entity_id) {
                        return Ok(Some(preferred.to_owned()));
                    }
                } else {
                    let unchanged_baseline = self
                        .baseline_state
                        .entries
                        .get(preferred)
                        .zip(self.remote_metas.get(preferred))
                        .is_some_and(|(base, meta)| {
                            base.resolved_remote_path.is_none()
                                && base.entity_id.is_some()
                                && base.remote_etag == meta.etag
                        });
                    if !unchanged_baseline {
                        let discovered_id = self.probe_remote_entity_id(preferred)?;
                        if discovered_id.as_deref() == Some(entity_id) {
                            return Ok(Some(preferred.to_owned()));
                        }
                        self.trim_remote_cache_if_needed(None);
                    }
                }
            }
        }

        self.ensure_remote_nom_probe_queue();
        while let Some(candidate) = self.unprobed_remote_nom_paths.pop_front() {
            if !self.remote_metas.contains_key(candidate.as_str())
                || self.remote_entity_ids.contains_key(candidate.as_str())
            {
                continue;
            }
            let discovered_id = self.probe_remote_entity_id(&candidate)?;
            if candidate != base_path && discovered_id.as_deref() == Some(entity_id) {
                return Ok(Some(candidate));
            }
            self.trim_remote_cache_if_needed(None);
        }
        Ok(None)
    }

    /// Inserts `cached` for `path`, updating tracked cached byte usage accurately.
    pub(super) fn insert_remote_cache_entry(
        &mut self,
        path: String,
        cached: Arc<CachedRemoteObject>,
    ) {
        self.remove_remote_cache_entry(path.as_str());
        self.remote_cache_bytes = self
            .remote_cache_bytes
            .saturating_add(cached.object.bytes.len());
        self.remote_cache.insert(path, cached);
    }

    /// Returns `true` when `path` or `entry.resolved_remote_path` matches active vault exclusions.
    pub(super) fn is_baseline_entry_excluded(
        &self,
        path: &str,
        entry: &PersistentBaselineEntry,
    ) -> bool {
        self.exclusions.is_file_excluded(path)
            || entry
                .resolved_remote_path
                .as_deref()
                .is_some_and(|remote_path| self.exclusions.is_file_excluded(remote_path))
    }

    /// Returns `true` when `candidate` currently exists on local disk with bytes identical to `expected_bytes`.
    pub(super) fn is_local_file_identical(
        &mut self,
        candidate: &str,
        expected_bytes: &[u8],
    ) -> Result<bool, SyncError> {
        let existing_handle =
            self.core_access
                .with_core(|core| match core.resolve_vault_file_handle(candidate) {
                    Ok(handle) => Ok(Some(handle)),
                    Err(CoreError::FileNotFound) => Ok(None),
                    Err(error) => Err(SyncError::Core(error)),
                })?;
        let Some(handle) = existing_handle else {
            return Ok(false);
        };
        match handle.read_bounded_bytes() {
            Ok(existing_bytes) => Ok(existing_bytes == expected_bytes),
            Err(CoreError::FileNotFound) => Ok(false),
            Err(CoreError::Io(ref io_error)) if io_error.kind() == ErrorKind::NotFound => Ok(false),
            Err(error) => Err(SyncError::Core(error)),
        }
    }

    /// Returns `true` when `remote_dest` is occupied by a distinct local file, permitting
    /// case-only renames of `base_path` itself on case-insensitive filesystems (Windows NTFS, Android).
    pub(super) fn is_local_move_dest_occupied(
        &mut self,
        base_path: &str,
        remote_dest: &str,
    ) -> Result<bool, SyncError> {
        if self.local_files.contains_key(remote_dest) {
            return Ok(true);
        }
        let dest_handle = self.core_access.with_core(|core| {
            match core.resolve_vault_file_handle(remote_dest) {
                Ok(handle) => Ok(Some(handle)),
                Err(CoreError::FileNotFound) => Ok(None),
                Err(error) => Err(SyncError::Core(error)),
            }
        })?;
        let Some(dest_handle) = dest_handle else {
            return Ok(false);
        };
        let is_same_file_case_alias = self.local_files.get(base_path).is_some_and(|source| {
            is_case_only_same_file_move_alias(
                base_path,
                remote_dest,
                source.handle.canonical_path(),
                dest_handle.canonical_path(),
            )
        });
        Ok(!is_same_file_case_alias)
    }

    /// Returns `true` when `relative_path` currently exists locally in either the cycle snapshot
    /// or live on disk.
    pub(super) fn is_local_path_occupied(
        &mut self,
        relative_path: &str,
    ) -> Result<bool, SyncError> {
        if self.local_files.contains_key(relative_path) {
            return Ok(true);
        }
        self.core_access
            .with_core(|core| match core.resolve_vault_file_handle(relative_path) {
                Ok(_) => Ok(true),
                Err(CoreError::FileNotFound) => Ok(false),
                Err(error) => Err(SyncError::Core(error)),
            })
    }

    /// Returns `true` when `path` itself or its persisted baseline entry matches vault exclusions.
    pub(super) fn is_path_or_baseline_excluded(&self, path: &str) -> bool {
        self.exclusions.is_file_excluded(path)
            || self
                .baseline_state
                .entries
                .get(path)
                .is_some_and(|entry| self.is_baseline_entry_excluded(path, entry))
    }

    /// Loads baseline bytes `B` for `entry` off-lock from `<state_dir>/sync/blobs/`.
    pub(super) fn load_baseline_bytes(
        &self,
        entry: Option<&PersistentBaselineEntry>,
    ) -> Result<Option<Vec<u8>>, SyncError> {
        match entry {
            Some(base) => self.sync_store.read_baseline_bytes(base),
            None => Ok(None),
        }
    }

    /// Best-effort off-lock read of current local bytes for capturing conflict side snapshots.
    pub(super) fn load_local_bytes_for_conflict(
        &self,
        path: &str,
    ) -> Result<Option<Vec<u8>>, SyncError> {
        let Some(meta) = self.local_files.get(path) else {
            return Ok(None);
        };
        match meta.handle.read_bounded_bytes() {
            Ok(bytes) => Ok(Some(bytes)),
            Err(CoreError::FileNotFound) => Ok(None),
            Err(CoreError::Io(ref io_error)) if io_error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(SyncError::Core(error)),
        }
    }

    /// Lazily reads on-disk bytes for a tracked `path` off-lock, verifying the live SHA-256 digest
    /// still matches the cycle-start snapshot revision so concurrent local edits defer via OCC.
    pub(super) fn load_local_bytes_verified(&self, path: &str) -> Result<LazyLocalRead, SyncError> {
        let Some(meta) = self.local_files.get(path) else {
            return Ok(LazyLocalRead::NotTracked);
        };
        let bytes = match meta.handle.read_bounded_bytes() {
            Ok(bytes) => bytes,
            Err(CoreError::FileNotFound) => return Ok(LazyLocalRead::ChangedOnDisk),
            Err(CoreError::Io(ref io_error)) if io_error.kind() == ErrorKind::NotFound => {
                return Ok(LazyLocalRead::ChangedOnDisk);
            }
            Err(error) => return Err(SyncError::Core(error)),
        };
        if Revision::from_bytes(&bytes) != meta.revision {
            return Ok(LazyLocalRead::ChangedOnDisk);
        }
        Ok(LazyLocalRead::Loaded(bytes))
    }

    /// Reads the current core UTC timestamp via a short-lived lock scope.
    pub(super) fn now_utc(&mut self) -> Result<NomUtcTimestamp, SyncError> {
        self.core_access.with_core(|core| Ok(core.now_utc()))
    }

    /// Probes and caches the optional `.nom` `<entity_id>` for remote `path` while bounding RAM.
    pub(super) fn probe_remote_entity_id(
        &mut self,
        path: &str,
    ) -> Result<Option<String>, SyncError> {
        if let Some(known_id) = self.remote_entity_ids.get(path) {
            return Ok(known_id.clone());
        }
        let discovered_id = self.fetch_remote(path, false)?.and_then(|dl| {
            dl.parsed_nom
                .as_ref()
                .ok()
                .and_then(Option::as_ref)
                .map(|node| node.entity.id.clone())
        });
        self.record_probed_remote_entity_id(path, discovered_id.as_deref());
        Ok(discovered_id)
    }

    /// Executes a remote `PUT` and records uploaded bytes in `self.bytes_uploaded` on success.
    pub(super) fn put_remote_object(
        &mut self,
        path: &str,
        bytes: &[u8],
        condition: PutCondition,
    ) -> Result<RemoteEtag, RemoteError> {
        let etag = self.remote.put_object(path, bytes, condition)?;
        self.bytes_uploaded = self
            .bytes_uploaded
            .saturating_add(u64::try_from(bytes.len()).unwrap_or(u64::MAX));
        Ok(etag)
    }

    /// Streams lossless base/local/remote conflict side payloads off-lock to content-addressed
    /// storage (bounded by [`MAX_STORED_SYNC_CONFLICTS`]) and records `report` in the cycle summary.
    pub(super) fn record_conflict(
        &mut self,
        report: SyncConflictReport,
        base: Option<&[u8]>,
        local: Option<&[u8]>,
        remote: Option<&[u8]>,
    ) -> Result<(), SyncError> {
        if self.summary.conflicts.len() < MAX_STORED_SYNC_CONFLICTS {
            self.sync_store.write_conflict_blobs(base, local, remote)?;
            self.core_access.with_core(|core| {
                core.record_sync_log_lazy(
                    LogLevel::Warn,
                    "sync.conflict.detected",
                    None,
                    |fields| {
                        fields.insert("conflict_id".to_owned(), report.conflict_id.clone());
                        fields.insert("kind".to_owned(), report.kind.as_str().to_owned());
                        fields.insert("path".to_owned(), report.relative_path.clone());
                        if let Some(ref entity_id) = report.entity_id {
                            fields.insert("entity_id".to_owned(), entity_id.clone());
                        }
                    },
                );
                Ok(())
            })?;
            self.summary.conflicts.push(report);
        } else {
            self.warn_conflict_limit_dropped_once(&report.relative_path);
        }
        Ok(())
    }

    /// Emits a `LogLevel::Warn` diagnostic once per cycle when [`MAX_STORED_SYNC_CONFLICTS`]
    /// prevents persisting additional conflict records.
    pub(super) fn warn_conflict_limit_dropped_once(&mut self, relative_path: &str) {
        if self.conflict_limit_warned {
            return;
        }
        self.conflict_limit_warned = true;
        let path = relative_path.to_owned();
        let _ = self.core_access.with_core(|core| {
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

    /// Detects local `.nom` files sharing the same `<entity_id>` (for example after an external
    /// filesystem copy), records [`ConflictKind::DuplicateEntityId`] conflicts, and excludes all
    /// colliding paths from move detection and remote upload.
    pub(super) fn record_duplicate_local_entity_conflicts(&mut self) -> Result<(), SyncError> {
        if self.rollback_detected || self.duplicate_local_entity_ids.is_empty() {
            return Ok(());
        }
        let duplicates: Vec<(String, Vec<String>)> = self
            .duplicate_local_entity_ids
            .iter()
            .map(|(entity_id, paths)| (entity_id.clone(), paths.clone()))
            .collect();
        for (entity_id, colliding_paths) in duplicates {
            let baseline_match = self
                .baseline_state
                .entries
                .iter()
                .find(|(path, entry)| {
                    !self.is_baseline_entry_excluded(path, entry)
                        && entry.entity_id.as_deref() == Some(entity_id.as_str())
                })
                .map(|(path, entry)| (path.clone(), entry.clone()));
            let primary_path = baseline_match
                .as_ref()
                .and_then(|(base_path, _)| {
                    colliding_paths
                        .iter()
                        .find(|candidate| *candidate == base_path)
                        .cloned()
                })
                .or_else(|| colliding_paths.first().cloned());
            let Some(primary_path) = primary_path else {
                continue;
            };
            let base_bytes =
                self.load_baseline_bytes(baseline_match.as_ref().map(|(_, entry)| entry))?;
            let detected_at = self.now_utc()?;
            for duplicate_path in &colliding_paths {
                if duplicate_path == &primary_path {
                    continue;
                }
                let local_bytes = self.load_local_bytes_for_conflict(duplicate_path)?;
                let report = SyncConflictReport::build(SyncConflictBuilder {
                    base_bytes: base_bytes.as_deref(),
                    block_ids: Vec::new(),
                    conflict_copy_path: None,
                    detected_at,
                    detail: "Multiple local files declare the same entity identifier; remove or reassign duplicate files before syncing.",
                    entity_id: Some(entity_id.clone()),
                    handler_id: SYNC_ENGINE_HANDLER_ID,
                    kind: ConflictKind::DuplicateEntityId,
                    local_bytes: local_bytes.as_deref(),
                    local_path: Some(duplicate_path.clone()),
                    relative_path: &primary_path,
                    remote_bytes: None,
                    remote_etag: None,
                    remote_path: None,
                });
                self.record_conflict(report, base_bytes.as_deref(), local_bytes.as_deref(), None)?;
            }
            for path in colliding_paths {
                self.handled_paths.insert(path);
            }
            if let Some((base_path, entry)) = baseline_match {
                self.handled_paths.insert(base_path);
                if let Some(resolved_path) = entry.resolved_remote_path {
                    if !self.baseline_state.entries.contains_key(&resolved_path)
                        && !self.local_files.contains_key(&resolved_path)
                    {
                        self.handled_paths.insert(resolved_path);
                    }
                }
            }
        }
        Ok(())
    }

    /// Records a discovered remote `.nom` entity ID in the per-cycle identity caches.
    pub(super) fn record_probed_remote_entity_id(
        &mut self,
        path: &str,
        discovered_id: Option<&str>,
    ) {
        self.remote_entity_ids
            .insert(path.to_owned(), discovered_id.map(ToOwned::to_owned));
        if let Some(entity_id) = discovered_id {
            let matches_unanchored_baseline_at_same_path =
                self.baseline_state.entries.get(path).is_some_and(|entry| {
                    entry.resolved_remote_path.is_none()
                        && entry.entity_id.as_deref() == Some(entity_id)
                });
            if !matches_unanchored_baseline_at_same_path {
                self.remote_path_by_entity_id
                    .entry(entity_id.to_owned())
                    .or_insert_with(|| path.to_owned());
            }
        }
    }

    /// Refreshes the in-memory `local_files` snapshot after a local sync write or move.
    pub(super) fn refresh_local_tracked_meta(
        &mut self,
        relative_path: &str,
        bytes: &[u8],
        entity_id: Option<String>,
    ) -> Result<(), SyncError> {
        let handle = self.core_access.with_core(|core| {
            match core.resolve_vault_file_handle(relative_path) {
                Ok(found) => Ok(Some(found)),
                Err(CoreError::FileNotFound) => Ok(None),
                Err(error) => Err(SyncError::Core(error)),
            }
        })?;
        if let Some(resolved_handle) = handle {
            let (parsed_id, entity_directive) = extract_nom_identity(relative_path, bytes);
            self.local_files.insert(
                relative_path.to_owned(),
                LocalTrackedMeta {
                    entity_directive,
                    entity_id: entity_id.or(parsed_id),
                    handle: resolved_handle,
                    revision: Revision::from_bytes(bytes),
                },
            );
        }
        Ok(())
    }

    /// Removes `path` from the in-memory baseline map only when it still holds the matching
    /// anchored pending-delete entry (`entity_id` + `resolved_remote_path`).
    pub(super) fn remove_anchored_baseline_entry(
        &mut self,
        path: &str,
        expected_entity_id: Option<&str>,
        expected_remote_path: &str,
    ) {
        let matches_anchor = self.baseline_state.entries.get(path).is_some_and(|entry| {
            entry.entity_id.as_deref() == expected_entity_id
                && entry.resolved_remote_path.as_deref() == Some(expected_remote_path)
        });
        if matches_anchor {
            self.remove_baseline_entry(path);
        }
    }

    /// Removes `path` from the in-memory baseline map and marks baseline dirty for persistence.
    pub(super) fn remove_baseline_entry(&mut self, path: &str) {
        if self.baseline_state.entries.remove(path).is_some() {
            self.baseline_dirty = true;
        }
    }

    /// Removes `path` from the in-memory baseline map only when still owned by `entity_id`.
    pub(super) fn remove_baseline_entry_if_owned(&mut self, path: &str, entity_id: &str) {
        let owned = self
            .baseline_state
            .entries
            .get(path)
            .is_some_and(|entry| entry.entity_id.as_deref() == Some(entity_id));
        if owned {
            self.remove_baseline_entry(path);
        }
    }

    /// Removes `path` from the per-cycle remote cache and decrements tracked cached byte usage.
    pub(super) fn remove_remote_cache_entry(&mut self, path: &str) {
        if let Some(removed) = self.remote_cache.remove(path) {
            self.remote_cache_bytes = self
                .remote_cache_bytes
                .saturating_sub(removed.object.bytes.len());
        }
    }

    /// Writes `bytes` into the baseline blob store off-lock and records an updated baseline entry
    /// for `path`, extracting `.nom` metadata when absent.
    pub(super) fn save_baseline_entry(
        &mut self,
        path: &str,
        bytes: &[u8],
        remote_etag: RemoteEtag,
        previous_entry: Option<&PersistentBaselineEntry>,
    ) -> Result<(), SyncError> {
        self.save_baseline_entry_with_meta(path, bytes, remote_etag, previous_entry, None)
    }

    /// Writes `bytes` into the baseline blob store off-lock and records an updated baseline entry
    /// for `path`, reusing `precomputed_nom` metadata when available to avoid re-parsing `.nom`.
    pub(super) fn save_baseline_entry_with_meta(
        &mut self,
        path: &str,
        bytes: &[u8],
        remote_etag: RemoteEtag,
        previous_entry: Option<&PersistentBaselineEntry>,
        precomputed_nom: Option<NomBaselineMeta>,
    ) -> Result<(), SyncError> {
        let source_digest = self.sync_store.write_baseline_blob(bytes)?;
        let synced_at = self.now_utc()?;
        let (entity_id, entity_modified, max_block_modified) = match precomputed_nom {
            Some(meta) => (
                meta.entity_id,
                meta.entity_modified,
                meta.max_block_modified,
            ),
            None => extract_nom_baseline_metadata(path, bytes),
        };
        let mut entry = PersistentBaselineEntry {
            byte_size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
            entity_id,
            entity_modified,
            max_block_modified,
            previous_remote_etags: Vec::new(),
            relative_path: path.to_owned(),
            remote_etag,
            resolved_remote_path: None,
            source_digest,
            sync_generation: self.effective_generation,
            synced_at,
        };
        if let Some(previous) = previous_entry {
            entry.inherit_prior_etags(previous);
        }
        self.baseline_state.entries.insert(path.to_owned(), entry);
        self.baseline_dirty = true;
        Ok(())
    }

    /// Returns `true` when `path` is excluded by vault path exclusions or an active plugin
    /// `sync_strategy ignore` rule.
    pub(super) fn should_ignore_path(&mut self, path: &str) -> Result<bool, SyncError> {
        if self.exclusions.is_file_excluded(path) {
            return Ok(true);
        }
        if has_nom_extension(path) {
            return Ok(false);
        }
        let extension = extract_normalized_extension(path);
        if self.engine.extension_handlers.contains_key(&extension) {
            return Ok(false);
        }
        self.core_access
            .with_core(|core| Ok(self.engine.is_path_ignored_by_core(core, path)))
    }

    /// Evicts cached remote payloads until both entry count and cumulative bytes stay within
    /// [`MAX_REMOTE_CACHE_ENTRIES`] and [`MAX_REMOTE_CACHE_BYTES`], keeping `protected_path`.
    pub(super) fn trim_remote_cache_if_needed(&mut self, protected_path: Option<&str>) {
        while self.remote_cache.len() > MAX_REMOTE_CACHE_ENTRIES
            || self.remote_cache_bytes > MAX_REMOTE_CACHE_BYTES
        {
            let Some(evict_key) = self
                .remote_cache
                .keys()
                .find(|key| Some(key.as_str()) != protected_path)
                .cloned()
            else {
                break;
            };
            self.remove_remote_cache_entry(evict_key.as_str());
        }
    }

    /// Checks off-lock whether the live on-disk file at `relative_path` still matches `expected_revision`.
    pub(super) fn verify_live_local_revision(
        &mut self,
        relative_path: &str,
        expected_revision: &Revision,
    ) -> Result<bool, SyncError> {
        if let Some(meta) = self.local_files.get(relative_path) {
            let live = meta.handle.compute_bounded_revision()?;
            return Ok(live.as_ref() == Some(expected_revision));
        }
        let handle = self.core_access.with_core(|core| {
            match core.resolve_vault_file_handle(relative_path) {
                Ok(found) => Ok(Some(found)),
                Err(CoreError::FileNotFound) => Ok(None),
                Err(error) => Err(SyncError::Core(error)),
            }
        })?;
        let Some(handle) = handle else {
            return Ok(false);
        };
        let live = handle.compute_bounded_revision()?;
        Ok(live.as_ref() == Some(expected_revision))
    }
}

/// Computes the next unresolved conflict map from the already-loaded `previous` map without
/// re-reading `conflicts.json` from disk, returning `(next_map, conflicts_changed)`.
pub(super) fn build_next_conflicts_map(
    previous: &BTreeMap<String, SyncConflictReport>,
    cleanly_synced_paths: &BTreeSet<String>,
    summary: &SyncCycleSummary,
) -> (BTreeMap<String, SyncConflictReport>, bool) {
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
        next.insert(report.conflict_id.clone(), report.clone());
    }
    let changed = next != *previous;
    (next, changed)
}

/// Emits conflict change events and aggregate conflict summary diagnostics under a brief `CoreApi` lock.
pub(super) fn emit_cycle_conflict_notifications(
    core: &mut CoreApi,
    next_conflicts: &BTreeMap<String, SyncConflictReport>,
    conflicts_changed: bool,
    summary: &SyncCycleSummary,
) {
    if conflicts_changed {
        let exclusions = core.vault_exclusions_arc();
        let conflict_ids: Vec<String> = next_conflicts
            .values()
            .filter(|report| !report.matches_exclusions(&exclusions))
            .map(|report| report.conflict_id.clone())
            .collect();
        core.emit_sync_conflicts_changed(conflict_ids);
    }

    if !summary.conflicts.is_empty() {
        let cycle_count = summary.conflicts.len();
        let total_unresolved = next_conflicts.len();
        core.record_sync_log_lazy(LogLevel::Warn, "sync.conflict.summary", None, |fields| {
            let mut by_kind: BTreeMap<&'static str, usize> = BTreeMap::new();
            for report in &summary.conflicts {
                *by_kind.entry(report.kind.as_str()).or_insert(0) += 1;
            }
            fields.insert("cycle_count".to_owned(), cycle_count.to_string());
            fields.insert("total_unresolved".to_owned(), total_unresolved.to_string());
            for (kind, count) in by_kind {
                let mut key = String::with_capacity(5 + kind.len());
                key.push_str("kind_");
                key.push_str(kind);
                fields.insert(key, count.to_string());
            }
        });
    }
}

/// Bundled state snapshot passed to [`persist_partial_cycle_state`] on mid-cycle transport errors.
pub(super) struct PartialCyclePersistContext<'a> {
    pub(super) baseline_dirty: bool,
    pub(super) baseline_state: &'a PersistentBaselineState,
    pub(super) cleanly_synced: &'a BTreeSet<String>,
    pub(super) initial_conflicts: &'a BTreeMap<String, SyncConflictReport>,
    pub(super) summary: &'a SyncCycleSummary,
    pub(super) sync_store: &'a SyncLocalStore,
}

/// Persists already-committed baseline and conflict updates strictly inside
/// `core_access.with_core(...)` (guarded by `Mutex<CoreApi>` and `vault_epoch`) on a best-effort
/// basis after a mid-cycle or post-cycle transport error without advancing `last_sync_generation`
/// or `last_synced_at`, logging `Warn` diagnostics whenever persistence fails.
pub(super) fn persist_partial_cycle_state<A: SyncCoreAccess>(
    core_access: &mut A,
    cycle_error: &SyncError,
    context: &PartialCyclePersistContext<'_>,
) {
    let can_persist_partial = !matches!(
        cycle_error,
        SyncError::Core(CoreError::StaleVaultEpoch | CoreError::VaultNotOpen)
    ) && (context.baseline_dirty
        || !context.summary.conflicts.is_empty()
        || !context.cleanly_synced.is_empty());
    if !can_persist_partial {
        return;
    }

    let (next_conflicts, conflicts_changed) = build_next_conflicts_map(
        context.initial_conflicts,
        context.cleanly_synced,
        context.summary,
    );

    let persist_result = core_access.with_core(|core| {
        let mut conflicts_saved_ok = true;
        let mut baseline_saved_ok = true;

        if conflicts_changed {
            if let Err(conflict_error) = context
                .sync_store
                .save_conflict_map_without_gc(&next_conflicts)
            {
                conflicts_saved_ok = false;
                record_partial_persist_warning(core, "conflicts", &conflict_error.to_string());
            }
        }
        if context.baseline_dirty {
            if let Err(save_error) = context
                .sync_store
                .save_baseline_state_without_gc(context.baseline_state)
            {
                baseline_saved_ok = false;
                record_partial_persist_warning(core, "baseline", &save_error.to_string());
            }
        }
        if (conflicts_changed || context.baseline_dirty) && conflicts_saved_ok && baseline_saved_ok
        {
            if let Err(gc_error) = context
                .sync_store
                .gc_unreferenced_blobs(context.baseline_state, &next_conflicts)
            {
                record_partial_persist_warning(core, "blob_gc", &gc_error.to_string());
            }
        }
        if conflicts_saved_ok {
            emit_cycle_conflict_notifications(
                core,
                &next_conflicts,
                conflicts_changed,
                context.summary,
            );
        }
        Ok(())
    });
    if let Err(lock_error) = persist_result {
        let _ = core_access.with_core(|core| {
            record_partial_persist_warning(core, "core_persist", &lock_error.to_string());
            Ok(())
        });
    }
}

/// Scans resolved vault file handles in parallel off-lock via bounded `rayon`, streaming SHA-256
/// digests for non-`.nom` files and validating full Layer-1 `.nom` identity via
/// [`extract_nom_identity`] while producing a deterministic [`BTreeMap`].
pub(super) fn scan_local_vault_handles(
    handles: Vec<ResolvedVaultFileHandle>,
) -> Result<BTreeMap<String, LocalTrackedMeta>, SyncError> {
    let scanned: Vec<Option<(String, LocalTrackedMeta)>> = run_bounded_parallel(|| {
        handles
            .into_par_iter()
            .map(
                |handle| -> Result<Option<(String, LocalTrackedMeta)>, SyncError> {
                    let relative_path = handle.relative_path().to_owned();
                    if has_nom_extension(&relative_path) {
                        let bytes = match handle.read_bounded_bytes() {
                            Ok(bytes) => bytes,
                            Err(CoreError::FileNotFound) => return Ok(None),
                            Err(CoreError::Io(ref io_error))
                                if io_error.kind() == ErrorKind::NotFound =>
                            {
                                return Ok(None);
                            }
                            Err(error) => return Err(SyncError::Core(error)),
                        };
                        let revision = Revision::from_bytes(&bytes);
                        let (entity_id, entity_directive) =
                            extract_nom_identity(&relative_path, &bytes);
                        Ok(Some((
                            relative_path,
                            LocalTrackedMeta {
                                entity_directive,
                                entity_id,
                                handle,
                                revision,
                            },
                        )))
                    } else {
                        let Some(revision) = handle.compute_bounded_revision()? else {
                            return Ok(None);
                        };
                        Ok(Some((
                            relative_path,
                            LocalTrackedMeta {
                                entity_directive: None,
                                entity_id: None,
                                handle,
                                revision,
                            },
                        )))
                    }
                },
            )
            .collect::<Result<Vec<_>, SyncError>>()
    })?;

    let mut snapshots = BTreeMap::new();
    for entry in scanned.into_iter().flatten() {
        snapshots.insert(entry.0, entry.1);
    }
    Ok(snapshots)
}

/// Logs a warning when best-effort persistence of partial sync progress after a mid-cycle error fails.
fn record_partial_persist_warning(core: &mut CoreApi, target: &str, error_detail: &str) {
    let detail =
        format!("Failed to persist partial sync {target} after mid-cycle error: {error_detail}");
    core.record_sync_log_lazy(
        LogLevel::Warn,
        "sync.cycle.partial_persist_failed",
        Some(&detail),
        |fields| {
            fields.insert("target".to_owned(), target.to_owned());
        },
    );
}
