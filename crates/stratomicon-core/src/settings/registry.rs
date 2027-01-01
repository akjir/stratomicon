// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Central Global Domain Policy Registry, zero-cross-plugin ACL engine, secret-key guard,
//! built-in defaults, and domain option validators for the unified Settings Store.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::model::is_forbidden_nom_scalar;
use stratomicon_library::{
    is_valid_entity_id, is_valid_path_exclusion_pattern, NomUtcTimestamp,
    MAX_PATH_EXCLUSION_PATTERNS,
};

use crate::error::CoreError;
use crate::history::{
    DEFAULT_HISTORY_MAX_AGE_DAYS, DEFAULT_HISTORY_MAX_ENTRIES_PER_DOCUMENT,
    DEFAULT_HISTORY_MAX_TOTAL_BYTES, MAX_HISTORY_AGE_DAYS, MAX_HISTORY_ENTRIES_PER_DOCUMENT,
    MAX_HISTORY_TOTAL_BYTES, MIN_HISTORY_AGE_DAYS, MIN_HISTORY_ENTRIES_PER_DOCUMENT,
    MIN_HISTORY_TOTAL_BYTES,
};
use crate::runtime::VaultPath;
use crate::sync::webdav_config::{
    normalize_webdav_base_path, validate_webdav_url, validate_webdav_username,
    DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS, MAX_WEBDAV_SYNC_INTERVAL_SECONDS,
    MIN_WEBDAV_SYNC_INTERVAL_SECONDS,
};
use crate::thumbnails::{
    DEFAULT_THUMBNAIL_CACHE_MAX_MB, DEFAULT_THUMBNAIL_MAX_SOURCE_MB, MAX_THUMBNAIL_CACHE_MAX_MB,
    MAX_THUMBNAIL_MAX_SOURCE_MB, MIN_THUMBNAIL_CACHE_MAX_MB, MIN_THUMBNAIL_MAX_SOURCE_MB,
};

use super::types::{
    is_valid_plugin_scope_name, SettingsBucket, SettingsCaller, SettingsScope, SettingsValue,
    MAX_KNOWN_VAULTS, MAX_SETTINGS_LIST_ITEMS,
};

/// Default loopback bind address for embedded and standalone HTTP/MCP server.
pub const DEFAULT_SERVER_BIND_ADDRESS: &str = "127.0.0.1:3847";

/// Canonical radial context menus schema version stored inside `global:context-menus`.
const CONTEXT_MENUS_SCHEMA_VERSION: i64 = 1;

/// Default indentation width in spaces for raw `.nom` editing.
const DEFAULT_EDITOR_TAB_WIDTH: i64 = 4;

/// Default `NOM Sync 1.0.0` tombstone retention window in days.
const DEFAULT_TOMBSTONE_RETENTION_DAYS: i64 = 30;

/// Maximum submenu nesting depth inside `global:context-menus`.
const MAX_CONTEXT_MENU_DEPTH: usize = 4;

/// Maximum UTF-8 byte length of an icon name in `global:context-menus`.
const MAX_CONTEXT_MENU_ICON_BYTES: usize = 32;

/// Maximum UTF-8 byte length of an ID or action identifier in `global:context-menus`.
const MAX_CONTEXT_MENU_ID_BYTES: usize = 64;

/// Maximum UTF-8 byte length of a radial slice label in `global:context-menus`.
const MAX_CONTEXT_MENU_LABEL_BYTES: usize = 64;

/// Maximum total nodes across all rings of one profile in `global:context-menus`.
const MAX_CONTEXT_MENU_NODES_PER_PROFILE: usize = 128;

/// Maximum serialized UTF-8 JSON bytes for `global:context-menus` (`128 KiB`).
const MAX_CONTEXT_MENUS_BYTES: usize = 131_072;

/// Maximum distinct named profiles in `global:context-menus`.
const MAX_CONTEXT_MENU_PROFILES: usize = 16;

/// Maximum direct slices per radial ring in `global:context-menus`.
const MAX_CONTEXT_MENU_RING_ITEMS: usize = 8;

/// Maximum UTF-8 byte length of a short radial slice label in `global:context-menus`.
const MAX_CONTEXT_MENU_SHORT_LABEL_BYTES: usize = 32;

/// Maximum pinned angle in degrees (`0..=359`) for `global:context-menus`.
const MAX_CONTEXT_MENU_ANGLE_DEG: i64 = 359;

/// Maximum `editor.tab_width` value.
const MAX_EDITOR_TAB_WIDTH: i64 = 8;

/// Maximum UTF-8 byte length of one `app.ribbon_order` entry.
const MAX_RIBBON_ORDER_ENTRY_BYTES: usize = 192;

/// Maximum UTF-8 byte length of the `<item_id>` suffix in an `app.ribbon_order` entry.
const MAX_RIBBON_ORDER_ITEM_ID_BYTES: usize = 128;

/// Maximum `sync.tombstone_retention_days` value.
const MAX_TOMBSTONE_RETENTION_DAYS: i64 = 3_650;

/// Minimum `editor.tab_width` value.
const MIN_EDITOR_TAB_WIDTH: i64 = 1;

/// Minimum `sync.tombstone_retention_days` value.
const MIN_TOMBSTONE_RETENTION_DAYS: i64 = 1;

/// Global Store domains readable by all active plugins holding `settings:read` (Core and External).
const PUBLIC_READABLE_GLOBAL_DOMAINS: [&str; 2] = ["editor", "global"];

