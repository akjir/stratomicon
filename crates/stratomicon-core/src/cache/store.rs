// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Symlink-safe, bounded, off-lock disk engine ([`CacheRuntime`]) backing Stratomicon's Cache API
//! across `LOCAL_CACHE` (`persistent`) and session-isolated `LOCAL_TEMP` (`temp`) roots.
//!
//! Each cache entry is stored atomically in a single self-describing `<sha256(key)>.entry` binary
//! envelope so case-insensitive filesystems never collide, headers can be scanned without reading
//! multi-megabyte payloads, and partial/corrupt files fail closed as clean cache misses.

use std::collections::BTreeMap;
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, PoisonError, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use stratomicon_library::sha256_hex;

use crate::error::CoreError;
use crate::fs_util::{
    ensure_dir_not_symlinked, ensure_non_symlink_directory, is_symlink_or_reparse_point,
    open_regular_file_nofollow, strip_path_prefix_with_case, write_bytes_atomically,
};
use crate::logging::{DeferredLogQueue, LogLevel, LogSubsystem};
use crate::storage::layout::{ensure_private_temp_directory, is_valid_plugin_scope_id};

use super::types::{
    validate_cache_content_type, validate_cache_key, validate_cache_prefix,
    validate_vault_partition_key, CacheClearReport, CacheClearScope, CacheDeleteReport, CacheEntry,
    CacheEntryMeta, CacheListResult, CacheNamespace, CacheScope, CacheStats,
    PluginCachePartitionStats, PluginCacheStats, DEFAULT_CACHE_CONTENT_TYPE,
    MAX_CACHE_CONTENT_TYPE_BYTES, MAX_CACHE_ENTRIES_PER_NAMESPACE, MAX_CACHE_KEY_BYTES,
    MAX_VAULT_CACHE_TOTAL_BYTES,
};

/// File extension used for self-describing atomic cache envelopes.
const CACHE_ENTRY_EXTENSION: &str = ".entry";

/// Binary magic + format version (`SCAC\x01`) starting every `.entry` cache file.
const CACHE_ENVELOPE_MAGIC: [u8; 5] = *b"SCAC\x01";

/// Fixed binary header framing size excluding variable `key`, `content_type`, and `payload` bytes.
/// Layout: `magic(5) + key_len(2) + content_type_len(2) + updated_at_ms(8) + payload_len(4) = 21`.
const CACHE_ENVELOPE_FIXED_HEADER_BYTES: usize = 21;

/// Maximum serialized header bytes read when scanning entry metadata for `list()`.
const MAX_CACHE_HEADER_BYTES: usize =
    CACHE_ENVELOPE_FIXED_HEADER_BYTES + MAX_CACHE_KEY_BYTES + MAX_CACHE_CONTENT_TYPE_BYTES;

/// Maximum directory entries inspected during a single stale-session GC pass under `LOCAL_TEMP`.
const MAX_STALE_SESSION_SCAN_ENTRIES: usize = 256;

/// Maximum directory entries inspected when enumerating vaults or plugin partitions for telemetry.
const MAX_TELEMETRY_SCAN_DIRS: usize = 256;

/// Fallback age threshold (`24h`) for purging unrecognized stale temp sessions on platforms without `/proc`.
const STALE_SESSION_MAX_AGE: Duration = Duration::from_hours(24);

/// Subdirectory prefix naming per-process ephemeral session directories inside `LOCAL_TEMP`.
const TEMP_SESSION_DIR_PREFIX: &str = "session-";

/// Partition directory holding per-vault cache trees (`vaults/<vault_key>/`).
const VAULTS_PARTITION_SUBDIRECTORY: &str = "vaults";

/// Monotonic sequence distinguishing multiple [`CacheRuntime`] instances within one OS process.
static SESSION_SEQ: AtomicU64 = AtomicU64::new(1);

