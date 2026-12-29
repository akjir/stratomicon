// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure `STRAT-CONFIG 0.8.0` header, scope, tier-matrix, identifier, Core field, and bound validators.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::model::is_forbidden_nom_scalar;
use stratomicon_library::nom_base::{ArgumentToken, BlockMember, BlockNode, FieldNode, FileNode};
use stratomicon_library::{
    is_valid_config_section_suffix, is_valid_entity_id, is_valid_path_exclusion_pattern,
    MAX_PATH_EXCLUSION_PATTERNS,
};

use crate::error::CoreError;
use crate::history::{
    MAX_HISTORY_AGE_DAYS, MAX_HISTORY_ENTRIES_PER_DOCUMENT, MAX_HISTORY_TOTAL_BYTES,
    MIN_HISTORY_AGE_DAYS, MIN_HISTORY_ENTRIES_PER_DOCUMENT, MIN_HISTORY_TOTAL_BYTES,
};
use crate::sync::webdav_config::{
    normalize_webdav_base_path, validate_webdav_url, validate_webdav_username,
    MAX_WEBDAV_SYNC_INTERVAL_SECONDS, MIN_WEBDAV_SYNC_INTERVAL_SECONDS,
};
use crate::thumbnails::{
    MAX_THUMBNAIL_CACHE_MAX_MB, MAX_THUMBNAIL_MAX_SOURCE_MB, MIN_THUMBNAIL_CACHE_MAX_MB,
    MIN_THUMBNAIL_MAX_SOURCE_MB,
};

use super::types::{
    ConfigScope, ConfigTier, ConfigValue, MAX_CONFIG_LIST_ITEMS, MAX_CONFIG_SCOPES,
    MAX_CONFIG_STRING_BYTES, MAX_EDITOR_TAB_WIDTH, MIN_EDITOR_TAB_WIDTH,
};

/// Canonical `STRAT-CONFIG` entity schema version (`STRAT-CONFIG-004`).
pub(super) const CONFIG_SPEC_VERSION: &str = "0.8.0";

/// Maximum Top-Level `<plugin_id>::*` blocks owned by one plugin per config file (`STRAT-CONFIG-012`).
pub(super) const MAX_BLOCKS_PER_PLUGIN: usize = 8;

/// Maximum combined canonical UTF-8 bytes owned by one External plugin per tier file (`STRAT-CONFIG-012`).
pub(super) const MAX_PLUGIN_CONFIG_BYTES: usize = 16_384;

/// Forbidden ASCII case-insensitive key substrings inside `config.nom` `sync` (`P-SECRET-HYGIENE`).
const FORBIDDEN_SYNC_SECRET_KEYS: [&str; 10] = [
    "api_key",
    "apikey",
    "authorization",
    "bearer",
    "credential",
    "passwd",
    "password",
    "private_key",
    "secret",
    "token",
];

/// Maximum total Block nodes (Top-Level plus Nested Sub-Blocks) in one config file (`STRAT-CONFIG-012`).
const MAX_CONFIG_BLOCKS_TOTAL: usize = 1_024;

/// Maximum `deleted` tombstones permitted inside one config file (`STRAT-CONFIG-012`).
const MAX_CONFIG_DELETED_RECORDS: usize = 256;

/// Maximum open-brace nesting depth inside a `STRAT-CONFIG 0.8.0` file (`STRAT-CONFIG-012`).
const MAX_CONFIG_DEPTH: usize = 6;

/// Maximum direct statements (Fields plus Sub-Blocks) inside one config block (`STRAT-CONFIG-012`).
const MAX_CONFIG_STMTS_PER_BLOCK: usize = 128;

/// Maximum UTF-8 byte length of one canonical `app.ribbon_order` entry (`STRAT-CONFIG-008`).
const MAX_RIBBON_ORDER_ENTRY_BYTES: usize = 192;

/// Maximum UTF-8 byte length of the `<item_id>` suffix inside an `app.ribbon_order` entry.
const MAX_RIBBON_ORDER_ITEM_ID_BYTES: usize = 128;

/// Maximum total Nested Sub-Blocks inside one Top-Level Scope Block (`STRAT-CONFIG-012`).
const MAX_SUB_BLOCKS_PER_SCOPE: usize = 128;

/// Maximum `sync.tombstone_retention_days` value (`NOM-SYNC-007`).
const MAX_TOMBSTONE_RETENTION_DAYS: i64 = 3_650;

/// Minimum `sync.tombstone_retention_days` value (`NOM-SYNC-007`).
const MIN_TOMBSTONE_RETENTION_DAYS: i64 = 1;

/// Accumulated header fields parsed from the root `config` entity before final verification.
#[derive(Default)]
struct ParsedConfigHeaders {
    has_spec: bool,
    tier: Option<ConfigTier>,
    vault_id: Option<String>,
}

/// Maps a `<scope_directive>` back into [`ConfigScope`] (primary `<plugin_id>::config` -> `Plugin`).
pub(super) fn directive_to_scope(directive: &str) -> Option<ConfigScope> {
    if let Some((plugin_id, section)) = directive.split_once("::") {
        if section == "config" && is_valid_plugin_namespace(plugin_id) {
            return Some(ConfigScope::Plugin(plugin_id.to_owned()));
        }
        return None;
    }
    if is_valid_core_module_name(directive) {
        Some(ConfigScope::Module(directive.to_owned()))
    } else {
        None
    }
}

/// Rejects writes of `device_only` or `local_only` directives to disallowed tiers (`STRAT-CONFIG-007`).
pub(super) fn ensure_tier_allows_directive(
    tier: ConfigTier,
    directive: &str,
) -> Result<(), CoreError> {
    if is_tier_allowed_for_directive(tier, directive) {
        Ok(())
    } else {
        Err(CoreError::ConfigScopeForbidden)
    }
}

