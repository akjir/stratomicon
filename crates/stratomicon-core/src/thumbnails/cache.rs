// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Disposable device-local thumbnail disk cache (`vault/` and `system/` partitions), symlink-safe
//! atomic staging writes, LRU disk-quota eviction, singleflight deduplication, and bounded worker
//! concurrency control.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Seek, SeekFrom};
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use stratomicon_library::{
    crc32_ieee, is_valid_sha256_hex, sanitize_single_line_label, SanitizedPng, ThumbnailBucket,
    MAX_THUMBNAIL_BYTES, MAX_THUMBNAIL_OUTPUT_EDGE_PX,
};

use crate::error::CoreError;
use crate::fs_util::{
    ensure_dir_not_symlinked, ensure_non_symlink_directory, is_symlink_or_reparse_point,
    open_regular_file_nofollow, strip_path_prefix_with_case, write_bytes_atomically_no_sync,
};
use crate::logging::{DeferredLogQueue, LogLevel, LogSubsystem};

use super::types::{ThumbnailCacheStats, ThumbnailClearReport, ThumbnailDomain};

/// Minimum age elapsed before a disk cache hit refreshes the file's mtime for true LRU eviction.
const CACHE_HIT_LRU_TOUCH_THRESHOLD: Duration = Duration::from_secs(60);

/// Number of cache writes between forced disk-quota reconciliation walks when below quota.
const EVICTION_RECONCILE_CADENCE: u64 = 64;

/// Maximum sanitized detail bytes retained inside a shared singleflight failure outcome.
const MAX_SINGLEFLIGHT_DETAIL_BYTES: usize = 160;

/// Maximum age permitted for orphaned `.tmp/` staging files before quota eviction sweeps them.
const ORPHAN_STAGING_MAX_AGE: Duration = Duration::from_secs(600);

/// Maximum concurrent thumbnail generation jobs permitted on Android.
#[cfg(target_os = "android")]
const MAX_CONCURRENT_THUMBNAIL_JOBS: usize = 2;

/// Maximum concurrent thumbnail generation jobs permitted on desktop.
#[cfg(not(target_os = "android"))]
const MAX_CONCURRENT_THUMBNAIL_JOBS: usize = 4;

/// Minimum byte length of a valid PNG containing signature, 13-byte `IHDR`, and 0-byte `IEND`.
const MIN_CACHED_PNG_BYTES: usize = 8 + 25 + 12;

/// Leading bytes spanning the 8-byte PNG signature and complete 25-byte `IHDR` chunk.
const PNG_HEADER_LEAD_BYTES: usize = 33;

/// Canonical 12-byte terminating PNG `IEND` chunk (length `0`, type `IEND`, IEEE CRC32).
const PNG_IEND_CHUNK: [u8; 12] = [
    0x00, 0x00, 0x00, 0x00, b'I', b'E', b'N', b'D', 0xAE, 0x42, 0x60, 0x82,
];

/// Canonical 8-byte `IHDR` chunk prefix (length `13`, type `IHDR`).
const PNG_IHDR_PREFIX: [u8; 8] = [0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D', b'R'];

/// Canonical 8-byte PNG file signature.
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

/// Relative subdirectory inside the cache root holding short-lived staging output PNGs.
const STAGING_SUBDIRECTORY: &str = ".tmp";

/// Relative subdirectory inside the cache root holding out-of-vault desktop `system_fs` thumbnails.
const SYSTEM_PARTITION_SUBDIRECTORY: &str = "system";

/// Relative subdirectory inside the cache root holding per-vault thumbnails (`vaults/<vault_id>/`).
const VAULT_PARTITION_SUBDIRECTORY: &str = "vaults";

/// Windows `FILE_FLAG_OPEN_REPARSE_POINT` flag opening reparse points without dereferencing.
#[cfg(windows)]
const WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

/// Windows `FILE_WRITE_ATTRIBUTES` access mask permitting `set_modified` without write data access.
#[cfg(windows)]
const WINDOWS_FILE_WRITE_ATTRIBUTES: u32 = 0x0100;

/// Monotonic sequence counter for collision-free staging filenames.
static STAGING_FILE_SEQ: AtomicU64 = AtomicU64::new(1);

/// Lock-free approximate byte counter paired with an eviction mutex so routine cache writes avoid
/// full-directory LRU scans unless crossing quota or reaching [`EVICTION_RECONCILE_CADENCE`].
pub(crate) struct CacheQuotaTracker {
    approx_bytes: AtomicU64,
    eviction_lock: Mutex<()>,
    #[cfg(test)]
    eviction_walks: AtomicU64,
    initialized: AtomicBool,
    log_queue: Option<DeferredLogQueue>,
    writes_since_reconcile: AtomicU64,
}

impl CacheQuotaTracker {
    /// Creates an uninitialized cache quota tracker that reconciles on its first bounded write.
    #[must_use]
    pub(crate) const fn new() -> Self {
        Self {
            approx_bytes: AtomicU64::new(0),
            eviction_lock: Mutex::new(()),
            #[cfg(test)]
            eviction_walks: AtomicU64::new(0),
            initialized: AtomicBool::new(false),
            log_queue: None,
            writes_since_reconcile: AtomicU64::new(0),
        }
    }

    /// Creates an uninitialized cache quota tracker wired to `log_queue` for eviction diagnostics.
    #[must_use]
    pub(crate) const fn with_log_queue(log_queue: DeferredLogQueue) -> Self {
        Self {
            approx_bytes: AtomicU64::new(0),
            eviction_lock: Mutex::new(()),
            #[cfg(test)]
            eviction_walks: AtomicU64::new(0),
            initialized: AtomicBool::new(false),
            log_queue: Some(log_queue),
            writes_since_reconcile: AtomicU64::new(0),
        }
    }

    /// Reconciles exact disk usage and evicts oldest entries under `eviction_lock` only when
    /// uninitialized, crossing `max_cache_bytes`, or reaching [`EVICTION_RECONCILE_CADENCE`].
    pub(crate) fn maybe_evict_after_write(
        &self,
        cache_root: &Path,
        max_cache_bytes: u64,
        written_bytes: u64,
        protect_path: &Path,
    ) {
        let approx = self
            .approx_bytes
            .fetch_add(written_bytes, Ordering::AcqRel)
            .saturating_add(written_bytes);
        let writes = self
            .writes_since_reconcile
            .fetch_add(1, Ordering::AcqRel)
            .saturating_add(1);
        if max_cache_bytes == 0 {
            return;
        }
        if self.initialized.load(Ordering::Acquire)
            && approx <= max_cache_bytes
            && writes < EVICTION_RECONCILE_CADENCE
        {
            return;
        }

        let _eviction_guard = self
            .eviction_lock
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        for _ in 0..2 {
            let current_approx = self.approx_bytes.load(Ordering::Acquire);
            let current_writes = self.writes_since_reconcile.load(Ordering::Acquire);
            if self.initialized.load(Ordering::Acquire)
                && current_approx <= max_cache_bytes
                && current_writes < EVICTION_RECONCILE_CADENCE
            {
                break;
            }
            let before_walk = self.approx_bytes.load(Ordering::Acquire);
            #[cfg(test)]
            self.eviction_walks.fetch_add(1, Ordering::Relaxed);
            let remaining_bytes = evict_lru_if_over_quota(
                cache_root,
                max_cache_bytes,
                protect_path,
                self.log_queue.as_ref(),
            );
            let after_walk = self.approx_bytes.load(Ordering::Acquire);
            let concurrent_delta = after_walk.saturating_sub(before_walk);
            let next_approx = remaining_bytes.saturating_add(concurrent_delta);
            self.approx_bytes.store(next_approx, Ordering::Release);
            self.writes_since_reconcile.store(0, Ordering::Release);
            self.initialized.store(true, Ordering::Release);
            if next_approx <= max_cache_bytes || concurrent_delta == 0 {
                break;
            }
        }
    }

    /// Marks the cache empty after a full cache clear.
    pub(crate) fn record_clear_all(&self) {
        self.approx_bytes.store(0, Ordering::Release);
        self.writes_since_reconcile.store(0, Ordering::Release);
        self.initialized.store(true, Ordering::Release);
    }

    /// Subtracts `removed_bytes` from the approximate byte counter with saturation at zero.
    pub(crate) fn record_removed_bytes(&self, removed_bytes: u64) {
        if removed_bytes == 0 {
            return;
        }
        let _ = self
            .approx_bytes
            .try_update(Ordering::AcqRel, Ordering::Acquire, |current| {
                Some(current.saturating_sub(removed_bytes))
            });
    }

    /// Resets cached accounting when the configured cache root directory changes.
    pub(crate) fn reset(&self) {
        self.initialized.store(false, Ordering::Release);
        self.approx_bytes.store(0, Ordering::Release);
        self.writes_since_reconcile.store(0, Ordering::Release);
    }

    /// Returns the number of full LRU directory walks executed (unit tests only).
    #[cfg(test)]
    fn eviction_walk_count(&self) -> u64 {
        self.eviction_walks.load(Ordering::Relaxed)
    }
}

/// Validated metadata extracted from a cached PNG thumbnail without reading its full pixel body.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct CachedPngHeader {
    pub(crate) byte_len: u64,
    pub(crate) height: u32,
    pub(crate) width: u32,
}

