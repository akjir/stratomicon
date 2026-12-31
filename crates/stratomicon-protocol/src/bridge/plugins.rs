// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin loading, trust policy, asset reading, and WASM execution on [`CoreBridge`].

use std::path::{Path, PathBuf};
use std::time::Instant;

use serde_json::Value as JsonValue;
use stratomicon_core::{
    ConditionalPluginAssetRead, CoreApi, CoreError, CorePluginLoadReport, CorePluginWhitelist,
    LogLevel, LogSubsystem, PluginError, PluginPermission, PluginSecretScope, ResolvedPluginAsset,
    SecretString, MAX_PLUGIN_ASSET_BYTES,
};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::files::ConditionalBinaryResponse;
use crate::plugins::{PluginDescriptorDto, PluginSecretScopeDto};
use crate::sync::CredentialStorageStatusDto;

/// Maximum host permission entries accepted in one [`CoreBridge::set_plugin_host_permissions`] call.
const MAX_HOST_PERMISSION_REQUESTS: usize = 32;

/// Selects whether a conditional plugin asset request returns body bytes (`Get`) or metadata only (`Head`).
#[derive(Clone, Copy, Eq, PartialEq)]
enum AssetReadMode {
    Get,
    Head,
}

impl CoreBridge {
    /// Loads bundled Core plugins from `directory` into the managed core plugin registry.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or manifest loading fails.
    pub fn configure_core_plugins_dir(&self, directory: &Path) -> Result<usize, CoreBridgeError> {
        self.configure_core_plugins_dir_excluding(directory, &[])
    }

    /// Loads bundled Core plugins from `directory`, skipping plugin IDs matching `excluded_ids`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or manifest loading fails.
    pub fn configure_core_plugins_dir_excluding(
        &self,
        directory: &Path,
        excluded_ids: &[&str],
    ) -> Result<usize, CoreBridgeError> {
        self.mutate_core("configure_core_plugins", |api| {
            api.configure_core_plugins_dir_excluding(directory, excluded_ids)
        })
    }

    /// Loads bundled Core plugins from `directory` verifying every candidate against `whitelist`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking or manifest/archive validation fails.
    pub fn configure_core_plugins_dir_verified(
        &self,
        directory: &Path,
        whitelist: &CorePluginWhitelist,
        excluded_ids: &[&str],
    ) -> Result<CorePluginLoadReport, CoreBridgeError> {
        self.mutate_core("configure_core_plugins_verified", |api| {
            api.configure_core_plugins_dir_verified(directory, whitelist, excluded_ids)
        })
    }

