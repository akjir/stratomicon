// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade for the central Cache API (`LOCAL_CACHE` persistent and `LOCAL_TEMP`
//! session-ephemeral storage) with strict plugin permission and `vault_epoch` guards.

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_plugin::PluginPermission;

use crate::api::CoreApi;
use crate::cache::{
    CacheClearReport, CacheClearScope, CacheDeleteReport, CacheEntry, CacheEntryMeta,
    CacheListResult, CacheNamespace, CacheRuntime, CacheScope, CacheStats, CacheWriteParams,
    PluginCacheStats, PreparedPluginCacheAccess, MAX_CACHE_ENTRY_BYTES_CORE,
    MAX_CACHE_ENTRY_BYTES_EXTERNAL, MAX_PLUGIN_CACHE_BYTES_CORE, MAX_PLUGIN_CACHE_BYTES_EXTERNAL,
};
use crate::error::CoreError;
use crate::logging::{LogLevel, LogSubsystem};
use crate::storage::layout::StorageLayout;

impl CoreApi {
    /// Returns the active open vault's cache partition key (`<vault_id>` or `path-<16-hex>`),
    /// or `None` when no vault is open.
    #[must_use]
    pub fn active_vault_cache_key(&self) -> Option<String> {
        self.active_vault_cache_partition_key().ok()
    }

    /// Returns a cloned thread-safe handle to the central [`CacheRuntime`] for off-lock execution.
    #[must_use]
    pub fn cache_runtime(&self) -> Arc<CacheRuntime> {
        Arc::clone(&self.cache)
    }

    /// Idempotently removes this session's `LOCAL_TEMP/<session_id>` cache directory on clean exit.
    pub fn cleanup_temp_cache_session(&self) {
        self.cache.cleanup_temp_session();
    }

    /// Clears disposable `LOCAL_CACHE` and/or `LOCAL_TEMP` entries across all vaults or strictly
    /// the currently open vault (`vault_only = true`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `vault_only` is requested without an open vault or a root is symlinked.
    pub fn clear_cache(
        &self,
        scope: CacheClearScope,
        vault_only: bool,
    ) -> Result<CacheClearReport, CoreError> {
        let vault_key = if vault_only {
            Some(self.active_vault_cache_partition_key()?)
        } else {
            None
        };
        let report = self.cache.clear_all(scope, vault_key.as_deref())?;
        let _ = self.logging.record_readonly_lazy(
            LogLevel::Info,
            LogSubsystem::Core,
            "cache.cleared",
            None,
            |fields| {
                fields.insert("scope".to_owned(), scope.as_str().to_owned());
                fields.insert("vault_only".to_owned(), vault_only.to_string());
                fields.insert(
                    "removed_entries".to_owned(),
                    report.removed_entries.to_string(),
                );
                fields.insert("removed_bytes".to_owned(), report.removed_bytes.to_string());
            },
        );
        Ok(report)
    }

    /// Clears one internal core subsystem cache namespace (`core/<subsystem>/`) in the active vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `subsystem` is invalid, or I/O fails.
    pub fn core_cache_clear(
        &self,
        subsystem: &str,
        scope: CacheClearScope,
    ) -> Result<CacheClearReport, CoreError> {
        let vault_key = self.active_vault_cache_partition_key()?;
        let namespace = CacheNamespace::core(subsystem)?;
        self.cache.clear_namespace(&vault_key, scope, &namespace)
    }

    /// Deletes one entry from an internal core subsystem cache namespace (`core/<subsystem>/`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `subsystem`/`key` is invalid, or I/O fails.
    pub fn core_cache_delete(
        &self,
        subsystem: &str,
        scope: CacheScope,
        key: &str,
    ) -> Result<CacheDeleteReport, CoreError> {
        let vault_key = self.active_vault_cache_partition_key()?;
        let namespace = CacheNamespace::core(subsystem)?;
        self.cache.delete(&vault_key, scope, &namespace, key)
    }

    /// Reads one entry from an internal core subsystem cache namespace (`core/<subsystem>/`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `subsystem`/`key` is invalid, or I/O fails.
    pub fn core_cache_get(
        &self,
        subsystem: &str,
        scope: CacheScope,
        key: &str,
    ) -> Result<Option<CacheEntry>, CoreError> {
        let vault_key = self.active_vault_cache_partition_key()?;
        let namespace = CacheNamespace::core(subsystem)?;
        self.cache.get(
            &vault_key,
            scope,
            &namespace,
            key,
            MAX_CACHE_ENTRY_BYTES_CORE,
        )
    }

