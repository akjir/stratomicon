// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Sync-aware `STRAT-CONFIG 0.8.0` AST mutations, plugin quota enforcement, and sub-block builders.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::{
    serialize_nom_base, ArgumentToken, BlockMember, BlockNode, EntityNode, FieldNode, FileNode,
    NOM_BASE_VERSION,
};
use stratomicon_library::{generate_unique_block_id, NomUtcTimestamp};
use stratomicon_plugin::PluginPermission;

use crate::error::CoreError;

use super::codec::{compare_duplicate_scope_blocks, map_nom_base_error, StoredConfigFile};
use super::types::{
    ConfigScope, ConfigTier, ConfigValue, StoredPluginPolicy, StoredVaultRecord, MAX_CONFIG_SCOPES,
};
use super::validation::{
    ensure_tier_allows_directive, ensure_tier_allows_option, is_valid_config_key,
    scope_to_directive, split_file_handler_value, validate_config_bounds, validate_option_entry,
    MAX_BLOCKS_PER_PLUGIN, MAX_PLUGIN_CONFIG_BYTES,
};

impl StoredConfigFile {
    /// Enforces `MAX_PLUGIN_CONFIG_BYTES` when `scope` targets a plugin namespace.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin exceeds block count or serialized byte quotas.
    pub(crate) fn enforce_quota_for_scope(&self, scope: &ConfigScope) -> Result<(), CoreError> {
        if let ConfigScope::Plugin(plugin_id) = scope {
            enforce_plugin_byte_quota(&self.file_node, plugin_id)?;
        }
        Ok(())
    }

    /// Removes a single flat option from `scope`, pruning empty blocks and updating timestamps (`NOM-SYNC-005`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `scope` or `key` is invalid.
    pub(crate) fn remove_option(
        &mut self,
        scope: &ConfigScope,
        key: &str,
        now: NomUtcTimestamp,
    ) -> Result<bool, CoreError> {
        let directive = scope_to_directive(scope)?;
        if !is_valid_config_key(key) {
            return Err(CoreError::ConfigInvalidKey);
        }
        self.consolidate_duplicate_scope(&directive, now)?;

        let Some(index) = self.find_block_index(&directive) else {
            return Ok(false);
        };
        let previous_len = self.file_node.entity.blocks[index].children.len();
        self.file_node.entity.blocks[index]
            .children
            .retain(|member| !matches!(member, BlockMember::Field(field) if field.name == key));
        if self.file_node.entity.blocks[index].children.len() == previous_len {
            return Ok(false);
        }

        if self.file_node.entity.blocks[index].children.is_empty() {
            let _ = self.file_node.entity.blocks.remove(index);
            self.advance_entity_modified(now)?;
        } else {
            sort_block_members_canonical(&mut self.file_node.entity.blocks[index]);
            advance_block_modified(&mut self.file_node.entity.blocks[index], now)?;
        }
        Ok(true)
    }

    /// Replaces all flat options in `scope` while preserving existing Nested Sub-Blocks on plugin scopes.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, tier policy, or bounds fail.
    pub(crate) fn replace_section(
        &mut self,
        scope: &ConfigScope,
        options: &BTreeMap<String, ConfigValue>,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        let directive = scope_to_directive(scope)?;
        ensure_tier_allows_directive(self.tier, &directive)?;
        for (key, value) in options {
            ensure_tier_allows_option(self.tier, &directive, key)?;
            validate_option_entry(scope, key, value)?;
        }
        self.consolidate_duplicate_scope(&directive, now)?;

        if directive == "file-handling" {
            return self.replace_file_handling_section(options, now);
        }

        let mut new_children = Vec::with_capacity(options.len());
        for (key, value) in options {
            if let Some(field) = option_to_field(scope, key, value) {
                new_children.push(BlockMember::Field(field));
            }
        }
        if let Some(existing_index) = self.find_block_index(&directive) {
            let preserved_sub_blocks: Vec<BlockMember> = self.file_node.entity.blocks
                [existing_index]
                .children
                .iter()
                .filter(|member| matches!(member, BlockMember::SubBlock(_)))
                .cloned()
                .collect();
            new_children.extend(preserved_sub_blocks);
            if new_children.is_empty() {
                let _ = self.file_node.entity.blocks.remove(existing_index);
                self.advance_entity_modified(now)?;
                return Ok(());
            }
            let block = &mut self.file_node.entity.blocks[existing_index];
            let previous = block.children.clone();
            block.children = new_children;
            sort_block_members_canonical(block);
            if block.children != previous {
                advance_block_modified(block, now)?;
            }
        } else if !new_children.is_empty() {
            let mut block = self.create_new_scope_block(&directive, now)?;
            block.children = new_children;
            sort_block_members_canonical(&mut block);
            self.insert_scope_block_sorted(block, now)?;
        }

        validate_config_bounds(&self.file_node)
    }

