// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Plugin WASM ABI `v2` command preparation, commit mediation, asset reads, and desktop host
//! permission verification on [`PluginService`].

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Map as JsonMap, Value as JsonValue};
use stratomicon_library::{
    decode_base64_strict, encode_base64, mime_type_for_path, Base64DecodeError, NomUtcTimestamp,
};
use stratomicon_plugin::{
    PluginError, PluginPermission, PreparedWasmInvocation, ResolvedPluginAsset, WasmFileInput,
};

use crate::cache::{
    validate_cache_content_type, validate_cache_key, CacheAccessGuard, CacheNamespace,
    CacheRuntime, CacheScope, CacheWriteParams, MAX_CACHE_ENTRY_BYTES_CORE,
    MAX_CACHE_ENTRY_BYTES_EXTERNAL, MAX_PLUGIN_CACHE_BYTES_CORE, MAX_PLUGIN_CACHE_BYTES_EXTERNAL,
};
use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::runtime::RelativeVaultPath;
use crate::settings::{
    SettingsBucket, SettingsCaller, SettingsScope, SettingsService, SettingsValue,
    SettingsWriteContext, SettingsWriteOptions,
};
use crate::storage::files::{FileStore, MAX_PLUGIN_ASSET_BYTES};

use super::plugin::PluginService;
use super::plugin_helpers::{
    build_plugin_settings_payload, parse_wasm_settings_mutation, record_single_wasm_log_entry,
};
use super::telemetry::EventLogSink;

/// Maximum cache mutations accepted from a single WASM command response (`cache:write`).
const MAX_WASM_CACHE_MUTATIONS_PER_CALL: usize = 16;

/// Maximum cache keys prefetched into a single WASM command payload (`cache:read`).
const MAX_WASM_CACHE_PREFETCH_KEYS: usize = 16;

/// Maximum cumulative raw bytes prefetched across `cacheKeys` in one WASM invocation (`2 MiB`).
const MAX_WASM_CACHE_PREFETCH_TOTAL_BYTES: usize = 2 * 1024 * 1024;

/// Maximum structured log entries accepted from a single WASM command response.
const MAX_WASM_LOG_ENTRIES_PER_CALL: usize = 32;

/// Maximum settings mutations accepted from a single WASM command response.
const MAX_WASM_SETTINGS_MUTATIONS_PER_CALL: usize = 64;

/// Off-lock executable handle for a pre-validated plugin WASM ABI `v2` command invocation.
pub struct PreparedCorePluginCommand {
    cache_prefetch: Option<PreparedWasmCachePrefetch>,
    command: String,
    file_input: WasmFileInput,
    invocation: PreparedWasmInvocation,
    package_sha256: Option<String>,
    payload: JsonValue,
    plugin_id: String,
    vault_epoch: u64,
}

impl PreparedCorePluginCommand {
    /// Returns the declared command name targeted by this invocation.
    #[must_use]
    pub fn command(&self) -> &str {
        self.command.as_str()
    }

    /// Executes any pre-validated cache prefetch and the WASM command completely off-lock using
    /// ABI `v2` host file streaming.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when off-lock cache prefetch, module loading, validation, fuel/memory
    /// caps, file streaming, or guest logic fail.
    pub fn execute(&self) -> Result<JsonValue, CoreError> {
        let Some(ref prefetch) = self.cache_prefetch else {
            return Ok(self.invocation.execute(&self.payload, &self.file_input)?);
        };
        let prefetched = execute_wasm_cache_prefetch(prefetch)?;
        let mut effective_payload = self.payload.clone();
        if let Some(object) = effective_payload.as_object_mut() {
            object.insert("cache".to_owned(), JsonValue::Object(prefetched));
        }
        Ok(self
            .invocation
            .execute(&effective_payload, &self.file_input)?)
    }

    /// Returns the canonical package SHA-256 hex digest captured when this command was prepared.
    #[must_use]
    pub fn package_sha256(&self) -> Option<&str> {
        self.package_sha256.as_deref()
    }

