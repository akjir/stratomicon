// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Domain-specific typed projections and privileged host helpers layered strictly over
//! [`crate::settings::SettingsStore`] (`vaults`, `plugins`, `file-handling`, `link-handling`,
//! `sync`, `app`, `editor`).
//!
//! Strictly acyclic leaf helpers: never imports `crate::events` or `crate::services`.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::{is_valid_entity_id, NomUtcTimestamp};
use stratomicon_plugin::{
    FileClassifier, FileDispatchResult, LinkTargetKind, PluginRegistry, KNOWN_HANDLED_EXTENSIONS,
};

use crate::error::CoreError;
use crate::storage::files::{
    FileHandlerPluginOption, FileHandlerPreferenceEntry, LinkHandlerPluginOption,
    LinkHandlerPreferenceEntry, SystemFileDispatch,
};
use crate::sync::webdav_config::WebDavConfig;

use super::types::{
    is_valid_plugin_scope_name, NomFormatOptions, SettingsDocument, SettingsValue,
    StoredPluginPolicy, StoredVaultRecord,
};

/// Sentinel value clearing a local file/link handler override back to plugin priority defaults.
pub(crate) const FILE_HANDLER_AUTO: &str = "auto";

/// Override value forcing OS default external opener for a file extension or link target.
pub(crate) const FILE_HANDLER_EXTERNAL: &str = "external";

/// Override value disabling plugin file/link handlers for an extension or target.
pub(crate) const FILE_HANDLER_NONE: &str = "none";

/// Prefix selecting an explicit plugin handler (`plugin:<plugin_id>`).
pub(crate) const FILE_HANDLER_PLUGIN_PREFIX: &str = "plugin:";

/// Global domain key storing local file handler overrides.
pub(crate) const FILE_HANDLING_DOMAIN: &str = "file-handling";

/// Global domain key storing local external link handler overrides.
pub(crate) const LINK_HANDLING_DOMAIN: &str = "link-handling";

/// Closed list of supported external link target kinds.
const KNOWN_LINK_TARGETS: [LinkTargetKind; 2] = [LinkTargetKind::Url, LinkTargetKind::LocalPath];

/// Canonical `global:sync` option keys updated together during `WebDAV` configuration saves.
pub(crate) const WEBDAV_SYNC_CONFIG_KEYS: [&str; 7] = [
    "webdav_allow_insecure_local_http",
    "webdav_base_path",
    "webdav_enabled",
    "webdav_sync_interval_seconds",
    "webdav_sync_mode",
    "webdav_url",
    "webdav_username",
];

/// Classifies an out-of-vault desktop file honoring the exact `Settings -> File handling`
/// precedence applied to vault files (`external`, `none`, `plugin:<id>`, or default registry).
#[must_use]
pub(crate) fn classify_system_file(
    document: &SettingsDocument,
    plugins: &PluginRegistry,
    file_name: &str,
    mime_type: Option<&str>,
    sample: &[u8],
    size_bytes: u64,
) -> SystemFileDispatch {
    if stratomicon_plugin::has_nom_extension(file_name) {
        return SystemFileDispatch::Unhandled;
    }
    let extension = stratomicon_plugin::extract_lowercase_extension(file_name);
    let is_known_extension = extension.as_deref().is_some_and(|extension_token| {
        stratomicon_plugin::is_known_handled_extension(plugins, extension_token)
    });
    let configured_override = if is_known_extension {
        configured_file_handler_override(document, extension.as_deref())
    } else {
        None
    };
    if configured_override == Some(FILE_HANDLER_EXTERNAL) {
        return SystemFileDispatch::ExternalOpen;
    }
    match classify_with_file_handler_override(
        plugins,
        configured_override,
        file_name,
        mime_type,
        sample,
        size_bytes,
    ) {
        FileDispatchResult::PluginHandled {
            handler, plugin_id, ..
        } => SystemFileDispatch::PluginHandled { handler, plugin_id },
        FileDispatchResult::NativeNom
        | FileDispatchResult::RawText { .. }
        | FileDispatchResult::BinaryUnsupported { .. } => SystemFileDispatch::Unhandled,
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

/// Reads the validated local file-handling override token for `extension` from `global:file-handling`.
#[must_use]
pub(crate) fn configured_file_handler_override<'a>(
    document: &'a SettingsDocument,
    extension: Option<&str>,
) -> Option<&'a str> {
    let config_key = extension.and_then(stratomicon_plugin::extension_to_config_key)?;
    parse_configured_file_handler(document.get_global_str(FILE_HANDLING_DOMAIN, &config_key))
}