    /// Sets or clears one `handler <ext>` Nested Sub-Block inside `file-handling`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when bounds or validation fail.
    pub(crate) fn set_file_handler(
        &mut self,
        extension_key: &str,
        override_spec: Option<(&str, Option<&str>)>,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        ensure_tier_allows_directive(self.tier, "file-handling")?;
        self.consolidate_duplicate_scope("file-handling", now)?;

        let Some((action, plugin_id)) = override_spec else {
            let Some(index) = self.find_block_index("file-handling") else {
                return Ok(());
            };
            let block = &mut self.file_node.entity.blocks[index];
            let previous_len = block.children.len();
            block.children.retain(|member| {
                !matches!(
                    member,
                    BlockMember::SubBlock(sub_block)
                        if sub_block.directive == "handler" && sub_block.id == extension_key
                )
            });
            if block.children.len() == previous_len {
                return Ok(());
            }
            if block.children.is_empty() {
                let _ = self.file_node.entity.blocks.remove(index);
                self.advance_entity_modified(now)?;
            } else {
                advance_block_modified(block, now)?;
            }
            return Ok(());
        };

        let sub_block = build_handler_sub_block(extension_key, action, plugin_id);
        self.upsert_sub_block_in_scope("file-handling", sub_block, now)?;
        validate_config_bounds(&self.file_node)
    }

    /// Sets one typed option in `scope`, enforcing Core constraints and optional External byte quota.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, tier policy, or bounds fail.
    pub(crate) fn set_option(
        &mut self,
        scope: &ConfigScope,
        key: &str,
        value: ConfigValue,
        enforce_external_quota: bool,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        let directive = scope_to_directive(scope)?;
        ensure_tier_allows_option(self.tier, &directive, key)?;
        validate_option_entry(scope, key, &value)?;
        self.consolidate_duplicate_scope(&directive, now)?;

        if directive == "file-handling" {
            return self.set_file_handling_from_string_option(key, &value, now);
        }

        let Some(field) = option_into_field(scope, key, value) else {
            let _ = self.remove_option(scope, key, now)?;
            return Ok(());
        };

        if let Some(index) = self.find_block_index(&directive) {
            let block = &mut self.file_node.entity.blocks[index];
            let previous = block.children.clone();
            replace_or_push_field(&mut block.children, field);
            sort_block_members_canonical(block);
            if block.children != previous {
                advance_block_modified(block, now)?;
            }
        } else {
            let mut block = self.create_new_scope_block(&directive, now)?;
            block.children.push(BlockMember::Field(field));
            self.insert_scope_block_sorted(block, now)?;
        }

        validate_config_bounds(&self.file_node)?;
        if enforce_external_quota {
            self.enforce_quota_for_scope(scope)?;
        }
        Ok(())
    }

