// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Durable per-vault local synchronization store under `<state_dir>/sync/` (normally
//! `<app_local_data_dir>/vaults/<vault_id>/sync/`).
//!
//! Layout:
//! - `<state_dir>/sync/baseline.json`: Atomic JSON manifest of synchronized
//!   baselines (`source_digest`, strong remote `ETag`, bounded prior-`ETag` ring, `<entity_id>`,
//!   monotonic `.nom` revision watermarks, and remote sync generation).
//! - `<state_dir>/sync/blobs/<64-hex>.blob`: Immutable content-addressed baseline
//!   bytes `B`, deduplicated by SHA-256 digest and garbage-collected when unreferenced.
//! - `<state_dir>/sync/conflicts.json`: Atomic JSON manifest of unresolved
//!   [`SyncConflictReport`] records queried by UI/protocol layers.
//!
//! Strictly separated from vault user content and from the disposable `SQLite` index. All reads
//! reject symlinks/special files and enforce bounded limits; all writes use atomic sibling
//! temporary files via `fs_util`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Error as IoError, ErrorKind};
use std::path::{Path, PathBuf};

use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_library::{is_valid_sha256_hex, NomUtcTimestamp, PathExclusionSet};
use stratomicon_plugin::has_nom_extension;

use crate::error::CoreError;
use crate::fs_util::{
    ensure_non_symlink_directory, ensure_vault_state_dir_safe, hash_regular_file_bounded_revision,
    is_symlink_or_reparse_point, read_regular_file_bounded_bytes, remove_file_if_exists,
    write_bytes_atomically, write_utf8_atomically,
};
use crate::revision::{Revision, CONTENT_REVISION_PREFIX};
use crate::runtime::SYNC_SUBDIRECTORY;
use crate::sync::conflict::{SyncConflictReport, SyncStatusSnapshot};
use crate::sync::error::SyncError;
use crate::sync::store_json::{
    deserialize_baseline_state, deserialize_conflicts_map, serialize_baseline_state,
    serialize_conflicts_map,
};
pub use crate::sync::store_json::{
    PersistentBaselineEntry, PersistentBaselineState, MAX_PREVIOUS_REMOTE_ETAGS,
    MAX_STORED_SYNC_CONFLICTS, MAX_SYNC_BASELINE_BLOB_BYTES, MAX_SYNC_BASELINE_ENTRIES,
    MAX_SYNC_BASELINE_FILE_BYTES, MAX_SYNC_CONFLICT_BLOCK_IDS, MAX_SYNC_CONFLICT_FILE_BYTES,
    SYNC_STORE_SCHEMA_VERSION,
};

/// Canonical filename for the baseline manifest under `<state_dir>/sync/`.
const BASELINE_FILE_NAME: &str = "baseline.json";

/// Subdirectory storing content-addressed baseline byte blobs `B`.
const BLOBS_SUBDIRECTORY: &str = "blobs";

/// File extension for content-addressed baseline byte blobs.
const BLOB_EXTENSION: &str = ".blob";

/// Canonical filename for the unresolved conflict manifest under `<state_dir>/sync/`.
const CONFLICTS_FILE_NAME: &str = "conflicts.json";

/// Standardized error message when sync storage directories are symlinked or invalid.
const SYNC_STORAGE_DIR_ERROR: &str = "Sync metadata directory must be a non-symlink directory.";

/// Encapsulated on-disk local synchronization store bound to `<state_dir>/sync/`.
#[derive(Clone)]
pub(crate) struct SyncLocalStore {
    baseline_path: PathBuf,
    blobs_dir: PathBuf,
    conflicts_path: PathBuf,
    metadata_dir: PathBuf,
    sync_dir: PathBuf,
}

impl SyncLocalStore {
    /// Creates a lazy [`SyncLocalStore`] rooted at `<state_dir>/sync/`.
    ///
    /// Does not create directories or files until the first sync persistence write executes.
    #[must_use]
    pub(crate) fn new(state_dir: &Path) -> Self {
        let metadata_dir = state_dir.to_path_buf();
        let sync_dir = metadata_dir.join(SYNC_SUBDIRECTORY);
        let blobs_dir = sync_dir.join(BLOBS_SUBDIRECTORY);
        let baseline_path = sync_dir.join(BASELINE_FILE_NAME);
        let conflicts_path = sync_dir.join(CONFLICTS_FILE_NAME);
        Self {
            baseline_path,
            blobs_dir,
            conflicts_path,
            metadata_dir,
            sync_dir,
        }
    }

    /// Loads one persisted [`SyncConflictReport`] by exact `conflict_id`.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when `conflicts.json` is symlinked, oversized, or malformed.
    pub(crate) fn get_conflict(
        &self,
        conflict_id: &str,
    ) -> Result<Option<SyncConflictReport>, SyncError> {
        let mut map = self.load_conflict_map()?;
        Ok(map.remove(conflict_id))
    }

    /// Lists all persisted unresolved [`SyncConflictReport`] records sorted by `(relative_path, conflict_id)`.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when `conflicts.json` is symlinked, oversized, or malformed.
    pub(crate) fn list_conflicts(&self) -> Result<Vec<SyncConflictReport>, SyncError> {
        let map = self.load_conflict_map()?;
        let mut reports: Vec<SyncConflictReport> = map.into_values().collect();
        reports.sort_by(|left, right| {
            left.relative_path
                .cmp(&right.relative_path)
                .then_with(|| left.conflict_id.cmp(&right.conflict_id))
        });
        Ok(reports)
    }

    /// Loads `baseline.json`, returning an empty [`PersistentBaselineState`] when absent.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when any path component is symlinked or `baseline.json` is corrupt/oversized.
    pub(crate) fn load_baseline_state(&self) -> Result<PersistentBaselineState, SyncError> {
        self.ensure_ancestors_not_symlinked(false)?;
        if !path_exists_via_lstat(&self.baseline_path)? {
            return Ok(PersistentBaselineState::default());
        }
        let bytes = read_regular_file_bounded_bytes(
            &self.baseline_path,
            MAX_SYNC_BASELINE_FILE_BYTES,
            |_, max| {
                CoreError::Io(IoError::new(
                    ErrorKind::InvalidData,
                    format!("baseline.json exceeds limit of {max} bytes"),
                ))
            },
        )?;
        deserialize_baseline_state(&bytes)
    }

    /// Loads `conflicts.json` as a map keyed by `conflict_id`, returning empty when absent.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when any path component is symlinked or `conflicts.json` is corrupt/oversized.
    pub(crate) fn load_conflict_map(
        &self,
    ) -> Result<BTreeMap<String, SyncConflictReport>, SyncError> {
        self.ensure_ancestors_not_symlinked(false)?;
        if !path_exists_via_lstat(&self.conflicts_path)? {
            return Ok(BTreeMap::new());
        }
        let bytes = read_regular_file_bounded_bytes(
            &self.conflicts_path,
            MAX_SYNC_CONFLICT_FILE_BYTES,
            |_, max| {
                CoreError::Io(IoError::new(
                    ErrorKind::InvalidData,
                    format!("conflicts.json exceeds limit of {max} bytes"),
                ))
            },
        )?;
        deserialize_conflicts_map(&bytes)
    }

