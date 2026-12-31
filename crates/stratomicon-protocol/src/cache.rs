// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared wire DTOs for the central Cache API (`LOCAL_CACHE` persistent and `LOCAL_TEMP`
//! session-ephemeral storage) across Tauri IPC and HTTP REST transports.

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    encode_base64, CacheClearReport, CacheClearScope, CacheDeleteReport, CacheEntry,
    CacheEntryMeta, CacheListResult, CacheScope, CacheStats, CoreError, PluginCachePartitionStats,
    PluginCacheStats,
};

/// Summary returned by `clear_cache` and `plugin_cache_clear`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheClearReportDto {
    /// Total bytes reclaimed across deleted `.entry` files.
    pub removed_bytes: u64,
    /// Total number of `.entry` files removed.
    pub removed_entries: usize,
    /// Cleared scope (`persistent`, `temp`, or `all`).
    pub scope: String,
}

impl From<CacheClearReport> for CacheClearReportDto {
    fn from(report: CacheClearReport) -> Self {
        Self {
            removed_bytes: report.removed_bytes,
            removed_entries: report.removed_entries,
            scope: report.scope.as_str().to_owned(),
        }
    }
}

/// Request payload for `clear_cache`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheClearRequestDto {
    /// Scope to clear (`"persistent"`, `"temp"`, or `"all"`; defaults to `"persistent"`).
    #[serde(default)]
    pub scope: Option<String>,
    /// When `true`, clears only the currently open vault's partition (fails if no vault is open).
    #[serde(default)]
    pub vault_only: bool,
}

/// Result returned by `plugin_cache_delete`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheDeleteReportDto {
    /// True when an entry existed on disk and was removed.
    pub deleted: bool,
    /// Validated cache key targeted by the request.
    pub key: String,
}

impl From<CacheDeleteReport> for CacheDeleteReportDto {
    fn from(report: CacheDeleteReport) -> Self {
        Self {
            deleted: report.deleted,
            key: report.key,
        }
    }
}

/// Serialized cache entry payload returned inside [`CacheGetResponseDto`].
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheEntryDto {
    /// Validated bare MIME content type stored with the entry.
    pub content_type: String,
    /// RFC 4648 base64-encoded entry payload bytes.
    pub data_base64: String,
    /// Original validated cache key.
    pub key: String,
    /// Exact decoded byte length of `data_base64`.
    pub size_bytes: u64,
    /// Wall-clock Unix epoch timestamp in milliseconds recorded on write.
    pub updated_at_ms: u64,
}

impl From<CacheEntry> for CacheEntryDto {
    fn from(entry: CacheEntry) -> Self {
        Self {
            content_type: entry.content_type,
            data_base64: encode_base64(&entry.data),
            key: entry.key,
            size_bytes: entry.size_bytes,
            updated_at_ms: entry.updated_at_ms,
        }
    }
}

/// Lightweight cache entry metadata returned by `plugin_cache_put` and `plugin_cache_list`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheEntryMetaDto {
    /// Validated bare MIME content type stored with the entry.
    pub content_type: String,
    /// Original validated cache key.
    pub key: String,
    /// Exact payload byte length on disk.
    pub size_bytes: u64,
    /// Wall-clock Unix epoch timestamp in milliseconds recorded on write.
    pub updated_at_ms: u64,
}

impl From<CacheEntryMeta> for CacheEntryMetaDto {
    fn from(meta: CacheEntryMeta) -> Self {
        Self {
            content_type: meta.content_type,
            key: meta.key,
            size_bytes: meta.size_bytes,
            updated_at_ms: meta.updated_at_ms,
        }
    }
}

/// Envelope returned by `plugin_cache_get` (`entry: null` on cache miss).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheGetResponseDto {
    /// Present entry payload when cached and valid; `None` on cache miss.
    pub entry: Option<CacheEntryDto>,
}

