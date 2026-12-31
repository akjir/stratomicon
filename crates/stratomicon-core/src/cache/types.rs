// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure data model, validation rules, and resource quota constants for the Stratomicon Cache API
//! (`LOCAL_CACHE` persistent and `LOCAL_TEMP` session-ephemeral partitions).

use stratomicon_library::{is_forbidden_control_or_bidi, is_valid_entity_id};

use crate::error::CoreError;
use crate::storage::layout::{is_valid_plugin_scope_id, is_valid_settings_domain_id};

/// Default MIME content type assigned when a cache `put` omits an explicit content type.
pub const DEFAULT_CACHE_CONTENT_TYPE: &str = "application/octet-stream";

/// Maximum permitted ASCII byte length of a cache entry `content_type` header (`128` bytes).
pub const MAX_CACHE_CONTENT_TYPE_BYTES: usize = 128;

/// Maximum permitted entries retained inside a single cache namespace before LRU eviction (`1_024`).
pub const MAX_CACHE_ENTRIES_PER_NAMESPACE: usize = 1_024;

/// Maximum single cache entry payload size permitted for Core plugins and internal subsystems (`8 MiB`).
pub const MAX_CACHE_ENTRY_BYTES_CORE: usize = 8 * 1024 * 1024;

/// Maximum single cache entry payload size permitted for External plugins (`2 MiB`).
pub const MAX_CACHE_ENTRY_BYTES_EXTERNAL: usize = 2 * 1024 * 1024;

/// Maximum permitted ASCII byte length of one cache key (`128` bytes).
pub const MAX_CACHE_KEY_BYTES: usize = 128;

/// Maximum permitted ASCII byte length of one `cache.list` key prefix filter (`128` bytes).
pub const MAX_CACHE_LIST_PREFIX_BYTES: usize = 128;

/// Maximum per-scope disk quota allocated to a single Core plugin or internal subsystem (`128 MiB`).
pub const MAX_PLUGIN_CACHE_BYTES_CORE: u64 = 128 * 1024 * 1024;

/// Maximum per-scope disk quota allocated to a single External plugin (`32 MiB`).
pub const MAX_PLUGIN_CACHE_BYTES_EXTERNAL: u64 = 32 * 1024 * 1024;

/// Maximum total persistent cache bytes retained across all namespaces in one vault (`256 MiB`).
pub const MAX_VAULT_CACHE_TOTAL_BYTES: u64 = 256 * 1024 * 1024;

/// Windows case-insensitive reserved device names rejected as standalone cache keys or stems.
const WINDOWS_RESERVED_NAMES: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

/// Summary returned after clearing one or more disposable cache partitions on disk.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CacheClearReport {
    /// Total bytes reclaimed across deleted `.entry` files.
    pub removed_bytes: u64,
    /// Total number of `.entry` files deleted.
    pub removed_entries: usize,
    /// Scope cleared by the request (`persistent`, `temp`, or `all`).
    pub scope: CacheClearScope,
}

/// Target partition selector for cache clearing requests.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum CacheClearScope {
    /// Clear both `LOCAL_CACHE` persistent entries and `LOCAL_TEMP` session entries.
    All,
    /// Clear only `LOCAL_CACHE` persistent entries.
    Persistent,
    /// Clear only `LOCAL_TEMP` active-session ephemeral entries.
    Temp,
}

impl CacheClearScope {
    /// Returns the canonical lowercase scope string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Persistent => "persistent",
            Self::Temp => "temp",
        }
    }

    /// Parses `"persistent"`, `"temp"`, or `"all"` into [`CacheClearScope`].
    #[must_use]
    pub fn from_str_name(raw: &str) -> Option<Self> {
        match raw {
            "all" => Some(Self::All),
            "persistent" => Some(Self::Persistent),
            "temp" => Some(Self::Temp),
            _ => None,
        }
    }
}