/// RAII staging file path under `<cache_root>/.tmp/` that deletes itself on drop.
pub(crate) struct StagingFileGuard {
    path: PathBuf,
}

impl StagingFileGuard {
    /// Allocates a unique staging `.png` path inside `<cache_root>/.tmp/` after verifying no symlinks.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when staging directory creation or symlink validation fails.
    pub(crate) fn allocate(cache_root: &Path) -> Result<Self, CoreError> {
        ensure_cache_root_directory(cache_root)?;
        let tmp_dir = cache_root.join(STAGING_SUBDIRECTORY);
        ensure_non_symlink_directory(
            &tmp_dir,
            "thumbnail cache staging directory must not be a symlink",
        )?;
        let sequence = STAGING_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let path = tmp_dir.join(format!("thumb-{pid}-{sequence}.png"));
        Ok(Self { path })
    }

    /// Returns the host-owned staging file path passed to OS thumbnailers.
    #[must_use]
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for StagingFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// Bounded worker concurrency semaphore preventing thumbnail storms from exhausting CPU or RAM.
pub(crate) struct ThumbnailExecutionGate {
    limit: usize,
    state: Mutex<usize>,
    wakeup: Condvar,
}

impl ThumbnailExecutionGate {
    /// Creates a concurrency gate capped at the platform worker ceiling.
    #[must_use]
    pub(crate) const fn new() -> Self {
        Self {
            limit: MAX_CONCURRENT_THUMBNAIL_JOBS,
            state: Mutex::new(0),
            wakeup: Condvar::new(),
        }
    }

    /// Blocks until a worker slot is available and returns an RAII permit that releases on drop.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ThumbnailOsBackendFailed`] if the internal semaphore lock is poisoned.
    pub(crate) fn acquire(&self) -> Result<ExecutionPermit<'_>, CoreError> {
        let mut active = self
            .state
            .lock()
            .map_err(|_| CoreError::ThumbnailOsBackendFailed {
                detail: "thumbnail concurrency gate lock poisoned".into(),
            })?;
        while *active >= self.limit {
            active = self
                .wakeup
                .wait(active)
                .map_err(|_| CoreError::ThumbnailOsBackendFailed {
                    detail: "thumbnail concurrency gate wait failed".into(),
                })?;
        }
        *active += 1;
        Ok(ExecutionPermit { gate: self })
    }
}

/// RAII worker slot permit releasing the slot on drop.
pub(crate) struct ExecutionPermit<'a> {
    gate: &'a ThumbnailExecutionGate,
}

impl Drop for ExecutionPermit<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.gate.state.lock() {
            *active = active.saturating_sub(1);
            self.gate.wakeup.notify_one();
        }
    }
}

/// Coordinates singleflight deduplication so concurrent requests for the same `(cache_key)` run once.
pub(crate) struct SingleflightRegistry {
    inflight: Mutex<HashMap<String, Arc<SingleflightSlot>>>,
}

impl SingleflightRegistry {
    /// Creates an empty singleflight registry.
    #[must_use]
    pub(crate) fn new() -> Self {
        Self {
            inflight: Mutex::new(HashMap::new()),
        }
    }

    /// Claims leadership for `key` or returns a waiter handle for an already running peer job.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ThumbnailOsBackendFailed`] if the registry mutex is poisoned.
    pub(crate) fn enter(&self, key: &str) -> Result<SingleflightRole<'_>, CoreError> {
        let mut map = self
            .inflight
            .lock()
            .map_err(|_| CoreError::ThumbnailOsBackendFailed {
                detail: "thumbnail singleflight lock poisoned".into(),
            })?;
        if let Some(existing) = map.get(key) {
            return Ok(SingleflightRole::Follower(Arc::clone(existing)));
        }
        let slot = Arc::new(SingleflightSlot {
            outcome: Mutex::new(None),
            wakeup: Condvar::new(),
        });
        map.insert(key.to_owned(), Arc::clone(&slot));
        Ok(SingleflightRole::Leader(SingleflightLeaderGuard {
            key: key.to_owned(),
            registry: self,
            slot,
        }))
    }
}

/// Sanitized leader failure snapshot delivered to singleflight followers so concurrent callers
/// fail immediately without re-running backend generation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum SingleflightFailure {
    FileNotFound,
    InvalidRelativeVaultPath,
    Io { detail: String },
    ThumbnailInvalidOutput,
    ThumbnailOsBackendFailed { detail: String },
    ThumbnailOsBackendUnavailable { detail: String },
    ThumbnailProviderFailed { detail: String },
    ThumbnailTimeout,
    ThumbnailTooLarge { length: usize, max_length: usize },
    ThumbnailUnsupportedType,
}

impl SingleflightFailure {
    /// Captures a sanitized, cloneable failure snapshot from `error`.
    #[must_use]
    pub(crate) fn from_core_error(error: &CoreError) -> Self {
        match error {
            CoreError::FileNotFound => Self::FileNotFound,
            CoreError::InvalidRelativeVaultPath => Self::InvalidRelativeVaultPath,
            CoreError::ThumbnailInvalidOutput => Self::ThumbnailInvalidOutput,
            CoreError::ThumbnailOsBackendFailed { detail } => Self::ThumbnailOsBackendFailed {
                detail: sanitize_single_line_label(detail, MAX_SINGLEFLIGHT_DETAIL_BYTES),
            },
            CoreError::ThumbnailOsBackendUnavailable { detail } => {
                Self::ThumbnailOsBackendUnavailable {
                    detail: sanitize_single_line_label(detail, MAX_SINGLEFLIGHT_DETAIL_BYTES),
                }
            }
            CoreError::ThumbnailProviderFailed { detail } => Self::ThumbnailProviderFailed {
                detail: sanitize_single_line_label(detail, MAX_SINGLEFLIGHT_DETAIL_BYTES),
            },
            CoreError::ThumbnailTimeout => Self::ThumbnailTimeout,
            CoreError::ThumbnailTooLarge { length, max_length } => Self::ThumbnailTooLarge {
                length: *length,
                max_length: *max_length,
            },
            CoreError::ThumbnailUnsupportedType => Self::ThumbnailUnsupportedType,
            CoreError::Io(io_error) => Self::Io {
                detail: sanitize_single_line_label(
                    &io_error.to_string(),
                    MAX_SINGLEFLIGHT_DETAIL_BYTES,
                ),
            },
            other => Self::ThumbnailOsBackendFailed {
                detail: sanitize_single_line_label(
                    other.public_message(),
                    MAX_SINGLEFLIGHT_DETAIL_BYTES,
                ),
            },
        }
    }

    /// Reconstructs the corresponding [`CoreError`] for a waiting follower.
    #[must_use]
    pub(crate) fn into_core_error(self) -> CoreError {
        match self {
            Self::FileNotFound => CoreError::FileNotFound,
            Self::InvalidRelativeVaultPath => CoreError::InvalidRelativeVaultPath,
            Self::Io { detail } => CoreError::Io(std::io::Error::other(detail)),
            Self::ThumbnailInvalidOutput => CoreError::ThumbnailInvalidOutput,
            Self::ThumbnailOsBackendFailed { detail } => {
                CoreError::ThumbnailOsBackendFailed { detail }
            }
            Self::ThumbnailOsBackendUnavailable { detail } => {
                CoreError::ThumbnailOsBackendUnavailable { detail }
            }
            Self::ThumbnailProviderFailed { detail } => {
                CoreError::ThumbnailProviderFailed { detail }
            }
            Self::ThumbnailTimeout => CoreError::ThumbnailTimeout,
            Self::ThumbnailTooLarge { length, max_length } => {
                CoreError::ThumbnailTooLarge { length, max_length }
            }
            Self::ThumbnailUnsupportedType => CoreError::ThumbnailUnsupportedType,
        }
    }