    /// Lists entries inside an internal core subsystem cache namespace (`core/<subsystem>/`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `subsystem`/`prefix` is invalid, or I/O fails.
    pub fn core_cache_list(
        &self,
        subsystem: &str,
        scope: CacheScope,
        prefix: Option<&str>,
    ) -> Result<CacheListResult, CoreError> {
        let vault_key = self.active_vault_cache_partition_key()?;
        let namespace = CacheNamespace::core(subsystem)?;
        self.cache.list(&vault_key, scope, &namespace, prefix)
    }

    /// Writes one entry into an internal core subsystem cache namespace (`core/<subsystem>/`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, input exceeds bounds, or I/O fails.
    pub fn core_cache_put(
        &self,
        subsystem: &str,
        scope: CacheScope,
        key: &str,
        content_type: Option<&str>,
        data: &[u8],
    ) -> Result<CacheEntryMeta, CoreError> {
        let vault_key = self.active_vault_cache_partition_key()?;
        let namespace = CacheNamespace::core(subsystem)?;
        self.cache.put(&CacheWriteParams {
            content_type,
            data,
            key,
            max_entry_bytes: MAX_CACHE_ENTRY_BYTES_CORE,
            namespace: &namespace,
            namespace_quota_bytes: MAX_PLUGIN_CACHE_BYTES_CORE,
            scope,
            updated_at_ms: current_epoch_ms(),
            vault_key: &vault_key,
        })
    }

    /// Returns host-wide and active-vault cache disk telemetry across `LOCAL_CACHE` and `LOCAL_TEMP`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when internal partition key validation fails.
    pub fn get_cache_stats(&self) -> Result<CacheStats, CoreError> {
        let active_vault = self.active_vault_cache_partition_key().ok();
        self.cache.stats(active_vault.as_deref())
    }

    /// Clears a plugin's isolated cache partition (`cache:write`, optional `expected_vault_epoch`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when permission is denied, vault epoch is stale, or I/O fails.
    pub fn plugin_cache_clear(
        &self,
        plugin_id: &str,
        scope: CacheClearScope,
        expected_vault_epoch: Option<u64>,
    ) -> Result<CacheClearReport, CoreError> {
        let access = self.prepare_plugin_cache_access(
            plugin_id,
            PluginPermission::CacheWrite,
            expected_vault_epoch,
            "plugin_cache_clear",
        )?;
        let guard = access.access_guard();
        access
            .runtime
            .clear_checked(&access.vault_key, scope, &access.namespace, &guard)
    }

    /// Deletes one key from a plugin's isolated cache partition (`cache:write`, optional `expected_vault_epoch`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when permission is denied, vault epoch is stale, key is invalid, or I/O fails.
    pub fn plugin_cache_delete(
        &self,
        plugin_id: &str,
        scope: CacheScope,
        key: &str,
        expected_vault_epoch: Option<u64>,
    ) -> Result<CacheDeleteReport, CoreError> {
        let access = self.prepare_plugin_cache_access(
            plugin_id,
            PluginPermission::CacheWrite,
            expected_vault_epoch,
            "plugin_cache_delete",
        )?;
        let guard = access.access_guard();
        access
            .runtime
            .delete_checked(&access.vault_key, scope, &access.namespace, key, &guard)
    }

    /// Reads one entry from a plugin's isolated cache partition (`cache:read`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when permission is denied, no vault is open, key is invalid, or I/O fails.
    pub fn plugin_cache_get(
        &self,
        plugin_id: &str,
        scope: CacheScope,
        key: &str,
    ) -> Result<Option<CacheEntry>, CoreError> {
        let access = self.prepare_plugin_cache_access(
            plugin_id,
            PluginPermission::CacheRead,
            None,
            "plugin_cache_get",
        )?;
        let guard = access.access_guard();
        access.runtime.get_checked(
            &access.vault_key,
            scope,
            &access.namespace,
            key,
            access.max_entry_bytes,
            &guard,
        )
    }

    /// Lists entries inside a plugin's isolated cache partition (`cache:read`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when permission is denied, no vault is open, prefix is invalid, or I/O fails.
    pub fn plugin_cache_list(
        &self,
        plugin_id: &str,
        scope: CacheScope,
        prefix: Option<&str>,
    ) -> Result<CacheListResult, CoreError> {
        let access = self.prepare_plugin_cache_access(
            plugin_id,
            PluginPermission::CacheRead,
            None,
            "plugin_cache_list",
        )?;
        let guard = access.access_guard();
        access
            .runtime
            .list_checked(&access.vault_key, scope, &access.namespace, prefix, &guard)
    }

