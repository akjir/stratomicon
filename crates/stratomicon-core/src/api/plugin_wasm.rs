// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating plugin WASM ABI `v2` commands, asset reads, and desktop host
//! permission checks to [`crate::services::PluginService`].

use serde_json::Value as JsonValue;
use stratomicon_plugin::{PluginPermission, ResolvedPluginAsset};

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::services::{EventLogSink, PluginCommandCacheContext, PreparedCorePluginCommand};

impl CoreApi {
    /// Returns all declared and hash-pinned approved desktop host permissions for active `plugin_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing or inactive.
    pub fn approved_host_permissions_for_active(
        &self,
        plugin_id: &str,
    ) -> Result<Vec<PluginPermission>, CoreError> {
        self.plugins.approved_host_permissions_for_active(plugin_id)
    }

    /// Applies validated `"settingsMutations"`, `"cacheMutations"`, and structured `"logs"` from
    /// an off-lock WASM command response after re-verifying the vault lifecycle epoch, active
    /// plugin status, `wasm:execute`, global WASM enablement, and hash-pinned external WASM
    /// approval. All `"cacheMutations"` are validated and decoded before persisting settings.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`] when the vault changed mid-flight, or [`CoreError`]
    /// when the plugin or WASM execution policy was revoked mid-flight or settings/cache mutations fail.
    pub fn commit_plugin_command(
        &mut self,
        prepared: &PreparedCorePluginCommand,
        response: &JsonValue,
    ) -> Result<(), CoreError> {
        let now = self.now_utc();
        let vault_epoch = self.vault_session.vault_epoch();
        let active_vault_cache_key = self.active_vault_cache_partition_key().ok();
        let cache_ctx = PluginCommandCacheContext {
            active_vault_cache_key: active_vault_cache_key.as_deref(),
            cache: &self.cache,
            vault_epoch,
        };
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            self.active_source,
        );
        self.plugins.commit_plugin_command(
            prepared,
            response,
            &mut self.settings,
            cache_ctx,
            now,
            &mut sink,
        )
    }

    /// Executes a declared plugin WASM ABI `v2` command under the active trust policy and sandbox caps.
    ///
    /// When `payload` contains a `"relativePath"` string and the target plugin holds `file:read`
    /// permission, the host binds the validated regular vault file to the sandbox's ABI `v2`
    /// `stratomicon_host::{file_size, read_file_slice}` streaming imports without copying or Base64
    /// encoding file bytes into JSON. When the plugin holds `settings:read`, the host injects a read-only
    /// `"settings"` snapshot (`{ own, global }`). When the guest returns `"settingsMutations"`, the host
    /// enforces `settings:write` and applies validated changes atomically strictly to `SettingsScope::Plugin(plugin_id)`.
    /// Optional guest-emitted `"logs"` arrays are recorded under `PLUGIN:<plugin_id>`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin, command, trust policy, permissions, file access, or sandbox fails.
    pub fn invoke_plugin_command(
        &mut self,
        plugin_id: &str,
        command: &str,
        payload: &JsonValue,
    ) -> Result<JsonValue, CoreError> {
        let prepared = self.prepare_plugin_command(plugin_id, command, payload)?;
        let response = prepared.execute()?;
        self.commit_plugin_command(&prepared, &response)?;
        Ok(response)
    }

    /// Validates trust policy, permissions, cache prefetch parameters, and optional vault file
    /// containment to produce an off-lock [`PreparedCorePluginCommand`] handle without performing
    /// cache reads, file reads, or WASM execution under the core lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin, command, trust policy, permissions, or vault file path fail.
    pub fn prepare_plugin_command(
        &self,
        plugin_id: &str,
        command: &str,
        payload: &JsonValue,
    ) -> Result<PreparedCorePluginCommand, CoreError> {
        let files = self
            .vault_session
            .optional_open_vault_ref()
            .map(crate::storage::vault::OpenVault::files);
        let active_vault_cache_key = self.active_vault_cache_partition_key().ok();
        let cache_ctx = PluginCommandCacheContext {
            active_vault_cache_key: active_vault_cache_key.as_deref(),
            cache: &self.cache,
            vault_epoch: self.vault_session.vault_epoch(),
        };
        self.plugins.prepare_plugin_command(
            plugin_id,
            command,
            payload,
            &self.settings,
            cache_ctx,
            files,
        )
    }

    /// Reads a validated read-only plugin UI asset directly from a plugin directory or `.nomp` archive.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin or asset is missing, escapes root, or exceeds size bounds.
    pub fn read_plugin_asset(
        &self,
        plugin_id: &str,
        asset_relative_path: &str,
    ) -> Result<(Vec<u8>, &'static str), CoreError> {
        self.plugins
            .read_plugin_asset(plugin_id, asset_relative_path)
    }

    /// Verifies that `plugin_id` is active, declares `permission`, and has explicit hash-pinned
    /// user approval when `permission` is a desktop host-privileged capability.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks the manifest permission,
    /// or has not received explicit approval for the active package hash.
    pub fn require_plugin_host_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<(), CoreError> {
        self.plugins.require_host_permission(plugin_id, permission)
    }

    /// Resolves a validated active plugin asset handle and MIME type for off-lock `ETag` and byte reads.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing or disabled, or the asset path is invalid.
    pub fn resolve_plugin_asset(
        &self,
        plugin_id: &str,
        asset_relative_path: &str,
    ) -> Result<(ResolvedPluginAsset, &'static str), CoreError> {
        self.plugins
            .resolve_plugin_asset(plugin_id, asset_relative_path)
    }
}