    /// Configures explicit desktop `--dev-plugin` root directories and activates them immediately.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking, directory validation, or staging dev plugins fails.
    pub fn configure_dev_plugin_dirs(
        &self,
        dirs: &[PathBuf],
        auto_trust_host_permissions: bool,
    ) -> Result<Vec<PluginDescriptorDto>, CoreBridgeError> {
        let descriptors = self.mutate_core("configure_dev_plugin_dirs", |api| {
            api.configure_dev_plugin_dirs(dirs, auto_trust_host_permissions)
        })?;
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Resolves a validated plugin asset off-lock for `HEAD` requests with zero body reads,
    /// RFC 9110 Section 13.1.5 `If-Range` strong comparison, and bounded `304` / `206` / `416`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing or disabled, or the asset is missing,
    /// escapes containment, or exceeds size bounds.
    pub fn head_plugin_asset_conditional_with_if_range(
        &self,
        plugin_id: &str,
        asset_path: &str,
        if_none_match: Option<&str>,
        if_range: Option<&str>,
        range_header: Option<&str>,
    ) -> Result<ConditionalBinaryResponse, CoreBridgeError> {
        self.resolve_plugin_asset_conditional(
            plugin_id,
            asset_path,
            AssetReadMode::Head,
            if_none_match,
            if_range,
            range_header,
        )
    }

    /// Resolves a validated plugin asset off-lock for `HEAD` requests with zero body reads and
    /// bounded `304` / `206` / `416` semantics.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing or disabled, or the asset is missing,
    /// escapes containment, or exceeds size bounds.
    pub fn head_plugin_asset_conditional_with_range(
        &self,
        plugin_id: &str,
        asset_path: &str,
        if_none_match: Option<&str>,
        range_header: Option<&str>,
    ) -> Result<ConditionalBinaryResponse, CoreBridgeError> {
        self.head_plugin_asset_conditional_with_if_range(
            plugin_id,
            asset_path,
            if_none_match,
            None,
            range_header,
        )
    }

    /// Executes a declared WASM plugin command under trust policy and sandbox limits without
    /// holding the core state mutex during cache prefetch, module loading, file streaming, or
    /// guest execution.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin, command, policy, sandbox, or vault epoch check fails.
    pub fn invoke_plugin_command(
        &self,
        plugin_id: &str,
        command: &str,
        payload: &JsonValue,
    ) -> Result<JsonValue, CoreBridgeError> {
        let started = Instant::now();
        let outcome = (|| -> Result<JsonValue, CoreBridgeError> {
            let prepared = self.read_core("prepare_plugin_command", |core| {
                core.prepare_plugin_command(plugin_id, command, payload)
            })?;
            let response = prepared.execute()?;
            self.mutate_core("commit_plugin_command", |api| {
                api.commit_plugin_command(&prepared, &response)
            })?;
            Ok(response)
        })();
        let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        match &outcome {
            Ok(_) => {
                let _ = self.log_event_lazy(
                    LogLevel::Debug,
                    LogSubsystem::Plugin,
                    "plugin.command.completed",
                    None,
                    |fields| {
                        fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                        fields.insert("command".to_owned(), command.to_owned());
                        fields.insert("duration_ms".to_owned(), duration_ms.to_string());
                    },
                );
            }
            Err(error) => {
                let _ = self.log_event_lazy(
                    LogLevel::Warn,
                    LogSubsystem::Plugin,
                    "plugin.command.failed",
                    Some(error.public_message()),
                    |fields| {
                        fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                        fields.insert("command".to_owned(), command.to_owned());
                        fields.insert("error_code".to_owned(), error.code().to_owned());
                        fields.insert("duration_ms".to_owned(), duration_ms.to_string());
                    },
                );
            }
        }
        outcome
    }

    /// Lists all loaded plugins with origin, risk classification, and approval status.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn list_plugins(&self) -> Result<Vec<PluginDescriptorDto>, CoreBridgeError> {
        let descriptors = self.read_core("list_plugins", |core| Ok(core.list_plugins()))?;
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Reads a validated plugin asset strictly contained within the plugin's root directory or
    /// `.nomp` archive without holding the core state mutex during disk or ZIP decompression I/O.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the asset is missing, invalid, or exceeds size limits.
    pub fn read_plugin_asset(
        &self,
        plugin_id: &str,
        asset_path: &str,
    ) -> Result<(Vec<u8>, &'static str), CoreBridgeError> {
        let (resolved, mime_type) = self.read_core("resolve_plugin_asset", |core| {
            core.resolve_plugin_asset(plugin_id, asset_path)
        })?;
        let bytes = resolved
            .read_bytes(MAX_PLUGIN_ASSET_BYTES)
            .map_err(CoreError::from)?;
        Ok((bytes, mime_type))
    }

    /// Reads a validated plugin asset off-lock with zero-read `ETag` / `304 Not Modified` short-circuiting.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing or disabled, or the asset is missing,
    /// escapes containment, or exceeds size bounds.
    pub fn read_plugin_asset_conditional(
        &self,
        plugin_id: &str,
        asset_path: &str,
        if_none_match: Option<&str>,
    ) -> Result<ConditionalBinaryResponse, CoreBridgeError> {
        self.read_plugin_asset_conditional_with_range(plugin_id, asset_path, if_none_match, None)
    }

    /// Reads a validated plugin asset off-lock with zero-read `304 Not Modified`, zero-read `416`,
    /// RFC 9110 Section 13.1.5 `If-Range` strong comparison, and bounded HTTP `Range` support.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing or disabled, or the asset is missing,
    /// escapes containment, or exceeds size bounds.
    pub fn read_plugin_asset_conditional_with_if_range(
        &self,
        plugin_id: &str,
        asset_path: &str,
        if_none_match: Option<&str>,
        if_range: Option<&str>,
        range_header: Option<&str>,
    ) -> Result<ConditionalBinaryResponse, CoreBridgeError> {
        self.resolve_plugin_asset_conditional(
            plugin_id,
            asset_path,
            AssetReadMode::Get,
            if_none_match,
            if_range,
            range_header,
        )
    }

    /// Reads a validated plugin asset off-lock with zero-read `304 Not Modified`, zero-read `416`,
    /// and bounded HTTP `Range` (`206 Partial Content` / `416 Range Not Satisfiable`) support.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing or disabled, or the asset is missing,
    /// escapes containment, or exceeds size bounds.
    pub fn read_plugin_asset_conditional_with_range(
        &self,
        plugin_id: &str,
        asset_path: &str,
        if_none_match: Option<&str>,
        range_header: Option<&str>,
    ) -> Result<ConditionalBinaryResponse, CoreBridgeError> {
        self.read_plugin_asset_conditional_with_if_range(
            plugin_id,
            asset_path,
            if_none_match,
            None,
            range_header,
        )
    }

    /// Deletes one secret strictly inside `plugin_id`'s isolated namespace (requires active status
    /// and approved host permission `secrets:write`), executing OS keyring I/O off the core mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails, the plugin lacks approved `secrets:write`,
    /// the key is invalid, or `scope == Vault` without an open vault.
    pub fn plugin_delete_secret(
        &self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScopeDto,
    ) -> Result<bool, CoreBridgeError> {
        let core_scope = PluginSecretScope::from(scope);
        let prepared = self.mutate_core("plugin_delete_secret.prepare", |core| {
            core.prepare_plugin_secret_delete(plugin_id, key, core_scope)
        })?;
        let outcome = prepared.execute_off_lock();
        self.mutate_core("plugin_delete_secret.finish", |core| {
            core.finish_plugin_secret_delete(outcome)
        })
    }

    /// Reads one secret strictly inside `plugin_id`'s isolated namespace (requires active status
    /// and approved host permission `secrets:read`), executing OS keyring I/O off the core mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails, the plugin lacks approved `secrets:read`,
    /// the key is invalid, or `scope == Vault` without an open vault.
    pub fn plugin_get_secret(
        &self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScopeDto,
    ) -> Result<Option<String>, CoreBridgeError> {
        let core_scope = PluginSecretScope::from(scope);
        let prepared = self.mutate_core("plugin_get_secret.prepare", |core| {
            core.prepare_plugin_secret_get(plugin_id, key, core_scope)
        })?;
        let outcome = prepared.execute_off_lock();
        let secret = self.mutate_core("plugin_get_secret.finish", |core| {
            core.finish_plugin_secret_get(outcome)
        })?;
        Ok(secret.map(|value| value.expose_str().to_owned()))
    }

    /// Checks whether a secret exists strictly inside `plugin_id`'s isolated namespace without
    /// exposing secret bytes (requires active status and approved host permission `secrets:read`),
    /// executing OS keyring I/O off the core mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails, the plugin lacks approved `secrets:read`,
    /// the key is invalid, or `scope == Vault` without an open vault.
    pub fn plugin_has_secret(
        &self,
        plugin_id: &str,
        key: &str,
        scope: PluginSecretScopeDto,
    ) -> Result<bool, CoreBridgeError> {
        let core_scope = PluginSecretScope::from(scope);
        let prepared = self.mutate_core("plugin_has_secret.prepare", |core| {
            core.prepare_plugin_secret_has(plugin_id, key, core_scope)
        })?;
        let outcome = prepared.execute_off_lock();
        self.mutate_core("plugin_has_secret.finish", |core| {
            core.finish_plugin_secret_has(outcome)
        })
    }

    /// Returns non-secret credential storage backend status for `plugin_id` (requires active status
    /// and approved `secrets:read` or `secrets:write`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails, the plugin lacks approved secret permissions,
    /// or `scope == Vault` without an open vault.
    pub fn plugin_secret_storage_status(
        &self,
        plugin_id: &str,
        scope: PluginSecretScopeDto,
    ) -> Result<CredentialStorageStatusDto, CoreBridgeError> {
        let core_scope = PluginSecretScope::from(scope);
        self.read_core("plugin_secret_storage_status", |core| {
            core.plugin_secret_storage_status(plugin_id, core_scope)
        })
        .map(CredentialStorageStatusDto::from)
    }

    /// Stores one secret strictly inside `plugin_id`'s isolated namespace (requires active status
    /// and approved host permission `secrets:write`), executing OS keyring I/O off the core mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when locking fails, the plugin lacks approved `secrets:write`,
    /// key/value bounds fail, RAM fallback capacity is exhausted, or `scope == Vault` without an
    /// open vault.
    pub fn plugin_set_secret(
        &self,
        plugin_id: &str,
        key: &str,
        value: &str,
        scope: PluginSecretScopeDto,
    ) -> Result<CredentialStorageStatusDto, CoreBridgeError> {
        let core_scope = PluginSecretScope::from(scope);
        let prepared = self.mutate_core("plugin_set_secret.prepare", |core| {
            core.require_plugin_host_permission(plugin_id, PluginPermission::SecretsWrite)?;
            let secret =
                SecretString::new(value).ok_or_else(|| CoreError::PluginSecretInvalidInput {
                    detail: "Plugin secret value must be non-empty, at most 4096 bytes, and contain no NUL/CR/LF bytes."
                        .to_owned(),
                })?;
            core.prepare_plugin_secret_set(plugin_id, key, &secret, core_scope)
        })?;
        let outcome = prepared.execute_off_lock();
        self.mutate_core("plugin_set_secret.finish", |core| {
            core.finish_plugin_secret_set(outcome)?;
            core.plugin_secret_storage_status(plugin_id, core_scope)
        })
        .map(CredentialStorageStatusDto::from)
    }

    /// Returns true when `plugin_id` is registered and currently active.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn is_plugin_active(&self, plugin_id: &str) -> Result<bool, CoreBridgeError> {
        self.read_core("is_plugin_active", |core| {
            Ok(core.is_plugin_active(plugin_id))
        })
    }

