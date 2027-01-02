// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Symlink-safe, bounded, off-lock disk engine ([`CacheRuntime`]) backing Stratomicon's Cache API
//! across `LOCAL_CACHE` (`persistent`) and session-isolated `LOCAL_TEMP` (`temp`) roots.
//!
//! Each cache entry is stored atomically in a single self-describing `<sha256(key)>.entry` binary
//! envelope so case-insensitive filesystems never collide, headers can be scanned without reading
//! multi-megabyte payloads, and partial/corrupt files fail closed as clean cache misses.

use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{ErrorKind, Read};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use stratomicon_library::sha256_hex;
use stratomicon_plugin::PluginError;

use crate::error::CoreError;
use crate::fs_util::{
    ensure_dir_not_symlinked, ensure_non_symlink_directory, is_symlink_or_reparse_point,
    open_regular_file_nofollow, segments_eq_case_insensitive, strip_path_prefix_with_case,
    write_bytes_atomically_no_sync,
};
use crate::logging::{DeferredLogQueue, LogLevel, LogSubsystem};
use crate::storage::layout::{
    ensure_private_temp_directory, is_valid_plugin_scope_id, purge_vault_under_roots,
};

use super::types::{
    validate_cache_content_type, validate_cache_key, validate_cache_prefix,
    validate_vault_partition_key, CacheClearReport, CacheClearScope, CacheDeleteReport, CacheEntry,
    CacheEntryMeta, CacheListResult, CacheNamespace, CacheScope, CacheStats,
    PluginCachePartitionStats, PluginCacheStats, DEFAULT_CACHE_CONTENT_TYPE,
    MAX_CACHE_CONTENT_TYPE_BYTES, MAX_CACHE_ENTRIES_PER_NAMESPACE, MAX_CACHE_KEY_BYTES,
    MAX_VAULT_CACHE_TOTAL_BYTES, MAX_VAULT_TEMP_CACHE_TOTAL_BYTES,
};

/// File extension used for self-describing atomic cache envelopes.
const CACHE_ENTRY_EXTENSION: &str = ".entry";

/// Fixed binary header framing size excluding variable `key`, `content_type`, and `payload` bytes.
/// Layout: `magic(5) + key_len(2) + content_type_len(2) + updated_at_ms(8) + payload_len(4) = 21`.
const CACHE_ENVELOPE_FIXED_HEADER_BYTES: usize = 21;

/// Binary magic + format version (`SCAC\x01`) starting every `.entry` cache file.
const CACHE_ENVELOPE_MAGIC: [u8; 5] = *b"SCAC\x01";

/// Minimum elapsed age before a cache hit refreshes `mtime` for true LRU retention.
const CACHE_HIT_LRU_TOUCH_THRESHOLD: Duration = Duration::from_secs(60);

/// Maximum serialized header bytes read when scanning entry metadata for `list()` or `get()`.
const MAX_CACHE_HEADER_BYTES: usize =
    CACHE_ENVELOPE_FIXED_HEADER_BYTES + MAX_CACHE_KEY_BYTES + MAX_CACHE_CONTENT_TYPE_BYTES;

/// Maximum directory entries inspected during a single stale-session GC pass under `LOCAL_TEMP`.
const MAX_STALE_SESSION_SCAN_ENTRIES: usize = 256;

/// Maximum directory entries inspected when enumerating vaults or plugin partitions for telemetry.
const MAX_TELEMETRY_SCAN_DIRS: usize = 256;

/// Maximum `(vault, scope, namespace)` quota estimates retained in memory before reset.
const MAX_TRACKED_NAMESPACES: usize = 256;

/// Maximum `(vault, scope)` vault-level quota estimates retained in memory before reset.
const MAX_TRACKED_VAULTS: usize = 64;

/// Percentage of quota (`85%`) above which `put()` forces exact disk LRU reconciliation.
const QUOTA_EVICT_TRIGGER_PERCENT: u64 = 85;

/// Number of below-quota writes between periodic exact disk reconciliation walks.
const QUOTA_RECONCILE_CADENCE: u64 = 64;

/// Heartbeat filename maintained inside `LOCAL_TEMP/<session_id>/` for non-Linux liveness checks.
const SESSION_HEARTBEAT_FILE_NAME: &str = ".session-alive";

/// Minimum interval (`60s`) between `.session-alive` heartbeat refreshes.
const SESSION_HEARTBEAT_INTERVAL_SECS: u64 = 60;

/// Fallback age threshold (`24h`) for purging unrecognized stale temp sessions on platforms without `/proc`.
const STALE_SESSION_MAX_AGE: Duration = Duration::from_hours(24);

/// Subdirectory prefix naming per-process ephemeral session directories inside `LOCAL_TEMP`.
const TEMP_SESSION_DIR_PREFIX: &str = "session-";

/// Partition directory holding per-vault cache trees (`vaults/<vault_key>/`).
const VAULTS_PARTITION_SUBDIRECTORY: &str = "vaults";

/// Windows `FILE_FLAG_OPEN_REPARSE_POINT` flag opening reparse points without dereferencing.
#[cfg(windows)]
const WINDOWS_FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

/// Windows `FILE_WRITE_ATTRIBUTES` access mask permitting `set_modified` without data write access.
#[cfg(windows)]
const WINDOWS_FILE_WRITE_ATTRIBUTES: u32 = 0x0100;

/// Monotonic sequence distinguishing multiple [`CacheRuntime`] instances within one OS process.
static SESSION_SEQ: AtomicU64 = AtomicU64::new(1);

/// Snapshot of vault epoch and plugin generation verified under [`CacheRuntime`]'s I/O lock to
/// block stale or revoked off-lock plugin cache operations.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CacheAccessGuard {
    /// Optional explicit vault lifecycle epoch requested by the caller.
    pub expected_vault_epoch: Option<u64>,
    /// Plugin identifier owning the guarded cache operation.
    pub plugin_id: String,
    /// Plugin registry generation captured when access was prepared.
    pub prepared_plugin_generation: u64,
    /// Active vault lifecycle epoch captured when access was prepared.
    pub prepared_vault_epoch: u64,
}

/// Parameters governing one atomic, quota-checked cache write on [`CacheRuntime::put`].
pub struct CacheWriteParams<'a> {
    /// Optional explicit bare MIME content type (defaults to `application/octet-stream`).
    pub content_type: Option<&'a str>,
    /// Raw opaque payload bytes to persist.
    pub data: &'a [u8],
    /// Validated cache key within `namespace`.
    pub key: &'a str,
    /// Maximum single-entry payload bytes permitted for this caller (`Core` vs `External`).
    pub max_entry_bytes: usize,
    /// Isolated owner namespace (`core/<subsystem>` or `plugins/<plugin_id>`).
    pub namespace: &'a CacheNamespace,
    /// Per-scope byte quota enforced on `namespace` via LRU eviction.
    pub namespace_quota_bytes: u64,
    /// Storage lifetime partition (`persistent` vs `temp`).
    pub scope: CacheScope,
    /// Wall-clock Unix epoch timestamp in milliseconds recorded in entry metadata.
    pub updated_at_ms: u64,
    /// Active vault partition key (`<vault_id>` or `path-<16-hex>`).
    pub vault_key: &'a str,
}

/// Pre-validated context prepared under a short `CoreApi` lock so `CoreBridge` executes plugin
/// cache disk I/O strictly off the writer mutex while re-checking epoch and plugin generation.
#[derive(Clone)]
pub struct PreparedPluginCacheAccess {
    /// Optional explicit vault lifecycle epoch requested by the caller.
    pub expected_vault_epoch: Option<u64>,
    /// Maximum single entry payload bytes permitted for this plugin (`Core` vs `External`).
    pub max_entry_bytes: usize,
    /// Validated plugin namespace (`plugins/<plugin_id>`).
    pub namespace: CacheNamespace,
    /// Plugin identifier owning this access handle.
    pub plugin_id: String,
    /// Plugin registry generation captured when access was prepared.
    pub prepared_plugin_generation: u64,
    /// Active vault lifecycle epoch captured when access was prepared.
    pub prepared_vault_epoch: u64,
    /// Per-scope namespace byte quota (`Core` vs `External`).
    pub quota_bytes: u64,
    /// Thread-safe cache runtime handle.
    pub runtime: Arc<CacheRuntime>,
    /// Current wall-clock Unix epoch timestamp in milliseconds for write metadata.
    pub updated_at_ms: u64,
    /// Partition key identifying the currently open vault (`<vault_id>` or `path-<16-hex>`).
    pub vault_key: String,
}

impl PreparedPluginCacheAccess {
    /// Builds a [`CacheAccessGuard`] snapshot for off-lock epoch and plugin verification.
    #[must_use]
    pub fn access_guard(&self) -> CacheAccessGuard {
        CacheAccessGuard {
            expected_vault_epoch: self.expected_vault_epoch,
            plugin_id: self.plugin_id.clone(),
            prepared_plugin_generation: self.prepared_plugin_generation,
            prepared_vault_epoch: self.prepared_vault_epoch,
        }
    }
}

/// Thread-safe, off-lock cache storage engine shared between [`crate::CoreApi`] and `CoreBridge`.
///
/// Lock acquisition strictly follows the hierarchy:
/// `1. lifecycle_gate` -> `2. eviction_lock` -> `3. io_state` -> `4. roots`.
/// Data reads/writes acquire `lifecycle_gate.read()` so concurrent key I/O runs in parallel off
/// `io_state`, while destructive/epoch transitions acquire `lifecycle_gate.write()`.
pub struct CacheRuntime {
    eviction_lock: Mutex<()>,
    io_state: Mutex<CacheIoState>,
    last_temp_heartbeat_secs: AtomicU64,
    lifecycle_gate: RwLock<()>,
    live_plugin_generation: Arc<AtomicU64>,
    live_vault_epoch: Arc<AtomicU64>,
    log_queue: Option<DeferredLogQueue>,
    #[cfg(test)]
    namespace_reconcile_walks: AtomicU64,
    roots: RwLock<CacheRoots>,
    session_id: String,
    #[cfg(test)]
    vault_reconcile_walks: AtomicU64,
}

impl CacheRuntime {
    /// Creates an unconfigured [`CacheRuntime`] with a unique process-local session identifier.
    #[must_use]
    pub fn new() -> Self {
        Self::create(None)
    }

    /// Creates a [`CacheRuntime`] wired to `log_queue` for diagnostic logging of evictions and sweeps.
    #[must_use]
    pub(crate) fn with_log_queue(log_queue: DeferredLogQueue) -> Self {
        Self::create(Some(log_queue))
    }

    /// Advances the live plugin generation counter under an exclusive lifecycle barrier so
    /// in-flight off-lock plugin cache calls serialize cleanly against plugin disable or uninstall.
    pub(crate) fn bump_plugin_generation(&self) {
        let _lifecycle = self
            .lifecycle_gate
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        self.live_plugin_generation.fetch_add(1, Ordering::AcqRel);
    }

    /// Idempotently removes this runtime's active `LOCAL_TEMP/<session_id>` directory under an
    /// exclusive lifecycle barrier and clears tracked temp quota estimates.
    pub fn cleanup_temp_session(&self) {
        let _lifecycle = self
            .lifecycle_gate
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        let (_, temp_root) = self.snapshot_roots();
        if let Some(root) = temp_root {
            let session_dir = root.join(&self.session_id);
            remove_contained_subdir_best_effort(&root, &session_dir);
        }
        self.last_temp_heartbeat_secs.store(0, Ordering::Release);
        let mut state = self.io_state.lock().unwrap_or_else(PoisonError::into_inner);
        state.clear_scope(CacheScope::Temp, None);
    }

    /// Clears cache entries across the requested scope (`persistent`, `temp`, or `all`), optionally
    /// limited to a single `vault_key`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the target root is symlinked or `vault_key` is invalid.
    pub fn clear_all(
        &self,
        scope: CacheClearScope,
        vault_key_filter: Option<&str>,
    ) -> Result<CacheClearReport, CoreError> {
        if let Some(vault_key) = vault_key_filter {
            validate_vault_partition_key(vault_key)?;
        }
        let _lifecycle = self
            .lifecycle_gate
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        let (cache_root, temp_root) = self.snapshot_roots();
        let mut removed_entries: usize = 0;
        let mut removed_bytes: u64 = 0;

        if matches!(scope, CacheClearScope::Persistent | CacheClearScope::All) {
            if let Some(root) = cache_root.as_deref() {
                let (entries, bytes) = clear_partition_root(root, vault_key_filter)?;
                removed_entries = removed_entries.saturating_add(entries);
                removed_bytes = removed_bytes.saturating_add(bytes);
            }
            let mut state = self.io_state.lock().unwrap_or_else(PoisonError::into_inner);
            state.clear_scope(CacheScope::Persistent, vault_key_filter);
        }
        if matches!(scope, CacheClearScope::Temp | CacheClearScope::All) {
            if let Some(temp_base) = temp_root.as_deref() {
                ensure_dir_not_symlinked(
                    temp_base,
                    "LOCAL_TEMP root must not be a symbolic link.",
                )?;
                let session_dir = temp_base.join(&self.session_id);
                let (entries, bytes) = clear_partition_root(&session_dir, vault_key_filter)?;
                removed_entries = removed_entries.saturating_add(entries);
                removed_bytes = removed_bytes.saturating_add(bytes);
            }
            let mut state = self.io_state.lock().unwrap_or_else(PoisonError::into_inner);
            state.clear_scope(CacheScope::Temp, vault_key_filter);
        }

        Ok(CacheClearReport {
            removed_bytes,
            removed_entries,
            scope,
        })
    }

