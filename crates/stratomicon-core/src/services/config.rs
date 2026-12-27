// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Internal configuration service ([`ConfigService`]) managing `config.nom` persistence,
//! least-privilege plugin config mediation, and local `file-handling` preferences.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use stratomicon_plugin::{
    FileClassifier, FileDispatchResult, PluginPermission, PluginRegistry, KNOWN_HANDLED_EXTENSIONS,
};

use crate::config::{
    is_valid_option_key_for_scope, ConfigDocument, ConfigScope, ConfigSnapshot, ConfigStore,
    ConfigValue, McpEnabledGate, NomFormatOptions, StoredPluginPolicy,
    VaultLocalPluginPolicyRevocation,
};
use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::history::HistoryRetentionPolicy;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::storage::files::{FileHandlerPluginOption, FileHandlerPreferenceEntry};
use crate::sync::webdav_config::WebDavConfig;

use super::telemetry::EventLogSink;

/// Handler value routing a known extension to the operating system default application.
pub(crate) const FILE_HANDLER_EXTERNAL: &str = "external";

/// Handler value clearing an explicit extension override so automatic default routing applies.
const FILE_HANDLER_AUTO: &str = "auto";

/// Handler value skipping plugin dispatch so a known extension uses built-in fallback rendering.
const FILE_HANDLER_NONE: &str = "none";

/// Prefix identifying an explicit plugin file handler (`plugin:<plugin_id>`).
const FILE_HANDLER_PLUGIN_PREFIX: &str = "plugin:";

/// `config.nom` module section storing local non-synced file handling overrides per extension (`STRAT-CONFIG 0.8.0`).
const FILE_HANDLING_CONFIG_SECTION: &str = "file-handling";

/// Ordered `sync` module configuration keys persisted for vault-local `WebDAV` sync settings.
const WEBDAV_SYNC_CONFIG_KEYS: &[&str] = &[
    "webdav_allow_insecure_local_http",
    "webdav_base_path",
    "webdav_enabled",
    "webdav_sync_interval_seconds",
    "webdav_sync_mode",
    "webdav_url",
    "webdav_username",
];

/// Encapsulates persisted `config.nom` state, plugin config mediation, and `file-handling` overrides.
pub(crate) struct ConfigService {
    store: ConfigStore,
}

impl ConfigService {
    /// Creates an in-memory configuration service initialized with built-in defaults.
    #[must_use]
    pub(crate) fn new() -> Self {
        Self {
            store: ConfigStore::new(),
        }
    }

    /// Applies batched plugin-scoped configuration mutations atomically and emits [`CoreEvent::ConfigChanged`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, quotas, or atomic persistence fail.
    pub(crate) fn apply_plugin_mutations(
        &mut self,
        scope: &ConfigScope,
        batch: &[(String, Option<ConfigValue>)],
        enforce_external_quota: bool,
        changed_keys: Vec<String>,
        sink: &mut EventLogSink<'_>,
    ) -> Result<(), CoreError> {
        self.store
            .apply_plugin_mutations(scope, batch, enforce_external_quota)?;
        sink.emit(CoreEvent::ConfigChanged {
            keys: changed_keys,
            scope: scope.clone(),
        });
        Ok(())
    }

    /// Attaches a default `config.nom` path only when no explicit path has been configured yet.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when attaching or loading `config.nom` fails.
    pub(crate) fn attach_default_if_unset(&mut self, path: &Path) -> Result<(), CoreError> {
        self.store.attach_default_if_unset(path)
    }

    /// Attaches per-vault `vault_local` `config.nom` fault-tolerantly, logging warnings on failure.
    pub(crate) fn attach_vault_local(
        &mut self,
        vault_id: &str,
        local_config_path: Option<PathBuf>,
        sink: &mut EventLogSink<'_>,
    ) {
        if let Some(reason) = self.store.attach_vault_local(vault_id, local_config_path) {
            sink.record_log_lazy(
                LogLevel::Warn,
                &LogSource::CoreSubsystem(LogSubsystem::Core),
                "config.vault_local.load_failed",
                None,
                |fields| {
                    fields.insert("reason".to_owned(), reason.to_owned());
                    fields.insert("vault_id".to_owned(), vault_id.to_owned());
                },
            );
        }
    }

