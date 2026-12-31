// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Off-lock Cache API execution on [`CoreBridge`] for host cache management and strictly
//! sandboxed per-plugin persistent (`LOCAL_CACHE`) and ephemeral (`LOCAL_TEMP`) storage.

use stratomicon_core::{
    decode_base64_strict, validate_cache_content_type, validate_cache_key, Base64DecodeError,
    CacheWriteParams, CoreError, LogLevel, LogSubsystem, PluginPermission,
    MAX_CACHE_ENTRY_BYTES_CORE,
};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::cache::{
    parse_cache_clear_scope, parse_cache_scope, CacheClearReportDto, CacheClearRequestDto,
    CacheDeleteReportDto, CacheEntryDto, CacheEntryMetaDto, CacheGetResponseDto, CacheListDto,
    CacheStatsDto, PluginCacheClearRequestDto, PluginCacheDeleteRequestDto,
    PluginCacheGetRequestDto, PluginCacheListRequestDto, PluginCachePutRequestDto,
    PluginCacheStatsDto, PluginCacheStatsRequestDto,
};

impl CoreBridge {
    /// Idempotently removes this session's `LOCAL_TEMP/<session_id>` cache directory on clean
    /// exit, ignoring a poisoned core lock during teardown.
    pub fn cleanup_temp_cache_session(&self) {
        if let Ok(core) = self.lock_core() {
            core.cleanup_temp_cache_session();
        }
    }

    /// Clears disposable `LOCAL_CACHE` and/or `LOCAL_TEMP` entries off the writer mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on invalid scope, missing open vault (when `vault_only`), or I/O error.
    pub fn clear_cache(
        &self,
        request: &CacheClearRequestDto,
    ) -> Result<CacheClearReportDto, CoreBridgeError> {
        let scope_raw = request.scope.as_deref().unwrap_or("persistent");
        let scope = parse_cache_clear_scope(scope_raw)?;
        let (runtime, active_vault_key) = self.read_core("clear_cache_prepare", |core| {
            let vault_key = if request.vault_only {
                let Some(key) = core.active_vault_cache_key() else {
                    return Err(CoreError::VaultNotOpen);
                };
                Some(key)
            } else {
                None
            };
            Ok((core.cache_runtime(), vault_key))
        })?;
        let report = runtime.clear_all(scope, active_vault_key.as_deref())?;
        let _ = self.log_event_lazy(
            LogLevel::Info,
            LogSubsystem::Core,
            "cache.cleared",
            None,
            |fields| {
                fields.insert("scope".to_owned(), scope.as_str().to_owned());
                fields.insert("vault_only".to_owned(), request.vault_only.to_string());
                fields.insert(
                    "removed_entries".to_owned(),
                    report.removed_entries.to_string(),
                );
                fields.insert("removed_bytes".to_owned(), report.removed_bytes.to_string());
            },
        );
        Ok(CacheClearReportDto::from(report))
    }

    /// Returns host-wide and active-vault cache disk usage telemetry off the writer mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] if locking or telemetry collection fails.
    pub fn get_cache_stats(&self) -> Result<CacheStatsDto, CoreBridgeError> {
        let (runtime, active_vault_key) = self.read_core("get_cache_stats_prepare", |core| {
            Ok((core.cache_runtime(), core.active_vault_cache_key()))
        })?;
        let stats = runtime.stats(active_vault_key.as_deref())?;
        Ok(CacheStatsDto::from(stats))
    }

    /// Clears a plugin's isolated cache partition (`cache:write`) off the writer mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on permission denial, invalid scope, stale epoch, or I/O failure.
    pub fn plugin_cache_clear(
        &self,
        request: &PluginCacheClearRequestDto,
    ) -> Result<CacheClearReportDto, CoreBridgeError> {
        let scope = parse_cache_clear_scope(&request.scope)?;
        let access = self.read_core("plugin_cache_clear_prepare", |core| {
            core.prepare_plugin_cache_access(
                &request.plugin_id,
                PluginPermission::CacheWrite,
                request.expected_vault_epoch,
                "plugin_cache_clear",
            )
        })?;
        let guard = access.access_guard();
        let report =
            access
                .runtime
                .clear_checked(&access.vault_key, scope, &access.namespace, &guard)?;
        Ok(CacheClearReportDto::from(report))
    }

    /// Deletes one key from a plugin's isolated cache partition (`cache:write`) off the writer mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on permission denial, invalid input, stale epoch, or I/O failure.
    pub fn plugin_cache_delete(
        &self,
        request: &PluginCacheDeleteRequestDto,
    ) -> Result<CacheDeleteReportDto, CoreBridgeError> {
        let scope = parse_cache_scope(&request.scope)?;
        let access = self.read_core("plugin_cache_delete_prepare", |core| {
            core.prepare_plugin_cache_access(
                &request.plugin_id,
                PluginPermission::CacheWrite,
                request.expected_vault_epoch,
                "plugin_cache_delete",
            )
        })?;
        let guard = access.access_guard();
        let report = access.runtime.delete_checked(
            &access.vault_key,
            scope,
            &access.namespace,
            &request.key,
            &guard,
        )?;
        Ok(CacheDeleteReportDto::from(report))
    }

