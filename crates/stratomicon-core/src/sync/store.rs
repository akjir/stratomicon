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

use serde_json::{Map as JsonMap, Value as JsonValue};
use stratomicon_library::nom_base::model::MAX_BLOCKS_PER_FILE;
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
use crate::sync::conflict::{ConflictKind, SyncConflictReport, SyncStatusSnapshot};
use crate::sync::error::SyncError;
use crate::sync::remote::{validate_remote_path, RemoteEtag};
use crate::sync::resolution::is_valid_conflict_id;

/// Current JSON schema version written into `baseline.json` and `conflicts.json`.
pub const SYNC_STORE_SCHEMA_VERSION: u64 = 1;

/// Maximum number of prior remote `ETag`s retained per baseline entry for rollback detection.
pub const MAX_PREVIOUS_REMOTE_ETAGS: usize = 16;

/// Maximum persisted baseline manifest size (`8 MiB`).
pub const MAX_SYNC_BASELINE_FILE_BYTES: usize = 8 * 1024 * 1024;

/// Maximum persisted baseline blob size (`50 MiB`).
pub const MAX_SYNC_BASELINE_BLOB_BYTES: usize = 50 * 1024 * 1024;

/// Maximum number of baseline entries stored per vault.
pub const MAX_SYNC_BASELINE_ENTRIES: usize = 50_000;

/// Maximum persisted conflicts manifest size (`4 MiB`).
pub const MAX_SYNC_CONFLICT_FILE_BYTES: usize = 4 * 1024 * 1024;

/// Maximum number of unresolved conflicts retained per vault.
pub const MAX_STORED_SYNC_CONFLICTS: usize = 4_096;

/// Maximum number of affected `<block_id>` entries permitted in one persisted conflict record.
pub const MAX_SYNC_CONFLICT_BLOCK_IDS: usize = MAX_BLOCKS_PER_FILE;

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

/// Last cleanly synchronized baseline record persisted for one tracked vault path.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PersistentBaselineEntry {
    /// Exact byte size of baseline content `B`.
    pub byte_size: u64,
    /// Stable 10-character Base62 `<entity_id>` for Layer-1-valid `.nom` files.
    pub entity_id: Option<String>,
    /// Last synced Entity `<modified_utc>` timestamp for `.nom` files.
    pub entity_modified: Option<NomUtcTimestamp>,
    /// Highest synced Top-Level Block or Entity `<modified_utc>` timestamp for `.nom` files.
    pub max_block_modified: Option<NomUtcTimestamp>,
    /// Bounded ring of previously observed remote strong `ETag`s for backup-rollback detection.
    pub previous_remote_etags: Vec<String>,
    /// Normalized vault-relative forward-slash path.
    pub relative_path: String,
    /// Most recently confirmed strong remote `ETag`.
    pub remote_etag: RemoteEtag,
    /// Optional resolved remote path when a divergent move resolution kept this entry anchored at
    /// `relative_path` because another entity still owned the remote path in `baseline.entries`.
    pub resolved_remote_path: Option<String>,
    /// Canonical `sha256:<64-lowercase-hex>` digest of baseline bytes `B`.
    pub source_digest: Revision,
    /// Remote vault sync generation observed when this baseline entry was confirmed.
    pub sync_generation: u64,
    /// Device UTC timestamp when this baseline entry was confirmed.
    pub synced_at: NomUtcTimestamp,
}

impl PersistentBaselineEntry {
    /// Returns the effective remote vault path tracked by this baseline entry (`resolved_remote_path`
    /// when anchored, otherwise `base_path`).
    #[must_use]
    pub fn effective_remote_path<'a>(&'a self, base_path: &'a str) -> &'a str {
        self.resolved_remote_path.as_deref().unwrap_or(base_path)
    }

    /// Returns `true` when `etag` matches a previously superseded remote `ETag` (rollback signal).
    #[must_use]
    pub fn has_prior_etag(&self, etag: &RemoteEtag) -> bool {
        self.previous_remote_etags
            .iter()
            .any(|previous| previous == etag.as_str())
    }