/// Builds the canonical built-in defaults for all Global Store domains.
#[must_use]
pub(crate) fn default_global_document() -> BTreeMap<SettingsScope, BTreeMap<String, SettingsValue>>
{
    let mut scopes = BTreeMap::new();

    let mut app = BTreeMap::new();
    app.insert(
        "context_menu_mode".to_owned(),
        SettingsValue::String("classic".to_owned()),
    );
    app.insert("radial_marking_mode".to_owned(), SettingsValue::Bool(true));
    app.insert(
        "radial_menu_trigger".to_owned(),
        SettingsValue::String("ctrl+right-click".to_owned()),
    );
    app.insert(
        "reduced_motion".to_owned(),
        SettingsValue::String("system".to_owned()),
    );
    app.insert(
        "restore_workspace_state".to_owned(),
        SettingsValue::Bool(true),
    );
    app.insert(
        "ribbon_order".to_owned(),
        SettingsValue::StringList(Vec::new()),
    );
    app.insert("vault_watch_enabled".to_owned(), SettingsValue::Bool(true));
    app.insert(
        "window_frame".to_owned(),
        SettingsValue::String("custom".to_owned()),
    );
    app.insert(
        "window_header_mode".to_owned(),
        SettingsValue::String("pinned".to_owned()),
    );
    app.insert("window_hover_focus".to_owned(), SettingsValue::Bool(false));
    scopes.insert(SettingsScope::Global("app".to_owned()), app);

    let mut core = BTreeMap::new();
    core.insert(
        "excluded_paths".to_owned(),
        SettingsValue::StringList(Vec::new()),
    );
    core.insert(
        "image_tag_storage".to_owned(),
        SettingsValue::String("sidecar".to_owned()),
    );
    core.insert("seed_starter_vault".to_owned(), SettingsValue::Bool(true));
    scopes.insert(SettingsScope::Global("core".to_owned()), core);

    let mut editor = BTreeMap::new();
    editor.insert("auto_format".to_owned(), SettingsValue::Bool(true));
    editor.insert("auto_indent".to_owned(), SettingsValue::Bool(true));
    editor.insert(
        "tab_width".to_owned(),
        SettingsValue::Int(DEFAULT_EDITOR_TAB_WIDTH),
    );
    editor.insert("word_wrap".to_owned(), SettingsValue::Bool(false));
    scopes.insert(SettingsScope::Global("editor".to_owned()), editor);

    let mut global = BTreeMap::new();
    global.insert(
        "language".to_owned(),
        SettingsValue::String("en".to_owned()),
    );
    global.insert("theme".to_owned(), SettingsValue::String("dark".to_owned()));
    scopes.insert(SettingsScope::Global("global".to_owned()), global);

    let mut history = BTreeMap::new();
    history.insert("enabled".to_owned(), SettingsValue::Bool(true));
    history.insert(
        "excluded_paths".to_owned(),
        SettingsValue::StringList(Vec::new()),
    );
    history.insert(
        "max_age_days".to_owned(),
        SettingsValue::Int(i64::from(DEFAULT_HISTORY_MAX_AGE_DAYS)),
    );
    history.insert(
        "max_entries_per_document".to_owned(),
        SettingsValue::Int(i64::try_from(DEFAULT_HISTORY_MAX_ENTRIES_PER_DOCUMENT).unwrap_or(50)),
    );
    history.insert(
        "max_total_bytes".to_owned(),
        SettingsValue::Int(i64::try_from(DEFAULT_HISTORY_MAX_TOTAL_BYTES).unwrap_or(67_108_864)),
    );
    scopes.insert(SettingsScope::Global("history".to_owned()), history);

    let mut logging = BTreeMap::new();
    logging.insert("enabled".to_owned(), SettingsValue::Bool(false));
    logging.insert("include_plugins".to_owned(), SettingsValue::Bool(true));
    logging.insert("level".to_owned(), SettingsValue::String("info".to_owned()));
    scopes.insert(SettingsScope::Global("logging".to_owned()), logging);

    let mut plugins = BTreeMap::new();
    plugins.insert("allow_external".to_owned(), SettingsValue::Bool(false));
    plugins.insert("wasm_enabled".to_owned(), SettingsValue::Bool(true));
    scopes.insert(SettingsScope::Global("plugins".to_owned()), plugins);

    let mut server = BTreeMap::new();
    server.insert(
        "allow_remote_vault_switch".to_owned(),
        SettingsValue::Bool(false),
    );
    server.insert("auto_start".to_owned(), SettingsValue::Bool(false));
    server.insert(
        "bind_address".to_owned(),
        SettingsValue::String(DEFAULT_SERVER_BIND_ADDRESS.to_owned()),
    );
    server.insert("mcp_enabled".to_owned(), SettingsValue::Bool(true));
    scopes.insert(SettingsScope::Global("server".to_owned()), server);

    let mut sync = BTreeMap::new();
    sync.insert(
        "tombstone_retention_days".to_owned(),
        SettingsValue::Int(DEFAULT_TOMBSTONE_RETENTION_DAYS),
    );
    sync.insert(
        "webdav_allow_insecure_local_http".to_owned(),
        SettingsValue::Bool(false),
    );
    sync.insert(
        "webdav_base_path".to_owned(),
        SettingsValue::String(String::new()),
    );
    sync.insert("webdav_enabled".to_owned(), SettingsValue::Bool(false));
    sync.insert(
        "webdav_sync_interval_seconds".to_owned(),
        SettingsValue::Int(i64::try_from(DEFAULT_WEBDAV_SYNC_INTERVAL_SECONDS).unwrap_or(300)),
    );
    sync.insert(
        "webdav_sync_mode".to_owned(),
        SettingsValue::String("manual".to_owned()),
    );
    sync.insert(
        "webdav_url".to_owned(),
        SettingsValue::String(String::new()),
    );
    sync.insert(
        "webdav_username".to_owned(),
        SettingsValue::String(String::new()),
    );
    scopes.insert(SettingsScope::Global("sync".to_owned()), sync);

    let mut thumbnails = BTreeMap::new();
    thumbnails.insert(
        "max_cache_mb".to_owned(),
        SettingsValue::Int(i64::try_from(DEFAULT_THUMBNAIL_CACHE_MAX_MB).unwrap_or(128)),
    );
    thumbnails.insert(
        "max_source_file_mb".to_owned(),
        SettingsValue::Int(i64::try_from(DEFAULT_THUMBNAIL_MAX_SOURCE_MB).unwrap_or(50)),
    );
    scopes.insert(SettingsScope::Global("thumbnails".to_owned()), thumbnails);

    scopes
}