    /// Clears all `.entry` files inside one isolated `(vault_key, namespace)` across `scope`
    /// after verifying `guard` under `io_state`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`], [`CoreError::Plugin`] (`PluginDisabled`), or I/O error.
    pub fn clear_checked(
        &self,
        vault_key: &str,
        scope: CacheClearScope,
        namespace: &CacheNamespace,
        guard: &CacheAccessGuard,
    ) -> Result<CacheClearReport, CoreError> {
        self.clear_namespace_impl(vault_key, scope, namespace, Some(guard))
    }

    /// Clears all `.entry` files inside one isolated `(vault_key, namespace)` across `scope`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `vault_key` is invalid or any ancestor directory is a symlink.
    pub fn clear_namespace(
        &self,
        vault_key: &str,
        scope: CacheClearScope,
        namespace: &CacheNamespace,
    ) -> Result<CacheClearReport, CoreError> {
        self.clear_namespace_impl(vault_key, scope, namespace, None)
    }

    /// Returns the current live plugin generation counter observed by this cache runtime.
    #[must_use]
    pub(crate) fn current_plugin_generation(&self) -> u64 {
        self.live_plugin_generation.load(Ordering::Acquire)
    }

    /// Deletes one validated cache key from `(vault_key, scope, namespace)`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid key/vault key, symlink detection, or disk I/O error.
    pub fn delete(
        &self,
        vault_key: &str,
        scope: CacheScope,
        namespace: &CacheNamespace,
        key: &str,
    ) -> Result<CacheDeleteReport, CoreError> {
        self.delete_impl(
            CacheTarget {
                namespace,
                scope,
                vault_key,
            },
            key,
            None,
        )
    }

    /// Deletes one validated cache key from `(vault_key, scope, namespace)` after verifying
    /// `guard` under `io_state`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`], [`CoreError::Plugin`] (`PluginDisabled`), or I/O error.
    pub fn delete_checked(
        &self,
        vault_key: &str,
        scope: CacheScope,
        namespace: &CacheNamespace,
        key: &str,
        guard: &CacheAccessGuard,
    ) -> Result<CacheDeleteReport, CoreError> {
        self.delete_impl(
            CacheTarget {
                namespace,
                scope,
                vault_key,
            },
            key,
            Some(guard),
        )
    }

    /// Reads one validated cache entry from `(vault_key, scope, namespace)` using single-allocation
    /// streaming header/payload decoding, refreshing `mtime` on stale hits and safely unlinking
    /// confirmed corrupt files under `io_state`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid key/vault key, symlink detection, or unexpected I/O error.
    pub fn get(
        &self,
        vault_key: &str,
        scope: CacheScope,
        namespace: &CacheNamespace,
        key: &str,
        max_entry_bytes: usize,
    ) -> Result<Option<CacheEntry>, CoreError> {
        self.get_inner(
            CacheTarget {
                namespace,
                scope,
                vault_key,
            },
            key,
            max_entry_bytes,
            None,
        )
    }

    /// Reads one validated cache entry after verifying `guard` under a shared lifecycle read lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`], [`CoreError::Plugin`] (`PluginDisabled`), or I/O error.
    pub fn get_checked(
        &self,
        vault_key: &str,
        scope: CacheScope,
        namespace: &CacheNamespace,
        key: &str,
        max_entry_bytes: usize,
        guard: &CacheAccessGuard,
    ) -> Result<Option<CacheEntry>, CoreError> {
        self.get_inner(
            CacheTarget {
                namespace,
                scope,
                vault_key,
            },
            key,
            max_entry_bytes,
            Some(guard),
        )
    }

    /// Inspects the validated payload byte length of one cache entry by reading only its leading
    /// header bytes without allocating the payload or deleting oversized entries.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid key/vault key or symlinked ancestor directory.
    pub fn inspect_entry_size(
        &self,
        vault_key: &str,
        scope: CacheScope,
        namespace: &CacheNamespace,
        key: &str,
    ) -> Result<Option<u64>, CoreError> {
        validate_vault_partition_key(vault_key)?;
        validate_cache_key(key)?;
        let Some((_, namespace_dir)) =
            self.resolve_existing_namespace_dir(vault_key, scope, namespace)?
        else {
            return Ok(None);
        };
        let file_name = entry_file_name_for_key(key);
        let entry_path = namespace_dir.join(&file_name);
        match read_entry_header_only(&entry_path, &file_name) {
            HeaderReadOutcome::Valid(meta) if meta.key == key => Ok(Some(meta.size_bytes)),
            HeaderReadOutcome::Valid(_)
            | HeaderReadOutcome::Corrupt(_)
            | HeaderReadOutcome::IoOrSymlink => Ok(None),
        }
    }

    /// Lists sorted metadata headers for entries in `(vault_key, scope, namespace)` matching
    /// optional `prefix` without reading full payloads into memory.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid prefix/vault key, symlink detection, or I/O error.
    pub fn list(
        &self,
        vault_key: &str,
        scope: CacheScope,
        namespace: &CacheNamespace,
        prefix: Option<&str>,
    ) -> Result<CacheListResult, CoreError> {
        self.list_inner(
            CacheTarget {
                namespace,
                scope,
                vault_key,
            },
            prefix,
            None,
        )
    }

    /// Lists sorted metadata headers after verifying `guard` under a shared lifecycle read lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`], [`CoreError::Plugin`] (`PluginDisabled`), or I/O error.
    pub fn list_checked(
        &self,
        vault_key: &str,
        scope: CacheScope,
        namespace: &CacheNamespace,
        prefix: Option<&str>,
        guard: &CacheAccessGuard,
    ) -> Result<CacheListResult, CoreError> {
        self.list_inner(
            CacheTarget {
                namespace,
                scope,
                vault_key,
            },
            prefix,
            Some(guard),
        )
    }

    /// Returns isolated persistent + temp usage statistics for one plugin in `vault_key`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `vault_key` or `plugin_id` is invalid or roots are symlinked.
    pub fn plugin_stats(
        &self,
        vault_key: &str,
        plugin_id: &str,
        quota_bytes: u64,
    ) -> Result<PluginCacheStats, CoreError> {
        self.plugin_stats_impl(vault_key, plugin_id, quota_bytes, None)
    }

    /// Returns isolated persistent + temp usage statistics for one plugin after verifying `guard`
    /// under `io_state`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`], [`CoreError::Plugin`] (`PluginDisabled`), or I/O error.
    pub fn plugin_stats_checked(
        &self,
        vault_key: &str,
        plugin_id: &str,
        quota_bytes: u64,
        guard: &CacheAccessGuard,
    ) -> Result<PluginCacheStats, CoreError> {
        self.plugin_stats_impl(vault_key, plugin_id, quota_bytes, Some(guard))
    }

    /// Best-effort purges `<LOCAL_CACHE>/vaults/<vault_key>` and `<LOCAL_TEMP>/*/vaults/<vault_key>`
    /// under an exclusive lifecycle barrier and invalidates tracked quota estimates for `vault_key`.
    pub fn purge_vault(&self, vault_key: &str) {
        if validate_vault_partition_key(vault_key).is_err() {
            return;
        }
        let _lifecycle = self
            .lifecycle_gate
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        let (cache_root, temp_root) = self.snapshot_roots();
        purge_vault_under_roots(cache_root.as_deref(), temp_root.as_deref(), vault_key);
        let mut state = self.io_state.lock().unwrap_or_else(PoisonError::into_inner);
        state.invalidate_vault(vault_key);
    }

    /// Atomically writes one cache entry under `(vault_key, scope, namespace)` after enforcing
    /// key/content-type validation, per-entry cap, non-symlink containment, and LRU quota eviction.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid input, oversized payload, quota overflow, symlink, or I/O error.
    pub fn put(&self, params: &CacheWriteParams<'_>) -> Result<CacheEntryMeta, CoreError> {
        self.put_with_vault_quota(params, None, default_vault_quota_for_scope(params.scope))
    }

    /// Atomically writes one cache entry after verifying `guard` under `io_state`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`], [`CoreError::Plugin`] (`PluginDisabled`), or I/O error.
    pub fn put_checked(
        &self,
        params: &CacheWriteParams<'_>,
        guard: &CacheAccessGuard,
    ) -> Result<CacheEntryMeta, CoreError> {
        self.put_with_vault_quota(
            params,
            Some(guard),
            default_vault_quota_for_scope(params.scope),
        )
    }

    /// Returns this runtime's unique per-session temp directory segment.
    #[must_use]
    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    /// Updates `LOCAL_CACHE` and `LOCAL_TEMP` root directories under an exclusive lifecycle barrier,
    /// removes any prior session directory safely, invalidates quota estimates, and sweeps stale
    /// dead-process temp session directories under the new `LOCAL_TEMP` root.
    pub fn set_roots(&self, cache_root: PathBuf, temp_root: PathBuf) {
        let _lifecycle = self
            .lifecycle_gate
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        let sweep_root = temp_root.clone();
        let previous_session_dir = {
            let mut guard = self.roots.write().unwrap_or_else(PoisonError::into_inner);
            let old_session = guard
                .temp_root
                .as_deref()
                .filter(|old| *old != temp_root.as_path())
                .map(|old| (old.to_path_buf(), old.join(&self.session_id)));
            guard.cache_root = Some(cache_root);
            guard.temp_root = Some(temp_root);
            old_session
        };
        if let Some((old_temp_root, old_session_dir)) = previous_session_dir {
            remove_contained_subdir_best_effort(&old_temp_root, &old_session_dir);
        }
        self.last_temp_heartbeat_secs.store(0, Ordering::Release);
        {
            let mut state = self.io_state.lock().unwrap_or_else(PoisonError::into_inner);
            state.invalidate_all();
        }
        sweep_stale_temp_sessions(&sweep_root, &self.session_id, self.log_queue.as_ref());
    }

    /// Collects host-wide and active-vault cache disk telemetry across `LOCAL_CACHE` and `LOCAL_TEMP`
    /// in a single pass per scope under a shared lifecycle read lock, verifying non-symlink
    /// ancestors on both roots.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `active_vault_key` is invalid or any inspected ancestor is symlinked.
    pub fn stats(&self, active_vault_key: Option<&str>) -> Result<CacheStats, CoreError> {
        if let Some(vault_key) = active_vault_key {
            validate_vault_partition_key(vault_key)?;
        }
        let _lifecycle = self
            .lifecycle_gate
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        let (cache_root, temp_root) = self.snapshot_roots();
        let mut stats = CacheStats {
            persistent_quota_bytes: MAX_VAULT_CACHE_TOTAL_BYTES,
            ..CacheStats::default()
        };
        let mut per_plugin: BTreeMap<String, PluginCachePartitionStats> = BTreeMap::new();

        if let Some(root) = cache_root.as_deref() {
            let persistent_scan =
                scan_partition_stats(root, active_vault_key, true, &mut per_plugin)?;
            stats.persistent_entries = persistent_scan.total_entries;
            stats.persistent_bytes = persistent_scan.total_bytes;
            stats.vault_persistent_entries = persistent_scan.active_vault_entries;
            stats.vault_persistent_bytes = persistent_scan.active_vault_bytes;
        }
        if let Some(temp_base) = temp_root.as_deref() {
            ensure_dir_not_symlinked(temp_base, "LOCAL_TEMP root must not be a symbolic link.")?;
            let session_root = temp_base.join(&self.session_id);
            let temp_scan =
                scan_partition_stats(&session_root, active_vault_key, false, &mut per_plugin)?;
            stats.temp_entries = temp_scan.total_entries;
            stats.temp_bytes = temp_scan.total_bytes;
            stats.vault_temp_entries = temp_scan.active_vault_entries;
            stats.vault_temp_bytes = temp_scan.active_vault_bytes;
        }

        stats.plugin_partitions = per_plugin.into_values().collect();
        Ok(stats)
    }

    /// Publishes the active vault lifecycle epoch under an exclusive lifecycle barrier so in-flight
    /// off-lock plugin cache calls serialize cleanly against vault open/close transitions.
    pub(crate) fn sync_vault_epoch(&self, epoch: u64) {
        let _lifecycle = self
            .lifecycle_gate
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        self.live_vault_epoch.store(epoch, Ordering::Release);
    }

