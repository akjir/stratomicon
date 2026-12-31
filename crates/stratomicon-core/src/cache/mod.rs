// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Central disposable Cache API subsystem governing `LOCAL_CACHE` (`persistent`) and
//! session-ephemeral `LOCAL_TEMP` (`temp`) storage across Stratomicon subsystems and sandboxed
//! plugins.

mod store;
mod types;

pub use self::store::{
    CacheAccessGuard, CacheRuntime, CacheWriteParams, PreparedPluginCacheAccess,
};
pub use self::types::{
    validate_cache_content_type, validate_cache_key, validate_cache_prefix, CacheClearReport,
    CacheClearScope, CacheDeleteReport, CacheEntry, CacheEntryMeta, CacheListResult,
    CacheNamespace, CacheScope, CacheStats, PluginCachePartitionStats, PluginCacheStats,
    DEFAULT_CACHE_CONTENT_TYPE, MAX_CACHE_CONTENT_TYPE_BYTES, MAX_CACHE_ENTRIES_PER_NAMESPACE,
    MAX_CACHE_ENTRY_BYTES_CORE, MAX_CACHE_ENTRY_BYTES_EXTERNAL, MAX_CACHE_KEY_BYTES,
    MAX_CACHE_LIST_PREFIX_BYTES, MAX_PLUGIN_CACHE_BYTES_CORE, MAX_PLUGIN_CACHE_BYTES_EXTERNAL,
    MAX_VAULT_CACHE_TOTAL_BYTES, MAX_VAULT_TEMP_CACHE_TOTAL_BYTES,
};