/// Listing returned by `plugin_cache_list`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheListDto {
    /// Sorted matching cache entry metadata records.
    pub entries: Vec<CacheEntryMetaDto>,
    /// Combined payload byte count across all returned entries.
    pub total_bytes: u64,
}

impl From<CacheListResult> for CacheListDto {
    fn from(result: CacheListResult) -> Self {
        Self {
            entries: result
                .entries
                .into_iter()
                .map(CacheEntryMetaDto::from)
                .collect(),
            total_bytes: result.total_bytes,
        }
    }
}

/// Host-wide and active-vault cache disk usage telemetry returned by `get_cache_stats`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStatsDto {
    /// Total persistent cache bytes across all vaults.
    pub persistent_bytes: u64,
    /// Total persistent cache entry count across all vaults.
    pub persistent_entries: usize,
    /// Per-vault persistent cache quota in bytes.
    pub persistent_quota_bytes: u64,
    /// Per-plugin disk usage breakdown for the active vault.
    pub plugin_partitions: Vec<PluginCachePartitionStatsDto>,
    /// Total active-session temp cache bytes across all vaults.
    pub temp_bytes: u64,
    /// Total active-session temp cache entry count across all vaults.
    pub temp_entries: usize,
    /// Persistent cache bytes used by the active vault (`0` when closed).
    pub vault_persistent_bytes: u64,
    /// Persistent cache entry count used by the active vault (`0` when closed).
    pub vault_persistent_entries: usize,
    /// Active-session temp cache bytes used by the active vault (`0` when closed).
    pub vault_temp_bytes: u64,
    /// Active-session temp cache entry count used by the active vault (`0` when closed).
    pub vault_temp_entries: usize,
}

impl From<CacheStats> for CacheStatsDto {
    fn from(stats: CacheStats) -> Self {
        Self {
            persistent_bytes: stats.persistent_bytes,
            persistent_entries: stats.persistent_entries,
            persistent_quota_bytes: stats.persistent_quota_bytes,
            plugin_partitions: stats
                .plugin_partitions
                .into_iter()
                .map(PluginCachePartitionStatsDto::from)
                .collect(),
            temp_bytes: stats.temp_bytes,
            temp_entries: stats.temp_entries,
            vault_persistent_bytes: stats.vault_persistent_bytes,
            vault_persistent_entries: stats.vault_persistent_entries,
            vault_temp_bytes: stats.vault_temp_bytes,
            vault_temp_entries: stats.vault_temp_entries,
        }
    }
}

/// Request payload for `plugin_cache_clear`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCacheClearRequestDto {
    /// Optional monotonic vault epoch guard rejecting stale writes across vault switches.
    #[serde(default)]
    pub expected_vault_epoch: Option<u64>,
    /// Active plugin identifier owning the isolated cache namespace.
    pub plugin_id: String,
    /// Cache scope to clear (`"persistent"`, `"temp"`, or `"all"`).
    pub scope: String,
}

/// Request payload for `plugin_cache_delete`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCacheDeleteRequestDto {
    /// Optional monotonic vault epoch guard rejecting stale writes across vault switches.
    #[serde(default)]
    pub expected_vault_epoch: Option<u64>,
    /// Validated cache key to delete.
    pub key: String,
    /// Active plugin identifier owning the isolated cache namespace.
    pub plugin_id: String,
    /// Target cache scope (`"persistent"` or `"temp"`).
    pub scope: String,
}

/// Request payload for `plugin_cache_get`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCacheGetRequestDto {
    /// Validated cache key to read.
    pub key: String,
    /// Active plugin identifier owning the isolated cache namespace.
    pub plugin_id: String,
    /// Target cache scope (`"persistent"` or `"temp"`).
    pub scope: String,
}

/// Request payload for `plugin_cache_list`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCacheListRequestDto {
    /// Active plugin identifier owning the isolated cache namespace.
    pub plugin_id: String,
    /// Optional key prefix filter.
    #[serde(default)]
    pub prefix: Option<String>,
    /// Target cache scope (`"persistent"` or `"temp"`).
    pub scope: String,
}