    /// Internal constructor shared by [`CacheRuntime::new`] and [`CacheRuntime::with_log_queue`].
    fn create(log_queue: Option<DeferredLogQueue>) -> Self {
        let startup_nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0_u128, |duration| duration.as_nanos());
        let seq = SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
        let session_id = format!(
            "{TEMP_SESSION_DIR_PREFIX}{}-{startup_nanos:x}-{seq:x}",
            process::id()
        );
        Self {
            eviction_lock: Mutex::new(()),
            io_state: Mutex::new(CacheIoState::default()),
            last_temp_heartbeat_secs: AtomicU64::new(0),
            lifecycle_gate: RwLock::new(()),
            live_plugin_generation: Arc::new(AtomicU64::new(0)),
            live_vault_epoch: Arc::new(AtomicU64::new(0)),
            log_queue,
            #[cfg(test)]
            namespace_reconcile_walks: AtomicU64::new(0),
            roots: RwLock::new(CacheRoots {
                cache_root: None,
                temp_root: None,
            }),
            session_id,
            #[cfg(test)]
            vault_reconcile_walks: AtomicU64::new(0),
        }
    }

    /// Shared implementation for `clear_namespace` and `clear_checked`.
    fn clear_namespace_impl(
        &self,
        vault_key: &str,
        scope: CacheClearScope,
        namespace: &CacheNamespace,
        guard: Option<&CacheAccessGuard>,
    ) -> Result<CacheClearReport, CoreError> {
        validate_vault_partition_key(vault_key)?;
        let _lifecycle = self
            .lifecycle_gate
            .write()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(access_guard) = guard {
            self.verify_access_guard(access_guard)?;
        }
        let mut removed_entries: usize = 0;
        let mut removed_bytes: u64 = 0;

        if matches!(scope, CacheClearScope::Persistent | CacheClearScope::All) {
            if let Some((_, dir)) =
                self.resolve_existing_namespace_dir(vault_key, CacheScope::Persistent, namespace)?
            {
                let (entries, bytes) = remove_entry_files_in_dir(&dir)?;
                removed_entries = removed_entries.saturating_add(entries);
                removed_bytes = removed_bytes.saturating_add(bytes);
            }
            let mut state = self.io_state.lock().unwrap_or_else(PoisonError::into_inner);
            state.invalidate_namespace(vault_key, CacheScope::Persistent, namespace);
        }
        if matches!(scope, CacheClearScope::Temp | CacheClearScope::All) {
            if let Some((_, dir)) =
                self.resolve_existing_namespace_dir(vault_key, CacheScope::Temp, namespace)?
            {
                let (entries, bytes) = remove_entry_files_in_dir(&dir)?;
                removed_entries = removed_entries.saturating_add(entries);
                removed_bytes = removed_bytes.saturating_add(bytes);
            }
            let mut state = self.io_state.lock().unwrap_or_else(PoisonError::into_inner);
            state.invalidate_namespace(vault_key, CacheScope::Temp, namespace);
        }

        Ok(CacheClearReport {
            removed_bytes,
            removed_entries,
            scope,
        })
    }

    /// Shared implementation for `delete` and `delete_checked`.
    fn delete_impl(
        &self,
        target: CacheTarget<'_>,
        key: &str,
        guard: Option<&CacheAccessGuard>,
    ) -> Result<CacheDeleteReport, CoreError> {
        validate_vault_partition_key(target.vault_key)?;
        validate_cache_key(key)?;
        let _lifecycle = self
            .lifecycle_gate
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(access_guard) = guard {
            self.verify_access_guard(access_guard)?;
        }
        let Some((_, namespace_dir)) =
            self.resolve_existing_namespace_dir(target.vault_key, target.scope, target.namespace)?
        else {
            return Ok(CacheDeleteReport {
                deleted: false,
                key: key.to_owned(),
            });
        };
        let entry_path = namespace_dir.join(entry_file_name_for_key(key));
        let removed_bytes = delete_regular_entry_file(&entry_path)?;
        if let Some(bytes) = removed_bytes {
            let mut state = self.io_state.lock().unwrap_or_else(PoisonError::into_inner);
            state.record_removed(target.vault_key, target.scope, target.namespace, bytes);
        }
        Ok(CacheDeleteReport {
            deleted: removed_bytes.is_some(),
            key: key.to_owned(),
        })
    }

    /// Creates and validates the non-symlink directory chain for `(vault_key, scope, namespace)`,
    /// returning `(base_root, vault_dir, namespace_dir)`.
    fn ensure_namespace_dir(
        &self,
        vault_key: &str,
        scope: CacheScope,
        namespace: &CacheNamespace,
    ) -> Result<(PathBuf, PathBuf, PathBuf), CoreError> {
        let (cache_root, temp_root) = self.snapshot_roots();
        let base_root = match scope {
            CacheScope::Persistent => {
                let root = cache_root.ok_or(CoreError::InvalidVaultPathSegment)?;
                ensure_non_symlink_directory(
                    &root,
                    "LOCAL_CACHE root must be a non-symlink directory.",
                )?;
                root
            }
            CacheScope::Temp => {
                let root = temp_root.ok_or(CoreError::InvalidVaultPathSegment)?;
                ensure_private_temp_directory(&root)?;
                let session_dir = root.join(&self.session_id);
                ensure_non_symlink_directory(
                    &session_dir,
                    "LOCAL_TEMP session directory must not be a symbolic link.",
                )?;
                session_dir
            }
        };

        let partition_vaults_dir = base_root.join(VAULTS_PARTITION_SUBDIRECTORY);
        ensure_non_symlink_directory(
            &partition_vaults_dir,
            "Cache vaults partition directory must not be a symbolic link.",
        )?;
        let target_vault_dir = partition_vaults_dir.join(vault_key);
        ensure_non_symlink_directory(
            &target_vault_dir,
            "Vault cache directory must not be a symbolic link.",
        )?;
        let category_dir = target_vault_dir.join(namespace.category_segment());
        ensure_non_symlink_directory(
            &category_dir,
            "Cache category directory must not be a symbolic link.",
        )?;
        let namespace_dir = category_dir.join(namespace.owner_segment());
        ensure_non_symlink_directory(
            &namespace_dir,
            "Cache namespace directory must not be a symbolic link.",
        )?;

        let canonical_base = fs::canonicalize(&base_root)?;
        let canonical_namespace = fs::canonicalize(&namespace_dir)?;
        if strip_path_prefix_with_case(&canonical_namespace, &canonical_base, cfg!(windows))
            .is_none()
        {
            return Err(CoreError::InvalidVaultPathSegment);
        }
        Ok((base_root, target_vault_dir, namespace_dir))
    }

    /// Streaming single-allocation reader shared by `get` and `get_checked`, running disk I/O
    /// concurrently under `lifecycle_gate.read()` without holding `io_state`.
    fn get_inner(
        &self,
        target: CacheTarget<'_>,
        key: &str,
        max_entry_bytes: usize,
        guard: Option<&CacheAccessGuard>,
    ) -> Result<Option<CacheEntry>, CoreError> {
        let trace_span = self
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        validate_vault_partition_key(target.vault_key)?;
        validate_cache_key(key)?;
        let _lifecycle = self
            .lifecycle_gate
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(access_guard) = guard {
            self.verify_access_guard(access_guard)?;
        }
        let Some((base_root, namespace_dir)) =
            self.resolve_existing_namespace_dir(target.vault_key, target.scope, target.namespace)?
        else {
            self.log_cache_get_trace(trace_span, target.scope, false, 0);
            return Ok(None);
        };
        let file_name = entry_file_name_for_key(key);
        let entry_path = namespace_dir.join(&file_name);
        let max_file_bytes = u64::try_from(max_envelope_bytes(max_entry_bytes)).unwrap_or(u64::MAX);
        let (mut file, file_meta) = match open_regular_file_nofollow(&entry_path) {
            Ok(opened) => opened,
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => {
                self.log_cache_get_trace(trace_span, target.scope, false, 0);
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
        let identity = EntryFileIdentity::from_metadata(&file_meta);
        let file_len = file_meta.len();
        if file_len > max_file_bytes {
            drop(file);
            self.unlink_corrupt_entry_if_same(target, &file_name, identity);
            self.log_cache_get_trace(trace_span, target.scope, false, 0);
            return Ok(None);
        }

        let mut header_buf = [0_u8; MAX_CACHE_HEADER_BYTES];
        let header_read = read_up_to(&mut file, &mut header_buf)?;
        let Some((meta, payload_offset)) = decode_entry_header(&header_buf[..header_read]) else {
            drop(file);
            self.unlink_corrupt_entry_if_same(target, &file_name, identity);
            self.log_cache_get_trace(trace_span, target.scope, false, 0);
            return Ok(None);
        };
        if meta.key != key {
            drop(file);
            self.unlink_corrupt_entry_if_same(target, &file_name, identity);
            self.log_cache_get_trace(trace_span, target.scope, false, 0);
            return Ok(None);
        }
        let Ok(payload_len) = usize::try_from(meta.size_bytes) else {
            drop(file);
            self.unlink_corrupt_entry_if_same(target, &file_name, identity);
            self.log_cache_get_trace(trace_span, target.scope, false, 0);
            return Ok(None);
        };
        if payload_len > max_entry_bytes {
            drop(file);
            self.unlink_corrupt_entry_if_same(target, &file_name, identity);
            self.log_cache_get_trace(trace_span, target.scope, false, 0);
            return Ok(None);
        }
        let Some(expected_total) = u64::try_from(payload_offset)
            .ok()
            .and_then(|offset| offset.checked_add(meta.size_bytes))
        else {
            drop(file);
            self.unlink_corrupt_entry_if_same(target, &file_name, identity);
            self.log_cache_get_trace(trace_span, target.scope, false, 0);
            return Ok(None);
        };
        if file_len != expected_total {
            drop(file);
            self.unlink_corrupt_entry_if_same(target, &file_name, identity);
            self.log_cache_get_trace(trace_span, target.scope, false, 0);
            return Ok(None);
        }
        let already_read = header_read.saturating_sub(payload_offset);
        if already_read > payload_len {
            drop(file);
            self.unlink_corrupt_entry_if_same(target, &file_name, identity);
            self.log_cache_get_trace(trace_span, target.scope, false, 0);
            return Ok(None);
        }

        let mut data = Vec::with_capacity(payload_len);
        if let Some(prefix_payload) = header_buf.get(payload_offset..header_read) {
            data.extend_from_slice(prefix_payload);
        }
        if already_read < payload_len {
            data.resize(payload_len, 0);
            if let Err(error) = file.read_exact(&mut data[already_read..]) {
                if error.kind() == ErrorKind::UnexpectedEof {
                    drop(file);
                    self.unlink_corrupt_entry_if_same(target, &file_name, identity);
                    self.log_cache_get_trace(trace_span, target.scope, false, 0);
                    return Ok(None);
                }
                return Err(CoreError::Io(error));
            }
        }
        let mut trailing = [0_u8; 1];
        let trailing_read = read_up_to(&mut file, &mut trailing)?;
        if trailing_read > 0 {
            drop(file);
            self.unlink_corrupt_entry_if_same(target, &file_name, identity);
            self.log_cache_get_trace(trace_span, target.scope, false, 0);
            return Ok(None);
        }

        touch_cache_hit_if_stale(&file, &entry_path, &file_meta);
        if target.scope == CacheScope::Temp {
            self.maybe_touch_session_heartbeat(&base_root);
        }
        self.log_cache_get_trace(trace_span, target.scope, true, meta.size_bytes);
        Ok(Some(CacheEntry {
            content_type: meta.content_type,
            data,
            key: meta.key,
            size_bytes: meta.size_bytes,
            updated_at_ms: meta.updated_at_ms,
        }))
    }

    /// Emits a `Trace` span for `cache.get` when trace logging is active.
    fn log_cache_get_trace(
        &self,
        trace_span: Option<crate::logging::PerfTraceSpan>,
        scope: CacheScope,
        cache_hit: bool,
        bytes: u64,
    ) {
        if let (Some(queue), Some(span)) = (self.log_queue.as_ref(), trace_span) {
            span.finish_with(|duration_us, duration_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Core,
                    "cache.get",
                    None,
                    |fields| {
                        fields.insert("bytes".to_owned(), bytes.to_string());
                        fields.insert("cache_hit".to_owned(), cache_hit.to_string());
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("scope".to_owned(), scope.as_str().to_owned());
                    },
                );
            });
        }
    }

    /// Shared directory header scanner for `list` and `list_checked`, running disk I/O concurrently
    /// under `lifecycle_gate.read()` without holding `io_state`.
    fn list_inner(
        &self,
        target: CacheTarget<'_>,
        prefix: Option<&str>,
        guard: Option<&CacheAccessGuard>,
    ) -> Result<CacheListResult, CoreError> {
        let trace_span = self
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        validate_vault_partition_key(target.vault_key)?;
        let normalized_prefix = prefix.unwrap_or("");
        validate_cache_prefix(normalized_prefix)?;
        let _lifecycle = self
            .lifecycle_gate
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(access_guard) = guard {
            self.verify_access_guard(access_guard)?;
        }
        let Some((_, namespace_dir)) =
            self.resolve_existing_namespace_dir(target.vault_key, target.scope, target.namespace)?
        else {
            return Ok(CacheListResult {
                entries: Vec::new(),
                total_bytes: 0,
            });
        };

        let mut entries: Vec<CacheEntryMeta> = Vec::new();
        let mut total_bytes: u64 = 0;
        let dir_iter = match fs::read_dir(&namespace_dir) {
            Ok(iter) => iter,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Ok(CacheListResult {
                    entries: Vec::new(),
                    total_bytes: 0,
                });
            }
            Err(error) => return Err(CoreError::Io(error)),
        };

        for dir_entry in dir_iter.flatten().take(MAX_CACHE_ENTRIES_PER_NAMESPACE * 2) {
            let file_name = dir_entry.file_name();
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            if !name_str.ends_with(CACHE_ENTRY_EXTENSION) || name_str.starts_with('.') {
                continue;
            }
            let path = dir_entry.path();
            let meta = match read_entry_header_only(&path, name_str) {
                HeaderReadOutcome::Valid(meta) => meta,
                HeaderReadOutcome::Corrupt(identity) => {
                    self.unlink_corrupt_entry_if_same(target, name_str, identity);
                    continue;
                }
                HeaderReadOutcome::IoOrSymlink => continue,
            };
            if !normalized_prefix.is_empty() && !meta.key.starts_with(normalized_prefix) {
                continue;
            }
            total_bytes = total_bytes.saturating_add(meta.size_bytes);
            entries.push(meta);
            if entries.len() >= MAX_CACHE_ENTRIES_PER_NAMESPACE {
                break;
            }
        }
        entries.sort_by(|left, right| left.key.cmp(&right.key));
        if let (Some(queue), Some(span)) = (self.log_queue.as_ref(), trace_span) {
            let entry_count = entries.len();
            span.finish_with(|duration_us, duration_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Core,
                    "cache.list",
                    None,
                    |fields| {
                        fields.insert("bytes".to_owned(), total_bytes.to_string());
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("entries".to_owned(), entry_count.to_string());
                        fields.insert("scope".to_owned(), target.scope.as_str().to_owned());
                    },
                );
            });
        }
        Ok(CacheListResult {
            entries,
            total_bytes,
        })
    }

    /// Best-effort refreshes `<session_dir>/.session-alive` at most once per 60 seconds so
    /// non-Linux stale-session GC never sweeps long-running live sessions.
    fn maybe_touch_session_heartbeat(&self, session_dir: &Path) {
        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_secs());
        if now_secs == 0 {
            return;
        }
        let last = self.last_temp_heartbeat_secs.load(Ordering::Acquire);
        if last != 0 && now_secs.saturating_sub(last) < SESSION_HEARTBEAT_INTERVAL_SECS {
            return;
        }
        if self
            .last_temp_heartbeat_secs
            .compare_exchange(last, now_secs, Ordering::AcqRel, Ordering::Relaxed)
            .is_err()
        {
            return;
        }
        if ensure_dir_not_symlinked(
            session_dir,
            "LOCAL_TEMP session directory must not be a symbolic link.",
        )
        .is_err()
        {
            return;
        }
        let heartbeat_path = session_dir.join(SESSION_HEARTBEAT_FILE_NAME);
        match fs::symlink_metadata(&heartbeat_path) {
            Ok(meta) => {
                if is_symlink_or_reparse_point(&meta) || !meta.is_file() {
                    return;
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(_) => return,
        }
        let _ = write_bytes_atomically_no_sync(
            &heartbeat_path,
            ".hb-",
            ".tmp",
            b"1",
            false,
            CoreError::InvalidVaultPathSegment,
        );
    }

    /// Shared implementation for `plugin_stats` and `plugin_stats_checked`.
    fn plugin_stats_impl(
        &self,
        vault_key: &str,
        plugin_id: &str,
        quota_bytes: u64,
        guard: Option<&CacheAccessGuard>,
    ) -> Result<PluginCacheStats, CoreError> {
        validate_vault_partition_key(vault_key)?;
        let namespace = CacheNamespace::plugin(plugin_id)?;
        let _lifecycle = self
            .lifecycle_gate
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(access_guard) = guard {
            self.verify_access_guard(access_guard)?;
        }
        let (persistent_entries, persistent_bytes) = self
            .resolve_existing_namespace_dir(vault_key, CacheScope::Persistent, &namespace)?
            .map_or((0, 0), |(_, dir)| measure_entry_dir(&dir));
        let (temp_entries, temp_bytes) = self
            .resolve_existing_namespace_dir(vault_key, CacheScope::Temp, &namespace)?
            .map_or((0, 0), |(_, dir)| measure_entry_dir(&dir));
        Ok(PluginCacheStats {
            persistent_bytes,
            persistent_entries,
            persistent_quota_bytes: quota_bytes,
            plugin_id: plugin_id.to_owned(),
            temp_bytes,
            temp_entries,
            temp_quota_bytes: quota_bytes,
        })
    }

    /// Shared atomic writer enforcing namespace and vault-wide quotas for both `Persistent` and `Temp`,
    /// running temp-file writes and LRU directory walks off `io_state` under narrowed locks.
    fn put_with_vault_quota(
        &self,
        params: &CacheWriteParams<'_>,
        guard: Option<&CacheAccessGuard>,
        vault_quota_bytes: u64,
    ) -> Result<CacheEntryMeta, CoreError> {
        let trace_span = self
            .log_queue
            .as_ref()
            .map(DeferredLogQueue::start_trace_span);
        validate_vault_partition_key(params.vault_key)?;
        validate_cache_key(params.key)?;
        let normalized_content_type = match params.content_type {
            Some(raw) if !raw.trim().is_empty() => validate_cache_content_type(raw)?,
            _ => DEFAULT_CACHE_CONTENT_TYPE.to_owned(),
        };
        if params.data.len() > params.max_entry_bytes {
            return Err(CoreError::CacheEntryTooLarge {
                length: params.data.len(),
                max_length: params.max_entry_bytes,
            });
        }
        let envelope = encode_entry_envelope(
            params.key,
            &normalized_content_type,
            params.updated_at_ms,
            params.data,
        )?;
        let envelope_len = u64::try_from(envelope.len()).unwrap_or(u64::MAX);
        if envelope_len > params.namespace_quota_bytes {
            return Err(CoreError::CacheQuotaExceeded {
                current_bytes: envelope_len,
                max_bytes: params.namespace_quota_bytes,
            });
        }
        if envelope_len > vault_quota_bytes {
            return Err(CoreError::CacheQuotaExceeded {
                current_bytes: envelope_len,
                max_bytes: vault_quota_bytes,
            });
        }

        let _lifecycle = self
            .lifecycle_gate
            .read()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(access_guard) = guard {
            self.verify_access_guard(access_guard)?;
        }
        let (base_root, vault_dir, namespace_dir) =
            self.ensure_namespace_dir(params.vault_key, params.scope, params.namespace)?;
        let entry_path = namespace_dir.join(entry_file_name_for_key(params.key));

        let previous_entry_bytes = match fs::symlink_metadata(&entry_path) {
            Ok(meta) => {
                if is_symlink_or_reparse_point(&meta) || !meta.is_file() {
                    return Err(CoreError::InvalidVaultPathSegment);
                }
                Some(meta.len())
            }
            Err(error) if error.kind() == ErrorKind::NotFound => None,
            Err(error) => return Err(CoreError::Io(error)),
        };

        write_bytes_atomically_no_sync(
            &entry_path,
            ".stratomicon-cache-",
            ".tmp",
            &envelope,
            true,
            CoreError::InvalidVaultPathSegment,
        )?;
        if params.scope == CacheScope::Temp {
            self.maybe_touch_session_heartbeat(&base_root);
        }

        let ns_key = (
            params.vault_key.to_owned(),
            params.scope,
            params.namespace.clone(),
        );
        let vault_scope_key = (params.vault_key.to_owned(), params.scope);

        let ns_needs_reconcile = {
            let mut state = self.io_state.lock().unwrap_or_else(PoisonError::into_inner);
            if state.namespace_usage.len() > MAX_TRACKED_NAMESPACES {
                state.namespace_usage.clear();
            }
            if state.vault_usage.len() > MAX_TRACKED_VAULTS {
                state.vault_usage.clear();
            }
            let ns_est = state.namespace_usage.entry(ns_key.clone()).or_default();
            if let Some(old_bytes) = previous_entry_bytes {
                ns_est.bytes = ns_est
                    .bytes
                    .saturating_sub(old_bytes)
                    .saturating_add(envelope_len);
            } else {
                ns_est.bytes = ns_est.bytes.saturating_add(envelope_len);
                ns_est.entries = ns_est.entries.saturating_add(1);
            }
            ns_est.writes_since_reconcile = ns_est.writes_since_reconcile.saturating_add(1);
            let threshold = params
                .namespace_quota_bytes
                .saturating_mul(QUOTA_EVICT_TRIGGER_PERCENT)
                / 100;
            !ns_est.initialized
                || ns_est.bytes > threshold
                || ns_est.entries >= MAX_CACHE_ENTRIES_PER_NAMESPACE
                || ns_est.writes_since_reconcile >= QUOTA_RECONCILE_CADENCE
        };

        let mut namespace_evicted_bytes: u64 = 0;
        if ns_needs_reconcile {
            let _eviction = self
                .eviction_lock
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            #[cfg(test)]
            self.namespace_reconcile_walks
                .fetch_add(1, Ordering::Relaxed);
            let (remaining_entries, remaining_bytes, evicted_bytes) = evict_namespace_lru(
                &namespace_dir,
                params.namespace_quota_bytes,
                MAX_CACHE_ENTRIES_PER_NAMESPACE,
                &entry_path,
                self.log_queue.as_ref(),
            );
            namespace_evicted_bytes = evicted_bytes;
            let mut state = self.io_state.lock().unwrap_or_else(PoisonError::into_inner);
            state.namespace_usage.insert(
                ns_key,
                PartitionUsageEstimate {
                    bytes: remaining_bytes,
                    entries: remaining_entries,
                    initialized: true,
                    writes_since_reconcile: 0,
                },
            );
        }

        let vault_needs_reconcile = {
            let mut state = self.io_state.lock().unwrap_or_else(PoisonError::into_inner);
            let vault_est = state
                .vault_usage
                .entry(vault_scope_key.clone())
                .or_default();
            if let Some(old_bytes) = previous_entry_bytes {
                vault_est.bytes = vault_est
                    .bytes
                    .saturating_sub(old_bytes)
                    .saturating_add(envelope_len);
            } else {
                vault_est.bytes = vault_est.bytes.saturating_add(envelope_len);
                vault_est.entries = vault_est.entries.saturating_add(1);
            }
            vault_est.bytes = vault_est.bytes.saturating_sub(namespace_evicted_bytes);
            vault_est.writes_since_reconcile = vault_est.writes_since_reconcile.saturating_add(1);
            let threshold = vault_quota_bytes.saturating_mul(QUOTA_EVICT_TRIGGER_PERCENT) / 100;
            !vault_est.initialized
                || vault_est.bytes > threshold
                || vault_est.writes_since_reconcile >= QUOTA_RECONCILE_CADENCE
        };

        if vault_needs_reconcile {
            let _eviction = self
                .eviction_lock
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            #[cfg(test)]
            self.vault_reconcile_walks.fetch_add(1, Ordering::Relaxed);
            let (remaining_entries, remaining_bytes, evicted_count) = evict_vault_tree_lru(
                &vault_dir,
                vault_quota_bytes,
                &entry_path,
                self.log_queue.as_ref(),
            );
            let mut state = self.io_state.lock().unwrap_or_else(PoisonError::into_inner);
            state.vault_usage.insert(
                vault_scope_key,
                PartitionUsageEstimate {
                    bytes: remaining_bytes,
                    entries: remaining_entries,
                    initialized: true,
                    writes_since_reconcile: 0,
                },
            );
            if evicted_count > 0 {
                state.invalidate_vault_namespaces(params.vault_key, params.scope);
            }
        }

        let payload_bytes = u64::try_from(params.data.len()).unwrap_or(u64::MAX);
        if let (Some(queue), Some(span)) = (self.log_queue.as_ref(), trace_span) {
            let scope = params.scope.as_str();
            span.finish_with(|duration_us, duration_ms| {
                queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Core,
                    "cache.put",
                    None,
                    |fields| {
                        fields.insert("bytes".to_owned(), payload_bytes.to_string());
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("reconciled_ns".to_owned(), ns_needs_reconcile.to_string());
                        fields.insert(
                            "reconciled_vault".to_owned(),
                            vault_needs_reconcile.to_string(),
                        );
                        fields.insert("scope".to_owned(), scope.to_owned());
                    },
                );
            });
        }
        Ok(CacheEntryMeta {
            content_type: normalized_content_type,
            key: params.key.to_owned(),
            size_bytes: payload_bytes,
            updated_at_ms: params.updated_at_ms,
        })
    }

    /// Resolves an existing non-symlink namespace directory without creating missing directories,
    /// returning `(base_root, namespace_dir)`.
    fn resolve_existing_namespace_dir(
        &self,
        vault_key: &str,
        scope: CacheScope,
        namespace: &CacheNamespace,
    ) -> Result<Option<(PathBuf, PathBuf)>, CoreError> {
        let (cache_root, temp_root) = self.snapshot_roots();
        let base_root = match scope {
            CacheScope::Persistent => {
                let Some(root) = cache_root else {
                    return Ok(None);
                };
                ensure_dir_not_symlinked(&root, "LOCAL_CACHE root must not be a symbolic link.")?;
                root
            }
            CacheScope::Temp => {
                let Some(root) = temp_root else {
                    return Ok(None);
                };
                ensure_dir_not_symlinked(&root, "LOCAL_TEMP root must not be a symbolic link.")?;
                let session_dir = root.join(&self.session_id);
                ensure_dir_not_symlinked(
                    &session_dir,
                    "LOCAL_TEMP session directory must not be a symbolic link.",
                )?;
                session_dir
            }
        };

        let partition_vaults_dir = base_root.join(VAULTS_PARTITION_SUBDIRECTORY);
        ensure_dir_not_symlinked(
            &partition_vaults_dir,
            "Cache vaults directory must not be a symlink.",
        )?;
        let target_vault_dir = partition_vaults_dir.join(vault_key);
        ensure_dir_not_symlinked(
            &target_vault_dir,
            "Vault cache directory must not be a symlink.",
        )?;
        let category_dir = target_vault_dir.join(namespace.category_segment());
        ensure_dir_not_symlinked(&category_dir, "Cache category dir must not be a symlink.")?;
        let namespace_dir = category_dir.join(namespace.owner_segment());
        ensure_dir_not_symlinked(&namespace_dir, "Cache namespace dir must not be a symlink.")?;

        match fs::symlink_metadata(&namespace_dir) {
            Ok(meta) => {
                if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
                    return Err(CoreError::InvalidVaultPathSegment);
                }
                Ok(Some((base_root, namespace_dir)))
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(CoreError::Io(error)),
        }
    }

    /// Snapshots the currently configured `(cache_root, temp_root)`.
    fn snapshot_roots(&self) -> (Option<PathBuf>, Option<PathBuf>) {
        let guard = self.roots.read().unwrap_or_else(PoisonError::into_inner);
        (guard.cache_root.clone(), guard.temp_root.clone())
    }

    /// Unlinks a confirmed corrupt `.entry` file under `io_state` ONLY after re-verifying all
    /// ancestor directories are non-symlinked and the target path still resolves to `expected_identity`.
    fn unlink_corrupt_entry_if_same(
        &self,
        target: CacheTarget<'_>,
        file_name: &str,
        expected_identity: EntryFileIdentity,
    ) {
        let mut state = self.io_state.lock().unwrap_or_else(PoisonError::into_inner);
        let Ok(Some((_, namespace_dir))) =
            self.resolve_existing_namespace_dir(target.vault_key, target.scope, target.namespace)
        else {
            return;
        };
        let entry_path = namespace_dir.join(file_name);
        let Ok(current_meta) = fs::symlink_metadata(&entry_path) else {
            return;
        };
        if is_symlink_or_reparse_point(&current_meta) || !current_meta.is_file() {
            return;
        }
        if EntryFileIdentity::from_metadata(&current_meta) != expected_identity {
            return;
        }
        let file_len = current_meta.len();
        if fs::remove_file(&entry_path).is_ok() {
            state.record_removed(target.vault_key, target.scope, target.namespace, file_len);
        }
    }

    /// Verifies that the live vault epoch and plugin generation still match `guard`.
    fn verify_access_guard(&self, guard: &CacheAccessGuard) -> Result<(), CoreError> {
        let live_epoch = self.live_vault_epoch.load(Ordering::Acquire);
        if live_epoch != guard.prepared_vault_epoch {
            return Err(CoreError::StaleVaultEpoch);
        }
        if let Some(expected_epoch) = guard.expected_vault_epoch {
            if live_epoch != expected_epoch {
                return Err(CoreError::StaleVaultEpoch);
            }
        }
        let live_generation = self.live_plugin_generation.load(Ordering::Acquire);
        if live_generation != guard.prepared_plugin_generation {
            return Err(CoreError::Plugin(PluginError::PluginDisabled));
        }
        Ok(())
    }
}