    /// Preserves prior `ETag` history from `previous_entry` when advancing to a newer `remote_etag`.
    pub fn inherit_prior_etags(&mut self, previous_entry: &Self) {
        let mut history = previous_entry.previous_remote_etags.clone();
        if previous_entry.remote_etag != self.remote_etag
            && !history
                .iter()
                .any(|item| item == previous_entry.remote_etag.as_str())
        {
            history.push(previous_entry.remote_etag.as_str().to_owned());
        }
        history.retain(|item| item != self.remote_etag.as_str());
        if history.len() > MAX_PREVIOUS_REMOTE_ETAGS {
            let drain_count = history.len().saturating_sub(MAX_PREVIOUS_REMOTE_ETAGS);
            history.drain(0..drain_count);
        }
        self.previous_remote_etags = history;
    }
}

/// Complete vault-local baseline manifest persisted in `<state_dir>/sync/baseline.json`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct PersistentBaselineState {
    /// Tracked baseline entries keyed by normalized vault-relative path.
    pub entries: BTreeMap<String, PersistentBaselineEntry>,
    /// Highest observed monotonic remote sync generation watermark.
    pub last_sync_generation: u64,
    /// Device UTC timestamp of the most recently persisted synchronization cycle.
    pub last_synced_at: Option<NomUtcTimestamp>,
}

impl PersistentBaselineState {
    /// Finds a baseline entry whose `.nom` `<entity_id>` equals `entity_id`.
    #[must_use]
    pub fn find_by_entity_id(&self, entity_id: &str) -> Option<&PersistentBaselineEntry> {
        self.entries
            .values()
            .find(|entry| entry.entity_id.as_deref() == Some(entity_id))
    }

    /// Advances `last_sync_generation` monotonically when `observed` exceeds the recorded value.
    pub fn record_sync_generation(&mut self, observed: u64) {
        if observed > self.last_sync_generation {
            self.last_sync_generation = observed;
        }
    }
}