/// Resolves the default write bucket for a Global Store `(domain, key)` when a caller omits an
/// explicit bucket override.
#[must_use]
pub(crate) fn default_global_write_bucket(
    domain: &str,
    key: &str,
    vault_open: bool,
) -> SettingsBucket {
    match (domain, key) {
        ("core", "excluded_paths" | "image_tag_storage")
        | ("editor", _)
        | ("sync", "tombstone_retention_days") => {
            if vault_open {
                SettingsBucket::VaultShared
            } else {
                SettingsBucket::Device
            }
        }
        ("app", "restore_workspace_state" | "vault_watch_enabled") | ("history", _) => {
            if vault_open {
                SettingsBucket::VaultLocal
            } else {
                SettingsBucket::Device
            }
        }
        ("sync", sync_key) if sync_key.starts_with("webdav_") => {
            if vault_open {
                SettingsBucket::VaultLocal
            } else {
                SettingsBucket::Device
            }
        }
        _ => SettingsBucket::Device,
    }
}

/// Enforces read ACLs with strict zero-cross-plugin isolation across Core and External plugins.
///
/// # Errors
///
/// Returns [`CoreError::ConfigScopeForbidden`] when `caller` is not permitted to read `scope`.
pub(crate) fn ensure_can_read(
    caller: SettingsCaller<'_>,
    scope: &SettingsScope,
) -> Result<(), CoreError> {
    scope.validate()?;
    match (caller, scope) {
        (SettingsCaller::Host | SettingsCaller::Mcp, _) => Ok(()),
        (
            SettingsCaller::ExternalPlugin { plugin_id }
            | SettingsCaller::VerifiedCorePlugin { plugin_id, .. },
            SettingsScope::Plugin(target_plugin_id),
        ) => {
            if plugin_id == target_plugin_id {
                Ok(())
            } else {
                Err(CoreError::ConfigScopeForbidden)
            }
        }
        (SettingsCaller::ExternalPlugin { .. }, SettingsScope::Global(domain)) => {
            if PUBLIC_READABLE_GLOBAL_DOMAINS.contains(&domain.as_str()) {
                Ok(())
            } else {
                Err(CoreError::ConfigScopeForbidden)
            }
        }
        (
            SettingsCaller::VerifiedCorePlugin {
                global_read_domains,
                global_write_domains,
                ..
            },
            SettingsScope::Global(domain),
        ) => {
            if PUBLIC_READABLE_GLOBAL_DOMAINS.contains(&domain.as_str())
                || global_read_domains.iter().any(|entry| entry == domain)
                || global_write_domains.iter().any(|entry| entry == domain)
            {
                Ok(())
            } else {
                Err(CoreError::ConfigScopeForbidden)
            }
        }
    }
}

/// Enforces write ACLs, zero-cross-plugin isolation, privileged-domain protection, and bucket rules.
///
/// # Errors
///
/// Returns [`CoreError::ConfigScopeForbidden`] when `caller` may not write `(scope, key, bucket)`.
pub(crate) fn ensure_can_write(
    caller: SettingsCaller<'_>,
    scope: &SettingsScope,
    key: Option<&str>,
    bucket: SettingsBucket,
    allow_privileged_host: bool,
) -> Result<(), CoreError> {
    scope.validate()?;
    if !is_bucket_allowed(scope, key, bucket) {
        return Err(CoreError::ConfigScopeForbidden);
    }
    match (caller, scope) {
        (SettingsCaller::Mcp, _) => Err(CoreError::ConfigScopeForbidden),
        (SettingsCaller::Host, SettingsScope::Plugin(_)) => Ok(()),
        (SettingsCaller::Host, SettingsScope::Global(domain)) => {
            if matches!(domain.as_str(), "plugins" | "vaults") && !allow_privileged_host {
                Err(CoreError::ConfigScopeForbidden)
            } else {
                Ok(())
            }
        }
        (
            SettingsCaller::ExternalPlugin { plugin_id }
            | SettingsCaller::VerifiedCorePlugin { plugin_id, .. },
            SettingsScope::Plugin(target_plugin_id),
        ) => {
            if plugin_id == target_plugin_id {
                Ok(())
            } else {
                Err(CoreError::ConfigScopeForbidden)
            }
        }
        (SettingsCaller::ExternalPlugin { .. }, SettingsScope::Global(_)) => {
            Err(CoreError::ConfigScopeForbidden)
        }
        (
            SettingsCaller::VerifiedCorePlugin {
                global_write_domains,
                ..
            },
            SettingsScope::Global(domain),
        ) => {
            if matches!(domain.as_str(), "plugins" | "vaults") {
                return Err(CoreError::ConfigScopeForbidden);
            }
            if global_write_domains.iter().any(|entry| entry == domain) {
                Ok(())
            } else {
                Err(CoreError::ConfigScopeForbidden)
            }
        }
    }
}