/// Snapshot of configured `LOCAL_CACHE` and `LOCAL_TEMP` root paths.
struct CacheRoots {
    cache_root: Option<PathBuf>,
    temp_root: Option<PathBuf>,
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

/// Candidate `.entry` file inspected during LRU quota eviction.
struct EvictionCandidate {
    modified: SystemTime,
    path: PathBuf,
    size_bytes: u64,
}

/// Pre-validated context prepared under a short `CoreApi` lock so `CoreBridge` executes plugin
/// cache disk I/O strictly off the writer mutex.
#[derive(Clone)]
pub struct PreparedPluginCacheAccess {
    /// Maximum single entry payload bytes permitted for this plugin (`Core` vs `External`).
    pub max_entry_bytes: usize,
    /// Validated plugin namespace (`plugins/<plugin_id>`).
    pub namespace: CacheNamespace,
    /// Per-scope namespace byte quota (`Core` vs `External`).
    pub quota_bytes: u64,
    /// Thread-safe cache runtime handle.
    pub runtime: Arc<CacheRuntime>,
    /// Current wall-clock Unix epoch timestamp in milliseconds for write metadata.
    pub updated_at_ms: u64,
    /// Partition key identifying the currently open vault (`<vault_id>` or `path-<16-hex>`).
    pub vault_key: String,
}

/// Thread-safe, off-lock cache storage engine shared between [`crate::CoreApi`] and `CoreBridge`.
pub struct CacheRuntime {
    io_lock: Mutex<()>,
    log_queue: Option<DeferredLogQueue>,
    roots: RwLock<CacheRoots>,
    session_id: String,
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
        let _guard = self.io_lock.lock().unwrap_or_else(PoisonError::into_inner);
        let (cache_root, temp_root) = self.snapshot_roots();
        let mut removed_entries: usize = 0;
        let mut removed_bytes: u64 = 0;

        if matches!(scope, CacheClearScope::Persistent | CacheClearScope::All) {
            if let Some(root) = cache_root.as_deref() {
                let (entries, bytes) = clear_partition_root(root, vault_key_filter)?;
                removed_entries = removed_entries.saturating_add(entries);
                removed_bytes = removed_bytes.saturating_add(bytes);
            }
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
        }

        Ok(CacheClearReport {
            removed_bytes,
            removed_entries,
            scope,
        })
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
        validate_vault_partition_key(vault_key)?;
        let _guard = self.io_lock.lock().unwrap_or_else(PoisonError::into_inner);
        let mut removed_entries: usize = 0;
        let mut removed_bytes: u64 = 0;

        if matches!(scope, CacheClearScope::Persistent | CacheClearScope::All) {
            if let Some(dir) =
                self.resolve_existing_namespace_dir(vault_key, CacheScope::Persistent, namespace)?
            {
                let (entries, bytes) = remove_entry_files_in_dir(&dir)?;
                removed_entries = removed_entries.saturating_add(entries);
                removed_bytes = removed_bytes.saturating_add(bytes);
            }
        }
        if matches!(scope, CacheClearScope::Temp | CacheClearScope::All) {
            if let Some(dir) =
                self.resolve_existing_namespace_dir(vault_key, CacheScope::Temp, namespace)?
            {
                let (entries, bytes) = remove_entry_files_in_dir(&dir)?;
                removed_entries = removed_entries.saturating_add(entries);
                removed_bytes = removed_bytes.saturating_add(bytes);
            }
        }

        Ok(CacheClearReport {
            removed_bytes,
            removed_entries,
            scope,
        })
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
        validate_vault_partition_key(vault_key)?;
        validate_cache_key(key)?;
        let _guard = self.io_lock.lock().unwrap_or_else(PoisonError::into_inner);
        let Some(namespace_dir) =
            self.resolve_existing_namespace_dir(vault_key, scope, namespace)?
        else {
            return Ok(CacheDeleteReport {
                deleted: false,
                key: key.to_owned(),
            });
        };
        let entry_path = namespace_dir.join(entry_file_name_for_key(key));
        let deleted = delete_regular_entry_file(&entry_path)?;
        Ok(CacheDeleteReport {
            deleted,
            key: key.to_owned(),
        })
    }