impl Default for CacheRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for CacheRuntime {
    fn drop(&mut self) {
        self.cleanup_temp_session();
    }
}

/// Approximate byte and entry counts maintained under [`CacheRuntime`]'s `io_state` mutex.
#[derive(Default)]
struct CacheIoState {
    namespace_usage: BTreeMap<(String, CacheScope, CacheNamespace), PartitionUsageEstimate>,
    vault_usage: BTreeMap<(String, CacheScope), PartitionUsageEstimate>,
}

impl CacheIoState {
    /// Clears cached estimates for `scope`, optionally restricted to `vault_key_filter`.
    fn clear_scope(&mut self, scope: CacheScope, vault_key_filter: Option<&str>) {
        if let Some(vault_key) = vault_key_filter {
            self.namespace_usage
                .retain(|(key, item_scope, _), _| !(key == vault_key && *item_scope == scope));
            self.vault_usage.remove(&(vault_key.to_owned(), scope));
        } else {
            self.namespace_usage
                .retain(|(_, item_scope, _), _| *item_scope != scope);
            self.vault_usage
                .retain(|(_, item_scope), _| *item_scope != scope);
        }
    }

    /// Invalidates all tracked estimates after switching root directories.
    fn invalidate_all(&mut self) {
        self.namespace_usage.clear();
        self.vault_usage.clear();
    }