/// Outcome returned when deleting one key from a cache namespace.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CacheDeleteReport {
    /// True when an entry existed on disk and was removed.
    pub deleted: bool,
    /// Validated cache key targeted by the delete request.
    pub key: String,
}

/// Full cached entry returned by `cache.get` when the key exists and passes integrity checks.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CacheEntry {
    /// Validated bare content type stored alongside the payload.
    pub content_type: String,
    /// Raw opaque cached bytes.
    pub data: Vec<u8>,
    /// Original validated cache key.
    pub key: String,
    /// Exact byte length of `data`.
    pub size_bytes: u64,
    /// Milliseconds since Unix epoch recorded when this entry was written.
    pub updated_at_ms: u64,
}

/// Lightweight header metadata returned by `cache.put` and `cache.list` without loading payloads.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CacheEntryMeta {
    /// Validated bare content type stored alongside the payload.
    pub content_type: String,
    /// Original validated cache key.
    pub key: String,
    /// Exact byte length of the cached payload.
    pub size_bytes: u64,
    /// Milliseconds since Unix epoch recorded when this entry was written.
    pub updated_at_ms: u64,
}

/// Listing returned by `cache.list` for one namespace and optional prefix filter.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CacheListResult {
    /// Sorted metadata entries matching the optional prefix filter.
    pub entries: Vec<CacheEntryMeta>,
    /// Sum of `size_bytes` across the returned `entries`.
    pub total_bytes: u64,
}

/// Isolated owner namespace inside `LOCAL_CACHE` or `LOCAL_TEMP`.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum CacheNamespace {
    /// Internal Stratomicon subsystem partition (`core/<subsystem>/`).
    Core(String),
    /// Strictly sandboxed plugin partition (`plugins/<plugin_id>/`).
    Plugin(String),
}

impl CacheNamespace {
    /// Validates and constructs an internal subsystem [`CacheNamespace::Core`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::CacheInvalidInput`] if `subsystem` is not a valid lowercase identifier.
    pub fn core(subsystem: &str) -> Result<Self, CoreError> {
        if !is_valid_settings_domain_id(subsystem) {
            return Err(CoreError::CacheInvalidInput);
        }
        Ok(Self::Core(subsystem.to_owned()))
    }

    /// Validates and constructs a plugin-sandboxed [`CacheNamespace::Plugin`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::CacheInvalidInput`] if `plugin_id` is not a valid plugin identifier.
    pub fn plugin(plugin_id: &str) -> Result<Self, CoreError> {
        if !is_valid_plugin_scope_id(plugin_id) {
            return Err(CoreError::CacheInvalidInput);
        }
        Ok(Self::Plugin(plugin_id.to_owned()))
    }

    /// Returns the subdirectory name under `<vault_dir>` (`"core"` or `"plugins"`).
    #[must_use]
    pub const fn category_segment(&self) -> &'static str {
        match self {
            Self::Core(_) => "core",
            Self::Plugin(_) => "plugins",
        }
    }

    /// Returns the validated leaf directory name (`<subsystem>` or `<plugin_id>`).
    #[must_use]
    pub fn owner_segment(&self) -> &str {
        match self {
            Self::Core(name) | Self::Plugin(name) => name.as_str(),
        }
    }
}

/// Storage lifetime partition for a cache entry (`persistent` vs session-ephemeral `temp`).
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum CacheScope {
    /// Stored under `LOCAL_CACHE/vaults/<vault_key>/...` and retained across restarts.
    Persistent,
    /// Stored under `LOCAL_TEMP/<session_id>/vaults/<vault_key>/...` and purged on exit/startup GC.
    Temp,
}

impl CacheScope {
    /// Returns the canonical lowercase scope token (`"persistent"` or `"temp"`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Persistent => "persistent",
            Self::Temp => "temp",
        }
    }

    /// Parses `"persistent"` or `"temp"` into [`CacheScope`].
    #[must_use]
    pub fn from_str_name(raw: &str) -> Option<Self> {
        match raw {
            "persistent" => Some(Self::Persistent),
            "temp" => Some(Self::Temp),
            _ => None,
        }
    }
}