/// Rejects writes of `device_only` or `local_only` options to disallowed tiers (`STRAT-CONFIG-007`).
pub(super) fn ensure_tier_allows_option(
    tier: ConfigTier,
    directive: &str,
    key: &str,
) -> Result<(), CoreError> {
    if is_tier_allowed_for_option(tier, directive, key) {
        Ok(())
    } else {
        Err(CoreError::ConfigScopeForbidden)
    }
}

/// Evaluates the `STRAT-CONFIG-007` tier policy matrix for one `<scope_directive>`.
pub(super) fn is_tier_allowed_for_directive(tier: ConfigTier, directive: &str) -> bool {
    match directive {
        "file-handling" | "link-handling" | "logging" | "server" | "thumbnails" | "vaults" => {
            tier == ConfigTier::Device
        }
        "app" | "history" | "plugins" => {
            matches!(tier, ConfigTier::Device | ConfigTier::VaultLocal)
        }
        _ => true,
    }
}

/// Evaluates the `STRAT-CONFIG-007` field-level tier policy for `(directive, key)`.
pub(super) fn is_tier_allowed_for_option(tier: ConfigTier, directive: &str, key: &str) -> bool {
    match (directive, key) {
        ("app", "restore_workspace_state" | "vault_watch_enabled") => {
            matches!(tier, ConfigTier::Device | ConfigTier::VaultLocal)
        }
        ("app", _) | ("plugins", "wasm_enabled") => tier == ConfigTier::Device,
        ("sync", sync_key) if sync_key.starts_with("webdav_") => {
            matches!(tier, ConfigTier::Device | ConfigTier::VaultLocal)
        }
        _ => is_tier_allowed_for_directive(tier, directive),
    }
}

/// Returns `true` when `key` looks like a credential or secret forbidden inside `config.nom` `sync`.
#[must_use]
pub(super) fn is_forbidden_sync_secret_key(key: &str) -> bool {
    let key_bytes = key.as_bytes();
    FORBIDDEN_SYNC_SECRET_KEYS.iter().any(|forbidden| {
        key_bytes
            .windows(forbidden.len())
            .any(|window| window.eq_ignore_ascii_case(forbidden.as_bytes()))
    })
}

/// Validates a `STRAT-CONFIG 0.8.0` option key (`[a-z][a-z0-9_-]{0,63}`).
#[must_use]
pub(super) fn is_valid_config_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes.iter().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-' || *byte == b'_'
    })
}

/// Returns true when `name` is a valid Core module directive (`[a-z][a-z0-9-]{0,31}`, zero `_`).
#[must_use]
pub(super) fn is_valid_core_module_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return false;
    }
    if matches!(name, "NOM" | "deleted" | "ruleset" | "config") {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
}

/// Validates a `file-handling` extension key (`[a-z0-9][a-z0-9_-]{0,31}` per `STRAT-CONFIG-008`).
#[must_use]
pub(super) fn is_valid_file_handling_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    if bytes.is_empty() || bytes.len() > 32 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() && !bytes[0].is_ascii_digit() {
        return false;
    }
    bytes.iter().all(|byte| {
        byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-' || *byte == b'_'
    })
}

/// Validates a `link-handling` target key (`url` or `local_path`).
#[must_use]
pub(super) fn is_valid_link_handling_key(key: &str) -> bool {
    matches!(key, "local_path" | "url")
}

/// Validates a `STRAT-CONFIG` `app.radial_menu_trigger` pointer or keyboard chord token.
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
            "ctrl" if !has_ctrl => {
                has_ctrl = true;
            }
            "alt" if !has_alt => {
                has_alt = true;
            }
            "shift" if !has_shift => {
                has_shift = true;
            }
            _ => return false,
        }
    }
    false
}

/// Validates the terminal key token of a keyboard `app.radial_menu_trigger` chord.
/// Non-function keys require `ctrl` or `alt` so lone `shift+<key>` cannot hijack text typing.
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

/// Validates an option key under `directive`, allowing numeric-leading extensions in `file-handling`,
/// target kinds in `link-handling`, and forbidding credential keys inside `sync`.
#[must_use]
pub(super) fn is_valid_option_key_for_directive(directive: &str, key: &str) -> bool {
    if directive == "file-handling" {
        is_valid_file_handling_key(key)
    } else if directive == "link-handling" {
        is_valid_link_handling_key(key)
    } else if !is_valid_config_key(key) {
        false
    } else {
        directive != "sync" || !is_forbidden_sync_secret_key(key)
    }
}

/// Returns true when `plugin_id` is a valid plugin namespace identifier (`[a-z][a-z0-9-]{0,31}`, `!= "core"`).
#[must_use]
pub(super) fn is_valid_plugin_namespace(plugin_id: &str) -> bool {
    plugin_id != "core" && is_valid_core_module_name(plugin_id)
}

/// Returns true when `entry` is a valid canonical `app.ribbon_order` key (`window:<plugin_id>:<type_id>` or `action:<plugin_id>:<action_id>`).
#[must_use]
pub(super) fn is_valid_ribbon_order_entry(entry: &str) -> bool {
    ribbon_order_entry_plugin_id(entry).is_some()
}