    /// Invalidates one namespace estimate and marks its enclosing vault estimate stale.
    fn invalidate_namespace(
        &mut self,
        vault_key: &str,
        scope: CacheScope,
        namespace: &CacheNamespace,
    ) {
        self.namespace_usage
            .remove(&(vault_key.to_owned(), scope, namespace.clone()));
        if let Some(vault_est) = self.vault_usage.get_mut(&(vault_key.to_owned(), scope)) {
            vault_est.initialized = false;
        }
    }

    /// Removes all tracked estimates belonging to a purged vault across both scopes.
    fn invalidate_vault(&mut self, vault_key: &str) {
        self.namespace_usage
            .retain(|(key, _, _), _| key != vault_key);
        self.vault_usage.retain(|(key, _), _| key != vault_key);
    }

    /// Marks every tracked namespace estimate inside `(vault_key, scope)` uninitialized after
    /// cross-namespace vault-tree eviction.
    fn invalidate_vault_namespaces(&mut self, vault_key: &str, scope: CacheScope) {
        for ((key, item_scope, _), estimate) in &mut self.namespace_usage {
            if key == vault_key && *item_scope == scope {
                estimate.initialized = false;
            }
        }
    }

    /// Decrements tracked byte and entry estimates after removing one entry file.
    fn record_removed(
        &mut self,
        vault_key: &str,
        scope: CacheScope,
        namespace: &CacheNamespace,
        removed_bytes: u64,
    ) {
        if let Some(ns_est) =
            self.namespace_usage
                .get_mut(&(vault_key.to_owned(), scope, namespace.clone()))
        {
            ns_est.bytes = ns_est.bytes.saturating_sub(removed_bytes);
            ns_est.entries = ns_est.entries.saturating_sub(1);
        }
        if let Some(vault_est) = self.vault_usage.get_mut(&(vault_key.to_owned(), scope)) {
            vault_est.bytes = vault_est.bytes.saturating_sub(removed_bytes);
            vault_est.entries = vault_est.entries.saturating_sub(1);
        }
    }
}

/// Snapshot of configured `LOCAL_CACHE` and `LOCAL_TEMP` root paths.
struct CacheRoots {
    cache_root: Option<PathBuf>,
    temp_root: Option<PathBuf>,
}

/// Borrowed `(vault_key, scope, namespace)` locator bundling common internal parameters.
#[derive(Clone, Copy)]
struct CacheTarget<'a> {
    namespace: &'a CacheNamespace,
    scope: CacheScope,
    vault_key: &'a str,
}

/// Opened file identity pinned across corrupt-entry verification and unlinking.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct EntryFileIdentity {
    #[cfg(windows)]
    creation_time: u64,
    #[cfg(unix)]
    dev: u64,
    #[cfg(windows)]
    file_size: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(windows)]
    last_write_time: u64,
    #[cfg(not(any(unix, windows)))]
    len: u64,
    #[cfg(not(any(unix, windows)))]
    modified_ns: u128,
}

impl EntryFileIdentity {
    /// Captures platform file identity from verified filesystem metadata.
    fn from_metadata(meta: &fs::Metadata) -> Self {
        #[cfg(unix)]
        {
            Self {
                dev: meta.dev(),
                ino: meta.ino(),
            }
        }
        #[cfg(windows)]
        {
            Self {
                creation_time: meta.creation_time(),
                file_size: meta.file_size(),
                last_write_time: meta.last_write_time(),
            }
        }
        #[cfg(not(any(unix, windows)))]
        {
            let modified_ns = meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map_or(0, |duration| duration.as_nanos());
            Self {
                len: meta.len(),
                modified_ns,
            }
        }
    }
}

/// Candidate `.entry` file inspected during LRU quota eviction.
struct EvictionCandidate {
    modified: SystemTime,
    path: PathBuf,
    size_bytes: u64,
}

/// Three-way outcome of inspecting one `.entry` file header without loading its payload.
enum HeaderReadOutcome {
    /// Regular file opened cleanly but failed magic, framing, length, or filename hash checks.
    Corrupt(EntryFileIdentity),
    /// File disappeared, was a symlink/reparse point, or encountered a transient OS I/O error.
    IoOrSymlink,
    /// Header is structurally valid and matches exact file length and filename hash parity.
    Valid(CacheEntryMeta),
}

/// Single-pass disk telemetry totals collected for one cache scope (`persistent` or `temp`).
#[derive(Default)]
struct PartitionScanStats {
    active_vault_bytes: u64,
    active_vault_entries: usize,
    total_bytes: u64,
    total_entries: usize,
}

/// Tracked approximate usage counters for one namespace or vault scope.
#[derive(Clone, Copy, Default)]
struct PartitionUsageEstimate {
    bytes: u64,
    entries: usize,
    initialized: bool,
    writes_since_reconcile: u64,
}

/// Clears `.entry` files under `<partition_root>/vaults/` (or one `<vault_key>` subdir).
fn clear_partition_root(
    partition_root: &Path,
    vault_key_filter: Option<&str>,
) -> Result<(usize, u64), CoreError> {
    ensure_dir_not_symlinked(
        partition_root,
        "Cache partition root must not be a symlink.",
    )?;
    let partition_vaults_dir = partition_root.join(VAULTS_PARTITION_SUBDIRECTORY);
    ensure_dir_not_symlinked(
        &partition_vaults_dir,
        "Cache vaults directory must not be a symlink.",
    )?;
    if let Some(vault_key) = vault_key_filter {
        let target_vault_dir = partition_vaults_dir.join(vault_key);
        ensure_dir_not_symlinked(
            &target_vault_dir,
            "Vault cache directory must not be a symlink.",
        )?;
        return clear_vault_tree(&target_vault_dir);
    }

    let mut total_entries: usize = 0;
    let mut total_bytes: u64 = 0;
    let Ok(vault_dirs) = fs::read_dir(&partition_vaults_dir) else {
        return Ok((0, 0));
    };
    for vault_entry in vault_dirs.flatten().take(MAX_TELEMETRY_SCAN_DIRS) {
        let path = vault_entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
            continue;
        }
        let (entries, bytes) = clear_vault_tree(&path)?;
        total_entries = total_entries.saturating_add(entries);
        total_bytes = total_bytes.saturating_add(bytes);
    }
    Ok((total_entries, total_bytes))
}

/// Clears `.entry` files across `core/*` and `plugins/*` beneath one `<vault_dir>`.
fn clear_vault_tree(vault_dir: &Path) -> Result<(usize, u64), CoreError> {
    let mut total_entries: usize = 0;
    let mut total_bytes: u64 = 0;
    for category in ["core", "plugins"] {
        let category_dir = vault_dir.join(category);
        ensure_dir_not_symlinked(&category_dir, "Cache category dir must not be a symlink.")?;
        let Ok(owner_dirs) = fs::read_dir(&category_dir) else {
            continue;
        };
        for owner_entry in owner_dirs.flatten().take(MAX_TELEMETRY_SCAN_DIRS) {
            let owner_path = owner_entry.path();
            let Ok(meta) = fs::symlink_metadata(&owner_path) else {
                continue;
            };
            if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
                continue;
            }
            let (entries, bytes) = remove_entry_files_in_dir(&owner_path)?;
            total_entries = total_entries.saturating_add(entries);
            total_bytes = total_bytes.saturating_add(bytes);
        }
    }
    Ok((total_entries, total_bytes))
}

/// Collects `.entry` files inside one directory into `candidates` for LRU quota enforcement.
fn collect_eviction_candidates(dir: &Path, candidates: &mut Vec<EvictionCandidate>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten().take(MAX_CACHE_ENTRIES_PER_NAMESPACE * 2) {
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !name_str.ends_with(CACHE_ENTRY_EXTENSION) || name_str.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if is_symlink_or_reparse_point(&meta) || !meta.is_file() {
            continue;
        }
        candidates.push(EvictionCandidate {
            modified: meta.modified().unwrap_or(UNIX_EPOCH),
            path,
            size_bytes: meta.len(),
        });
    }
}

/// Decodes the binary header prefix of a `.entry` file, returning `(meta, payload_offset)`.
fn decode_entry_header(bytes: &[u8]) -> Option<(CacheEntryMeta, usize)> {
    if bytes.len() < CACHE_ENVELOPE_FIXED_HEADER_BYTES {
        return None;
    }
    if bytes.get(..5)? != CACHE_ENVELOPE_MAGIC {
        return None;
    }
    let key_len = usize::from(u16::from_be_bytes([bytes[5], bytes[6]]));
    let content_type_len = usize::from(u16::from_be_bytes([bytes[7], bytes[8]]));
    if key_len == 0
        || key_len > MAX_CACHE_KEY_BYTES
        || content_type_len == 0
        || content_type_len > MAX_CACHE_CONTENT_TYPE_BYTES
    {
        return None;
    }
    let updated_at_ms = u64::from_be_bytes([
        bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15], bytes[16],
    ]);
    let payload_len = u32::from_be_bytes([bytes[17], bytes[18], bytes[19], bytes[20]]);
    let key_end = CACHE_ENVELOPE_FIXED_HEADER_BYTES.checked_add(key_len)?;
    let ct_end = key_end.checked_add(content_type_len)?;
    if bytes.len() < ct_end {
        return None;
    }
    let key = std::str::from_utf8(bytes.get(CACHE_ENVELOPE_FIXED_HEADER_BYTES..key_end)?).ok()?;
    let content_type = std::str::from_utf8(bytes.get(key_end..ct_end)?).ok()?;
    validate_cache_key(key).ok()?;
    let normalized_ct = validate_cache_content_type(content_type).ok()?;
    Some((
        CacheEntryMeta {
            content_type: normalized_ct,
            key: key.to_owned(),
            size_bytes: u64::from(payload_len),
            updated_at_ms,
        },
        ct_end,
    ))
}

/// Returns the default vault-wide byte quota for `scope`.
const fn default_vault_quota_for_scope(scope: CacheScope) -> u64 {
    match scope {
        CacheScope::Persistent => MAX_VAULT_CACHE_TOTAL_BYTES,
        CacheScope::Temp => MAX_VAULT_TEMP_CACHE_TOTAL_BYTES,
    }
}

