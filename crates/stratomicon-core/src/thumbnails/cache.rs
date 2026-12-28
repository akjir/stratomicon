// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Disposable device-local thumbnail disk cache (`vault/` and `system/` partitions), symlink-safe
//! atomic staging writes, LRU disk-quota eviction, singleflight deduplication, and bounded worker
//! concurrency control.

use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_library::{
    is_valid_sha256_hex, sanitize_png_thumbnail, SanitizedPng, ThumbnailBucket,
};

use crate::error::CoreError;
use crate::fs_util::{
    ensure_dir_not_symlinked, is_symlink_or_reparse_point, read_regular_file_bounded_bytes,
    write_bytes_atomically,
};

use super::types::{ThumbnailCacheStats, ThumbnailClearReport, ThumbnailDomain};

/// Maximum concurrent thumbnail generation jobs permitted on Android.
#[cfg(target_os = "android")]
const MAX_CONCURRENT_THUMBNAIL_JOBS: usize = 2;

/// Maximum concurrent thumbnail generation jobs permitted on desktop.
#[cfg(not(target_os = "android"))]
const MAX_CONCURRENT_THUMBNAIL_JOBS: usize = 4;

/// Relative subdirectory inside the cache root holding short-lived staging output PNGs.
const STAGING_SUBDIRECTORY: &str = ".tmp";

/// Relative subdirectory inside the cache root holding out-of-vault desktop `system_fs` thumbnails.
const SYSTEM_PARTITION_SUBDIRECTORY: &str = "system";

/// Relative subdirectory inside the cache root holding per-vault thumbnails.
const VAULT_PARTITION_SUBDIRECTORY: &str = "vault";

/// Monotonic sequence counter for collision-free staging filenames.
static STAGING_FILE_SEQ: AtomicU64 = AtomicU64::new(1);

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
        ensure_safe_directory(cache_root)?;
        let tmp_dir = cache_root.join(STAGING_SUBDIRECTORY);
        ensure_safe_directory(&tmp_dir)?;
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

