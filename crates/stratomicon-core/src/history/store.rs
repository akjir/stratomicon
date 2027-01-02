// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Encapsulated on-disk local version history store under `<state_dir>/history/` (normally
//! `<app_local_data_dir>/vaults/<vault_id>/history/`).
//!
//! Layout:
//! - `<state_dir>/history/manifest.json`: Atomic JSON manifest of [`HistoryEntryMeta`].
//! - `<state_dir>/history/blobs/<64-hex>.blob`: Immutable content-addressed raw bytes
//!   deduplicated by `sha256` content digest.
//!
//! All reads reject symlinks and special files and enforce bounded limits. All writes use atomic
//! sibling temporary files via [`crate::fs_util`].

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt::Write as _;
use std::fs::{self, Metadata};
use std::io::{Error as IoError, ErrorKind};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use serde_json::Value as JsonValue;
use stratomicon_library::{
    generate_base62_id, is_valid_sha256_hex, NomUtcTimestamp, PathExclusionSet, SECONDS_PER_DAY,
};

use crate::error::CoreError;
use crate::fs_util::{
    ensure_dir_not_symlinked, ensure_non_symlink_directory, ensure_vault_state_dir_safe,
    hash_regular_file_bounded_revision, is_symlink_or_reparse_point,
    read_regular_file_bounded_bytes, remove_file_if_exists, write_bytes_atomically_no_sync,
    FileStatSignature,
};
use crate::logging::{DeferredLogQueue, LogLevel, LogSubsystem};
use crate::revision::{Revision, CONTENT_REVISION_PREFIX};
use crate::runtime::HISTORY_SUBDIRECTORY;

use super::types::{
    validate_history_entry_id, HistoryEntryMeta, HistoryOrigin, HistoryPurgeResult,
    HistoryRetentionPolicy, HistorySnapshot, HISTORY_ENTRY_ID_PREFIX,
    HISTORY_MANIFEST_SCHEMA_VERSION, MAX_HISTORY_MANIFEST_BYTES, MAX_HISTORY_SNAPSHOT_BYTES,
};

/// Subdirectory storing content-addressed raw snapshot blobs.
const BLOBS_SUBDIRECTORY: &str = "blobs";

/// File extension used for content-addressed snapshot blob files.
const BLOB_EXTENSION: &str = ".blob";

/// Random Base62 suffix length appended to each generated history `entry_id`.
const ENTRY_ID_RANDOM_LEN: usize = 6;

/// Standardized error message when `manifest.json` is a symlink or non-regular file.
const HISTORY_MANIFEST_FILE_ERROR: &str =
    "History manifest path must be a regular non-symlink file.";

/// Standardized error message when any history storage directory is symlinked or not a directory.
const HISTORY_STORAGE_DIR_ERROR: &str =
    "History storage directory must be a non-symlink directory.";

/// Canonical manifest filename inside `<state_dir>/history/`.
const MANIFEST_FILE_NAME: &str = "manifest.json";

/// Compact JSON prefix preceding serialized `entries` inside `manifest.json`.
const MANIFEST_JSON_PREFIX: &str = "{\"entries\":[";

/// Input describing one pre-write snapshot captured immediately around a committed mutation.
#[derive(Clone, Debug)]
pub(crate) struct HistoryCaptureInput {
    /// Raw bytes observed on disk prior to the mutation.
    pub(crate) bytes: Vec<u8>,
    /// Optional active change group identifier (`cg-<10-base62>`).
    pub(crate) change_group_id: Option<String>,
    /// Stable 10-character Base62 `.nom` entity identifier when known.
    pub(crate) entity_id: Option<String>,
    /// Canonical operation name (`save_entity`, `update_block`, `delete_entity`, etc.).
    pub(crate) operation: String,
    /// Classified origin of the mutation.
    pub(crate) origin: HistoryOrigin,
    /// Normalized vault-relative path at capture time.
    pub(crate) path: String,
    /// Canonical `sha256:<64-lowercase-hex>` revision of `bytes`.
    pub(crate) previous_revision: String,
    /// Canonical `sha256:<64-lowercase-hex>` revision committed to disk, or `None` on deletion.
    pub(crate) resulting_revision: Option<String>,
}

/// Encapsulated local version history store bound to `<state_dir>/history/` with an in-memory
/// manifest cache invalidated automatically on external file stat/inode changes or errors.
pub(crate) struct HistoryStore {
    blobs_dir: PathBuf,
    cache: Mutex<Option<ManifestCache>>,
    history_dir: PathBuf,
    log_queue: Option<DeferredLogQueue>,
    manifest_path: PathBuf,
    state_dir: PathBuf,
}

impl HistoryStore {
    /// Creates a lazy [`HistoryStore`] handle rooted under `<state_dir>/history/`.
    ///
    /// Does not create directories or files until the first snapshot is captured.
    #[must_use]
    pub(crate) fn new(state_dir: &Path) -> Self {
        let history_dir = state_dir.join(HISTORY_SUBDIRECTORY);
        let blobs_dir = history_dir.join(BLOBS_SUBDIRECTORY);
        let manifest_path = history_dir.join(MANIFEST_FILE_NAME);
        Self {
            blobs_dir,
            cache: Mutex::new(None),
            history_dir,
            log_queue: None,
            manifest_path,
            state_dir: state_dir.to_path_buf(),
        }
    }

    /// Attaches an optional deferred diagnostic log queue for `Trace` performance spans.
    #[must_use]
    pub(crate) fn with_log_queue(mut self, log_queue: Option<DeferredLogQueue>) -> Self {
        self.log_queue = log_queue;
        self
    }

    /// Releases the in-memory cached manifest to reclaim RAM without affecting on-disk snapshots.
    pub(crate) fn trim_memory(&mut self) {
        self.invalidate_cache();
    }

    /// Reads one historical snapshot by `entry_id`, verifying its on-disk SHA-256 integrity.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::HistoryInvalidInput`], [`CoreError::HistoryEntryNotFound`],
    /// [`CoreError::HistorySnapshotCorrupt`], or [`CoreError::Io`].
    #[cfg(test)]
    pub(crate) fn get_snapshot(&self, entry_id: &str) -> Result<HistorySnapshot, CoreError> {
        self.get_snapshot_with_exclusions(entry_id, &PathExclusionSet::empty())
    }