    /// Returns the canonical plugin identifier owning this invocation.
    #[must_use]
    pub fn plugin_id(&self) -> &str {
        self.plugin_id.as_str()
    }

    /// Returns the vault lifecycle epoch captured when this command was prepared.
    #[must_use]
    pub const fn vault_epoch(&self) -> u64 {
        self.vault_epoch
    }
}

/// Borrowed cache runtime, active vault key, and epoch passed into WASM command prepare/commit.
#[derive(Clone, Copy)]
pub(crate) struct PluginCommandCacheContext<'a> {
    pub(crate) active_vault_cache_key: Option<&'a str>,
    pub(crate) cache: &'a Arc<CacheRuntime>,
    pub(crate) vault_epoch: u64,
}

/// Pre-validated off-lock cache prefetch plan attached to [`PreparedCorePluginCommand`].
struct PreparedWasmCachePrefetch {
    cache: Arc<CacheRuntime>,
    guard: CacheAccessGuard,
    keys: Vec<String>,
    max_entry_bytes: usize,
    namespace: CacheNamespace,
    scope: CacheScope,
    vault_key: String,
}

/// Pre-validated, decoded guest `"cacheMutations"` batch staged before committing settings.
struct ValidatedWasmCacheBatch {
    guard: CacheAccessGuard,
    max_entry_bytes: usize,
    mutations: Vec<ValidatedWasmCacheMutation>,
    namespace: CacheNamespace,
    quota_bytes: u64,
    vault_key: String,
}

/// One pre-validated guest cache mutation entry.
struct ValidatedWasmCacheMutation {
    key: String,
    kind: ValidatedWasmCacheMutationKind,
    scope: CacheScope,
}

/// Decoded payload or deletion target for one guest cache mutation.
enum ValidatedWasmCacheMutationKind {
    Delete,
    Put {
        content_type: Option<String>,
        data: Vec<u8>,
    },
}

impl PluginService {
    /// Returns all declared and hash-pinned approved desktop host permissions for active `plugin_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing or inactive.
    pub(crate) fn approved_host_permissions_for_active(
        &self,
        plugin_id: &str,
    ) -> Result<Vec<PluginPermission>, CoreError> {
        Ok(self
            .registry()
            .approved_host_permissions_for_active(plugin_id)?)
    }

    /// Applies validated `"settingsMutations"`, `"cacheMutations"`, and `"logs"` from an off-lock
    /// WASM command response after re-verifying the vault epoch and active execution policy.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`] or [`CoreError`] on policy revocation or settings errors.
    pub(crate) fn commit_plugin_command(
        &self,
        prepared: &PreparedCorePluginCommand,
        response: &JsonValue,
        settings: &mut SettingsService,
        cache_ctx: PluginCommandCacheContext<'_>,
        now: NomUtcTimestamp,
        sink: &mut EventLogSink<'_>,
    ) -> Result<(), CoreError> {
        let current_vault_epoch = cache_ctx.vault_epoch;
        let plugin_id = prepared.plugin_id();
        if current_vault_epoch != prepared.vault_epoch() {
            let error = CoreError::StaleVaultEpoch;
            record_plugin_command_commit_failure(sink, plugin_id, prepared.command(), &error);
            return Err(error);
        }
        if let Err(error) = self
            .registry()
            .verify_command_executable(plugin_id, prepared.command(), prepared.package_sha256())
            .map_err(CoreError::from)
        {
            record_plugin_command_commit_failure(sink, plugin_id, prepared.command(), &error);
            return Err(error);
        }
        let validated_cache_batch = match self
            .validate_wasm_cache_mutations(plugin_id, response, cache_ctx)
        {
            Ok(batch) => batch,
            Err(error) => {
                record_plugin_command_commit_failure(sink, plugin_id, prepared.command(), &error);
                return Err(error);
            }
        };
        if let Err(error) = self.apply_wasm_settings_mutations(
            current_vault_epoch,
            prepared,
            response,
            settings,
            now,
            sink,
        ) {
            record_plugin_command_commit_failure(sink, plugin_id, prepared.command(), &error);
            return Err(error);
        }
        if let Some(cache_batch) = validated_cache_batch {
            if let Err(error) = commit_wasm_cache_mutations(cache_ctx.cache, &cache_batch) {
                record_plugin_command_commit_failure(sink, plugin_id, prepared.command(), &error);
                return Err(error);
            }
        }
        let guest_logs = self.apply_wasm_log_entries(plugin_id, response, sink);
        sink.record_log_lazy(
            LogLevel::Debug,
            &LogSource::CoreSubsystem(LogSubsystem::Plugin),
            "plugin.command.invoke",
            None,
            |fields| {
                fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                fields.insert("command".to_owned(), prepared.command().to_owned());
                fields.insert("guest_logs".to_owned(), guest_logs.to_string());
            },
        );
        Ok(())
    }