    /// Fallback failure emitted if a singleflight leader drops without recording an outcome.
    #[must_use]
    fn leader_aborted() -> Self {
        Self::ThumbnailOsBackendFailed {
            detail: "thumbnail singleflight leader aborted unexpectedly".into(),
        }
    }
}

/// Shared leader completion state delivered to concurrent singleflight followers.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum SingleflightOutcome {
    /// Leader wrote a sanitized PNG to disk cache; followers can read directly from disk.
    Cached,
    /// Leader failed with a sanitized error that followers return immediately without re-running.
    Failed(SingleflightFailure),
    /// Leader confirmed the file type has no thumbnail provider; followers avoid redundant spawns.
    Unsupported { animated: bool, mime_type: String },
}

/// Outcome of entering [`SingleflightRegistry`].
pub(crate) enum SingleflightRole<'a> {
    /// Caller owns generation for this key and wakes followers when the guard drops.
    Leader(SingleflightLeaderGuard<'a>),
    /// Another thread is already generating this key; caller should await completion.
    Follower(Arc<SingleflightSlot>),
}

/// Synchronization cell awaited by follower threads sharing an in-flight thumbnail job.
pub(crate) struct SingleflightSlot {
    outcome: Mutex<Option<SingleflightOutcome>>,
    wakeup: Condvar,
}

impl SingleflightSlot {
    /// Blocks until the leader finishes and returns the shared outcome.
    pub(crate) fn wait_until_done(&self) -> SingleflightOutcome {
        if let Ok(mut guard) = self.outcome.lock() {
            while guard.is_none() {
                match self.wakeup.wait(guard) {
                    Ok(next) => guard = next,
                    Err(_) => {
                        return SingleflightOutcome::Failed(SingleflightFailure::leader_aborted());
                    }
                }
            }
            guard.clone().unwrap_or_else(|| {
                SingleflightOutcome::Failed(SingleflightFailure::leader_aborted())
            })
        } else {
            SingleflightOutcome::Failed(SingleflightFailure::leader_aborted())
        }
    }
}

/// RAII guard marking a singleflight slot completed and removing it from the map on drop.
pub(crate) struct SingleflightLeaderGuard<'a> {
    key: String,
    registry: &'a SingleflightRegistry,
    slot: Arc<SingleflightSlot>,
}

impl SingleflightLeaderGuard<'_> {
    /// Records the leader's final outcome before dropping so waiting followers see it immediately.
    pub(crate) fn record_outcome(&self, outcome: SingleflightOutcome) {
        if let Ok(mut guard) = self.slot.outcome.lock() {
            *guard = Some(outcome);
        }
    }
}

impl Drop for SingleflightLeaderGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut map) = self.registry.inflight.lock() {
            map.remove(&self.key);
        }
        if let Ok(mut guard) = self.slot.outcome.lock() {
            if guard.is_none() {
                *guard = Some(SingleflightOutcome::Failed(
                    SingleflightFailure::leader_aborted(),
                ));
            }
            self.slot.wakeup.notify_all();
        }
    }
}

/// Internal LRU candidate entry collected during bounded disk-quota enforcement.
struct CachedDiskFile {
    modified_ns: u128,
    path: PathBuf,
    size_bytes: u64,
}

/// Removes every cached thumbnail file across both `vaults/` and `system/` partitions and `.tmp/`.
///
/// # Errors
///
/// Returns [`CoreError`] if directory inspection fails on an existing symlinked root.
pub(crate) fn clear_all_cache(
    cache_root: &Path,
    quota_tracker: &CacheQuotaTracker,
) -> Result<ThumbnailClearReport, CoreError> {
    let _eviction_guard = quota_tracker
        .eviction_lock
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if !cache_root.exists() {
        quota_tracker.record_clear_all();
        return Ok(ThumbnailClearReport::default());
    }
    ensure_dir_not_symlinked(cache_root, "thumbnail cache root must not be a symlink")?;
    let Ok(canonical_root) = fs::canonicalize(cache_root) else {
        quota_tracker.record_clear_all();
        return Ok(ThumbnailClearReport::default());
    };
    let mut report = ThumbnailClearReport::default();
    for segment in [
        VAULT_PARTITION_SUBDIRECTORY,
        SYSTEM_PARTITION_SUBDIRECTORY,
        STAGING_SUBDIRECTORY,
    ] {
        if let Some((partition_dir, _)) =
            verify_contained_child_dir(cache_root, &canonical_root, segment)
        {
            remove_partition_files(&partition_dir, &mut report);
        }
    }
    quota_tracker.record_clear_all();
    Ok(report)
}

/// Removes all cached thumbnails belonging strictly to `vault_id` after verifying `cache_root`,
/// `cache_root/vaults`, and `cache_root/vaults/<vault_id>` are real non-symlink directories
/// canonically contained at exact expected single-segment boundaries.
pub(crate) fn clear_vault_cache(
    cache_root: &Path,
    vault_id: &str,
    quota_tracker: &CacheQuotaTracker,
) -> ThumbnailClearReport {
    let _eviction_guard = quota_tracker
        .eviction_lock
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    let mut report = ThumbnailClearReport::default();
    if !is_safe_partition_segment(vault_id) {
        return report;
    }
    if ensure_dir_not_symlinked(cache_root, "thumbnail cache root must not be a symlink").is_err() {
        return report;
    }
    let Ok(root_meta) = fs::symlink_metadata(cache_root) else {
        return report;
    };
    if is_symlink_or_reparse_point(&root_meta) || !root_meta.is_dir() {
        return report;
    }
    let Ok(canonical_root) = fs::canonicalize(cache_root) else {
        return report;
    };
    let Some((vaults_dir, canonical_vaults)) =
        verify_contained_child_dir(cache_root, &canonical_root, VAULT_PARTITION_SUBDIRECTORY)
    else {
        return report;
    };
    let Some((target_vault_dir, _)) =
        verify_contained_child_dir(&vaults_dir, &canonical_vaults, vault_id)
    else {
        return report;
    };
    remove_partition_files(&target_vault_dir, &mut report);
    if let Ok(meta) = fs::symlink_metadata(&target_vault_dir) {
        if !is_symlink_or_reparse_point(&meta) && meta.is_dir() {
            let _ = fs::remove_dir_all(&target_vault_dir);
        }
    }
    quota_tracker.record_removed_bytes(report.removed_bytes);
    report
}

/// Computes live byte and file counts across the `vault/` and `system/` thumbnail cache partitions.
#[must_use]
pub(crate) fn collect_cache_stats(cache_root: &Path, max_cache_bytes: u64) -> ThumbnailCacheStats {
    let mut stats = ThumbnailCacheStats {
        max_cache_bytes,
        ..ThumbnailCacheStats::default()
    };
    if !cache_root.exists() || path_is_symlink(cache_root) {
        return stats;
    }
    let mut vault_files = Vec::new();
    collect_png_files(
        &cache_root.join(VAULT_PARTITION_SUBDIRECTORY),
        &mut vault_files,
    );
    for entry in &vault_files {
        stats.vault_entries = stats.vault_entries.saturating_add(1);
        stats.vault_bytes = stats.vault_bytes.saturating_add(entry.size_bytes);
    }

    let mut system_files = Vec::new();
    collect_png_files(
        &cache_root.join(SYSTEM_PARTITION_SUBDIRECTORY),
        &mut system_files,
    );
    for entry in &system_files {
        stats.system_entries = stats.system_entries.saturating_add(1);
        stats.system_bytes = stats.system_bytes.saturating_add(entry.size_bytes);
    }

    stats.total_entries = stats.vault_entries.saturating_add(stats.system_entries);
    stats.total_bytes = stats.vault_bytes.saturating_add(stats.system_bytes);
    stats
}