/// Encapsulated on-disk local synchronization store bound to `<state_dir>/sync/`.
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
        let parsed: JsonValue =
            serde_json::from_slice(&bytes).map_err(|error| SyncError::InvalidStoreData {
                detail: format!("baseline.json parse failed: {error}"),
            })?;
        baseline_state_from_json(&parsed)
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
        let parsed: JsonValue =
            serde_json::from_slice(&bytes).map_err(|error| SyncError::InvalidStoreData {
                detail: format!("conflicts.json parse failed: {error}"),
            })?;
        conflicts_map_from_json(&parsed)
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
        let json_value = baseline_state_to_json(state);
        let serialized = serde_json::to_string_pretty(&json_value).map_err(|error| {
            SyncError::InvalidStoreData {
                detail: format!("baseline.json serialization failed: {error}"),
            }
        })?;
        if serialized.len() > MAX_SYNC_BASELINE_FILE_BYTES {
            return Err(SyncError::StoreLimitExceeded {
                limit: MAX_SYNC_BASELINE_FILE_BYTES,
                target: BASELINE_FILE_NAME.to_owned(),
            });
        }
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
        let json_value = conflicts_map_to_json(conflicts);
        let serialized = serde_json::to_string_pretty(&json_value).map_err(|error| {
            SyncError::InvalidStoreData {
                detail: format!("conflicts.json serialization failed: {error}"),
            }
        })?;
        if serialized.len() > MAX_SYNC_CONFLICT_FILE_BYTES {
            return Err(SyncError::StoreLimitExceeded {
                limit: MAX_SYNC_CONFLICT_FILE_BYTES,
                target: CONFLICTS_FILE_NAME.to_owned(),
            });
        }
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
    fn gc_unreferenced_blobs(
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

/// Serializes [`PersistentBaselineState`] into deterministic JSON schema v1.
fn baseline_state_to_json(state: &PersistentBaselineState) -> JsonValue {
    let mut root = JsonMap::new();
    root.insert(
        "schema_version".to_owned(),
        JsonValue::from(SYNC_STORE_SCHEMA_VERSION),
    );
    root.insert(
        "last_sync_generation".to_owned(),
        JsonValue::from(state.last_sync_generation),
    );
    root.insert(
        "last_synced_at".to_owned(),
        match state.last_synced_at {
            Some(timestamp) => JsonValue::String(timestamp.to_string()),
            None => JsonValue::Null,
        },
    );
    let mut entries_map = JsonMap::new();
    for (path, entry) in &state.entries {
        entries_map.insert(path.clone(), baseline_entry_to_json(entry));
    }
    root.insert("entries".to_owned(), JsonValue::Object(entries_map));
    JsonValue::Object(root)
}

/// Serializes one [`PersistentBaselineEntry`] into JSON.
fn baseline_entry_to_json(entry: &PersistentBaselineEntry) -> JsonValue {
    let mut object = JsonMap::new();
    object.insert("byte_size".to_owned(), JsonValue::from(entry.byte_size));
    object.insert(
        "entity_id".to_owned(),
        optional_string_to_json(entry.entity_id.as_deref()),
    );
    object.insert(
        "entity_modified".to_owned(),
        optional_timestamp_to_json(entry.entity_modified),
    );
    object.insert(
        "max_block_modified".to_owned(),
        optional_timestamp_to_json(entry.max_block_modified),
    );
    object.insert(
        "previous_remote_etags".to_owned(),
        JsonValue::Array(
            entry
                .previous_remote_etags
                .iter()
                .cloned()
                .map(JsonValue::String)
                .collect(),
        ),
    );
    object.insert(
        "relative_path".to_owned(),
        JsonValue::String(entry.relative_path.clone()),
    );
    object.insert(
        "remote_etag".to_owned(),
        JsonValue::String(entry.remote_etag.as_str().to_owned()),
    );
    if let Some(resolved_remote_path) = entry.resolved_remote_path.as_deref() {
        object.insert(
            "resolved_remote_path".to_owned(),
            JsonValue::String(resolved_remote_path.to_owned()),
        );
    }
    object.insert(
        "source_digest".to_owned(),
        JsonValue::String(entry.source_digest.as_str().to_owned()),
    );
    object.insert(
        "sync_generation".to_owned(),
        JsonValue::from(entry.sync_generation),
    );
    object.insert(
        "synced_at".to_owned(),
        JsonValue::String(entry.synced_at.to_string()),
    );
    JsonValue::Object(object)
}

/// Deserializes and validates [`PersistentBaselineState`] from `baseline.json`.
fn baseline_state_from_json(value: &JsonValue) -> Result<PersistentBaselineState, SyncError> {
    let root = value
        .as_object()
        .ok_or_else(|| SyncError::InvalidStoreData {
            detail: "baseline.json root must be a JSON object.".to_owned(),
        })?;
    let schema_version = root
        .get("schema_version")
        .and_then(JsonValue::as_u64)
        .ok_or_else(|| SyncError::InvalidStoreData {
            detail: "baseline.json missing schema_version.".to_owned(),
        })?;
    if schema_version != SYNC_STORE_SCHEMA_VERSION {
        return Err(SyncError::InvalidStoreData {
            detail: format!("Unsupported baseline.json schema_version {schema_version}."),
        });
    }
    let last_sync_generation = root
        .get("last_sync_generation")
        .and_then(JsonValue::as_u64)
        .unwrap_or(0);
    let last_synced_at = parse_optional_timestamp(root.get("last_synced_at"))?;
    let entries_obj = root
        .get("entries")
        .and_then(JsonValue::as_object)
        .ok_or_else(|| SyncError::InvalidStoreData {
            detail: "baseline.json entries must be a JSON object.".to_owned(),
        })?;
    if entries_obj.len() > MAX_SYNC_BASELINE_ENTRIES {
        return Err(SyncError::StoreLimitExceeded {
            limit: MAX_SYNC_BASELINE_ENTRIES,
            target: BASELINE_FILE_NAME.to_owned(),
        });
    }
    let mut entries = BTreeMap::new();
    for (key, entry_val) in entries_obj {
        let entry = baseline_entry_from_json(key, entry_val)?;
        entries.insert(entry.relative_path.clone(), entry);
    }
    Ok(PersistentBaselineState {
        entries,
        last_sync_generation,
        last_synced_at,
    })
}

/// Deserializes one [`PersistentBaselineEntry`] from JSON.
fn baseline_entry_from_json(
    key: &str,
    value: &JsonValue,
) -> Result<PersistentBaselineEntry, SyncError> {
    let object = value
        .as_object()
        .ok_or_else(|| SyncError::InvalidStoreData {
            detail: format!("Baseline entry '{key}' must be a JSON object."),
        })?;
    let byte_size = object
        .get("byte_size")
        .and_then(JsonValue::as_u64)
        .ok_or_else(|| SyncError::InvalidStoreData {
            detail: format!("Baseline entry '{key}' missing byte_size."),
        })?;
    let relative_path_raw = match object.get("relative_path") {
        None => key,
        Some(JsonValue::String(text)) => text.as_str(),
        Some(_) => {
            return Err(SyncError::InvalidStoreData {
                detail: format!("Baseline entry '{key}' has non-string relative_path."),
            });
        }
    };
    let relative_path =
        validate_remote_path(relative_path_raw).map_err(|_| SyncError::InvalidStoreData {
            detail: format!("Baseline entry '{key}' has invalid relative_path."),
        })?;
    if key != relative_path {
        return Err(SyncError::InvalidStoreData {
            detail: format!(
                "Baseline entry key '{key}' does not match relative_path '{relative_path}'."
            ),
        });
    }
    let remote_etag_raw = object
        .get("remote_etag")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| SyncError::InvalidStoreData {
            detail: format!("Baseline entry '{key}' missing remote_etag."),
        })?;
    let remote_etag =
        RemoteEtag::new(remote_etag_raw).ok_or_else(|| SyncError::InvalidStoreData {
            detail: format!("Baseline entry '{key}' has invalid remote_etag."),
        })?;
    let source_digest_raw = object
        .get("source_digest")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| SyncError::InvalidStoreData {
            detail: format!("Baseline entry '{key}' missing source_digest."),
        })?;
    let source_digest =
        Revision::parse(source_digest_raw).map_err(|_| SyncError::InvalidStoreData {
            detail: format!("Baseline entry '{key}' has invalid source_digest."),
        })?;
    let synced_at_raw = object
        .get("synced_at")
        .and_then(JsonValue::as_str)
        .ok_or_else(|| SyncError::InvalidStoreData {
            detail: format!("Baseline entry '{key}' missing synced_at."),
        })?;
    let synced_at = NomUtcTimestamp::parse_strict(synced_at_raw).ok_or_else(|| {
        SyncError::InvalidStoreData {
            detail: format!("Baseline entry '{key}' has invalid synced_at timestamp."),
        }
    })?;
    let sync_generation = object
        .get("sync_generation")
        .and_then(JsonValue::as_u64)
        .unwrap_or(0);
    let entity_id = parse_optional_string(object.get("entity_id"))?;
    let entity_modified = parse_optional_timestamp(object.get("entity_modified"))?;
    let max_block_modified = parse_optional_timestamp(object.get("max_block_modified"))?;
    let resolved_remote_path =
        parse_optional_validated_path(object.get("resolved_remote_path"), "resolved_remote_path")?;
    let mut previous_remote_etags = Vec::new();
    match object.get("previous_remote_etags") {
        None | Some(JsonValue::Null) => {}
        Some(JsonValue::Array(array)) => {
            for item in array.iter().take(MAX_PREVIOUS_REMOTE_ETAGS) {
                let text = item.as_str().ok_or_else(|| SyncError::InvalidStoreData {
                    detail: format!(
                        "Baseline entry '{key}' has non-string previous_remote_etags item."
                    ),
                })?;
                let validated =
                    RemoteEtag::new(text).ok_or_else(|| SyncError::InvalidStoreData {
                        detail: format!(
                            "Baseline entry '{key}' has invalid previous_remote_etags entry."
                        ),
                    })?;
                previous_remote_etags.push(validated.as_str().to_owned());
            }
        }
        Some(_) => {
            return Err(SyncError::InvalidStoreData {
                detail: format!("Baseline entry '{key}' previous_remote_etags must be an array."),
            });
        }
    }
    Ok(PersistentBaselineEntry {
        byte_size,
        entity_id,
        entity_modified,
        max_block_modified,
        previous_remote_etags,
        relative_path,
        remote_etag,
        resolved_remote_path,
        source_digest,
        sync_generation,
        synced_at,
    })
}