    /// Reads one historical snapshot by `entry_id`, hiding entries whose path matches `exclusions`
    /// as [`CoreError::HistoryEntryNotFound`] before reading snapshot bytes from disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::HistoryInvalidInput`], [`CoreError::HistoryEntryNotFound`],
    /// [`CoreError::HistorySnapshotCorrupt`], or [`CoreError::Io`].
    pub(crate) fn get_snapshot_with_exclusions(
        &self,
        entry_id: &str,
        exclusions: &PathExclusionSet,
    ) -> Result<HistorySnapshot, CoreError> {
        let trace_span = self
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        let validated_id = validate_history_entry_id(entry_id)?;
        let (entries, _) = self.load_manifest()?;
        let entry = entries
            .into_iter()
            .find(|item| item.entry_id == validated_id)
            .ok_or(CoreError::HistoryEntryNotFound)?;
        if exclusions.is_file_excluded(&entry.path) {
            return Err(CoreError::HistoryEntryNotFound);
        }
        let blob_hex = extract_revision_hex(&entry.previous_revision)
            .ok_or(CoreError::HistorySnapshotCorrupt)?;
        let blob_path = self.blob_path(blob_hex);
        self.ensure_ancestors_not_symlinked(true)?;
        let bytes =
            read_regular_file_bounded_bytes(&blob_path, MAX_HISTORY_SNAPSHOT_BYTES, |_, _| {
                CoreError::HistorySnapshotCorrupt
            })
            .map_err(|_| CoreError::HistorySnapshotCorrupt)?;
        let actual_revision = Revision::from_bytes(&bytes);
        if actual_revision.as_str() != entry.previous_revision {
            return Err(CoreError::HistorySnapshotCorrupt);
        }
        if let (Some(queue), Some(span)) = (self.log_queue.as_ref(), trace_span) {
            let byte_count = bytes.len();
            span.finish_with(|duration_us, duration_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Core,
                    "history.get_snapshot",
                    None,
                    |fields| {
                        fields.insert("bytes".to_owned(), byte_count.to_string());
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                    },
                );
            });
        }
        Ok(HistorySnapshot { bytes, entry })
    }

    /// Lists retained history entries matching optional `entity_id`, `relative_path`, and
    /// `change_group_id` filters, sorted newest-first.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Io`] if reading the manifest fails unexpectedly.
    #[cfg(test)]
    pub(crate) fn list_entries(
        &self,
        entity_id: Option<&str>,
        relative_path: Option<&str>,
        change_group_id: Option<&str>,
        limit: usize,
    ) -> Result<(Vec<HistoryEntryMeta>, usize, u64), CoreError> {
        self.list_entries_with_exclusions(
            entity_id,
            relative_path,
            change_group_id,
            limit,
            &PathExclusionSet::empty(),
        )
    }

    /// Lists retained history entries matching filters while omitting any entries whose path
    /// matches `exclusions` prior to totals and pagination truncation.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Io`] if reading the manifest fails unexpectedly.
    pub(crate) fn list_entries_with_exclusions(
        &self,
        entity_id: Option<&str>,
        relative_path: Option<&str>,
        change_group_id: Option<&str>,
        limit: usize,
        exclusions: &PathExclusionSet,
    ) -> Result<(Vec<HistoryEntryMeta>, usize, u64), CoreError> {
        let (entries, _) = self.load_manifest()?;
        let visible: Vec<HistoryEntryMeta> = if exclusions.is_empty() {
            entries
        } else {
            entries
                .into_iter()
                .filter(|entry| !exclusions.is_file_excluded(&entry.path))
                .collect()
        };
        let total_bytes = compute_unique_blob_bytes(&visible);
        let mut matched: Vec<HistoryEntryMeta> = visible
            .into_iter()
            .filter(|entry| {
                let entity_matches = (entity_id.is_none() && relative_path.is_none())
                    || matches_document_target(entry, entity_id, relative_path);
                let group_matches = change_group_id.is_none_or(|target_group| {
                    entry.change_group_id.as_deref() == Some(target_group)
                });
                entity_matches && group_matches
            })
            .collect();
        matched.sort_unstable_by(|left, right| compare_entries_chronologically(right, left));
        let total_count = matched.len();
        matched.truncate(limit);
        Ok((matched, total_count, total_bytes))
    }

    /// Permanently deletes all history entries and orphaned blobs matching `entity_id` and/or `relative_path`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Io`] when removing files or persisting the updated manifest fails.
    #[cfg(test)]
    pub(crate) fn purge_document(
        &mut self,
        entity_id: Option<&str>,
        relative_path: Option<&str>,
    ) -> Result<HistoryPurgeResult, CoreError> {
        self.purge_document_with_exclusions(entity_id, relative_path, &PathExclusionSet::empty())
    }

    /// Permanently deletes all visible history entries and orphaned blobs matching `entity_id`
    /// and/or `relative_path`, preserving any entries whose path matches `exclusions`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Io`] when removing files or persisting the updated manifest fails.
    pub(crate) fn purge_document_with_exclusions(
        &mut self,
        entity_id: Option<&str>,
        relative_path: Option<&str>,
        exclusions: &PathExclusionSet,
    ) -> Result<HistoryPurgeResult, CoreError> {
        let (entries, next_sequence) = self.load_manifest()?;
        if entries.is_empty() {
            return Ok(HistoryPurgeResult::default());
        }
        let original_count = entries.len();
        let mut surviving = Vec::with_capacity(original_count);
        for entry in entries {
            if !exclusions.is_file_excluded(&entry.path)
                && matches_document_target(&entry, entity_id, relative_path)
            {
                continue;
            }
            surviving.push(entry);
        }
        let deleted_entries = original_count.saturating_sub(surviving.len());
        if deleted_entries == 0 {
            return Ok(HistoryPurgeResult::default());
        }
        if surviving.is_empty() {
            let (deleted_blobs, reclaimed_bytes) = self.remove_all_storage_files()?;
            return Ok(HistoryPurgeResult {
                deleted_blobs,
                deleted_entries,
                reclaimed_bytes,
            });
        }
        self.save_manifest(&surviving, next_sequence)?;
        let (deleted_blobs, reclaimed_bytes) = self.prune_orphan_blobs(&surviving)?;
        Ok(HistoryPurgeResult {
            deleted_blobs,
            deleted_entries,
            reclaimed_bytes,
        })
    }

    /// Permanently removes every history manifest entry and snapshot blob for the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Io`] when deleting stored files fails.
    pub(crate) fn purge_vault(&mut self) -> Result<HistoryPurgeResult, CoreError> {
        let deleted_entries = match self.load_manifest() {
            Ok((entries, _)) => entries.len(),
            Err(CoreError::HistorySnapshotCorrupt) => 0,
            Err(error) => return Err(error),
        };
        let (deleted_blobs, reclaimed_bytes) = self.remove_all_storage_files()?;
        Ok(HistoryPurgeResult {
            deleted_blobs,
            deleted_entries,
            reclaimed_bytes,
        })
    }

    /// Captures one pre-write snapshot at explicit UTC instant `now` and enforces `policy` retention.
    ///
    /// Returns `Ok(None)` when disabled, excluded by `policy.excluded_paths`, larger than
    /// `policy.max_total_bytes` / `MAX_HISTORY_SNAPSHOT_BYTES`, or immediately evicted by retention
    /// or [`MAX_HISTORY_MANIFEST_BYTES`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when loading/serializing the manifest or writing the blob/manifest fails.
    pub(crate) fn record_snapshot_at(
        &mut self,
        input: HistoryCaptureInput,
        policy: &HistoryRetentionPolicy,
        now: NomUtcTimestamp,
    ) -> Result<Option<HistoryEntryMeta>, CoreError> {
        self.record_snapshot_at_with_manifest_cap(input, policy, now, MAX_HISTORY_MANIFEST_BYTES)
    }

    /// Captures one pre-write snapshot while enforcing `policy` retention and an explicit
    /// `max_manifest_bytes` ceiling via bounded oldest-entry manifest eviction.
    fn record_snapshot_at_with_manifest_cap(
        &mut self,
        input: HistoryCaptureInput,
        policy: &HistoryRetentionPolicy,
        now: NomUtcTimestamp,
        max_manifest_bytes: usize,
    ) -> Result<Option<HistoryEntryMeta>, CoreError> {
        let trace_span = self
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        if !policy.enabled || policy.is_path_excluded(&input.path) {
            return Ok(None);
        }
        if input.bytes.len() > MAX_HISTORY_SNAPSHOT_BYTES {
            return Ok(None);
        }
        let byte_size = u64::try_from(input.bytes.len()).unwrap_or(u64::MAX);
        if byte_size > policy.max_total_bytes {
            return Ok(None);
        }
        let blob_hex = extract_revision_hex(&input.previous_revision)
            .ok_or(CoreError::InvalidRevision)?
            .to_owned();

        let (mut entries, mut next_sequence) = self.take_or_load_manifest()?;
        let entry_id = format_entry_id(now, next_sequence);
        next_sequence = next_sequence.saturating_add(1);

        let entry = HistoryEntryMeta {
            byte_size,
            captured_at: now,
            change_group_id: input.change_group_id,
            entity_id: input.entity_id,
            entry_id,
            operation: input.operation,
            origin: input.origin,
            path: input.path,
            previous_revision: input.previous_revision,
            resulting_revision: input.resulting_revision,
        };
        entries.push(entry.clone());
        let mut evicted_count = prune_entries_deterministic(&mut entries, policy, now);
        let (serialized_manifest, manifest_evicted) = evict_oldest_entries_to_fit_manifest_cap(
            &mut entries,
            next_sequence,
            max_manifest_bytes,
        );
        evicted_count = evicted_count.saturating_add(manifest_evicted);
        let entry_survived = entries.iter().any(|item| item.entry_id == entry.entry_id);

        if entries.is_empty() {
            let _ = self.remove_all_storage_files()?;
            return Ok(None);
        }

        self.ensure_storage_directories()?;
        let wrote_new_blob =
            entry_survived && self.write_blob_if_absent(&blob_hex, &input.bytes)?;
        if let Err(error) = self.write_serialized_manifest(&serialized_manifest) {
            self.invalidate_cache();
            if wrote_new_blob {
                let _ = remove_file_if_exists(&self.blob_path(&blob_hex));
            }
            return Err(error);
        }
        if evicted_count > 0 {
            let _ = self.prune_orphan_blobs(&entries)?;
        }
        let surviving_count = entries.len();
        self.update_cache_from_disk_stat(entries, next_sequence);
        if let (Some(queue), Some(span)) = (self.log_queue.as_ref(), trace_span) {
            span.finish_with(|duration_us, duration_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Core,
                    "history.capture",
                    None,
                    |fields| {
                        fields.insert("bytes".to_owned(), byte_size.to_string());
                        fields.insert("captured".to_owned(), entry_survived.to_string());
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("entries".to_owned(), surviving_count.to_string());
                        fields.insert("evicted".to_owned(), evicted_count.to_string());
                    },
                );
            });
        }
        Ok(if entry_survived { Some(entry) } else { None })
    }

    /// Returns the on-disk path for one content-addressed blob digest.
    fn blob_path(&self, sha256_hex: &str) -> PathBuf {
        self.blobs_dir.join(format!("{sha256_hex}{BLOB_EXTENSION}"))
    }

    /// Verifies that `<state_dir>`, any enclosing `vaults/` parent, `history/`, and optionally
    /// `blobs/` are real non-symlink directories whenever present on disk.
    fn ensure_ancestors_not_symlinked(&self, include_blobs_dir: bool) -> Result<(), CoreError> {
        ensure_vault_state_dir_safe(&self.state_dir, false, HISTORY_STORAGE_DIR_ERROR)?;
        ensure_dir_not_symlinked(&self.history_dir, HISTORY_STORAGE_DIR_ERROR)?;
        if include_blobs_dir {
            ensure_dir_not_symlinked(&self.blobs_dir, HISTORY_STORAGE_DIR_ERROR)?;
        }
        Ok(())
    }

    /// Ensures `<state_dir>/history/blobs/` exists without traversing symlinks.
    fn ensure_storage_directories(&self) -> Result<(), CoreError> {
        ensure_vault_state_dir_safe(&self.state_dir, true, HISTORY_STORAGE_DIR_ERROR)?;
        ensure_non_symlink_directory(&self.history_dir, HISTORY_STORAGE_DIR_ERROR)?;
        ensure_non_symlink_directory(&self.blobs_dir, HISTORY_STORAGE_DIR_ERROR)?;
        Ok(())
    }

    /// Clears the in-memory manifest cache so subsequent accesses reload from disk.
    fn invalidate_cache(&self) {
        *lock_unpoisoned(&self.cache) = None;
    }

    /// Loads and validates `manifest.json`, reusing the in-memory cache when ancestors remain
    /// non-symlinked and the on-disk regular file stat/inode signature matches.
    fn load_manifest(&self) -> Result<(Vec<HistoryEntryMeta>, u64), CoreError> {
        let trace_span = self
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        self.ensure_ancestors_not_symlinked(false)?;
        let Some(current_sig) = self.stat_regular_manifest_signature()? else {
            self.invalidate_cache();
            return Ok((Vec::new(), 1));
        };
        if current_sig.is_cacheable() {
            let guard = lock_unpoisoned(&self.cache);
            if let Some(cached) = guard.as_ref() {
                if cached.signature == current_sig {
                    let result = (cached.entries.clone(), cached.next_sequence);
                    drop(guard);
                    if let (Some(queue), Some(span)) = (self.log_queue.as_ref(), trace_span) {
                        let count = result.0.len();
                        span.finish_with(|duration_us, duration_ms| {
                            queue.record_lazy(
                                LogLevel::Trace,
                                LogSubsystem::Core,
                                "history.load_manifest",
                                None,
                                |fields| {
                                    fields.insert("cache_hit".to_owned(), "true".to_owned());
                                    fields.insert("duration_ms".to_owned(), duration_ms);
                                    fields
                                        .insert("duration_us".to_owned(), duration_us.to_string());
                                    fields.insert("entries".to_owned(), count.to_string());
                                },
                            );
                        });
                    }
                    return Ok(result);
                }
            }
        }
        let loaded = self.reload_manifest_from_disk(current_sig)?;
        if let (Some(queue), Some(span)) = (self.log_queue.as_ref(), trace_span) {
            let count = loaded.0.len();
            span.finish_with(|duration_us, duration_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Core,
                    "history.load_manifest",
                    None,
                    |fields| {
                        fields.insert("cache_hit".to_owned(), "false".to_owned());
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("entries".to_owned(), count.to_string());
                    },
                );
            });
        }
        Ok(loaded)
    }

    /// Loads `manifest.json` for a mutating operation, moving cached `entries` directly out of
    /// memory without cloning on a warm cache hit while leaving the cache empty until commit.
    fn take_or_load_manifest(&mut self) -> Result<(Vec<HistoryEntryMeta>, u64), CoreError> {
        self.ensure_ancestors_not_symlinked(false)?;
        let Some(current_sig) = self.stat_regular_manifest_signature()? else {
            self.invalidate_cache();
            return Ok((Vec::new(), 1));
        };
        if current_sig.is_cacheable() {
            let mut guard = lock_unpoisoned(&self.cache);
            if guard
                .as_ref()
                .is_some_and(|cached| cached.signature == current_sig)
            {
                if let Some(cached) = guard.take() {
                    return Ok((cached.entries, cached.next_sequence));
                }
            }
        }
        self.invalidate_cache();
        Ok(self
            .read_and_parse_manifest_from_disk()?
            .unwrap_or_else(|| (Vec::new(), 1)))
    }

    /// Reads, validates, and caches `manifest.json` from disk on a cache miss, clearing the cache
    /// on concurrent deletion (`Ok(None)`) or any read/parse error.
    fn reload_manifest_from_disk(
        &self,
        expected_signature: ManifestFileSignature,
    ) -> Result<(Vec<HistoryEntryMeta>, u64), CoreError> {
        match self.read_and_parse_manifest_from_disk() {
            Ok(Some((entries, next_sequence))) => {
                if expected_signature.is_cacheable() {
                    let mut guard = lock_unpoisoned(&self.cache);
                    *guard = Some(ManifestCache {
                        entries: entries.clone(),
                        next_sequence,
                        signature: expected_signature,
                    });
                } else {
                    self.invalidate_cache();
                }
                Ok((entries, next_sequence))
            }
            Ok(None) => {
                self.invalidate_cache();
                Ok((Vec::new(), 1))
            }
            Err(error) => {
                self.invalidate_cache();
                Err(error)
            }
        }
    }

    /// Reads and decodes `manifest.json` directly from disk with strict bounded regular-file checks,
    /// returning `Ok(None)` when the file is absent on disk.
    fn read_and_parse_manifest_from_disk(
        &self,
    ) -> Result<Option<(Vec<HistoryEntryMeta>, u64)>, CoreError> {
        let bytes = match read_regular_file_bounded_bytes(
            &self.manifest_path,
            MAX_HISTORY_MANIFEST_BYTES,
            |_, _| CoreError::HistorySnapshotCorrupt,
        ) {
            Ok(data) => data,
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => {
                return Ok(None);
            }
            Err(error) => return Err(error),
        };

        let parsed: JsonValue =
            serde_json::from_slice(&bytes).map_err(|_| CoreError::HistorySnapshotCorrupt)?;
        let root = parsed
            .as_object()
            .ok_or(CoreError::HistorySnapshotCorrupt)?;
        let schema_version = root
            .get("schema_version")
            .and_then(JsonValue::as_u64)
            .and_then(|value| u32::try_from(value).ok())
            .ok_or(CoreError::HistorySnapshotCorrupt)?;
        if schema_version != HISTORY_MANIFEST_SCHEMA_VERSION {
            return Err(CoreError::HistorySnapshotCorrupt);
        }
        let raw_entries = root
            .get("entries")
            .and_then(JsonValue::as_array)
            .ok_or(CoreError::HistorySnapshotCorrupt)?;
        let mut entries = Vec::with_capacity(raw_entries.len());
        for raw_entry in raw_entries {
            if let Some(meta) = entry_meta_from_json(raw_entry) {
                entries.push(meta);
            }
        }
        let next_sequence = root
            .get("next_sequence")
            .and_then(JsonValue::as_u64)
            .unwrap_or(1)
            .max(1);
        Ok(Some((entries, next_sequence)))
    }

    /// Inspects `manifest.json` via `symlink_metadata`, rejecting symlinks/non-regular files and
    /// returning `Ok(None)` when absent on disk.
    fn stat_regular_manifest_signature(&self) -> Result<Option<ManifestFileSignature>, CoreError> {
        match fs::symlink_metadata(&self.manifest_path) {
            Ok(metadata) => {
                if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                    self.invalidate_cache();
                    return Err(CoreError::Io(IoError::new(
                        ErrorKind::InvalidInput,
                        HISTORY_MANIFEST_FILE_ERROR,
                    )));
                }
                Ok(Some(ManifestFileSignature::from_metadata(&metadata)))
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => {
                self.invalidate_cache();
                Err(CoreError::Io(error))
            }
        }
    }

    /// Populates the in-memory manifest cache after a committed atomic write when the resulting
    /// regular file carries a cacheable positive stat signature.
    fn update_cache_from_disk_stat(&self, entries: Vec<HistoryEntryMeta>, next_sequence: u64) {
        if let Ok(Some(signature)) = self.stat_regular_manifest_signature() {
            if signature.is_cacheable() {
                let mut guard = lock_unpoisoned(&self.cache);
                *guard = Some(ManifestCache {
                    entries,
                    next_sequence,
                    signature,
                });
                return;
            }
        }
        self.invalidate_cache();
    }

    /// Removes any `.blob` files in `blobs/` not referenced by surviving `entries`.
    fn prune_orphan_blobs(&self, entries: &[HistoryEntryMeta]) -> Result<(usize, u64), CoreError> {
        self.ensure_ancestors_not_symlinked(true)?;
        let dir_entries = match fs::read_dir(&self.blobs_dir) {
            Ok(reader) => reader,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok((0, 0)),
            Err(error) => return Err(CoreError::Io(error)),
        };

        let referenced: BTreeSet<&str> = entries
            .iter()
            .filter_map(|entry| extract_revision_hex(&entry.previous_revision))
            .collect();

        let mut deleted_blobs = 0usize;
        let mut reclaimed_bytes = 0u64;
        for dir_entry_result in dir_entries {
            let dir_entry = dir_entry_result?;
            let path = dir_entry.path();
            let metadata = fs::symlink_metadata(&path)?;
            if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                continue;
            }
            let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let Some(stem) = file_name.strip_suffix(BLOB_EXTENSION) else {
                continue;
            };
            if !referenced.contains(stem) {
                let len = metadata.len();
                remove_file_if_exists(&path)?;
                deleted_blobs = deleted_blobs.saturating_add(1);
                reclaimed_bytes = reclaimed_bytes.saturating_add(len);
            }
        }
        Ok((deleted_blobs, reclaimed_bytes))
    }

    /// Deletes `manifest.json`, all `.blob` files, and empty `blobs/` and `history/` directories.
    fn remove_all_storage_files(&self) -> Result<(usize, u64), CoreError> {
        self.ensure_ancestors_not_symlinked(true)?;
        let manifest_exists = match fs::symlink_metadata(&self.manifest_path) {
            Ok(metadata) => {
                if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                    return Err(CoreError::Io(IoError::new(
                        ErrorKind::InvalidInput,
                        HISTORY_MANIFEST_FILE_ERROR,
                    )));
                }
                true
            }
            Err(error) if error.kind() == ErrorKind::NotFound => false,
            Err(error) => return Err(CoreError::Io(error)),
        };
        if manifest_exists {
            remove_file_if_exists(&self.manifest_path)?;
        }
        self.invalidate_cache();
        let (deleted_blobs, reclaimed_bytes) = self.prune_orphan_blobs(&[])?;
        let _ = fs::remove_dir(&self.blobs_dir);
        let _ = fs::remove_dir(&self.history_dir);
        Ok((deleted_blobs, reclaimed_bytes))
    }

    /// Persists `entries` and `next_sequence` atomically to `manifest.json`.
    fn save_manifest(
        &self,
        entries: &[HistoryEntryMeta],
        next_sequence: u64,
    ) -> Result<(), CoreError> {
        let serialized = serialize_manifest(entries, next_sequence)?;
        if let Err(error) = self.write_serialized_manifest(&serialized) {
            self.invalidate_cache();
            return Err(error);
        }
        self.update_cache_from_disk_stat(entries.to_vec(), next_sequence);
        Ok(())
    }

    /// Persists content-addressed `bytes` to `blobs/<sha256_hex>.blob` only when not already
    /// present with matching SHA-256 content, returning `Ok(true)` when a brand-new blob file was
    /// created.
    fn write_blob_if_absent(&self, sha256_hex: &str, bytes: &[u8]) -> Result<bool, CoreError> {
        self.ensure_ancestors_not_symlinked(true)?;
        let target = self.blob_path(sha256_hex);
        let existing_metadata = match fs::symlink_metadata(&target) {
            Ok(metadata) => Some(metadata),
            Err(error) if error.kind() == ErrorKind::NotFound => None,
            Err(error) => return Err(CoreError::Io(error)),
        };
        let mut existed_before = false;
        if let Some(metadata) = existing_metadata {
            if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                return Err(CoreError::Io(IoError::new(
                    ErrorKind::InvalidInput,
                    "History blob path must be a regular non-symlink file.",
                )));
            }
            existed_before = true;
            if metadata.len() == u64::try_from(bytes.len()).unwrap_or(u64::MAX) {
                let expected_revision = Revision::from_sha256_hex(sha256_hex);
                match hash_regular_file_bounded_revision(
                    &target,
                    MAX_HISTORY_SNAPSHOT_BYTES,
                    |_, _| CoreError::HistorySnapshotCorrupt,
                ) {
                    Ok(Some(existing_revision)) if existing_revision == expected_revision => {
                        return Ok(false);
                    }
                    Ok(None) => existed_before = false,
                    Ok(Some(_)) | Err(CoreError::HistorySnapshotCorrupt) => {}
                    Err(error) => return Err(error),
                }
            }
        }
        write_bytes_atomically_no_sync(
            &target,
            "history-blob",
            ".tmp",
            bytes,
            false,
            CoreError::InvalidVaultPathSegment,
        )?;
        Ok(!existed_before)
    }

    /// Persists already-serialized manifest JSON atomically after verifying non-symlink ancestors
    /// and target file status.
    fn write_serialized_manifest(&self, serialized: &str) -> Result<(), CoreError> {
        self.ensure_ancestors_not_symlinked(false)?;
        match fs::symlink_metadata(&self.manifest_path) {
            Ok(metadata) => {
                if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                    return Err(CoreError::Io(IoError::new(
                        ErrorKind::InvalidInput,
                        HISTORY_MANIFEST_FILE_ERROR,
                    )));
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(CoreError::Io(error)),
        }
        write_bytes_atomically_no_sync(
            &self.manifest_path,
            MANIFEST_FILE_NAME,
            ".tmp",
            serialized.as_bytes(),
            false,
            CoreError::InvalidVaultPathSegment,
        )
    }
}