/// Reads and lightly validates a cached PNG thumbnail from disk, refreshing mtime on stale hits
/// for true LRU retention, verifying ancestor non-symlink containment, and deleting only confirmed
/// corrupt or oversized regular cache files.
#[must_use]
pub(crate) fn read_cached_png(
    cache_root: &Path,
    domain: &ThumbnailDomain,
    bucket: ThumbnailBucket,
    cache_key: &str,
    log_queue: Option<&DeferredLogQueue>,
) -> Option<SanitizedPng> {
    let path = resolve_cache_file_path(cache_root, domain, bucket, cache_key)?;
    if !verify_safe_cache_ancestors(cache_root, &path) {
        return None;
    }
    let max_bytes = bucket.max_output_bytes();
    let max_bytes_u64 = u64::try_from(max_bytes).unwrap_or(u64::MAX);
    let (file, metadata) = open_regular_file_nofollow(&path).ok()?;
    if metadata.len() > max_bytes_u64 {
        drop(file);
        remove_regular_cache_file_and_log(&path, domain, bucket, "oversized", log_queue);
        return None;
    }
    let mut bytes = Vec::with_capacity(usize::try_from(metadata.len()).unwrap_or(0).min(max_bytes));
    let limit = max_bytes_u64.saturating_add(1);
    if (&file).take(limit).read_to_end(&mut bytes).is_err() {
        return None;
    }
    if bytes.len() > max_bytes {
        drop(file);
        remove_regular_cache_file_and_log(&path, domain, bucket, "oversized", log_queue);
        return None;
    }
    if let Some((width, height)) = validate_cached_png_header(&bytes, max_bytes) {
        touch_cache_hit_if_stale(&file, &path, &metadata);
        Some(SanitizedPng {
            bytes,
            height,
            width,
        })
    } else {
        drop(file);
        remove_regular_cache_file_and_log(&path, domain, bucket, "corrupt_png", log_queue);
        None
    }
}

/// Validates a cached PNG thumbnail's file size, leading 33-byte signature/`IHDR`, and trailing
/// 12-byte `IEND` chunk without reading or allocating the full PNG body into RAM.
#[must_use]
pub(crate) fn read_cached_png_header(
    cache_root: &Path,
    domain: &ThumbnailDomain,
    bucket: ThumbnailBucket,
    cache_key: &str,
    log_queue: Option<&DeferredLogQueue>,
) -> Option<CachedPngHeader> {
    let path = resolve_cache_file_path(cache_root, domain, bucket, cache_key)?;
    if !verify_safe_cache_ancestors(cache_root, &path) {
        return None;
    }
    let (mut file, metadata) = open_regular_file_nofollow(&path).ok()?;
    let effective_limit =
        u64::try_from(bucket.max_output_bytes().min(MAX_THUMBNAIL_BYTES)).unwrap_or(u64::MAX);
    let min_bytes = u64::try_from(MIN_CACHED_PNG_BYTES).unwrap_or(45);
    let byte_len = metadata.len();
    if byte_len < min_bytes || byte_len > effective_limit {
        drop(file);
        if verify_safe_cache_ancestors(cache_root, &path) {
            remove_regular_cache_file_and_log(&path, domain, bucket, "invalid_size", log_queue);
        }
        return None;
    }
    let mut header = [0_u8; PNG_HEADER_LEAD_BYTES];
    match file.read_exact(&mut header) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::UnexpectedEof => {
            drop(file);
            if verify_safe_cache_ancestors(cache_root, &path) {
                remove_regular_cache_file_and_log(
                    &path,
                    domain,
                    bucket,
                    "truncated_header",
                    log_queue,
                );
            }
            return None;
        }
        Err(_) => return None,
    }
    let iend_len = u64::try_from(PNG_IEND_CHUNK.len()).ok()?;
    let rewind_bytes = i64::try_from(PNG_IEND_CHUNK.len()).ok()?;
    let tail_offset = file.seek(SeekFrom::End(-rewind_bytes)).ok()?;
    let final_len = tail_offset.checked_add(iend_len)?;
    if final_len != byte_len || final_len < min_bytes || final_len > effective_limit {
        return None;
    }
    let mut tail = [0_u8; PNG_IEND_CHUNK.len()];
    match file.read_exact(&mut tail) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::UnexpectedEof => {
            drop(file);
            if verify_safe_cache_ancestors(cache_root, &path) {
                remove_regular_cache_file_and_log(
                    &path,
                    domain,
                    bucket,
                    "truncated_trailer",
                    log_queue,
                );
            }
            return None;
        }
        Err(_) => return None,
    }
    if let Some((width, height)) = validate_png_header_and_tail(&header, &tail) {
        touch_cache_hit_if_stale(&file, &path, &metadata);
        Some(CachedPngHeader {
            byte_len: final_len,
            height,
            width,
        })
    } else {
        drop(file);
        if verify_safe_cache_ancestors(cache_root, &path) {
            remove_regular_cache_file_and_log(&path, domain, bucket, "corrupt_header", log_queue);
        }
        None
    }
}

/// Atomically writes validated PNG bytes into the segregated disk cache and triggers bounded LRU
/// eviction via `quota_tracker` only when crossing `max_cache_bytes` or reconcile cadence.
///
/// # Errors
///
/// Returns [`CoreError`] when the cache directory is symlinked or atomic writing fails.
pub(crate) fn write_cached_png(
    cache_root: &Path,
    domain: &ThumbnailDomain,
    bucket: ThumbnailBucket,
    cache_key: &str,
    png_bytes: &[u8],
    max_cache_bytes: u64,
    quota_tracker: &CacheQuotaTracker,
) -> Result<(), CoreError> {
    let Some(target_path) = resolve_cache_file_path(cache_root, domain, bucket, cache_key) else {
        return Err(CoreError::ThumbnailInvalidOutput);
    };
    ensure_cache_root_directory(cache_root)?;
    if let Some(parent) = target_path.parent() {
        ensure_safe_ancestor_chain(cache_root, parent)?;
    }
    write_bytes_atomically_no_sync(
        &target_path,
        ".thumb-",
        ".tmp",
        png_bytes,
        true,
        CoreError::ThumbnailInvalidOutput,
    )?;
    let written_bytes = u64::try_from(png_bytes.len()).unwrap_or(u64::MAX);
    quota_tracker.maybe_evict_after_write(cache_root, max_cache_bytes, written_bytes, &target_path);
    Ok(())
}

/// Collects regular non-symlink `.png` files recursively beneath `root` without following symlinks
/// or Windows reparse points.
fn collect_png_files(root: &Path, output: &mut Vec<CachedDiskFile>) {
    if !root.exists() || path_is_symlink(root) {
        return;
    }
    let mut pending = vec![root.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if is_symlink_or_reparse_point(&meta) {
                continue;
            }
            if meta.is_dir() {
                pending.push(path);
            } else if meta.is_file()
                && path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("png"))
            {
                let modified_ns = meta
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .map_or(0, |duration| duration.as_nanos());
                output.push(CachedDiskFile {
                    modified_ns,
                    path,
                    size_bytes: meta.len(),
                });
            }
        }
    }
}

/// Creates missing parent directories of `cache_root` and verifies `cache_root` is a real
/// non-symlink, non-reparse-point directory.
fn ensure_cache_root_directory(cache_root: &Path) -> Result<(), CoreError> {
    if let Some(parent) = cache_root
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
    {
        if !parent.exists() {
            fs::create_dir_all(parent)?;
        }
    }
    ensure_non_symlink_directory(cache_root, "thumbnail cache root must not be a symlink")
}

/// Creates and symlink-verifies every directory segment from `base` down to `target`.
fn ensure_safe_ancestor_chain(base: &Path, target: &Path) -> Result<(), CoreError> {
    let relative = target.strip_prefix(base).map_err(|_| {
        CoreError::Io(std::io::Error::new(
            ErrorKind::InvalidInput,
            "thumbnail cache path escaped root",
        ))
    })?;
    let mut current = base.to_path_buf();
    for component in relative.components() {
        current.push(component.as_os_str());
        ensure_non_symlink_directory(&current, "thumbnail cache directory must not be a symlink")?;
    }
    Ok(())
}