/// Serializes the unresolved conflict map into `conflicts.json` schema v1.
fn conflicts_map_to_json(conflicts: &BTreeMap<String, SyncConflictReport>) -> JsonValue {
    let mut root = JsonMap::new();
    root.insert(
        "schema_version".to_owned(),
        JsonValue::from(SYNC_STORE_SCHEMA_VERSION),
    );
    let mut list = Vec::with_capacity(conflicts.len());
    for report in conflicts.values() {
        list.push(conflict_report_to_json(report));
    }
    root.insert("conflicts".to_owned(), JsonValue::Array(list));
    JsonValue::Object(root)
}

/// Serializes one [`SyncConflictReport`] into JSON.
fn conflict_report_to_json(report: &SyncConflictReport) -> JsonValue {
    let mut object = JsonMap::new();
    object.insert(
        "base_excerpt".to_owned(),
        optional_string_to_json(report.base_excerpt.as_deref()),
    );
    object.insert(
        "base_revision".to_owned(),
        optional_string_to_json(report.base_revision.as_deref()),
    );
    object.insert(
        "block_ids".to_owned(),
        JsonValue::Array(
            report
                .block_ids
                .iter()
                .cloned()
                .map(JsonValue::String)
                .collect(),
        ),
    );
    object.insert(
        "conflict_copy_path".to_owned(),
        optional_string_to_json(report.conflict_copy_path.as_deref()),
    );
    object.insert(
        "conflict_id".to_owned(),
        JsonValue::String(report.conflict_id.clone()),
    );
    object.insert(
        "detected_at".to_owned(),
        JsonValue::String(report.detected_at.to_string()),
    );
    object.insert(
        "detail".to_owned(),
        JsonValue::String(report.detail.clone()),
    );
    object.insert(
        "entity_id".to_owned(),
        optional_string_to_json(report.entity_id.as_deref()),
    );
    object.insert(
        "handler_id".to_owned(),
        JsonValue::String(report.handler_id.clone()),
    );
    object.insert(
        "kind".to_owned(),
        JsonValue::String(report.kind.as_str().to_owned()),
    );
    object.insert(
        "local_excerpt".to_owned(),
        optional_string_to_json(report.local_excerpt.as_deref()),
    );
    object.insert(
        "local_path".to_owned(),
        optional_string_to_json(report.local_path.as_deref()),
    );
    object.insert(
        "local_revision".to_owned(),
        optional_string_to_json(report.local_revision.as_deref()),
    );
    object.insert(
        "relative_path".to_owned(),
        JsonValue::String(report.relative_path.clone()),
    );
    object.insert(
        "remote_etag".to_owned(),
        optional_string_to_json(report.remote_etag.as_deref()),
    );
    object.insert(
        "remote_excerpt".to_owned(),
        optional_string_to_json(report.remote_excerpt.as_deref()),
    );
    object.insert(
        "remote_path".to_owned(),
        optional_string_to_json(report.remote_path.as_deref()),
    );
    object.insert(
        "remote_revision".to_owned(),
        optional_string_to_json(report.remote_revision.as_deref()),
    );
    JsonValue::Object(object)
}