/// Cached parsed `manifest.json` snapshot paired with its verified on-disk file signature.
struct ManifestCache {
    entries: Vec<HistoryEntryMeta>,
    next_sequence: u64,
    signature: ManifestFileSignature,
}

/// On-disk change-detection signature combining [`FileStatSignature`] with Unix `(dev, ino)` so
/// atomic replacements and external overwrites reliably invalidate [`ManifestCache`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct ManifestFileSignature {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    stat: FileStatSignature,
}

impl ManifestFileSignature {
    /// Extracts a [`ManifestFileSignature`] from verified regular-file [`Metadata`].
    #[must_use]
    fn from_metadata(metadata: &Metadata) -> Self {
        Self {
            #[cfg(unix)]
            dev: metadata.dev(),
            #[cfg(unix)]
            ino: metadata.ino(),
            stat: FileStatSignature::from_metadata(metadata),
        }
    }

    /// Returns true only when both timestamp and byte size are strictly positive (never zero sentinel).
    #[must_use]
    const fn is_cacheable(self) -> bool {
        self.stat.mtime_ns > 0 && self.stat.size_bytes > 0
    }
}

/// Locks a cache mutex, recovering deterministically if a previous thread panicked.
fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    }
}

/// Compares two history entries chronologically (oldest-first), breaking same-second ties
/// numerically by sequence number before falling back to deterministic `entry_id` order.
fn compare_entries_chronologically(left: &HistoryEntryMeta, right: &HistoryEntryMeta) -> Ordering {
    left.captured_at
        .cmp(&right.captured_at)
        .then_with(|| {
            parse_entry_id_sequence(&left.entry_id).cmp(&parse_entry_id_sequence(&right.entry_id))
        })
        .then_with(|| left.entry_id.cmp(&right.entry_id))
}