/// Evicts oldest cached PNGs across both partitions when cumulative bytes exceed `max_cache_bytes`
/// and sweeps orphaned `.tmp/` staging files older than [`ORPHAN_STAGING_MAX_AGE`], returning the
/// remaining cumulative byte total on disk. Refuses symlinked `cache_root` or partition dirs.
fn evict_lru_if_over_quota(
    cache_root: &Path,
    max_cache_bytes: u64,
    protect_path: &Path,
    log_queue: Option<&DeferredLogQueue>,
) -> u64 {
    if ensure_dir_not_symlinked(cache_root, "thumbnail cache root must not be a symlink").is_err() {
        return 0;
    }
    let Ok(root_meta) = fs::symlink_metadata(cache_root) else {
        return 0;
    };
    if is_symlink_or_reparse_point(&root_meta) || !root_meta.is_dir() {
        return 0;
    }
    let Ok(canonical_root) = fs::canonicalize(cache_root) else {
        return 0;
    };

    if let Some((staging_dir, _)) =
        verify_contained_child_dir(cache_root, &canonical_root, STAGING_SUBDIRECTORY)
    {
        sweep_stale_staging_files_in(&staging_dir, ORPHAN_STAGING_MAX_AGE);
    }

    let mut entries = Vec::new();
    if let Some((vaults_dir, _)) =
        verify_contained_child_dir(cache_root, &canonical_root, VAULT_PARTITION_SUBDIRECTORY)
    {
        collect_png_files(&vaults_dir, &mut entries);
    }
    if let Some((system_dir, _)) =
        verify_contained_child_dir(cache_root, &canonical_root, SYSTEM_PARTITION_SUBDIRECTORY)
    {
        collect_png_files(&system_dir, &mut entries);
    }
    let mut total_bytes: u64 = entries
        .iter()
        .fold(0_u64, |acc, item| acc.saturating_add(item.size_bytes));
    if max_cache_bytes == 0 || total_bytes <= max_cache_bytes {
        return total_bytes;
    }

    let target_bytes = max_cache_bytes.saturating_mul(9) / 10;
    let mut evicted_files: usize = 0;
    let mut reclaimed_bytes: u64 = 0;
    entries.sort_unstable_by_key(|item| item.modified_ns);
    for entry in entries {
        if total_bytes <= target_bytes {
            break;
        }
        if entry.path == protect_path {
            continue;
        }
        if !verify_safe_cache_ancestors(cache_root, &entry.path) {
            continue;
        }
        let Ok(file_meta) = fs::symlink_metadata(&entry.path) else {
            continue;
        };
        if is_symlink_or_reparse_point(&file_meta) || !file_meta.file_type().is_file() {
            continue;
        }
        if fs::remove_file(&entry.path).is_ok() {
            total_bytes = total_bytes.saturating_sub(entry.size_bytes);
            evicted_files = evicted_files.saturating_add(1);
            reclaimed_bytes = reclaimed_bytes.saturating_add(entry.size_bytes);
        }
    }
    if evicted_files > 0 {
        if let Some(queue) = log_queue {
            let _ = queue.record_lazy(
                LogLevel::Debug,
                LogSubsystem::Core,
                "thumbnail.cache.evicted",
                None,
                |fields| {
                    fields.insert("evicted_files".to_owned(), evicted_files.to_string());
                    fields.insert("max_cache_bytes".to_owned(), max_cache_bytes.to_string());
                    fields.insert("reclaimed_bytes".to_owned(), reclaimed_bytes.to_string());
                    fields.insert("remaining_bytes".to_owned(), total_bytes.to_string());
                },
            );
        }
    }
    total_bytes
}

/// Returns true when `segment` is a safe single alphanumeric/hyphen/underscore directory name.
fn is_safe_partition_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment.len() <= 64
        && segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

/// Returns true when `path` is a symlink or reparse point (failing closed on metadata errors).
fn path_is_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path).map_or(true, |metadata| is_symlink_or_reparse_point(&metadata))
}

/// Recursively deletes regular non-symlink files inside `partition_dir`, updating `report`.
fn remove_partition_files(partition_dir: &Path, report: &mut ThumbnailClearReport) {
    if !partition_dir.exists() || path_is_symlink(partition_dir) {
        return;
    }
    let mut stack = vec![partition_dir.to_path_buf()];
    let mut dirs_to_prune = Vec::new();
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if is_symlink_or_reparse_point(&meta) {
                continue;
            }
            if meta.is_dir() {
                stack.push(path.clone());
                dirs_to_prune.push(path);
            } else if meta.is_file() && fs::remove_file(&path).is_ok() {
                report.removed_entries = report.removed_entries.saturating_add(1);
                report.removed_bytes = report.removed_bytes.saturating_add(meta.len());
            }
        }
    }
    for dir in dirs_to_prune.into_iter().rev() {
        let _ = fs::remove_dir(dir);
    }
}

/// Removes `path` only after confirming it is a regular non-symlink file, emitting a sanitized
/// `WARN thumbnail.cache.corrupt_removed` diagnostic when removed.
fn remove_regular_cache_file_and_log(
    path: &Path,
    domain: &ThumbnailDomain,
    bucket: ThumbnailBucket,
    reason: &'static str,
    log_queue: Option<&DeferredLogQueue>,
) {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return;
    };
    if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() {
        return;
    }
    if fs::remove_file(path).is_ok() {
        if let Some(queue) = log_queue {
            let domain_label = match domain {
                ThumbnailDomain::System => "system",
                ThumbnailDomain::Vault { .. } => "vault",
            };
            let _ = queue.record_lazy(
                LogLevel::Warn,
                LogSubsystem::Core,
                "thumbnail.cache.corrupt_removed",
                Some("Removed corrupt or oversized cached thumbnail file."),
                |fields| {
                    fields.insert("bucket".to_owned(), bucket.as_str().to_owned());
                    fields.insert("domain".to_owned(), domain_label.to_owned());
                    fields.insert("reason".to_owned(), reason.to_owned());
                },
            );
        }
    }
}

/// Removes orphaned regular non-symlink files inside a verified staging directory older than `max_age`.
fn sweep_stale_staging_files_in(staging_dir: &Path, max_age: Duration) {
    if !staging_dir.exists() || path_is_symlink(staging_dir) {
        return;
    }
    let now = SystemTime::now();
    let Ok(entries) = fs::read_dir(staging_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() {
            continue;
        }
        let is_stale = meta
            .modified()
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > max_age);
        if is_stale {
            let _ = fs::remove_file(&path);
        }
    }
}

/// Best-effort mtime refresh on disk cache hits when the file's mtime is older than
/// [`CACHE_HIT_LRU_TOUCH_THRESHOLD`] so LRU eviction preserves frequently accessed thumbnails.
#[cfg(unix)]
fn touch_cache_hit_if_stale(file: &File, _path: &Path, metadata: &fs::Metadata) {
    let is_stale = metadata
        .modified()
        .ok()
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age > CACHE_HIT_LRU_TOUCH_THRESHOLD);
    if is_stale {
        let _ = file.set_modified(SystemTime::now());
    }
}

/// Best-effort mtime refresh on Windows disk cache hits using `FILE_FLAG_OPEN_REPARSE_POINT`
/// and `FILE_WRITE_ATTRIBUTES` after handle verification so reparse points are never followed.
#[cfg(windows)]
fn touch_cache_hit_if_stale(_file: &File, path: &Path, metadata: &fs::Metadata) {
    let is_stale = metadata
        .modified()
        .ok()
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age > CACHE_HIT_LRU_TOUCH_THRESHOLD);
    if !is_stale {
        return;
    }
    let mut options = fs::OpenOptions::new();
    options
        .access_mode(WINDOWS_FILE_WRITE_ATTRIBUTES)
        .custom_flags(WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT);
    let Ok(handle) = options.open(path) else {
        return;
    };
    let Ok(handle_meta) = handle.metadata() else {
        return;
    };
    if is_symlink_or_reparse_point(&handle_meta) || !handle_meta.file_type().is_file() {
        return;
    }
    let _ = handle.set_modified(SystemTime::now());
}

/// Best-effort mtime refresh fallback on non-Unix, non-Windows platforms.
#[cfg(not(any(unix, windows)))]
fn touch_cache_hit_if_stale(_file: &File, path: &Path, metadata: &fs::Metadata) {
    let is_stale = metadata
        .modified()
        .ok()
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age > CACHE_HIT_LRU_TOUCH_THRESHOLD);
    if !is_stale {
        return;
    }
    let Ok(check_meta) = fs::symlink_metadata(path) else {
        return;
    };
    if is_symlink_or_reparse_point(&check_meta) || !check_meta.file_type().is_file() {
        return;
    }
    if let Ok(writable) = fs::OpenOptions::new().write(true).open(path) {
        let _ = writable.set_modified(SystemTime::now());
    }
}

