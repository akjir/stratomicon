// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Strict `STRAT-CONFIG 0.8.0` raw-save block and Core section policy validators.

use stratomicon_library::nom_base::{ArgumentToken, BlockMember, BlockNode, FieldNode};
use stratomicon_library::{is_valid_entity_id, is_valid_sha256_hex, NomUtcTimestamp};
use stratomicon_plugin::PluginPermission;

use crate::error::CoreError;
use crate::sync::webdav_config::validate_webdav_url;

use super::types::{ConfigTier, ConfigValue};
use super::validation::{
    ensure_tier_allows_directive, ensure_tier_allows_option, expect_single_bare_word,
    is_forbidden_sync_secret_key, is_valid_config_key, is_valid_file_handling_key,
    is_valid_plugin_namespace, parse_field_to_config_value, validate_core_option_value,
};

/// Accumulated policy fields parsed from one raw `plugin <id>` sub-block for validation.
#[derive(Default)]
struct RawPluginPolicyFlags {
    has_approved_permissions: bool,
    has_permissions_sha256: bool,
    has_wasm_sha256: bool,
    wasm_approved: Option<bool>,
}

/// Validates tier policy, Core option values, and structured Core sub-blocks during raw config save.
pub(super) fn validate_raw_config_blocks(
    tier: ConfigTier,
    blocks: &[BlockNode],
) -> Result<(), CoreError> {
    for block in blocks {
        ensure_tier_allows_directive(tier, &block.directive)?;
        if block.directive.contains('_') {
            continue;
        }
        match block.directive.as_str() {
            "file-handling" => validate_raw_file_handling_block(block)?,
            "plugins" => validate_raw_plugins_block(tier, block)?,
            "vaults" => validate_raw_vaults_block(block)?,
            _ => validate_raw_core_scalar_block(tier, block)?,
        }
    }
    Ok(())
}