/// Parses required `config_spec 0.8.0`, required `tier`, and optional `vault_id` direct Entity Fields.
pub(super) fn parse_config_entity_headers(
    fields: &[FieldNode],
) -> Result<(ConfigTier, Option<String>), CoreError> {
    let mut headers = ParsedConfigHeaders::default();
    for field in fields {
        apply_config_header_field(field, &mut headers)?;
    }

    if !headers.has_spec {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    let resolved_tier = headers
        .tier
        .ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
    Ok((resolved_tier, headers.vault_id))
}

/// Parses a `NOM Base 1.0.0` [`FieldNode`] into a typed [`ConfigValue`].
pub(super) fn parse_field_to_config_value(field: &FieldNode) -> Option<ConfigValue> {
    if field.arguments.len() > 1 {
        let mut items = Vec::with_capacity(field.arguments.len());
        for token in &field.arguments {
            items.push(token.as_str().to_owned());
        }
        return Some(ConfigValue::StringList(items));
    }
    let first = field.arguments.first()?;
    match first {
        ArgumentToken::QuotedString(text) => Some(ConfigValue::String(text.clone())),
        ArgumentToken::BareWord(raw) => {
            if raw == "true" {
                Some(ConfigValue::Bool(true))
            } else if raw == "false" {
                Some(ConfigValue::Bool(false))
            } else if let Ok(number) = raw.parse::<i64>() {
                Some(ConfigValue::Integer(number))
            } else {
                Some(ConfigValue::String(raw.clone()))
            }
        }
    }
}

/// Extracts the owning plugin namespace from a validated `app.ribbon_order` entry
/// (`window:<plugin_id>:<type_id>` or `action:<plugin_id>:<action_id>`).
#[must_use]
pub(super) fn ribbon_order_entry_plugin_id(entry: &str) -> Option<&str> {
    if entry.is_empty() || entry.len() > MAX_RIBBON_ORDER_ENTRY_BYTES {
        return None;
    }
    if entry
        .chars()
        .any(|ch| ch.is_ascii_control() || is_forbidden_nom_scalar(ch))
    {
        return None;
    }
    let (kind, rest) = entry.split_once(':')?;
    if !matches!(kind, "window" | "action") {
        return None;
    }
    let (plugin_id, item_id) = rest.split_once(':')?;
    if !is_valid_plugin_namespace(plugin_id) {
        return None;
    }
    let trimmed_item = item_id.trim();
    if trimmed_item.is_empty()
        || trimmed_item.len() != item_id.len()
        || item_id.len() > MAX_RIBBON_ORDER_ITEM_ID_BYTES
    {
        return None;
    }
    Some(plugin_id)
}

/// Converts a [`ConfigScope`] into its canonical `STRAT-CONFIG 0.8.0` `<scope_directive>`.
pub(super) fn scope_to_directive(scope: &ConfigScope) -> Result<String, CoreError> {
    scope.validate()?;
    match scope {
        ConfigScope::Module(name) => {
            let normalized = if name == "file_handling" {
                "file-handling"
            } else {
                name.as_str()
            };
            if !is_valid_core_module_name(normalized) {
                return Err(CoreError::ConfigInvalidScope);
            }
            Ok(normalized.to_owned())
        }
        ConfigScope::Plugin(plugin_id) => {
            if !is_valid_plugin_namespace(plugin_id) {
                return Err(CoreError::ConfigInvalidScope);
            }
            Ok(format!("{plugin_id}::config"))
        }
    }
}

/// Splits `"external"`, `"none"`, or `"plugin:<id>"` into `(action, optional plugin_id)`.
pub(super) fn split_file_handler_value(raw: &str) -> Result<(&str, Option<&str>), CoreError> {
    let trimmed = raw.trim();
    if trimmed == "external" {
        return Ok(("external", None));
    }
    if trimmed == "none" {
        return Ok(("none", None));
    }
    if let Some(plugin_id) = trimmed.strip_prefix("plugin:") {
        if is_valid_plugin_namespace(plugin_id) {
            return Ok(("plugin", Some(plugin_id)));
        }
    }
    Err(CoreError::ConfigInvalidValue { line: 1 })
}

/// Enforces all `STRAT-CONFIG-012` file, scope, depth, block, statement, and string bounds.
pub(super) fn validate_config_bounds(file_node: &FileNode) -> Result<(), CoreError> {
    if file_node.deleted.len() > MAX_CONFIG_DELETED_RECORDS {
        return Err(CoreError::ConfigValueTooLarge {
            length: file_node.deleted.len(),
            max_length: MAX_CONFIG_DELETED_RECORDS,
        });
    }
    if file_node.entity.fields.len() > MAX_CONFIG_STMTS_PER_BLOCK {
        return Err(CoreError::ConfigMaxOptionsExceeded {
            max_options: MAX_CONFIG_STMTS_PER_BLOCK,
        });
    }
    for field in &file_node.entity.fields {
        validate_config_field_bounds(field)?;
    }
    if file_node.entity.blocks.len() > MAX_CONFIG_SCOPES {
        return Err(CoreError::ConfigMaxScopesExceeded {
            max_scopes: MAX_CONFIG_SCOPES,
        });
    }

    let mut total_blocks: usize = 0;
    for block in &file_node.entity.blocks {
        let mut scope_sub_blocks: usize = 0;
        validate_config_block_bounds(block, 2, &mut total_blocks, &mut scope_sub_blocks)?;
    }
    Ok(())
}

/// Validates every Top-Level Scope Block's directive partition and optional duplicate rejection.
pub(super) fn validate_config_scopes(
    blocks: &[BlockNode],
    reject_duplicate_scopes: bool,
) -> Result<(), CoreError> {
    let mut seen_directives = BTreeSet::new();
    let mut plugin_block_counts: BTreeMap<&str, usize> = BTreeMap::new();

    for block in blocks {
        validate_single_scope_block(
            block,
            &mut seen_directives,
            &mut plugin_block_counts,
            reject_duplicate_scopes,
        )?;
    }
    Ok(())
}

/// Validates one option key and Core domain invariants on write (`STRAT-CONFIG-008`).
pub(super) fn validate_option_entry(
    scope: &ConfigScope,
    key: &str,
    value: &ConfigValue,
) -> Result<(), CoreError> {
    let directive = scope_to_directive(scope)?;
    if !is_valid_option_key_for_directive(&directive, key) {
        return Err(CoreError::ConfigInvalidKey);
    }
    value.validate()?;
    let ConfigScope::Module(_) = scope else {
        return Ok(());
    };
    validate_core_option_value(&directive, key, value)
}

/// Extracts the single `BareWord` token from a field or rejects invalid shapes.
pub(super) fn expect_single_bare_word(field: &FieldNode) -> Result<&str, CoreError> {
    let [ArgumentToken::BareWord(token)] = field.arguments.as_slice() else {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    };
    Ok(token.as_str())
}

/// Enforces built-in Core section field constraints (`STRAT-CONFIG-008`).
pub(super) fn validate_core_option_value(
    module_name: &str,
    key: &str,
    value: &ConfigValue,
) -> Result<(), CoreError> {
    let normalized = if module_name == "file_handling" {
        "file-handling"
    } else {
        module_name
    };
    let min_tab = i64::try_from(MIN_EDITOR_TAB_WIDTH).unwrap_or(1);
    let max_tab = i64::try_from(MAX_EDITOR_TAB_WIDTH).unwrap_or(8);

    match (normalized, key) {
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
            ConfigValue::Bool(_) => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("history", "max_entries_per_document") => {
            let min_val = i64::try_from(MIN_HISTORY_ENTRIES_PER_DOCUMENT).unwrap_or(1);
            let max_val = i64::try_from(MAX_HISTORY_ENTRIES_PER_DOCUMENT).unwrap_or(1_000);
            match value {
                ConfigValue::Integer(count) if (min_val..=max_val).contains(count) => Ok(()),
                _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
            }
        }
        ("history", "max_age_days") => {
            let min_val = i64::from(MIN_HISTORY_AGE_DAYS);
            let max_val = i64::from(MAX_HISTORY_AGE_DAYS);
            match value {
                ConfigValue::Integer(days) if (min_val..=max_val).contains(days) => Ok(()),
                _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
            }
        }
        ("history", "max_total_bytes") => {
            let min_val = i64::try_from(MIN_HISTORY_TOTAL_BYTES).unwrap_or(1);
            let max_val = i64::try_from(MAX_HISTORY_TOTAL_BYTES).unwrap_or(i64::MAX);
            match value {
                ConfigValue::Integer(bytes) if (min_val..=max_val).contains(bytes) => Ok(()),
                _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
            }
        }
        ("core" | "history", "excluded_paths") => match value {
            ConfigValue::String(single) if is_valid_path_exclusion_pattern(single) => Ok(()),
            ConfigValue::StringList(items)
                if items.len() <= MAX_PATH_EXCLUSION_PATTERNS
                    && items
                        .iter()
                        .all(|item| is_valid_path_exclusion_pattern(item)) =>
            {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("app", "context_menu_mode") => match value {
            ConfigValue::String(mode)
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
            ConfigValue::String(trigger) if is_valid_radial_menu_trigger(trigger) => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("app", "reduced_motion") => match value {
            ConfigValue::String(mode)
                if matches!(mode.as_str(), "system" | "reduce" | "no-preference") =>
            {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("app", "ribbon_order") => match value {
            ConfigValue::String(single) if is_valid_ribbon_order_entry(single) => Ok(()),
            ConfigValue::StringList(items) if validate_ribbon_order_list(items) => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("app", "window_frame") => match value {
            ConfigValue::String(mode) if matches!(mode.as_str(), "custom" | "native") => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("app", "window_header_mode") => match value {
            ConfigValue::String(mode) if matches!(mode.as_str(), "auto" | "pinned") => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("editor", "tab_width") => match value {
            ConfigValue::Integer(width) if (min_tab..=max_tab).contains(width) => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("file-handling" | "link-handling", _) => match value {
            ConfigValue::String(raw) => {
                let _ = split_file_handler_value(raw)?;
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("global", "language") => match value {
            ConfigValue::String(language) if is_valid_language_tag(language) => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("global", "theme") => match value {
            ConfigValue::String(theme) if matches!(theme.as_str(), "dark" | "light" | "system") => {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("logging", "level") => match value {
            ConfigValue::String(level)
                if matches!(level.as_str(), "debug" | "info" | "warn" | "error") =>
            {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("plugins", "approved_external_wasm" | "disabled")
        | ("vaults", "active_id" | "vault_ids") => Err(CoreError::ConfigInvalidKey),
        ("server", "bind_address") => match value {
            ConfigValue::String(address) if is_valid_loopback_bind_address(address) => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("sync", "tombstone_retention_days") => match value {
            ConfigValue::Integer(days)
                if (MIN_TOMBSTONE_RETENTION_DAYS..=MAX_TOMBSTONE_RETENTION_DAYS).contains(days) =>
            {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("sync", "webdav_sync_mode") => match value {
            ConfigValue::String(mode) if matches!(mode.as_str(), "manual" | "interval") => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("sync", "webdav_sync_interval_seconds") => {
            let min_val = i64::try_from(MIN_WEBDAV_SYNC_INTERVAL_SECONDS).unwrap_or(30);
            let max_val = i64::try_from(MAX_WEBDAV_SYNC_INTERVAL_SECONDS).unwrap_or(86_400);
            match value {
                ConfigValue::Integer(seconds) if (min_val..=max_val).contains(seconds) => Ok(()),
                _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
            }
        }
        ("sync", "webdav_base_path") => match value {
            ConfigValue::String(raw)
                if raw.trim().is_empty() || normalize_webdav_base_path(raw).is_ok() =>
            {
                Ok(())
            }
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("sync", "webdav_username") => match value {
            ConfigValue::String(raw) => {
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
        ("sync", "webdav_url") => match value {
            ConfigValue::String(raw) => {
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
        ("sync", sync_key) if is_forbidden_sync_secret_key(sync_key) => {
            Err(CoreError::ConfigInvalidKey)
        }
        ("thumbnails", "max_cache_mb") => {
            let min_mb = i64::try_from(MIN_THUMBNAIL_CACHE_MAX_MB).unwrap_or(8);
            let max_mb = i64::try_from(MAX_THUMBNAIL_CACHE_MAX_MB).unwrap_or(2048);
            match value {
                ConfigValue::Integer(megabytes) if (min_mb..=max_mb).contains(megabytes) => Ok(()),
                _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
            }
        }
        ("thumbnails", "max_source_file_mb") => {
            let min_mb = i64::try_from(MIN_THUMBNAIL_MAX_SOURCE_MB).unwrap_or(1);
            let max_mb = i64::try_from(MAX_THUMBNAIL_MAX_SOURCE_MB).unwrap_or(512);
            match value {
                ConfigValue::Integer(megabytes) if (min_mb..=max_mb).contains(megabytes) => Ok(()),
                _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
            }
        }
        _ => Ok(()),
    }
}

/// Validates and records one direct `config` entity header field into `headers`.
fn apply_config_header_field(
    field: &FieldNode,
    headers: &mut ParsedConfigHeaders,
) -> Result<(), CoreError> {
    match field.name.as_str() {
        "config_spec" => {
            let version = expect_single_bare_word(field)?;
            if headers.has_spec || version != CONFIG_SPEC_VERSION {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
            headers.has_spec = true;
        }
        "tier" => {
            let raw = expect_single_bare_word(field)?;
            if headers.tier.is_some() {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
            let parsed_tier =
                ConfigTier::from_token(raw).ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
            headers.tier = Some(parsed_tier);
        }
        "vault_id" => {
            let raw = expect_single_bare_word(field)?;
            if headers.vault_id.is_some() || !is_valid_entity_id(raw) {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
            headers.vault_id = Some(raw.to_owned());
        }
        _ => {}
    }
    Ok(())
}

/// Validates a BCP-47-like ASCII language tag (`2..=35` chars, letter start, alnum end).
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

/// Validates a loopback socket address (`127.0.0.1:<port>`, `[::1]:<port>`, or `localhost:<port>`)
/// with non-zero port in `1..=65535`.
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

/// Returns true when `section` is a valid plugin config section suffix (`[a-z][a-z0-9-]{0,29}`).
#[must_use]
fn is_valid_plugin_section_suffix(section: &str) -> bool {
    is_valid_config_section_suffix(section)
}

/// Recursively enforces depth, statement count, sub-block count, and string byte bounds inside a block.
fn validate_config_block_bounds(
    block: &BlockNode,
    body_depth: usize,
    total_blocks: &mut usize,
    scope_sub_blocks: &mut usize,
) -> Result<(), CoreError> {
    if body_depth > MAX_CONFIG_DEPTH {
        return Err(CoreError::ConfigValueTooLarge {
            length: body_depth,
            max_length: MAX_CONFIG_DEPTH,
        });
    }
    *total_blocks += 1;
    if *total_blocks > MAX_CONFIG_BLOCKS_TOTAL {
        return Err(CoreError::ConfigMaxScopesExceeded {
            max_scopes: MAX_CONFIG_BLOCKS_TOTAL,
        });
    }
    if block.children.len() > MAX_CONFIG_STMTS_PER_BLOCK {
        return Err(CoreError::ConfigMaxOptionsExceeded {
            max_options: MAX_CONFIG_STMTS_PER_BLOCK,
        });
    }

    for member in &block.children {
        validate_config_block_member(member, body_depth, total_blocks, scope_sub_blocks)?;
    }
    Ok(())
}

/// Validates bounds on one direct field or nested sub-block member inside a config block.
fn validate_config_block_member(
    member: &BlockMember,
    body_depth: usize,
    total_blocks: &mut usize,
    scope_sub_blocks: &mut usize,
) -> Result<(), CoreError> {
    match member {
        BlockMember::Field(field) => validate_config_field_bounds(field),
        BlockMember::SubBlock(sub_block) => {
            *scope_sub_blocks += 1;
            if *scope_sub_blocks > MAX_SUB_BLOCKS_PER_SCOPE {
                return Err(CoreError::ConfigMaxOptionsExceeded {
                    max_options: MAX_SUB_BLOCKS_PER_SCOPE,
                });
            }
            validate_config_block_bounds(sub_block, body_depth + 1, total_blocks, scope_sub_blocks)
        }
    }
}

/// Validates list cardinality and decoded UTF-8 argument byte cap on one config Field.
fn validate_config_field_bounds(field: &FieldNode) -> Result<(), CoreError> {
    if field.arguments.len() > MAX_CONFIG_LIST_ITEMS {
        return Err(CoreError::ConfigValueTooLarge {
            length: field.arguments.len(),
            max_length: MAX_CONFIG_LIST_ITEMS,
        });
    }
    for argument in &field.arguments {
        let byte_length = argument.as_str().len();
        if byte_length > MAX_CONFIG_STRING_BYTES {
            return Err(CoreError::ConfigValueTooLarge {
                length: byte_length,
                max_length: MAX_CONFIG_STRING_BYTES,
            });
        }
    }
    Ok(())
}

/// Validates uniqueness, cardinality, and entry syntax for an `app.ribbon_order` list.
fn validate_ribbon_order_list(items: &[String]) -> bool {
    if items.len() > MAX_CONFIG_LIST_ITEMS {
        return false;
    }
    let mut seen = BTreeSet::new();
    for item in items {
        if !is_valid_ribbon_order_entry(item) || !seen.insert(item.as_str()) {
            return false;
        }
    }
    true
}

/// Validates one Top-Level Scope Block directive, duplicate constraint, and per-plugin block cap.
fn validate_single_scope_block<'a>(
    block: &'a BlockNode,
    seen_directives: &mut BTreeSet<&'a str>,
    plugin_block_counts: &mut BTreeMap<&'a str, usize>,
    reject_duplicate_scopes: bool,
) -> Result<(), CoreError> {
    if reject_duplicate_scopes && !seen_directives.insert(block.directive.as_str()) {
        return Err(CoreError::ConfigInvalidScope);
    }
    let Some((plugin_id, section)) = block.directive.split_once("::") else {
        if !is_valid_core_module_name(&block.directive) {
            return Err(CoreError::ConfigInvalidScope);
        }
        return Ok(());
    };
    if !is_valid_plugin_namespace(plugin_id) || !is_valid_plugin_section_suffix(section) {
        return Err(CoreError::ConfigInvalidScope);
    }
    let count = plugin_block_counts.entry(plugin_id).or_insert(0);
    *count += 1;
    if *count > MAX_BLOCKS_PER_PLUGIN {
        return Err(CoreError::ConfigMaxScopesExceeded {
            max_scopes: MAX_BLOCKS_PER_PLUGIN,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use stratomicon_library::nom_base::{EntityNode, NOM_BASE_VERSION};
    use stratomicon_library::NomUtcTimestamp;

    use super::*;

    fn build_test_config_file(fields: Vec<FieldNode>) -> FileNode {
        FileNode {
            deleted: Vec::new(),
            entity: EntityNode {
                attributes: BTreeMap::new(),
                blocks: Vec::new(),
                directive: "config".to_owned(),
                fields,
                id: "0123456789".to_owned(),
                modified: NomUtcTimestamp::parse_strict("2026-01-01T00:00:00Z")
                    .expect("valid timestamp"),
                span: None,
            },
            nom_version: NOM_BASE_VERSION.to_owned(),
        }
    }

    #[test]
    fn global_theme_accepts_dark_light_system_and_rejects_invalid_values() {
        let global_scope = ConfigScope::module("global").expect("global scope");
        for valid_theme in ["dark", "light", "system"] {
            assert!(
                validate_option_entry(
                    &global_scope,
                    "theme",
                    &ConfigValue::String(valid_theme.to_owned()),
                )
                .is_ok(),
                "global.theme must accept {valid_theme}"
            );
        }

        for invalid_theme in ["auto", "DARK", "System", "", "sepia"] {
            assert!(
                matches!(
                    validate_option_entry(
                        &global_scope,
                        "theme",
                        &ConfigValue::String(invalid_theme.to_owned()),
                    ),
                    Err(CoreError::ConfigInvalidValue { .. })
                ),
                "global.theme must reject invalid string {invalid_theme:?}"
            );
        }
        assert!(matches!(
            validate_option_entry(&global_scope, "theme", &ConfigValue::Bool(true)),
            Err(CoreError::ConfigInvalidValue { .. })
        ));
        assert!(matches!(
            validate_option_entry(&global_scope, "theme", &ConfigValue::Integer(0)),
            Err(CoreError::ConfigInvalidValue { .. })
        ));
    }

    #[test]
    fn app_reduced_motion_validates_enum_values_and_rejects_invalid_values() {
        let app_scope = ConfigScope::module("app").expect("app scope");

        for valid_motion in ["system", "reduce", "no-preference"] {
            assert!(
                validate_option_entry(
                    &app_scope,
                    "reduced_motion",
                    &ConfigValue::String(valid_motion.to_owned()),
                )
                .is_ok(),
                "app.reduced_motion must accept {valid_motion}"
            );
        }
        for invalid_motion in ["off", "reduced", "no_preference", "SYSTEM", ""] {
            assert!(
                matches!(
                    validate_option_entry(
                        &app_scope,
                        "reduced_motion",
                        &ConfigValue::String(invalid_motion.to_owned()),
                    ),
                    Err(CoreError::ConfigInvalidValue { .. })
                ),
                "app.reduced_motion must reject invalid string {invalid_motion:?}"
            );
        }
        assert!(matches!(
            validate_option_entry(&app_scope, "reduced_motion", &ConfigValue::Integer(1)),
            Err(CoreError::ConfigInvalidValue { .. })
        ));
    }

    #[test]
    fn app_device_preferences_are_enforced_as_device_only() {
        for key in [
            "context_menu_mode",
            "radial_marking_mode",
            "radial_menu_trigger",
            "reduced_motion",
            "ribbon_order",
            "window_hover_focus",
        ] {
            assert!(
                ensure_tier_allows_option(ConfigTier::Device, "app", key).is_ok(),
                "app.{key} must be allowed in Device tier"
            );
            assert!(
                matches!(
                    ensure_tier_allows_option(ConfigTier::VaultLocal, "app", key),
                    Err(CoreError::ConfigScopeForbidden)
                ),
                "app.{key} must be forbidden in VaultLocal tier"
            );
            assert!(
                matches!(
                    ensure_tier_allows_option(ConfigTier::VaultShared, "app", key),
                    Err(CoreError::ConfigScopeForbidden)
                ),
                "app.{key} must be forbidden in VaultShared tier"
            );
        }

        assert!(ensure_tier_allows_option(
            ConfigTier::VaultLocal,
            "app",
            "restore_workspace_state"
        )
        .is_ok());
        assert!(matches!(
            ensure_tier_allows_option(ConfigTier::VaultShared, "app", "restore_workspace_state"),
            Err(CoreError::ConfigScopeForbidden)
        ));
        for tier in [
            ConfigTier::Device,
            ConfigTier::VaultLocal,
            ConfigTier::VaultShared,
        ] {
            assert!(
                ensure_tier_allows_option(tier, "global", "theme").is_ok(),
                "global.theme must remain portable across all tiers"
            );
        }
    }

    #[test]
    fn validate_config_field_bounds_enforces_byte_limit_on_bare_words_and_quoted_strings() {
        let exact_bare = FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord("x".repeat(MAX_CONFIG_STRING_BYTES))],
            name: "token".to_owned(),
            span: None,
        };
        assert!(validate_config_field_bounds(&exact_bare).is_ok());

        let oversized_bare = FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord(
                "x".repeat(MAX_CONFIG_STRING_BYTES + 1),
            )],
            name: "token".to_owned(),
            span: None,
        };
        assert!(matches!(
            validate_config_field_bounds(&oversized_bare),
            Err(CoreError::ConfigValueTooLarge {
                length,
                max_length: MAX_CONFIG_STRING_BYTES,
            }) if length == MAX_CONFIG_STRING_BYTES + 1
        ));

        let oversized_quoted = FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(
                "y".repeat(MAX_CONFIG_STRING_BYTES + 1),
            )],
            name: "label".to_owned(),
            span: None,
        };
        assert!(matches!(
            validate_config_field_bounds(&oversized_quoted),
            Err(CoreError::ConfigValueTooLarge {
                length,
                max_length: MAX_CONFIG_STRING_BYTES,
            }) if length == MAX_CONFIG_STRING_BYTES + 1
        ));
    }

    #[test]
    fn validate_config_bounds_enforces_direct_entity_field_count_and_argument_limits() {
        let exact_fields: Vec<FieldNode> = (0..MAX_CONFIG_STMTS_PER_BLOCK)
            .map(|index| FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord("ok".to_owned())],
                name: format!("field_{index}"),
                span: None,
            })
            .collect();
        assert!(validate_config_bounds(&build_test_config_file(exact_fields)).is_ok());

        let too_many_fields: Vec<FieldNode> = (0..=MAX_CONFIG_STMTS_PER_BLOCK)
            .map(|index| FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord("ok".to_owned())],
                name: format!("field_{index}"),
                span: None,
            })
            .collect();
        assert!(matches!(
            validate_config_bounds(&build_test_config_file(too_many_fields)),
            Err(CoreError::ConfigMaxOptionsExceeded {
                max_options: MAX_CONFIG_STMTS_PER_BLOCK,
            })
        ));

        let oversized_entity_quoted = build_test_config_file(vec![FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(
                "z".repeat(MAX_CONFIG_STRING_BYTES + 1),
            )],
            name: "custom_header".to_owned(),
            span: None,
        }]);
        assert!(matches!(
            validate_config_bounds(&oversized_entity_quoted),
            Err(CoreError::ConfigValueTooLarge {
                length,
                max_length: MAX_CONFIG_STRING_BYTES,
            }) if length == MAX_CONFIG_STRING_BYTES + 1
        ));

        let oversized_entity_bare = build_test_config_file(vec![FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord(
                "w".repeat(MAX_CONFIG_STRING_BYTES + 1),
            )],
            name: "custom_header".to_owned(),
            span: None,
        }]);
        assert!(matches!(
            validate_config_bounds(&oversized_entity_bare),
            Err(CoreError::ConfigValueTooLarge {
                length,
                max_length: MAX_CONFIG_STRING_BYTES,
            }) if length == MAX_CONFIG_STRING_BYTES + 1
        ));

        let oversized_entity_list = build_test_config_file(vec![FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord("a".to_owned()); MAX_CONFIG_LIST_ITEMS + 1],
            name: "custom_list".to_owned(),
            span: None,
        }]);
        assert!(matches!(
            validate_config_bounds(&oversized_entity_list),
            Err(CoreError::ConfigValueTooLarge {
                length,
                max_length: MAX_CONFIG_LIST_ITEMS,
            }) if length == MAX_CONFIG_LIST_ITEMS + 1
        ));
    }

    #[test]
    fn sync_secret_key_validation_rejects_case_insensitive_secrets_and_oversized_keys() {
        for forbidden_key in [
            "password",
            "WebDav_PassWord",
            "AUTH_Passwd",
            "My_SeCrEt",
            "API_TOKEN",
            "User_Credential",
            "Authorization_Header",
            "client_API_KEY",
            "myApiKey",
            "BEARER_auth",
            "ssh_Private_Key",
        ] {
            assert!(
                is_forbidden_sync_secret_key(forbidden_key),
                "is_forbidden_sync_secret_key must match {forbidden_key:?}"
            );
        }

        for safe_key in [
            "",
            "a",
            "key",
            "webdav_url",
            "webdav_username",
            "tombstone_retention_days",
        ] {
            assert!(
                !is_forbidden_sync_secret_key(safe_key),
                "is_forbidden_sync_secret_key must allow {safe_key:?}"
            );
        }

        assert!(is_valid_option_key_for_directive("sync", "webdav_url"));
        assert!(is_valid_option_key_for_directive("file-handling", "3gp"));
        assert!(!is_valid_option_key_for_directive(
            "sync",
            "webdav_password"
        ));
        assert!(!is_valid_option_key_for_directive(
            "sync",
            "WebDav_PassWord"
        ));
        let oversized_key = "a".repeat(65);
        assert!(!is_valid_option_key_for_directive("sync", &oversized_key));
        let oversized_secret_key = format!("{}password", "a".repeat(4_096));
        assert!(!is_valid_option_key_for_directive(
            "sync",
            &oversized_secret_key
        ));
    }

    #[test]
    fn app_ribbon_order_validates_entries_uniqueness_and_bounds() {
        let app_scope = ConfigScope::module("app").expect("app scope");
        assert!(validate_option_entry(
            &app_scope,
            "ribbon_order",
            &ConfigValue::StringList(Vec::new()),
        )
        .is_ok());
        assert!(validate_option_entry(
            &app_scope,
            "ribbon_order",
            &ConfigValue::String("window:app-docs:app-docs:documents".to_owned()),
        )
        .is_ok());
        assert!(validate_option_entry(
            &app_scope,
            "ribbon_order",
            &ConfigValue::StringList(vec![
                "window:app-graph:app-graph:graph".to_owned(),
                "window:task-tracker:declarative-view:task-tracker:tasks-board".to_owned(),
                "action:mock-external:quick-capture".to_owned(),
            ]),
        )
        .is_ok());

        for invalid_entry in [
            "",
            "window:",
            "other:app-docs:app-docs:documents",
            "window:core:documents",
            "window:BadPlugin:BadPlugin:panel",
            "window:bad_plugin:panel",
            "window:app-docs:",
            "window:app-docs: leading",
            "window:app-docs:trailing ",
            "action:app-docs:line\nbreak",
            &format!("window:app-docs:{}", "x".repeat(129)),
        ] {
            assert!(
                matches!(
                    validate_option_entry(
                        &app_scope,
                        "ribbon_order",
                        &ConfigValue::StringList(vec![invalid_entry.to_owned()]),
                    ),
                    Err(CoreError::ConfigInvalidValue { .. }
                        | CoreError::ConfigControlCharacter { .. },)
                ),
                "app.ribbon_order must reject malformed entry {invalid_entry:?}"
            );
        }

        // Duplicate entries must be rejected.
        assert!(matches!(
            validate_option_entry(
                &app_scope,
                "ribbon_order",
                &ConfigValue::StringList(vec![
                    "window:app-docs:app-docs:documents".to_owned(),
                    "window:app-docs:app-docs:documents".to_owned(),
                ]),
            ),
            Err(CoreError::ConfigInvalidValue { .. })
        ));

        // Non-string scalar types must be rejected.
        assert!(matches!(
            validate_option_entry(&app_scope, "ribbon_order", &ConfigValue::Bool(true)),
            Err(CoreError::ConfigInvalidValue { .. })
        ));
    }

    #[test]
    fn app_radial_context_menu_options_validate_strictly() {
        let app_scope = ConfigScope::module("app").expect("app scope");

        for valid_mode in ["classic", "radial_default", "radial_trigger"] {
            assert!(
                validate_option_entry(
                    &app_scope,
                    "context_menu_mode",
                    &ConfigValue::String(valid_mode.to_owned()),
                )
                .is_ok(),
                "app.context_menu_mode must accept {valid_mode}"
            );
        }
        for invalid_mode in ["", "radial", "CLASSIC", "pie"] {
            assert!(
                matches!(
                    validate_option_entry(
                        &app_scope,
                        "context_menu_mode",
                        &ConfigValue::String(invalid_mode.to_owned()),
                    ),
                    Err(CoreError::ConfigInvalidValue { .. })
                ),
                "app.context_menu_mode must reject {invalid_mode:?}"
            );
        }

        for valid_trigger in [
            "ctrl+right-click",
            "alt+right-click",
            "shift+right-click",
            "middle-click",
            "alt+space",
            "ctrl+space",
            "ctrl+shift+k",
            "f2",
        ] {
            assert!(
                validate_option_entry(
                    &app_scope,
                    "radial_menu_trigger",
                    &ConfigValue::String(valid_trigger.to_owned()),
                )
                .is_ok(),
                "app.radial_menu_trigger must accept {valid_trigger}"
            );
        }
        for invalid_trigger in [
            "",
            "right-click",
            "space",
            "k",
            "shift+a",
            "shift+space",
            "ctrl+ctrl+space",
            "Ctrl+Space",
            "meta+space",
            "f13",
            "f0",
            "alt+unknownkey",
        ] {
            assert!(
                matches!(
                    validate_option_entry(
                        &app_scope,
                        "radial_menu_trigger",
                        &ConfigValue::String(invalid_trigger.to_owned()),
                    ),
                    Err(CoreError::ConfigInvalidValue { .. })
                ),
                "app.radial_menu_trigger must reject {invalid_trigger:?}"
            );
        }

        assert!(
            validate_option_entry(&app_scope, "radial_marking_mode", &ConfigValue::Bool(true))
                .is_ok()
        );
        assert!(validate_option_entry(
            &app_scope,
            "radial_marking_mode",
            &ConfigValue::Bool(false)
        )
        .is_ok());
        assert!(matches!(
            validate_option_entry(
                &app_scope,
                "radial_marking_mode",
                &ConfigValue::String("true".to_owned()),
            ),
            Err(CoreError::ConfigInvalidValue { .. })
        ));
    }

    #[test]
    fn app_vault_watch_enabled_validates_bool_and_local_only_tier() {
        let app_scope = ConfigScope::module("app").expect("app scope");
        assert!(validate_option_entry(
            &app_scope,
            "vault_watch_enabled",
            &ConfigValue::Bool(false)
        )
        .is_ok());
        assert!(
            validate_option_entry(&app_scope, "vault_watch_enabled", &ConfigValue::Bool(true))
                .is_ok()
        );
        for invalid in [
            ConfigValue::Integer(1),
            ConfigValue::String("true".to_owned()),
            ConfigValue::StringList(vec!["true".to_owned()]),
        ] {
            assert!(
                matches!(
                    validate_option_entry(&app_scope, "vault_watch_enabled", &invalid),
                    Err(CoreError::ConfigInvalidValue { .. })
                ),
                "app.vault_watch_enabled must reject non-boolean value {invalid:?}"
            );
        }
        assert!(
            ensure_tier_allows_option(ConfigTier::Device, "app", "vault_watch_enabled").is_ok()
        );
        assert!(
            ensure_tier_allows_option(ConfigTier::VaultLocal, "app", "vault_watch_enabled").is_ok()
        );
        assert!(matches!(
            ensure_tier_allows_option(ConfigTier::VaultShared, "app", "vault_watch_enabled"),
            Err(CoreError::ConfigScopeForbidden)
        ));
    }

    #[test]
    fn app_window_hover_focus_accepts_booleans_and_rejects_other_types() {
        let app_scope = ConfigScope::module("app").expect("app scope");
        assert!(
            validate_option_entry(&app_scope, "window_hover_focus", &ConfigValue::Bool(false))
                .is_ok()
        );
        assert!(
            validate_option_entry(&app_scope, "window_hover_focus", &ConfigValue::Bool(true))
                .is_ok()
        );
        for invalid in [
            ConfigValue::Integer(1),
            ConfigValue::String("true".to_owned()),
            ConfigValue::StringList(vec!["true".to_owned()]),
        ] {
            assert!(
                matches!(
                    validate_option_entry(&app_scope, "window_hover_focus", &invalid),
                    Err(CoreError::ConfigInvalidValue { .. })
                ),
                "app.window_hover_focus must reject non-boolean value {invalid:?}"
            );
        }
    }

    #[test]
    fn editor_word_wrap_accepts_booleans_and_rejects_other_types() {
        let editor_scope = ConfigScope::module("editor").expect("editor scope");
        assert!(
            validate_option_entry(&editor_scope, "word_wrap", &ConfigValue::Bool(false)).is_ok()
        );
        assert!(
            validate_option_entry(&editor_scope, "word_wrap", &ConfigValue::Bool(true)).is_ok()
        );
        for invalid in [
            ConfigValue::Integer(1),
            ConfigValue::String("true".to_owned()),
            ConfigValue::StringList(vec!["true".to_owned()]),
        ] {
            assert!(
                matches!(
                    validate_option_entry(&editor_scope, "word_wrap", &invalid),
                    Err(CoreError::ConfigInvalidValue { .. })
                ),
                "editor.word_wrap must reject non-boolean value {invalid:?}"
            );
        }
    }
}