/// Resolves the validated disk path for `(domain, bucket, cache_key)` rejecting non-SHA256 keys.
fn resolve_cache_file_path(
    cache_root: &Path,
    domain: &ThumbnailDomain,
    bucket: ThumbnailBucket,
    cache_key: &str,
) -> Option<PathBuf> {
    if !is_valid_sha256_hex(cache_key) {
        return None;
    }
    let bucket_dir = match domain {
        ThumbnailDomain::System => cache_root
            .join(SYSTEM_PARTITION_SUBDIRECTORY)
            .join(bucket.as_str()),
        ThumbnailDomain::Vault { vault_id } => {
            if !is_safe_partition_segment(vault_id) {
                return None;
            }
            cache_root
                .join(VAULT_PARTITION_SUBDIRECTORY)
                .join(vault_id)
                .join(bucket.as_str())
        }
    };
    Some(bucket_dir.join(format!("{cache_key}.png")))
}

/// Lightly validates PNG signature, `IHDR` header/CRC/dimensions, and trailing `IEND` on cached
/// PNG bytes without re-serializing chunks or re-hashing `IDAT` payloads.
fn validate_cached_png_header(bytes: &[u8], max_bytes: usize) -> Option<(u32, u32)> {
    let effective_limit = max_bytes.min(MAX_THUMBNAIL_BYTES);
    if bytes.len() < MIN_CACHED_PNG_BYTES || bytes.len() > effective_limit {
        return None;
    }
    let header: &[u8; PNG_HEADER_LEAD_BYTES] =
        bytes.get(..PNG_HEADER_LEAD_BYTES)?.try_into().ok()?;
    let tail_start = bytes.len().checked_sub(PNG_IEND_CHUNK.len())?;
    let tail: &[u8; PNG_IEND_CHUNK.len()] = bytes.get(tail_start..)?.try_into().ok()?;
    validate_png_header_and_tail(header, tail)
}

/// Validates the leading 33-byte PNG signature/`IHDR` header and trailing 12-byte `IEND` chunk.
fn validate_png_header_and_tail(
    header: &[u8; PNG_HEADER_LEAD_BYTES],
    tail: &[u8; PNG_IEND_CHUNK.len()],
) -> Option<(u32, u32)> {
    if header.get(..8)? != PNG_SIGNATURE {
        return None;
    }
    if header.get(8..16)? != PNG_IHDR_PREFIX {
        return None;
    }
    let expected_crc = u32::from_be_bytes([header[29], header[30], header[31], header[32]]);
    if crc32_ieee(header.get(12..29)?) != expected_crc {
        return None;
    }
    let width = u32::from_be_bytes([header[16], header[17], header[18], header[19]]);
    let height = u32::from_be_bytes([header[20], header[21], header[22], header[23]]);
    if width == 0
        || height == 0
        || width > MAX_THUMBNAIL_OUTPUT_EDGE_PX
        || height > MAX_THUMBNAIL_OUTPUT_EDGE_PX
    {
        return None;
    }
    let bit_depth = header[24];
    let color_type = header[25];
    let compression = header[26];
    let filter = header[27];
    let interlace = header[28];
    if compression != 0 || filter != 0 || !matches!(interlace, 0 | 1) {
        return None;
    }
    let valid_depth = match color_type {
        0 => matches!(bit_depth, 1 | 2 | 4 | 8 | 16),
        2 | 4 | 6 => matches!(bit_depth, 8 | 16),
        3 => matches!(bit_depth, 1 | 2 | 4 | 8),
        _ => false,
    };
    if !valid_depth || tail != &PNG_IEND_CHUNK {
        return None;
    }
    Some((width, height))
}

/// Returns `true` when `actual` and `expected` contain the exact same sequence of
/// [`Component::Normal`] segments (case-insensitively on Windows).
fn relative_normal_components_match(
    actual: &Path,
    expected: &Path,
    case_insensitive: bool,
) -> bool {
    let mut actual_iter = actual.components();
    let mut expected_iter = expected.components();
    loop {
        match (actual_iter.next(), expected_iter.next()) {
            (None, None) => return true,
            (Some(Component::Normal(left)), Some(Component::Normal(right))) => {
                let matched = if case_insensitive {
                    left.to_str().zip(right.to_str()).is_some_and(|(a, b)| {
                        a.eq_ignore_ascii_case(b) || a.to_lowercase() == b.to_lowercase()
                    })
                } else {
                    left == right
                };
                if !matched {
                    return false;
                }
            }
            _ => return false,
        }
    }
}

/// Verifies that `parent/segment` exists as a real non-symlink directory canonically contained
/// as an exact single child segment inside `canonical_parent`.
fn verify_contained_child_dir(
    parent: &Path,
    canonical_parent: &Path,
    segment: &str,
) -> Option<(PathBuf, PathBuf)> {
    let child = parent.join(segment);
    let meta = fs::symlink_metadata(&child).ok()?;
    if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
        return None;
    }
    let canonical_child = fs::canonicalize(&child).ok()?;
    let relative = strip_path_prefix_with_case(&canonical_child, canonical_parent, cfg!(windows))?;
    if !relative_normal_components_match(&relative, Path::new(segment), cfg!(windows)) {
        return None;
    }
    Some((child, canonical_child))
}

/// Verifies `cache_root` and every directory ancestor of `target_path` are real non-symlink
/// directories canonically contained at the exact expected relative location inside `cache_root`.
fn verify_safe_cache_ancestors(cache_root: &Path, target_path: &Path) -> bool {
    let Ok(root_meta) = fs::symlink_metadata(cache_root) else {
        return false;
    };
    if is_symlink_or_reparse_point(&root_meta) || !root_meta.file_type().is_dir() {
        return false;
    }
    let Some(parent) = target_path.parent() else {
        return false;
    };
    let Ok(relative) = parent.strip_prefix(cache_root) else {
        return false;
    };
    let mut current = cache_root.to_path_buf();
    for component in relative.components() {
        let Component::Normal(segment) = component else {
            return false;
        };
        current.push(segment);
        let Ok(meta) = fs::symlink_metadata(&current) else {
            return false;
        };
        if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_dir() {
            return false;
        }
    }
    let Ok(canonical_root) = fs::canonicalize(cache_root) else {
        return false;
    };
    let Ok(canonical_parent) = fs::canonicalize(&current) else {
        return false;
    };
    let Some(canonical_relative) =
        strip_path_prefix_with_case(&canonical_parent, &canonical_root, cfg!(windows))
    else {
        return false;
    };
    relative_normal_components_match(&canonical_relative, relative, cfg!(windows))
}