    /// Reads one validated cache entry from `(vault_key, scope, namespace)`, verifying key match
    /// and payload length and removing corrupt `.entry` files as clean cache misses.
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
        validate_vault_partition_key(vault_key)?;
        validate_cache_key(key)?;
        let Some(namespace_dir) =
            self.resolve_existing_namespace_dir(vault_key, scope, namespace)?
        else {
            return Ok(None);
        };
        let entry_path = namespace_dir.join(entry_file_name_for_key(key));
        let max_file_bytes = max_envelope_bytes(max_entry_bytes);
        let (mut file, _meta) = match open_regular_file_nofollow(&entry_path) {
            Ok(opened) => opened,
            Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        let mut raw = Vec::new();
        let read_limit = u64::try_from(max_file_bytes.saturating_add(1)).unwrap_or(u64::MAX);
        file.by_ref().take(read_limit).read_to_end(&mut raw)?;
        if raw.len() > max_file_bytes {
            let _ = delete_regular_entry_file(&entry_path);
            return Ok(None);
        }
        let Some(decoded) = decode_entry_full(&raw, key, max_entry_bytes) else {
            let _ = delete_regular_entry_file(&entry_path);
            return Ok(None);
        };
        Ok(Some(decoded))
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
        validate_vault_partition_key(vault_key)?;
        let normalized_prefix = prefix.unwrap_or("");
        validate_cache_prefix(normalized_prefix)?;
        let Some(namespace_dir) =
            self.resolve_existing_namespace_dir(vault_key, scope, namespace)?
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
            let Some(meta) = read_entry_header_only(&path) else {
                let _ = delete_regular_entry_file(&path);
                continue;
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
        Ok(CacheListResult {
            entries,
            total_bytes,
        })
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
        validate_vault_partition_key(vault_key)?;
        let namespace = CacheNamespace::plugin(plugin_id)?;
        let (persistent_entries, persistent_bytes) = self
            .resolve_existing_namespace_dir(vault_key, CacheScope::Persistent, &namespace)?
            .map_or((0, 0), |dir| measure_entry_dir(&dir));
        let (temp_entries, temp_bytes) = self
            .resolve_existing_namespace_dir(vault_key, CacheScope::Temp, &namespace)?
            .map_or((0, 0), |dir| measure_entry_dir(&dir));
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

    /// Atomically writes one cache entry under `(vault_key, scope, namespace)` after enforcing
    /// key/content-type validation, per-entry cap, non-symlink containment, and LRU quota eviction.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid input, oversized payload, quota overflow, symlink, or I/O error.
    pub fn put(&self, params: &CacheWriteParams<'_>) -> Result<CacheEntryMeta, CoreError> {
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

        let _guard = self.io_lock.lock().unwrap_or_else(PoisonError::into_inner);
        let (vault_dir, namespace_dir) =
            self.ensure_namespace_dir(params.vault_key, params.scope, params.namespace)?;
        let entry_path = namespace_dir.join(entry_file_name_for_key(params.key));

        match fs::symlink_metadata(&entry_path) {
            Ok(meta) => {
                if is_symlink_or_reparse_point(&meta) || !meta.is_file() {
                    return Err(CoreError::InvalidVaultPathSegment);
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(CoreError::Io(error)),
        }

        write_bytes_atomically(
            &entry_path,
            ".stratomicon-cache-",
            ".tmp",
            &envelope,
            true,
            CoreError::InvalidVaultPathSegment,
        )?;

        evict_namespace_lru(
            &namespace_dir,
            params.namespace_quota_bytes,
            MAX_CACHE_ENTRIES_PER_NAMESPACE,
            &entry_path,
            self.log_queue.as_ref(),
        );
        if params.scope == CacheScope::Persistent {
            evict_vault_tree_lru(
                &vault_dir,
                MAX_VAULT_CACHE_TOTAL_BYTES,
                &entry_path,
                self.log_queue.as_ref(),
            );
        }

        Ok(CacheEntryMeta {
            content_type: normalized_content_type,
            key: params.key.to_owned(),
            size_bytes: u64::try_from(params.data.len()).unwrap_or(u64::MAX),
            updated_at_ms: params.updated_at_ms,
        })
    }

    /// Returns this runtime's unique per-session temp directory segment.
    #[must_use]
    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    /// Updates `LOCAL_CACHE` and `LOCAL_TEMP` root directories and sweeps stale dead-process
    /// temp session directories under the new `LOCAL_TEMP` root.
    pub fn set_roots(&self, cache_root: PathBuf, temp_root: PathBuf) {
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
        sweep_stale_temp_sessions(&sweep_root, &self.session_id, self.log_queue.as_ref());
    }

    /// Collects host-wide and active-vault cache disk telemetry across `LOCAL_CACHE` and `LOCAL_TEMP`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `active_vault_key` is invalid.
    pub fn stats(&self, active_vault_key: Option<&str>) -> Result<CacheStats, CoreError> {
        if let Some(vault_key) = active_vault_key {
            validate_vault_partition_key(vault_key)?;
        }
        let (cache_root, temp_root) = self.snapshot_roots();
        let mut stats = CacheStats {
            persistent_quota_bytes: MAX_VAULT_CACHE_TOTAL_BYTES,
            ..CacheStats::default()
        };

        if let Some(root) = cache_root.as_deref() {
            let (entries, bytes) = measure_vaults_partition(root);
            stats.persistent_entries = entries;
            stats.persistent_bytes = bytes;
            if let Some(vault_key) = active_vault_key {
                let (v_entries, v_bytes) = measure_single_vault_tree(
                    &root.join(VAULTS_PARTITION_SUBDIRECTORY).join(vault_key),
                );
                stats.vault_persistent_entries = v_entries;
                stats.vault_persistent_bytes = v_bytes;
            }
        }
        if let Some(temp_base) = temp_root.as_deref() {
            let session_root = temp_base.join(&self.session_id);
            let (entries, bytes) = measure_vaults_partition(&session_root);
            stats.temp_entries = entries;
            stats.temp_bytes = bytes;
            if let Some(vault_key) = active_vault_key {
                let (v_entries, v_bytes) = measure_single_vault_tree(
                    &session_root
                        .join(VAULTS_PARTITION_SUBDIRECTORY)
                        .join(vault_key),
                );
                stats.vault_temp_entries = v_entries;
                stats.vault_temp_bytes = v_bytes;
            }
        }

        if let Some(vault_key) = active_vault_key {
            let mut per_plugin: BTreeMap<String, PluginCachePartitionStats> = BTreeMap::new();
            if let Some(root) = cache_root.as_deref() {
                collect_plugin_partition_stats(
                    &root
                        .join(VAULTS_PARTITION_SUBDIRECTORY)
                        .join(vault_key)
                        .join("plugins"),
                    true,
                    &mut per_plugin,
                );
            }
            if let Some(temp_base) = temp_root.as_deref() {
                collect_plugin_partition_stats(
                    &temp_base
                        .join(&self.session_id)
                        .join(VAULTS_PARTITION_SUBDIRECTORY)
                        .join(vault_key)
                        .join("plugins"),
                    false,
                    &mut per_plugin,
                );
            }
            stats.plugin_partitions = per_plugin.into_values().collect();
        }

        Ok(stats)
    }

    /// Internal constructor shared by [`CacheRuntime::new`] and [`CacheRuntime::with_log_queue`].
    fn create(log_queue: Option<DeferredLogQueue>) -> Self {
        let seq = SESSION_SEQ.fetch_add(1, Ordering::Relaxed);
        let session_id = format!("{TEMP_SESSION_DIR_PREFIX}{}-{seq:x}", process::id());
        Self {
            io_lock: Mutex::new(()),
            log_queue,
            roots: RwLock::new(CacheRoots {
                cache_root: None,
                temp_root: None,
            }),
            session_id,
        }
    }

    /// Creates and validates the non-symlink directory chain for `(vault_key, scope, namespace)`.
    fn ensure_namespace_dir(
        &self,
        vault_key: &str,
        scope: CacheScope,
        namespace: &CacheNamespace,
    ) -> Result<(PathBuf, PathBuf), CoreError> {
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
        Ok((target_vault_dir, namespace_dir))
    }

    /// Resolves an existing non-symlink namespace directory without creating missing directories.
    fn resolve_existing_namespace_dir(
        &self,
        vault_key: &str,
        scope: CacheScope,
        namespace: &CacheNamespace,
    ) -> Result<Option<PathBuf>, CoreError> {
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
                Ok(Some(namespace_dir))
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
            Err(error) => Err(CoreError::Io(error)),
        }
    }

    /// Snapshots the currently configured `(cache_root, temp_root)` without holding `io_lock`.
    fn snapshot_roots(&self) -> (Option<PathBuf>, Option<PathBuf>) {
        let guard = self.roots.read().unwrap_or_else(PoisonError::into_inner);
        (guard.cache_root.clone(), guard.temp_root.clone())
    }
}

impl Default for CacheRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for CacheRuntime {
    fn drop(&mut self) {
        let temp_root = self
            .roots
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .temp_root
            .clone();
        if let Some(root) = temp_root {
            let session_dir = root.join(&self.session_id);
            remove_contained_subdir_best_effort(&root, &session_dir);
        }
    }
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

/// Accumulates per-plugin persistent or temp stats from `<vault_dir>/plugins/`.
fn collect_plugin_partition_stats(
    plugins_dir: &Path,
    is_persistent: bool,
    out: &mut BTreeMap<String, PluginCachePartitionStats>,
) {
    let Ok(meta) = fs::symlink_metadata(plugins_dir) else {
        return;
    };
    if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(plugins_dir) else {
        return;
    };
    for entry in entries.flatten().take(MAX_TELEMETRY_SCAN_DIRS) {
        let file_name = entry.file_name();
        let Some(plugin_id) = file_name.to_str() else {
            continue;
        };
        if !is_valid_plugin_scope_id(plugin_id) {
            continue;
        }
        let path = entry.path();
        let Ok(child_meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if is_symlink_or_reparse_point(&child_meta) || !child_meta.is_dir() {
            continue;
        }
        let (count, bytes) = measure_entry_dir(&path);
        if count == 0 && bytes == 0 {
            continue;
        }
        let slot = out
            .entry(plugin_id.to_owned())
            .or_insert_with(|| PluginCachePartitionStats {
                persistent_bytes: 0,
                persistent_entries: 0,
                plugin_id: plugin_id.to_owned(),
                temp_bytes: 0,
                temp_entries: 0,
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

/// Decodes the full binary envelope and verifies key match and exact payload length.
fn decode_entry_full(
    bytes: &[u8],
    expected_key: &str,
    max_entry_bytes: usize,
) -> Option<CacheEntry> {
    let (meta, payload_offset) = decode_entry_header(bytes)?;
    if meta.key != expected_key {
        return None;
    }
    let payload_len = usize::try_from(meta.size_bytes).ok()?;
    if payload_len > max_entry_bytes {
        return None;
    }
    let payload = bytes.get(payload_offset..)?;
    if payload.len() != payload_len {
        return None;
    }
    Some(CacheEntry {
        content_type: meta.content_type,
        data: payload.to_vec(),
        key: meta.key,
        size_bytes: meta.size_bytes,
        updated_at_ms: meta.updated_at_ms,
    })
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

/// Deletes one regular non-symlink `.entry` file, returning `true` if a file was removed.
fn delete_regular_entry_file(path: &Path) -> Result<bool, CoreError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_symlink_or_reparse_point(&meta) || !meta.is_file() {
                return Err(CoreError::InvalidVaultPathSegment);
            }
            match fs::remove_file(path) {
                Ok(()) => Ok(true),
                Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
                Err(error) => Err(CoreError::Io(error)),
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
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

/// Evicts oldest `.entry` files in one namespace directory until both byte and count caps hold.
fn evict_namespace_lru(
    namespace_dir: &Path,
    max_bytes: u64,
    max_entries: usize,
    protect_path: &Path,
    log_queue: Option<&DeferredLogQueue>,
) {
    let mut candidates = Vec::new();
    collect_eviction_candidates(namespace_dir, &mut candidates);
    evict_candidates_to_bounds(candidates, max_bytes, max_entries, protect_path, log_queue);
}

/// Evicts oldest `.entry` files across an entire vault's `core/*` and `plugins/*` directories
/// until total persistent cache bytes fit within `max_bytes`.
fn evict_vault_tree_lru(
    vault_dir: &Path,
    max_bytes: u64,
    protect_path: &Path,
    log_queue: Option<&DeferredLogQueue>,
) {
    let mut candidates = Vec::new();
    for category in ["core", "plugins"] {
        let category_dir = vault_dir.join(category);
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
    evict_candidates_to_bounds(candidates, max_bytes, usize::MAX, protect_path, log_queue);
}

/// Sorts candidates oldest-first and deletes non-protected entries until byte and count limits hold.
fn evict_candidates_to_bounds(
    mut candidates: Vec<EvictionCandidate>,
    max_bytes: u64,
    max_entries: usize,
    protect_path: &Path,
    log_queue: Option<&DeferredLogQueue>,
) {
    let mut total_bytes: u64 = candidates
        .iter()
        .fold(0u64, |acc, item| acc.saturating_add(item.size_bytes));
    let mut total_entries = candidates.len();
    if total_bytes <= max_bytes && total_entries <= max_entries {
        return;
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

/// Measures `(entry_count, total_bytes)` across `core/*` and `plugins/*` of one vault directory.
fn measure_single_vault_tree(vault_dir: &Path) -> (usize, u64) {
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
        }
    }
    (total_count, total_bytes)
}

/// Measures `(entry_count, total_bytes)` across all vault subtrees under `<root>/vaults/`.
fn measure_vaults_partition(root: &Path) -> (usize, u64) {
    let vaults_dir = root.join(VAULTS_PARTITION_SUBDIRECTORY);
    let Ok(meta) = fs::symlink_metadata(&vaults_dir) else {
        return (0, 0);
    };
    if is_symlink_or_reparse_point(&meta) || !meta.is_dir() {
        return (0, 0);
    }
    let Ok(entries) = fs::read_dir(&vaults_dir) else {
        return (0, 0);
    };
    let mut total_count: usize = 0;
    let mut total_bytes: u64 = 0;
    for entry in entries.flatten().take(MAX_TELEMETRY_SCAN_DIRS) {
        let (count, bytes) = measure_single_vault_tree(&entry.path());
        total_count = total_count.saturating_add(count);
        total_bytes = total_bytes.saturating_add(bytes);
    }
    (total_count, total_bytes)
}

/// Reads only the leading header bytes (`<= MAX_CACHE_HEADER_BYTES`) of one `.entry` file.
fn read_entry_header_only(path: &Path) -> Option<CacheEntryMeta> {
    let (file, meta) = open_regular_file_nofollow(path).ok()?;
    let file_len = meta.len();
    let mut header_buf = Vec::with_capacity(MAX_CACHE_HEADER_BYTES.min(512));
    let cap = u64::try_from(MAX_CACHE_HEADER_BYTES).unwrap_or(u64::MAX);
    file.take(cap).read_to_end(&mut header_buf).ok()?;
    let (meta, payload_offset) = decode_entry_header(&header_buf)?;
    let expected_total = u64::try_from(payload_offset)
        .ok()?
        .checked_add(meta.size_bytes)?;
    if file_len != expected_total {
        return None;
    }
    Some(meta)
}

/// Best-effort removes `target_dir` only after proving non-symlink containment inside `root`.
fn remove_contained_subdir_best_effort(root: &Path, target_dir: &Path) {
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
    if strip_path_prefix_with_case(&canonical_target, &canonical_root, cfg!(windows)).is_none() {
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

/// Best-effort garbage collects dead-process `session-<pid>-<seq>` directories under `temp_root`.
fn sweep_stale_temp_sessions(
    temp_root: &Path,
    active_session_id: &str,
    log_queue: Option<&DeferredLogQueue>,
) {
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
        let is_stale = is_temp_session_stale(session_pid, &meta, now);
        if is_stale {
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

/// Determines whether a foreign-PID session directory is stale and safe to remove.
fn is_temp_session_stale(session_pid: u32, meta: &fs::Metadata, now: SystemTime) -> bool {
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
    meta.modified()
        .ok()
        .and_then(|modified| now.duration_since(modified).ok())
        .is_some_and(|age| age >= STALE_SESSION_MAX_AGE)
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

        // Temp write creates session directory and disappears on Drop.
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

        // Enforce tight namespace quota LRU eviction: writing a second 64-byte entry into a 180-byte
        // quota evicts the earlier entry while keeping the freshly written entry intact.
        let quota_ns = CacheNamespace::plugin("quota-plugin").expect("quota ns");
        let _ = runtime
            .put(&CacheWriteParams {
                content_type: Some("application/octet-stream"),
                data: &[1u8; 64],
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
                data: &[2u8; 64],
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
}