    /// Reads one entry from a plugin's isolated cache partition (`cache:read`) off the writer mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on permission denial, invalid input, missing vault, or I/O failure.
    pub fn plugin_cache_get(
        &self,
        request: &PluginCacheGetRequestDto,
    ) -> Result<CacheGetResponseDto, CoreBridgeError> {
        let scope = parse_cache_scope(&request.scope)?;
        let access = self.read_core("plugin_cache_get_prepare", |core| {
            core.prepare_plugin_cache_access(
                &request.plugin_id,
                PluginPermission::CacheRead,
                None,
                "plugin_cache_get",
            )
        })?;
        let guard = access.access_guard();
        let entry = access.runtime.get_checked(
            &access.vault_key,
            scope,
            &access.namespace,
            &request.key,
            access.max_entry_bytes,
            &guard,
        )?;
        Ok(CacheGetResponseDto {
            entry: entry.map(CacheEntryDto::from),
        })
    }

    /// Lists sorted metadata entries inside a plugin's isolated cache partition (`cache:read`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on permission denial, invalid input, missing vault, or I/O failure.
    pub fn plugin_cache_list(
        &self,
        request: &PluginCacheListRequestDto,
    ) -> Result<CacheListDto, CoreBridgeError> {
        let scope = parse_cache_scope(&request.scope)?;
        let access = self.read_core("plugin_cache_list_prepare", |core| {
            core.prepare_plugin_cache_access(
                &request.plugin_id,
                PluginPermission::CacheRead,
                None,
                "plugin_cache_list",
            )
        })?;
        let guard = access.access_guard();
        let list = access.runtime.list_checked(
            &access.vault_key,
            scope,
            &access.namespace,
            request.prefix.as_deref(),
            &guard,
        )?;
        Ok(CacheListDto::from(list))
    }

    /// Writes one base64-encoded entry into a plugin's isolated cache partition (`cache:write`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on permission denial, invalid input/base64, oversized payload,
    /// stale vault epoch, quota overflow, or I/O failure.
    pub fn plugin_cache_put(
        &self,
        request: &PluginCachePutRequestDto,
    ) -> Result<CacheEntryMetaDto, CoreBridgeError> {
        let scope = parse_cache_scope(&request.scope)?;
        validate_cache_key(&request.key)?;
        let normalized_content_type = match request.content_type.as_deref() {
            Some(raw) if !raw.trim().is_empty() => Some(validate_cache_content_type(raw)?),
            Some(raw) if raw.contains(['\r', '\n', '\0']) => {
                return Err(CoreBridgeError::Core(CoreError::CacheInvalidInput));
            }
            _ => None,
        };
        let decoded = decode_base64_strict(&request.data_base64, MAX_CACHE_ENTRY_BYTES_CORE)
            .map_err(|err| match err {
                Base64DecodeError::OutputTooLarge => CoreError::CacheEntryTooLarge {
                    length: MAX_CACHE_ENTRY_BYTES_CORE.saturating_add(1),
                    max_length: MAX_CACHE_ENTRY_BYTES_CORE,
                },
                _ => CoreError::InvalidBinaryContent,
            })?;
        let access = self.read_core("plugin_cache_put_prepare", |core| {
            core.prepare_plugin_cache_access(
                &request.plugin_id,
                PluginPermission::CacheWrite,
                request.expected_vault_epoch,
                "plugin_cache_put",
            )
        })?;
        if decoded.len() > access.max_entry_bytes {
            return Err(CoreBridgeError::Core(CoreError::CacheEntryTooLarge {
                length: decoded.len(),
                max_length: access.max_entry_bytes,
            }));
        }
        let guard = access.access_guard();
        let meta = access.runtime.put_checked(
            &CacheWriteParams {
                content_type: normalized_content_type.as_deref(),
                data: &decoded,
                key: &request.key,
                max_entry_bytes: access.max_entry_bytes,
                namespace: &access.namespace,
                namespace_quota_bytes: access.quota_bytes,
                scope,
                updated_at_ms: access.updated_at_ms,
                vault_key: &access.vault_key,
            },
            &guard,
        )?;
        Ok(CacheEntryMetaDto::from(meta))
    }

    /// Returns isolated persistent + temp disk telemetry for one plugin (`cache:read`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on permission denial, missing vault, or I/O failure.
    pub fn plugin_cache_stats(
        &self,
        request: &PluginCacheStatsRequestDto,
    ) -> Result<PluginCacheStatsDto, CoreBridgeError> {
        let access = self.read_core("plugin_cache_stats_prepare", |core| {
            core.prepare_plugin_cache_access(
                &request.plugin_id,
                PluginPermission::CacheRead,
                None,
                "plugin_cache_stats",
            )
        })?;
        let guard = access.access_guard();
        let stats = access.runtime.plugin_stats_checked(
            &access.vault_key,
            &request.plugin_id,
            access.quota_bytes,
            &guard,
        )?;
        Ok(PluginCacheStatsDto::from(stats))
    }
}