    /// Prepares an off-lock [`PreparedCorePluginCommand`] handle after checking permissions and containment.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when plugin/command validation, permissions, or file containment fail.
    pub(crate) fn prepare_plugin_command(
        &self,
        plugin_id: &str,
        command: &str,
        payload: &JsonValue,
        settings: &SettingsService,
        cache_ctx: PluginCommandCacheContext<'_>,
        files: Option<&FileStore>,
    ) -> Result<PreparedCorePluginCommand, CoreError> {
        let vault_epoch = cache_ctx.vault_epoch;
        let invocation = match self.registry().prepare_command(plugin_id, command) {
            Ok(prepared) => prepared,
            Err(error) => {
                let core_error = CoreError::from(error);
                if let Some(queue) = self.deferred_logs() {
                    let _ = queue.record_lazy(
                        LogLevel::Warn,
                        LogSubsystem::Plugin,
                        "plugin.command.prepare_failed",
                        Some(core_error.public_message()),
                        |fields| {
                            fields.insert("command".to_owned(), command.to_owned());
                            fields.insert("error_code".to_owned(), core_error.code().to_owned());
                            fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                            fields.insert("stage".to_owned(), "manifest_or_policy".to_owned());
                        },
                    );
                }
                return Err(core_error);
            }
        };
        let package_sha256 = invocation.package_sha256().map(str::to_owned);
        let (prepared_payload, cache_prefetch, file_input) = match self
            .prepare_plugin_command_inputs(plugin_id, payload, settings, cache_ctx, files)
        {
            Ok(inputs) => inputs,
            Err(error) => {
                if let Some(queue) = self.deferred_logs() {
                    let _ = queue.record_lazy(
                        LogLevel::Warn,
                        LogSubsystem::Plugin,
                        "plugin.command.prepare_failed",
                        Some(error.public_message()),
                        |fields| {
                            fields.insert("command".to_owned(), command.to_owned());
                            fields.insert("error_code".to_owned(), error.code().to_owned());
                            fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                            fields.insert("stage".to_owned(), "inputs".to_owned());
                        },
                    );
                }
                return Err(error);
            }
        };
        Ok(PreparedCorePluginCommand {
            cache_prefetch,
            command: command.to_owned(),
            file_input,
            invocation,
            package_sha256,
            payload: prepared_payload,
            plugin_id: plugin_id.to_owned(),
            vault_epoch,
        })
    }

    /// Reads a validated read-only plugin UI asset directly from a directory or `.nomp` archive.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when missing, escaping root, or exceeding [`MAX_PLUGIN_ASSET_BYTES`].
    pub(crate) fn read_plugin_asset(
        &self,
        plugin_id: &str,
        asset_relative_path: &str,
    ) -> Result<(Vec<u8>, &'static str), CoreError> {
        let (resolved, mime_type) = self.resolve_plugin_asset(plugin_id, asset_relative_path)?;
        let bytes = resolved.read_bytes(MAX_PLUGIN_ASSET_BYTES)?;
        Ok((bytes, mime_type))
    }