    /// Permanently removes regular `baseline.json`, `conflicts.json`, content-addressed `.blob`
    /// files, and empty `blobs/` and `sync/` directories without traversing symlinks.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when any sync storage directory or manifest file is symlinked or
    /// deletion fails.
    pub(crate) fn purge_all_files(&self) -> Result<(), SyncError> {
        self.ensure_ancestors_not_symlinked(true)?;
        remove_regular_sync_file_if_exists(&self.baseline_path)?;
        remove_regular_sync_file_if_exists(&self.conflicts_path)?;
        self.gc_unreferenced_blobs(&PersistentBaselineState::default(), &BTreeMap::new())?;
        let _ = fs::remove_dir(&self.blobs_dir);
        let _ = fs::remove_dir(&self.sync_dir);
        Ok(())
    }

    /// Reads and SHA-256-verifies any content-addressed blob under `<state_dir>/sync/blobs/`
    /// identified by canonical `revision` (`sha256:<64-lowercase-hex>`).
    ///
    /// Returns `Ok(None)` when the blob file is absent; returns [`SyncError::InvalidStoreData`]
    /// if the revision token is malformed or on-disk bytes fail digest verification.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] on symlink rejection, I/O error, or corrupt blob digest.
    pub(crate) fn read_blob_by_revision(
        &self,
        revision: &str,
    ) -> Result<Option<Vec<u8>>, SyncError> {
        let Some(hex) = extract_revision_hex(revision) else {
            return Err(SyncError::InvalidStoreData {
                detail: "Blob revision token is not a valid sha256 digest.".to_owned(),
            });
        };
        self.ensure_ancestors_not_symlinked(true)?;
        let blob_path = self.blob_path(hex);
        if !path_exists_via_lstat(&blob_path)? {
            return Ok(None);
        }
        let bytes =
            read_regular_file_bounded_bytes(&blob_path, MAX_SYNC_BASELINE_BLOB_BYTES, |_, max| {
                CoreError::Io(IoError::new(
                    ErrorKind::InvalidData,
                    format!("sync blob exceeds limit of {max} bytes"),
                ))
            })?;
        let actual_revision = Revision::from_bytes(&bytes);
        if actual_revision.as_str() != revision {
            return Err(SyncError::InvalidStoreData {
                detail: "Stored sync blob failed SHA-256 digest verification.".to_owned(),
            });
        }
        Ok(Some(bytes))
    }

    /// Reads and SHA-256-verifies the baseline content blob `B` referenced by `entry`.
    ///
    /// Returns `Ok(None)` if the blob file is missing (for example after external cleanup);
    /// returns [`SyncError::InvalidStoreData`] if on-disk bytes fail digest verification.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] on symlink rejection, I/O error, or corrupt blob digest.
    pub(crate) fn read_baseline_bytes(
        &self,
        entry: &PersistentBaselineEntry,
    ) -> Result<Option<Vec<u8>>, SyncError> {
        self.read_blob_by_revision(entry.source_digest.as_str())
            .map_err(|error| match error {
                SyncError::InvalidStoreData { .. } => SyncError::InvalidStoreData {
                    detail: format!(
                        "Baseline blob digest mismatch for '{}'.",
                        entry.relative_path
                    ),
                },
                other => other,
            })
    }

    /// Atomically persists `baseline.json` (when `save_baseline` is `true`) and `conflicts.json`
    /// without intermediate garbage collection, then runs a single unified blob GC pass over the
    /// in-memory manifests without re-parsing either JSON file from disk.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when entry/size bounds are exceeded, symlinks are present, or writing fails.
    pub(crate) fn commit_conflict_resolution_store(
        &self,
        conflicts: &BTreeMap<String, SyncConflictReport>,
        baseline: &PersistentBaselineState,
        save_baseline: bool,
    ) -> Result<(), SyncError> {
        if save_baseline {
            self.save_baseline_state_without_gc(baseline)?;
        }
        self.save_conflict_map_without_gc(conflicts)?;
        self.gc_unreferenced_blobs(baseline, conflicts)?;
        Ok(())
    }

    /// Atomically persists `baseline.json`, runs blob GC when `conflicts.json` is readable or
    /// absent, and returns an optional sanitized warning message when GC was skipped because
    /// loading `conflicts.json` failed with a non-`NotFound` error.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when entry/size bounds are exceeded, symlinks are present, or writing fails.
    #[cfg(test)]
    pub(crate) fn save_baseline_state_reporting_gc_warning(
        &self,
        state: &PersistentBaselineState,
    ) -> Result<Option<String>, SyncError> {
        self.save_baseline_state_without_gc(state)?;
        match self.load_conflict_map() {
            Ok(active_conflicts) => {
                self.gc_unreferenced_blobs(state, &active_conflicts)?;
                Ok(None)
            }
            Err(ref error) if is_not_found_sync_error(error) => {
                self.gc_unreferenced_blobs(state, &BTreeMap::new())?;
                Ok(None)
            }
            Err(error) => Ok(Some(format!(
                "Skipped sync blob GC after saving baseline.json because conflicts.json failed to load: {error}"
            ))),
        }
    }

    /// Atomically persists `baseline.json` without running blob GC (used when paired with
    /// `conflicts.json` persistence followed by one unified blob GC pass).
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when entry/size bounds are exceeded, symlinks are present, or writing fails.
    pub(crate) fn save_baseline_state_without_gc(
        &self,
        state: &PersistentBaselineState,
    ) -> Result<(), SyncError> {
        if state.entries.len() > MAX_SYNC_BASELINE_ENTRIES {
            return Err(SyncError::StoreLimitExceeded {
                limit: MAX_SYNC_BASELINE_ENTRIES,
                target: BASELINE_FILE_NAME.to_owned(),
            });
        }
        self.ensure_sync_directories()?;
        let serialized = serialize_baseline_state(state)?;
        write_utf8_atomically(
            &self.baseline_path,
            ".stratomicon-sync-baseline-",
            ".tmp",
            &serialized,
            false,
            CoreError::InvalidRelativeVaultPath,
        )?;
        Ok(())
    }

    /// Atomically persists `conflicts.json`, runs blob GC when `baseline.json` is readable or
    /// absent, and returns an optional sanitized warning message when GC was skipped because
    /// loading `baseline.json` failed with a non-`NotFound` error.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when conflict count/size bounds are exceeded or writing fails.
    pub(crate) fn save_conflict_map_reporting_gc_warning(
        &self,
        conflicts: &BTreeMap<String, SyncConflictReport>,
    ) -> Result<Option<String>, SyncError> {
        self.save_conflict_map_without_gc(conflicts)?;
        match self.load_baseline_state() {
            Ok(baseline_state) => {
                self.gc_unreferenced_blobs(&baseline_state, conflicts)?;
                Ok(None)
            }
            Err(ref error) if is_not_found_sync_error(error) => {
                self.gc_unreferenced_blobs(&PersistentBaselineState::default(), conflicts)?;
                Ok(None)
            }
            Err(error) => Ok(Some(format!(
                "Skipped sync blob GC after saving conflicts.json because baseline.json failed to load: {error}"
            ))),
        }
    }

    /// Atomically persists `conflicts.json` without running blob GC (used when `baseline.json`
    /// persistence and unified blob GC execute immediately afterward in the same lock scope).
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when conflict count/size bounds are exceeded or writing fails.
    pub(crate) fn save_conflict_map_without_gc(
        &self,
        conflicts: &BTreeMap<String, SyncConflictReport>,
    ) -> Result<(), SyncError> {
        if conflicts.len() > MAX_STORED_SYNC_CONFLICTS {
            return Err(SyncError::StoreLimitExceeded {
                limit: MAX_STORED_SYNC_CONFLICTS,
                target: CONFLICTS_FILE_NAME.to_owned(),
            });
        }
        self.ensure_sync_directories()?;
        let serialized = serialize_conflicts_map(conflicts)?;
        write_utf8_atomically(
            &self.conflicts_path,
            ".stratomicon-sync-conflicts-",
            ".tmp",
            &serialized,
            false,
            CoreError::InvalidRelativeVaultPath,
        )?;
        Ok(())
    }