/// Converts a file's `SystemTime` modified timestamp to `(unix_secs, unix_nanos)`.
#[must_use]
pub(crate) fn system_time_to_epoch_parts(modified: Option<SystemTime>) -> (u64, u128) {
    let Some(duration) = modified.and_then(|time| time.duration_since(UNIX_EPOCH).ok()) else {
        return (0, 0);
    };
    (duration.as_secs(), duration.as_nanos())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::thread;
    use std::time::Duration;

    use stratomicon_plugin::encode_rgba_to_png;

    use super::*;

    static UNIQUE_CACHE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_cache_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = UNIQUE_CACHE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-thumb-cache-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    fn valid_png_bytes() -> Vec<u8> {
        encode_rgba_to_png(2, 2, &[255_u8; 16]).expect("encode png")
    }

    #[test]
    fn cache_segregates_vault_and_system_partitions_and_evicts_lru_over_quota() {
        let cache_root = unique_cache_dir("lru");
        let tracker = CacheQuotaTracker::new();
        let png = valid_png_bytes();
        let key_one = "a".repeat(64);
        let key_two = "b".repeat(64);
        let key_sys = "c".repeat(64);
        let vault_domain = ThumbnailDomain::Vault {
            vault_id: "vault-one".to_owned(),
        };

        write_cached_png(
            &cache_root,
            &vault_domain,
            ThumbnailBucket::Sm,
            &key_one,
            &png,
            10_000,
            &tracker,
        )
        .expect("write first entry");
        assert_eq!(
            tracker.eviction_walk_count(),
            1,
            "first write initializes quota tracking via one walk"
        );
        thread::sleep(Duration::from_millis(15));
        write_cached_png(
            &cache_root,
            &ThumbnailDomain::System,
            ThumbnailBucket::Sm,
            &key_sys,
            &png,
            10_000,
            &tracker,
        )
        .expect("write system entry");
        assert_eq!(
            tracker.eviction_walk_count(),
            1,
            "below-quota write must skip redundant LRU directory walk"
        );

        let stats_before = collect_cache_stats(&cache_root, 10_000);
        assert_eq!(stats_before.vault_entries, 1);
        assert_eq!(stats_before.system_entries, 1);
        assert_eq!(stats_before.total_entries, 2);

        // Enforce tight quota (2.5x single PNG -> 90% target = 2.25x) so writing a 3rd entry
        // evicts strictly the oldest entry (`key_one`) while keeping `key_sys` and `key_two`.
        let single_size = png.len() as u64;
        let tight_quota = single_size
            .saturating_mul(2)
            .saturating_add(single_size / 2);
        thread::sleep(Duration::from_millis(15));
        write_cached_png(
            &cache_root,
            &vault_domain,
            ThumbnailBucket::Sm,
            &key_two,
            &png,
            tight_quota,
            &tracker,
        )
        .expect("write third entry triggering lru eviction");
        assert_eq!(
            tracker.eviction_walk_count(),
            2,
            "crossing quota must trigger an LRU eviction walk"
        );

        assert!(
            read_cached_png(
                &cache_root,
                &vault_domain,
                ThumbnailBucket::Sm,
                &key_one,
                None
            )
            .is_none(),
            "oldest entry must be evicted when over quota"
        );
        assert!(
            read_cached_png(
                &cache_root,
                &vault_domain,
                ThumbnailBucket::Sm,
                &key_two,
                None
            )
            .is_some(),
            "newly written entry must be preserved"
        );

        // Vault-scoped clear must not touch system partition.
        let cleared = clear_vault_cache(&cache_root, "vault-one", &tracker);
        assert_eq!(cleared.removed_entries, 1);
        assert!(
            read_cached_png(
                &cache_root,
                &ThumbnailDomain::System,
                ThumbnailBucket::Sm,
                &key_sys,
                None
            )
            .is_some(),
            "system partition must remain intact after vault clear"
        );

        let cleared_all = clear_all_cache(&cache_root, &tracker).expect("clear all cache");
        assert_eq!(cleared_all.removed_entries, 1);
        let _ = fs::remove_dir_all(cache_root);
    }

    #[test]
    fn corrupt_cached_png_is_purged_and_treated_as_miss() {
        let cache_root = unique_cache_dir("corrupt");
        let key = "d".repeat(64);
        let domain = ThumbnailDomain::System;
        let path = resolve_cache_file_path(&cache_root, &domain, ThumbnailBucket::Sm, &key)
            .expect("resolve path");
        fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        fs::write(&path, b"corrupted-not-a-png").expect("write corrupt");

        assert!(read_cached_png(&cache_root, &domain, ThumbnailBucket::Sm, &key, None).is_none());
        assert!(!path.exists(), "corrupt cache entry must be removed");
        let _ = fs::remove_dir_all(cache_root);
    }

    #[cfg(unix)]
    #[test]
    fn cache_skips_symlinks_on_collect_clear_and_rejects_symlinked_ancestors_without_unlinking() {
        use std::os::unix::fs::symlink;

        let base = unique_cache_dir("symlink-skip");
        let cache_root = base.join("cache");
        let outside = base.join("outside");
        fs::create_dir_all(&outside).expect("create outside");
        let outside_png = outside.join("external.png");
        let png = valid_png_bytes();
        fs::write(&outside_png, &png).expect("write outside png");

        let tracker = CacheQuotaTracker::new();
        let sys_sm = cache_root.join("system").join("sm");
        fs::create_dir_all(&sys_sm).expect("create system/sm");
        let key = "e".repeat(64);
        let linked_entry = sys_sm.join(format!("{key}.png"));
        symlink(&outside_png, &linked_entry).expect("symlink cached png");
        let linked_dir = cache_root.join("system").join("escaped");
        symlink(&outside, &linked_dir).expect("symlink cached subdir");

        // collect_cache_stats must skip both symlinked file and symlinked dir.
        let stats = collect_cache_stats(&cache_root, 10_000);
        assert_eq!(stats.total_entries, 0);

        // read_cached_png must miss on symlinked entry without unlinking it or external target.
        assert!(read_cached_png(
            &cache_root,
            &ThumbnailDomain::System,
            ThumbnailBucket::Sm,
            &key,
            None
        )
        .is_none());
        assert!(
            fs::symlink_metadata(&linked_entry).is_ok(),
            "symlinked cache entry must not be unlinked on read miss"
        );
        assert!(outside_png.exists(), "external file must stay intact");

        // Symlinked ancestor directory must also reject reads without unlinking external target.
        let vault_domain = ThumbnailDomain::Vault {
            vault_id: "linked-vault".to_owned(),
        };
        let vault_parent = cache_root.join("vaults");
        fs::create_dir_all(&vault_parent).expect("create vaults partition");
        symlink(&outside, vault_parent.join("linked-vault")).expect("symlink vault dir");
        fs::create_dir_all(outside.join("sm")).expect("create outside sm");
        let escaped_key = "f".repeat(64);
        let escaped_png = outside.join("sm").join(format!("{escaped_key}.png"));
        fs::write(&escaped_png, b"corrupt-outside").expect("write outside corrupt file");
        assert!(read_cached_png(
            &cache_root,
            &vault_domain,
            ThumbnailBucket::Sm,
            &escaped_key,
            None
        )
        .is_none());
        assert!(
            escaped_png.exists(),
            "read_cached_png must not unlink files reached via symlinked ancestor"
        );

        // clear_all_cache must skip symlinks and preserve external files.
        let report = clear_all_cache(&cache_root, &tracker).expect("clear all");
        assert_eq!(report.removed_entries, 0);
        assert!(outside_png.exists());
        assert!(escaped_png.exists());

        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn concurrent_cache_writes_enforce_disk_quota_via_eviction_lock() {
        let cache_root = Arc::new(unique_cache_dir("concurrent-quota"));
        let tracker = Arc::new(CacheQuotaTracker::new());
        let png = Arc::new(valid_png_bytes());
        let single_size = u64::try_from(png.len()).unwrap_or(1);
        let max_quota = single_size.saturating_mul(4);

        let mut handles = Vec::new();
        for worker in 0..4_u64 {
            let root = Arc::clone(&cache_root);
            let shared_tracker = Arc::clone(&tracker);
            let bytes = Arc::clone(&png);
            handles.push(thread::spawn(move || {
                for item in 0..8_u64 {
                    let key = format!("{:064x}", worker * 100 + item + 1);
                    write_cached_png(
                        &root,
                        &ThumbnailDomain::System,
                        ThumbnailBucket::Sm,
                        &key,
                        &bytes,
                        max_quota,
                        &shared_tracker,
                    )
                    .expect("concurrent cache write");
                }
            }));
        }
        for handle in handles {
            handle.join().expect("join writer thread");
        }

        let stats = collect_cache_stats(&cache_root, max_quota);
        assert!(
            stats.total_bytes <= max_quota,
            "concurrent writes must keep disk usage ({}) within quota ({max_quota})",
            stats.total_bytes
        );
        assert!(
            stats.total_entries >= 1,
            "at least one cached thumbnail must remain after eviction"
        );
        let _ = fs::remove_dir_all(cache_root.as_path());
    }

    #[cfg(unix)]
    #[test]
    fn verify_safe_cache_ancestors_rejects_cross_partition_internal_symlink_redirect() {
        use std::os::unix::fs::symlink;

        let cache_root = unique_cache_dir("cross-partition-ancestor");
        let system_sm = cache_root.join("system").join("sm");
        let vault_parent = cache_root.join("vaults").join("4vAuLt0001");
        fs::create_dir_all(&system_sm).expect("create system sm dir");
        fs::create_dir_all(&vault_parent).expect("create vault partition dir");

        let linked_bucket = vault_parent.join("sm");
        symlink(&system_sm, &linked_bucket).expect("symlink vault bucket to system bucket");
        let target = linked_bucket.join("a".repeat(64) + ".png");
        assert!(
            !verify_safe_cache_ancestors(&cache_root, &target),
            "internal cross-partition symlink must be rejected by verify_safe_cache_ancestors"
        );
        assert!(
            !relative_normal_components_match(
                Path::new("system/sm"),
                Path::new("vaults/4vAuLt0001/sm"),
                false,
            ),
            "mismatched canonical relative path must fail exact component parity"
        );

        let _ = fs::remove_dir_all(cache_root.as_path());
    }

    #[cfg(unix)]
    #[test]
    fn clear_vault_cache_and_evict_reject_symlinked_root_and_vaults_dir_without_external_deletion()
    {
        use std::os::unix::fs::symlink;

        let base = unique_cache_dir("symlink-root-and-vaults");
        let victim = base.join("victim");
        let victim_vault_sm = victim.join("vaults").join("4vAuLt0001").join("sm");
        fs::create_dir_all(&victim_vault_sm).expect("create victim vault sm");
        let victim_png = victim_vault_sm.join(format!("{}.png", "a".repeat(64)));
        let png = valid_png_bytes();
        fs::write(&victim_png, &png).expect("write victim png");

        let tracker = CacheQuotaTracker::new();

        // 1. Symlinked cache_root must never delete or evict files inside victim.
        let linked_root = base.join("linked-cache-root");
        symlink(&victim, &linked_root).expect("symlink cache_root");
        let clear_root_report = clear_vault_cache(&linked_root, "4vAuLt0001", &tracker);
        assert_eq!(clear_root_report.removed_entries, 0);
        assert_eq!(
            evict_lru_if_over_quota(&linked_root, 1, Path::new("none"), None),
            0
        );
        assert!(
            victim_png.is_file(),
            "symlinked cache_root must never delete external thumbnail files"
        );

        // 2. Real cache_root with symlinked `vaults/` must never delete or evict files inside victim.
        let real_root = base.join("real-cache-root");
        fs::create_dir_all(&real_root).expect("create real cache root");
        symlink(victim.join("vaults"), real_root.join("vaults")).expect("symlink vaults dir");
        let clear_vaults_report = clear_vault_cache(&real_root, "4vAuLt0001", &tracker);
        assert_eq!(clear_vaults_report.removed_entries, 0);
        assert_eq!(
            evict_lru_if_over_quota(&real_root, 1, Path::new("none"), None),
            0
        );
        assert!(
            victim_png.is_file(),
            "symlinked cache_root/vaults must never delete external thumbnail files"
        );

        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn read_cached_png_header_reads_exact_length_and_dimensions_and_prunes_corrupt_entries() {
        let cache_root = unique_cache_dir("head-fastpath");
        let tracker = CacheQuotaTracker::new();
        let png = valid_png_bytes();
        let domain = ThumbnailDomain::Vault {
            vault_id: "head-vault".to_owned(),
        };
        let valid_key = "1".repeat(64);
        write_cached_png(
            &cache_root,
            &domain,
            ThumbnailBucket::Md,
            &valid_key,
            &png,
            10_000,
            &tracker,
        )
        .expect("write cached png");

        let header =
            read_cached_png_header(&cache_root, &domain, ThumbnailBucket::Md, &valid_key, None)
                .expect("header fast-path must match valid cached png");
        assert_eq!(header.byte_len, u64::try_from(png.len()).unwrap_or(0));
        assert_eq!((header.width, header.height), (2, 2));

        // Corrupt trailing IEND chunk must fail validation and delete the corrupt regular file.
        let bad_tail_key = "2".repeat(64);
        let mut bad_tail_png = png.clone();
        if let Some(last) = bad_tail_png.last_mut() {
            *last ^= 0xFF;
        }
        let bad_tail_path =
            resolve_cache_file_path(&cache_root, &domain, ThumbnailBucket::Md, &bad_tail_key)
                .expect("resolve bad tail path");
        fs::write(&bad_tail_path, &bad_tail_png).expect("write bad tail png");
        assert!(
            read_cached_png_header(
                &cache_root,
                &domain,
                ThumbnailBucket::Md,
                &bad_tail_key,
                None
            )
            .is_none(),
            "corrupt IEND trailer must be rejected by header fast path"
        );
        assert!(
            !bad_tail_path.exists(),
            "corrupt regular cache entry must be purged on header miss"
        );

        // Truncated file below MIN_CACHED_PNG_BYTES must fail validation and be removed.
        let short_key = "3".repeat(64);
        let short_path =
            resolve_cache_file_path(&cache_root, &domain, ThumbnailBucket::Md, &short_key)
                .expect("resolve short path");
        fs::write(&short_path, b"\x89PNG\r\n\x1a\nshort").expect("write short file");
        assert!(read_cached_png_header(
            &cache_root,
            &domain,
            ThumbnailBucket::Md,
            &short_key,
            None
        )
        .is_none());
        assert!(!short_path.exists());

        let _ = fs::remove_dir_all(cache_root);
    }

    #[cfg(unix)]
    #[test]
    fn read_cached_png_header_rejects_symlinks_without_unlinking_external_files() {
        use std::os::unix::fs::symlink;

        let base = unique_cache_dir("head-symlink");
        let cache_root = base.join("cache");
        let outside = base.join("outside");
        fs::create_dir_all(&outside).expect("create outside dir");
        let outside_file = outside.join("external.png");
        fs::write(&outside_file, b"not-a-png").expect("write outside file");

        let domain = ThumbnailDomain::Vault {
            vault_id: "sym-vault".to_owned(),
        };
        let key = "4".repeat(64);
        let linked = resolve_cache_file_path(&cache_root, &domain, ThumbnailBucket::Sm, &key)
            .expect("resolve linked path");
        fs::create_dir_all(linked.parent().expect("parent")).expect("create bucket dir");
        symlink(&outside_file, &linked).expect("create symlink");

        assert!(
            read_cached_png_header(&cache_root, &domain, ThumbnailBucket::Sm, &key, None).is_none(),
            "symlinked cache entry must be rejected by read_cached_png_header"
        );
        assert!(
            outside_file.exists(),
            "external symlink target must never be unlinked"
        );
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn stale_cache_hit_touches_mtime_for_true_lru_and_eviction_sweeps_old_tmp_orphans() {
        let cache_root = unique_cache_dir("lru-touch-and-tmp-sweep");
        let tracker = CacheQuotaTracker::new();
        let png = valid_png_bytes();
        let domain = ThumbnailDomain::System;
        let key = "9".repeat(64);
        write_cached_png(
            &cache_root,
            &domain,
            ThumbnailBucket::Sm,
            &key,
            &png,
            100_000,
            &tracker,
        )
        .expect("write cached png");
        let cached_path = resolve_cache_file_path(&cache_root, &domain, ThumbnailBucket::Sm, &key)
            .expect("resolve cached path");

        // Backdate cached PNG by 120 seconds (> 60s threshold) and verify read refreshes mtime.
        let backdated = SystemTime::now()
            .checked_sub(Duration::from_secs(120))
            .expect("backdated timestamp");
        fs::OpenOptions::new()
            .write(true)
            .open(&cached_path)
            .expect("open cached png")
            .set_modified(backdated)
            .expect("backdate cached png");

        let hit = read_cached_png(&cache_root, &domain, ThumbnailBucket::Sm, &key, None);
        assert!(hit.is_some(), "stale cached entry must still read as hit");
        let refreshed_mtime = fs::metadata(&cached_path)
            .expect("stat cached png")
            .modified()
            .expect("modified time");
        assert!(
            refreshed_mtime > backdated,
            "cache hit older than 60s must refresh mtime for true LRU"
        );

        // Place one stale (>10 min) orphan and one fresh file under `.tmp/`, then run eviction.
        let tmp_dir = cache_root.join(STAGING_SUBDIRECTORY);
        fs::create_dir_all(&tmp_dir).expect("create .tmp dir");
        let stale_orphan = tmp_dir.join("thumb-stale-orphan.png");
        let fresh_staging = tmp_dir.join("thumb-fresh.png");
        fs::write(&stale_orphan, b"orphan").expect("write stale orphan");
        fs::write(&fresh_staging, b"fresh").expect("write fresh staging");
        let old_tmp_time = SystemTime::now()
            .checked_sub(Duration::from_secs(700))
            .expect("old tmp timestamp");
        fs::OpenOptions::new()
            .write(true)
            .open(&stale_orphan)
            .expect("open stale orphan")
            .set_modified(old_tmp_time)
            .expect("backdate stale orphan");

        let _ = evict_lru_if_over_quota(&cache_root, 100_000, &cached_path, None);
        assert!(
            !stale_orphan.exists(),
            "orphaned .tmp staging file older than 10 minutes must be swept during quota eviction"
        );
        assert!(
            fresh_staging.exists(),
            "fresh .tmp staging file must remain intact during quota eviction"
        );

        let _ = fs::remove_dir_all(cache_root);
    }
}