/// Resolves active raw `.nom` editor formatting options (`auto_format`, `tab_width`).
#[must_use]
pub(crate) fn editor_format_options(document: &SettingsDocument) -> NomFormatOptions {
    document.editor_format_options()
}

/// Lists all known non-`.nom` extensions with active plugin options and persisted local overrides.
#[must_use]
pub(crate) fn list_file_handlers(
    document: &SettingsDocument,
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

    let configured_section = document.get_global_scope(FILE_HANDLING_DOMAIN);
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

/// Lists all supported external link targets (`url`, `local_path`) with active plugin options and
/// persisted local overrides.
#[must_use]
pub(crate) fn list_link_handlers(
    document: &SettingsDocument,
    plugins: &PluginRegistry,
) -> Vec<LinkHandlerPreferenceEntry> {
    let configured_section = document.get_global_scope(LINK_HANDLING_DOMAIN);
    let mut entries = Vec::with_capacity(KNOWN_LINK_TARGETS.len());
    for target in KNOWN_LINK_TARGETS {
        entries.push(build_link_handler_entry(
            plugins,
            configured_section,
            target,
        ));
    }
    entries
}

/// Decodes a `global:plugins.policies` [`SettingsValue::Record`] into typed [`StoredPluginPolicy`] entries.
#[must_use]
pub(crate) fn decode_plugin_policies_map(
    raw: Option<&SettingsValue>,
) -> BTreeMap<String, StoredPluginPolicy> {
    let Some(SettingsValue::Record(records)) = raw else {
        return BTreeMap::new();
    };
    let mut decoded = BTreeMap::new();
    for (plugin_id, value) in records {
        if !is_valid_plugin_scope_name(plugin_id) {
            continue;
        }
        let SettingsValue::Record(fields) = value else {
            continue;
        };
        let mut policy = StoredPluginPolicy::default();
        if let Some(SettingsValue::Bool(enabled)) = fields.get("enabled") {
            policy.enabled = Some(*enabled);
        }
        if let Some(SettingsValue::Bool(approved)) = fields.get("wasm_approved") {
            policy.wasm_approved = *approved;
            policy.wasm_approved_present = true;
        }
        if let Some(SettingsValue::String(sha256)) = fields.get("wasm_sha256") {
            policy.wasm_sha256 = Some(sha256.clone());
        }
        if let Some(SettingsValue::String(raw_ts)) = fields.get("wasm_approved_at") {
            policy.wasm_approved_at = NomUtcTimestamp::parse_strict(raw_ts);
        }
        if let Some(SettingsValue::StringList(perms)) = fields.get("approved_permissions") {
            policy.approved_permissions.clone_from(perms);
            policy.approved_permissions_present = true;
        }
        if let Some(SettingsValue::String(sha256)) = fields.get("permissions_sha256") {
            policy.permissions_sha256 = Some(sha256.clone());
        }
        if let Some(SettingsValue::String(raw_ts)) = fields.get("permissions_approved_at") {
            policy.permissions_approved_at = NomUtcTimestamp::parse_strict(raw_ts);
        }
        decoded.insert(plugin_id.clone(), policy);
    }
    decoded
}

/// Encodes typed [`StoredPluginPolicy`] entries into a canonical `global:plugins.policies` [`SettingsValue`].
#[must_use]
pub(crate) fn encode_plugin_policies_map(
    policies: &BTreeMap<String, StoredPluginPolicy>,
) -> Option<SettingsValue> {
    let mut records = BTreeMap::new();
    for (plugin_id, policy) in policies {
        let mut fields = BTreeMap::new();
        if let Some(enabled) = policy.enabled {
            fields.insert("enabled".to_owned(), SettingsValue::Bool(enabled));
        }
        if policy.wasm_approved_present || policy.wasm_approved {
            fields.insert(
                "wasm_approved".to_owned(),
                SettingsValue::Bool(policy.wasm_approved),
            );
        }
        if let Some(ref sha256) = policy.wasm_sha256 {
            fields.insert(
                "wasm_sha256".to_owned(),
                SettingsValue::String(sha256.clone()),
            );
        }
        if let Some(ts) = policy.wasm_approved_at {
            fields.insert(
                "wasm_approved_at".to_owned(),
                SettingsValue::String(ts.to_string()),
            );
        }
        if policy.approved_permissions_present || !policy.approved_permissions.is_empty() {
            fields.insert(
                "approved_permissions".to_owned(),
                SettingsValue::StringList(policy.approved_permissions.clone()),
            );
        }
        if let Some(ref sha256) = policy.permissions_sha256 {
            fields.insert(
                "permissions_sha256".to_owned(),
                SettingsValue::String(sha256.clone()),
            );
        }
        if let Some(ts) = policy.permissions_approved_at {
            fields.insert(
                "permissions_approved_at".to_owned(),
                SettingsValue::String(ts.to_string()),
            );
        }
        if !fields.is_empty() {
            records.insert(plugin_id.clone(), SettingsValue::Record(fields));
        }
    }
    if records.is_empty() {
        None
    } else {
        Some(SettingsValue::Record(records))
    }
}

/// Overlays `vault_local` [`StoredPluginPolicy`] overrides onto `device` policies using explicit
/// presence flags (preserving `device` approvals when `vault_local` omits a field, and allowing
/// explicit `vault_local` denies to override `device`).
#[must_use]
pub(crate) fn merge_effective_plugin_policies(
    device_policies: BTreeMap<String, StoredPluginPolicy>,
    vault_local_policies: BTreeMap<String, StoredPluginPolicy>,
) -> BTreeMap<String, StoredPluginPolicy> {
    let mut merged = device_policies;
    for (plugin_id, local) in vault_local_policies {
        let entry = merged.entry(plugin_id).or_default();
        if let Some(enabled) = local.enabled {
            entry.enabled = Some(enabled);
        }
        if local.wasm_approved_present {
            entry.wasm_approved = local.wasm_approved;
            entry.wasm_approved_present = true;
            entry.wasm_sha256 = local.wasm_sha256;
            entry.wasm_approved_at = local.wasm_approved_at;
        }
        if local.approved_permissions_present {
            entry.approved_permissions = local.approved_permissions;
            entry.approved_permissions_present = true;
            entry.permissions_sha256 = local.permissions_sha256;
            entry.permissions_approved_at = local.permissions_approved_at;
        }
    }
    merged
}

/// Decodes `(active_id, entries)` from `global:vaults` stored in the `Device` bucket.
#[must_use]
pub(crate) fn decode_vault_entries(
    scope: &BTreeMap<String, SettingsValue>,
) -> (Option<String>, Vec<StoredVaultRecord>) {
    let active_id = match scope.get("active_id") {
        Some(SettingsValue::String(id)) if is_valid_entity_id(id) => Some(id.clone()),
        _ => None,
    };
    let mut records = Vec::new();
    if let Some(SettingsValue::Array(items)) = scope.get("entries") {
        for item in items {
            let SettingsValue::Record(fields) = item else {
                continue;
            };
            let (
                Some(SettingsValue::String(id)),
                Some(SettingsValue::String(name)),
                Some(SettingsValue::String(path)),
            ) = (fields.get("id"), fields.get("name"), fields.get("path"))
            else {
                continue;
            };
            if is_valid_entity_id(id) && !name.is_empty() && !path.is_empty() {
                records.push(StoredVaultRecord {
                    id: id.clone(),
                    name: name.clone(),
                    path: path.clone(),
                });
            }
        }
    }
    (active_id, records)
}

/// Encodes `(entries, active_id)` into canonical `global:vaults` batch entries for `Device` storage.
#[must_use]
pub(crate) fn encode_vault_entries_batch(
    entries: &[StoredVaultRecord],
    active_id: Option<&str>,
) -> Vec<(String, Option<SettingsValue>)> {
    let mut batch = Vec::with_capacity(2);
    let active_value = active_id
        .filter(|id| is_valid_entity_id(id))
        .map(|id| SettingsValue::String(id.to_owned()));
    batch.push(("active_id".to_owned(), active_value));

    if entries.is_empty() {
        batch.push(("entries".to_owned(), None));
    } else {
        let mut array_items = Vec::with_capacity(entries.len());
        for record in entries {
            let mut fields = BTreeMap::new();
            fields.insert("id".to_owned(), SettingsValue::String(record.id.clone()));
            fields.insert(
                "name".to_owned(),
                SettingsValue::String(record.name.clone()),
            );
            fields.insert(
                "path".to_owned(),
                SettingsValue::String(record.path.clone()),
            );
            array_items.push(SettingsValue::Record(fields));
        }
        batch.push((
            "entries".to_owned(),
            Some(SettingsValue::Array(array_items)),
        ));
    }
    batch
}

/// Encodes non-secret [`WebDavConfig`] fields into a `global:sync` batch mutation vector.
#[must_use]
pub(crate) fn encode_webdav_sync_batch(
    config: &WebDavConfig,
) -> Vec<(String, Option<SettingsValue>)> {
    let interval_i64 = i64::try_from(config.sync_interval_seconds).unwrap_or(300);
    vec![
        (
            "webdav_allow_insecure_local_http".to_owned(),
            Some(SettingsValue::Bool(config.allow_insecure_local_http)),
        ),
        (
            "webdav_base_path".to_owned(),
            Some(SettingsValue::String(config.base_path.clone())),
        ),
        (
            "webdav_enabled".to_owned(),
            Some(SettingsValue::Bool(config.enabled)),
        ),
        (
            "webdav_sync_interval_seconds".to_owned(),
            Some(SettingsValue::Int(interval_i64)),
        ),
        (
            "webdav_sync_mode".to_owned(),
            Some(SettingsValue::String(config.sync_mode.as_str().to_owned())),
        ),
        (
            "webdav_url".to_owned(),
            Some(SettingsValue::String(config.endpoint_url.clone())),
        ),
        (
            "webdav_username".to_owned(),
            Some(SettingsValue::String(
                config.username.clone().unwrap_or_default(),
            )),
        ),
    ]
}

/// Validates a requested file-handler selection (`"external"`, `"none"`, `"auto"`/`""`, or `"plugin:<id>"`).
///
/// # Errors
///
/// Returns [`CoreError::UnsupportedFileHandlerExtension`] or [`CoreError::InvalidFileHandlerSelection`].
pub(crate) fn validate_file_handler_mutation(
    plugins: &PluginRegistry,
    extension: &str,
    handler: &str,
) -> Result<(String, String, Option<String>), CoreError> {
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

    let trimmed = handler.trim();
    if trimmed.is_empty() || trimmed == FILE_HANDLER_AUTO {
        return Ok((normalized_extension, config_key, None));
    }
    if trimmed == FILE_HANDLER_EXTERNAL || trimmed == FILE_HANDLER_NONE {
        return Ok((normalized_extension, config_key, Some(trimmed.to_owned())));
    }
    let Some(plugin_id) = trimmed.strip_prefix(FILE_HANDLER_PLUGIN_PREFIX) else {
        return Err(CoreError::InvalidFileHandlerSelection);
    };
    let sample_path = format!("sample{normalized_extension}");
    if plugins
        .resolve_file_handler_for_plugin(plugin_id, &sample_path, None)
        .is_none()
    {
        return Err(CoreError::InvalidFileHandlerSelection);
    }
    Ok((normalized_extension, config_key, Some(trimmed.to_owned())))
}

/// Validates a requested link-handler selection (`"external"`, `"none"`, `"auto"`/`""`, or `"plugin:<id>"`).
///
/// # Errors
///
/// Returns [`CoreError::UnsupportedLinkHandlerTarget`] or [`CoreError::InvalidLinkHandlerSelection`].
pub(crate) fn validate_link_handler_mutation(
    plugins: &PluginRegistry,
    target: &str,
    handler: &str,
) -> Result<(String, Option<String>), CoreError> {
    let normalized_target = LinkTargetKind::from_str_name(target.trim())
        .ok_or(CoreError::UnsupportedLinkHandlerTarget)?;
    let config_key = normalized_target.as_str().to_owned();
    let trimmed = handler.trim();
    if trimmed.is_empty() || trimmed == FILE_HANDLER_AUTO {
        return Ok((config_key, None));
    }
    if trimmed == FILE_HANDLER_EXTERNAL || trimmed == FILE_HANDLER_NONE {
        return Ok((config_key, Some(trimmed.to_owned())));
    }
    let Some(plugin_id) = trimmed.strip_prefix(FILE_HANDLER_PLUGIN_PREFIX) else {
        return Err(CoreError::InvalidLinkHandlerSelection);
    };
    let matches_plugin = plugins
        .matching_link_handlers_for_target(normalized_target)
        .into_iter()
        .any(|candidate| candidate.plugin_id == plugin_id);
    if !matches_plugin {
        return Err(CoreError::InvalidLinkHandlerSelection);
    }
    Ok((config_key, Some(trimmed.to_owned())))
}

/// Builds one [`FileHandlerPreferenceEntry`] combining active plugins with stored override.
fn build_file_handler_entry(
    plugins: &PluginRegistry,
    configured_section: Option<&BTreeMap<String, SettingsValue>>,
    extension: &str,
) -> FileHandlerPreferenceEntry {
    let available_plugins: Vec<FileHandlerPluginOption> = plugins
        .matching_file_handlers_for_extension(extension)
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
    let configured_handler = stratomicon_plugin::extension_to_config_key(extension)
        .and_then(|key| configured_section.and_then(|section| section.get(&key)))
        .and_then(|value| match value {
            SettingsValue::String(text) => parse_configured_file_handler(Some(text.as_str())),
            _ => None,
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

/// Builds one [`LinkHandlerPreferenceEntry`] combining active plugins with stored override.
fn build_link_handler_entry(
    plugins: &PluginRegistry,
    configured_section: Option<&BTreeMap<String, SettingsValue>>,
    target: LinkTargetKind,
) -> LinkHandlerPreferenceEntry {
    let available_plugins: Vec<LinkHandlerPluginOption> = plugins
        .matching_link_handlers_for_target(target)
        .into_iter()
        .map(|candidate| LinkHandlerPluginOption {
            handler_id: format!("{FILE_HANDLER_PLUGIN_PREFIX}{}", candidate.plugin_id),
            origin: candidate.origin,
            plugin_id: candidate.plugin_id,
            plugin_name: candidate.plugin_name,
            window_slot: candidate.handler.window_slot,
        })
        .collect();
    let default_plugin_id = available_plugins
        .first()
        .map(|option| option.plugin_id.clone());
    let target_key = target.as_str();
    let configured_handler = configured_section
        .and_then(|section| section.get(target_key))
        .and_then(|value| match value {
            SettingsValue::String(text) => parse_configured_file_handler(Some(text.as_str())),
            _ => None,
        })
        .map(str::to_owned);
    let effective_handler = resolve_effective_link_handler(
        configured_handler.as_deref(),
        &available_plugins,
        default_plugin_id.as_deref(),
    );
    LinkHandlerPreferenceEntry {
        available_plugins,
        configured_handler,
        default_plugin_id,
        effective_handler,
        target: target_key.to_owned(),
    }
}

/// Parses a stored `file-handling` / `link-handling` string into a recognized override token.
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

/// Computes the effective file handler token from an optional stored override and active plugins.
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

/// Computes the effective link handler token, defaulting to `"external"` when no plugin is active.
fn resolve_effective_link_handler(
    configured_handler: Option<&str>,
    available_plugins: &[LinkHandlerPluginOption],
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
        || FILE_HANDLER_EXTERNAL.to_owned(),
        |plugin_id| format!("{FILE_HANDLER_PLUGIN_PREFIX}{plugin_id}"),
    )
}