/// Shared leader completion state delivered to concurrent singleflight followers.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum SingleflightOutcome {
    /// Leader wrote a sanitized PNG to disk cache; followers can read directly from disk.
    Cached,
    /// Leader confirmed the file type has no thumbnail provider; followers avoid redundant spawns.
    Unsupported { animated: bool, mime_type: String },
    /// Leader failed or panicked without publishing a reusable result.
    Failed,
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
                    Err(_) => return SingleflightOutcome::Failed,
                }
            }
            guard.clone().unwrap_or(SingleflightOutcome::Failed)
        } else {
            SingleflightOutcome::Failed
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
                *guard = Some(SingleflightOutcome::Failed);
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

/// Removes every cached thumbnail file across both `vault/` and `system/` partitions and `.tmp/`.
///
/// # Errors
///
/// Returns [`CoreError`] if directory inspection fails on an existing symlinked root.
pub(crate) fn clear_all_cache(cache_root: &Path) -> Result<ThumbnailClearReport, CoreError> {
    if !cache_root.exists() {
        return Ok(ThumbnailClearReport::default());
    }
    ensure_dir_not_symlinked(cache_root, "thumbnail cache root must not be a symlink")?;
    let mut report = ThumbnailClearReport::default();
    remove_partition_files(&cache_root.join(VAULT_PARTITION_SUBDIRECTORY), &mut report);
    remove_partition_files(&cache_root.join(SYSTEM_PARTITION_SUBDIRECTORY), &mut report);
    remove_partition_files(&cache_root.join(STAGING_SUBDIRECTORY), &mut report);
    Ok(report)
}

/// Removes all cached thumbnails belonging strictly to `vault_id`.
pub(crate) fn clear_vault_cache(cache_root: &Path, vault_id: &str) -> ThumbnailClearReport {
    let mut report = ThumbnailClearReport::default();
    if !is_safe_partition_segment(vault_id) || !cache_root.exists() {
        return report;
    }
    let vault_dir = cache_root.join(VAULT_PARTITION_SUBDIRECTORY).join(vault_id);
    remove_partition_files(&vault_dir, &mut report);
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

/// Reads and re-verifies a cached sanitized PNG thumbnail from disk, returning `None` on miss
/// or deleting any corrupted/tampered entry cleanly.
#[must_use]
pub(crate) fn read_cached_png(
    cache_root: &Path,
    domain: &ThumbnailDomain,
    bucket: ThumbnailBucket,
    cache_key: &str,
) -> Option<SanitizedPng> {
    let path = resolve_cache_file_path(cache_root, domain, bucket, cache_key)?;
    let bytes = match read_regular_file_bounded_bytes(&path, bucket.max_output_bytes(), |_, _| {
        CoreError::ThumbnailInvalidOutput
    }) {
        Ok(data) => data,
        Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => return None,
        Err(_) => {
            let _ = fs::remove_file(&path);
            return None;
        }
    };
    if let Ok(valid) = sanitize_png_thumbnail(&bytes, bucket.max_output_bytes()) {
        Some(valid)
    } else {
        let _ = fs::remove_file(&path);
        None
    }
}

/// Atomically writes validated PNG bytes into the segregated disk cache and evicts oldest entries
/// if cumulative cache size exceeds `max_cache_bytes`.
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
) -> Result<(), CoreError> {
    let Some(target_path) = resolve_cache_file_path(cache_root, domain, bucket, cache_key) else {
        return Err(CoreError::ThumbnailInvalidOutput);
    };
    ensure_safe_directory(cache_root)?;
    if let Some(parent) = target_path.parent() {
        ensure_safe_ancestor_chain(cache_root, parent)?;
    }
    write_bytes_atomically(
        &target_path,
        ".thumb-",
        ".tmp",
        png_bytes,
        true,
        CoreError::ThumbnailInvalidOutput,
    )?;
    evict_lru_if_over_quota(cache_root, max_cache_bytes, &target_path);
    Ok(())
}

/// Collects regular non-symlink `.png` files recursively beneath `root` without following symlinks.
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
            if meta.file_type().is_symlink() {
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

/// Creates `directory` if absent and verifies it is a real non-symlinked directory.
fn ensure_safe_directory(directory: &Path) -> Result<(), CoreError> {
    if directory.exists() {
        ensure_dir_not_symlinked(directory, "thumbnail cache directory must not be a symlink")?;
        if !directory.is_dir() {
            return Err(CoreError::Io(std::io::Error::new(
                ErrorKind::InvalidInput,
                "thumbnail cache path is not a directory",
            )));
        }
        return Ok(());
    }
    fs::create_dir_all(directory)?;
    ensure_dir_not_symlinked(directory, "thumbnail cache directory must not be a symlink")?;
    Ok(())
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
        ensure_safe_directory(&current)?;
    }
    Ok(())
}

/// Evicts oldest cached PNGs across both partitions when cumulative bytes exceed `max_cache_bytes`.
fn evict_lru_if_over_quota(cache_root: &Path, max_cache_bytes: u64, protect_path: &Path) {
    if max_cache_bytes == 0 {
        return;
    }
    let mut entries = Vec::new();
    collect_png_files(&cache_root.join(VAULT_PARTITION_SUBDIRECTORY), &mut entries);
    collect_png_files(
        &cache_root.join(SYSTEM_PARTITION_SUBDIRECTORY),
        &mut entries,
    );
    let mut total_bytes: u64 = entries
        .iter()
        .fold(0_u64, |acc, item| acc.saturating_add(item.size_bytes));
    if total_bytes <= max_cache_bytes {
        return;
    }

    let target_bytes = max_cache_bytes.saturating_mul(9) / 10;
    entries.sort_unstable_by_key(|item| item.modified_ns);
    for entry in entries {
        if total_bytes <= target_bytes {
            break;
        }
        if entry.path == protect_path {
            continue;
        }
        if fs::remove_file(&entry.path).is_ok() {
            total_bytes = total_bytes.saturating_sub(entry.size_bytes);
        }
    }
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
            if meta.file_type().is_symlink() {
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
        )
        .expect("write first entry");
        thread::sleep(Duration::from_millis(15));
        write_cached_png(
            &cache_root,
            &ThumbnailDomain::System,
            ThumbnailBucket::Sm,
            &key_sys,
            &png,
            10_000,
        )
        .expect("write system entry");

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
        )
        .expect("write third entry triggering lru eviction");

        assert!(
            read_cached_png(&cache_root, &vault_domain, ThumbnailBucket::Sm, &key_one).is_none(),
            "oldest entry must be evicted when over quota"
        );
        assert!(
            read_cached_png(&cache_root, &vault_domain, ThumbnailBucket::Sm, &key_two).is_some(),
            "newly written entry must be preserved"
        );

        // Vault-scoped clear must not touch system partition.
        let cleared = clear_vault_cache(&cache_root, "vault-one");
        assert_eq!(cleared.removed_entries, 1);
        assert!(
            read_cached_png(
                &cache_root,
                &ThumbnailDomain::System,
                ThumbnailBucket::Sm,
                &key_sys
            )
            .is_some(),
            "system partition must remain intact after vault clear"
        );

        let cleared_all = clear_all_cache(&cache_root).expect("clear all cache");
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

        assert!(read_cached_png(&cache_root, &domain, ThumbnailBucket::Sm, &key).is_none());
        assert!(!path.exists(), "corrupt cache entry must be removed");
        let _ = fs::remove_dir_all(cache_root);
    }
}