/// Evaluates whether `bucket` is permitted for `(scope, key)`.
///
/// Plugin namespaces (`SettingsScope::Plugin`) are free to use any of the three buckets (`Device`,
/// `VaultLocal`, `VaultShared`) per key; Global Store domains enforce hard security tier isolation
/// so synced files can never escalate host privileges or overwrite device-local transport settings.
#[must_use]
pub(crate) fn is_bucket_allowed(
    scope: &SettingsScope,
    key: Option<&str>,
    bucket: SettingsBucket,
) -> bool {
    let SettingsScope::Global(domain) = scope else {
        return true;
    };
    match domain.as_str() {
        "context-menus" | "file-handling" | "link-handling" | "logging" | "server"
        | "thumbnails" | "vaults" => bucket == SettingsBucket::Device,
        "app" => match key {
            Some("restore_workspace_state" | "vault_watch_enabled") | None => {
                matches!(bucket, SettingsBucket::Device | SettingsBucket::VaultLocal)
            }
            Some(_) => bucket == SettingsBucket::Device,
        },
        "core" => match key {
            Some("seed_starter_vault") => bucket == SettingsBucket::Device,
            _ => true,
        },
        "plugins" => match key {
            Some("wasm_enabled") => bucket == SettingsBucket::Device,
            _ => matches!(bucket, SettingsBucket::Device | SettingsBucket::VaultLocal),
        },
        "sync" => match key {
            Some(sync_key) if sync_key.starts_with("webdav_") => {
                matches!(bucket, SettingsBucket::Device | SettingsBucket::VaultLocal)
            }
            _ => true,
        },
        "editor" | "global" => true,
        // `history` and unknown future Global domains fail closed against VaultShared escalation.
        _ => matches!(bucket, SettingsBucket::Device | SettingsBucket::VaultLocal),
    }
}