/// Deserializes `conflicts.json` into a validated map keyed by `conflict_id`.
fn conflicts_map_from_json(
    value: &JsonValue,
) -> Result<BTreeMap<String, SyncConflictReport>, SyncError> {
    let root = value
        .as_object()
        .ok_or_else(|| SyncError::InvalidStoreData {
            detail: "conflicts.json root must be a JSON object.".to_owned(),
        })?;
    let schema_version = root
        .get("schema_version")
        .and_then(JsonValue::as_u64)
        .ok_or_else(|| SyncError::InvalidStoreData {
            detail: "conflicts.json missing schema_version.".to_owned(),
        })?;
    if schema_version != SYNC_STORE_SCHEMA_VERSION {
        return Err(SyncError::InvalidStoreData {
            detail: format!("Unsupported conflicts.json schema_version {schema_version}."),
        });
    }
    let array = root
        .get("conflicts")
        .and_then(JsonValue::as_array)
        .ok_or_else(|| SyncError::InvalidStoreData {
            detail: "conflicts.json conflicts field must be an array.".to_owned(),
        })?;
    if array.len() > MAX_STORED_SYNC_CONFLICTS {
        return Err(SyncError::StoreLimitExceeded {
            limit: MAX_STORED_SYNC_CONFLICTS,
            target: CONFLICTS_FILE_NAME.to_owned(),
        });
    }
    let mut map = BTreeMap::new();
    for item in array {
        let report = conflict_report_from_json(item)?;
        map.insert(report.conflict_id.clone(), report);
    }
    Ok(map)
}