    /// Persists optional lossless conflict side byte snapshots (`base`, `local`, `remote`) into
    /// content-addressed `.stratomicon/sync/blobs/` so inspection and `KeepRemote`/`KeepBoth`
    /// resolution can operate without truncation.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when any payload exceeds [`MAX_SYNC_BASELINE_BLOB_BYTES`] or writing fails.
    pub(crate) fn write_conflict_blobs(
        &self,
        base_bytes: Option<&[u8]>,
        local_bytes: Option<&[u8]>,
        remote_bytes: Option<&[u8]>,
    ) -> Result<(), SyncError> {
        for payload in [base_bytes, local_bytes, remote_bytes]
            .into_iter()
            .flatten()
        {
            let _ = self.write_baseline_blob(payload)?;
        }
        Ok(())
    }

    /// Computes an aggregate [`SyncStatusSnapshot`] from persisted baseline and conflict state,
    /// omitting entries matched by active vault `exclusions`.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when loading `baseline.json` or `conflicts.json` fails.
    pub(crate) fn status_snapshot(
        &self,
        exclusions: &PathExclusionSet,
    ) -> Result<SyncStatusSnapshot, SyncError> {
        let baseline = self.load_baseline_state()?;
        let conflicts = self.load_conflict_map()?;
        let baseline_entry_count = if exclusions.is_empty() {
            baseline.entries.len()
        } else {
            baseline
                .entries
                .iter()
                .filter(|(path, entry)| {
                    !exclusions.is_file_excluded(path)
                        && !entry
                            .resolved_remote_path
                            .as_deref()
                            .is_some_and(|remote_path| exclusions.is_file_excluded(remote_path))
                })
                .count()
        };
        let unresolved_conflict_count = if exclusions.is_empty() {
            conflicts.len()
        } else {
            conflicts
                .values()
                .filter(|report| !report.matches_exclusions(exclusions))
                .count()
        };
        Ok(SyncStatusSnapshot {
            baseline_entry_count,
            last_sync_generation: baseline.last_sync_generation,
            last_synced_at: baseline.last_synced_at,
            unresolved_conflict_count,
            ..SyncStatusSnapshot::default()
        })
    }

    /// Atomically writes a content-addressed baseline blob `B` under `.stratomicon/sync/blobs/`
    /// if not already present, returning its canonical [`Revision`].
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when `bytes` exceeds [`MAX_SYNC_BASELINE_BLOB_BYTES`] or writing fails.
    pub(crate) fn write_baseline_blob(&self, bytes: &[u8]) -> Result<Revision, SyncError> {
        if bytes.len() > MAX_SYNC_BASELINE_BLOB_BYTES {
            return Err(SyncError::StoreLimitExceeded {
                limit: MAX_SYNC_BASELINE_BLOB_BYTES,
                target: BLOBS_SUBDIRECTORY.to_owned(),
            });
        }
        self.ensure_sync_directories()?;
        let revision = Revision::from_bytes(bytes);
        let Some(hex) = extract_revision_hex(revision.as_str()) else {
            return Err(SyncError::InvalidStoreData {
                detail: "Computed revision missing sha256 prefix.".to_owned(),
            });
        };
        let blob_path = self.blob_path(hex);
        match fs::symlink_metadata(&blob_path) {
            Ok(metadata) => {
                if is_symlink_or_reparse_point(&metadata) || !metadata.is_file() {
                    return Err(SyncError::Io(IoError::new(
                        ErrorKind::InvalidInput,
                        "Sync baseline blob path must be a regular non-symlink file.",
                    )));
                }
                let expected_length = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
                if metadata.len() == expected_length {
                    match hash_regular_file_bounded_revision(
                        &blob_path,
                        MAX_SYNC_BASELINE_BLOB_BYTES,
                        |_, max| {
                            CoreError::Io(IoError::new(
                                ErrorKind::InvalidData,
                                format!("sync blob exceeds limit of {max} bytes"),
                            ))
                        },
                    ) {
                        Ok(Some(existing_revision)) if existing_revision == revision => {
                            return Ok(revision);
                        }
                        Ok(Some(_) | None) => {}
                        Err(CoreError::Io(io_error))
                            if io_error.kind() == ErrorKind::InvalidData => {}
                        Err(CoreError::Io(io_error)) => return Err(SyncError::Io(io_error)),
                        Err(error) => return Err(SyncError::Core(error)),
                    }
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(SyncError::Io(error)),
        }
        write_bytes_atomically(
            &blob_path,
            ".stratomicon-sync-blob-",
            ".tmp",
            bytes,
            false,
            CoreError::InvalidRelativeVaultPath,
        )?;
        Ok(revision)
    }

    /// Resolves the path for a content-addressed baseline blob file.
    fn blob_path(&self, sha256_hex: &str) -> PathBuf {
        self.blobs_dir.join(format!("{sha256_hex}{BLOB_EXTENSION}"))
    }

    /// Verifies `<state_dir>`, any enclosing `vaults/` directory, `sync/`, and optionally `blobs/`
    /// are real non-symlink directories whenever present on disk.
    fn ensure_ancestors_not_symlinked(&self, include_blobs_dir: bool) -> Result<(), SyncError> {
        ensure_vault_state_dir_safe(&self.metadata_dir, false, SYNC_STORAGE_DIR_ERROR)
            .map_err(map_state_dir_error)?;
        ensure_dir_not_symlinked(&self.sync_dir)?;
        if include_blobs_dir {
            ensure_dir_not_symlinked(&self.blobs_dir)?;
        }
        Ok(())
    }

    /// Ensures `<state_dir>`, `<state_dir>/sync/`, and `<state_dir>/sync/blobs/` exist without symlinks.
    fn ensure_sync_directories(&self) -> Result<(), SyncError> {
        ensure_vault_state_dir_safe(&self.metadata_dir, true, SYNC_STORAGE_DIR_ERROR)
            .map_err(map_state_dir_error)?;
        ensure_non_symlink_directory(&self.sync_dir, SYNC_STORAGE_DIR_ERROR)
            .map_err(map_state_dir_error)?;
        ensure_non_symlink_directory(&self.blobs_dir, SYNC_STORAGE_DIR_ERROR)
            .map_err(map_state_dir_error)?;
        Ok(())
    }

    /// Removes `.blob` files in `.stratomicon/sync/blobs/` referenced by neither `state` nor `conflicts`.
    pub(crate) fn gc_unreferenced_blobs(
        &self,
        state: &PersistentBaselineState,
        conflicts: &BTreeMap<String, SyncConflictReport>,
    ) -> Result<(), SyncError> {
        if !path_exists_via_lstat(&self.blobs_dir)? {
            return Ok(());
        }
        let mut referenced: BTreeSet<&str> = state
            .entries
            .values()
            .filter_map(|entry| extract_revision_hex(entry.source_digest.as_str()))
            .collect();
        for report in conflicts.values() {
            for revision in [
                report.base_revision.as_deref(),
                report.local_revision.as_deref(),
                report.remote_revision.as_deref(),
            ]
            .into_iter()
            .flatten()
            {
                if let Some(hex) = extract_revision_hex(revision) {
                    referenced.insert(hex);
                }
            }
        }
        for dir_entry in fs::read_dir(&self.blobs_dir)? {
            let dir_entry = dir_entry?;
            let path = dir_entry.path();
            let file_type = dir_entry.file_type()?;
            if file_type.is_symlink() || !file_type.is_file() {
                continue;
            }
            let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let Some(hex_stem) = file_name.strip_suffix(BLOB_EXTENSION) else {
                continue;
            };
            if is_valid_sha256_hex(hex_stem) && !referenced.contains(hex_stem) {
                remove_file_if_exists(&path)?;
            }
        }
        Ok(())
    }
}

/// Computes the highest live UTC revision timestamp present in `file` (entity and surviving
/// Top-Level Blocks only; prunable `deleted` tombstones are excluded per `NOM-SYNC-008` #3).
#[must_use]
pub(crate) fn compute_max_nom_live_timestamp(file: &FileNode) -> NomUtcTimestamp {
    let mut highest = file.entity.modified;
    for block in &file.entity.blocks {
        if let Some(modified) = block.modified {
            if modified > highest {
                highest = modified;
            }
        }
    }
    highest
}

/// Extracts optional `.nom` baseline metadata `(entity_id, entity_modified, max_block_modified)`
/// when `path` has the `.nom` extension and `bytes` parse as valid `NOM Base 1.0.0`.
#[must_use]
pub(crate) fn extract_nom_baseline_metadata(
    path: &str,
    bytes: &[u8],
) -> (
    Option<String>,
    Option<NomUtcTimestamp>,
    Option<NomUtcTimestamp>,
) {
    if !has_nom_extension(path) {
        return (None, None, None);
    }
    let Some(parsed) = std::str::from_utf8(bytes)
        .ok()
        .and_then(|source| parse_nom_base_str(source).ok())
    else {
        return (None, None, None);
    };
    let entity_id = Some(parsed.entity.id.clone());
    let entity_modified = Some(parsed.entity.modified);
    let max_block_modified = Some(compute_max_nom_live_timestamp(&parsed));
    (entity_id, entity_modified, max_block_modified)
}

/// Verifies `path` does not exist as a symlink or non-directory when present.
fn ensure_dir_not_symlinked(path: &Path) -> Result<(), SyncError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
                return Err(SyncError::Io(IoError::new(
                    ErrorKind::InvalidInput,
                    "Sync metadata directory must be a non-symlink directory.",
                )));
            }
            Ok(())
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(SyncError::Io(error)),
    }
}