/// Validates a Global Store domain option value against its domain invariants.
///
/// # Errors
///
/// Returns [`CoreError`] when `value` violates type, range, syntax, or security constraints.
pub(crate) fn validate_global_option(
    domain: &str,
    key: &str,
    value: &SettingsValue,
) -> Result<(), CoreError> {
    match (domain, key) {
        (
            "app",
            "radial_marking_mode"
            | "restore_workspace_state"
            | "vault_watch_enabled"
            | "window_hover_focus",
        )
        | ("core", "seed_starter_vault")
        | ("editor", "auto_format" | "auto_indent" | "word_wrap")
        | ("history", "enabled")
        | ("logging", "enabled" | "include_plugins")
        | ("plugins", "allow_external" | "wasm_enabled")
        | ("server", "allow_remote_vault_switch" | "auto_start" | "mcp_enabled")
        | ("sync", "webdav_enabled" | "webdav_allow_insecure_local_http") => match value {
            SettingsValue::Bool(_) => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("app", "context_menu_mode") => match value {
            SettingsValue::String(mode)
                if matches!(
                    mode.as_str(),
                    "classic" | "radial_default" | "radial_trigger"
                ) =>
            {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("app", "radial_menu_trigger") => match value {
            SettingsValue::String(trigger) if is_valid_radial_menu_trigger(trigger) => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("app", "reduced_motion") => match value {
            SettingsValue::String(mode)
                if matches!(mode.as_str(), "system" | "reduce" | "no-preference") =>
            {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("app", "ribbon_order") => match value {
            SettingsValue::StringList(items) if validate_ribbon_order_list(items) => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("app", "window_frame") => match value {
            SettingsValue::String(mode) if matches!(mode.as_str(), "custom" | "native") => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("app", "window_header_mode") => match value {
            SettingsValue::String(mode) if matches!(mode.as_str(), "auto" | "pinned") => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("context-menus", "profiles") => validate_context_menus_profiles(value),
        ("context-menus", "version") => match value {
            SettingsValue::Int(version) if *version == CONTEXT_MENUS_SCHEMA_VERSION => Ok(()),
            _ => Err(CoreError::ContextMenusInvalidPayload),
        },
        ("core" | "history", "excluded_paths") => match value {
            SettingsValue::StringList(items)
                if items.len() <= MAX_PATH_EXCLUSION_PATTERNS
                    && items
                        .iter()
                        .all(|item| is_valid_path_exclusion_pattern(item)) =>
            {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("core", "image_tag_storage") => match value {
            SettingsValue::String(mode) if matches!(mode.as_str(), "sidecar" | "embedded") => {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("editor", "tab_width") => match value {
            SettingsValue::Int(width)
                if (MIN_EDITOR_TAB_WIDTH..=MAX_EDITOR_TAB_WIDTH).contains(width) =>
            {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("file-handling" | "link-handling", _) => validate_handler_entry(domain, key, value),
        ("global", "language") => match value {
            SettingsValue::String(language) if is_valid_language_tag(language) => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("global", "theme") => match value {
            SettingsValue::String(theme)
                if matches!(theme.as_str(), "dark" | "light" | "system") =>
            {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("history", "max_age_days") => match value {
            SettingsValue::Int(days)
                if (i64::from(MIN_HISTORY_AGE_DAYS)..=i64::from(MAX_HISTORY_AGE_DAYS))
                    .contains(days) =>
            {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("history", "max_entries_per_document") => {
            let min_val = i64::try_from(MIN_HISTORY_ENTRIES_PER_DOCUMENT).unwrap_or(1);
            let max_val = i64::try_from(MAX_HISTORY_ENTRIES_PER_DOCUMENT).unwrap_or(1_000);
            match value {
                SettingsValue::Int(count) if (min_val..=max_val).contains(count) => Ok(()),
                _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
            }
        }
        ("history", "max_total_bytes") => {
            let min_val = i64::try_from(MIN_HISTORY_TOTAL_BYTES).unwrap_or(1);
            let max_val = i64::try_from(MAX_HISTORY_TOTAL_BYTES).unwrap_or(i64::MAX);
            match value {
                SettingsValue::Int(bytes) if (min_val..=max_val).contains(bytes) => Ok(()),
                _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
            }
        }
        ("logging", "level") => match value {
            SettingsValue::String(level)
                if matches!(
                    level.as_str(),
                    "trace" | "debug" | "info" | "warn" | "error"
                ) =>
            {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("plugins", "policies") => validate_plugin_policies_record(value),
        ("server", "bind_address") => match value {
            SettingsValue::String(address) if is_valid_loopback_bind_address(address) => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("sync", "tombstone_retention_days") => match value {
            SettingsValue::Int(days)
                if (MIN_TOMBSTONE_RETENTION_DAYS..=MAX_TOMBSTONE_RETENTION_DAYS).contains(days) =>
            {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("sync", "webdav_base_path") => match value {
            SettingsValue::String(raw)
                if raw.trim().is_empty() || normalize_webdav_base_path(raw).is_ok() =>
            {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("sync", "webdav_sync_interval_seconds") => {
            let min_val = i64::try_from(MIN_WEBDAV_SYNC_INTERVAL_SECONDS).unwrap_or(30);
            let max_val = i64::try_from(MAX_WEBDAV_SYNC_INTERVAL_SECONDS).unwrap_or(86_400);
            match value {
                SettingsValue::Int(seconds) if (min_val..=max_val).contains(seconds) => Ok(()),
                _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
            }
        }
        ("sync", "webdav_sync_mode") => match value {
            SettingsValue::String(mode) if matches!(mode.as_str(), "manual" | "interval") => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("sync", "webdav_url") => match value {
            SettingsValue::String(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    Ok(())
                } else {
                    let _ = validate_webdav_url(trimmed, true)
                        .map_err(|_| CoreError::ConfigInvalidValue { line: 1 })?;
                    Ok(())
                }
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("sync", "webdav_username") => match value {
            SettingsValue::String(raw) => {
                let trimmed = raw.trim();
                let candidate = if trimmed.is_empty() {
                    None
                } else {
                    Some(trimmed)
                };
                validate_webdav_username(candidate)
                    .map_err(|_| CoreError::ConfigInvalidValue { line: 1 })
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("thumbnails", "max_cache_mb") => {
            let min_mb = i64::try_from(MIN_THUMBNAIL_CACHE_MAX_MB).unwrap_or(8);
            let max_mb = i64::try_from(MAX_THUMBNAIL_CACHE_MAX_MB).unwrap_or(2048);
            match value {
                SettingsValue::Int(megabytes) if (min_mb..=max_mb).contains(megabytes) => Ok(()),
                _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
            }
        }
        ("thumbnails", "max_source_file_mb") => {
            let min_mb = i64::try_from(MIN_THUMBNAIL_MAX_SOURCE_MB).unwrap_or(1);
            let max_mb = i64::try_from(MAX_THUMBNAIL_MAX_SOURCE_MB).unwrap_or(512);
            match value {
                SettingsValue::Int(megabytes) if (min_mb..=max_mb).contains(megabytes) => Ok(()),
                _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
            }
        }
        ("vaults", "active_id") => match value {
            SettingsValue::String(id) if is_valid_entity_id(id) => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("vaults", "entries") => validate_vault_entries_value(value),
        _ => Ok(()),
    }
}

/// Extracts the owning `plugin_id` from a canonical `app.ribbon_order` entry
/// (`window:<plugin_id>:<id>` or `action:<plugin_id>:<id>`).
#[must_use]
pub(crate) fn ribbon_order_entry_plugin_id(entry: &str) -> Option<&str> {
    if !is_valid_ribbon_order_entry(entry) {
        return None;
    }
    let (_, rest) = entry.split_once(':')?;
    let (plugin_id, _) = rest.split_once(':')?;
    Some(plugin_id)
}

/// Returns `true` when `text` contains ASCII/C1 control characters or Unicode `BiDi` controls.
#[must_use]
fn contains_unsafe_ui_text(text: &str) -> bool {
    text.chars().any(|ch| {
        ch.is_control()
            || matches!(
                ch,
                '\u{061C}'
                    | '\u{200E}'
                    | '\u{200F}'
                    | '\u{202A}'..='\u{202E}'
                    | '\u{2066}'..='\u{2069}'
            )
    })
}

/// Validates a `global:context-menus` profile key (`[a-z][a-z0-9:_-]{0,63}`), rejecting prototype keys.
#[must_use]
fn is_valid_context_menu_profile_key(value: &str) -> bool {
    if value.is_empty()
        || value.len() > MAX_CONTEXT_MENU_ID_BYTES
        || matches!(value, "__proto__" | "constructor" | "prototype")
    {
        return false;
    }
    let bytes = value.as_bytes();
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes.iter().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b':' | b'_' | b'-')
    })
}

/// Validates an optional Action Registry identifier (`[a-z0-9:_-]{1,64}`).
#[must_use]
fn is_valid_action_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_CONTEXT_MENU_ID_BYTES
        && value.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b':' | b'_' | b'-')
        })
}

/// Validates a BCP-47-like ASCII language tag (`2..=35` chars, letter start, alnum end).
#[must_use]
fn is_valid_language_tag(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.len() < 2 || bytes.len() > 35 {
        return false;
    }
    if !bytes[0].is_ascii_alphabetic() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-' || *byte == b'_')
}

/// Validates a loopback socket address (`127.0.0.1:<port>`, `[::1]:<port>`, or `localhost:<port>`).
#[must_use]
fn is_valid_loopback_bind_address(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.len() < 3 || trimmed.len() > 256 {
        return false;
    }
    let Some((host, port_text)) = trimmed.rsplit_once(':') else {
        return false;
    };
    if port_text.is_empty()
        || port_text.starts_with('0')
        || !port_text.bytes().all(|byte| byte.is_ascii_digit())
    {
        return false;
    }
    let Ok(port) = port_text.parse::<u16>() else {
        return false;
    };
    port != 0 && matches!(host, "127.0.0.1" | "[::1]" | "localhost")
}

/// Validates a `global:app` `radial_menu_trigger` pointer or keyboard chord token.
#[must_use]
fn is_valid_radial_menu_trigger(raw: &str) -> bool {
    if matches!(
        raw,
        "ctrl+right-click" | "alt+right-click" | "shift+right-click" | "middle-click"
    ) {
        return true;
    }
    if raw.is_empty() || raw.len() > 32 || !raw.is_ascii() {
        return false;
    }
    let mut parts = raw.split('+').peekable();
    let mut has_ctrl = false;
    let mut has_alt = false;
    let mut has_shift = false;

    while let Some(part) = parts.next() {
        if parts.peek().is_none() {
            return is_valid_radial_trigger_key(part, has_ctrl || has_alt);
        }
        match part {
            "ctrl" if !has_ctrl => has_ctrl = true,
            "alt" if !has_alt => has_alt = true,
            "shift" if !has_shift => has_shift = true,
            _ => return false,
        }
    }
    false
}

/// Validates the terminal key token of a keyboard `app.radial_menu_trigger` chord.
#[must_use]
fn is_valid_radial_trigger_key(key: &str, has_ctrl_or_alt: bool) -> bool {
    if let Some(rest) = key.strip_prefix('f') {
        if let Ok(number) = rest.parse::<u8>() {
            return (1..=12).contains(&number) && rest.len() == if number >= 10 { 2 } else { 1 };
        }
    }
    if !has_ctrl_or_alt {
        return false;
    }
    if key == "space" || key == "tab" {
        return true;
    }
    matches!(key.as_bytes(), [byte] if byte.is_ascii_lowercase() || byte.is_ascii_digit())
}

/// Validates one canonical `app.ribbon_order` entry (`window:<plugin_id>:<id>` or `action:<plugin_id>:<id>`).
#[must_use]
fn is_valid_ribbon_order_entry(entry: &str) -> bool {
    if entry.is_empty() || entry.len() > MAX_RIBBON_ORDER_ENTRY_BYTES {
        return false;
    }
    if entry
        .chars()
        .any(|ch| ch.is_ascii_control() || is_forbidden_nom_scalar(ch))
    {
        return false;
    }
    let Some((kind, rest)) = entry.split_once(':') else {
        return false;
    };
    if !matches!(kind, "window" | "action") {
        return false;
    }
    let Some((plugin_id, item_id)) = rest.split_once(':') else {
        return false;
    };
    if !is_valid_plugin_scope_name(plugin_id) {
        return false;
    }
    let trimmed = item_id.trim();
    !trimmed.is_empty()
        && trimmed.len() == item_id.len()
        && item_id.len() <= MAX_RIBBON_ORDER_ITEM_ID_BYTES
}

/// Validates a `global:context-menus` `profiles` record enforcing all radial menu structural caps.
fn validate_context_menus_profiles(value: &SettingsValue) -> Result<(), CoreError> {
    let SettingsValue::Record(profiles) = value else {
        return Err(CoreError::ContextMenusInvalidPayload);
    };
    if profiles.len() > MAX_CONTEXT_MENU_PROFILES {
        return Err(CoreError::ContextMenusTooLarge {
            length: profiles.len(),
            max_length: MAX_CONTEXT_MENU_PROFILES,
        });
    }
    for (profile_key, profile_val) in profiles {
        if !is_valid_context_menu_profile_key(profile_key) {
            return Err(CoreError::ContextMenusInvalidPayload);
        }
        let SettingsValue::Record(profile_obj) = profile_val else {
            return Err(CoreError::ContextMenusInvalidPayload);
        };
        if profile_obj.keys().any(|entry| entry != "items") {
            return Err(CoreError::ContextMenusInvalidPayload);
        }
        let mut seen_ids = BTreeSet::new();
        let mut total_nodes = 0usize;
        if let Some(items_val) = profile_obj.get("items") {
            validate_context_menu_items(items_val, 1, &mut seen_ids, &mut total_nodes)?;
        }
    }
    let serialized_len = serde_json::to_string(&value.to_json_value())
        .map_err(|_| CoreError::ContextMenusInvalidPayload)?
        .len();
    if serialized_len > MAX_CONTEXT_MENUS_BYTES {
        return Err(CoreError::ContextMenusTooLarge {
            length: serialized_len,
            max_length: MAX_CONTEXT_MENUS_BYTES,
        });
    }
    Ok(())
}

/// Recursively validates radial menu slice lists inside `global:context-menus`.
fn validate_context_menu_items(
    items_value: &SettingsValue,
    depth: usize,
    seen_ids: &mut BTreeSet<String>,
    total_nodes: &mut usize,
) -> Result<(), CoreError> {
    if depth > MAX_CONTEXT_MENU_DEPTH {
        return Err(CoreError::ContextMenusInvalidPayload);
    }
    let slice: &[SettingsValue] = match items_value {
        SettingsValue::Array(items) => items.as_slice(),
        SettingsValue::StringList(items) if items.is_empty() => &[],
        _ => return Err(CoreError::ContextMenusInvalidPayload),
    };
    if slice.len() > MAX_CONTEXT_MENU_RING_ITEMS {
        return Err(CoreError::ContextMenusTooLarge {
            length: slice.len(),
            max_length: MAX_CONTEXT_MENU_RING_ITEMS,
        });
    }
    for entry in slice {
        *total_nodes = total_nodes.saturating_add(1);
        if *total_nodes > MAX_CONTEXT_MENU_NODES_PER_PROFILE {
            return Err(CoreError::ContextMenusTooLarge {
                length: *total_nodes,
                max_length: MAX_CONTEXT_MENU_NODES_PER_PROFILE,
            });
        }
        validate_context_menu_node(entry, depth, seen_ids, total_nodes)?;
    }
    Ok(())
}

/// Validates one radial slice node record inside `global:context-menus`.
fn validate_context_menu_node(
    node_value: &SettingsValue,
    depth: usize,
    seen_ids: &mut BTreeSet<String>,
    total_nodes: &mut usize,
) -> Result<(), CoreError> {
    let SettingsValue::Record(node) = node_value else {
        return Err(CoreError::ContextMenusInvalidPayload);
    };
    for key in node.keys() {
        if !matches!(
            key.as_str(),
            "actionId" | "angle" | "children" | "icon" | "id" | "kind" | "label" | "shortLabel"
        ) {
            return Err(CoreError::ContextMenusInvalidPayload);
        }
    }
    let Some(SettingsValue::String(node_id)) = node.get("id") else {
        return Err(CoreError::ContextMenusInvalidPayload);
    };
    if node_id.is_empty()
        || node_id.len() > MAX_CONTEXT_MENU_ID_BYTES
        || !node_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'_' | b'-'))
        || !seen_ids.insert(node_id.clone())
    {
        return Err(CoreError::ContextMenusInvalidPayload);
    }
    let Some(SettingsValue::String(kind)) = node.get("kind") else {
        return Err(CoreError::ContextMenusInvalidPayload);
    };
    if let Some(angle_val) = node.get("angle") {
        let SettingsValue::Int(angle) = angle_val else {
            return Err(CoreError::ContextMenusInvalidPayload);
        };
        if !(0..=MAX_CONTEXT_MENU_ANGLE_DEG).contains(angle) {
            return Err(CoreError::ContextMenusInvalidPayload);
        }
    }
    if let Some(icon_val) = node.get("icon") {
        let SettingsValue::String(icon) = icon_val else {
            return Err(CoreError::ContextMenusInvalidPayload);
        };
        if icon.is_empty()
            || icon.len() > MAX_CONTEXT_MENU_ICON_BYTES
            || !icon.bytes().all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-')
            })
        {
            return Err(CoreError::ContextMenusInvalidPayload);
        }
    }
    if let Some(short_val) = node.get("shortLabel") {
        let SettingsValue::String(short_label) = short_val else {
            return Err(CoreError::ContextMenusInvalidPayload);
        };
        if short_label.trim().is_empty()
            || short_label.len() > MAX_CONTEXT_MENU_SHORT_LABEL_BYTES
            || contains_unsafe_ui_text(short_label)
        {
            return Err(CoreError::ContextMenusInvalidPayload);
        }
    }
    let label_str = match node.get("label") {
        None => None,
        Some(SettingsValue::String(text))
            if !text.trim().is_empty()
                && text.len() <= MAX_CONTEXT_MENU_LABEL_BYTES
                && !contains_unsafe_ui_text(text) =>
        {
            Some(text.as_str())
        }
        Some(_) => return Err(CoreError::ContextMenusInvalidPayload),
    };
    match kind.as_str() {
        "action" => {
            let Some(SettingsValue::String(action_id)) = node.get("actionId") else {
                return Err(CoreError::ContextMenusInvalidPayload);
            };
            if !is_valid_action_id(action_id) || node.contains_key("children") {
                return Err(CoreError::ContextMenusInvalidPayload);
            }
            Ok(())
        }
        "context_slot" => {
            if node.contains_key("actionId") || node.contains_key("children") {
                return Err(CoreError::ContextMenusInvalidPayload);
            }
            Ok(())
        }
        "submenu" => {
            if label_str.is_none() || node.contains_key("actionId") {
                return Err(CoreError::ContextMenusInvalidPayload);
            }
            if let Some(children) = node.get("children") {
                validate_context_menu_items(children, depth + 1, seen_ids, total_nodes)?;
            }
            Ok(())
        }
        _ => Err(CoreError::ContextMenusInvalidPayload),
    }
}

/// Validates a `global:file-handling` or `global:link-handling` override entry.
fn validate_handler_entry(domain: &str, key: &str, value: &SettingsValue) -> Result<(), CoreError> {
    if domain == "link-handling" && !matches!(key, "url" | "local_path") {
        return Err(CoreError::UnsupportedLinkHandlerTarget);
    }
    match value {
        SettingsValue::String(raw) => {
            let trimmed = raw.trim();
            if trimmed == "external" || trimmed == "none" {
                return Ok(());
            }
            if let Some(plugin_id) = trimmed.strip_prefix("plugin:") {
                if is_valid_plugin_scope_name(plugin_id) {
                    return Ok(());
                }
            }
            Err(CoreError::ConfigInvalidValue { line: 1 })
        }
        SettingsValue::Record(map) => {
            if map
                .keys()
                .any(|field| field != "action" && field != "plugin_id")
            {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
            let Some(SettingsValue::String(action)) = map.get("action") else {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            };
            match action.as_str() {
                "external" | "none" if !map.contains_key("plugin_id") => Ok(()),
                "plugin" => match map.get("plugin_id") {
                    Some(SettingsValue::String(id)) if is_valid_plugin_scope_name(id) => Ok(()),
                    _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
                },
                _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
            }
        }
        _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
    }
}

/// Validates a `global:plugins.policies` record containing per-plugin trust/enablement records.
fn validate_plugin_policies_record(value: &SettingsValue) -> Result<(), CoreError> {
    let SettingsValue::Record(policies) = value else {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    };
    for (plugin_id, entry_val) in policies {
        if !is_valid_plugin_scope_name(plugin_id) {
            return Err(CoreError::ConfigInvalidKey);
        }
        let SettingsValue::Record(fields) = entry_val else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        for (field_name, field_val) in fields {
            match field_name.as_str() {
                "enabled" | "wasm_approved" => {
                    if !matches!(field_val, SettingsValue::Bool(_)) {
                        return Err(CoreError::ConfigInvalidValue { line: 1 });
                    }
                }
                "permissions_sha256" | "wasm_sha256" => {
                    let SettingsValue::String(hex) = field_val else {
                        return Err(CoreError::ConfigInvalidValue { line: 1 });
                    };
                    if !is_valid_sha256_hex(hex) {
                        return Err(CoreError::ConfigInvalidValue { line: 1 });
                    }
                }
                "permissions_approved_at" | "wasm_approved_at" => {
                    let SettingsValue::String(timestamp) = field_val else {
                        return Err(CoreError::ConfigInvalidValue { line: 1 });
                    };
                    if NomUtcTimestamp::parse_strict(timestamp).is_none() {
                        return Err(CoreError::ConfigInvalidValue { line: 1 });
                    }
                }
                "approved_permissions" => {
                    let SettingsValue::StringList(perms) = field_val else {
                        return Err(CoreError::ConfigInvalidValue { line: 1 });
                    };
                    if perms.iter().any(|item| item.trim().is_empty()) {
                        return Err(CoreError::ConfigInvalidValue { line: 1 });
                    }
                }
                _ => return Err(CoreError::ConfigInvalidKey),
            }
        }
    }
    Ok(())
}

/// Validates a `global:vaults.entries` list of `{ id, name, path }` vault records.
fn validate_vault_entries_value(value: &SettingsValue) -> Result<(), CoreError> {
    let items: &[SettingsValue] = match value {
        SettingsValue::Array(list) => list.as_slice(),
        SettingsValue::StringList(list) if list.is_empty() => &[],
        _ => return Err(CoreError::ConfigInvalidValue { line: 1 }),
    };
    if items.len() > MAX_KNOWN_VAULTS {
        return Err(CoreError::VaultLimitExceeded {
            max_vaults: MAX_KNOWN_VAULTS,
        });
    }
    let mut seen_ids = BTreeSet::new();
    for entry in items {
        let SettingsValue::Record(fields) = entry else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        if fields
            .keys()
            .any(|key| !matches!(key.as_str(), "id" | "name" | "path"))
        {
            return Err(CoreError::ConfigInvalidKey);
        }
        let Some(SettingsValue::String(id)) = fields.get("id") else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        if !is_valid_entity_id(id) || !seen_ids.insert(id.as_str()) {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        }
        let Some(SettingsValue::String(path)) = fields.get("path") else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        if path.trim().is_empty() || VaultPath::parse(path).is_err() {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        }
        if let Some(name_val) = fields.get("name") {
            if !matches!(name_val, SettingsValue::String(_)) {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
        }
    }
    Ok(())
}

/// Returns `true` when `raw` is a canonical 64-character lowercase hexadecimal SHA-256 digest.
#[must_use]
pub(crate) fn is_valid_sha256_hex(raw: &str) -> bool {
    raw.len() == 64
        && raw
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Validates a unique bounded `app.ribbon_order` list.
#[must_use]
fn validate_ribbon_order_list(items: &[String]) -> bool {
    if items.len() > MAX_SETTINGS_LIST_ITEMS {
        return false;
    }
    let mut seen = BTreeSet::new();
    items
        .iter()
        .all(|item| is_valid_ribbon_order_entry(item) && seen.insert(item.as_str()))
}
