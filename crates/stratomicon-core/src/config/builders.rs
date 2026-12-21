// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Domain sub-block builders (`file-handling`, `plugins`, `vaults`), option-to-field
//! converters, and per-plugin byte quota enforcement for `STRAT-CONFIG 0.8.0`.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::{
    serialize_nom_base, ArgumentToken, BlockMember, BlockNode, EntityNode, FieldNode, FileNode,
    NOM_BASE_VERSION,
};
use stratomicon_plugin::PluginPermission;

use crate::error::CoreError;

use super::codec::map_nom_base_error;
use super::types::{ConfigScope, ConfigTier, ConfigValue, StoredPluginPolicy, StoredVaultRecord};
use super::validation::{MAX_BLOCKS_PER_PLUGIN, MAX_PLUGIN_CONFIG_BYTES};

/// Builds a canonical `handler <ext> { action ...; [plugin_id ...] }` Nested Sub-Block.
pub(super) fn build_handler_sub_block(
    extension_key: &str,
    action: &str,
    plugin_id: Option<&str>,
) -> BlockNode {
    let mut children = vec![BlockMember::Field(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![ArgumentToken::BareWord(action.to_owned())],
        name: "action".to_owned(),
        span: None,
    })];
    if let Some(id) = plugin_id {
        children.push(BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord(id.to_owned())],
            name: "plugin_id".to_owned(),
            span: None,
        }));
    }
    BlockNode {
        children,
        directive: "handler".to_owned(),
        id: extension_key.to_owned(),
        modified: None,
        span: None,
    }
}

/// Builds the full child list for a `plugins` Top-Level Block (`allow_external`, `wasm_enabled`,
/// and non-default `plugin <id>` sub-blocks).
pub(super) fn build_plugin_policies_children(
    tier: ConfigTier,
    allow_external: bool,
    wasm_enabled: bool,
    policies: &BTreeMap<String, StoredPluginPolicy>,
) -> Vec<BlockMember> {
    let mut children = Vec::with_capacity(2 + policies.len());
    children.push(BlockMember::Field(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![ArgumentToken::BareWord(allow_external.to_string())],
        name: "allow_external".to_owned(),
        span: None,
    }));
    if tier == ConfigTier::Device {
        children.push(BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord(wasm_enabled.to_string())],
            name: "wasm_enabled".to_owned(),
            span: None,
        }));
    }
    for (plugin_id, policy) in policies {
        if let Some(sub_block) = build_plugin_policy_sub_block(plugin_id, policy) {
            children.push(BlockMember::SubBlock(sub_block));
        }
    }
    children
}

/// Builds the ordered child list for a `vaults` Top-Level Block (`active_id` + `vault <id>` sub-blocks).
pub(super) fn build_vault_registry_children(
    vaults: &[StoredVaultRecord],
    active_id: Option<&str>,
) -> Vec<BlockMember> {
    let mut children = Vec::with_capacity(vaults.len() + 1);
    if let Some(active) = active_id {
        if vaults.iter().any(|entry| entry.id == active) {
            children.push(BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord(active.to_owned())],
                name: "active_id".to_owned(),
                span: None,
            }));
        }
    }
    for entry in vaults {
        children.push(BlockMember::SubBlock(BlockNode {
            children: vec![BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::QuotedString(entry.path.clone())],
                name: "path".to_owned(),
                span: None,
            })],
            directive: "vault".to_owned(),
            id: entry.id.clone(),
            modified: None,
            span: None,
        }));
    }
    children
}

/// Enforces `MAX_PLUGIN_CONFIG_BYTES` across all `<plugin_id>_*` blocks owned by one External plugin.
pub(super) fn enforce_plugin_byte_quota(
    file_node: &FileNode,
    plugin_id: &str,
) -> Result<(), CoreError> {
    let prefix = format!("{plugin_id}_");
    let mut owned_blocks = Vec::new();
    for block in &file_node.entity.blocks {
        if block.directive.starts_with(&prefix) {
            owned_blocks.push(block.clone());
        }
    }
    if owned_blocks.len() > MAX_BLOCKS_PER_PLUGIN {
        return Err(CoreError::ConfigMaxScopesExceeded {
            max_scopes: MAX_BLOCKS_PER_PLUGIN,
        });
    }
    if owned_blocks.is_empty() {
        return Ok(());
    }
    let probe = FileNode {
        deleted: Vec::new(),
        entity: EntityNode {
            blocks: owned_blocks,
            directive: "config".to_owned(),
            fields: Vec::new(),
            id: file_node.entity.id.clone(),
            modified: file_node.entity.modified,
            span: None,
        },
        nom_version: NOM_BASE_VERSION.to_owned(),
    };
    let serialized = serialize_nom_base(&probe).map_err(map_nom_base_error)?;
    let header_overhead = serialized
        .find('\n')
        .map_or(0, |first_newline| first_newline + 2);
    let owned_bytes = serialized.len().saturating_sub(header_overhead);
    if owned_bytes > MAX_PLUGIN_CONFIG_BYTES {
        return Err(CoreError::ConfigValueTooLarge {
            length: owned_bytes,
            max_length: MAX_PLUGIN_CONFIG_BYTES,
        });
    }
    Ok(())
}