/// Validates one field inside a raw `plugin <id>` policy sub-block and updates `flags`.
fn apply_raw_plugin_policy_field(
    field: &FieldNode,
    flags: &mut RawPluginPolicyFlags,
) -> Result<(), CoreError> {
    match field.name.as_str() {
        "enabled" => {
            let _ = expect_single_bare_bool(field)?;
        }
        "wasm_approved" => {
            flags.wasm_approved = Some(expect_single_bare_bool(field)?);
        }
        "wasm_sha256" => {
            let hex = expect_single_quoted_string(field)?;
            if !is_valid_sha256_hex(hex) {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
            flags.has_wasm_sha256 = true;
        }
        "wasm_approved_at" | "permissions_approved_at" => {
            let raw = expect_single_bare_word(field)?;
            if NomUtcTimestamp::parse_strict(raw).is_none() {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
        }
        "approved_permissions" => {
            validate_raw_approved_permissions_field(field)?;
            flags.has_approved_permissions = true;
        }
        "permissions_sha256" => {
            let hex = expect_single_quoted_string(field)?;
            if !is_valid_sha256_hex(hex) {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
            flags.has_permissions_sha256 = true;
        }
        _ => {}
    }
    Ok(())
}

/// Extracts a single `BareWord` boolean (`true` or `false`) from `field`.
fn expect_single_bare_bool(field: &FieldNode) -> Result<bool, CoreError> {
    let raw = expect_single_bare_word(field)?;
    raw.parse::<bool>()
        .map_err(|_| CoreError::ConfigInvalidValue { line: 1 })
}

/// Extracts the single `QuotedString` token from a field or rejects invalid shapes.
fn expect_single_quoted_string(field: &FieldNode) -> Result<&str, CoreError> {
    let [ArgumentToken::QuotedString(text)] = field.arguments.as_slice() else {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    };
    Ok(text.as_str())
}

/// Validates all host-privileged tokens inside an `approved_permissions` field.
fn validate_raw_approved_permissions_field(field: &FieldNode) -> Result<(), CoreError> {
    if field.arguments.is_empty() {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    for argument in &field.arguments {
        let ArgumentToken::BareWord(raw) = argument else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        if !PluginPermission::from_str_name(raw).is_some_and(PluginPermission::is_host_privileged) {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        }
    }
    Ok(())
}

/// Validates direct fields inside a standard Core scalar Top-Level Block on raw save.
fn validate_raw_core_scalar_block(tier: ConfigTier, block: &BlockNode) -> Result<(), CoreError> {
    let allow_insecure_local_http = if block.directive == "sync" {
        block.children.iter().any(|member| {
            matches!(
                member,
                BlockMember::Field(field)
                    if field.name == "webdav_allow_insecure_local_http"
                        && matches!(parse_field_to_config_value(field), Some(ConfigValue::Bool(true)))
            )
        })
    } else {
        false
    };

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        ensure_tier_allows_option(tier, &block.directive, &field.name)?;
        if !is_valid_config_key(&field.name)
            || (block.directive == "sync" && is_forbidden_sync_secret_key(&field.name))
        {
            return Err(CoreError::ConfigInvalidKey);
        }
        let value =
            parse_field_to_config_value(field).ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
        value.validate()?;
        validate_core_option_value(&block.directive, &field.name, &value)?;
        if block.directive == "sync" && field.name == "webdav_url" {
            if let ConfigValue::String(ref raw_url) = value {
                let trimmed = raw_url.trim();
                if !trimmed.is_empty()
                    && validate_webdav_url(trimmed, allow_insecure_local_http).is_err()
                {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
            }
        }
    }
    Ok(())
}

/// Validates `handler <ext>` sub-blocks inside a raw `file-handling` Top-Level Block.
fn validate_raw_file_handling_block(block: &BlockNode) -> Result<(), CoreError> {
    for member in &block.children {
        let BlockMember::SubBlock(sub_block) = member else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        if sub_block.directive != "handler" || !is_valid_file_handling_key(&sub_block.id) {
            return Err(CoreError::ConfigInvalidKey);
        }
        validate_raw_handler_sub_block(sub_block)?;
    }
    Ok(())
}

/// Validates `action` and optional `plugin_id` inside one raw `handler <ext>` sub-block.
fn validate_raw_handler_sub_block(sub_block: &BlockNode) -> Result<(), CoreError> {
    let mut action: Option<&str> = None;
    let mut plugin_id: Option<&str> = None;
    for child in &sub_block.children {
        let BlockMember::Field(field) = child else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        match field.name.as_str() {
            "action" if action.is_none() => action = Some(expect_single_bare_word(field)?),
            "plugin_id" if plugin_id.is_none() => plugin_id = Some(expect_single_bare_word(field)?),
            _ => return Err(CoreError::ConfigInvalidValue { line: 1 }),
        }
    }
    match (action, plugin_id) {
        (Some("external" | "none"), None) => Ok(()),
        (Some("plugin"), Some(id)) if is_valid_plugin_namespace(id) => Ok(()),
        _ => Err(CoreError::ConfigInvalidValue { line: 1 }),
    }
}

/// Validates fields and `plugin <id>` sub-blocks inside a raw `plugins` Top-Level Block.
fn validate_raw_plugins_block(tier: ConfigTier, block: &BlockNode) -> Result<(), CoreError> {
    for member in &block.children {
        match member {
            BlockMember::Field(field) => {
                ensure_tier_allows_option(tier, "plugins", &field.name)?;
                let value = parse_field_to_config_value(field)
                    .ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
                value.validate()?;
                validate_core_option_value("plugins", &field.name, &value)?;
            }
            BlockMember::SubBlock(sub_block) => {
                validate_raw_plugin_policy_sub_block(sub_block)?;
            }
        }
    }
    Ok(())
}

/// Validates hash-pinning invariants inside one raw `plugin <id>` sub-block.
fn validate_raw_plugin_policy_sub_block(sub_block: &BlockNode) -> Result<(), CoreError> {
    if sub_block.directive != "plugin" || !is_valid_plugin_namespace(&sub_block.id) {
        return Err(CoreError::ConfigInvalidScope);
    }
    let mut flags = RawPluginPolicyFlags::default();
    for member in &sub_block.children {
        let BlockMember::Field(field) = member else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        apply_raw_plugin_policy_field(field, &mut flags)?;
    }
    let wasm_approved = flags.wasm_approved == Some(true);
    if wasm_approved != flags.has_wasm_sha256 {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    if flags.has_approved_permissions != flags.has_permissions_sha256 {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    Ok(())
}

/// Validates `active_id` and `vault <id>` sub-blocks inside a raw `vaults` Top-Level Block.
fn validate_raw_vaults_block(block: &BlockNode) -> Result<(), CoreError> {
    for member in &block.children {
        match member {
            BlockMember::Field(field) if field.name == "active_id" => {
                let raw = expect_single_bare_word(field)?;
                if !is_valid_entity_id(raw) && !is_valid_config_key(raw) {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
            }
            BlockMember::SubBlock(sub_block) if sub_block.directive == "vault" => {
                if !is_valid_entity_id(&sub_block.id) {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
                let has_path = sub_block.children.iter().any(|child| {
                    matches!(
                        child,
                        BlockMember::Field(field)
                            if field.name == "path" && expect_single_quoted_string(field).is_ok()
                    )
                });
                if !has_path {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
            }
            BlockMember::Field(_) | BlockMember::SubBlock(_) => {}
        }
    }
    Ok(())
}