/// Computes total unique content-addressed blob bytes referenced by `entries`.
fn compute_unique_blob_bytes(entries: &[HistoryEntryMeta]) -> u64 {
    let mut seen_revisions: BTreeMap<&str, u64> = BTreeMap::new();
    for entry in entries {
        seen_revisions
            .entry(entry.previous_revision.as_str())
            .or_insert(entry.byte_size);
    }
    seen_revisions
        .values()
        .fold(0_u64, |acc, size| acc.saturating_add(*size))
}

/// Returns the grouping key for per-document retention limits (`id:<entity_id>` or `path:<path>`).
fn document_group_key(entry: &HistoryEntryMeta) -> String {
    if let Some(ref entity_id) = entry.entity_id {
        format!("id:{entity_id}")
    } else {
        format!("path:{}", entry.path)
    }
}

/// Decodes one JSON entry object from `manifest.json` into a validated [`HistoryEntryMeta`].
fn entry_meta_from_json(value: &JsonValue) -> Option<HistoryEntryMeta> {
    let object = value.as_object()?;
    let byte_size = object.get("byte_size")?.as_u64()?;
    let captured_at = object
        .get("captured_at")?
        .as_str()?
        .parse::<NomUtcTimestamp>()
        .ok()?;
    let change_group_id = match object.get("change_group_id") {
        Some(JsonValue::String(text)) => Some(text.clone()),
        Some(JsonValue::Null) | None => None,
        _ => return None,
    };
    let entity_id = match object.get("entity_id") {
        Some(JsonValue::String(text)) => Some(text.clone()),
        Some(JsonValue::Null) | None => None,
        _ => return None,
    };
    let entry_id = object.get("entry_id")?.as_str()?;
    let _ = validate_history_entry_id(entry_id).ok()?;
    let operation = object.get("operation")?.as_str()?.to_owned();
    let origin = HistoryOrigin::from_wire_str(object.get("origin")?.as_str()?)?;
    let path = object.get("path")?.as_str()?.to_owned();
    let previous_revision = object.get("previous_revision")?.as_str()?;
    let _ = Revision::parse(previous_revision).ok()?;
    let resulting_revision = match object.get("resulting_revision") {
        Some(JsonValue::String(text)) => {
            let _ = Revision::parse(text).ok()?;
            Some(text.clone())
        }
        Some(JsonValue::Null) | None => None,
        _ => return None,
    };
    Some(HistoryEntryMeta {
        byte_size,
        captured_at,
        change_group_id,
        entity_id,
        entry_id: entry_id.to_owned(),
        operation,
        origin,
        path,
        previous_revision: previous_revision.to_owned(),
        resulting_revision,
    })
}

/// Appends one canonical RFC 8259 JSON-escaped string literal (including quotes) onto `output`.
fn push_json_string(output: &mut String, value: &str) {
    output.push('"');
    let bytes = value.as_bytes();
    let mut segment_start: usize = 0;
    for (index, &byte) in bytes.iter().enumerate() {
        let escaped = match byte {
            b'"' => Some("\\\""),
            b'\\' => Some("\\\\"),
            0x08 => Some("\\b"),
            0x0C => Some("\\f"),
            b'\n' => Some("\\n"),
            b'\r' => Some("\\r"),
            b'\t' => Some("\\t"),
            0x00..=0x1F => None,
            _ => continue,
        };
        if segment_start < index {
            output.push_str(&value[segment_start..index]);
        }
        if let Some(sequence) = escaped {
            output.push_str(sequence);
        } else {
            let _ = write!(output, "\\u{byte:04x}");
        }
        segment_start = index + 1;
    }
    if segment_start < value.len() {
        output.push_str(&value[segment_start..]);
    }
    output.push('"');
}

/// Appends either `null` or a JSON-escaped string literal onto `output`.
fn push_optional_json_string(output: &mut String, value: Option<&str>) {
    match value {
        Some(text) => push_json_string(output, text),
        None => output.push_str("null"),
    }
}

/// Writes one [`HistoryEntryMeta`] directly as compact JSON in canonical sorted key order without
/// allocating intermediate `serde_json::Value` or `Map` DOM nodes.
fn push_entry_meta_json(output: &mut String, meta: &HistoryEntryMeta) {
    output.push_str("{\"byte_size\":");
    let _ = write!(output, "{}", meta.byte_size);
    output.push_str(",\"captured_at\":\"");
    let _ = write!(output, "{}", meta.captured_at);
    output.push_str("\",\"change_group_id\":");
    push_optional_json_string(output, meta.change_group_id.as_deref());
    output.push_str(",\"entity_id\":");
    push_optional_json_string(output, meta.entity_id.as_deref());
    output.push_str(",\"entry_id\":");
    push_json_string(output, &meta.entry_id);
    output.push_str(",\"operation\":");
    push_json_string(output, &meta.operation);
    output.push_str(",\"origin\":");
    push_json_string(output, meta.origin.as_str());
    output.push_str(",\"path\":");
    push_json_string(output, &meta.path);
    output.push_str(",\"previous_revision\":");
    push_json_string(output, &meta.previous_revision);
    output.push_str(",\"resulting_revision\":");
    push_optional_json_string(output, meta.resulting_revision.as_deref());
    output.push('}');
}

/// Extracts the validated 64-character lowercase SHA-256 hex digest from `sha256:<hex>`.
fn extract_revision_hex(revision: &str) -> Option<&str> {
    let hex = revision.strip_prefix(CONTENT_REVISION_PREFIX)?;
    if is_valid_sha256_hex(hex) {
        Some(hex)
    } else {
        None
    }
}

/// Builds a chronologically sortable unique `entry_id`
/// (`hv-YYYYMMDDTHHMMSSZ-<20-digit-seq>-<base62>`).
fn format_entry_id(timestamp: NomUtcTimestamp, sequence: u64) -> String {
    let suffix = generate_base62_id(ENTRY_ID_RANDOM_LEN);
    format!(
        "{HISTORY_ENTRY_ID_PREFIX}{:04}{:02}{:02}T{:02}{:02}{:02}Z-{sequence:020}-{suffix}",
        timestamp.year,
        timestamp.month,
        timestamp.day,
        timestamp.hour,
        timestamp.minute,
        timestamp.second,
    )
}