/// Deletes one regular non-symlink `.entry` file, returning `Some(bytes)` if removed.
fn delete_regular_entry_file(path: &Path) -> Result<Option<u64>, CoreError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_symlink_or_reparse_point(&meta) || !meta.is_file() {
                return Err(CoreError::InvalidVaultPathSegment);
            }
            let size = meta.len();
            match fs::remove_file(path) {
                Ok(()) => Ok(Some(size)),
                Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
                Err(error) => Err(CoreError::Io(error)),
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(CoreError::Io(error)),
    }
}

/// Serializes one cache entry into its self-describing binary `.entry` envelope.
fn encode_entry_envelope(
    key: &str,
    content_type: &str,
    updated_at_ms: u64,
    data: &[u8],
) -> Result<Vec<u8>, CoreError> {
    let key_len = u16::try_from(key.len()).map_err(|_| CoreError::CacheInvalidInput)?;
    let ct_len = u16::try_from(content_type.len()).map_err(|_| CoreError::CacheInvalidInput)?;
    let payload_len = u32::try_from(data.len()).map_err(|_| CoreError::CacheInvalidInput)?;
    let total = CACHE_ENVELOPE_FIXED_HEADER_BYTES
        .saturating_add(key.len())
        .saturating_add(content_type.len())
        .saturating_add(data.len());
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&CACHE_ENVELOPE_MAGIC);
    out.extend_from_slice(&key_len.to_be_bytes());
    out.extend_from_slice(&ct_len.to_be_bytes());
    out.extend_from_slice(&updated_at_ms.to_be_bytes());
    out.extend_from_slice(&payload_len.to_be_bytes());
    out.extend_from_slice(key.as_bytes());
    out.extend_from_slice(content_type.as_bytes());
    out.extend_from_slice(data);
    Ok(out)
}

/// Derives the collision-free lowercase SHA-256 filename `<64-hex>.entry` for `key`.
fn entry_file_name_for_key(key: &str) -> String {
    format!("{}{CACHE_ENTRY_EXTENSION}", sha256_hex(key.as_bytes()))
}

/// Sorts candidates oldest-first and deletes non-protected entries until byte and count limits hold,
/// returning `(remaining_entries, remaining_bytes, evicted_count, evicted_bytes)`.
fn evict_candidates_to_bounds(
    mut candidates: Vec<EvictionCandidate>,
    max_bytes: u64,
    max_entries: usize,
    protect_path: &Path,
    log_queue: Option<&DeferredLogQueue>,
) -> (usize, u64, usize, u64) {
    let mut total_bytes: u64 = candidates
        .iter()
        .fold(0_u64, |acc, item| acc.saturating_add(item.size_bytes));
    let mut total_entries = candidates.len();
    if total_bytes <= max_bytes && total_entries <= max_entries {
        return (total_entries, total_bytes, 0, 0);
    }
    candidates.sort_by(|left, right| {
        left.modified
            .cmp(&right.modified)
            .then_with(|| left.path.cmp(&right.path))
    });
    let mut evicted_count: usize = 0;
    let mut evicted_bytes: u64 = 0;
    for candidate in candidates {
        if total_bytes <= max_bytes && total_entries <= max_entries {
            break;
        }
        if candidate.path == protect_path {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&candidate.path) else {
            continue;
        };
        if is_symlink_or_reparse_point(&meta) || !meta.is_file() {
            continue;
        }
        if fs::remove_file(&candidate.path).is_ok() {
            total_bytes = total_bytes.saturating_sub(candidate.size_bytes);
            total_entries = total_entries.saturating_sub(1);
            evicted_count = evicted_count.saturating_add(1);
            evicted_bytes = evicted_bytes.saturating_add(candidate.size_bytes);
        }
    }
    if evicted_count > 0 {
        if let Some(queue) = log_queue {
            let _ = queue.record_lazy(
                LogLevel::Info,
                LogSubsystem::Core,
                "cache.lru.evicted",
                None,
                |fields| {
                    fields.insert("evicted_entries".to_owned(), evicted_count.to_string());
                    fields.insert("reclaimed_bytes".to_owned(), evicted_bytes.to_string());
                },
            );
        }
    }
    (total_entries, total_bytes, evicted_count, evicted_bytes)
}

/// Evicts oldest `.entry` files in one namespace directory until both byte and count caps hold,
/// returning `(remaining_entries, remaining_bytes, evicted_bytes)`.
fn evict_namespace_lru(
    namespace_dir: &Path,
    max_bytes: u64,
    max_entries: usize,
    protect_path: &Path,
    log_queue: Option<&DeferredLogQueue>,
) -> (usize, u64, u64) {
    let mut candidates = Vec::new();
    collect_eviction_candidates(namespace_dir, &mut candidates);
    let (remaining_entries, remaining_bytes, _, evicted_bytes) =
        evict_candidates_to_bounds(candidates, max_bytes, max_entries, protect_path, log_queue);
    (remaining_entries, remaining_bytes, evicted_bytes)
}

/// Evicts oldest `.entry` files across an entire vault's `core/*` and `plugins/*` directories
/// until total bytes fit within `max_bytes`, returning `(remaining_entries, remaining_bytes, evicted_count)`.
fn evict_vault_tree_lru(
    vault_dir: &Path,
    max_bytes: u64,
    protect_path: &Path,
    log_queue: Option<&DeferredLogQueue>,
) -> (usize, u64, usize) {
    let Ok(vault_meta) = fs::symlink_metadata(vault_dir) else {
        return (0, 0, 0);
    };
    if is_symlink_or_reparse_point(&vault_meta) || !vault_meta.is_dir() {
        return (0, 0, 0);
    }
    let mut candidates = Vec::new();
    for category in ["core", "plugins"] {
        let category_dir = vault_dir.join(category);
        let Ok(cat_meta) = fs::symlink_metadata(&category_dir) else {
            continue;
        };
        if is_symlink_or_reparse_point(&cat_meta) || !cat_meta.is_dir() {
            continue;
        }
        let Ok(owner_dirs) = fs::read_dir(&category_dir) else {
            continue;
        };
        for owner_entry in owner_dirs.flatten().take(MAX_TELEMETRY_SCAN_DIRS) {
            let owner_path = owner_entry.path();
            let Ok(meta) = fs::symlink_metadata(&owner_path) else {
                continue;
            };
            if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
                continue;
            }
            collect_eviction_candidates(&owner_path, &mut candidates);
        }
    }
    let (remaining_entries, remaining_bytes, evicted_count, _) =
        evict_candidates_to_bounds(candidates, max_bytes, usize::MAX, protect_path, log_queue);
    (remaining_entries, remaining_bytes, evicted_count)
}

/// Returns `true` when `relative` consists of exactly one [`Component::Normal`] segment matching `expected`.
fn is_single_normal_segment_matching(relative: &Path, expected: Option<&OsStr>) -> bool {
    let Some(expected_name) = expected.and_then(OsStr::to_str) else {
        return false;
    };
    let mut components = relative.components();
    let Some(Component::Normal(segment)) = components.next() else {
        return false;
    };
    if components.next().is_some() {
        return false;
    }
    segment.to_str().is_some_and(|actual| {
        if cfg!(windows) {
            segments_eq_case_insensitive(actual, expected_name)
        } else {
            actual == expected_name
        }
    })
}

/// Determines whether a foreign-PID session directory is stale and safe to remove.
fn is_temp_session_stale(
    session_path: &Path,
    session_pid: u32,
    dir_meta: &fs::Metadata,
    now: SystemTime,
) -> bool {
    #[cfg(target_os = "linux")]
    {
        if fs::symlink_metadata("/proc").is_ok_and(|proc_meta| proc_meta.is_dir()) {
            let proc_dir = PathBuf::from(format!("/proc/{session_pid}"));
            return matches!(
                fs::symlink_metadata(&proc_dir),
                Err(error) if error.kind() == ErrorKind::NotFound
            );
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = session_pid;
    is_temp_session_stale_by_mtime(session_path, dir_meta, now)
}

/// Checks `.session-alive` heartbeat `mtime` (falling back to directory `mtime`) against
/// [`STALE_SESSION_MAX_AGE`] for non-Linux or `/proc`-less stale session detection.
fn is_temp_session_stale_by_mtime(
    session_path: &Path,
    dir_meta: &fs::Metadata,
    now: SystemTime,
) -> bool {
    let heartbeat_path = session_path.join(SESSION_HEARTBEAT_FILE_NAME);
    let reference_time = fs::symlink_metadata(&heartbeat_path)
        .ok()
        .filter(|meta| !is_symlink_or_reparse_point(meta) && meta.is_file())
        .and_then(|meta| meta.modified().ok())
        .or_else(|| dir_meta.modified().ok());
    reference_time
        .and_then(|modified| now.duration_since(modified).ok())
        .is_some_and(|age| age >= STALE_SESSION_MAX_AGE)
}

/// Computes the maximum serialized `.entry` file length permitted for `max_entry_bytes`.
const fn max_envelope_bytes(max_entry_bytes: usize) -> usize {
    MAX_CACHE_HEADER_BYTES.saturating_add(max_entry_bytes)
}

/// Measures `(entry_count, total_file_bytes)` of regular `.entry` files inside one directory.
fn measure_entry_dir(dir: &Path) -> (usize, u64) {
    let Ok(entries) = fs::read_dir(dir) else {
        return (0, 0);
    };
    let mut count: usize = 0;
    let mut bytes: u64 = 0;
    for entry in entries.flatten().take(MAX_CACHE_ENTRIES_PER_NAMESPACE * 2) {
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !name_str.ends_with(CACHE_ENTRY_EXTENSION) || name_str.starts_with('.') {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if is_symlink_or_reparse_point(&meta) || !meta.is_file() {
            continue;
        }
        count = count.saturating_add(1);
        bytes = bytes.saturating_add(meta.len());
    }
    (count, bytes)
}

/// Reads only the leading header bytes (`<= MAX_CACHE_HEADER_BYTES`) of one `.entry` file and
/// verifies exact file length and filename hash parity without allocating payload memory.
fn read_entry_header_only(path: &Path, expected_file_name: &str) -> HeaderReadOutcome {
    let Ok((mut file, file_meta)) = open_regular_file_nofollow(path) else {
        return HeaderReadOutcome::IoOrSymlink;
    };
    let identity = EntryFileIdentity::from_metadata(&file_meta);
    let file_len = file_meta.len();
    let mut header_buf = [0_u8; MAX_CACHE_HEADER_BYTES];
    let Ok(header_read) = read_up_to(&mut file, &mut header_buf) else {
        return HeaderReadOutcome::IoOrSymlink;
    };
    let Some((meta, payload_offset)) = decode_entry_header(&header_buf[..header_read]) else {
        return HeaderReadOutcome::Corrupt(identity);
    };
    let Some(expected_total) = u64::try_from(payload_offset)
        .ok()
        .and_then(|offset| offset.checked_add(meta.size_bytes))
    else {
        return HeaderReadOutcome::Corrupt(identity);
    };
    if file_len != expected_total {
        return HeaderReadOutcome::Corrupt(identity);
    }
    if entry_file_name_for_key(&meta.key) != expected_file_name {
        return HeaderReadOutcome::Corrupt(identity);
    }
    HeaderReadOutcome::Valid(meta)
}

/// Reads up to `buf.len()` bytes from `file`, retrying `ErrorKind::Interrupted` until EOF or full.
fn read_up_to(file: &mut File, buf: &mut [u8]) -> Result<usize, std::io::Error> {
    let mut filled: usize = 0;
    while filled < buf.len() {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(count) => filled = filled.saturating_add(count),
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(error) => return Err(error),
        }
    }
    Ok(filled)
}

/// Best-effort removes `target_dir` only after verifying `root` is non-symlinked and `target_dir`
/// is a real single-segment canonical child directory inside `root`.
fn remove_contained_subdir_best_effort(root: &Path, target_dir: &Path) {
    if ensure_dir_not_symlinked(root, "Cache root must not be a symbolic link.").is_err() {
        return;
    }
    let Ok(canonical_root) = fs::canonicalize(root) else {
        return;
    };
    let Ok(target_meta) = fs::symlink_metadata(target_dir) else {
        return;
    };
    if is_symlink_or_reparse_point(&target_meta) || !target_meta.is_dir() {
        return;
    }
    let Ok(canonical_target) = fs::canonicalize(target_dir) else {
        return;
    };
    let Some(relative) =
        strip_path_prefix_with_case(&canonical_target, &canonical_root, cfg!(windows))
    else {
        return;
    };
    if !is_single_normal_segment_matching(&relative, target_dir.file_name()) {
        return;
    }
    let _ = fs::remove_dir_all(target_dir);
}

/// Removes all `.entry` files inside `dir`, returning `(removed_entries, removed_bytes)`.
fn remove_entry_files_in_dir(dir: &Path) -> Result<(usize, u64), CoreError> {
    let entries = match fs::read_dir(dir) {
        Ok(iter) => iter,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok((0, 0)),
        Err(error) => return Err(CoreError::Io(error)),
    };
    let mut removed_entries: usize = 0;
    let mut removed_bytes: u64 = 0;
    for entry in entries.flatten().take(MAX_CACHE_ENTRIES_PER_NAMESPACE * 4) {
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !name_str.ends_with(CACHE_ENTRY_EXTENSION) || name_str.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if is_symlink_or_reparse_point(&meta) || !meta.is_file() {
            continue;
        }
        let size = meta.len();
        if fs::remove_file(&path).is_ok() {
            removed_entries = removed_entries.saturating_add(1);
            removed_bytes = removed_bytes.saturating_add(size);
        }
    }
    Ok((removed_entries, removed_bytes))
}

/// Scans `<partition_root>/vaults/` in one pass while validating non-symlink ancestors, returning
/// consistent total + active-vault counts and accumulating active-vault per-plugin breakdown.
fn scan_partition_stats(
    partition_root: &Path,
    active_vault_key: Option<&str>,
    is_persistent: bool,
    per_plugin: &mut BTreeMap<String, PluginCachePartitionStats>,
) -> Result<PartitionScanStats, CoreError> {
    ensure_dir_not_symlinked(
        partition_root,
        "Cache partition root must not be a symbolic link.",
    )?;
    let vaults_dir = partition_root.join(VAULTS_PARTITION_SUBDIRECTORY);
    ensure_dir_not_symlinked(
        &vaults_dir,
        "Cache vaults directory must not be a symbolic link.",
    )?;
    if let Some(active_key) = active_vault_key {
        let active_vault_dir = vaults_dir.join(active_key);
        ensure_dir_not_symlinked(
            &active_vault_dir,
            "Vault cache directory must not be a symbolic link.",
        )?;
        ensure_dir_not_symlinked(
            &active_vault_dir.join("core"),
            "Cache core directory must not be a symbolic link.",
        )?;
        ensure_dir_not_symlinked(
            &active_vault_dir.join("plugins"),
            "Cache plugins directory must not be a symbolic link.",
        )?;
    }

    let entries = match fs::read_dir(&vaults_dir) {
        Ok(iter) => iter,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Ok(PartitionScanStats::default());
        }
        Err(error) => return Err(CoreError::Io(error)),
    };

    let mut result = PartitionScanStats::default();
    let mut saw_active_vault = false;
    for entry in entries.flatten().take(MAX_TELEMETRY_SCAN_DIRS) {
        let vault_path = entry.path();
        let Ok(vault_meta) = fs::symlink_metadata(&vault_path) else {
            continue;
        };
        if is_symlink_or_reparse_point(&vault_meta) || !vault_meta.is_dir() {
            continue;
        }
        let vault_name = entry.file_name();
        let is_active =
            active_vault_key.is_some_and(|active_key| vault_name.to_str() == Some(active_key));
        if is_active {
            saw_active_vault = true;
        }
        let (vault_entries, vault_bytes) =
            scan_single_vault_tree(&vault_path, is_active, is_persistent, per_plugin);
        result.total_entries = result.total_entries.saturating_add(vault_entries);
        result.total_bytes = result.total_bytes.saturating_add(vault_bytes);
        if is_active {
            result.active_vault_entries = vault_entries;
            result.active_vault_bytes = vault_bytes;
        }
    }

    if let Some(active_key) = active_vault_key {
        if !saw_active_vault {
            let active_vault_dir = vaults_dir.join(active_key);
            let (vault_entries, vault_bytes) =
                scan_single_vault_tree(&active_vault_dir, true, is_persistent, per_plugin);
            result.total_entries = result.total_entries.saturating_add(vault_entries);
            result.total_bytes = result.total_bytes.saturating_add(vault_bytes);
            result.active_vault_entries = vault_entries;
            result.active_vault_bytes = vault_bytes;
        }
    }

    Ok(result)
}

/// Measures `(entry_count, total_bytes)` across `core/*` and `plugins/*` of one vault directory
/// and populates `per_plugin` when `collect_plugins` is `true`.
fn scan_single_vault_tree(
    vault_dir: &Path,
    collect_plugins: bool,
    is_persistent: bool,
    per_plugin: &mut BTreeMap<String, PluginCachePartitionStats>,
) -> (usize, u64) {
    let Ok(meta) = fs::symlink_metadata(vault_dir) else {
        return (0, 0);
    };
    if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
        return (0, 0);
    }
    let mut total_count: usize = 0;
    let mut total_bytes: u64 = 0;
    for category in ["core", "plugins"] {
        let category_dir = vault_dir.join(category);
        let Ok(cat_meta) = fs::symlink_metadata(&category_dir) else {
            continue;
        };
        if is_symlink_or_reparse_point(&cat_meta) || !cat_meta.is_dir() {
            continue;
        }
        let Ok(owner_dirs) = fs::read_dir(&category_dir) else {
            continue;
        };
        for owner_entry in owner_dirs.flatten().take(MAX_TELEMETRY_SCAN_DIRS) {
            let owner_path = owner_entry.path();
            let Ok(owner_meta) = fs::symlink_metadata(&owner_path) else {
                continue;
            };
            if is_symlink_or_reparse_point(&owner_meta) || !owner_meta.is_dir() {
                continue;
            }
            let (count, bytes) = measure_entry_dir(&owner_path);
            total_count = total_count.saturating_add(count);
            total_bytes = total_bytes.saturating_add(bytes);
            if collect_plugins && category == "plugins" && (count > 0 || bytes > 0) {
                let owner_name = owner_entry.file_name();
                if let Some(plugin_id) = owner_name
                    .to_str()
                    .filter(|candidate| is_valid_plugin_scope_id(candidate))
                {
                    let slot = per_plugin.entry(plugin_id.to_owned()).or_insert_with(|| {
                        PluginCachePartitionStats {
                            persistent_bytes: 0,
                            persistent_entries: 0,
                            plugin_id: plugin_id.to_owned(),
                            temp_bytes: 0,
                            temp_entries: 0,
                        }
                    });
                    if is_persistent {
                        slot.persistent_entries = slot.persistent_entries.saturating_add(count);
                        slot.persistent_bytes = slot.persistent_bytes.saturating_add(bytes);
                    } else {
                        slot.temp_entries = slot.temp_entries.saturating_add(count);
                        slot.temp_bytes = slot.temp_bytes.saturating_add(bytes);
                    }
                }
            }
        }
    }
    (total_count, total_bytes)
}