/// Deserializes one [`SyncConflictReport`] from JSON.
fn conflict_report_from_json(value: &JsonValue) -> Result<SyncConflictReport, SyncError> {
    let object = value
        .as_object()
        .ok_or_else(|| SyncError::InvalidStoreData {
            detail: "Conflict entry must be a JSON object.".to_owned(),
        })?;
    let conflict_id = required_string_field(object, "conflict_id")?;
    if !is_valid_conflict_id(&conflict_id) {
        return Err(SyncError::InvalidStoreData {
            detail: "Conflict entry has invalid conflict_id.".to_owned(),
        });
    }
    let detail = required_string_field(object, "detail")?;
    let handler_id = required_string_field(object, "handler_id")?;
    let kind_raw = required_string_field(object, "kind")?;
    let kind =
        ConflictKind::from_str_name(&kind_raw).ok_or_else(|| SyncError::InvalidStoreData {
            detail: format!("Unknown conflict kind '{kind_raw}'."),
        })?;
    let relative_path_raw = required_string_field(object, "relative_path")?;
    let relative_path =
        validate_remote_path(&relative_path_raw).map_err(|_| SyncError::InvalidStoreData {
            detail: "Conflict entry has invalid relative_path.".to_owned(),
        })?;
    let detected_at_raw = required_string_field(object, "detected_at")?;
    let detected_at = NomUtcTimestamp::parse_strict(&detected_at_raw).ok_or_else(|| {
        SyncError::InvalidStoreData {
            detail: "Conflict detected_at timestamp is invalid.".to_owned(),
        }
    })?;
    let mut block_ids = Vec::new();
    match object.get("block_ids") {
        None | Some(JsonValue::Null) => {}
        Some(JsonValue::Array(array)) => {
            if array.len() > MAX_SYNC_CONFLICT_BLOCK_IDS {
                return Err(SyncError::StoreLimitExceeded {
                    limit: MAX_SYNC_CONFLICT_BLOCK_IDS,
                    target: CONFLICTS_FILE_NAME.to_owned(),
                });
            }
            block_ids.reserve(array.len());
            for item in array {
                let text = item.as_str().ok_or_else(|| SyncError::InvalidStoreData {
                    detail: "Conflict block_ids must contain only strings.".to_owned(),
                })?;
                block_ids.push(text.to_owned());
            }
        }
        Some(_) => {
            return Err(SyncError::InvalidStoreData {
                detail: "Conflict block_ids must be an array.".to_owned(),
            });
        }
    }
    let base_revision =
        parse_optional_validated_revision(object.get("base_revision"), "base_revision")?;
    let conflict_copy_path =
        parse_optional_validated_path(object.get("conflict_copy_path"), "conflict_copy_path")?;
    let local_path = parse_optional_validated_path(object.get("local_path"), "local_path")?;
    let local_revision =
        parse_optional_validated_revision(object.get("local_revision"), "local_revision")?;
    let remote_etag = parse_optional_validated_etag(object.get("remote_etag"))?;
    let remote_path = parse_optional_validated_path(object.get("remote_path"), "remote_path")?;
    let remote_revision =
        parse_optional_validated_revision(object.get("remote_revision"), "remote_revision")?;
    Ok(SyncConflictReport {
        base_excerpt: parse_optional_string(object.get("base_excerpt"))?,
        base_revision,
        block_ids,
        conflict_copy_path,
        conflict_id,
        detected_at,
        detail,
        entity_id: parse_optional_string(object.get("entity_id"))?,
        handler_id,
        kind,
        local_excerpt: parse_optional_string(object.get("local_excerpt"))?,
        local_path,
        local_revision,
        relative_path,
        remote_etag,
        remote_excerpt: parse_optional_string(object.get("remote_excerpt"))?,
        remote_path,
        remote_revision,
    })
}

/// Extracts the 64-character lowercase SHA-256 hex digest from a canonical `sha256:<hex>` revision.
fn extract_revision_hex(revision: &str) -> Option<&str> {
    let hex = revision.strip_prefix(CONTENT_REVISION_PREFIX)?;
    is_valid_sha256_hex(hex).then_some(hex)
}

