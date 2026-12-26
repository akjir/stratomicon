// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Encapsulated on-disk local version history store under `<vault_root>/.stratomicon/history/`.
//!
//! Layout:
//! - `<vault_root>/.stratomicon/history/manifest.json`: Atomic JSON manifest of [`HistoryEntryMeta`].
//! - `<vault_root>/.stratomicon/history/blobs/<64-hex>.blob`: Immutable content-addressed raw bytes
//!   deduplicated by `sha256` content digest.
//!
//! All reads reject symlinks and special files and enforce bounded limits. All writes use atomic
//! sibling temporary files via [`crate::fs_util`].

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::{Error as IoError, ErrorKind};
use std::path::{Path, PathBuf};

use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_library::{
    generate_base62_id, is_valid_sha256_hex, NomUtcTimestamp, SECONDS_PER_DAY,
};

use crate::error::CoreError;
use crate::fs_util::{
    read_regular_file_bounded_bytes, remove_file_if_exists, write_bytes_atomically,
    write_utf8_atomically,
};
use crate::revision::{Revision, CONTENT_REVISION_PREFIX};
use crate::runtime::{HISTORY_SUBDIRECTORY, INTERNAL_METADATA_DIRECTORY};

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

/// Canonical manifest filename inside `<vault_root>/.stratomicon/history/`.
const MANIFEST_FILE_NAME: &str = "manifest.json";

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