    /// Atomically rescans active vault `.stratomicon/plugins` (when open and allowed) and
    /// configured desktop `--dev-plugin` directories, returning the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when staging plugins fails or internal state locks are poisoned.
    pub fn reload_external_plugins(&self) -> Result<Vec<PluginDescriptorDto>, CoreBridgeError> {
        let descriptors =
            self.mutate_core("reload_external_plugins", CoreApi::reload_external_plugins)?;
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Verifies that `plugin_id` is active and holds an explicit hash-pinned approval for `permission`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is inactive, undeclared, or unapproved.
    pub fn require_plugin_host_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<(), CoreBridgeError> {
        self.read_core("require_plugin_host_permission", |core| {
            core.require_plugin_host_permission(plugin_id, permission)
        })
    }

    /// Enables or disables external plugin activation globally and returns the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when state locking or settings persistence fails.
    pub fn set_allow_external_plugins(
        &self,
        allowed: bool,
    ) -> Result<Vec<PluginDescriptorDto>, CoreBridgeError> {
        let descriptors = self.mutate_core("set_allow_external_plugins", |api| {
            api.set_allow_external_plugins(allowed)
        })?;
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Toggles global WASM execution across all plugins and returns the refreshed plugin list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when state locking or settings persistence fails.
    pub fn set_global_wasm_enabled(
        &self,
        enabled: bool,
    ) -> Result<Vec<PluginDescriptorDto>, CoreBridgeError> {
        let descriptors = self.mutate_core("set_global_wasm_enabled", |api| {
            api.set_global_wasm_enabled(enabled)
        })?;
        Ok(descriptors
            .into_iter()
            .map(PluginDescriptorDto::from)
            .collect())
    }

    /// Enables or disables a registered plugin and persists the choice to device settings.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing, required, or persistence fails.
    pub fn set_plugin_enabled(
        &self,
        plugin_id: &str,
        enabled: bool,
    ) -> Result<PluginDescriptorDto, CoreBridgeError> {
        self.mutate_core("set_plugin_enabled", |api| {
            api.set_plugin_enabled(plugin_id, enabled)
        })
        .map(PluginDescriptorDto::from)
    }

    /// Grants or revokes hash-pinned desktop host permissions (`system_fs:*`, `os:launch`) for a plugin.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin is missing, a permission token is invalid or
    /// undeclared, the permission list exceeds the bounded request limit, or state
    /// locking/persistence fails.
    pub fn set_plugin_host_permissions(
        &self,
        plugin_id: &str,
        permission_names: &[String],
    ) -> Result<PluginDescriptorDto, CoreBridgeError> {
        let parsed = parse_host_permissions(permission_names)?;
        self.mutate_core("set_plugin_host_permissions", |api| {
            api.set_plugin_host_permissions(plugin_id, &parsed)
        })
        .map(PluginDescriptorDto::from)
    }

    /// Grants or revokes explicit WASM execution approval for an external plugin.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin identifier does not exist or state locking fails.
    pub fn set_plugin_wasm_approval(
        &self,
        plugin_id: &str,
        approved: bool,
    ) -> Result<PluginDescriptorDto, CoreBridgeError> {
        self.mutate_core("set_plugin_wasm_approval", |api| {
            api.set_plugin_wasm_approval(plugin_id, approved)
        })
        .map(PluginDescriptorDto::from)
    }

    /// Resolves and serves a plugin asset off-lock for either `GET` or `HEAD`, short-circuiting
    /// `304`, `HEAD`, and `416` strictly from metadata before reading or decompressing bytes.
    fn resolve_plugin_asset_conditional(
        &self,
        plugin_id: &str,
        asset_path: &str,
        mode: AssetReadMode,
        if_none_match: Option<&str>,
        if_range: Option<&str>,
        range_header: Option<&str>,
    ) -> Result<ConditionalBinaryResponse, CoreBridgeError> {
        let (resolved, content_type) = self.read_core("resolve_plugin_asset", |core| {
            core.resolve_plugin_asset(plugin_id, asset_path)
        })?;
        evaluate_plugin_asset_conditional(
            &resolved,
            content_type,
            mode,
            if_none_match,
            if_range,
            range_header,
        )
    }
}

/// Evaluates `If-None-Match`, `If-Range`, `Range`, and `HEAD`/`GET` against a resolved plugin asset off-lock.
fn evaluate_plugin_asset_conditional(
    resolved: &ResolvedPluginAsset,
    content_type: &'static str,
    mode: AssetReadMode,
    if_none_match: Option<&str>,
    if_range: Option<&str>,
    range_header: Option<&str>,
) -> Result<ConditionalBinaryResponse, CoreBridgeError> {
    let outcome = resolved
        .read_conditional_with_if_range(
            mode == AssetReadMode::Head,
            if_none_match,
            if_range,
            range_header,
            MAX_PLUGIN_ASSET_BYTES,
        )
        .map_err(CoreError::from)?;
    match outcome {
        ConditionalPluginAssetRead::Full { body, etag } => Ok(ConditionalBinaryResponse::Full {
            body,
            content_type,
            etag,
            supports_ranges: true,
        }),
        ConditionalPluginAssetRead::Head { etag, total_size } => {
            Ok(ConditionalBinaryResponse::Head {
                content_type,
                etag,
                supports_ranges: true,
                total_size,
            })
        }
        ConditionalPluginAssetRead::NotModified { etag } => {
            Ok(ConditionalBinaryResponse::NotModified { etag })
        }
        ConditionalPluginAssetRead::Partial {
            body,
            end,
            etag,
            start,
            total_size,
        } => Ok(ConditionalBinaryResponse::Partial {
            body,
            content_type,
            end,
            etag,
            start,
            total_size,
        }),
        ConditionalPluginAssetRead::PartialHead {
            end,
            etag,
            start,
            total_size,
        } => Ok(ConditionalBinaryResponse::PartialHead {
            content_type,
            end,
            etag,
            start,
            total_size,
        }),
        ConditionalPluginAssetRead::RangeNotSatisfiable { total_size } => {
            Ok(ConditionalBinaryResponse::RangeNotSatisfiable { total_size })
        }
    }
}

/// Validates request bounds and parses raw host permission names before locking core state.
fn parse_host_permissions(
    permission_names: &[String],
) -> Result<Vec<PluginPermission>, CoreBridgeError> {
    if permission_names.len() > MAX_HOST_PERMISSION_REQUESTS {
        return Err(CoreBridgeError::Core(CoreError::Plugin(
            PluginError::PermissionDenied {
                permission: "limit_exceeded",
            },
        )));
    }
    let mut parsed = Vec::with_capacity(permission_names.len().min(MAX_HOST_PERMISSION_REQUESTS));
    for raw in permission_names {
        let Some(permission) = PluginPermission::from_str_name(raw.trim()) else {
            return Err(CoreBridgeError::Core(CoreError::Plugin(
                PluginError::PermissionDenied {
                    permission: "unknown",
                },
            )));
        };
        parsed.push(permission);
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Arc;
    use std::thread;
    use std::time::Duration;

    use stratomicon_core::{MutationSource, RuntimeMode, MAX_HTTP_RANGE_CHUNK_BYTES};

    use super::*;

    fn unique_plugin_test_dir(prefix: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let serial = COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "stratomicon-protocol-plugin-{prefix}-{}-{serial}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create temp plugin dir");
        path
    }

    fn setup_plugin_asset_fixture() -> (PathBuf, CoreBridge) {
        let root = unique_plugin_test_dir("range");
        let plugin_dir = root.join("range-core");
        fs::create_dir_all(plugin_dir.join("ui")).expect("create ui dir");
        fs::write(
            plugin_dir.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 7rAnGe0001 2026-12-06T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id range-core\n",
                "    name \"Range core\"\n",
                "    version 0.1.0\n",
                "    description \"Plugin asset byte-range fixture.\"\n",
                "    origin core\n",
                "    required true\n",
                "}\n",
            ),
        )
        .expect("write plugin.nom");
        fs::write(
            plugin_dir.join("ui/alphabet.js"),
            b"abcdefghijklmnopqrstuvwxyz",
        )
        .expect("write alphabet asset");
        fs::write(plugin_dir.join("ui/empty.txt"), b"").expect("write empty asset");
        let mut large = vec![0u8; MAX_HTTP_RANGE_CHUNK_BYTES + 64];
        for (index, byte) in large.iter_mut().enumerate() {
            *byte = u8::try_from(index % 251).expect("modulo fits u8");
        }
        fs::write(plugin_dir.join("ui/large.bin"), &large).expect("write large asset");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let loaded = bridge
            .configure_core_plugins_dir(&root)
            .expect("load fixture core plugin");
        assert_eq!(loaded, 1);
        (root, bridge)
    }

    fn extract_full_etag(response: ConditionalBinaryResponse, expected_body: &[u8]) -> String {
        assert!(matches!(
            response,
            ConditionalBinaryResponse::Full {
                supports_ranges: true,
                content_type: "text/javascript; charset=utf-8",
                ..
            }
        ));
        let (body, etag) = match response {
            ConditionalBinaryResponse::Full { body, etag, .. } => Some((body, etag)),
            ConditionalBinaryResponse::Head { .. }
            | ConditionalBinaryResponse::NotModified { .. }
            | ConditionalBinaryResponse::Partial { .. }
            | ConditionalBinaryResponse::PartialHead { .. }
            | ConditionalBinaryResponse::RangeNotSatisfiable { .. } => None,
        }
        .expect("expected Full 200 response");
        assert_eq!(body.as_slice(), expected_body);
        etag
    }

    #[test]
    fn read_plugin_asset_conditional_with_range_handles_200_304_and_basic_206_ranges() {
        let (root, bridge) = setup_plugin_asset_fixture();
        let alphabet = b"abcdefghijklmnopqrstuvwxyz";

        let full = bridge
            .read_plugin_asset_conditional("range-core", "ui/alphabet.js", None)
            .expect("full read via read_plugin_asset_conditional");
        let etag = extract_full_etag(full, alphabet);

        // 304 NotModified (strong ETag, weak ETag, wildcard, and precedence over Range)
        let weak_etag = format!("W/{etag}");
        for validator in [etag.as_str(), weak_etag.as_str(), "*"] {
            assert_eq!(
                bridge
                    .read_plugin_asset_conditional_with_range(
                        "range-core",
                        "ui/alphabet.js",
                        Some(validator),
                        Some("bytes=0-3"),
                    )
                    .expect("matching If-None-Match"),
                ConditionalBinaryResponse::NotModified { etag: etag.clone() }
            );
        }

        // 206 Partial: closed, open-ended, suffix, and oversized suffix
        let range_cases: [(&str, u64, u64, &[u8]); 4] = [
            ("bytes=0-3", 0, 3, b"abcd"),
            ("bytes=22-", 22, 25, b"wxyz"),
            ("bytes=-4", 22, 25, b"wxyz"),
            ("bytes=-999", 0, 25, alphabet),
        ];
        for (header, start, end, expected_slice) in range_cases {
            let response = bridge
                .read_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/alphabet.js",
                    Some("\"stale\""),
                    Some(header),
                )
                .expect("valid byte range");
            assert_eq!(
                response,
                ConditionalBinaryResponse::Partial {
                    body: expected_slice.to_vec(),
                    content_type: "text/javascript; charset=utf-8",
                    end,
                    etag: etag.clone(),
                    start,
                    total_size: 26,
                },
                "unexpected 206 payload for `{header}`"
            );
        }

        // Ignored / malformed / multi-range headers fall back to Full 200 with supports_ranges: true
        for ignored in ["items=0-3", "bytes=0-1, 2-3", "bytes=10-5"] {
            let response = bridge
                .read_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/alphabet.js",
                    None,
                    Some(ignored),
                )
                .expect("ignored range must return Full 200");
            assert_eq!(
                response,
                ConditionalBinaryResponse::Full {
                    body: alphabet.to_vec(),
                    content_type: "text/javascript; charset=utf-8",
                    etag: etag.clone(),
                    supports_ranges: true,
                },
                "expected Full 200 fallback for `{ignored}`"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_plugin_asset_conditional_with_range_clamps_large_assets_and_handles_416() {
        let (root, bridge) = setup_plugin_asset_fixture();

        // 206 Partial clamped to MAX_HTTP_RANGE_CHUNK_BYTES on large asset
        let clamped = bridge
            .read_plugin_asset_conditional_with_range(
                "range-core",
                "ui/large.bin",
                None,
                Some("bytes=10-"),
            )
            .expect("clamped large byte range");
        let (body, start, end, total_size) = match clamped {
            ConditionalBinaryResponse::Partial {
                body,
                end,
                start,
                total_size,
                ..
            } => Some((body, start, end, total_size)),
            ConditionalBinaryResponse::Full { .. }
            | ConditionalBinaryResponse::Head { .. }
            | ConditionalBinaryResponse::NotModified { .. }
            | ConditionalBinaryResponse::PartialHead { .. }
            | ConditionalBinaryResponse::RangeNotSatisfiable { .. } => None,
        }
        .expect("expected clamped Partial 206 response");

        let expected_total = u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES + 64).expect("u64");
        let expected_end = 10 + u64::try_from(MAX_HTTP_RANGE_CHUNK_BYTES).expect("u64") - 1;
        assert_eq!(start, 10);
        assert_eq!(end, expected_end);
        assert_eq!(total_size, expected_total);
        assert_eq!(body.len(), MAX_HTTP_RANGE_CHUNK_BYTES);
        assert_eq!(body[0], 10);
        assert_eq!(
            body[MAX_HTTP_RANGE_CHUNK_BYTES - 1],
            u8::try_from((10 + MAX_HTTP_RANGE_CHUNK_BYTES - 1) % 251).expect("u8")
        );

        // 416 RangeNotSatisfiable
        for unsatisfiable in ["bytes=26-30", "bytes=100-", "bytes=-0"] {
            assert_eq!(
                bridge
                    .read_plugin_asset_conditional_with_range(
                        "range-core",
                        "ui/alphabet.js",
                        None,
                        Some(unsatisfiable),
                    )
                    .expect("unsatisfiable range"),
                ConditionalBinaryResponse::RangeNotSatisfiable { total_size: 26 },
                "expected 416 for `{unsatisfiable}`"
            );
        }
        assert_eq!(
            bridge
                .read_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/empty.txt",
                    None,
                    Some("bytes=0-0"),
                )
                .expect("empty asset range"),
            ConditionalBinaryResponse::RangeNotSatisfiable { total_size: 0 }
        );

        // Zero-body HEAD short-circuits for full, ranged, 304, and 416 responses
        let head_full = bridge
            .head_plugin_asset_conditional_with_range("range-core", "ui/alphabet.js", None, None)
            .expect("head full");
        let head_etag = match &head_full {
            ConditionalBinaryResponse::Head {
                content_type: "text/javascript; charset=utf-8",
                etag,
                supports_ranges: true,
                total_size: 26,
            } => Some(etag.clone()),
            ConditionalBinaryResponse::Full { .. }
            | ConditionalBinaryResponse::Head { .. }
            | ConditionalBinaryResponse::NotModified { .. }
            | ConditionalBinaryResponse::Partial { .. }
            | ConditionalBinaryResponse::PartialHead { .. }
            | ConditionalBinaryResponse::RangeNotSatisfiable { .. } => None,
        }
        .expect("expected Head 200 response");
        assert_eq!(
            bridge
                .head_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/alphabet.js",
                    Some(&head_etag),
                    Some("bytes=0-3"),
                )
                .expect("head 304"),
            ConditionalBinaryResponse::NotModified {
                etag: head_etag.clone()
            }
        );
        assert_eq!(
            bridge
                .head_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/alphabet.js",
                    None,
                    Some("bytes=0-3"),
                )
                .expect("head 206"),
            ConditionalBinaryResponse::PartialHead {
                content_type: "text/javascript; charset=utf-8",
                end: 3,
                etag: head_etag,
                start: 0,
                total_size: 26,
            }
        );
        assert_eq!(
            bridge
                .head_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/alphabet.js",
                    None,
                    Some("bytes=100-200"),
                )
                .expect("head 416"),
            ConditionalBinaryResponse::RangeNotSatisfiable { total_size: 26 }
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn read_plugin_asset_conditional_keeps_etag_total_size_and_body_consistent_under_concurrent_replaces(
    ) {
        let (root, bridge) = setup_plugin_asset_fixture();
        let asset_path = root.join("range-core").join("ui").join("alphabet.js");
        fs::write(&asset_path, b"AAAA").expect("seed short asset");

        #[cfg(unix)]
        let (expected_short_etag, expected_long_etag) = {
            let source_short = root.join("immutable-short.js");
            let source_long = root.join("immutable-long.js");
            let staging_short = root.join("stage-short.tmp");
            let staging_long = root.join("stage-long.tmp");
            fs::write(&source_short, b"AAAA").expect("write immutable short");
            fs::write(&source_long, b"BBBBBBBB").expect("write immutable long");

            fs::hard_link(&source_short, &staging_short).expect("link short");
            fs::rename(&staging_short, &asset_path).expect("install short");
            let short_etag = extract_full_etag(
                bridge
                    .read_plugin_asset_conditional("range-core", "ui/alphabet.js", None)
                    .expect("read short etag"),
                b"AAAA",
            );

            fs::hard_link(&source_long, &staging_long).expect("link long");
            fs::rename(&staging_long, &asset_path).expect("install long");
            let long_etag = extract_full_etag(
                bridge
                    .read_plugin_asset_conditional("range-core", "ui/alphabet.js", None)
                    .expect("read long etag"),
                b"BBBBBBBB",
            );
            (short_etag, long_etag)
        };

        let stop = Arc::new(AtomicBool::new(false));
        let stop_writer = Arc::clone(&stop);
        let writer_asset = asset_path.clone();
        let writer_root = root.clone();
        let writer = thread::spawn(move || {
            let mut use_long = false;
            while !stop_writer.load(Ordering::Relaxed) {
                let staging = if use_long {
                    writer_root.join("stage-long.tmp")
                } else {
                    writer_root.join("stage-short.tmp")
                };
                #[cfg(unix)]
                {
                    let source = if use_long {
                        writer_root.join("immutable-long.js")
                    } else {
                        writer_root.join("immutable-short.js")
                    };
                    let _ = fs::remove_file(&staging);
                    if fs::hard_link(&source, &staging).is_ok() {
                        let _ = fs::rename(&staging, &writer_asset);
                    }
                }
                #[cfg(not(unix))]
                {
                    let content: &[u8] = if use_long { b"BBBBBBBB" } else { b"AAAA" };
                    if fs::write(&staging, content).is_ok() {
                        let _ = fs::rename(&staging, &writer_asset);
                    }
                }
                use_long = !use_long;
                thread::sleep(Duration::from_micros(50));
            }
        });

        let mut saw_short_full = false;
        let mut saw_long_full = false;
        let mut saw_unsatisfiable_tail = false;
        let mut saw_partial_tail = false;

        for iteration in 0..4_000 {
            let full = bridge
                .read_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/alphabet.js",
                    None,
                    None,
                )
                .expect("conditional full plugin asset read");
            match full {
                ConditionalBinaryResponse::Full { body, etag, .. } => {
                    assert!(
                        body.as_slice() == b"AAAA" || body.as_slice() == b"BBBBBBBB",
                        "iteration {iteration}: torn plugin asset body observed"
                    );
                    if body.len() == 4 {
                        saw_short_full = true;
                    } else {
                        saw_long_full = true;
                    }
                    #[cfg(unix)]
                    {
                        let expected_etag = if body.len() == 4 {
                            &expected_short_etag
                        } else {
                            &expected_long_etag
                        };
                        assert_eq!(
                            &etag,
                            expected_etag,
                            "iteration {iteration}: plugin asset ETag `{etag}` disagrees with body len {}",
                            body.len()
                        );
                    }
                    #[cfg(not(unix))]
                    let _ = etag;
                }
                other => {
                    assert!(
                        matches!(other, ConditionalBinaryResponse::Full { .. }),
                        "iteration {iteration}: expected Full response, got {other:?}"
                    );
                }
            }

            let ranged_tail = bridge
                .read_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/alphabet.js",
                    None,
                    Some("bytes=6-7"),
                )
                .expect("conditional ranged plugin asset read");
            match ranged_tail {
                ConditionalBinaryResponse::RangeNotSatisfiable { total_size } => {
                    saw_unsatisfiable_tail = true;
                    assert!(
                        total_size <= 6,
                        "iteration {iteration}: contradictory 416 with total_size {total_size} for bytes=6-7"
                    );
                }
                ConditionalBinaryResponse::Partial {
                    body,
                    end,
                    etag,
                    start,
                    total_size,
                    ..
                } => {
                    saw_partial_tail = true;
                    assert_eq!(start, 6);
                    assert_eq!(end, 7);
                    assert_eq!(total_size, 8);
                    assert_eq!(body.as_slice(), b"BB");
                    #[cfg(unix)]
                    assert_eq!(
                        etag, expected_long_etag,
                        "iteration {iteration}: partial plugin asset ETag mismatch"
                    );
                    #[cfg(not(unix))]
                    let _ = etag;
                }
                other => {
                    assert!(
                        matches!(
                            other,
                            ConditionalBinaryResponse::Partial { .. }
                                | ConditionalBinaryResponse::RangeNotSatisfiable { .. }
                        ),
                        "iteration {iteration}: unexpected ranged response {other:?}"
                    );
                }
            }

            let ranged_prefix = bridge
                .read_plugin_asset_conditional_with_range(
                    "range-core",
                    "ui/alphabet.js",
                    None,
                    Some("bytes=0-7"),
                )
                .expect("conditional prefix plugin asset read");
            match ranged_prefix {
                ConditionalBinaryResponse::Partial {
                    body,
                    end,
                    etag,
                    start,
                    total_size,
                    ..
                } => {
                    assert_eq!(start, 0);
                    let expected_len = usize::try_from(total_size).expect("small size fits usize");
                    assert_eq!(
                        body.len(),
                        expected_len,
                        "iteration {iteration}: plugin asset body len {} disagrees with total_size {total_size}",
                        body.len()
                    );
                    assert_eq!(end, total_size - 1);
                    #[cfg(unix)]
                    {
                        let expected_etag = if total_size == 4 {
                            &expected_short_etag
                        } else {
                            &expected_long_etag
                        };
                        assert_eq!(
                            &etag, expected_etag,
                            "iteration {iteration}: prefix plugin asset ETag mismatch"
                        );
                    }
                    #[cfg(not(unix))]
                    let _ = etag;
                }
                other => {
                    assert!(
                        matches!(other, ConditionalBinaryResponse::Partial { .. }),
                        "iteration {iteration}: unexpected prefix response {other:?}"
                    );
                }
            }
        }

        stop.store(true, Ordering::Relaxed);
        writer.join().expect("join plugin asset writer");
        let _ = fs::remove_dir_all(&root);
        assert!(
            saw_short_full && saw_long_full && saw_unsatisfiable_tail && saw_partial_tail,
            "concurrent writer must have swapped both short and long asset versions during test"
        );
    }
}