/// Returns `true` when `entry` belongs to the target document identified by `entity_id` and/or
/// `relative_path`.
///
/// When `entity_id` is supplied alongside `relative_path`, path-based matching is restricted
/// strictly to legacy/unindexed entries (`entry.entity_id.is_none()`) so entries owned by a
/// different entity that previously occupied the same path are never matched.
fn matches_document_target(
    entry: &HistoryEntryMeta,
    entity_id: Option<&str>,
    relative_path: Option<&str>,
) -> bool {
    match (entity_id, relative_path) {
        (Some(target_entity), Some(target_path)) => {
            entry.entity_id.as_deref() == Some(target_entity)
                || (entry.entity_id.is_none() && entry.path == target_path)
        }
        (Some(target_entity), None) => entry.entity_id.as_deref() == Some(target_entity),
        (None, Some(target_path)) => entry.path == target_path,
        (None, None) => false,
    }
}

/// Extracts the numeric monotonic sequence from a canonical `hv-<utc>-<seq>-<base62>` identifier.
fn parse_entry_id_sequence(entry_id: &str) -> Option<u64> {
    let remainder = entry_id.strip_prefix(HISTORY_ENTRY_ID_PREFIX)?;
    let mut parts = remainder.split('-');
    let _timestamp_part = parts.next()?;
    let sequence_part = parts.next()?;
    let _random_suffix = parts.next()?;
    if parts.next().is_some()
        || sequence_part.is_empty()
        || !sequence_part.bytes().all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    sequence_part.parse::<u64>().ok()
}

/// Applies deterministic retention pruning in three ordered passes, returning the total number
/// of evicted entries:
/// 1. `max_age_days` (drop entries strictly older than `now - max_age_days * 86400s`),
/// 2. `max_entries_per_document` (drop oldest entries per entity/path group),
/// 3. `max_total_bytes` (drop globally oldest entries in a single `O(N)` pass until unique blob
///    bytes `<= max_total_bytes`).
fn prune_entries_deterministic(
    entries: &mut Vec<HistoryEntryMeta>,
    policy: &HistoryRetentionPolicy,
    now: NomUtcTimestamp,
) -> usize {
    let initial_len = entries.len();
    // Keep entries sorted oldest-first so index 0 is always the oldest entry.
    entries.sort_unstable_by(compare_entries_chronologically);

    // Pass 1: age limit.
    let age_seconds = i64::from(policy.max_age_days).saturating_mul(SECONDS_PER_DAY);
    let cutoff_seconds = now.to_utc_seconds().saturating_sub(age_seconds);
    entries.retain(|entry| entry.captured_at.to_utc_seconds() >= cutoff_seconds);

    // Pass 2: per-document entry count limit (keep newest `max_entries_per_document`).
    let max_per_doc = policy.max_entries_per_document;
    let mut per_doc_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut keep_flags = vec![false; entries.len()];
    for index in (0..entries.len()).rev() {
        let key = document_group_key(&entries[index]);
        let count = per_doc_counts.entry(key).or_insert(0);
        if *count < max_per_doc {
            *count += 1;
            keep_flags[index] = true;
        }
    }
    let mut keep_index = 0usize;
    entries.retain(|_| {
        let keep = keep_flags[keep_index];
        keep_index += 1;
        keep
    });

    // Pass 3: global vault unique-blob byte budget in one O(N) refcount pass + single drain.
    let mut ref_counts: HashMap<&str, (usize, u64)> = HashMap::with_capacity(entries.len());
    let mut total_unique_bytes: u64 = 0;
    for entry in entries.iter() {
        let slot = ref_counts
            .entry(entry.previous_revision.as_str())
            .or_insert_with(|| {
                total_unique_bytes = total_unique_bytes.saturating_add(entry.byte_size);
                (0, entry.byte_size)
            });
        slot.0 = slot.0.saturating_add(1);
    }
    let mut evict_count: usize = 0;
    while evict_count < entries.len() && total_unique_bytes > policy.max_total_bytes {
        if let Some(slot) = ref_counts.get_mut(entries[evict_count].previous_revision.as_str()) {
            slot.0 = slot.0.saturating_sub(1);
            if slot.0 == 0 {
                total_unique_bytes = total_unique_bytes.saturating_sub(slot.1);
            }
        }
        evict_count = evict_count.saturating_add(1);
    }
    drop(ref_counts);
    if evict_count > 0 {
        entries.drain(0..evict_count);
    }

    initial_len.saturating_sub(entries.len())
}

/// Evicts oldest entries from chronologically sorted `entries` (oldest-first) until the compact
/// serialized manifest fits within `max_manifest_bytes`, serializing each entry exactly once and
/// slicing out dropped oldest prefixes in place.
fn evict_oldest_entries_to_fit_manifest_cap(
    entries: &mut Vec<HistoryEntryMeta>,
    next_sequence: u64,
    max_manifest_bytes: usize,
) -> (String, usize) {
    let suffix = format!(
        "],\"next_sequence\":{next_sequence},\"schema_version\":{HISTORY_MANIFEST_SCHEMA_VERSION}}}"
    );
    let estimated_capacity = MANIFEST_JSON_PREFIX
        .len()
        .saturating_add(suffix.len())
        .saturating_add(entries.len().saturating_mul(320))
        .min(MAX_HISTORY_MANIFEST_BYTES.saturating_add(1024));
    let mut output = String::with_capacity(estimated_capacity);
    output.push_str(MANIFEST_JSON_PREFIX);

    let mut entry_starts = Vec::with_capacity(entries.len());
    for (index, meta) in entries.iter().enumerate() {
        if index > 0 {
            output.push(',');
        }
        entry_starts.push(output.len());
        push_entry_meta_json(&mut output, meta);
    }
    output.push_str(&suffix);

    if output.len() <= max_manifest_bytes {
        return (output, 0);
    }

    let original_count = entries.len();
    let prefix_len = MANIFEST_JSON_PREFIX.len();
    let mut drop_count: usize = 0;
    while drop_count < original_count {
        let candidate_len = if drop_count == 0 {
            output.len()
        } else {
            output
                .len()
                .saturating_sub(entry_starts[drop_count].saturating_sub(prefix_len))
        };
        if candidate_len <= max_manifest_bytes {
            break;
        }
        drop_count = drop_count.saturating_add(1);
    }

    if drop_count >= original_count {
        entries.clear();
        output.clear();
        output.push_str(MANIFEST_JSON_PREFIX);
        output.push_str(&suffix);
        return (output, original_count);
    }

    if drop_count > 0 {
        entries.drain(0..drop_count);
        output.drain(prefix_len..entry_starts[drop_count]);
    }
    (output, drop_count)
}

/// Serializes `entries` and `next_sequence` into compact JSON while enforcing
/// [`MAX_HISTORY_MANIFEST_BYTES`].
fn serialize_manifest(
    entries: &[HistoryEntryMeta],
    next_sequence: u64,
) -> Result<String, CoreError> {
    let serialized = serialize_manifest_raw(entries, next_sequence);
    if serialized.len() > MAX_HISTORY_MANIFEST_BYTES {
        return Err(CoreError::HistorySnapshotCorrupt);
    }
    Ok(serialized)
}