/// Converts one [`HistoryEntryMeta`] into a canonical [`JsonValue`] object for `manifest.json`.
fn entry_meta_to_json(meta: &HistoryEntryMeta) -> JsonValue {
    let mut object = JsonMap::new();
    object.insert("byte_size".to_owned(), JsonValue::from(meta.byte_size));
    object.insert(
        "captured_at".to_owned(),
        JsonValue::String(meta.captured_at.to_string()),
    );
    object.insert(
        "change_group_id".to_owned(),
        match &meta.change_group_id {
            Some(group_id) => JsonValue::String(group_id.clone()),
            None => JsonValue::Null,
        },
    );
    object.insert(
        "entity_id".to_owned(),
        match &meta.entity_id {
            Some(entity_id) => JsonValue::String(entity_id.clone()),
            None => JsonValue::Null,
        },
    );
    object.insert(
        "entry_id".to_owned(),
        JsonValue::String(meta.entry_id.clone()),
    );
    object.insert(
        "operation".to_owned(),
        JsonValue::String(meta.operation.clone()),
    );
    object.insert(
        "origin".to_owned(),
        JsonValue::String(meta.origin.as_str().to_owned()),
    );
    object.insert("path".to_owned(), JsonValue::String(meta.path.clone()));
    object.insert(
        "previous_revision".to_owned(),
        JsonValue::String(meta.previous_revision.clone()),
    );
    object.insert(
        "resulting_revision".to_owned(),
        match &meta.resulting_revision {
            Some(revision) => JsonValue::String(revision.clone()),
            None => JsonValue::Null,
        },
    );
    JsonValue::Object(object)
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

/// Encapsulated local version history store bound to `<vault_root>/.stratomicon/history/`.
pub(crate) struct HistoryStore {
    blobs_dir: PathBuf,
    history_dir: PathBuf,
    manifest_path: PathBuf,
}

impl HistoryStore {
    /// Creates a lazy [`HistoryStore`] handle rooted under `<vault_root>/.stratomicon/history/`.
    ///
    /// Does not create directories or files until the first snapshot is captured.
    #[must_use]
    pub(crate) fn new(vault_root: &Path) -> Self {
        let history_dir = vault_root
            .join(INTERNAL_METADATA_DIRECTORY)
            .join(HISTORY_SUBDIRECTORY);
        let blobs_dir = history_dir.join(BLOBS_SUBDIRECTORY);
        let manifest_path = history_dir.join(MANIFEST_FILE_NAME);
        Self {
            blobs_dir,
            history_dir,
            manifest_path,
        }
    }

    /// Reads one historical snapshot by `entry_id`, verifying its on-disk SHA-256 integrity.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::HistoryInvalidInput`], [`CoreError::HistoryEntryNotFound`],
    /// [`CoreError::HistorySnapshotCorrupt`], or [`CoreError::Io`].
    pub(crate) fn get_snapshot(&self, entry_id: &str) -> Result<HistorySnapshot, CoreError> {
        let validated_id = validate_history_entry_id(entry_id)?;
        let (entries, _) = self.load_manifest()?;
        let entry = entries
            .into_iter()
            .find(|item| item.entry_id == validated_id)
            .ok_or(CoreError::HistoryEntryNotFound)?;
        let blob_hex = extract_revision_hex(&entry.previous_revision)
            .ok_or(CoreError::HistorySnapshotCorrupt)?;
        let blob_path = self.blob_path(blob_hex);
        Self::ensure_dir_not_symlinked(&self.history_dir)?;
        Self::ensure_dir_not_symlinked(&self.blobs_dir)?;
        let bytes =
            read_regular_file_bounded_bytes(&blob_path, MAX_HISTORY_SNAPSHOT_BYTES, |_, _| {
                CoreError::HistorySnapshotCorrupt
            })
            .map_err(|_| CoreError::HistorySnapshotCorrupt)?;
        let actual_revision = Revision::from_bytes(&bytes);
        if actual_revision.as_str() != entry.previous_revision {
            return Err(CoreError::HistorySnapshotCorrupt);
        }
        Ok(HistorySnapshot { bytes, entry })
    }

    /// Lists retained history entries matching optional `entity_id`, `relative_path`, and
    /// `change_group_id` filters, sorted newest-first.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Io`] if reading the manifest fails unexpectedly.
    pub(crate) fn list_entries(
        &self,
        entity_id: Option<&str>,
        relative_path: Option<&str>,
        change_group_id: Option<&str>,
        limit: usize,
    ) -> Result<(Vec<HistoryEntryMeta>, usize, u64), CoreError> {
        let (entries, _) = self.load_manifest()?;
        let total_bytes = compute_unique_blob_bytes(&entries);
        let mut matched: Vec<HistoryEntryMeta> = entries
            .into_iter()
            .filter(|entry| {
                let entity_matches = match (entity_id, relative_path) {
                    (Some(target_entity), Some(target_path)) => {
                        entry.entity_id.as_deref() == Some(target_entity)
                            || entry.path == target_path
                    }
                    (Some(target_entity), None) => {
                        entry.entity_id.as_deref() == Some(target_entity)
                    }
                    (None, Some(target_path)) => entry.path == target_path,
                    (None, None) => true,
                };
                let group_matches = change_group_id.is_none_or(|target_group| {
                    entry.change_group_id.as_deref() == Some(target_group)
                });
                entity_matches && group_matches
            })
            .collect();
        matched.sort_unstable_by(|left, right| {
            right
                .captured_at
                .cmp(&left.captured_at)
                .then_with(|| right.entry_id.cmp(&left.entry_id))
        });
        let total_count = matched.len();
        matched.truncate(limit);
        Ok((matched, total_count, total_bytes))
    }

    /// Permanently deletes all history entries and orphaned blobs matching `entity_id` and/or `relative_path`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Io`] when removing files or persisting the updated manifest fails.
    pub(crate) fn purge_document(
        &mut self,
        entity_id: Option<&str>,
        relative_path: Option<&str>,
    ) -> Result<HistoryPurgeResult, CoreError> {
        let (entries, next_sequence) = self.load_manifest()?;
        if entries.is_empty() {
            return Ok(HistoryPurgeResult::default());
        }
        let original_count = entries.len();
        let mut surviving = Vec::with_capacity(original_count);
        for entry in entries {
            let matches_entity =
                entity_id.is_some_and(|target| entry.entity_id.as_deref() == Some(target));
            let matches_path = relative_path.is_some_and(|target| entry.path == target);
            if matches_entity || matches_path {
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
        let (entries, _) = self.load_manifest()?;
        let deleted_entries = entries.len();
        let (deleted_blobs, reclaimed_bytes) = self.remove_all_storage_files()?;
        Ok(HistoryPurgeResult {
            deleted_blobs,
            deleted_entries,
            reclaimed_bytes,
        })
    }

    /// Captures one pre-write snapshot at explicit UTC instant `now` and enforces `policy` retention.
    ///
    /// Returns `Ok(None)` when disabled, excluded by `policy.excluded_paths`, or larger than
    /// `policy.max_total_bytes` / `MAX_HISTORY_SNAPSHOT_BYTES`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when writing the blob or manifest fails.
    pub(crate) fn record_snapshot_at(
        &mut self,
        input: HistoryCaptureInput,
        policy: &HistoryRetentionPolicy,
        now: NomUtcTimestamp,
    ) -> Result<Option<HistoryEntryMeta>, CoreError> {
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

        self.ensure_storage_directories()?;
        self.write_blob_if_absent(&blob_hex, &input.bytes)?;

        let (mut entries, mut next_sequence) = self.load_manifest()?;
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
        let evicted_count = prune_entries_deterministic(&mut entries, policy, now);

        if entries.is_empty() {
            let _ = self.remove_all_storage_files()?;
            return Ok(None);
        }
        self.save_manifest(&entries, next_sequence)?;
        if evicted_count > 0 {
            let _ = self.prune_orphan_blobs(&entries)?;
        }
        Ok(Some(entry))
    }

    /// Returns the on-disk path for one content-addressed blob digest.
    fn blob_path(&self, sha256_hex: &str) -> PathBuf {
        self.blobs_dir.join(format!("{sha256_hex}{BLOB_EXTENSION}"))
    }

    /// Verifies that an existing directory path is a real non-symlink directory.
    fn ensure_dir_not_symlinked(path: &Path) -> Result<(), CoreError> {
        match fs::symlink_metadata(path) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(CoreError::Io(IoError::new(
                        ErrorKind::InvalidInput,
                        "History storage directory must be a non-symlink directory.",
                    )));
                }
                Ok(())
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(CoreError::Io(error)),
        }
    }

    /// Ensures `<vault_root>/.stratomicon/history/blobs/` exists without traversing symlinks.
    fn ensure_storage_directories(&self) -> Result<(), CoreError> {
        if let Some(internal_dir) = self.history_dir.parent() {
            Self::ensure_dir_not_symlinked(internal_dir)?;
            if fs::symlink_metadata(internal_dir).is_err() {
                fs::create_dir_all(internal_dir)?;
            }
        }
        Self::ensure_dir_not_symlinked(&self.history_dir)?;
        if fs::symlink_metadata(&self.history_dir).is_err() {
            fs::create_dir(&self.history_dir)?;
        }
        Self::ensure_dir_not_symlinked(&self.blobs_dir)?;
        if fs::symlink_metadata(&self.blobs_dir).is_err() {
            fs::create_dir(&self.blobs_dir)?;
        }
        Ok(())
    }

    /// Loads and validates `manifest.json`, returning empty state when absent on disk.
    fn load_manifest(&self) -> Result<(Vec<HistoryEntryMeta>, u64), CoreError> {
        Self::ensure_dir_not_symlinked(&self.history_dir)?;
        let bytes = match read_regular_file_bounded_bytes(
            &self.manifest_path,
            MAX_HISTORY_MANIFEST_BYTES,
            |_, _| CoreError::HistorySnapshotCorrupt,
        ) {
            Ok(data) => data,
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => {
                return Ok((Vec::new(), 1));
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
        Ok((entries, next_sequence))
    }

    /// Removes any `.blob` files in `blobs/` not referenced by surviving `entries`.
    fn prune_orphan_blobs(&self, entries: &[HistoryEntryMeta]) -> Result<(usize, u64), CoreError> {
        Self::ensure_dir_not_symlinked(&self.blobs_dir)?;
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
            if metadata.file_type().is_symlink() || !metadata.file_type().is_file() {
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
        Self::ensure_dir_not_symlinked(&self.history_dir)?;
        let (deleted_blobs, reclaimed_bytes) = self.prune_orphan_blobs(&[])?;
        if let Ok(meta) = fs::symlink_metadata(&self.manifest_path) {
            if !meta.file_type().is_symlink() && meta.file_type().is_file() {
                remove_file_if_exists(&self.manifest_path)?;
            }
        }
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
        let mut root = JsonMap::new();
        root.insert(
            "entries".to_owned(),
            JsonValue::Array(entries.iter().map(entry_meta_to_json).collect()),
        );
        root.insert("next_sequence".to_owned(), JsonValue::from(next_sequence));
        root.insert(
            "schema_version".to_owned(),
            JsonValue::from(HISTORY_MANIFEST_SCHEMA_VERSION),
        );
        let serialized = serde_json::to_string_pretty(&JsonValue::Object(root))
            .map_err(|error| CoreError::Io(IoError::new(ErrorKind::InvalidData, error)))?;
        if serialized.len() > MAX_HISTORY_MANIFEST_BYTES {
            return Err(CoreError::HistorySnapshotCorrupt);
        }
        write_utf8_atomically(
            &self.manifest_path,
            MANIFEST_FILE_NAME,
            ".tmp",
            &serialized,
            true,
            CoreError::InvalidVaultPathSegment,
        )
    }

    /// Persists content-addressed `bytes` to `blobs/<sha256_hex>.blob` only when not already present.
    fn write_blob_if_absent(&self, sha256_hex: &str, bytes: &[u8]) -> Result<(), CoreError> {
        let target = self.blob_path(sha256_hex);
        match fs::symlink_metadata(&target) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.file_type().is_file() {
                    return Err(CoreError::Io(IoError::new(
                        ErrorKind::InvalidInput,
                        "History blob path must be a regular non-symlink file.",
                    )));
                }
                if metadata.len() == u64::try_from(bytes.len()).unwrap_or(u64::MAX) {
                    return Ok(());
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(CoreError::Io(error)),
        }
        write_bytes_atomically(
            &target,
            "history-blob",
            ".tmp",
            bytes,
            true,
            CoreError::InvalidVaultPathSegment,
        )
    }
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

/// Extracts the validated 64-character lowercase SHA-256 hex digest from `sha256:<hex>`.
fn extract_revision_hex(revision: &str) -> Option<&str> {
    let hex = revision.strip_prefix(CONTENT_REVISION_PREFIX)?;
    if is_valid_sha256_hex(hex) {
        Some(hex)
    } else {
        None
    }
}

/// Builds a chronologically sortable unique `entry_id` (`hv-YYYYMMDDTHHMMSSZ-<seq>-<base62>`).
fn format_entry_id(timestamp: NomUtcTimestamp, sequence: u64) -> String {
    let suffix = generate_base62_id(ENTRY_ID_RANDOM_LEN);
    format!(
        "{HISTORY_ENTRY_ID_PREFIX}{:04}{:02}{:02}T{:02}{:02}{:02}Z-{sequence:06}-{suffix}",
        timestamp.year,
        timestamp.month,
        timestamp.day,
        timestamp.hour,
        timestamp.minute,
        timestamp.second,
    )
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
    entries.sort_unstable_by(|left, right| {
        left.captured_at
            .cmp(&right.captured_at)
            .then_with(|| left.entry_id.cmp(&right.entry_id))
    });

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

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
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
}