    /// Persists the `plugins` section with `allow_external`, `wasm_enabled`, and `plugin <id>` sub-blocks.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when tier policy or bounds fail.
    pub(crate) fn set_plugin_policies(
        &mut self,
        allow_external: bool,
        wasm_enabled: bool,
        policies: &BTreeMap<String, StoredPluginPolicy>,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        ensure_tier_allows_directive(self.tier, "plugins")?;
        self.consolidate_duplicate_scope("plugins", now)?;

        let mut children = Vec::with_capacity(2 + policies.len());
        children.push(BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord(allow_external.to_string())],
            name: "allow_external".to_owned(),
            span: None,
        }));
        if self.tier == ConfigTier::Device {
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

        self.replace_block_children_exact("plugins", children, now)?;
        validate_config_bounds(&self.file_node)
    }

    /// Persists the ordered `vaults` section (`active_id` plus ordered `vault <id> { path "..." }`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when tier policy, ID syntax, or bounds fail.
    pub(crate) fn set_vault_registry(
        &mut self,
        vaults: &[StoredVaultRecord],
        active_id: Option<&str>,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        ensure_tier_allows_directive(self.tier, "vaults")?;
        self.consolidate_duplicate_scope("vaults", now)?;

        if vaults.is_empty() {
            if let Some(index) = self.find_block_index("vaults") {
                let _ = self.file_node.entity.blocks.remove(index);
                self.advance_entity_modified(now)?;
            }
            return Ok(());
        }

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

        self.replace_block_children_exact("vaults", children, now)?;
        validate_config_bounds(&self.file_node)
    }

    /// Advances `Entity.modified` per `NOM-SYNC-005`.
    fn advance_entity_modified(&mut self, now: NomUtcTimestamp) -> Result<(), CoreError> {
        let updated = NomUtcTimestamp::advance_for_mutation(self.file_node.entity.modified, now)
            .ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
        self.file_node.entity.modified = updated;
        Ok(())
    }

    /// Consolidates any duplicate Top-Level Blocks sharing `directive` into the winning `<block_id>`.
    fn consolidate_duplicate_scope(
        &mut self,
        directive: &str,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        let indices: Vec<usize> = self
            .file_node
            .entity
            .blocks
            .iter()
            .enumerate()
            .filter_map(|(block_index, block)| {
                (block.directive == directive).then_some(block_index)
            })
            .collect();
        if indices.len() <= 1 {
            return Ok(());
        }

        let mut ordered_indices = indices;
        ordered_indices.sort_unstable_by(|&left, &right| {
            compare_duplicate_scope_blocks(
                &self.file_node.entity.blocks[left],
                &self.file_node.entity.blocks[right],
            )
        });
        let Some(&winner_index) = ordered_indices.last() else {
            return Ok(());
        };
        let mut merged_children = Vec::new();
        for &block_index in &ordered_indices {
            overlay_block_children(
                &mut merged_children,
                &self.file_node.entity.blocks[block_index].children,
            );
        }

        self.file_node.entity.blocks[winner_index].children = merged_children;
        sort_block_members_canonical(&mut self.file_node.entity.blocks[winner_index]);
        advance_block_modified(&mut self.file_node.entity.blocks[winner_index], now)?;

        let winner_id = self.file_node.entity.blocks[winner_index].id.clone();
        self.file_node
            .entity
            .blocks
            .retain(|block| block.directive != directive || block.id == winner_id);
        self.advance_entity_modified(now)
    }

    /// Allocates a new Top-Level Scope Block with a fresh 6-char Base62 `<block_id>` (`NOM-ID-001`).
    fn create_new_scope_block(
        &self,
        directive: &str,
        now: NomUtcTimestamp,
    ) -> Result<BlockNode, CoreError> {
        if self.file_node.entity.blocks.len() >= MAX_CONFIG_SCOPES {
            return Err(CoreError::ConfigMaxScopesExceeded {
                max_scopes: MAX_CONFIG_SCOPES,
            });
        }
        let block_id = generate_unique_block_id(|candidate| {
            self.file_node
                .entity
                .blocks
                .iter()
                .any(|block| block.id == candidate)
                || self
                    .file_node
                    .deleted
                    .iter()
                    .any(|record| record.block_id == candidate)
        })
        .ok_or(CoreError::ConfigMaxScopesExceeded {
            max_scopes: MAX_CONFIG_SCOPES,
        })?;

        Ok(BlockNode {
            children: Vec::new(),
            directive: directive.to_owned(),
            id: block_id,
            modified: Some(now),
            span: None,
        })
    }

    /// Finds the index of the first Top-Level Block matching `directive`.
    fn find_block_index(&self, directive: &str) -> Option<usize> {
        self.file_node
            .entity
            .blocks
            .iter()
            .position(|block| block.directive == directive)
    }

    /// Inserts a newly created Top-Level Block in Core-then-Plugin alphabetical order (`STRAT-CONFIG-014`).
    fn insert_scope_block_sorted(
        &mut self,
        block: BlockNode,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        let target_key = scope_sort_key(&block.directive);
        let insert_at = self
            .file_node
            .entity
            .blocks
            .iter()
            .position(|existing| scope_sort_key(&existing.directive) > target_key)
            .unwrap_or(self.file_node.entity.blocks.len());
        self.file_node.entity.blocks.insert(insert_at, block);
        self.advance_entity_modified(now)
    }

    /// Replaces the entire child list of `directive` (creating or removing the Top-Level Block as needed).
    fn replace_block_children_exact(
        &mut self,
        directive: &str,
        children: Vec<BlockMember>,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        if let Some(index) = self.find_block_index(directive) {
            if children.is_empty() {
                let _ = self.file_node.entity.blocks.remove(index);
                return self.advance_entity_modified(now);
            }
            let block = &mut self.file_node.entity.blocks[index];
            let previous = block.children.clone();
            block.children = children;
            sort_block_members_canonical(block);
            if block.children != previous {
                advance_block_modified(block, now)?;
            }
            return Ok(());
        }
        if children.is_empty() {
            return Ok(());
        }
        let mut block = self.create_new_scope_block(directive, now)?;
        block.children = children;
        sort_block_members_canonical(&mut block);
        self.insert_scope_block_sorted(block, now)
    }

    /// Replaces `file-handling` `handler` sub-blocks from a flat `"<ext>" -> "<override>"` map.
    fn replace_file_handling_section(
        &mut self,
        options: &BTreeMap<String, ConfigValue>,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        let mut children = Vec::with_capacity(options.len());
        for (extension_key, value) in options {
            let ConfigValue::String(raw_handler) = value else {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            };
            let (action, plugin_id) = split_file_handler_value(raw_handler)?;
            children.push(BlockMember::SubBlock(build_handler_sub_block(
                extension_key,
                action,
                plugin_id,
            )));
        }
        self.replace_block_children_exact("file-handling", children, now)?;
        validate_config_bounds(&self.file_node)
    }

    /// Updates one `file-handling` extension entry from a flat string value (`"external"`, `"none"`, `"plugin:<id>"`).
    fn set_file_handling_from_string_option(
        &mut self,
        extension_key: &str,
        value: &ConfigValue,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        let ConfigValue::String(raw_handler) = value else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        let (action, plugin_id) = split_file_handler_value(raw_handler)?;
        self.set_file_handler(extension_key, Some((action, plugin_id)), now)
    }

    /// Inserts or replaces a Nested Sub-Block inside Top-Level Block `directive`.
    fn upsert_sub_block_in_scope(
        &mut self,
        directive: &str,
        sub_block: BlockNode,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        if let Some(index) = self.find_block_index(directive) {
            let block = &mut self.file_node.entity.blocks[index];
            let previous = block.children.clone();
            block.children.retain(|member| {
                !matches!(member, BlockMember::SubBlock(existing) if existing.id == sub_block.id)
            });
            block.children.push(BlockMember::SubBlock(sub_block));
            sort_block_members_canonical(block);
            if block.children != previous {
                advance_block_modified(block, now)?;
            }
            return Ok(());
        }
        let mut block = self.create_new_scope_block(directive, now)?;
        block.children.push(BlockMember::SubBlock(sub_block));
        self.insert_scope_block_sorted(block, now)
    }
}