/// Best-effort garbage collects dead-process `session-<pid>-...` directories under `temp_root`.
fn sweep_stale_temp_sessions(
    temp_root: &Path,
    active_session_id: &str,
    log_queue: Option<&DeferredLogQueue>,
) {
    if ensure_dir_not_symlinked(temp_root, "LOCAL_TEMP root must not be a symbolic link.").is_err()
    {
        return;
    }
    let Ok(root_meta) = fs::symlink_metadata(temp_root) else {
        return;
    };
    if is_symlink_or_reparse_point(&root_meta) || !root_meta.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(temp_root) else {
        return;
    };
    let current_pid = process::id();
    let now = SystemTime::now();
    let mut swept: usize = 0;
    for entry in entries.flatten().take(MAX_STALE_SESSION_SCAN_ENTRIES) {
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if name_str == active_session_id {
            continue;
        }
        let Some(rest) = name_str.strip_prefix(TEMP_SESSION_DIR_PREFIX) else {
            continue;
        };
        let Some(pid_part) = rest.split('-').next() else {
            continue;
        };
        let Ok(session_pid) = pid_part.parse::<u32>() else {
            continue;
        };
        if session_pid == current_pid {
            continue;
        }
        let session_path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&session_path) else {
            continue;
        };
        if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
            continue;
        }
        if is_temp_session_stale(&session_path, session_pid, &meta, now) {
            remove_contained_subdir_best_effort(temp_root, &session_path);
            swept = swept.saturating_add(1);
        }
    }
    if swept > 0 {
        if let Some(queue) = log_queue {
            let _ = queue.record_lazy(
                LogLevel::Info,
                LogSubsystem::Core,
                "cache.temp.stale_sessions_swept",
                None,
                |fields| {
                    fields.insert("swept_sessions".to_owned(), swept.to_string());
                },
            );
        }
    }
}

/// Best-effort `mtime` refresh on Unix cache hits older than [`CACHE_HIT_LRU_TOUCH_THRESHOLD`]
/// directly via the already-opened file descriptor.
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

/// Best-effort `mtime` refresh on Windows cache hits using `FILE_FLAG_OPEN_REPARSE_POINT` and
/// `FILE_WRITE_ATTRIBUTES` after handle verification.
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
    if is_symlink_or_reparse_point(&handle_meta) || !handle_meta.is_file() {
        return;
    }
    let _ = handle.set_modified(SystemTime::now());
}