/// Converts an optional string into `JsonValue::String` or `JsonValue::Null`.
fn optional_string_to_json(value: Option<&str>) -> JsonValue {
    match value {
        Some(text) => JsonValue::String(text.to_owned()),
        None => JsonValue::Null,
    }
}

/// Converts an optional [`NomUtcTimestamp`] into ISO-8601 UTC JSON string or `JsonValue::Null`.
fn optional_timestamp_to_json(value: Option<NomUtcTimestamp>) -> JsonValue {
    match value {
        Some(timestamp) => JsonValue::String(timestamp.to_string()),
        None => JsonValue::Null,
    }
}

/// Parses an optional JSON string field (`Null` or absent yields `None`).
fn parse_optional_string(value: Option<&JsonValue>) -> Result<Option<String>, SyncError> {
    match value {
        None | Some(JsonValue::Null) => Ok(None),
        Some(JsonValue::String(text)) => Ok(Some(text.clone())),
        Some(_) => Err(SyncError::InvalidStoreData {
            detail: "Expected JSON string or null field.".to_owned(),
        }),
    }
}

/// Parses an optional JSON ISO-8601 UTC timestamp field.
fn parse_optional_timestamp(
    value: Option<&JsonValue>,
) -> Result<Option<NomUtcTimestamp>, SyncError> {
    match parse_optional_string(value)? {
        None => Ok(None),
        Some(text) => {
            let parsed = NomUtcTimestamp::parse_strict(&text).ok_or_else(|| {
                SyncError::InvalidStoreData {
                    detail: format!("Invalid UTC timestamp '{text}' in sync store."),
                }
            })?;
            Ok(Some(parsed))
        }
    }
}

/// Parses an optional strong remote `ETag` JSON field, rejecting control bytes and non-ASCII.
fn parse_optional_validated_etag(value: Option<&JsonValue>) -> Result<Option<String>, SyncError> {
    match parse_optional_string(value)? {
        None => Ok(None),
        Some(raw) => {
            let validated = RemoteEtag::new(&raw).ok_or_else(|| SyncError::InvalidStoreData {
                detail: "Sync store contains an invalid remote_etag.".to_owned(),
            })?;
            Ok(Some(validated.as_str().to_owned()))
        }
    }
}

/// Parses an optional vault-relative path JSON field, rejecting traversal and unsafe characters.
fn parse_optional_validated_path(
    value: Option<&JsonValue>,
    field: &str,
) -> Result<Option<String>, SyncError> {
    match parse_optional_string(value)? {
        None => Ok(None),
        Some(raw) => {
            let validated =
                validate_remote_path(&raw).map_err(|_| SyncError::InvalidStoreData {
                    detail: format!(
                        "Sync store field '{field}' contains an invalid relative path."
                    ),
                })?;
            Ok(Some(validated))
        }
    }
}

/// Parses an optional canonical `sha256:<64-lowercase-hex>` revision field.
fn parse_optional_validated_revision(
    value: Option<&JsonValue>,
    field: &str,
) -> Result<Option<String>, SyncError> {
    match parse_optional_string(value)? {
        None => Ok(None),
        Some(raw) => {
            let parsed = Revision::parse(&raw).map_err(|_| SyncError::InvalidStoreData {
                detail: format!("Sync store field '{field}' contains an invalid revision."),
            })?;
            Ok(Some(parsed.into_string()))
        }
    }
}

/// Reads a required JSON string field from `object`.
fn required_string_field(
    object: &JsonMap<String, JsonValue>,
    field: &str,
) -> Result<String, SyncError> {
    object
        .get(field)
        .and_then(JsonValue::as_str)
        .map(str::to_owned)
        .ok_or_else(|| SyncError::InvalidStoreData {
            detail: format!("Missing required string field '{field}' in sync store."),
        })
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

    use crate::sync::conflict::SyncConflictBuilder;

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

        // 2. Mismatched JSON object key vs entry relative_path.
        let mismatched_raw =
            valid_raw.replacen("\"Notes/Valid.nom\": {", "\"Notes/Other.nom\": {", 1);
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
}