    /// Writes one entry into a plugin's isolated cache partition (`cache:write`, optional `expected_vault_epoch`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when permission is denied, epoch is stale, payload exceeds limits, or I/O fails.
    pub fn plugin_cache_put(
        &self,
        plugin_id: &str,
        scope: CacheScope,
        key: &str,
        content_type: Option<&str>,
        data: &[u8],
        expected_vault_epoch: Option<u64>,
    ) -> Result<CacheEntryMeta, CoreError> {
        let access = self.prepare_plugin_cache_access(
            plugin_id,
            PluginPermission::CacheWrite,
            expected_vault_epoch,
            "plugin_cache_put",
        )?;
        let guard = access.access_guard();
        access.runtime.put_checked(
            &CacheWriteParams {
                content_type,
                data,
                key,
                max_entry_bytes: access.max_entry_bytes,
                namespace: &access.namespace,
                namespace_quota_bytes: access.quota_bytes,
                scope,
                updated_at_ms: access.updated_at_ms,
                vault_key: &access.vault_key,
            },
            &guard,
        )
    }

    /// Returns isolated disk usage telemetry for one plugin (`cache:read`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when permission is denied, no vault is open, or I/O fails.
    pub fn plugin_cache_stats(&self, plugin_id: &str) -> Result<PluginCacheStats, CoreError> {
        let access = self.prepare_plugin_cache_access(
            plugin_id,
            PluginPermission::CacheRead,
            None,
            "plugin_cache_stats",
        )?;
        let guard = access.access_guard();
        access.runtime.plugin_stats_checked(
            &access.vault_key,
            plugin_id,
            access.quota_bytes,
            &guard,
        )
    }

    /// Validates active plugin status, `cache:read`/`cache:write` permission, open vault, and
    /// optional `expected_vault_epoch`, returning a handle for off-lock disk execution.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on permission denial, missing vault, stale epoch, or invalid plugin ID.
    pub fn prepare_plugin_cache_access(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
        expected_vault_epoch: Option<u64>,
        operation: &'static str,
    ) -> Result<PreparedPluginCacheAccess, CoreError> {
        if let Err(error) = self.plugins.require_permission(plugin_id, permission) {
            self.log_plugin_permission_denied_readonly(plugin_id, permission, operation, &error);
            return Err(error);
        }
        let prepared_vault_epoch = self.vault_session.vault_epoch();
        if let Some(expected_epoch) = expected_vault_epoch {
            if expected_epoch != prepared_vault_epoch {
                return Err(CoreError::StaleVaultEpoch);
            }
        }
        let vault_key = self.active_vault_cache_partition_key()?;
        let namespace = CacheNamespace::plugin(plugin_id)?;
        let is_core = self.plugins.registry().is_core_plugin(plugin_id);
        let prepared_plugin_generation = self.cache.current_plugin_generation();
        Ok(PreparedPluginCacheAccess {
            expected_vault_epoch,
            max_entry_bytes: if is_core {
                MAX_CACHE_ENTRY_BYTES_CORE
            } else {
                MAX_CACHE_ENTRY_BYTES_EXTERNAL
            },
            namespace,
            plugin_id: plugin_id.to_owned(),
            prepared_plugin_generation,
            prepared_vault_epoch,
            quota_bytes: if is_core {
                MAX_PLUGIN_CACHE_BYTES_CORE
            } else {
                MAX_PLUGIN_CACHE_BYTES_EXTERNAL
            },
            runtime: Arc::clone(&self.cache),
            updated_at_ms: current_epoch_ms(),
            vault_key,
        })
    }

    /// Resolves the active vault's cache partition key (`<vault_id>` or `path-<16-hex>`).
    pub(crate) fn active_vault_cache_partition_key(&self) -> Result<String, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        if let Some(vault_id) = self.settings.vault_local_id() {
            return Ok(vault_id.to_owned());
        }
        Ok(StorageLayout::deterministic_vault_path_key(
            open_vault.files().canonical_root(),
        ))
    }
}

/// Returns current wall-clock Unix epoch milliseconds (`0` only if system clock predates 1970).
fn current_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| u64::try_from(duration.as_millis()).ok())
        .unwrap_or(0)
}