/// Extracts the 64-character lowercase SHA-256 hex digest from a canonical `sha256:<hex>` revision.
fn extract_revision_hex(revision: &str) -> Option<&str> {
    let hex = revision.strip_prefix(CONTENT_REVISION_PREFIX)?;
    is_valid_sha256_hex(hex).then_some(hex)
}

/// Returns `true` when `error` represents a missing companion manifest file (`NotFound`).
fn is_not_found_sync_error(error: &SyncError) -> bool {
    matches!(
        error,
        SyncError::Io(io_error) if io_error.kind() == ErrorKind::NotFound
    ) || matches!(
        error,
        SyncError::Core(CoreError::Io(io_error)) if io_error.kind() == ErrorKind::NotFound
    )
}

/// Maps a `CoreError` from shared directory checks into [`SyncError`], preserving `Io` errors.
fn map_state_dir_error(error: CoreError) -> SyncError {
    match error {
        CoreError::Io(io_error) => SyncError::Io(io_error),
        other => SyncError::Core(other),
    }
}

/// Checks whether `path` exists without following symlinks.
fn path_exists_via_lstat(path: &Path) -> Result<bool, SyncError> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(SyncError::Io(error)),
    }
}

/// Removes `path` only when it is a regular non-symlink, non-reparse file, failing closed on symlinks.
fn remove_regular_sync_file_if_exists(path: &Path) -> Result<(), SyncError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                return Err(SyncError::Io(IoError::new(
                    ErrorKind::InvalidInput,
                    "Sync store file must be a regular non-symlink file.",
                )));
            }
            remove_file_if_exists(path).map_err(map_state_dir_error)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(SyncError::Io(error)),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use serde_json::{Map as JsonMap, Value as JsonValue};

    use crate::sync::conflict::{ConflictKind, SyncConflictBuilder};
    use crate::sync::remote::RemoteEtag;

    use super::*;

    static TEST_VAULT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time")
            .as_nanos();
        let sequence = TEST_VAULT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-sync-store-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn utc(raw: &str) -> NomUtcTimestamp {
        NomUtcTimestamp::parse_strict(raw).expect("valid utc")
    }

    #[test]
    fn baseline_and_conflict_roundtrip_and_gc_orphaned_blobs() {
        let vault_root = unique_temp_vault("roundtrip");
        let store = SyncLocalStore::new(&vault_root);

        assert!(store
            .load_baseline_state()
            .expect("empty baseline")
            .entries
            .is_empty());
        assert_eq!(store.list_conflicts().expect("empty conflicts"), Vec::new());

        let bytes_v1 = b"NOM 1.0.0\n\ndocument 1aBcDeFgHi 2026-06-01T10:00:00Z {\n}\n";
        let rev_v1 = store.write_baseline_blob(bytes_v1).expect("write v1 blob");
        let etag_v1 = RemoteEtag::new("etag-1").expect("etag 1");

        let mut state = PersistentBaselineState {
            entries: BTreeMap::new(),
            last_sync_generation: 3,
            last_synced_at: Some(utc("2026-06-01T10:00:00Z")),
        };
        let entry_v1 = PersistentBaselineEntry {
            byte_size: bytes_v1.len() as u64,
            entity_id: Some("1aBcDeFgHi".to_owned()),
            entity_modified: Some(utc("2026-06-01T10:00:00Z")),
            max_block_modified: Some(utc("2026-06-01T10:00:00Z")),
            previous_remote_etags: Vec::new(),
            relative_path: "Note.nom".to_owned(),
            remote_etag: etag_v1.clone(),
            resolved_remote_path: None,
            source_digest: rev_v1,
            sync_generation: 3,
            synced_at: utc("2026-06-01T10:00:00Z"),
        };
        state
            .entries
            .insert("Note.nom".to_owned(), entry_v1.clone());
        store
            .save_baseline_state_reporting_gc_warning(&state)
            .expect("save v1");

        let reloaded = store.load_baseline_state().expect("reload v1");
        assert_eq!(reloaded, state);
        let blob = store
            .read_baseline_bytes(&reloaded.entries["Note.nom"])
            .expect("read blob")
            .expect("blob present");
        assert_eq!(blob, bytes_v1);

        // Advance to v2, verify prior ETag inheritance and orphan GC of v1 blob.
        let bytes_v2 = b"NOM 1.0.0\n\ndocument 1aBcDeFgHi 2026-06-01T11:00:00Z {\n}\n";
        let rev_v2 = store.write_baseline_blob(bytes_v2).expect("write v2 blob");
        let etag_v2 = RemoteEtag::new("etag-2").expect("etag 2");
        let mut entry_v2 = PersistentBaselineEntry {
            byte_size: bytes_v2.len() as u64,
            entity_id: Some("1aBcDeFgHi".to_owned()),
            entity_modified: Some(utc("2026-06-01T11:00:00Z")),
            max_block_modified: Some(utc("2026-06-01T11:00:00Z")),
            previous_remote_etags: Vec::new(),
            relative_path: "Note.nom".to_owned(),
            remote_etag: etag_v2,
            resolved_remote_path: None,
            source_digest: rev_v2,
            sync_generation: 4,
            synced_at: utc("2026-06-01T11:00:00Z"),
        };
        entry_v2.inherit_prior_etags(&entry_v1);
        assert!(entry_v2.has_prior_etag(&etag_v1));
        state.entries.insert("Note.nom".to_owned(), entry_v2);
        state.record_sync_generation(4);
        store
            .save_baseline_state_reporting_gc_warning(&state)
            .expect("save v2");

        let v1_blob_count = fs::read_dir(vault_root.join("sync/blobs"))
            .expect("read blobs dir")
            .count();
        assert_eq!(
            v1_blob_count, 1,
            "orphaned v1 blob must be garbage-collected"
        );

        // Persist and clear a conflict report.
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: Some(bytes_v1),
            block_ids: vec!["b1".to_owned()],
            conflict_copy_path: None,
            detected_at: utc("2026-06-01T12:00:00Z"),
            detail: "Concurrent deletion conflict.",
            entity_id: Some("1aBcDeFgHi".to_owned()),
            handler_id: "nom-sync-1.0.0",
            kind: ConflictKind::DeletionConflict,
            local_bytes: Some(bytes_v2),
            local_path: None,
            relative_path: "Note.nom",
            remote_bytes: Some(bytes_v1),
            remote_etag: Some("etag-2".to_owned()),
            remote_path: None,
        });
        let mut conflicts = BTreeMap::new();
        conflicts.insert(report.conflict_id.clone(), report.clone());
        let _ = store
            .save_conflict_map_reporting_gc_warning(&conflicts)
            .expect("save conflicts");

        let listed = store.list_conflicts().expect("list conflicts");
        assert_eq!(listed, vec![report.clone()]);
        let status = store
            .status_snapshot(&PathExclusionSet::empty())
            .expect("status");
        assert_eq!(status.baseline_entry_count, 1);
        assert_eq!(status.last_sync_generation, 4);
        assert_eq!(status.unresolved_conflict_count, 1);

        let removed = conflicts.remove(&report.conflict_id).is_some();
        assert!(removed);
        store
            .commit_conflict_resolution_store(&conflicts, &state, false)
            .expect("commit conflict removal with unified gc");
        assert_eq!(
            store.list_conflicts().expect("remaining conflicts"),
            Vec::new()
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn corrupt_companion_manifest_skips_blob_gc_and_preserves_blobs() {
        let vault_root = unique_temp_vault("corrupt-companion-gc");
        let store = SyncLocalStore::new(&vault_root);

        let conflict_blob_bytes = b"conflict-side-payload-must-survive";
        let conflict_rev = store
            .write_baseline_blob(conflict_blob_bytes)
            .expect("write conflict blob");
        let baseline_blob_bytes = b"baseline-payload-must-survive";
        let baseline_rev = store
            .write_baseline_blob(baseline_blob_bytes)
            .expect("write baseline blob");

        // Corrupt conflicts.json -> saving baseline.json must skip GC and preserve conflict_rev.
        fs::write(&store.conflicts_path, b"{not valid json")
            .expect("write corrupt conflicts manifest");
        let mut baseline_state = PersistentBaselineState::default();
        baseline_state.entries.insert(
            "Doc.nom".to_owned(),
            PersistentBaselineEntry {
                byte_size: baseline_blob_bytes.len() as u64,
                entity_id: None,
                entity_modified: None,
                max_block_modified: None,
                previous_remote_etags: Vec::new(),
                relative_path: "Doc.nom".to_owned(),
                remote_etag: RemoteEtag::new("\"e1\"").expect("etag"),
                resolved_remote_path: None,
                source_digest: baseline_rev.clone(),
                sync_generation: 1,
                synced_at: utc("2026-06-01T10:00:00Z"),
            },
        );
        let baseline_warning = store
            .save_baseline_state_reporting_gc_warning(&baseline_state)
            .expect("save baseline with corrupt companion conflicts.json");
        assert!(
            baseline_warning.is_some(),
            "expected GC skipped warning when conflicts.json is corrupt"
        );
        assert_eq!(
            store
                .read_blob_by_revision(conflict_rev.as_str())
                .expect("read preserved conflict blob")
                .as_deref(),
            Some(conflict_blob_bytes.as_slice()),
            "conflict blob must NOT be garbage-collected when conflicts.json fails to load"
        );

        // Corrupt baseline.json -> saving conflicts.json must skip GC and preserve baseline_rev.
        fs::write(&store.baseline_path, b"{corrupt baseline")
            .expect("write corrupt baseline manifest");
        let conflict_warning = store
            .save_conflict_map_reporting_gc_warning(&BTreeMap::new())
            .expect("save conflicts with corrupt companion baseline.json");
        assert!(
            conflict_warning.is_some(),
            "expected GC skipped warning when baseline.json is corrupt"
        );
        assert_eq!(
            store
                .read_blob_by_revision(baseline_rev.as_str())
                .expect("read preserved baseline blob")
                .as_deref(),
            Some(baseline_blob_bytes.as_slice()),
            "baseline blob must NOT be garbage-collected when baseline.json fails to load"
        );

        // Remove baseline.json cleanly (NotFound) -> saving empty conflicts.json DOES run GC.
        fs::remove_file(&store.baseline_path).expect("remove baseline");
        let clean_warning = store
            .save_conflict_map_reporting_gc_warning(&BTreeMap::new())
            .expect("save conflicts with absent baseline.json");
        assert!(
            clean_warning.is_none(),
            "missing companion manifest is normal and must run GC without warning"
        );
        assert!(
            store
                .read_blob_by_revision(baseline_rev.as_str())
                .expect("check gc'd blob")
                .is_none(),
            "unreferenced blob should be garbage-collected once companion manifest is absent"
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn load_conflict_map_rejects_oversized_block_ids_array() {
        let vault_root = unique_temp_vault("oversized-block-ids");
        let store = SyncLocalStore::new(&vault_root);
        store
            .ensure_sync_directories()
            .expect("create sync directories");

        let oversized_count = stratomicon_library::nom_base::model::MAX_BLOCKS_PER_FILE + 1;
        let block_ids_json: Vec<JsonValue> = (0..oversized_count)
            .map(|index| JsonValue::String(format!("b{index:06}")))
            .collect();
        let mut entry = JsonMap::new();
        entry.insert(
            "conflict_id".to_owned(),
            JsonValue::String("sc-0123456789abcdef".to_owned()),
        );
        entry.insert(
            "detail".to_owned(),
            JsonValue::String("Oversized block list.".to_owned()),
        );
        entry.insert(
            "handler_id".to_owned(),
            JsonValue::String("nom-sync-1.0.0".to_owned()),
        );
        entry.insert(
            "kind".to_owned(),
            JsonValue::String("block_content_conflict".to_owned()),
        );
        entry.insert(
            "relative_path".to_owned(),
            JsonValue::String("Note.nom".to_owned()),
        );
        entry.insert(
            "detected_at".to_owned(),
            JsonValue::String("2026-06-01T10:00:00Z".to_owned()),
        );
        entry.insert("block_ids".to_owned(), JsonValue::Array(block_ids_json));

        let mut root = JsonMap::new();
        root.insert(
            "schema_version".to_owned(),
            JsonValue::from(SYNC_STORE_SCHEMA_VERSION),
        );
        root.insert(
            "conflicts".to_owned(),
            JsonValue::Array(vec![JsonValue::Object(entry)]),
        );
        let serialized = serde_json::to_string(&JsonValue::Object(root)).expect("serialize json");
        assert!(
            serialized.len() < MAX_SYNC_CONFLICT_FILE_BYTES,
            "fixture must fit inside MAX_SYNC_CONFLICT_FILE_BYTES"
        );
        fs::write(&store.conflicts_path, serialized).expect("write conflicts.json");

        let loaded = store.load_conflict_map();
        assert!(
            matches!(loaded, Err(SyncError::StoreLimitExceeded { .. })),
            "oversized block_ids array must fail with StoreLimitExceeded, got {loaded:?}"
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn write_baseline_blob_repairs_corrupted_existing_blob_file() {
        let vault_root = unique_temp_vault("repair-corrupt-blob");
        let store = SyncLocalStore::new(&vault_root);
        store
            .ensure_sync_directories()
            .expect("create sync directories");

        let valid_bytes = b"NOM 1.0.0\n\ndocument 1aBcDeFgHi 2026-06-01T10:00:00Z {\n}\n";
        let expected_revision = Revision::from_bytes(valid_bytes);
        let expected_hex =
            extract_revision_hex(expected_revision.as_str()).expect("valid sha256 hex");
        let blob_path = store.blob_path(expected_hex);

        // Case 1: Existing blob file has wrong length (truncated/corrupted).
        fs::write(&blob_path, b"corrupted").expect("seed truncated corrupt blob");
        let written_revision = store
            .write_baseline_blob(valid_bytes)
            .expect("write_baseline_blob must heal truncated corrupt blob");
        assert_eq!(written_revision, expected_revision);
        assert_eq!(
            store
                .read_blob_by_revision(expected_revision.as_str())
                .expect("read repaired blob")
                .as_deref(),
            Some(valid_bytes.as_slice()),
            "truncated corrupt blob must be overwritten with verified bytes"
        );

        // Case 2: Existing blob file has identical byte length but bit-flipped content.
        let same_len_corrupt = vec![b'X'; valid_bytes.len()];
        fs::write(&blob_path, &same_len_corrupt).expect("seed same-length corrupt blob");
        let healed_revision = store
            .write_baseline_blob(valid_bytes)
            .expect("write_baseline_blob must heal same-length corrupt blob");
        assert_eq!(healed_revision, expected_revision);
        assert_eq!(
            store
                .read_blob_by_revision(expected_revision.as_str())
                .expect("read repaired same-length blob")
                .as_deref(),
            Some(valid_bytes.as_slice()),
            "same-length corrupt blob must be overwritten with verified bytes"
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[cfg(unix)]
    #[test]
    fn write_baseline_blob_rejects_symlink_at_blob_path() {
        use std::os::unix::fs::symlink;

        let vault_root = unique_temp_vault("blob-symlink");
        let store = SyncLocalStore::new(&vault_root);
        store
            .ensure_sync_directories()
            .expect("create sync directories");

        let valid_bytes = b"valid-blob-payload";
        let expected_revision = Revision::from_bytes(valid_bytes);
        let expected_hex =
            extract_revision_hex(expected_revision.as_str()).expect("valid sha256 hex");
        let blob_path = store.blob_path(expected_hex);
        let outside_target = vault_root.join("outside.txt");
        fs::write(&outside_target, b"do-not-touch").expect("write outside target");
        symlink(&outside_target, &blob_path).expect("create symlink at blob path");

        let result = store.write_baseline_blob(valid_bytes);
        assert!(
            matches!(result, Err(SyncError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput),
            "write_baseline_blob must reject symlink at blob path, got {result:?}"
        );
        assert_eq!(
            fs::read(&outside_target).expect("read outside target"),
            b"do-not-touch"
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn baseline_resolved_remote_path_round_trips_and_rejects_traversal() {
        let vault_root = unique_temp_vault("resolved-remote-path");
        let store = SyncLocalStore::new(&vault_root);
        let bytes = b"NOM 1.0.0\n\ndocument 1aBcDeFgHi 2026-06-01T10:00:00Z {\n}\n";
        let rev = store.write_baseline_blob(bytes).expect("write blob");

        let mut state = PersistentBaselineState::default();
        state.entries.insert(
            "Notes/Origin.nom".to_owned(),
            PersistentBaselineEntry {
                byte_size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
                entity_id: Some("1aBcDeFgHi".to_owned()),
                entity_modified: Some(utc("2026-06-01T10:00:00Z")),
                max_block_modified: Some(utc("2026-06-01T10:00:00Z")),
                previous_remote_etags: Vec::new(),
                relative_path: "Notes/Origin.nom".to_owned(),
                remote_etag: RemoteEtag::new("\"e2\"").expect("etag"),
                resolved_remote_path: Some("Notes/RemoteDest.nom".to_owned()),
                source_digest: rev,
                sync_generation: 2,
                synced_at: utc("2026-06-01T10:00:00Z"),
            },
        );
        let _ = store
            .save_baseline_state_reporting_gc_warning(&state)
            .expect("save baseline with resolved_remote_path");
        let reloaded = store.load_baseline_state().expect("reload baseline");
        assert_eq!(reloaded, state);

        // Corrupt resolved_remote_path with traversal must fail closed on reload.
        let raw = fs::read_to_string(&store.baseline_path).expect("read raw baseline");
        let tampered = raw.replace("Notes/RemoteDest.nom", "../escape.nom");
        fs::write(&store.baseline_path, tampered).expect("write tampered baseline");
        let err = store.load_baseline_state();
        assert!(
            matches!(err, Err(SyncError::InvalidStoreData { .. })),
            "traversal resolved_remote_path must fail with InvalidStoreData, got {err:?}"
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn load_baseline_state_rejects_traversal_mismatched_key_and_invalid_prior_etags() {
        let vault_root = unique_temp_vault("tampered-baseline");
        let store = SyncLocalStore::new(&vault_root);
        let bytes = b"NOM 1.0.0\n\ndocument 1aBcDeFgHi 2026-06-01T10:00:00Z {\n}\n";
        let rev = store.write_baseline_blob(bytes).expect("write blob");

        let mut state = PersistentBaselineState::default();
        state.entries.insert(
            "Notes/Valid.nom".to_owned(),
            PersistentBaselineEntry {
                byte_size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
                entity_id: Some("1aBcDeFgHi".to_owned()),
                entity_modified: Some(utc("2026-06-01T10:00:00Z")),
                max_block_modified: Some(utc("2026-06-01T10:00:00Z")),
                previous_remote_etags: vec!["\"e0\"".to_owned()],
                relative_path: "Notes/Valid.nom".to_owned(),
                remote_etag: RemoteEtag::new("\"e1\"").expect("etag"),
                resolved_remote_path: None,
                source_digest: rev,
                sync_generation: 1,
                synced_at: utc("2026-06-01T10:00:00Z"),
            },
        );
        let _ = store
            .save_baseline_state_reporting_gc_warning(&state)
            .expect("save valid baseline");
        let valid_raw = fs::read_to_string(&store.baseline_path).expect("read valid baseline");

        // 1. Traversal relative_path and key.
        let traversal_raw = valid_raw.replace("Notes/Valid.nom", "../escape.nom");
        fs::write(&store.baseline_path, &traversal_raw).expect("write traversal baseline");
        assert!(
            matches!(
                store.load_baseline_state(),
                Err(SyncError::InvalidStoreData { .. })
            ),
            "traversal baseline relative_path must fail with InvalidStoreData"
        );

        // 2. Mismatched JSON object key vs explicit entry relative_path.
        let mismatched_raw = valid_raw.replacen(
            "\"Notes/Valid.nom\":{",
            "\"Notes/Other.nom\":{\"relative_path\":\"Notes/Valid.nom\",",
            1,
        );
        fs::write(&store.baseline_path, &mismatched_raw).expect("write mismatched baseline");
        assert!(
            matches!(
                store.load_baseline_state(),
                Err(SyncError::InvalidStoreData { .. })
            ),
            "mismatched baseline map key vs relative_path must fail with InvalidStoreData"
        );

        // 3. Control-byte ETag inside previous_remote_etags.
        let bad_etag_raw = valid_raw.replace("\\\"e0\\\"", "\\\"e0\\nInjected\\\"");
        fs::write(&store.baseline_path, &bad_etag_raw).expect("write bad prior etag baseline");
        assert!(
            matches!(
                store.load_baseline_state(),
                Err(SyncError::InvalidStoreData { .. })
            ),
            "control-byte previous_remote_etags entry must fail with InvalidStoreData"
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn load_conflict_map_rejects_tampered_ids_paths_revisions_and_etags() {
        let vault_root = unique_temp_vault("tampered-conflicts");
        let store = SyncLocalStore::new(&vault_root);
        let bytes = b"NOM 1.0.0\n\ndocument 1aBcDeFgHi 2026-06-01T10:00:00Z {\n}\n";
        let report = SyncConflictReport::build(SyncConflictBuilder {
            base_bytes: Some(bytes),
            block_ids: vec!["b1".to_owned()],
            conflict_copy_path: Some("Notes/Copy.nom".to_owned()),
            detected_at: utc("2026-06-01T12:00:00Z"),
            detail: "Divergent edits.",
            entity_id: Some("1aBcDeFgHi".to_owned()),
            handler_id: "nom-sync-1.0.0",
            kind: ConflictKind::BlockContentConflict,
            local_bytes: Some(bytes),
            local_path: Some("Notes/Local.nom".to_owned()),
            relative_path: "Notes/Base.nom",
            remote_bytes: Some(bytes),
            remote_etag: Some("\"etag-valid\"".to_owned()),
            remote_path: Some("Notes/Remote.nom".to_owned()),
        });
        let mut map = BTreeMap::new();
        map.insert(report.conflict_id.clone(), report.clone());
        let _ = store
            .save_conflict_map_reporting_gc_warning(&map)
            .expect("save valid conflicts");
        let valid_raw = fs::read_to_string(&store.conflicts_path).expect("read valid conflicts");

        let invalid_cases = [
            (
                "invalid conflict_id",
                valid_raw.replace(&report.conflict_id, "../bad-id"),
            ),
            (
                "traversal relative_path",
                valid_raw.replace("Notes/Base.nom", "../escape.nom"),
            ),
            (
                "traversal local_path",
                valid_raw.replace("Notes/Local.nom", "../local.nom"),
            ),
            (
                "traversal remote_path",
                valid_raw.replace("Notes/Remote.nom", "../remote.nom"),
            ),
            (
                "traversal conflict_copy_path",
                valid_raw.replace("Notes/Copy.nom", "../copy.nom"),
            ),
            (
                "invalid base_revision",
                valid_raw.replacen(
                    report.base_revision.as_deref().expect("base rev"),
                    "not-a-sha256",
                    1,
                ),
            ),
            (
                "control-byte remote_etag",
                valid_raw.replace("\\\"etag-valid\\\"", "\\\"bad\\nheader\\\""),
            ),
        ];

        for (label, tampered) in invalid_cases {
            fs::write(&store.conflicts_path, &tampered).expect("write tampered conflicts");
            let loaded = store.load_conflict_map();
            assert!(
                matches!(loaded, Err(SyncError::InvalidStoreData { .. })),
                "{label} must fail with InvalidStoreData, got {loaded:?}"
            );
        }

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn purge_all_files_removes_manifests_blobs_and_empty_sync_directories() {
        let state_dir = unique_temp_vault("purge-all");
        let store = SyncLocalStore::new(&state_dir);
        let bytes = b"NOM 1.0.0\n\ndocument 1aBcDeFgHi 2026-06-01T10:00:00Z {\n}\n";
        let rev = store.write_baseline_blob(bytes).expect("write blob");

        let mut baseline = PersistentBaselineState::default();
        baseline.entries.insert(
            "Note.nom".to_owned(),
            PersistentBaselineEntry {
                byte_size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
                entity_id: Some("1aBcDeFgHi".to_owned()),
                entity_modified: Some(utc("2026-06-01T10:00:00Z")),
                max_block_modified: Some(utc("2026-06-01T10:00:00Z")),
                previous_remote_etags: Vec::new(),
                relative_path: "Note.nom".to_owned(),
                remote_etag: RemoteEtag::new("\"e1\"").expect("etag"),
                resolved_remote_path: None,
                source_digest: rev,
                sync_generation: 1,
                synced_at: utc("2026-06-01T10:00:00Z"),
            },
        );
        let _ = store
            .save_baseline_state_reporting_gc_warning(&baseline)
            .expect("save baseline");
        let _ = store
            .save_conflict_map_reporting_gc_warning(&BTreeMap::new())
            .expect("save conflicts");
        assert!(store.sync_dir.is_dir());

        store.purge_all_files().expect("purge sync store");
        assert!(!store.baseline_path.exists());
        assert!(!store.conflicts_path.exists());
        assert!(!store.blobs_dir.exists());
        assert!(!store.sync_dir.exists());

        let _ = fs::remove_dir_all(&state_dir);
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_vaults_parent_and_manifest_are_rejected_by_sync_store() {
        use std::os::unix::fs::symlink;

        let base = unique_temp_vault("sync-symlink-vaults");
        let outside = base.join("outside");
        let outside_state = outside.join("8pQr2mK4nV");
        fs::create_dir_all(&outside_state).expect("create outside state");
        let seeded = SyncLocalStore::new(&outside_state);
        let _ = seeded
            .write_baseline_blob(b"keep-outside-blob")
            .expect("seed outside blob");

        let linked_root = base.join("app-data");
        fs::create_dir_all(&linked_root).expect("create app-data");
        symlink(&outside, linked_root.join("vaults")).expect("symlink vaults dir");

        let linked_store = SyncLocalStore::new(&linked_root.join("vaults").join("8pQr2mK4nV"));
        assert!(
            matches!(
                linked_store.load_baseline_state(),
                Err(SyncError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "load_baseline_state must reject symlinked vaults/ parent"
        );
        assert!(
            matches!(
                linked_store.purge_all_files(),
                Err(SyncError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "purge_all_files must reject symlinked vaults/ parent"
        );
        assert!(
            outside_state.join("sync").join("blobs").is_dir(),
            "outside sync blobs must stay untouched"
        );

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn compact_baseline_50000_entries_fit_well_within_limit_and_round_trip() {
        let synced_at = utc("2026-06-01T10:00:00Z");
        let modified = utc("2026-06-01T09:30:00Z");
        let digest =
            Revision::from_bytes(b"NOM 1.0.0\n\ndocument 1aBcDeFgHi 2026-06-01T09:30:00Z {\n}\n");
        let mut entries = BTreeMap::new();
        for index in 0..MAX_SYNC_BASELINE_ENTRIES {
            let folder = index / 1_000;
            let relative_path = format!("Notes/F{folder:02}/Doc{index:05}.nom");
            let entity_id = format!("id{index:08}");
            let remote_etag = RemoteEtag::new(format!("\"e{index:05}\"")).expect("etag");
            entries.insert(
                relative_path.clone(),
                PersistentBaselineEntry {
                    byte_size: 512 + u64::try_from(index % 4_096).expect("u64"),
                    entity_id: Some(entity_id),
                    entity_modified: Some(modified),
                    max_block_modified: Some(modified),
                    previous_remote_etags: Vec::new(),
                    relative_path,
                    remote_etag,
                    resolved_remote_path: None,
                    source_digest: digest.clone(),
                    sync_generation: 7,
                    synced_at,
                },
            );
        }
        let state = PersistentBaselineState {
            entries,
            last_sync_generation: 7,
            last_synced_at: Some(synced_at),
        };

        let serialized = serialize_baseline_state(&state).expect("serialize 50k baseline entries");
        assert!(
            serialized.len() < MAX_SYNC_BASELINE_FILE_BYTES,
            "50k compact baseline ({} bytes) must fit well under {} bytes",
            serialized.len(),
            MAX_SYNC_BASELINE_FILE_BYTES
        );
        assert!(
            !serialized.contains("\"relative_path\""),
            "compact baseline must omit redundant relative_path matching map key"
        );
        assert!(
            !serialized.contains('\n'),
            "compact baseline must omit pretty-print indentation newlines"
        );

        let reloaded = deserialize_baseline_state(serialized.as_bytes())
            .expect("round-trip 50k compact baseline");
        assert_eq!(reloaded.entries.len(), MAX_SYNC_BASELINE_ENTRIES);
        assert_eq!(reloaded.last_sync_generation, 7);
        assert_eq!(reloaded.last_synced_at, Some(synced_at));
        assert_eq!(reloaded, state);
    }

    #[test]
    fn legacy_pretty_printed_baseline_and_conflicts_manifests_deserialize_cleanly() {
        let vault_root = unique_temp_vault("legacy-pretty-read");
        let store = SyncLocalStore::new(&vault_root);
        store
            .ensure_sync_directories()
            .expect("create sync directories");

        let digest = Revision::from_bytes(b"legacy-doc-bytes");
        let legacy_baseline = format!(
            concat!(
                "{{\n",
                "  \"schema_version\": 1,\n",
                "  \"last_sync_generation\": 12,\n",
                "  \"last_synced_at\": \"2026-06-01T10:00:00Z\",\n",
                "  \"entries\": {{\n",
                "    \"Notes/Legacy.nom\": {{\n",
                "      \"byte_size\": 16,\n",
                "      \"entity_id\": \"1aBcDeFgHi\",\n",
                "      \"entity_modified\": \"2026-06-01T09:00:00Z\",\n",
                "      \"max_block_modified\": \"2026-06-01T09:15:00Z\",\n",
                "      \"previous_remote_etags\": [\"\\\"e0\\\"\"],\n",
                "      \"relative_path\": \"Notes/Legacy.nom\",\n",
                "      \"remote_etag\": \"\\\"e1\\\"\",\n",
                "      \"resolved_remote_path\": null,\n",
                "      \"source_digest\": \"{digest}\",\n",
                "      \"sync_generation\": 11,\n",
                "      \"synced_at\": \"2026-06-01T09:30:00Z\"\n",
                "    }},\n",
                "    \"Assets/Plain.bin\": {{\n",
                "      \"byte_size\": 8,\n",
                "      \"entity_id\": null,\n",
                "      \"entity_modified\": null,\n",
                "      \"max_block_modified\": null,\n",
                "      \"previous_remote_etags\": [],\n",
                "      \"relative_path\": \"Assets/Plain.bin\",\n",
                "      \"remote_etag\": \"\\\"b1\\\"\",\n",
                "      \"source_digest\": \"{digest}\",\n",
                "      \"sync_generation\": 12,\n",
                "      \"synced_at\": \"2026-06-01T10:00:00Z\"\n",
                "    }}\n",
                "  }}\n",
                "}}\n"
            ),
            digest = digest.as_str()
        );
        fs::write(&store.baseline_path, legacy_baseline).expect("write legacy baseline");

        let loaded_baseline = store
            .load_baseline_state()
            .expect("load legacy pretty-printed baseline");
        assert_eq!(loaded_baseline.last_sync_generation, 12);
        assert_eq!(
            loaded_baseline.last_synced_at,
            Some(utc("2026-06-01T10:00:00Z"))
        );
        let legacy_nom = &loaded_baseline.entries["Notes/Legacy.nom"];
        assert_eq!(legacy_nom.entity_id.as_deref(), Some("1aBcDeFgHi"));
        assert_eq!(
            legacy_nom.entity_modified,
            Some(utc("2026-06-01T09:00:00Z"))
        );
        assert_eq!(
            legacy_nom.max_block_modified,
            Some(utc("2026-06-01T09:15:00Z"))
        );
        assert_eq!(legacy_nom.previous_remote_etags, vec!["\"e0\"".to_owned()]);
        assert_eq!(legacy_nom.sync_generation, 11);
        assert_eq!(legacy_nom.synced_at, utc("2026-06-01T09:30:00Z"));
        let legacy_bin = &loaded_baseline.entries["Assets/Plain.bin"];
        assert_eq!(legacy_bin.entity_id, None);
        assert_eq!(legacy_bin.previous_remote_etags, Vec::<String>::new());

        let legacy_conflicts = format!(
            concat!(
                "{{\n",
                "  \"schema_version\": 1,\n",
                "  \"conflicts\": [\n",
                "    {{\n",
                "      \"base_excerpt\": null,\n",
                "      \"base_revision\": \"{digest}\",\n",
                "      \"block_ids\": [],\n",
                "      \"conflict_copy_path\": null,\n",
                "      \"conflict_id\": \"sc-0123456789abcdef\",\n",
                "      \"detected_at\": \"2026-06-01T12:00:00Z\",\n",
                "      \"detail\": \"Legacy conflict record.\",\n",
                "      \"entity_id\": null,\n",
                "      \"handler_id\": \"nom-sync-1.0.0\",\n",
                "      \"kind\": \"deletion_conflict\",\n",
                "      \"local_excerpt\": null,\n",
                "      \"local_path\": null,\n",
                "      \"local_revision\": null,\n",
                "      \"relative_path\": \"Notes/Legacy.nom\",\n",
                "      \"remote_etag\": \"\\\"e2\\\"\",\n",
                "      \"remote_excerpt\": null,\n",
                "      \"remote_path\": null,\n",
                "      \"remote_revision\": null\n",
                "    }}\n",
                "  ]\n",
                "}}\n"
            ),
            digest = digest.as_str()
        );
        fs::write(&store.conflicts_path, legacy_conflicts).expect("write legacy conflicts");
        let loaded_conflicts = store
            .load_conflict_map()
            .expect("load legacy pretty-printed conflicts");
        assert_eq!(loaded_conflicts.len(), 1);
        let report = &loaded_conflicts["sc-0123456789abcdef"];
        assert_eq!(report.relative_path, "Notes/Legacy.nom");
        assert_eq!(report.kind, ConflictKind::DeletionConflict);
        assert_eq!(report.base_revision.as_deref(), Some(digest.as_str()));
        assert_eq!(report.block_ids.len(), 0);

        // Re-save conflicts in compact form and confirm None/empty fields are omitted.
        store
            .save_conflict_map_without_gc(&loaded_conflicts)
            .expect("save compact conflicts");
        let compact_conflicts_raw =
            fs::read_to_string(&store.conflicts_path).expect("read compact conflicts");
        assert!(!compact_conflicts_raw.contains("\"base_excerpt\""));
        assert!(!compact_conflicts_raw.contains("\"block_ids\""));
        assert!(!compact_conflicts_raw.contains('\n'));
        assert_eq!(
            store.load_conflict_map().expect("reload compact conflicts"),
            loaded_conflicts
        );

        let _ = fs::remove_dir_all(&vault_root);
    }
}