/// Converts an owned [`ConfigValue`] into a `NOM Base 1.0.0` [`FieldNode`], returning `None` for empty lists.
pub(super) fn option_into_field(
    scope: &ConfigScope,
    key: &str,
    value: ConfigValue,
) -> Option<FieldNode> {
    let arguments = match value {
        ConfigValue::Bool(flag) => vec![ArgumentToken::BareWord(flag.to_string())],
        ConfigValue::Integer(number) => vec![ArgumentToken::BareWord(number.to_string())],
        ConfigValue::String(text) => {
            if is_bare_enum_core_field(scope, key) {
                vec![ArgumentToken::BareWord(text)]
            } else {
                vec![ArgumentToken::QuotedString(text)]
            }
        }
        ConfigValue::StringList(items) => {
            if items.is_empty() {
                return None;
            }
            items.into_iter().map(ArgumentToken::QuotedString).collect()
        }
    };
    Some(FieldNode {
        argument_spans: Vec::new(),
        arguments,
        name: key.to_owned(),
        span: None,
    })
}

/// Converts a borrowed [`ConfigValue`] into a `NOM Base 1.0.0` [`FieldNode`], returning `None` for empty lists.
pub(super) fn option_to_field(
    scope: &ConfigScope,
    key: &str,
    value: &ConfigValue,
) -> Option<FieldNode> {
    option_into_field(scope, key, value.clone())
}

/// Appends deduplicated desktop host permission approval fields onto `children`.
fn append_host_permission_fields(policy: &StoredPluginPolicy, children: &mut Vec<BlockMember>) {
    let mut unique_tokens = BTreeSet::new();
    for token in &policy.approved_permissions {
        if PluginPermission::from_str_name(token).is_some_and(PluginPermission::is_host_privileged)
        {
            unique_tokens.insert(token.clone());
        }
    }
    if unique_tokens.is_empty() {
        return;
    }
    children.push(BlockMember::Field(FieldNode {
        argument_spans: Vec::new(),
        arguments: unique_tokens
            .into_iter()
            .map(ArgumentToken::BareWord)
            .collect(),
        name: "approved_permissions".to_owned(),
        span: None,
    }));
    if let Some(approved_at) = policy.permissions_approved_at {
        children.push(BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord(approved_at.format_rfc3339_utc())],
            name: "permissions_approved_at".to_owned(),
            span: None,
        }));
    }
    if let Some(ref digest) = policy.permissions_sha256 {
        children.push(BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(digest.clone())],
            name: "permissions_sha256".to_owned(),
            span: None,
        }));
    }
}

/// Appends WASM approval fields onto `children` when `policy.wasm_approved` is enabled.
fn append_wasm_approval_fields(policy: &StoredPluginPolicy, children: &mut Vec<BlockMember>) {
    if !policy.wasm_approved {
        return;
    }
    children.push(BlockMember::Field(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![ArgumentToken::BareWord("true".to_owned())],
        name: "wasm_approved".to_owned(),
        span: None,
    }));
    if let Some(approved_at) = policy.wasm_approved_at {
        children.push(BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord(approved_at.format_rfc3339_utc())],
            name: "wasm_approved_at".to_owned(),
            span: None,
        }));
    }
    if let Some(ref digest) = policy.wasm_sha256 {
        children.push(BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(digest.clone())],
            name: "wasm_sha256".to_owned(),
            span: None,
        }));
    }
}

/// Builds a canonical `plugin <plugin_id> { ... }` Nested Sub-Block when non-default policy exists.
fn build_plugin_policy_sub_block(
    plugin_id: &str,
    policy: &StoredPluginPolicy,
) -> Option<BlockNode> {
    let is_disabled = policy.enabled == Some(false);
    let has_host_approvals = !policy.approved_permissions.is_empty();
    if !is_disabled && !policy.wasm_approved && !has_host_approvals {
        return None;
    }
    let mut children = Vec::with_capacity(7);
    if has_host_approvals {
        append_host_permission_fields(policy, &mut children);
    }
    if let Some(enabled) = policy.enabled {
        children.push(BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord(enabled.to_string())],
            name: "enabled".to_owned(),
            span: None,
        }));
    }
    append_wasm_approval_fields(policy, &mut children);
    if children.is_empty() {
        return None;
    }
    Some(BlockNode {
        children,
        directive: "plugin".to_owned(),
        id: plugin_id.to_owned(),
        modified: None,
        span: None,
    })
}

/// Returns true when `(scope, key)` encodes an enum stored as a `BareWord` in `STRAT-CONFIG 0.8.0`.
fn is_bare_enum_core_field(scope: &ConfigScope, key: &str) -> bool {
    matches!(
        (scope, key),
        (ConfigScope::Module(module), "window_frame") if module == "app"
    ) || matches!(
        (scope, key),
        (ConfigScope::Module(module), "theme") if module == "global"
    ) || matches!(
        (scope, key),
        (ConfigScope::Module(module), "level") if module == "logging"
    )
}