    /// Verifies that `plugin_id` is active and holds explicit hash-pinned desktop host approval.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when inactive or unapproved.
    pub(crate) fn require_host_permission(
        &self,
        plugin_id: &str,
        permission: PluginPermission,
    ) -> Result<(), CoreError> {
        Ok(self
            .registry()
            .require_host_permission(plugin_id, permission)?)
    }

    /// Resolves a validated active plugin asset handle and MIME type for off-lock reads.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when the plugin is missing/disabled or the path is invalid.
    pub(crate) fn resolve_plugin_asset(
        &self,
        plugin_id: &str,
        asset_relative_path: &str,
    ) -> Result<(ResolvedPluginAsset, &'static str), CoreError> {
        let resolved = self
            .registry()
            .resolve_plugin_asset(plugin_id, asset_relative_path)?;
        let mime_type = mime_type_for_path(asset_relative_path);
        Ok((resolved, mime_type))
    }

    /// Records optional structured `"logs"` entries emitted by a WASM guest under `PLUGIN:<plugin_id>`,
    /// returning the number of guest entries accepted by the log store.
    fn apply_wasm_log_entries(
        &self,
        plugin_id: &str,
        response: &JsonValue,
        sink: &mut EventLogSink<'_>,
    ) -> usize {
        let should_process = {
            let logger = sink.logger_mut();
            logger.is_enabled() && logger.includes_plugins()
        };
        if !should_process {
            return 0;
        }
        let Some(entries) = response
            .as_object()
            .and_then(|object| object.get("logs"))
            .and_then(JsonValue::as_array)
        else {
            return 0;
        };
        let allow_crash_level = self.registry().is_core_plugin(plugin_id);
        let source = LogSource::Plugin(plugin_id.to_owned());
        let mut recorded_count: usize = 0;
        let store_updated = {
            let logger = sink.logger_mut();
            let revision_before = logger.summary_counts().revision;
            for entry in entries.iter().take(MAX_WASM_LOG_ENTRIES_PER_CALL) {
                if record_single_wasm_log_entry(logger, &source, entry, allow_crash_level) {
                    recorded_count = recorded_count.saturating_add(1);
                }
            }
            logger.summary_counts().revision != revision_before
        };
        sink.emit_log_update_if_recorded(recorded_count > 0 || store_updated);
        recorded_count
    }