/// Host-wide and active-vault cache disk telemetry returned by `get_cache_stats`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct CacheStats {
    /// Total persistent cache bytes across all vaults under `LOCAL_CACHE/vaults/`.
    pub persistent_bytes: u64,
    /// Total persistent cache entries across all vaults under `LOCAL_CACHE/vaults/`.
    pub persistent_entries: usize,
    /// Configured per-vault persistent total quota in bytes.
    pub persistent_quota_bytes: u64,
    /// Per-plugin disk usage breakdown for the currently open vault (empty when no vault is open).
    pub plugin_partitions: Vec<PluginCachePartitionStats>,
    /// Total active-session temp cache bytes across all vaults under `LOCAL_TEMP/<session_id>/`.
    pub temp_bytes: u64,
    /// Total active-session temp cache entries across all vaults under `LOCAL_TEMP/<session_id>/`.
    pub temp_entries: usize,
    /// Persistent cache bytes belonging to the currently open vault (`0` when no vault is open).
    pub vault_persistent_bytes: u64,
    /// Persistent cache entries belonging to the currently open vault (`0` when no vault is open).
    pub vault_persistent_entries: usize,
    /// Active-session temp cache bytes belonging to the currently open vault (`0` when none open).
    pub vault_temp_bytes: u64,
    /// Active-session temp cache entries belonging to the currently open vault (`0` when none open).
    pub vault_temp_entries: usize,
}

/// Per-plugin usage entry embedded inside host [`CacheStats`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PluginCachePartitionStats {
    /// Persistent cache bytes used by this plugin in the active vault.
    pub persistent_bytes: u64,
    /// Persistent cache entries used by this plugin in the active vault.
    pub persistent_entries: usize,
    /// Plugin identifier owning this partition.
    pub plugin_id: String,
    /// Active-session temp cache bytes used by this plugin in the active vault.
    pub temp_bytes: u64,
    /// Active-session temp cache entries used by this plugin in the active vault.
    pub temp_entries: usize,
}

/// Isolated cache telemetry returned to a plugin caller via `plugin_cache_stats`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PluginCacheStats {
    /// Persistent cache bytes currently used by this plugin in the active vault.
    pub persistent_bytes: u64,
    /// Persistent cache entry count currently used by this plugin in the active vault.
    pub persistent_entries: usize,
    /// Per-plugin persistent cache quota in bytes.
    pub persistent_quota_bytes: u64,
    /// Plugin identifier owning this partition.
    pub plugin_id: String,
    /// Active-session temp cache bytes currently used by this plugin in the active vault.
    pub temp_bytes: u64,
    /// Active-session temp cache entry count currently used by this plugin in the active vault.
    pub temp_entries: usize,
    /// Per-plugin temp cache quota in bytes.
    pub temp_quota_bytes: u64,
}