/// Best-effort `mtime` refresh fallback on non-Unix, non-Windows platforms.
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
    if is_symlink_or_reparse_point(&check_meta) || !check_meta.is_file() {
        return;
    }
    if let Ok(writable) = fs::OpenOptions::new().write(true).open(path) {
        let _ = writable.set_modified(SystemTime::now());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static CACHE_TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_cache_workspace(label: &str) -> PathBuf {
        let seq = CACHE_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-cache-unit-{label}-{}-{seq}",
            process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create unit cache dir");
        dir
    }

    #[test]
    fn persistent_and_temp_roundtrip_isolation_lru_and_drop_cleanup() {
        let root = temp_cache_workspace("roundtrip");
        let cache_root = root.join("cache");
        let temp_root = root.join("temp");
        let stale_session = temp_root.join("session-99999999-dead");
        fs::create_dir_all(&stale_session).expect("seed stale session");
        fs::write(stale_session.join("leftover.entry"), b"old").expect("seed stale entry");

        let runtime = CacheRuntime::new();
        runtime.set_roots(cache_root.clone(), temp_root.clone());
        let session_dir = temp_root.join(runtime.session_id());

        #[cfg(target_os = "linux")]
        assert!(
            !stale_session.exists(),
            "dead-PID temp session directory must be swept on set_roots"
        );

        let alpha_ns = CacheNamespace::plugin("alpha-plugin").expect("alpha ns");
        let beta_ns = CacheNamespace::plugin("beta-plugin").expect("beta ns");

        let put_meta = runtime
            .put(&CacheWriteParams {
                content_type: Some("image/png"),
                data: b"png-bytes-1",
                key: "render:page-1",
                max_entry_bytes: 1024,
                namespace: &alpha_ns,
                namespace_quota_bytes: 4096,
                scope: CacheScope::Persistent,
                updated_at_ms: 1_700_000_000_000,
                vault_key: "VaultId001",
            })
            .expect("put persistent alpha");
        assert_eq!(put_meta.key, "render:page-1");
        assert_eq!(put_meta.size_bytes, 11);

        let loaded = runtime
            .get(
                "VaultId001",
                CacheScope::Persistent,
                &alpha_ns,
                "render:page-1",
                1024,
            )
            .expect("get alpha")
            .expect("entry present");
        assert_eq!(loaded.data, b"png-bytes-1");
        assert_eq!(loaded.content_type, "image/png");

        assert!(
            runtime
                .get(
                    "VaultId001",
                    CacheScope::Persistent,
                    &beta_ns,
                    "render:page-1",
                    1024
                )
                .expect("get beta")
                .is_none(),
            "plugin namespaces must remain strictly isolated"
        );

        // Temp write creates session directory + heartbeat and disappears on Drop.
        let _ = runtime
            .put(&CacheWriteParams {
                content_type: None,
                data: b"ephemeral",
                key: "scratch",
                max_entry_bytes: 1024,
                namespace: &alpha_ns,
                namespace_quota_bytes: 4096,
                scope: CacheScope::Temp,
                updated_at_ms: 1_700_000_000_001,
                vault_key: "VaultId001",
            })
            .expect("put temp alpha");
        assert!(
            session_dir.is_dir(),
            "temp session dir must exist after temp put"
        );
        assert!(
            session_dir.join(SESSION_HEARTBEAT_FILE_NAME).is_file(),
            "temp session heartbeat file must be written on temp activity"
        );

        // Enforce tight namespace quota LRU eviction: writing a second 64-byte entry into a 180-byte
        // quota evicts the earlier entry while keeping the freshly written entry intact.
        let quota_ns = CacheNamespace::plugin("quota-plugin").expect("quota ns");
        let _ = runtime
            .put(&CacheWriteParams {
                content_type: Some("application/octet-stream"),
                data: &[1_u8; 64],
                key: "first",
                max_entry_bytes: 256,
                namespace: &quota_ns,
                namespace_quota_bytes: 180,
                scope: CacheScope::Persistent,
                updated_at_ms: 1_700_000_000_002,
                vault_key: "VaultId001",
            })
            .expect("put first");
        let _ = runtime
            .put(&CacheWriteParams {
                content_type: Some("application/octet-stream"),
                data: &[2_u8; 64],
                key: "second",
                max_entry_bytes: 256,
                namespace: &quota_ns,
                namespace_quota_bytes: 180,
                scope: CacheScope::Persistent,
                updated_at_ms: 1_700_000_000_003,
                vault_key: "VaultId001",
            })
            .expect("put second");
        let list_after = runtime
            .list("VaultId001", CacheScope::Persistent, &quota_ns, None)
            .expect("list after lru");
        assert_eq!(list_after.entries.len(), 1);
        assert_eq!(list_after.entries[0].key, "second");

        drop(runtime);
        assert!(
            !session_dir.exists(),
            "active temp session directory must be deleted on CacheRuntime::drop"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn vault_temp_quota_evicts_oldest_cross_namespace_entries_and_skips_below_quota_walks() {
        assert_eq!(
            default_vault_quota_for_scope(CacheScope::Temp),
            MAX_VAULT_TEMP_CACHE_TOTAL_BYTES
        );
        let root = temp_cache_workspace("temp-vault-quota");
        let runtime = CacheRuntime::new();
        runtime.set_roots(root.join("cache"), root.join("temp"));

        let alpha_ns = CacheNamespace::plugin("alpha-plugin").expect("alpha ns");
        let beta_ns = CacheNamespace::plugin("beta-plugin").expect("beta ns");

        // Two below-quota writes in the same namespace reconcile once (initialization) and skip
        // redundant full walks on the second write.
        let _ = runtime
            .put(&CacheWriteParams {
                content_type: Some("application/octet-stream"),
                data: b"small-1",
                key: "k1",
                max_entry_bytes: 1024,
                namespace: &alpha_ns,
                namespace_quota_bytes: 100_000,
                scope: CacheScope::Persistent,
                updated_at_ms: 1,
                vault_key: "VaultId002",
            })
            .expect("put k1");
        let _ = runtime
            .put(&CacheWriteParams {
                content_type: Some("application/octet-stream"),
                data: b"small-2",
                key: "k2",
                max_entry_bytes: 1024,
                namespace: &alpha_ns,
                namespace_quota_bytes: 100_000,
                scope: CacheScope::Persistent,
                updated_at_ms: 2,
                vault_key: "VaultId002",
            })
            .expect("put k2");
        assert_eq!(
            runtime.namespace_reconcile_walks.load(Ordering::Relaxed),
            1,
            "second below-quota write must skip redundant namespace directory scan"
        );
        assert_eq!(
            runtime.vault_reconcile_walks.load(Ordering::Relaxed),
            1,
            "second below-quota write must skip redundant vault-tree scan"
        );

        // Enforce a tight vault-wide Temp quota (220 bytes) across two distinct plugin namespaces.
        let _ = runtime
            .put_with_vault_quota(
                &CacheWriteParams {
                    content_type: Some("application/octet-stream"),
                    data: &[1_u8; 80],
                    key: "temp-a",
                    max_entry_bytes: 256,
                    namespace: &alpha_ns,
                    namespace_quota_bytes: 1024,
                    scope: CacheScope::Temp,
                    updated_at_ms: 10,
                    vault_key: "VaultId002",
                },
                None,
                220,
            )
            .expect("put temp-a");
        // Backdate alpha's temp file so LRU ordering is deterministic without sleeping.
        let alpha_file = root
            .join("temp")
            .join(runtime.session_id())
            .join("vaults")
            .join("VaultId002")
            .join("plugins")
            .join("alpha-plugin")
            .join(entry_file_name_for_key("temp-a"));
        let backdated = SystemTime::now()
            .checked_sub(Duration::from_secs(120))
            .expect("backdated time");
        fs::OpenOptions::new()
            .write(true)
            .open(&alpha_file)
            .expect("open alpha temp entry")
            .set_modified(backdated)
            .expect("backdate alpha temp entry");

        let _ = runtime
            .put_with_vault_quota(
                &CacheWriteParams {
                    content_type: Some("application/octet-stream"),
                    data: &[2_u8; 80],
                    key: "temp-b",
                    max_entry_bytes: 256,
                    namespace: &beta_ns,
                    namespace_quota_bytes: 1024,
                    scope: CacheScope::Temp,
                    updated_at_ms: 20,
                    vault_key: "VaultId002",
                },
                None,
                220,
            )
            .expect("put temp-b triggering vault-wide temp eviction");

        assert!(
            runtime
                .get("VaultId002", CacheScope::Temp, &alpha_ns, "temp-a", 256)
                .expect("get temp-a")
                .is_none(),
            "vault-wide temp quota must evict older entry from another namespace"
        );
        assert!(
            runtime
                .get("VaultId002", CacheScope::Temp, &beta_ns, "temp-b", 256)
                .expect("get temp-b")
                .is_some(),
            "newly written temp entry must be preserved"
        );

        drop(runtime);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn list_rejects_filename_hash_mismatch_and_inspect_entry_size_does_not_delete_oversized() {
        let root = temp_cache_workspace("hash-mismatch-and-inspect");
        let runtime = CacheRuntime::new();
        runtime.set_roots(root.join("cache"), root.join("temp"));
        let ns = CacheNamespace::plugin("alpha-plugin").expect("alpha ns");

        let _ = runtime
            .put(&CacheWriteParams {
                content_type: Some("application/octet-stream"),
                data: &[7_u8; 2048],
                key: "real-key",
                max_entry_bytes: 4096,
                namespace: &ns,
                namespace_quota_bytes: 65_536,
                scope: CacheScope::Persistent,
                updated_at_ms: 100,
                vault_key: "VaultId003",
            })
            .expect("put real-key");

        // inspect_entry_size reports payload length without deleting entry even when larger than
        // a caller's prefetch budget.
        assert_eq!(
            runtime
                .inspect_entry_size("VaultId003", CacheScope::Persistent, &ns, "real-key")
                .expect("inspect real-key"),
            Some(2048)
        );
        assert!(
            runtime
                .get("VaultId003", CacheScope::Persistent, &ns, "real-key", 4096)
                .expect("get real-key after inspect")
                .is_some(),
            "inspect_entry_size must not delete entries"
        );

        // Plant a valid binary envelope under the wrong SHA-256 filename -> list must treat as
        // Corrupt, omit it, and unlink the mismatched file.
        let ns_dir = root
            .join("cache")
            .join("vaults")
            .join("VaultId003")
            .join("plugins")
            .join("alpha-plugin");
        let wrong_name = entry_file_name_for_key("different-key");
        let wrong_path = ns_dir.join(&wrong_name);
        let spoofed_envelope =
            encode_entry_envelope("spoofed-key", "text/plain", 200, b"spoofed-payload")
                .expect("encode spoofed envelope");
        fs::write(&wrong_path, spoofed_envelope).expect("write mismatched filename entry");

        let listed = runtime
            .list("VaultId003", CacheScope::Persistent, &ns, None)
            .expect("list with mismatched filename");
        assert_eq!(listed.entries.len(), 1);
        assert_eq!(listed.entries[0].key, "real-key");
        assert!(
            !wrong_path.exists(),
            "filename-hash mismatched entry must be treated as corrupt and unlinked"
        );

        drop(runtime);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn checked_guard_blocks_stale_epoch_and_plugin_generation_and_heartbeat_prevents_sweep() {
        let root = temp_cache_workspace("guard-and-heartbeat");
        let runtime = CacheRuntime::new();
        runtime.set_roots(root.join("cache"), root.join("temp"));
        runtime.sync_vault_epoch(3);
        let ns = CacheNamespace::plugin("alpha-plugin").expect("alpha ns");

        let guard = CacheAccessGuard {
            expected_vault_epoch: Some(3),
            plugin_id: "alpha-plugin".to_owned(),
            prepared_plugin_generation: runtime.current_plugin_generation(),
            prepared_vault_epoch: 3,
        };
        let _ = runtime
            .put_checked(
                &CacheWriteParams {
                    content_type: Some("text/plain"),
                    data: b"ok",
                    key: "guarded",
                    max_entry_bytes: 1024,
                    namespace: &ns,
                    namespace_quota_bytes: 4096,
                    scope: CacheScope::Temp,
                    updated_at_ms: 1,
                    vault_key: "VaultId004",
                },
                &guard,
            )
            .expect("put_checked with matching epoch and generation");

        // Bumping plugin generation must block subsequent guarded operations with PluginDisabled.
        runtime.bump_plugin_generation();
        assert!(matches!(
            runtime.get_checked("VaultId004", CacheScope::Temp, &ns, "guarded", 1024, &guard),
            Err(CoreError::Plugin(PluginError::PluginDisabled))
        ));

        // Advancing vault epoch must block subsequent guarded operations with StaleVaultEpoch.
        runtime.sync_vault_epoch(4);
        let fresh_gen_stale_epoch = CacheAccessGuard {
            expected_vault_epoch: Some(3),
            plugin_id: "alpha-plugin".to_owned(),
            prepared_plugin_generation: runtime.current_plugin_generation(),
            prepared_vault_epoch: 3,
        };
        assert!(matches!(
            runtime.delete_checked(
                "VaultId004",
                CacheScope::Temp,
                &ns,
                "guarded",
                &fresh_gen_stale_epoch
            ),
            Err(CoreError::StaleVaultEpoch)
        ));

        // Fresh heartbeat file keeps a session non-stale even when the session directory is >24h old.
        let synthetic_session = root.join("temp").join("session-888888-synthetic");
        fs::create_dir_all(&synthetic_session).expect("create synthetic session");
        let heartbeat = synthetic_session.join(SESSION_HEARTBEAT_FILE_NAME);
        fs::write(&heartbeat, b"1").expect("write fresh heartbeat");
        let now = SystemTime::now();
        let dir_meta = fs::symlink_metadata(&synthetic_session).expect("stat synthetic session");
        assert!(
            !is_temp_session_stale_by_mtime(&synthetic_session, &dir_meta, now),
            "fresh heartbeat must keep session alive on non-Linux sweep check"
        );
        let old_time = now.checked_sub(Duration::from_hours(48)).expect("48h ago");
        fs::OpenOptions::new()
            .write(true)
            .open(&heartbeat)
            .expect("open heartbeat")
            .set_modified(old_time)
            .expect("backdate heartbeat");
        assert!(
            is_temp_session_stale_by_mtime(&synthetic_session, &dir_meta, now),
            "48h-old heartbeat must be detected as stale"
        );

        drop(runtime);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn stale_cache_hit_refreshes_mtime_for_true_lru() {
        let root = temp_cache_workspace("lru-hit-touch");
        let runtime = CacheRuntime::new();
        runtime.set_roots(root.join("cache"), root.join("temp"));
        let ns = CacheNamespace::plugin("alpha-plugin").expect("alpha ns");

        let _ = runtime
            .put(&CacheWriteParams {
                content_type: Some("text/plain"),
                data: b"warm-entry",
                key: "warm",
                max_entry_bytes: 1024,
                namespace: &ns,
                namespace_quota_bytes: 4096,
                scope: CacheScope::Persistent,
                updated_at_ms: 1,
                vault_key: "VaultId005",
            })
            .expect("put warm");
        let entry_path = root
            .join("cache")
            .join("vaults")
            .join("VaultId005")
            .join("plugins")
            .join("alpha-plugin")
            .join(entry_file_name_for_key("warm"));
        let backdated = SystemTime::now()
            .checked_sub(Duration::from_secs(120))
            .expect("backdated timestamp");
        fs::OpenOptions::new()
            .write(true)
            .open(&entry_path)
            .expect("open entry")
            .set_modified(backdated)
            .expect("backdate entry");

        let loaded = runtime
            .get("VaultId005", CacheScope::Persistent, &ns, "warm", 1024)
            .expect("get warm")
            .expect("warm entry present");
        assert_eq!(loaded.data, b"warm-entry");
        let refreshed = fs::metadata(&entry_path)
            .expect("stat entry")
            .modified()
            .expect("entry mtime");
        assert!(
            refreshed > backdated,
            "stale cache hit (>60s) must refresh mtime for true LRU"
        );

        drop(runtime);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn concurrent_puts_and_gets_preserve_quota_accounting_and_epoch_fences() {
        let root = temp_cache_workspace("parallel-narrow-locks");
        let runtime = Arc::new(CacheRuntime::new());
        runtime.set_roots(root.join("cache"), root.join("temp"));
        runtime.sync_vault_epoch(1);
        let guard = CacheAccessGuard {
            expected_vault_epoch: Some(1),
            plugin_id: "alpha-plugin".to_owned(),
            prepared_plugin_generation: runtime.current_plugin_generation(),
            prepared_vault_epoch: 1,
        };

        std::thread::scope(|scope| {
            for worker in 0..4_usize {
                let runtime_ref = Arc::clone(&runtime);
                let guard_ref = &guard;
                scope.spawn(move || {
                    let ns = CacheNamespace::plugin("alpha-plugin").expect("ns");
                    for idx in 0..16_usize {
                        let key = format!("w{worker}:k{idx}");
                        let payload = format!("payload-{worker}-{idx}");
                        runtime_ref
                            .put_checked(
                                &CacheWriteParams {
                                    content_type: Some("text/plain"),
                                    data: payload.as_bytes(),
                                    key: &key,
                                    max_entry_bytes: 1024,
                                    namespace: &ns,
                                    namespace_quota_bytes: 64 * 1024,
                                    scope: CacheScope::Persistent,
                                    updated_at_ms: 100,
                                    vault_key: "VaultId006",
                                },
                                guard_ref,
                            )
                            .expect("parallel put_checked");
                        let loaded = runtime_ref
                            .get_checked(
                                "VaultId006",
                                CacheScope::Persistent,
                                &ns,
                                &key,
                                1024,
                                guard_ref,
                            )
                            .expect("parallel get_checked")
                            .expect("written entry present");
                        assert_eq!(loaded.data, payload.as_bytes());
                    }
                });
            }
        });

        let ns = CacheNamespace::plugin("alpha-plugin").expect("ns");
        let listed = runtime
            .list("VaultId006", CacheScope::Persistent, &ns, None)
            .expect("list parallel entries");
        assert_eq!(listed.entries.len(), 64);

        // Epoch bump via exclusive lifecycle_gate blocks stale guard immediately.
        runtime.sync_vault_epoch(2);
        assert!(matches!(
            runtime.get_checked(
                "VaultId006",
                CacheScope::Persistent,
                &ns,
                "w0:k0",
                1024,
                &guard,
            ),
            Err(CoreError::StaleVaultEpoch)
        ));

        drop(runtime);
        let _ = fs::remove_dir_all(&root);
    }
}