/// Serializes `entries` and `next_sequence` directly into compact single-line JSON without
/// enforcing a cap or allocating intermediate JSON DOM objects.
fn serialize_manifest_raw(entries: &[HistoryEntryMeta], next_sequence: u64) -> String {
    let suffix = format!(
        "],\"next_sequence\":{next_sequence},\"schema_version\":{HISTORY_MANIFEST_SCHEMA_VERSION}}}"
    );
    let estimated_capacity = MANIFEST_JSON_PREFIX
        .len()
        .saturating_add(suffix.len())
        .saturating_add(entries.len().saturating_mul(320));
    let mut output = String::with_capacity(estimated_capacity);
    output.push_str(MANIFEST_JSON_PREFIX);
    for (index, meta) in entries.iter().enumerate() {
        if index > 0 {
            output.push(',');
        }
        push_entry_meta_json(&mut output, meta);
    }
    output.push_str(&suffix);
    output
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, AtomicOrdering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-history-unit-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn make_input(path: &str, entity_id: Option<&str>, content: &[u8]) -> HistoryCaptureInput {
        HistoryCaptureInput {
            bytes: content.to_vec(),
            change_group_id: None,
            entity_id: entity_id.map(str::to_owned),
            operation: "save_entity".to_owned(),
            origin: HistoryOrigin::User,
            path: path.to_owned(),
            previous_revision: Revision::from_bytes(content).into_string(),
            resulting_revision: Some(Revision::from_bytes(b"next").into_string()),
        }
    }

    #[test]
    fn deduplicates_identical_blobs_and_cleans_orphans_on_prune() {
        let dir = unique_temp_dir("dedup-prune");
        let mut store = HistoryStore::new(&dir);
        let policy = HistoryRetentionPolicy {
            enabled: true,
            excluded_paths: Vec::new(),
            max_age_days: 30,
            max_entries_per_document: 2,
            max_total_bytes: 1024 * 1024,
        };
        let t1 = "2026-12-01T10:00:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("ts1");
        let t2 = "2026-12-01T10:01:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("ts2");
        let t3 = "2026-12-01T10:02:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("ts3");

        let e1 = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"v1-unique"),
                &policy,
                t1,
            )
            .expect("record 1")
            .expect("captured 1");
        let e2 = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"v2-shared"),
                &policy,
                t2,
            )
            .expect("record 2")
            .expect("captured 2");
        let _e3 = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"v2-shared"),
                &policy,
                t3,
            )
            .expect("record 3")
            .expect("captured 3");

        // e1 must be pruned by max_entries_per_document = 2 and its unique blob removed.
        let (listed, total, _) = store
            .list_entries(Some("ent0000001"), None, None, 10)
            .expect("list");
        assert_eq!(total, 2);
        assert!(listed.iter().all(|item| item.entry_id != e1.entry_id));

        let v1_hex = extract_revision_hex(&e1.previous_revision).expect("hex1");
        let v2_hex = extract_revision_hex(&e2.previous_revision).expect("hex2");
        assert!(
            !store.blob_path(v1_hex).exists(),
            "pruned blob must be deleted"
        );
        assert!(
            store.blob_path(v2_hex).exists(),
            "shared surviving blob must remain"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn age_pruning_evicts_expired_snapshots_deterministically() {
        let dir = unique_temp_dir("age-prune");
        let mut store = HistoryStore::new(&dir);
        let policy = HistoryRetentionPolicy {
            enabled: true,
            excluded_paths: Vec::new(),
            max_age_days: 7,
            max_entries_per_document: 50,
            max_total_bytes: 1024 * 1024,
        };
        let old_ts = "2026-11-01T00:00:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("old");
        let fresh_ts = "2026-12-20T00:00:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("fresh");

        let old_entry = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"old-bytes"),
                &policy,
                old_ts,
            )
            .expect("old record")
            .expect("captured old");
        let fresh_entry = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"fresh-bytes"),
                &policy,
                fresh_ts,
            )
            .expect("fresh record")
            .expect("captured fresh");

        let (listed, total, _) = store.list_entries(None, None, None, 10).expect("list");
        assert_eq!(total, 1);
        assert_eq!(listed[0].entry_id, fresh_entry.entry_id);
        assert!(matches!(
            store.get_snapshot(&old_entry.entry_id),
            Err(CoreError::HistoryEntryNotFound)
        ));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn linear_pass3_budget_pruning_respects_shared_blob_refcounts() {
        let dir = unique_temp_dir("pass3-refcount-budget");
        let mut store = HistoryStore::new(&dir);
        let shared = b"1234567890"; // 10 bytes
        let unique_a = b"aaaaaaaaaa"; // 10 bytes
        let unique_b = b"bbbbbbbbbb"; // 10 bytes
                                      // Budget allows 20 unique bytes (2 distinct blobs), NOT 30.
        let policy = HistoryRetentionPolicy {
            enabled: true,
            excluded_paths: Vec::new(),
            max_age_days: 30,
            max_entries_per_document: 50,
            max_total_bytes: 20,
        };
        let t1 = "2026-12-01T10:00:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("t1");
        let t2 = "2026-12-01T10:01:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("t2");
        let t3 = "2026-12-01T10:02:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("t3");
        let t4 = "2026-12-01T10:03:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("t4");

        // Order: [e1(shared), e2(unique_a), e3(shared), e4(unique_b)]
        // Total unique = 30 bytes > 20.
        // Evicting e1(shared) leaves e3 still referencing `shared` (still 30 bytes!).
        // Evicting e2(unique_a) drops `unique_a` refcount to 0 -> unique bytes drops to 20 <= 20!
        // Surviving entries MUST be [e3(shared), e4(unique_b)].
        let _ = store
            .record_snapshot_at(make_input("a.nom", Some("ent0000001"), shared), &policy, t1)
            .expect("r1");
        let e2 = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), unique_a),
                &policy,
                t2,
            )
            .expect("r2")
            .expect("e2");
        let e3 = store
            .record_snapshot_at(make_input("a.nom", Some("ent0000001"), shared), &policy, t3)
            .expect("r3")
            .expect("e3");
        let e4 = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), unique_b),
                &policy,
                t4,
            )
            .expect("r4")
            .expect("e4");

        let (listed, total, _) = store.list_entries(None, None, None, 10).expect("list");
        assert_eq!(
            total, 2,
            "must evict e1 and e2 until unique blob bytes <= 20"
        );
        let ids: Vec<&str> = listed.iter().map(|m| m.entry_id.as_str()).collect();
        assert_eq!(ids, vec![e4.entry_id.as_str(), e3.entry_id.as_str()]);
        assert!(
            !store
                .blob_path(extract_revision_hex(&e2.previous_revision).expect("hex"))
                .exists(),
            "evicted unique_a blob must be deleted"
        );
        assert!(
            store
                .blob_path(extract_revision_hex(&e3.previous_revision).expect("hex"))
                .exists(),
            "shared blob still referenced by e3 must survive"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_dot_stratomicon_must_not_read_write_or_delete_external_history() {
        use std::os::unix::fs::symlink;

        let vault_root = unique_temp_dir("vault-symlink-state-dir");
        let outside = unique_temp_dir("outside-target");
        let outside_state = outside.join("state");
        let mut external_store = HistoryStore::new(&outside_state);
        let timestamp = "2026-12-26T12:00:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("parse timestamp");
        let entry = external_store
            .record_snapshot_at(
                make_input("secret.nom", Some("ent0000001"), b"external-secret"),
                &HistoryRetentionPolicy::default(),
                timestamp,
            )
            .expect("seed external history")
            .expect("captured external entry");

        // Link <vault_root>/vaults/8pQr2mK4nV -> <outside>/state.
        let vaults_dir = vault_root.join("vaults");
        fs::create_dir_all(&vaults_dir).expect("create vaults dir");
        let linked_state_dir = vaults_dir.join("8pQr2mK4nV");
        symlink(&outside_state, &linked_state_dir).expect("create state dir symlink");

        let mut store = HistoryStore::new(&linked_state_dir);
        assert!(
            matches!(
                store.list_entries(None, None, None, 10),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "list_entries must reject symlinked .stratomicon"
        );
        assert!(
            matches!(
                store.get_snapshot(&entry.entry_id),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "get_snapshot must reject symlinked .stratomicon"
        );
        assert!(
            matches!(
                store.record_snapshot_at(
                    make_input("local.nom", Some("ent0000002"), b"local-bytes"),
                    &HistoryRetentionPolicy::default(),
                    timestamp,
                ),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "record_snapshot_at must reject symlinked .stratomicon"
        );
        assert!(
            matches!(
                store.purge_document(Some("ent0000001"), None),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "purge_document must reject symlinked .stratomicon"
        );
        assert!(
            matches!(
                store.purge_vault(),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "purge_vault must reject symlinked .stratomicon"
        );
        assert!(
            matches!(
                store.save_manifest(&[], 1),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "save_manifest must reject symlinked .stratomicon"
        );
        assert!(
            matches!(
                store.prune_orphan_blobs(&[]),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "prune_orphan_blobs must reject symlinked .stratomicon"
        );
        assert!(
            outside_state
                .join(HISTORY_SUBDIRECTORY)
                .join(MANIFEST_FILE_NAME)
                .is_file(),
            "external history manifest must remain intact"
        );
        let external_blob_hex =
            extract_revision_hex(&entry.previous_revision).expect("external blob hex");
        assert!(
            external_store.blob_path(external_blob_hex).is_file(),
            "external history blob must remain intact"
        );

        let _ = fs::remove_dir_all(&vault_root);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn record_snapshot_at_must_not_return_entry_id_when_new_entry_was_evicted() {
        let directory = unique_temp_dir("evicted-new-entry");
        let mut store = HistoryStore::new(&directory);
        let count_policy = HistoryRetentionPolicy {
            enabled: true,
            excluded_paths: Vec::new(),
            max_age_days: 30,
            max_entries_per_document: 1,
            max_total_bytes: 1024,
        };
        let later_timestamp = "2026-12-26T12:00:05Z"
            .parse::<NomUtcTimestamp>()
            .expect("later timestamp");
        let earlier_timestamp = "2026-12-26T12:00:04Z"
            .parse::<NomUtcTimestamp>()
            .expect("earlier timestamp");

        let first = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"newer-ts"),
                &count_policy,
                later_timestamp,
            )
            .expect("record first")
            .expect("first captured");
        // Simulate a 1-second backward NTP clock step hitting per-document count cap.
        let second = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"older-ts"),
                &count_policy,
                earlier_timestamp,
            )
            .expect("record second");

        assert!(
            second.is_none(),
            "evicted snapshot must return Ok(None) instead of phantom entry_id (first={})",
            first.entry_id
        );
        let evicted_revision = Revision::from_bytes(b"older-ts");
        let evicted_hex = extract_revision_hex(evicted_revision.as_str()).expect("evicted hex");
        assert!(
            !store.blob_path(evicted_hex).exists(),
            "evicted snapshot blob must not remain on disk"
        );

        // Also verify byte-budget eviction of an older-timestamped capture returns Ok(None).
        let byte_policy = HistoryRetentionPolicy {
            enabled: true,
            excluded_paths: Vec::new(),
            max_age_days: 30,
            max_entries_per_document: 10,
            max_total_bytes: 8,
        };
        let third = store
            .record_snapshot_at(
                make_input("b.nom", Some("ent0000002"), b"12345678"),
                &byte_policy,
                earlier_timestamp,
            )
            .expect("record third");
        assert!(
            third.is_none(),
            "byte-budget-evicted snapshot must return Ok(None)"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn sequence_crossing_one_million_in_same_second_preserves_chronology_and_pruning() {
        let directory = unique_temp_dir("seq-1m-order");
        let history_dir = directory.join(HISTORY_SUBDIRECTORY);
        fs::create_dir_all(&history_dir).expect("create history dir");
        fs::write(
            history_dir.join(MANIFEST_FILE_NAME),
            r#"{"schema_version":1,"next_sequence":999999,"entries":[]}"#,
        )
        .expect("seed manifest at sequence 999999");

        let mut store = HistoryStore::new(&directory);
        let policy = HistoryRetentionPolicy {
            enabled: true,
            excluded_paths: Vec::new(),
            max_age_days: 30,
            max_entries_per_document: 2,
            max_total_bytes: 1024 * 1024,
        };
        let timestamp = "2026-12-26T12:00:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("timestamp");

        let entry_999999 = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"older"),
                &policy,
                timestamp,
            )
            .expect("record 999999")
            .expect("captured 999999");
        let entry_1000000 = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"newer"),
                &policy,
                timestamp,
            )
            .expect("record 1000000")
            .expect("captured 1000000");

        let (listed, _, _) = store
            .list_entries(Some("ent0000001"), None, None, 10)
            .expect("list");
        assert_eq!(
            listed[0].entry_id, entry_1000000.entry_id,
            "sequence 1,000,000 must sort newer than 999,999 in the same second"
        );
        assert_eq!(listed[1].entry_id, entry_999999.entry_id);

        // With max_entries_per_document = 1, the newest snapshot must survive pruning.
        let tight_policy = HistoryRetentionPolicy {
            max_entries_per_document: 1,
            ..policy.clone()
        };
        let entry_1000001 = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"newest"),
                &tight_policy,
                timestamp,
            )
            .expect("record 1000001")
            .expect("captured 1000001");
        let (after_prune, total, _) = store
            .list_entries(Some("ent0000001"), None, None, 10)
            .expect("list after prune");
        assert_eq!(total, 1);
        assert_eq!(after_prune[0].entry_id, entry_1000001.entry_id);

        // Also verify legacy 6-digit sequence entry sorts older than newly formatted 20-digit entry.
        let legacy_directory = unique_temp_dir("seq-legacy-6digit");
        let legacy_history_dir = legacy_directory.join(HISTORY_SUBDIRECTORY);
        let legacy_blobs_dir = legacy_history_dir.join(BLOBS_SUBDIRECTORY);
        fs::create_dir_all(&legacy_blobs_dir).expect("create legacy blobs dir");
        let legacy_revision = Revision::from_bytes(b"legacy-v1");
        let legacy_hex = extract_revision_hex(legacy_revision.as_str()).expect("legacy hex");
        fs::write(
            legacy_blobs_dir.join(format!("{legacy_hex}{BLOB_EXTENSION}")),
            b"legacy-v1",
        )
        .expect("write legacy blob");
        let legacy_manifest = format!(
            r#"{{"schema_version":1,"next_sequence":1000000,"entries":[{{"byte_size":9,"captured_at":"2026-12-26T12:00:00Z","change_group_id":null,"entity_id":"ent0000001","entry_id":"hv-20261226T120000Z-999999-Ab12Cd","operation":"save_entity","origin":"user","path":"a.nom","previous_revision":"{}","resulting_revision":null}}]}}"#,
            legacy_revision.as_str()
        );
        fs::write(legacy_history_dir.join(MANIFEST_FILE_NAME), legacy_manifest)
            .expect("write legacy manifest");

        let mut legacy_store = HistoryStore::new(&legacy_directory);
        let mixed_new = legacy_store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"new-v2"),
                &policy,
                timestamp,
            )
            .expect("record mixed new")
            .expect("captured mixed new");
        let (mixed_listed, _, _) = legacy_store
            .list_entries(Some("ent0000001"), None, None, 10)
            .expect("list mixed");
        assert_eq!(
            mixed_listed[0].entry_id, mixed_new.entry_id,
            "new sequence 1,000,000 must sort newer than legacy 6-digit 999,999"
        );
        assert_eq!(
            mixed_listed[1].entry_id,
            "hv-20261226T120000Z-999999-Ab12Cd"
        );

        let _ = fs::remove_dir_all(&directory);
        let _ = fs::remove_dir_all(&legacy_directory);

        // Verify maximum u64 sequence ID stays within MAX_HISTORY_ENTRY_ID_BYTES and parses back.
        let max_id = format_entry_id(timestamp, u64::MAX);
        assert!(validate_history_entry_id(&max_id).is_ok());
        assert_eq!(parse_entry_id_sequence(&max_id), Some(u64::MAX));
    }

    #[test]
    fn purge_vault_recovers_corrupt_manifest_and_failed_capture_does_not_leak_orphan_blobs() {
        let directory = unique_temp_dir("corrupt-manifest-purge");
        let mut store = HistoryStore::new(&directory);
        let policy = HistoryRetentionPolicy::default();
        let timestamp = "2026-12-26T12:00:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("timestamp");

        let _ = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"initial"),
                &policy,
                timestamp,
            )
            .expect("record initial");

        // Corrupt manifest.json as a regular file.
        fs::write(&store.manifest_path, "{truncated-json").expect("corrupt manifest");

        // Failed record_snapshot_at must NOT write an orphan blob before failing on load_manifest.
        let new_bytes = b"leaked-orphan-blob-bytes";
        let leaked_hex = extract_revision_hex(Revision::from_bytes(new_bytes).as_str())
            .expect("hex")
            .to_owned();
        assert!(matches!(
            store.record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), new_bytes),
                &policy,
                timestamp,
            ),
            Err(CoreError::HistorySnapshotCorrupt)
        ));
        assert!(
            !store.blob_path(&leaked_hex).exists(),
            "failed record_snapshot_at must not leak an orphan blob"
        );

        // purge_vault must erase corrupt manifest and existing blobs cleanly.
        let purged = store
            .purge_vault()
            .expect("purge_vault must wipe corrupt manifest and blobs");
        assert!(purged.deleted_blobs >= 1);
        assert_eq!(purged.deleted_entries, 0);
        assert!(!store.manifest_path.exists());
        assert!(!store.history_dir.exists());

        let _ = fs::remove_dir_all(&directory);
    }

    #[cfg(unix)]
    #[test]
    fn purge_vault_rejects_symlinked_manifest_file_without_deleting_external_target() {
        use std::os::unix::fs::symlink;

        let directory = unique_temp_dir("symlink-manifest-purge");
        let outside_file = directory.join("outside-keep.json");
        fs::write(&outside_file, b"keep-me").expect("write outside target");

        let vault_root = directory.join("vault");
        let history_dir = vault_root.join(HISTORY_SUBDIRECTORY);
        fs::create_dir_all(&history_dir).expect("create history dir");
        symlink(&outside_file, history_dir.join(MANIFEST_FILE_NAME))
            .expect("create manifest symlink");

        let mut store = HistoryStore::new(&vault_root);
        assert!(
            matches!(
                store.purge_vault(),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "purge_vault must reject symlinked manifest.json"
        );
        assert!(
            matches!(
                store.remove_all_storage_files(),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "remove_all_storage_files must directly reject symlinked manifest.json"
        );
        assert!(
            matches!(
                store.save_manifest(&[], 1),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "save_manifest must directly reject symlinked manifest.json"
        );
        assert!(
            outside_file.is_file(),
            "external symlink target must never be deleted"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn list_and_purge_with_entity_id_and_path_preserve_other_entity_while_matching_legacy_none() {
        let directory = unique_temp_dir("reused-path-legacy-match");
        let mut store = HistoryStore::new(&directory);
        let policy = HistoryRetentionPolicy::default();
        let timestamp =
            NomUtcTimestamp::parse_strict("2026-06-15T12:00:00Z").expect("valid timestamp");

        let rev_one = Revision::from_bytes(b"entity-one").into_string();
        let rev_legacy = Revision::from_bytes(b"legacy-unindexed").into_string();
        let rev_two = Revision::from_bytes(b"entity-two").into_string();

        let _ = store
            .record_snapshot_at(
                HistoryCaptureInput {
                    bytes: b"entity-one".to_vec(),
                    change_group_id: None,
                    entity_id: Some("1eNtItY001".to_owned()),
                    operation: "save_entity".to_owned(),
                    origin: HistoryOrigin::User,
                    path: "notes/shared.nom".to_owned(),
                    previous_revision: rev_one,
                    resulting_revision: None,
                },
                &policy,
                timestamp,
            )
            .expect("record E1");
        let _ = store
            .record_snapshot_at(
                HistoryCaptureInput {
                    bytes: b"legacy-unindexed".to_vec(),
                    change_group_id: None,
                    entity_id: None,
                    operation: "save_raw_nom_file".to_owned(),
                    origin: HistoryOrigin::User,
                    path: "notes/shared.nom".to_owned(),
                    previous_revision: rev_legacy,
                    resulting_revision: None,
                },
                &policy,
                timestamp,
            )
            .expect("record legacy None entry");
        let _ = store
            .record_snapshot_at(
                HistoryCaptureInput {
                    bytes: b"entity-two".to_vec(),
                    change_group_id: None,
                    entity_id: Some("2eNtItY002".to_owned()),
                    operation: "save_entity".to_owned(),
                    origin: HistoryOrigin::User,
                    path: "notes/shared.nom".to_owned(),
                    previous_revision: rev_two,
                    resulting_revision: None,
                },
                &policy,
                timestamp,
            )
            .expect("record E2");

        let (listed, total_count, _) = store
            .list_entries(Some("2eNtItY002"), Some("notes/shared.nom"), None, 50)
            .expect("list E2 + path");
        assert_eq!(
            total_count, 2,
            "listing (Some(E2), Some(path)) must match E2 and legacy entity_id=None, not E1"
        );
        assert!(listed
            .iter()
            .all(|entry| entry.entity_id.as_deref() != Some("1eNtItY001")));

        let purged = store
            .purge_document(Some("2eNtItY002"), Some("notes/shared.nom"))
            .expect("purge E2 + path");
        assert_eq!(
            purged.deleted_entries, 2,
            "purging (Some(E2), Some(path)) must purge E2 and legacy entity_id=None while preserving E1"
        );
        let (remaining, remaining_count, _) = store
            .list_entries(None, None, None, 50)
            .expect("list remaining");
        assert_eq!(remaining_count, 1);
        assert_eq!(remaining[0].entity_id.as_deref(), Some("1eNtItY001"));

        let _ = fs::remove_dir_all(&directory);
    }

    #[cfg(unix)]
    #[test]
    fn failed_manifest_unlink_during_purge_must_not_destroy_referenced_blobs() {
        use std::os::unix::fs::PermissionsExt;

        let directory = unique_temp_dir("purge-order-atomicity");
        let mut store = HistoryStore::new(&directory);
        let policy = HistoryRetentionPolicy::default();
        let timestamp = "2026-12-26T12:00:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("timestamp");

        let entry = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"important-snapshot"),
                &policy,
                timestamp,
            )
            .expect("record snapshot")
            .expect("captured entry");

        // Make history/ read-only while blobs/ remains writable so manifest unlink fails.
        fs::set_permissions(&store.history_dir, fs::Permissions::from_mode(0o555))
            .expect("chmod history dir 555");
        let vault_purge_result = store.purge_vault();
        let document_purge_result = store.purge_document(Some("ent0000001"), None);
        fs::set_permissions(&store.history_dir, fs::Permissions::from_mode(0o755))
            .expect("restore history dir perms");

        assert!(
            vault_purge_result.is_err(),
            "purge_vault must fail when manifest cannot be unlinked"
        );
        assert!(
            document_purge_result.is_err(),
            "purge_document must fail when manifest cannot be unlinked"
        );
        assert!(
            store.manifest_path.is_file(),
            "manifest still exists after failed purge"
        );
        let snapshot = store
            .get_snapshot(&entry.entry_id)
            .expect("snapshot blob must remain readable when purge failed to remove manifest");
        assert_eq!(snapshot.bytes, b"important-snapshot");

        let purged = store
            .purge_vault()
            .expect("retry purge_vault after restoring perms must succeed");
        assert_eq!(purged.deleted_entries, 1);
        assert_eq!(purged.deleted_blobs, 1);

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn record_snapshot_at_heals_same_length_corrupt_existing_blob() {
        let directory = unique_temp_dir("heal-same-len-corrupt-blob");
        let mut store = HistoryStore::new(&directory);
        let policy = HistoryRetentionPolicy::default();
        let first_timestamp = "2026-12-26T12:00:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("first timestamp");
        let second_timestamp = "2026-12-26T12:01:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("second timestamp");

        let valid_bytes = b"hello world";
        let first = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), valid_bytes),
                &policy,
                first_timestamp,
            )
            .expect("record first")
            .expect("captured first");
        let hex = extract_revision_hex(&first.previous_revision).expect("hex");
        let blob_path = store.blob_path(hex);

        // Corrupt blob in place while keeping identical byte length (11 bytes).
        fs::write(&blob_path, b"hello worlX").expect("corrupt existing blob");

        let second = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), valid_bytes),
                &policy,
                second_timestamp,
            )
            .expect("record second")
            .expect("captured second");
        let loaded = store
            .get_snapshot(&second.entry_id)
            .expect("newly recorded snapshot must be readable and heal same-length corrupt blob");
        assert_eq!(loaded.bytes, valid_bytes);
        let first_loaded = store
            .get_snapshot(&first.entry_id)
            .expect("previously recorded snapshot sharing digest must also be healed");
        assert_eq!(first_loaded.bytes, valid_bytes);

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn manifest_uses_compact_json_and_evicts_oldest_entries_when_exceeding_cap() {
        let directory = unique_temp_dir("compact-manifest-cap");
        let mut store = HistoryStore::new(&directory);
        let policy = HistoryRetentionPolicy {
            enabled: true,
            excluded_paths: Vec::new(),
            max_age_days: 30,
            max_entries_per_document: 50,
            max_total_bytes: 1024 * 1024,
        };
        let t1 = "2026-12-26T12:00:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("t1");
        let t2 = "2026-12-26T12:01:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("t2");
        let t3 = "2026-12-26T12:02:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("t3");

        let e1 = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"snap-one"),
                &policy,
                t1,
            )
            .expect("record 1")
            .expect("captured 1");
        let e2 = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"snap-two"),
                &policy,
                t2,
            )
            .expect("record 2")
            .expect("captured 2");

        // Verify manifest.json is compact single-line JSON (no pretty-print newlines).
        let raw_two = fs::read_to_string(&store.manifest_path).expect("read compact manifest");
        assert!(
            !raw_two.contains('\n'),
            "manifest.json must use compact JSON serialization"
        );

        // Cap sized to fit 2 entries cleanly while forcing eviction when a 3rd entry is appended.
        let two_entry_cap = raw_two.len().saturating_add(16);
        let e3 = store
            .record_snapshot_at_with_manifest_cap(
                make_input("a.nom", Some("ent0000001"), b"snap-three"),
                &policy,
                t3,
                two_entry_cap,
            )
            .expect("record 3 under tight manifest cap")
            .expect("newest entry must survive manifest cap eviction");

        let raw_after = fs::read_to_string(&store.manifest_path).expect("read capped manifest");
        assert!(
            raw_after.len() <= two_entry_cap,
            "manifest length ({}) must stay within cap ({two_entry_cap})",
            raw_after.len()
        );
        let (listed, total, _) = store.list_entries(None, None, None, 10).expect("list");
        assert_eq!(total, 2, "oldest entry e1 must be evicted to satisfy cap");
        assert_eq!(listed[0].entry_id, e3.entry_id);
        assert_eq!(listed[1].entry_id, e2.entry_id);

        let e1_hex = extract_revision_hex(&e1.previous_revision).expect("e1 hex");
        assert!(
            !store.blob_path(e1_hex).exists(),
            "orphan blob for manifest-evicted oldest entry must be deleted"
        );

        // A cap too small for even a single entry must clear storage cleanly and return Ok(None).
        let tiny_cap = 32;
        let evicted_all = store
            .record_snapshot_at_with_manifest_cap(
                make_input("a.nom", Some("ent0000001"), b"snap-four"),
                &policy,
                t3,
                tiny_cap,
            )
            .expect("record under tiny cap");
        assert!(evicted_all.is_none());
        assert!(!store.manifest_path.exists());

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn direct_json_serializer_matches_serde_json_and_cache_invalidates_on_external_edit() {
        let directory = unique_temp_dir("direct-json-and-cache");
        let mut store = HistoryStore::new(&directory);
        let policy = HistoryRetentionPolicy::default();
        let timestamp = "2026-12-30T12:00:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("timestamp");

        let meta = HistoryEntryMeta {
            byte_size: 42,
            captured_at: timestamp,
            change_group_id: Some("cg-1a2B3c4D5e".to_owned()),
            entity_id: Some("4eNtItY001".to_owned()),
            entry_id: "hv-20261230T120000Z-00000000000000000001-Ab12Cd".to_owned(),
            operation: "save_entity".to_owned(),
            origin: HistoryOrigin::Mcp,
            path: "notes/\"quoted\"\\line\n\t\x08\x0c\x01_ü_𐍈.nom".to_owned(),
            previous_revision: Revision::from_bytes(b"payload").into_string(),
            resulting_revision: None,
        };
        let direct = serialize_manifest_raw(std::slice::from_ref(&meta), 7);
        let reparsed: JsonValue =
            serde_json::from_str(&direct).expect("direct serializer must emit valid JSON");
        let canonical_via_serde =
            serde_json::to_string(&reparsed).expect("canonical serde_json re-encode");
        assert_eq!(
            direct, canonical_via_serde,
            "direct JSON writer must match canonical serde_json key order and escaping byte-for-byte"
        );
        let decoded = entry_meta_from_json(&reparsed["entries"][0]).expect("round-trip decode");
        assert_eq!(decoded, meta);

        // Verify cache warm hit and external-modification invalidation.
        let e1 = store
            .record_snapshot_at(
                make_input("a.nom", Some("ent0000001"), b"snap-alpha"),
                &policy,
                timestamp,
            )
            .expect("record e1")
            .expect("captured e1");
        assert!(
            lock_unpoisoned(&store.cache).is_some(),
            "cache must be populated after record_snapshot_at"
        );

        let (listed_warm, total_warm, _) = store
            .list_entries(None, None, None, 10)
            .expect("warm cached list");
        assert_eq!(total_warm, 1);
        assert_eq!(listed_warm[0].entry_id, e1.entry_id);

        // External write replacing manifest.json with empty entries and advanced sequence.
        fs::write(
            &store.manifest_path,
            r#"{"entries":[],"next_sequence":55,"schema_version":1}"#,
        )
        .expect("external manifest rewrite");
        let (listed_after_ext, total_after_ext, _) = store
            .list_entries(None, None, None, 10)
            .expect("reloaded list after external edit");
        assert_eq!(total_after_ext, 0);
        assert_eq!(listed_after_ext, Vec::new());

        let e2 = store
            .record_snapshot_at(
                make_input("b.nom", Some("ent0000002"), b"snap-beta"),
                &policy,
                timestamp,
            )
            .expect("record after external edit")
            .expect("captured e2");
        assert_eq!(
            parse_entry_id_sequence(&e2.entry_id),
            Some(55),
            "next_sequence must reflect externally modified manifest.json"
        );

        // External corruption must fail closed and clear the cache.
        fs::write(&store.manifest_path, "{corrupt").expect("external corrupt write");
        assert!(matches!(
            store.list_entries(None, None, None, 10),
            Err(CoreError::HistorySnapshotCorrupt)
        ));
        assert!(
            lock_unpoisoned(&store.cache).is_none(),
            "corrupt manifest reload must invalidate cache"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn trim_memory_clears_cached_manifest_without_removing_on_disk_snapshots() {
        let directory = unique_temp_dir("trim-memory");
        let mut store = HistoryStore::new(&directory);
        let policy = HistoryRetentionPolicy::default();
        let timestamp = "2026-12-30T12:00:00Z"
            .parse::<NomUtcTimestamp>()
            .expect("timestamp");

        let recorded = store
            .record_snapshot_at(
                make_input("trim.nom", Some("ent0000099"), b"snap-trim"),
                &policy,
                timestamp,
            )
            .expect("record snapshot")
            .expect("captured snapshot");
        assert!(
            lock_unpoisoned(&store.cache).is_some(),
            "cache must be populated before trim_memory"
        );

        store.trim_memory();
        assert!(
            lock_unpoisoned(&store.cache).is_none(),
            "trim_memory must clear in-memory cached manifest"
        );

        let (entries, total, _) = store
            .list_entries(None, None, None, 10)
            .expect("list entries after trim_memory");
        assert_eq!(total, 1);
        assert_eq!(entries[0].entry_id, recorded.entry_id);

        let _ = fs::remove_dir_all(&directory);
    }
}