/// Validates a MIME `content_type` string (`1..=128` printable ASCII bytes without control chars).
///
/// # Errors
///
/// Returns [`CoreError::CacheInvalidInput`] if empty, oversized, or containing unsafe characters.
pub fn validate_cache_content_type(raw: &str) -> Result<String, CoreError> {
    if raw.contains(['\r', '\n', '\0']) || raw.chars().any(is_forbidden_control_or_bidi) {
        return Err(CoreError::CacheInvalidInput);
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_CACHE_CONTENT_TYPE_BYTES {
        return Err(CoreError::CacheInvalidInput);
    }
    if !trimmed.bytes().all(|byte| {
        byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'.' | b'+' | b'_')
    }) {
        return Err(CoreError::CacheInvalidInput);
    }
    let Some((top, sub)) = trimmed.split_once('/') else {
        return Err(CoreError::CacheInvalidInput);
    };
    if top.is_empty() || sub.is_empty() || sub.contains('/') {
        return Err(CoreError::CacheInvalidInput);
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// Validates a cache entry key (`1..=128` ASCII `[A-Za-z0-9._:-]`, no traversal or reserved names).
///
/// # Errors
///
/// Returns [`CoreError::CacheInvalidInput`] when validation fails.
pub fn validate_cache_key(key: &str) -> Result<(), CoreError> {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > MAX_CACHE_KEY_BYTES {
        return Err(CoreError::CacheInvalidInput);
    }
    if bytes[0] == b'.' || bytes[0] == b'-' || key.contains("..") {
        return Err(CoreError::CacheInvalidInput);
    }
    if key.chars().any(is_forbidden_control_or_bidi)
        || !bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b':'))
    {
        return Err(CoreError::CacheInvalidInput);
    }
    let stem = key.split('.').next().unwrap_or(key);
    if WINDOWS_RESERVED_NAMES
        .iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
    {
        return Err(CoreError::CacheInvalidInput);
    }
    Ok(())
}

/// Validates an optional `cache.list` key prefix (`0..=128` ASCII `[A-Za-z0-9._:-]`, no `..`).
///
/// # Errors
///
/// Returns [`CoreError::CacheInvalidInput`] when validation fails.
pub fn validate_cache_prefix(prefix: &str) -> Result<(), CoreError> {
    if prefix.len() > MAX_CACHE_LIST_PREFIX_BYTES || prefix.contains("..") {
        return Err(CoreError::CacheInvalidInput);
    }
    if prefix.chars().any(is_forbidden_control_or_bidi)
        || !prefix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b':'))
    {
        return Err(CoreError::CacheInvalidInput);
    }
    Ok(())
}

/// Validates a vault partition key (`10`-char Base62 vault ID or deterministic `path-<16-hex>`).
///
/// # Errors
///
/// Returns [`CoreError::InvalidVaultPathSegment`] when `vault_key` is invalid.
pub(crate) fn validate_vault_partition_key(vault_key: &str) -> Result<(), CoreError> {
    if is_valid_entity_id(vault_key) {
        return Ok(());
    }
    if let Some(hex) = vault_key.strip_prefix("path-") {
        if hex.len() == 16
            && hex
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return Ok(());
        }
    }
    Err(CoreError::InvalidVaultPathSegment)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_key_validation_accepts_safe_keys_and_rejects_traversal_and_reserved_names() {
        for valid in [
            "a",
            "page_render:001",
            "graph.layout-v2",
            "sha256:abcdef0123456789",
        ] {
            assert!(
                validate_cache_key(valid).is_ok(),
                "expected valid cache key `{valid}`"
            );
        }

        let oversized = "k".repeat(MAX_CACHE_KEY_BYTES + 1);
        for invalid in [
            "",
            ".hidden",
            "-leading-dash",
            "a..b",
            "dir/file",
            "dir\\file",
            "bad\0null",
            "bad space",
            "CON",
            "nul.txt",
            "com1",
            "LPT9.bin",
            oversized.as_str(),
        ] {
            assert!(
                matches!(
                    validate_cache_key(invalid),
                    Err(CoreError::CacheInvalidInput)
                ),
                "expected invalid cache key rejection for `{invalid}`"
            );
        }
    }

    #[test]
    fn cache_content_type_validation_enforces_bare_mime_essence() {
        assert_eq!(
            validate_cache_content_type("Application/JSON").expect("valid mime"),
            "application/json"
        );
        assert_eq!(
            validate_cache_content_type("image/png").expect("valid png"),
            "image/png"
        );
        for invalid in ["", "text", "a/b/c", "text/plain; charset=utf-8", "a/b\r\n"] {
            assert!(
                matches!(
                    validate_cache_content_type(invalid),
                    Err(CoreError::CacheInvalidInput)
                ),
                "expected invalid content type rejection for `{invalid}`"
            );
        }
    }
}
