// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure `STRAT-CONFIG 0.8.0` header, scope, tier-matrix, identifier, and bound validators.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::is_valid_entity_id;
use stratomicon_library::nom_base::{ArgumentToken, BlockMember, BlockNode, FieldNode, FileNode};

use crate::error::CoreError;

use super::types::{
    ConfigScope, ConfigTier, ConfigValue, MAX_CONFIG_LIST_ITEMS, MAX_CONFIG_SCOPES,
    MAX_CONFIG_STRING_BYTES,
};

/// Canonical `STRAT-CONFIG` entity schema version (`STRAT-CONFIG-004`).
pub(super) const CONFIG_SPEC_VERSION: &str = "0.8.0";

/// Maximum Top-Level `<plugin_id>_*` blocks owned by one plugin per config file (`STRAT-CONFIG-012`).
pub(super) const MAX_BLOCKS_PER_PLUGIN: usize = 8;

/// Maximum combined canonical UTF-8 bytes owned by one External plugin per tier file (`STRAT-CONFIG-012`).
pub(super) const MAX_PLUGIN_CONFIG_BYTES: usize = 16_384;

/// Maximum total Block nodes (Top-Level plus Nested Sub-Blocks) in one config file (`STRAT-CONFIG-012`).
const MAX_CONFIG_BLOCKS_TOTAL: usize = 1_024;

/// Maximum `deleted` tombstones permitted inside one config file (`STRAT-CONFIG-012`).
const MAX_CONFIG_DELETED_RECORDS: usize = 256;

/// Maximum open-brace nesting depth inside a `STRAT-CONFIG 0.8.0` file (`STRAT-CONFIG-012`).
const MAX_CONFIG_DEPTH: usize = 6;

/// Maximum direct statements (Fields plus Sub-Blocks) inside one config block (`STRAT-CONFIG-012`).
const MAX_CONFIG_STMTS_PER_BLOCK: usize = 128;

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

/// Maps a `<scope_directive>` back into [`ConfigScope`] (primary `<plugin_id>_config` -> `Plugin`).
pub(super) fn directive_to_scope(directive: &str) -> Option<ConfigScope> {
    if let Some((plugin_id, section)) = directive.split_once('_') {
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
        "file-handling" | "logging" | "server" | "vaults" => tier == ConfigTier::Device,
        "app" | "plugins" => matches!(tier, ConfigTier::Device | ConfigTier::VaultLocal),
        _ => true,
    }
}

/// Evaluates the `STRAT-CONFIG-007` field-level tier policy for `(directive, key)`.
pub(super) fn is_tier_allowed_for_option(tier: ConfigTier, directive: &str, key: &str) -> bool {
    match (directive, key) {
        ("app", "restore_workspace_state") => {
            matches!(tier, ConfigTier::Device | ConfigTier::VaultLocal)
        }
        ("app", _) | ("plugins", "wasm_enabled") => tier == ConfigTier::Device,
        _ => is_tier_allowed_for_directive(tier, directive),
    }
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

/// Returns true when `plugin_id` is a valid plugin namespace identifier (`[a-z][a-z0-9-]{0,31}`, `!= "core"`).
#[must_use]
pub(super) fn is_valid_plugin_namespace(plugin_id: &str) -> bool {
    plugin_id != "core" && is_valid_core_module_name(plugin_id)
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
            Ok(format!("{plugin_id}_config"))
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
    if !is_valid_config_key(key) {
        return Err(CoreError::ConfigInvalidKey);
    }
    value.validate()?;
    let ConfigScope::Module(module_name) = scope else {
        return Ok(());
    };
    validate_core_option_value(module_name, key, value)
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

/// Extracts the single `BareWord` token from a config header field or rejects invalid shapes.
fn expect_single_bare_word(field: &FieldNode) -> Result<&str, CoreError> {
    let [ArgumentToken::BareWord(token)] = field.arguments.as_slice() else {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    };
    Ok(token.as_str())
}

/// Validates a loopback socket address (`127.0.0.1:<port>`, `[::1]:<port>`, or `localhost:<port>`).
fn is_valid_loopback_bind_address(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.len() < 3 || trimmed.len() > 256 {
        return false;
    }
    let Some((host, port_text)) = trimmed.rsplit_once(':') else {
        return false;
    };
    if port_text.is_empty() || port_text.parse::<u16>().is_err() {
        return false;
    }
    matches!(host, "127.0.0.1" | "[::1]" | "localhost")
}

/// Returns true when `section` is a valid plugin config section suffix (`[a-z][a-z0-9-]{0,30}`).
#[must_use]
fn is_valid_plugin_section_suffix(section: &str) -> bool {
    let bytes = section.as_bytes();
    if bytes.is_empty() || bytes.len() > 31 || !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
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

/// Validates list cardinality and decoded UTF-8 string byte cap on one config Field.
fn validate_config_field_bounds(field: &FieldNode) -> Result<(), CoreError> {
    if field.arguments.len() > MAX_CONFIG_LIST_ITEMS {
        return Err(CoreError::ConfigValueTooLarge {
            length: field.arguments.len(),
            max_length: MAX_CONFIG_LIST_ITEMS,
        });
    }
    for argument in &field.arguments {
        let ArgumentToken::QuotedString(text) = argument else {
            continue;
        };
        if text.len() > MAX_CONFIG_STRING_BYTES {
            return Err(CoreError::ConfigValueTooLarge {
                length: text.len(),
                max_length: MAX_CONFIG_STRING_BYTES,
            });
        }
    }
    Ok(())
}

/// Enforces built-in Core section field constraints (`STRAT-CONFIG-008`).
fn validate_core_option_value(
    module_name: &str,
    key: &str,
    value: &ConfigValue,
) -> Result<(), CoreError> {
    match (module_name, key) {
        ("app", "restore_workspace_state") => match value {
            ConfigValue::Bool(_) => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("app", "window_frame") => match value {
            ConfigValue::String(mode) if matches!(mode.as_str(), "custom" | "native") => Ok(()),
            _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
        },
        ("global", "theme") => match value {
            ConfigValue::String(theme) if matches!(theme.as_str(), "dark" | "light") => Ok(()),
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
        _ => Ok(()),
    }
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
    let Some((plugin_id, section)) = block.directive.split_once('_') else {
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