/// Advances one Top-Level Block's `modified` timestamp per `NOM-SYNC-005`.
fn advance_block_modified(block: &mut BlockNode, now: NomUtcTimestamp) -> Result<(), CoreError> {
    let previous = block.modified.unwrap_or(now);
    let updated = NomUtcTimestamp::advance_for_mutation(previous, now)
        .ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
    block.modified = Some(updated);
    Ok(())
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

/// Overlays one [`BlockMember`] into `slots` using `O(log N)` map lookups by field name or sub-block ID.
fn apply_overlay_member(
    member: &BlockMember,
    slots: &mut Vec<Option<BlockMember>>,
    field_indices: &mut BTreeMap<String, usize>,
    sub_block_indices: &mut BTreeMap<String, usize>,
) {
    match member {
        BlockMember::Field(field) => {
            if let Some(&existing_index) = field_indices.get(&field.name) {
                slots[existing_index] = Some(BlockMember::Field(field.clone()));
            } else {
                let slot_index = slots.len();
                field_indices.insert(field.name.clone(), slot_index);
                slots.push(Some(BlockMember::Field(field.clone())));
            }
        }
        BlockMember::SubBlock(sub_block) => {
            let slot_index = slots.len();
            if let Some(previous_index) = sub_block_indices.insert(sub_block.id.clone(), slot_index)
            {
                slots[previous_index] = None;
            }
            slots.push(Some(BlockMember::SubBlock(sub_block.clone())));
        }
    }
}

/// Builds a canonical `handler <ext> { action ...; [plugin_id ...] }` Nested Sub-Block.
fn build_handler_sub_block(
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

/// Enforces `MAX_PLUGIN_CONFIG_BYTES` across all `<plugin_id>_*` blocks owned by one External plugin.
fn enforce_plugin_byte_quota(file_node: &FileNode, plugin_id: &str) -> Result<(), CoreError> {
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

/// Converts an owned [`ConfigValue`] into a `NOM Base 1.0.0` [`FieldNode`], returning `None` for empty lists.
fn option_into_field(scope: &ConfigScope, key: &str, value: ConfigValue) -> Option<FieldNode> {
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
fn option_to_field(scope: &ConfigScope, key: &str, value: &ConfigValue) -> Option<FieldNode> {
    option_into_field(scope, key, value.clone())
}

/// Overlays `source` members onto `target` by field name / sub-block ID for duplicate scope folding.
fn overlay_block_children(target: &mut Vec<BlockMember>, source: &[BlockMember]) {
    let mut slots: Vec<Option<BlockMember>> =
        Vec::with_capacity(target.len().saturating_add(source.len()));
    let mut field_indices: BTreeMap<String, usize> = BTreeMap::new();
    let mut sub_block_indices: BTreeMap<String, usize> = BTreeMap::new();

    for member in target.drain(..) {
        let slot_index = slots.len();
        match &member {
            BlockMember::Field(field) => {
                field_indices.insert(field.name.clone(), slot_index);
            }
            BlockMember::SubBlock(sub_block) => {
                sub_block_indices.insert(sub_block.id.clone(), slot_index);
            }
        }
        slots.push(Some(member));
    }

    for member in source {
        apply_overlay_member(
            member,
            &mut slots,
            &mut field_indices,
            &mut sub_block_indices,
        );
    }

    target.extend(slots.into_iter().flatten());
}

/// Replaces an existing Field with the same name or appends `field`.
fn replace_or_push_field(children: &mut Vec<BlockMember>, field: FieldNode) {
    if let Some(existing) = children.iter_mut().find(
        |member| matches!(member, BlockMember::Field(previous) if previous.name == field.name),
    ) {
        *existing = BlockMember::Field(field);
    } else {
        children.push(BlockMember::Field(field));
    }
}

/// Sort key placing Core module blocks (group 0) before Plugin blocks (group 1), alphabetically.
fn scope_sort_key(directive: &str) -> (u8, &str) {
    let group = u8::from(directive.contains('_'));
    (group, directive)
}

/// Sorts direct Fields then Nested Sub-Blocks canonically inside a modified block (`STRAT-CONFIG-014`).
fn sort_block_members_canonical(block: &mut BlockNode) {
    let preserve_sub_block_order = block.directive == "vaults";
    let mut fields = Vec::new();
    let mut sub_blocks = Vec::new();
    for member in block.children.drain(..) {
        match member {
            BlockMember::Field(field) => fields.push(field),
            BlockMember::SubBlock(mut sub_block) => {
                sort_block_members_canonical(&mut sub_block);
                sub_blocks.push(sub_block);
            }
        }
    }
    fields.sort_unstable_by(|left, right| left.name.as_bytes().cmp(right.name.as_bytes()));
    if !preserve_sub_block_order {
        sub_blocks.sort_unstable_by(|left, right| {
            left.directive
                .as_bytes()
                .cmp(right.directive.as_bytes())
                .then_with(|| left.id.as_bytes().cmp(right.id.as_bytes()))
        });
    }
    for field in fields {
        block.children.push(BlockMember::Field(field));
    }
    for sub_block in sub_blocks {
        block.children.push(BlockMember::SubBlock(sub_block));
    }
}

#[cfg(test)]
mod tests {
    use super::super::types::MAX_CONFIG_STRING_BYTES;
    use super::*;

    #[test]
    fn minimal_config_serializes_as_canonical_nom_base_1_0_0_and_roundtrips() {
        let now = NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid timestamp");
        let mut stored = StoredConfigFile::new_minimal(ConfigTier::Device, now);
        let initial_raw = stored.to_canonical_nom().expect("serialize minimal");
        assert!(initial_raw.starts_with("NOM 1.0.0\n\nconfig "));
        assert!(initial_raw.contains("    config_spec 0.8.0\n    tier device\n"));

        let server_scope = ConfigScope::module("server").expect("server");
        stored
            .set_option(
                &server_scope,
                "auto_start",
                ConfigValue::Bool(true),
                false,
                now,
            )
            .expect("set auto_start");
        stored
            .set_file_handler("7z", Some(("external", None)), now)
            .expect("set 7z handler");
        stored
            .set_file_handler("pdf", Some(("plugin", Some("pdf"))), now)
            .expect("set pdf handler");

        let rendered = stored.to_canonical_nom().expect("serialize populated");
        assert!(rendered.contains("    file-handling "));
        assert!(rendered.contains("        handler 7z {\n            action external\n        }\n"));
        assert!(rendered.contains("        handler pdf {\n            action plugin\n            plugin_id pdf\n        }\n"));
        assert!(rendered.contains("    server "));
        assert!(rendered.contains("        auto_start true\n"));

        let reparsed =
            StoredConfigFile::parse_strict_bytes(rendered.as_bytes(), Some(ConfigTier::Device))
                .expect("reparse strict");
        assert_eq!(reparsed, stored);

        let effective = reparsed.to_effective_document();
        assert_eq!(effective.get_bool(&server_scope, "auto_start"), Some(true));
        let file_handling_scope = ConfigScope::module("file-handling").expect("file-handling");
        assert_eq!(
            effective.get_str(&file_handling_scope, "7z"),
            Some("external")
        );
        assert_eq!(
            effective.get_str(&file_handling_scope, "pdf"),
            Some("plugin:pdf")
        );
    }

    #[test]
    fn enforces_external_plugin_byte_quota_and_loopback_bind_address() {
        let now = NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid timestamp");
        let mut stored = StoredConfigFile::new_minimal(ConfigTier::Device, now);
        let server_scope = ConfigScope::module("server").expect("server");
        assert!(matches!(
            stored.set_option(
                &server_scope,
                "bind_address",
                ConfigValue::String("0.0.0.0:3847".to_owned()),
                false,
                now
            ),
            Err(CoreError::ConfigInvalidValue { .. })
        ));

        let external_scope = ConfigScope::plugin("sample").expect("sample");
        let big = "a".repeat(MAX_CONFIG_STRING_BYTES);
        for index in 0..3 {
            let key = format!("chunk_{index}");
            stored
                .set_option(
                    &external_scope,
                    &key,
                    ConfigValue::String(big.clone()),
                    true,
                    now,
                )
                .expect("under 16 KiB quota");
        }
        assert!(matches!(
            stored.set_option(
                &external_scope,
                "chunk_overflow",
                ConfigValue::String(big),
                true,
                now
            ),
            Err(CoreError::ConfigValueTooLarge {
                max_length: MAX_PLUGIN_CONFIG_BYTES,
                ..
            })
        ));
    }

    #[test]
    fn folds_duplicate_scopes_on_read_and_rejects_them_on_raw_save() {
        let duplicated = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-05T12:10:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    editor 3xN9rT 2026-12-05T12:00:00Z {\n",
            "        auto_indent false\n",
            "        tab_width 2\n",
            "    }\n\n",
            "    editor 8pQr2m 2026-12-05T12:05:00Z {\n",
            "        tab_width 6\n",
            "    }\n",
            "}\n",
        );

        assert!(matches!(
            StoredConfigFile::parse_strict_raw(duplicated, Some(ConfigTier::Device)),
            Err(CoreError::ConfigInvalidScope)
        ));

        let loaded =
            StoredConfigFile::parse_strict_bytes(duplicated.as_bytes(), Some(ConfigTier::Device))
                .expect("read-only load must fold duplicate scopes");
        let effective = loaded.to_effective_document();
        let editor_scope = ConfigScope::module("editor").expect("editor");
        assert_eq!(
            effective.get_bool(&editor_scope, "auto_indent"),
            Some(false)
        );
        assert_eq!(effective.get_i64(&editor_scope, "tab_width"), Some(6));

        let mut consolidated = loaded;
        let now = NomUtcTimestamp::parse_strict("2026-12-05T12:15:00Z").expect("valid timestamp");
        assert!(!consolidated
            .remove_option(&editor_scope, "missing_key", now)
            .expect("removing absent option must succeed"));
        assert!(consolidated
            .remove_option(&editor_scope, "auto_indent", now)
            .expect("removing present option must succeed"));
        let post_effective = consolidated.to_effective_document();
        assert_eq!(post_effective.get_i64(&editor_scope, "tab_width"), Some(6));
    }
}