    /// Applies optional guest-emitted `"settingsMutations"` atomically to `plugin_id`'s own scope.
    fn apply_wasm_settings_mutations(
        &self,
        current_vault_epoch: u64,
        prepared: &PreparedCorePluginCommand,
        response: &JsonValue,
        settings: &mut SettingsService,
        now: NomUtcTimestamp,
        sink: &mut EventLogSink<'_>,
    ) -> Result<(), CoreError> {
        let plugin_id = prepared.plugin_id();
        let expected_vault_epoch = prepared.vault_epoch();
        let Some(mutations) = response
            .as_object()
            .and_then(|object| object.get("settingsMutations"))
            .and_then(JsonValue::as_array)
        else {
            return Ok(());
        };
        if mutations.is_empty() {
            return Ok(());
        }
        self.registry()
            .require_permission(plugin_id, PluginPermission::SettingsWrite)?;
        if mutations.len() > MAX_WASM_SETTINGS_MUTATIONS_PER_CALL {
            return Err(CoreError::ConfigMaxOptionsExceeded {
                max_options: MAX_WASM_SETTINGS_MUTATIONS_PER_CALL,
            });
        }
        let own_scope = SettingsScope::plugin(plugin_id)?;
        let mut by_bucket: BTreeMap<SettingsBucket, Vec<(String, Option<SettingsValue>)>> =
            BTreeMap::new();
        for entry in mutations {
            let (bucket, key, value_option) = parse_wasm_settings_mutation(entry)?;
            if matches!(
                bucket,
                SettingsBucket::VaultLocal | SettingsBucket::VaultShared
            ) && settings.vault_local_id().is_none()
            {
                return Err(CoreError::VaultNotOpen);
            }
            if let Some(ref value) = value_option {
                value.validate_for_bucket(bucket)?;
            }
            by_bucket
                .entry(bucket)
                .or_default()
                .push((key, value_option));
        }

        let is_core = self.registry().is_core_plugin(plugin_id);
        let (read_domains, write_domains) = self.registry().plugin_global_domains(plugin_id);
        let caller = if is_core {
            SettingsCaller::VerifiedCorePlugin {
                global_read_domains: &read_domains,
                global_write_domains: &write_domains,
                plugin_id,
            }
        } else {
            SettingsCaller::ExternalPlugin { plugin_id }
        };
        let context = SettingsWriteContext {
            allow_privileged_host: false,
            caller,
            current_vault_epoch,
            now,
        };
        for (bucket, batch) in by_bucket {
            let options = SettingsWriteOptions {
                bucket,
                expected_vault_epoch: Some(expected_vault_epoch),
            };
            let outcome = settings.set_batch(context, &own_scope, &batch, options)?;
            if !outcome.changed_keys.is_empty() {
                let key_count = outcome.changed_keys.len();
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "settings.changed",
                    None,
                    |fields| {
                        fields.insert(
                            "scope".to_owned(),
                            format!("{}:{}", outcome.scope.kind_str(), outcome.scope.name()),
                        );
                        fields.insert("bucket".to_owned(), outcome.bucket.as_str().to_owned());
                        fields.insert("key_count".to_owned(), key_count.to_string());
                        fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
                    },
                );
                sink.emit(CoreEvent::SettingsChanged {
                    bucket: outcome.bucket,
                    keys: outcome.changed_keys,
                    scope: outcome.scope,
                });
            }
        }
        Ok(())
    }

    /// Enriches a command payload with settings (`settings:read`), validates any optional off-lock
    /// cache prefetch parameters (`cache:read`, zero disk I/O under lock), and binds an optional
    /// vault file (`file:read`).
    fn prepare_plugin_command_inputs(
        &self,
        plugin_id: &str,
        payload: &JsonValue,
        settings: &SettingsService,
        cache_ctx: PluginCommandCacheContext<'_>,
        files: Option<&FileStore>,
    ) -> Result<(JsonValue, Option<PreparedWasmCachePrefetch>, WasmFileInput), CoreError> {
        let Some(object) = payload.as_object() else {
            return Ok((payload.clone(), None, WasmFileInput::None));
        };
        let mut enriched: JsonMap<String, JsonValue> = object.clone();

        if !enriched.contains_key("settings")
            && self
                .registry()
                .has_permission(plugin_id, PluginPermission::SettingsRead)
        {
            let (read_domains, write_domains) = self.registry().plugin_global_domains(plugin_id);
            enriched.insert(
                "settings".to_owned(),
                build_plugin_settings_payload(
                    settings,
                    plugin_id,
                    self.registry().is_core_plugin(plugin_id),
                    &read_domains,
                    &write_domains,
                ),
            );
        }

        let parsed_cache_scope = match object.get("cacheScope") {
            None | Some(JsonValue::Null) => None,
            Some(JsonValue::String(raw)) => {
                Some(CacheScope::from_str_name(raw).ok_or(CoreError::CacheInvalidInput)?)
            }
            Some(_) => return Err(CoreError::CacheInvalidInput),
        };

        let cache_prefetch = match object.get("cacheKeys") {
            None | Some(JsonValue::Null) => None,
            Some(JsonValue::Array(raw_keys)) => {
                if !self
                    .registry()
                    .has_permission(plugin_id, PluginPermission::CacheRead)
                {
                    return Err(CoreError::Plugin(PluginError::PermissionDenied {
                        permission: PluginPermission::CacheRead.as_str(),
                    }));
                }
                let mut seen_keys: BTreeSet<&str> = BTreeSet::new();
                let mut unique_keys: Vec<String> =
                    Vec::with_capacity(raw_keys.len().min(MAX_WASM_CACHE_PREFETCH_KEYS));
                for key_value in raw_keys {
                    let key = key_value.as_str().ok_or(CoreError::CacheInvalidInput)?;
                    validate_cache_key(key)?;
                    if seen_keys.insert(key) {
                        if unique_keys.len() >= MAX_WASM_CACHE_PREFETCH_KEYS {
                            return Err(CoreError::CacheInvalidInput);
                        }
                        unique_keys.push(key.to_owned());
                    }
                }
                let vault_key = cache_ctx
                    .active_vault_cache_key
                    .ok_or(CoreError::VaultNotOpen)?;
                let namespace = CacheNamespace::plugin(plugin_id)?;
                let max_entry_bytes = if self.registry().is_core_plugin(plugin_id) {
                    MAX_CACHE_ENTRY_BYTES_CORE
                } else {
                    MAX_CACHE_ENTRY_BYTES_EXTERNAL
                };
                let guard = CacheAccessGuard {
                    expected_vault_epoch: Some(cache_ctx.vault_epoch),
                    plugin_id: plugin_id.to_owned(),
                    prepared_plugin_generation: cache_ctx.cache.current_plugin_generation(),
                    prepared_vault_epoch: cache_ctx.vault_epoch,
                };
                Some(PreparedWasmCachePrefetch {
                    cache: Arc::clone(cache_ctx.cache),
                    guard,
                    keys: unique_keys,
                    max_entry_bytes,
                    namespace,
                    scope: parsed_cache_scope.unwrap_or(CacheScope::Persistent),
                    vault_key: vault_key.to_owned(),
                })
            }
            Some(_) => return Err(CoreError::CacheInvalidInput),
        };

        let Some(relative_path) = object.get("relativePath").and_then(JsonValue::as_str) else {
            return Ok((
                JsonValue::Object(enriched),
                cache_prefetch,
                WasmFileInput::None,
            ));
        };
        if !self
            .registry()
            .has_permission(plugin_id, PluginPermission::FileRead)
        {
            return Err(CoreError::Plugin(PluginError::PermissionDenied {
                permission: PluginPermission::FileRead.as_str(),
            }));
        }

        let file_store = files.ok_or(CoreError::VaultNotOpen)?;
        let validated = RelativeVaultPath::parse(relative_path)?;
        let canonical_root = fs::canonicalize(file_store.root_directory())?;
        let absolute_path = file_store.resolve_contained_file(&validated)?;
        Ok((
            JsonValue::Object(enriched),
            cache_prefetch,
            WasmFileInput::ContainedFile {
                canonical_root,
                path: absolute_path,
            },
        ))
    }

    /// Strictly validates permissions, JSON schema, keys, content types, and base64 payloads for
    /// guest-emitted `"cacheMutations"` before any settings or cache writes occur.
    fn validate_wasm_cache_mutations(
        &self,
        plugin_id: &str,
        response: &JsonValue,
        cache_ctx: PluginCommandCacheContext<'_>,
    ) -> Result<Option<ValidatedWasmCacheBatch>, CoreError> {
        let mutations = match response
            .as_object()
            .and_then(|object| object.get("cacheMutations"))
        {
            None | Some(JsonValue::Null) => return Ok(None),
            Some(JsonValue::Array(items)) => items,
            Some(_) => return Err(CoreError::CacheInvalidInput),
        };
        if mutations.is_empty() {
            return Ok(None);
        }
        self.registry()
            .require_permission(plugin_id, PluginPermission::CacheWrite)?;
        if mutations.len() > MAX_WASM_CACHE_MUTATIONS_PER_CALL {
            return Err(CoreError::CacheInvalidInput);
        }
        let vault_key = cache_ctx
            .active_vault_cache_key
            .ok_or(CoreError::VaultNotOpen)?;
        let namespace = CacheNamespace::plugin(plugin_id)?;
        let is_core = self.registry().is_core_plugin(plugin_id);
        let max_entry_bytes = if is_core {
            MAX_CACHE_ENTRY_BYTES_CORE
        } else {
            MAX_CACHE_ENTRY_BYTES_EXTERNAL
        };
        let quota_bytes = if is_core {
            MAX_PLUGIN_CACHE_BYTES_CORE
        } else {
            MAX_PLUGIN_CACHE_BYTES_EXTERNAL
        };

        let mut validated = Vec::with_capacity(mutations.len());
        for entry in mutations {
            let object = entry.as_object().ok_or(CoreError::CacheInvalidInput)?;
            let scope = match object.get("scope") {
                None | Some(JsonValue::Null) => CacheScope::Persistent,
                Some(JsonValue::String(raw)) => {
                    CacheScope::from_str_name(raw).ok_or(CoreError::CacheInvalidInput)?
                }
                Some(_) => return Err(CoreError::CacheInvalidInput),
            };
            let key = object
                .get("key")
                .and_then(JsonValue::as_str)
                .ok_or(CoreError::CacheInvalidInput)?;
            validate_cache_key(key)?;
            let content_type = match object.get("contentType") {
                None | Some(JsonValue::Null) => None,
                Some(JsonValue::String(raw)) => Some(validate_cache_content_type(raw)?),
                Some(_) => return Err(CoreError::CacheInvalidInput),
            };
            let kind = match object.get("dataBase64") {
                None | Some(JsonValue::Null) => ValidatedWasmCacheMutationKind::Delete,
                Some(JsonValue::String(encoded)) => {
                    let decoded = decode_base64_strict(encoded, max_entry_bytes).map_err(
                        |err| match err {
                            Base64DecodeError::OutputTooLarge => CoreError::CacheEntryTooLarge {
                                length: max_entry_bytes.saturating_add(1),
                                max_length: max_entry_bytes,
                            },
                            _ => CoreError::InvalidBinaryContent,
                        },
                    )?;
                    ValidatedWasmCacheMutationKind::Put {
                        content_type,
                        data: decoded,
                    }
                }
                Some(_) => return Err(CoreError::CacheInvalidInput),
            };
            validated.push(ValidatedWasmCacheMutation {
                key: key.to_owned(),
                kind,
                scope,
            });
        }

        let guard = CacheAccessGuard {
            expected_vault_epoch: Some(cache_ctx.vault_epoch),
            plugin_id: plugin_id.to_owned(),
            prepared_plugin_generation: cache_ctx.cache.current_plugin_generation(),
            prepared_vault_epoch: cache_ctx.vault_epoch,
        };
        Ok(Some(ValidatedWasmCacheBatch {
            guard,
            max_entry_bytes,
            mutations: validated,
            namespace,
            quota_bytes,
            vault_key: vault_key.to_owned(),
        }))
    }
}