/// Per-plugin disk usage breakdown inside [`CacheStatsDto`].
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCachePartitionStatsDto {
    /// Persistent cache bytes used by this plugin in the active vault.
    pub persistent_bytes: u64,
    /// Persistent cache entry count used by this plugin in the active vault.
    pub persistent_entries: usize,
    /// Plugin identifier owning this partition.
    pub plugin_id: String,
    /// Active-session temp cache bytes used by this plugin in the active vault.
    pub temp_bytes: u64,
    /// Active-session temp cache entry count used by this plugin in the active vault.
    pub temp_entries: usize,
}

impl From<PluginCachePartitionStats> for PluginCachePartitionStatsDto {
    fn from(stats: PluginCachePartitionStats) -> Self {
        Self {
            persistent_bytes: stats.persistent_bytes,
            persistent_entries: stats.persistent_entries,
            plugin_id: stats.plugin_id,
            temp_bytes: stats.temp_bytes,
            temp_entries: stats.temp_entries,
        }
    }
}

/// Request payload for `plugin_cache_put`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCachePutRequestDto {
    /// Optional bare MIME content type (defaults to `application/octet-stream`).
    #[serde(default)]
    pub content_type: Option<String>,
    /// Strict RFC 4648 base64-encoded entry bytes.
    pub data_base64: String,
    /// Optional monotonic vault epoch guard rejecting stale writes across vault switches.
    #[serde(default)]
    pub expected_vault_epoch: Option<u64>,
    /// Validated cache key.
    pub key: String,
    /// Active plugin identifier owning the isolated cache namespace.
    pub plugin_id: String,
    /// Target cache scope (`"persistent"` or `"temp"`).
    pub scope: String,
}

/// Isolated cache usage telemetry returned by `plugin_cache_stats`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCacheStatsDto {
    /// Persistent cache bytes used by this plugin in the active vault.
    pub persistent_bytes: u64,
    /// Persistent cache entry count used by this plugin in the active vault.
    pub persistent_entries: usize,
    /// Per-plugin persistent cache byte quota.
    pub persistent_quota_bytes: u64,
    /// Plugin identifier owning this partition.
    pub plugin_id: String,
    /// Active-session temp cache bytes used by this plugin in the active vault.
    pub temp_bytes: u64,
    /// Active-session temp cache entry count used by this plugin in the active vault.
    pub temp_entries: usize,
    /// Per-plugin temp cache byte quota.
    pub temp_quota_bytes: u64,
}

impl From<PluginCacheStats> for PluginCacheStatsDto {
    fn from(stats: PluginCacheStats) -> Self {
        Self {
            persistent_bytes: stats.persistent_bytes,
            persistent_entries: stats.persistent_entries,
            persistent_quota_bytes: stats.persistent_quota_bytes,
            plugin_id: stats.plugin_id,
            temp_bytes: stats.temp_bytes,
            temp_entries: stats.temp_entries,
            temp_quota_bytes: stats.temp_quota_bytes,
        }
    }
}

/// Request payload for `plugin_cache_stats`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginCacheStatsRequestDto {
    /// Active plugin identifier owning the isolated cache namespace.
    pub plugin_id: String,
}

/// Parses `"persistent"`, `"temp"`, or `"all"` into [`CacheClearScope`].
///
/// # Errors
///
/// Returns [`CoreError::CacheInvalidInput`] for unrecognized scope names.
pub fn parse_cache_clear_scope(raw: &str) -> Result<CacheClearScope, CoreError> {
    CacheClearScope::from_str_name(raw.trim()).ok_or(CoreError::CacheInvalidInput)
}

/// Parses `"persistent"` or `"temp"` into [`CacheScope`].
///
/// # Errors
///
/// Returns [`CoreError::CacheInvalidInput`] for unrecognized scope names.
pub fn parse_cache_scope(raw: &str) -> Result<CacheScope, CoreError> {
    CacheScope::from_str_name(raw.trim()).ok_or(CoreError::CacheInvalidInput)
}
