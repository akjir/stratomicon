// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Strict `STRAT-CONFIG 0.8.0` raw-save block and Core section policy validators.

use std::collections::BTreeSet;

use stratomicon_library::nom_base::{ArgumentToken, BlockMember, BlockNode, FieldNode};
use stratomicon_library::{is_valid_entity_id, is_valid_sha256_hex, NomUtcTimestamp};
use stratomicon_plugin::PluginPermission;

use crate::error::CoreError;
use crate::runtime::VaultPath;
use crate::sync::webdav_config::validate_webdav_url;

use super::types::{ConfigTier, ConfigValue, MAX_KNOWN_VAULTS};
use super::validation::{
    ensure_tier_allows_directive, ensure_tier_allows_option, expect_single_bare_word,
    is_forbidden_sync_secret_key, is_valid_config_key, is_valid_file_handling_key,
    is_valid_link_handling_key, is_valid_plugin_namespace, parse_field_to_config_value,
    validate_core_option_value,
};

/// Accumulated policy fields parsed from one raw `plugin <id>` sub-block for validation.
#[derive(Default)]
struct RawPluginPolicyFlags {
    has_approved_permissions: bool,
    has_permissions_approved_at: bool,
    has_permissions_sha256: bool,
    has_wasm_approved_at: bool,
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
        if block.directive.contains("::") {
            validate_raw_plugin_scope_block(block)?;
            continue;
        }
        match block.directive.as_str() {
            "file-handling" => validate_raw_file_handling_block(block)?,
            "link-handling" => validate_raw_link_handling_block(block)?,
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
        "wasm_approved_at" => {
            let raw = expect_single_bare_word(field)?;
            if NomUtcTimestamp::parse_strict(raw).is_none() {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
            flags.has_wasm_approved_at = true;
        }
        "permissions_approved_at" => {
            let raw = expect_single_bare_word(field)?;
            if NomUtcTimestamp::parse_strict(raw).is_none() {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
            flags.has_permissions_approved_at = true;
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
        _ => validate_raw_unknown_field(field)?,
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

/// Validates direct fields inside a standard Core scalar Top-Level Block on raw save, rejecting
/// nested sub-blocks, duplicate sibling fields, and secret/URL policy violations.
fn validate_raw_core_scalar_block(tier: ConfigTier, block: &BlockNode) -> Result<(), CoreError> {
    let mut seen_fields: BTreeSet<&str> = BTreeSet::new();
    let mut allow_insecure_local_http = false;
    let mut pending_webdav_url: Option<String> = None;

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        if !seen_fields.insert(field.name.as_str()) {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        }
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
        if block.directive == "sync" {
            if field.name == "webdav_allow_insecure_local_http" {
                allow_insecure_local_http = matches!(value, ConfigValue::Bool(true));
            } else if field.name == "webdav_url" {
                if let ConfigValue::String(raw_url) = value {
                    pending_webdav_url = Some(raw_url);
                }
            }
        }
    }

    if let Some(raw_url) = pending_webdav_url {
        let trimmed = raw_url.trim();
        if !trimmed.is_empty() && validate_webdav_url(trimmed, allow_insecure_local_http).is_err() {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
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

/// Validates `handler <target>` sub-blocks inside a raw `link-handling` Top-Level Block.
fn validate_raw_link_handling_block(block: &BlockNode) -> Result<(), CoreError> {
    let mut seen_targets: BTreeSet<&str> = BTreeSet::new();
    for member in &block.children {
        let BlockMember::SubBlock(sub_block) = member else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        if sub_block.directive != "handler" || !is_valid_link_handling_key(&sub_block.id) {
            return Err(CoreError::ConfigInvalidKey);
        }
        if !seen_targets.insert(sub_block.id.as_str()) {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        }
        validate_raw_handler_sub_block(sub_block)?;
    }
    Ok(())
}

/// Validates hash-pinning invariants and unique keys inside one raw `plugin <id>` sub-block.
fn validate_raw_plugin_policy_sub_block(sub_block: &BlockNode) -> Result<(), CoreError> {
    if sub_block.directive != "plugin" || !is_valid_plugin_namespace(&sub_block.id) {
        return Err(CoreError::ConfigInvalidScope);
    }
    let mut seen_fields: BTreeSet<&str> = BTreeSet::new();
    let mut flags = RawPluginPolicyFlags::default();
    for member in &sub_block.children {
        let BlockMember::Field(field) = member else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        if !seen_fields.insert(field.name.as_str()) {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        }
        apply_raw_plugin_policy_field(field, &mut flags)?;
    }
    let wasm_approved = flags.wasm_approved == Some(true);
    if wasm_approved != flags.has_wasm_sha256 {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    if flags.has_wasm_approved_at && !wasm_approved {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    if flags.has_approved_permissions != flags.has_permissions_sha256 {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    if flags.has_permissions_approved_at && !flags.has_approved_permissions {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    Ok(())
}

/// Validates field keys, value bounds, and nested sub-block directives inside a
/// `<plugin_id>::<section>` Top-Level Block (`STRAT-CONFIG-006`) while permitting repeatable fields.
fn validate_raw_plugin_scope_block(block: &BlockNode) -> Result<(), CoreError> {
    for member in &block.children {
        match member {
            BlockMember::Field(field) => validate_raw_unknown_field(field)?,
            BlockMember::SubBlock(sub_block) => {
                if !is_valid_config_key(&sub_block.directive) {
                    return Err(CoreError::ConfigInvalidKey);
                }
                validate_raw_plugin_scope_block(sub_block)?;
            }
        }
    }
    Ok(())
}

/// Validates fields and `plugin <id>` sub-blocks inside a raw `plugins` Top-Level Block.
fn validate_raw_plugins_block(tier: ConfigTier, block: &BlockNode) -> Result<(), CoreError> {
    let mut seen_fields: BTreeSet<&str> = BTreeSet::new();
    for member in &block.children {
        match member {
            BlockMember::Field(field) => {
                if !seen_fields.insert(field.name.as_str()) {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
                if !is_valid_config_key(&field.name) {
                    return Err(CoreError::ConfigInvalidKey);
                }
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

/// Validates key syntax and value bounds on an unrecognized forward-compatible field.
fn validate_raw_unknown_field(field: &FieldNode) -> Result<(), CoreError> {
    if !is_valid_config_key(&field.name) {
        return Err(CoreError::ConfigInvalidKey);
    }
    let value =
        parse_field_to_config_value(field).ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
    value.validate()
}

/// Validates one `vault <id>` sub-block's identifier, unique fields, and non-empty [`VaultPath`].
fn validate_raw_vault_sub_block(sub_block: &BlockNode) -> Result<(), CoreError> {
    if !is_valid_entity_id(&sub_block.id) {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    let mut seen_fields: BTreeSet<&str> = BTreeSet::new();
    let mut has_path = false;
    for child in &sub_block.children {
        let BlockMember::Field(field) = child else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        if !seen_fields.insert(field.name.as_str()) {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        }
        if field.name == "path" {
            let raw_path = expect_single_quoted_string(field)?;
            if raw_path.trim().is_empty() || VaultPath::parse(raw_path).is_err() {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
            has_path = true;
        } else {
            validate_raw_unknown_field(field)?;
        }
    }
    if !has_path {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    Ok(())
}

/// Validates `active_id` and bounded `vault <id>` sub-blocks inside a raw `vaults` Top-Level Block.
fn validate_raw_vaults_block(block: &BlockNode) -> Result<(), CoreError> {
    let mut seen_fields: BTreeSet<&str> = BTreeSet::new();
    let mut vault_count: usize = 0;
    for member in &block.children {
        match member {
            BlockMember::Field(field) => {
                if !seen_fields.insert(field.name.as_str()) {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
                if field.name == "active_id" {
                    let raw = expect_single_bare_word(field)?;
                    if !is_valid_entity_id(raw) {
                        return Err(CoreError::ConfigInvalidValue { line: 1 });
                    }
                } else {
                    validate_raw_unknown_field(field)?;
                }
            }
            BlockMember::SubBlock(sub_block) => {
                if sub_block.directive != "vault" {
                    return Err(CoreError::ConfigInvalidScope);
                }
                vault_count += 1;
                if vault_count > MAX_KNOWN_VAULTS {
                    return Err(CoreError::VaultLimitExceeded {
                        max_vaults: MAX_KNOWN_VAULTS,
                    });
                }
                validate_raw_vault_sub_block(sub_block)?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::codec::StoredConfigFile;
    use super::*;

    #[test]
    fn raw_save_must_reject_uppercase_and_underscore_prefixed_keys_and_sub_directives_in_plugin_blocks(
    ) {
        for bad_raw in [
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    sample::config 3xN9rT 2026-12-06T12:00:00Z {\n",
                "        BadKey \"ghost\"\n",
                "    }\n",
                "}\n",
            ),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    sample::config 3xN9rT 2026-12-06T12:00:00Z {\n",
                "        _lead \"ghost\"\n",
                "    }\n",
                "}\n",
            ),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    sample::config 3xN9rT 2026-12-06T12:00:00Z {\n",
                "        _HiddenSub sub1 {\n",
                "            _InnerKey \"ghost\"\n",
                "        }\n",
                "    }\n",
                "}\n",
            ),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    sample::config 3xN9rT 2026-12-06T12:00:00Z {\n",
                "        preset sub1 {\n",
                "            BadNested \"ghost\"\n",
                "        }\n",
                "    }\n",
                "}\n",
            ),
        ] {
            assert!(
                StoredConfigFile::parse_strict_raw(bad_raw, Some(ConfigTier::Device)).is_err(),
                "raw save must reject invalid plugin keys/sub-directives:\n{bad_raw}"
            );
        }

        // Valid lowercase repeatable plugin fields and nested sub-blocks remain accepted.
        let valid_raw = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    sample::config 3xN9rT 2026-12-06T12:00:00Z {\n",
            "        item \"one\"\n",
            "        item \"two\"\n",
            "        preset Compact_1 {\n",
            "            max_items 20\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        assert!(StoredConfigFile::parse_strict_raw(valid_raw, Some(ConfigTier::Device)).is_ok());
    }
}