/// Applies a pre-validated guest `"cacheMutations"` batch using epoch- and plugin-guarded disk ops.
fn commit_wasm_cache_mutations(
    cache: &CacheRuntime,
    batch: &ValidatedWasmCacheBatch,
) -> Result<(), CoreError> {
    let updated_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| u64::try_from(duration.as_millis()).ok())
        .unwrap_or(0);
    for mutation in &batch.mutations {
        match &mutation.kind {
            ValidatedWasmCacheMutationKind::Delete => {
                let _ = cache.delete_checked(
                    &batch.vault_key,
                    mutation.scope,
                    &batch.namespace,
                    &mutation.key,
                    &batch.guard,
                )?;
            }
            ValidatedWasmCacheMutationKind::Put { content_type, data } => {
                let _ = cache.put_checked(
                    &CacheWriteParams {
                        content_type: content_type.as_deref(),
                        data,
                        key: &mutation.key,
                        max_entry_bytes: batch.max_entry_bytes,
                        namespace: &batch.namespace,
                        namespace_quota_bytes: batch.quota_bytes,
                        scope: mutation.scope,
                        updated_at_ms,
                        vault_key: &batch.vault_key,
                    },
                    &batch.guard,
                )?;
            }
        }
    }
    Ok(())
}

/// Executes an off-lock cache prefetch batch, inspecting entry headers first so oversized entries
/// fail fast without allocating payloads or unlinking valid entries exceeding the prefetch budget.
fn execute_wasm_cache_prefetch(
    prefetch: &PreparedWasmCachePrefetch,
) -> Result<JsonMap<String, JsonValue>, CoreError> {
    let mut prefetched = JsonMap::with_capacity(prefetch.keys.len());
    let mut total_prefetched_bytes: u64 = 0;
    let max_entry_bytes_u64 = u64::try_from(prefetch.max_entry_bytes).unwrap_or(u64::MAX);
    let max_total_bytes_u64 =
        u64::try_from(MAX_WASM_CACHE_PREFETCH_TOTAL_BYTES).unwrap_or(u64::MAX);

    for key in &prefetch.keys {
        if let Some(inspected_size) = prefetch.cache.inspect_entry_size(
            &prefetch.vault_key,
            prefetch.scope,
            &prefetch.namespace,
            key,
        )? {
            if inspected_size > max_entry_bytes_u64 {
                return Err(CoreError::CacheEntryTooLarge {
                    length: usize::try_from(inspected_size).unwrap_or(usize::MAX),
                    max_length: prefetch.max_entry_bytes,
                });
            }
            let projected_total = total_prefetched_bytes.saturating_add(inspected_size);
            if projected_total > max_total_bytes_u64 {
                return Err(CoreError::CacheEntryTooLarge {
                    length: usize::try_from(projected_total).unwrap_or(usize::MAX),
                    max_length: MAX_WASM_CACHE_PREFETCH_TOTAL_BYTES,
                });
            }
        }
        let entry_json = match prefetch.cache.get_checked(
            &prefetch.vault_key,
            prefetch.scope,
            &prefetch.namespace,
            key,
            prefetch.max_entry_bytes,
            &prefetch.guard,
        )? {
            Some(entry) => {
                let entry_len = u64::try_from(entry.data.len()).unwrap_or(u64::MAX);
                total_prefetched_bytes = total_prefetched_bytes.saturating_add(entry_len);
                if total_prefetched_bytes > max_total_bytes_u64 {
                    return Err(CoreError::CacheEntryTooLarge {
                        length: usize::try_from(total_prefetched_bytes).unwrap_or(usize::MAX),
                        max_length: MAX_WASM_CACHE_PREFETCH_TOTAL_BYTES,
                    });
                }
                json!({
                    "contentType": entry.content_type,
                    "dataBase64": encode_base64(&entry.data),
                    "sizeBytes": entry.size_bytes,
                    "updatedAtMs": entry.updated_at_ms,
                })
            }
            None => JsonValue::Null,
        };
        prefetched.insert(key.clone(), entry_json);
    }
    Ok(prefetched)
}

/// Logs a sanitized warning when committing an off-lock WASM command fails policy, epoch, or config checks.
fn record_plugin_command_commit_failure(
    sink: &mut EventLogSink<'_>,
    plugin_id: &str,
    command: &str,
    error: &CoreError,
) {
    sink.record_log_lazy(
        LogLevel::Warn,
        &LogSource::CoreSubsystem(LogSubsystem::Plugin),
        "plugin.command.commit_failed",
        Some(error.public_message()),
        |fields| {
            fields.insert("plugin_id".to_owned(), plugin_id.to_owned());
            fields.insert("command".to_owned(), command.to_owned());
            fields.insert("error_code".to_owned(), error.code().to_owned());
        },
    );
}