    /// Classifies a non-`.nom` vault file honoring an optional local `file-handling` override.
    #[must_use]
    pub(crate) fn classify_with_file_handler_override(
        plugins: &PluginRegistry,
        configured_override: Option<&str>,
        normalized_path: &str,
        mime_type: Option<&str>,
        sample: &[u8],
        size_bytes: u64,
    ) -> FileDispatchResult {
        if configured_override == Some(FILE_HANDLER_NONE) {
            return FileClassifier::classify_without_plugins(
                normalized_path,
                mime_type,
                sample,
                size_bytes,
            );
        }
        if let Some(plugin_id) =
            configured_override.and_then(|value| value.strip_prefix(FILE_HANDLER_PLUGIN_PREFIX))
        {
            if let Some(resolved) =
                plugins.resolve_file_handler_for_plugin(plugin_id, normalized_path, mime_type)
            {
                return FileDispatchResult::from_resolved_handler(resolved);
            }
        }
        FileClassifier::classify(plugins, normalized_path, mime_type, sample, size_bytes)
    }

    /// Returns the attached primary `config.nom` path when configured.
    #[must_use]
    pub(crate) fn config_path(&self) -> Option<&Path> {
        self.store.config_path()
    }

    /// Attaches an on-disk `config.nom` path, loading existing options or writing built-in defaults.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is invalid or loading/persisting `config.nom` fails.
    pub(crate) fn configure_path(&mut self, path: &Path) -> Result<ConfigSnapshot, CoreError> {
        self.store.configure_path(path)
    }

    /// Reads the validated local file-handling override string for `extension` from `file-handling`.
    #[must_use]
    pub(crate) fn configured_file_handler_override(&self, extension: Option<&str>) -> Option<&str> {
        let config_key = extension.and_then(stratomicon_plugin::extension_to_config_key)?;
        parse_configured_file_handler(
            self.store
                .document()
                .get_module_str(FILE_HANDLING_CONFIG_SECTION, &config_key),
        )
    }

    /// Detaches any active per-vault `vault_local` configuration overlay.
    pub(crate) fn detach_vault_local(&mut self) {
        self.store.detach_vault_local();
    }

    /// Returns a read-only reference to the active resolved [`ConfigDocument`].
    #[must_use]
    pub(crate) const fn document(&self) -> &ConfigDocument {
        self.store.document()
    }

    /// Returns active raw `.nom` editor formatting options (`auto_format`, `tab_width`).
    #[must_use]
    pub(crate) fn editor_format_options(&self) -> NomFormatOptions {
        self.store.document().editor_format_options()
    }

    /// Emits [`CoreEvent::ConfigChanged`] covering all vault-local `WebDAV` sync settings keys.
    pub(crate) fn emit_webdav_sync_config_changed(sink: &mut EventLogSink<'_>) {
        sink.emit(CoreEvent::ConfigChanged {
            keys: WEBDAV_SYNC_CONFIG_KEYS
                .iter()
                .map(|key| (*key).to_owned())
                .collect(),
            scope: ConfigScope::Module("sync".to_owned()),
        });
    }

    /// Reads one typed configuration option from `scope`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `scope` or `key` fails identifier validation.
    pub(crate) fn get_option(
        &self,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<Option<ConfigValue>, CoreError> {
        scope.validate()?;
        if !is_valid_option_key_for_scope(scope, key) {
            return Err(CoreError::ConfigInvalidKey);
        }
        Ok(self.store.document().get(scope, key).cloned())
    }

    /// Returns effective local version history retention and privacy policy for the active vault.
    #[must_use]
    pub(crate) fn history_retention_policy(&self) -> HistoryRetentionPolicy {
        self.store.document().history_retention_policy()
    }

    /// Returns whether per-vault workspace state persistence is enabled (default `true`).
    #[must_use]
    pub(crate) fn is_workspace_state_enabled(&self) -> bool {
        self.store
            .document()
            .get_module_bool("app", "restore_workspace_state")
            .unwrap_or(true)
    }

    /// Lists all known non-`.nom` extensions with active plugin options and persisted overrides.
    #[must_use]
    pub(crate) fn list_file_handlers(
        &self,
        plugins: &PluginRegistry,
    ) -> Vec<FileHandlerPreferenceEntry> {
        let mut known_extensions = BTreeSet::new();
        for extension in KNOWN_HANDLED_EXTENSIONS {
            known_extensions.insert((*extension).to_owned());
        }
        for extension in plugins.active_file_handler_extensions() {
            if stratomicon_plugin::extension_to_config_key(&extension).is_some() {
                known_extensions.insert(extension);
            }
        }

        let configured_section = self
            .store
            .document()
            .get_module_section(FILE_HANDLING_CONFIG_SECTION);
        let mut entries = Vec::with_capacity(known_extensions.len());
        for extension in known_extensions {
            entries.push(build_file_handler_entry(
                plugins,
                configured_section,
                &extension,
            ));
        }
        entries
    }

    /// Returns a cloned lock-free [`McpEnabledGate`] tracking `server.mcp_enabled`.
    #[must_use]
    pub(crate) fn mcp_enabled_gate(&self) -> McpEnabledGate {
        self.store.mcp_enabled_gate()
    }

    /// Persists resolved plugin policies to `config.nom` (optionally revoking a conflicting
    /// `vault_local` grant) and emits [`CoreEvent::ConfigChanged`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when disk persistence fails.
    pub(crate) fn persist_plugin_policies(
        &mut self,
        allow_external: bool,
        wasm_enabled: bool,
        next_policies: &BTreeMap<String, StoredPluginPolicy>,
        vault_local_revocation: Option<VaultLocalPluginPolicyRevocation<'_>>,
        sink: &mut EventLogSink<'_>,
    ) -> Result<(), CoreError> {
        let previous_document = self.store.document().clone();
        let previous_policies = self.store.read_effective_plugin_policies();
        let persist_result = self.store.set_plugin_policies_quiet(
            allow_external,
            wasm_enabled,
            next_policies,
            vault_local_revocation,
        );
        if persist_result.is_ok()
            || self.store.document() != &previous_document
            || self.store.read_effective_plugin_policies() != previous_policies
        {
            sink.emit(CoreEvent::ConfigChanged {
                keys: vec![
                    "allow_external".to_owned(),
                    "approved_external_wasm".to_owned(),
                    "approved_host_permissions".to_owned(),
                    "disabled".to_owned(),
                    "wasm_enabled".to_owned(),
                ],
                scope: ConfigScope::Module("plugins".to_owned()),
            });
        }
        persist_result
    }

    /// Atomically persists non-secret `WebDAV` sync settings into the active vault's `vault_local`
    /// `config.nom` without emitting [`CoreEvent::ConfigChanged`] yet so callers can commit or roll
    /// back sibling runtime credentials before publishing events.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation or atomic persistence fails.
    pub(crate) fn persist_webdav_sync_config_quiet(
        &mut self,
        config: &WebDavConfig,
    ) -> Result<ConfigSnapshot, CoreError> {
        let scope = ConfigScope::Module("sync".to_owned());
        let interval_i64 = i64::try_from(config.sync_interval_seconds).unwrap_or(300);
        let entries = [
            (
                "webdav_allow_insecure_local_http",
                ConfigValue::Bool(config.allow_insecure_local_http),
            ),
            (
                "webdav_base_path",
                ConfigValue::String(config.base_path.clone()),
            ),
            ("webdav_enabled", ConfigValue::Bool(config.enabled)),
            (
                "webdav_sync_interval_seconds",
                ConfigValue::Integer(interval_i64),
            ),
            (
                "webdav_sync_mode",
                ConfigValue::String(config.sync_mode.as_str().to_owned()),
            ),
            (
                "webdav_url",
                ConfigValue::String(config.endpoint_url.clone()),
            ),
            (
                "webdav_username",
                ConfigValue::String(config.username.clone().unwrap_or_default()),
            ),
        ];
        self.store.set_vault_local_options_batch(&scope, &entries)
    }

    /// Reads one configuration option on behalf of `plugin_id` enforcing `config:read` and scope rules.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when permission or scope checks fail.
    pub(crate) fn plugin_get_option(
        &self,
        plugins: &PluginRegistry,
        plugin_id: &str,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<Option<ConfigValue>, CoreError> {
        plugins.require_permission(plugin_id, PluginPermission::ConfigRead)?;
        ensure_readable_plugin_config_scope(plugins, plugin_id, scope)?;
        self.get_option(scope, key)
    }

    /// Reads all options in `scope` on behalf of `plugin_id` enforcing `config:read` and scope rules.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when permission or scope checks fail.
    pub(crate) fn plugin_get_section(
        &self,
        plugins: &PluginRegistry,
        plugin_id: &str,
        scope: &ConfigScope,
    ) -> Result<BTreeMap<String, ConfigValue>, CoreError> {
        plugins.require_permission(plugin_id, PluginPermission::ConfigRead)?;
        ensure_readable_plugin_config_scope(plugins, plugin_id, scope)?;
        Ok(self.store.document().get_section(scope))
    }

    /// Removes one option inside `plugin_id`'s writable scope enforcing `config:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when permission, scope, or persistence checks fail.
    pub(crate) fn plugin_remove_option_quiet(
        &mut self,
        plugins: &PluginRegistry,
        plugin_id: &str,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<BTreeMap<String, ConfigValue>, CoreError> {
        plugins.require_permission(plugin_id, PluginPermission::ConfigWrite)?;
        ensure_writable_plugin_config_scope(plugins, plugin_id, scope)?;
        if self.targets_vault_local(scope, key) {
            let _ = self.store.remove_vault_local_option(scope, key)?;
        } else {
            let _ = self.store.remove_option(scope, key)?;
        }
        Ok(self.store.document().get_section(scope))
    }

    /// Sets one option inside `plugin_id`'s writable scope enforcing `config:write` and quotas
    /// without emitting `ConfigChanged` yet so callers can sync dependent services first.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when permission, scope, quota, or persistence checks fail.
    pub(crate) fn plugin_set_option_quiet(
        &mut self,
        plugins: &PluginRegistry,
        plugin_id: &str,
        scope: &ConfigScope,
        key: &str,
        value: ConfigValue,
    ) -> Result<BTreeMap<String, ConfigValue>, CoreError> {
        plugins.require_permission(plugin_id, PluginPermission::ConfigWrite)?;
        ensure_writable_plugin_config_scope(plugins, plugin_id, scope)?;
        if self.targets_vault_local(scope, key) {
            let _ = self.store.set_vault_local_option(scope, key, value)?;
        } else {
            let enforce_external_quota = !plugins.is_core_plugin(plugin_id);
            self.store
                .set_option_with_quota_quiet(scope, key, value, enforce_external_quota)?;
        }
        Ok(self.store.document().get_section(scope))
    }

    /// Reads effective merged `device` + `vault_local` plugin policies.
    #[must_use]
    pub(crate) fn read_effective_plugin_policies(&self) -> BTreeMap<String, StoredPluginPolicy> {
        self.store.read_effective_plugin_policies()
    }

    /// Reads stored device-tier plugin policies prior to applying pin updates.
    #[must_use]
    pub(crate) fn read_stored_plugin_policies(&self) -> BTreeMap<String, StoredPluginPolicy> {
        self.store.stored().read_plugin_policies()
    }

    /// Remaps the attached `config.nom` path when an active vault directory moves on disk.
    pub(crate) fn remap_config_path_prefix(&mut self, old_prefix: &Path, new_prefix: &Path) {
        self.store.remap_config_path_prefix(old_prefix, new_prefix);
    }

    /// Removes one configuration option from `scope` and persists `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when identifiers or persistence fail.
    pub(crate) fn remove_option(
        &mut self,
        scope: &ConfigScope,
        key: &str,
    ) -> Result<ConfigSnapshot, CoreError> {
        if self.targets_vault_local(scope, key) {
            self.store.remove_vault_local_option(scope, key)
        } else {
            self.store.remove_option(scope, key)
        }
    }

    /// Parses and atomically persists raw `config.nom` text while preserving defaults.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on syntax, validation, bound, or persistence failure.
    pub(crate) fn save_raw_nom(&mut self, raw_source: &str) -> Result<ConfigSnapshot, CoreError> {
        self.store.save_raw_nom(raw_source)
    }

    /// Sets or clears a local file-handling override for a known non-`.nom` extension.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the extension or handler is invalid or persistence fails.
    pub(crate) fn set_file_handler(
        &mut self,
        plugins: &PluginRegistry,
        extension: &str,
        handler: &str,
        sink: &mut EventLogSink<'_>,
    ) -> Result<Vec<FileHandlerPreferenceEntry>, CoreError> {
        let Some(normalized_extension) = stratomicon_plugin::normalize_handled_extension(extension)
        else {
            return Err(CoreError::UnsupportedFileHandlerExtension);
        };
        if !stratomicon_plugin::is_known_handled_extension(plugins, &normalized_extension) {
            return Err(CoreError::UnsupportedFileHandlerExtension);
        }
        let Some(config_key) = stratomicon_plugin::extension_to_config_key(&normalized_extension)
        else {
            return Err(CoreError::UnsupportedFileHandlerExtension);
        };

        let validated_override =
            validate_file_handler_selection(plugins, &normalized_extension, handler)?;
        let scope = ConfigScope::Module(FILE_HANDLING_CONFIG_SECTION.to_owned());
        let logged_handler = if let Some(handler_value) = validated_override {
            let parsed_spec = if handler_value == FILE_HANDLER_EXTERNAL {
                (FILE_HANDLER_EXTERNAL, None)
            } else if handler_value == FILE_HANDLER_NONE {
                (FILE_HANDLER_NONE, None)
            } else {
                let target_plugin = handler_value
                    .strip_prefix(FILE_HANDLER_PLUGIN_PREFIX)
                    .ok_or(CoreError::InvalidFileHandlerSelection)?;
                ("plugin", Some(target_plugin))
            };
            let _ = self
                .store
                .set_file_handler(&config_key, Some(parsed_spec))?;
            handler_value
        } else {
            let _ = self.store.set_file_handler(&config_key, None)?;
            FILE_HANDLER_AUTO.to_owned()
        };

        sink.record_log_lazy(
            LogLevel::Info,
            &LogSource::CoreSubsystem(LogSubsystem::Core),
            "file_handling.set",
            None,
            |fields| {
                fields.insert("extension".to_owned(), normalized_extension);
                fields.insert("handler".to_owned(), logged_handler);
            },
        );
        sink.emit(CoreEvent::ConfigChanged {
            keys: vec![config_key],
            scope,
        });
        Ok(self.list_file_handlers(plugins))
    }

    /// Sets one typed configuration option inside `scope` and persists `config.nom`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when identifiers, value bounds, or persistence fail.
    pub(crate) fn set_option(
        &mut self,
        scope: &ConfigScope,
        key: &str,
        value: ConfigValue,
    ) -> Result<ConfigSnapshot, CoreError> {
        if self.targets_vault_local(scope, key) {
            self.store.set_vault_local_option(scope, key, value)
        } else {
            self.store.set_option(scope, key, value)
        }
    }

    /// Returns the complete active configuration snapshot and canonical `config.nom` text.
    #[must_use]
    pub(crate) fn snapshot(&self) -> ConfigSnapshot {
        self.store.snapshot()
    }

    /// Borrows the underlying [`ConfigStore`] for known-vault registry reads.
    #[must_use]
    pub(crate) const fn store(&self) -> &ConfigStore {
        &self.store
    }

    /// Mutably borrows the underlying [`ConfigStore`] for known-vault registry mutations.
    #[must_use]
    pub(crate) fn store_mut(&mut self) -> &mut ConfigStore {
        &mut self.store
    }

    /// Returns the effective `NOM Sync 1.0.0` tombstone retention window in days.
    #[must_use]
    pub(crate) fn tombstone_retention_days(&self) -> i64 {
        self.store.document().tombstone_retention_days()
    }

    /// Returns the currently attached `vault_local` vault identifier, if any.
    #[must_use]
    pub(crate) fn vault_local_id(&self) -> Option<&str> {
        self.store.vault_local_id()
    }

    /// Resolves effective vault-local `WebDAV` synchronization settings (never containing secrets).
    #[must_use]
    pub(crate) fn webdav_sync_config(&self) -> WebDavConfig {
        self.store.document().webdav_sync_config()
    }

    /// Returns true when `(scope, key)` targets per-vault `vault_local` `config.nom` storage.
    fn targets_vault_local(&self, scope: &ConfigScope, key: &str) -> bool {
        let is_vault_local_restore = matches!(scope, ConfigScope::Module(name) if name == "app")
            && key == "restore_workspace_state";
        let is_vault_local_history = matches!(scope, ConfigScope::Module(name) if name == "history")
            && self.store.vault_local_id().is_some();
        let is_vault_local_webdav = matches!(scope, ConfigScope::Module(name) if name == "sync")
            && key.starts_with("webdav_")
            && self.store.vault_local_id().is_some();
        is_vault_local_restore || is_vault_local_history || is_vault_local_webdav
    }
}

/// Builds one [`FileHandlerPreferenceEntry`] combining active plugin matches and local overrides.
fn build_file_handler_entry(
    plugins: &PluginRegistry,
    configured_section: Option<&BTreeMap<String, ConfigValue>>,
    extension: &str,
) -> FileHandlerPreferenceEntry {
    let candidates = plugins.matching_file_handlers_for_extension(extension);
    let available_plugins: Vec<FileHandlerPluginOption> = candidates
        .into_iter()
        .map(|candidate| FileHandlerPluginOption {
            handler_id: format!("{FILE_HANDLER_PLUGIN_PREFIX}{}", candidate.plugin_id),
            origin: candidate.origin,
            plugin_id: candidate.plugin_id,
            plugin_name: candidate.plugin_name,
        })
        .collect();
    let default_plugin_id = available_plugins
        .first()
        .map(|option| option.plugin_id.clone());
    let configured_handler = configured_section
        .and_then(|section| {
            stratomicon_plugin::extension_to_config_key(extension).and_then(|key| section.get(&key))
        })
        .and_then(|value| match value {
            ConfigValue::String(text) => parse_configured_file_handler(Some(text.as_str())),
            ConfigValue::Bool(_) | ConfigValue::Integer(_) | ConfigValue::StringList(_) => None,
        })
        .map(str::to_owned);
    let effective_handler = resolve_effective_file_handler(
        configured_handler.as_deref(),
        &available_plugins,
        default_plugin_id.as_deref(),
    );

    FileHandlerPreferenceEntry {
        available_plugins,
        configured_handler,
        default_plugin_id,
        effective_handler,
        extension: extension.to_owned(),
        is_binary: stratomicon_plugin::is_known_binary_extension(extension),
    }
}

/// Verifies that a plugin config read complies with least-privilege rules (`STRAT-CONFIG-010`).
fn ensure_readable_plugin_config_scope(
    plugins: &PluginRegistry,
    plugin_id: &str,
    scope: &ConfigScope,
) -> Result<(), CoreError> {
    scope.validate()?;
    match scope {
        ConfigScope::Plugin(target_id) if target_id == plugin_id => Ok(()),
        ConfigScope::Module(_) if plugins.is_core_plugin(plugin_id) => Ok(()),
        ConfigScope::Module(module_name) if matches!(module_name.as_str(), "global" | "editor") => {
            Ok(())
        }
        ConfigScope::Module(_) | ConfigScope::Plugin(_) => Err(CoreError::ConfigScopeForbidden),
    }
}

/// Verifies that a plugin config write targets its own scope or an owned Core settings module.
fn ensure_writable_plugin_config_scope(
    plugins: &PluginRegistry,
    plugin_id: &str,
    scope: &ConfigScope,
) -> Result<(), CoreError> {
    scope.validate()?;
    match scope {
        ConfigScope::Plugin(target_id) if target_id == plugin_id => Ok(()),
        ConfigScope::Module(module_name) if plugins.owns_config_module(plugin_id, module_name) => {
            Ok(())
        }
        ConfigScope::Module(_) | ConfigScope::Plugin(_) => Err(CoreError::ConfigScopeForbidden),
    }
}

/// Parses a stored `file-handling` string into a recognized override token.
fn parse_configured_file_handler(raw_value: Option<&str>) -> Option<&str> {
    let trimmed = raw_value?.trim();
    if trimmed == FILE_HANDLER_EXTERNAL || trimmed == FILE_HANDLER_NONE {
        return Some(trimmed);
    }
    let plugin_id = trimmed.strip_prefix(FILE_HANDLER_PLUGIN_PREFIX)?;
    if plugin_id.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Computes the effective handler token from an optional stored override and active plugin options.
fn resolve_effective_file_handler(
    configured_handler: Option<&str>,
    available_plugins: &[FileHandlerPluginOption],
    default_plugin_id: Option<&str>,
) -> String {
    if let Some(configured) = configured_handler {
        if configured == FILE_HANDLER_EXTERNAL || configured == FILE_HANDLER_NONE {
            return configured.to_owned();
        }
        if let Some(plugin_id) = configured.strip_prefix(FILE_HANDLER_PLUGIN_PREFIX) {
            if available_plugins
                .iter()
                .any(|option| option.plugin_id == plugin_id)
            {
                return configured.to_owned();
            }
        }
    }
    default_plugin_id.map_or_else(
        || FILE_HANDLER_NONE.to_owned(),
        |plugin_id| format!("{FILE_HANDLER_PLUGIN_PREFIX}{plugin_id}"),
    )
}

/// Validates a requested handler selection (`"external"`, `"none"`, `"auto"`/`""`, or `"plugin:<id>"`).
fn validate_file_handler_selection(
    plugins: &PluginRegistry,
    normalized_extension: &str,
    raw_handler: &str,
) -> Result<Option<String>, CoreError> {
    let trimmed = raw_handler.trim();
    if trimmed.is_empty() || trimmed == FILE_HANDLER_AUTO {
        return Ok(None);
    }
    if trimmed == FILE_HANDLER_EXTERNAL || trimmed == FILE_HANDLER_NONE {
        return Ok(Some(trimmed.to_owned()));
    }
    let Some(plugin_id) = trimmed.strip_prefix(FILE_HANDLER_PLUGIN_PREFIX) else {
        return Err(CoreError::InvalidFileHandlerSelection);
    };
    if plugin_id.is_empty() {
        return Err(CoreError::InvalidFileHandlerSelection);
    }
    let matches_extension = plugins
        .matching_file_handlers_for_extension(normalized_extension)
        .into_iter()
        .any(|candidate| candidate.plugin_id == plugin_id);
    if matches_extension {
        Ok(Some(format!("{FILE_HANDLER_PLUGIN_PREFIX}{plugin_id}")))
    } else {
        Err(CoreError::InvalidFileHandlerSelection)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn get_option_accepts_base62_vault_id_under_vaults_scope_and_rejects_elsewhere() {
        let mut service = ConfigService::new();
        let raw_config = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-05T12:00:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    vaults 3xN9rT 2026-12-05T12:00:00Z {\n",
            "        active_id 8pQr2mK4nV\n",
            "        vault 8pQr2mK4nV {\n",
            "            path \"/tmp/sample-vault\"\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        let _ = service.save_raw_nom(raw_config).expect("load config");
        let vaults_scope = ConfigScope::module("vaults").expect("vaults scope");
        let value = service
            .get_option(&vaults_scope, "8pQr2mK4nV")
            .expect("vaults scope must accept mixed-case Base62 vault IDs");
        assert_eq!(
            value,
            Some(ConfigValue::String("/tmp/sample-vault".to_owned()))
        );

        let global_scope = ConfigScope::module("global").expect("global scope");
        assert!(matches!(
            service.get_option(&global_scope, "8pQr2mK4nV"),
            Err(CoreError::ConfigInvalidKey)
        ));
    }
}
