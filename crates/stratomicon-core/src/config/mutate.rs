// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Sync-aware `STRAT-CONFIG 0.8.0` generic AST scope, option, timestamp, and duplicate-folding mutations.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::{ArgumentToken, BlockMember, BlockNode, FieldNode};
use stratomicon_library::{generate_unique_block_id, is_valid_entity_id, NomUtcTimestamp};

use crate::error::CoreError;
use crate::runtime::VaultPath;

use super::builders::{
    append_host_permission_fields, append_wasm_approval_fields, build_handler_sub_block,
    build_plugin_policies_children, build_vault_registry_children, enforce_plugin_byte_quota,
    option_into_field, option_to_field,
};
use super::codec::{
    compare_duplicate_scope_blocks, parse_plugin_policy_sub_block, StoredConfigFile,
};
use super::types::{
    ConfigScope, ConfigTier, ConfigValue, StoredPluginPolicy, StoredVaultRecord,
    MAX_CONFIG_LIST_ITEMS, MAX_CONFIG_SCOPES, MAX_KNOWN_VAULTS,
};
use super::validation::{
    ensure_tier_allows_directive, ensure_tier_allows_option, is_tier_allowed_for_option,
    is_valid_file_handling_key, is_valid_link_handling_key, is_valid_option_key_for_directive,
    is_valid_plugin_namespace, parse_field_to_config_value, ribbon_order_entry_plugin_id,
    scope_to_directive, split_file_handler_value, validate_config_bounds,
    validate_core_option_value, validate_option_entry, MAX_BLOCKS_PER_PLUGIN,
};

/// Targeted revocation applied to an active `tier vault_local` `plugins` override so explicit
/// user revocations take durable effect without modifying unrelated `vault_local` settings.
#[derive(Clone, Copy)]
pub(crate) enum VaultLocalPluginPolicyRevocation<'a> {
    /// Remove a `vault_local` `allow_external true` grant while leaving explicit denies intact.
    AllowExternal,
    /// Clear `vault_local` host-permission grants and SHA-256 pins for `plugin_id` so the
    /// updated device approval and current package digest take deterministic effect.
    HostPermissions {
        /// Canonical plugin identifier targeted by the host-permission update.
        plugin_id: &'a str,
    },
    /// Remove a `vault_local` `enabled true` override for `plugin_id` while leaving explicit denies intact.
    PluginEnabled {
        /// Canonical plugin identifier being disabled.
        plugin_id: &'a str,
    },
    /// Remove a `vault_local` `wasm_approved true` grant and SHA-256 pin for `plugin_id`
    /// while leaving explicit `wasm_approved false` denies intact.
    WasmApproval {
        /// Canonical plugin identifier whose WASM approval is updated or revoked.
        plugin_id: &'a str,
    },
}

/// Mutable slot accumulator tracking active fields and sub-blocks during duplicate scope folding.
struct OverlayAccumulator {
    field_indices: BTreeMap<String, Vec<usize>>,
    preserve_repeatable_fields: bool,
    slots: Vec<Option<BlockMember>>,
    sub_block_indices: BTreeMap<String, usize>,
}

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

    /// Removes `app.ribbon_order` entries belonging to any plugin ID in `plugin_ids`,
    /// preserving unrelated entries and returning `Ok(true)` only when the list changed.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when updating or validating the `app` scope fails.
    pub(crate) fn prune_ribbon_order_plugins(
        &mut self,
        plugin_ids: &BTreeSet<String>,
        now: NomUtcTimestamp,
    ) -> Result<bool, CoreError> {
        if plugin_ids.is_empty() || self.tier != ConfigTier::Device {
            return Ok(false);
        }
        let app_scope = ConfigScope::Module("app".to_owned());
        let current_items = match self.read_scope_options(&app_scope).remove("ribbon_order") {
            Some(ConfigValue::StringList(items)) => items,
            Some(ConfigValue::String(single)) => vec![single],
            _ => return Ok(false),
        };
        if current_items.is_empty() {
            return Ok(false);
        }
        let mut retained = Vec::with_capacity(current_items.len());
        let mut seen = BTreeSet::new();
        let mut removed_any = false;
        for entry in current_items {
            match ribbon_order_entry_plugin_id(&entry) {
                Some(owner) if plugin_ids.contains(owner) => {
                    removed_any = true;
                }
                Some(_) => {
                    if retained.len() < MAX_CONFIG_LIST_ITEMS && seen.insert(entry.clone()) {
                        retained.push(entry);
                    }
                }
                None => {}
            }
        }
        if !removed_any {
            return Ok(false);
        }
        if retained.is_empty() {
            let _ = self.remove_option(&app_scope, "ribbon_order", now)?;
        } else {
            self.set_option(
                &app_scope,
                "ribbon_order",
                ConfigValue::StringList(retained),
                false,
                now,
            )?;
        }
        Ok(true)
    }

    /// Removes a single option (or `handler <ext>` sub-block in `file-handling`) from `scope`,
    /// pruning empty blocks and updating timestamps (`NOM-SYNC-005`).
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
        if !is_valid_option_key_for_directive(&directive, key) {
            return Err(CoreError::ConfigInvalidKey);
        }
        self.consolidate_duplicate_scope(&directive, now)?;

        let Some(index) = self.find_block_index(&directive) else {
            return Ok(false);
        };
        let previous_len = self.file_node.entity.blocks[index].children.len();
        if matches!(directive.as_str(), "file-handling" | "link-handling") {
            self.file_node.entity.blocks[index]
                .children
                .retain(|member| {
                    !matches!(
                        member,
                        BlockMember::SubBlock(sub_block)
                            if sub_block.directive == "handler" && sub_block.id == key
                    )
                });
        } else {
            self.file_node.entity.blocks[index]
                .children
                .retain(|member| !matches!(member, BlockMember::Field(field) if field.name == key));
        }
        if self.file_node.entity.blocks[index].children.len() == previous_len {
            validate_config_bounds(&self.file_node)?;
            return Ok(false);
        }

        if self.file_node.entity.blocks[index].children.is_empty() {
            let _ = self.file_node.entity.blocks.remove(index);
            self.advance_entity_modified(now)?;
        } else {
            sort_block_members_canonical(&mut self.file_node.entity.blocks[index]);
            advance_block_modified(&mut self.file_node.entity.blocks[index], now)?;
        }
        validate_config_bounds(&self.file_node)?;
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

        if matches!(directive.as_str(), "file-handling" | "link-handling") {
            return self.replace_handler_section(&directive, options, now);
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

    /// Surgically revokes a conflicting grant inside a `tier vault_local` `plugins` block while
    /// preserving every unrelated `vault_local` option, explicit deny, and plugin sub-block.
    ///
    /// Returns `Ok(true)` only when this `vault_local` AST actually changed.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `self.tier` is not [`ConfigTier::VaultLocal`] or bounds fail.
    pub(crate) fn revoke_vault_local_plugin_policy(
        &mut self,
        revocation: VaultLocalPluginPolicyRevocation<'_>,
        now: NomUtcTimestamp,
    ) -> Result<bool, CoreError> {
        if self.tier != ConfigTier::VaultLocal {
            return Err(CoreError::ConfigScopeForbidden);
        }
        self.consolidate_duplicate_scope("plugins", now)?;
        let Some(block_index) = self.find_block_index("plugins") else {
            return Ok(false);
        };
        let changed = {
            let block = &mut self.file_node.entity.blocks[block_index];
            apply_vault_local_plugin_revocation(block, revocation)
        };
        if !changed {
            return Ok(false);
        }
        if self.file_node.entity.blocks[block_index]
            .children
            .is_empty()
        {
            let _ = self.file_node.entity.blocks.remove(block_index);
            self.advance_entity_modified(now)?;
        } else {
            sort_block_members_canonical(&mut self.file_node.entity.blocks[block_index]);
            advance_block_modified(&mut self.file_node.entity.blocks[block_index], now)?;
        }
        validate_config_bounds(&self.file_node)?;
        Ok(true)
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
        if !is_valid_file_handling_key(extension_key) {
            return Err(CoreError::ConfigInvalidKey);
        }
        self.set_handler_entry("file-handling", extension_key, override_spec, now)
    }

    /// Sets or clears one `handler <target>` Nested Sub-Block inside `link-handling`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when bounds or validation fail.
    pub(crate) fn set_link_handler(
        &mut self,
        target_key: &str,
        override_spec: Option<(&str, Option<&str>)>,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        ensure_tier_allows_directive(self.tier, "link-handling")?;
        if !is_valid_link_handling_key(target_key) {
            return Err(CoreError::ConfigInvalidKey);
        }
        self.set_handler_entry("link-handling", target_key, override_spec, now)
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

        if matches!(directive.as_str(), "file-handling" | "link-handling") {
            return self.set_handler_from_string_option(&directive, key, &value, now);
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

        let children =
            build_plugin_policies_children(self.tier, allow_external, wasm_enabled, policies);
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
        if vaults.len() > MAX_KNOWN_VAULTS {
            return Err(CoreError::VaultLimitExceeded {
                max_vaults: MAX_KNOWN_VAULTS,
            });
        }
        if let Some(active) = active_id {
            if !is_valid_entity_id(active) {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
        }
        let mut seen_ids = BTreeSet::new();
        for record in vaults {
            if !is_valid_entity_id(&record.id) || !seen_ids.insert(record.id.as_str()) {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
            if record.path.trim().is_empty() || VaultPath::parse(&record.path).is_err() {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
        }
        self.consolidate_duplicate_scope("vaults", now)?;

        if vaults.is_empty() {
            if let Some(index) = self.find_block_index("vaults") {
                let _ = self.file_node.entity.blocks.remove(index);
                self.advance_entity_modified(now)?;
            }
            return Ok(());
        }

        let children = build_vault_registry_children(vaults, active_id);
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
        let preserve_repeatable_fields = directive.contains("::");
        let mut merged_children = Vec::new();
        for &block_index in &ordered_indices {
            overlay_block_children(
                &mut merged_children,
                &self.file_node.entity.blocks[block_index].children,
                directive,
                self.tier,
                preserve_repeatable_fields,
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
        if let Some((plugin_id, _)) = directive.split_once("::") {
            let plugin_block_count = self
                .file_node
                .entity
                .blocks
                .iter()
                .filter(|block| {
                    block
                        .directive
                        .split_once("::")
                        .is_some_and(|(existing_plugin_id, _)| existing_plugin_id == plugin_id)
                })
                .count();
            if plugin_block_count >= MAX_BLOCKS_PER_PLUGIN {
                return Err(CoreError::ConfigMaxScopesExceeded {
                    max_scopes: MAX_BLOCKS_PER_PLUGIN,
                });
            }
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
            attributes: BTreeMap::new(),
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

    /// Replaces `file-handling` or `link-handling` `handler` sub-blocks from a flat map.
    fn replace_handler_section(
        &mut self,
        directive: &str,
        options: &BTreeMap<String, ConfigValue>,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        let mut children = Vec::with_capacity(options.len());
        for (entry_key, value) in options {
            let ConfigValue::String(raw_handler) = value else {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            };
            let (action, plugin_id) = split_file_handler_value(raw_handler)?;
            children.push(BlockMember::SubBlock(build_handler_sub_block(
                entry_key, action, plugin_id,
            )));
        }
        self.replace_block_children_exact(directive, children, now)?;
        validate_config_bounds(&self.file_node)
    }

    /// Sets or clears one `handler <entry_key>` Nested Sub-Block inside `file-handling` or `link-handling`.
    fn set_handler_entry(
        &mut self,
        directive: &str,
        entry_key: &str,
        override_spec: Option<(&str, Option<&str>)>,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        self.consolidate_duplicate_scope(directive, now)?;

        let Some((action, plugin_id)) = override_spec else {
            let Some(index) = self.find_block_index(directive) else {
                return Ok(());
            };
            let block = &mut self.file_node.entity.blocks[index];
            let previous_len = block.children.len();
            block.children.retain(|member| {
                !matches!(
                    member,
                    BlockMember::SubBlock(sub_block)
                        if sub_block.directive == "handler" && sub_block.id == entry_key
                )
            });
            if block.children.len() == previous_len {
                validate_config_bounds(&self.file_node)?;
                return Ok(());
            }
            if block.children.is_empty() {
                let _ = self.file_node.entity.blocks.remove(index);
                self.advance_entity_modified(now)?;
            } else {
                advance_block_modified(block, now)?;
            }
            return validate_config_bounds(&self.file_node);
        };

        let sub_block = build_handler_sub_block(entry_key, action, plugin_id);
        self.upsert_sub_block_in_scope(directive, sub_block, now)?;
        validate_config_bounds(&self.file_node)
    }

    /// Updates one `file-handling` or `link-handling` entry from a flat string value.
    fn set_handler_from_string_option(
        &mut self,
        directive: &str,
        entry_key: &str,
        value: &ConfigValue,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        let ConfigValue::String(raw_handler) = value else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        let (action, plugin_id) = split_file_handler_value(raw_handler)?;
        if directive == "link-handling" {
            self.set_link_handler(entry_key, Some((action, plugin_id)), now)
        } else {
            self.set_file_handler(entry_key, Some((action, plugin_id)), now)
        }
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

/// Overlays one [`BlockMember`] into `state` using `O(log N)` map lookups by field name or
/// sub-block ID, merging matching `(directive, id)` sub-blocks recursively per `STRAT-CONFIG-014`
/// while preserving repeatable plugin fields as whole sequences and sanitizing coupled policy and
/// file-handler sub-block groups.
fn apply_overlay_member(
    member: &BlockMember,
    parent_directive: &str,
    tier: ConfigTier,
    state: &mut OverlayAccumulator,
) {
    match member {
        BlockMember::Field(field) => {
            if state.preserve_repeatable_fields {
                if let Some(previous_indices) = state.field_indices.remove(&field.name) {
                    for previous_index in previous_indices {
                        state.slots[previous_index] = None;
                    }
                }
                state.slots.push(Some(BlockMember::Field(field.clone())));
            } else if is_valid_core_overlay_field(parent_directive, tier, field) {
                if let Some(existing_index) = state
                    .field_indices
                    .get(&field.name)
                    .and_then(|indices| indices.first())
                    .copied()
                {
                    state.slots[existing_index] = Some(BlockMember::Field(field.clone()));
                } else {
                    let slot_index = state.slots.len();
                    state
                        .field_indices
                        .insert(field.name.clone(), vec![slot_index]);
                    state.slots.push(Some(BlockMember::Field(field.clone())));
                }
            }
        }
        BlockMember::SubBlock(sub_block) => {
            if parent_directive == "plugins" && sub_block.directive == "plugin" {
                overlay_plugin_policy_sub_block(
                    sub_block,
                    tier,
                    &mut state.slots,
                    &mut state.sub_block_indices,
                );
                return;
            }
            if matches!(parent_directive, "file-handling" | "link-handling")
                && sub_block.directive == "handler"
            {
                overlay_file_handler_sub_block(
                    sub_block,
                    tier,
                    &mut state.slots,
                    &mut state.sub_block_indices,
                );
                return;
            }
            if let Some(&previous_index) = state.sub_block_indices.get(&sub_block.id) {
                if let Some(BlockMember::SubBlock(existing)) = state.slots[previous_index].as_mut()
                {
                    if existing.directive == sub_block.directive {
                        overlay_block_children(
                            &mut existing.children,
                            &sub_block.children,
                            &existing.directive,
                            tier,
                            state.preserve_repeatable_fields,
                        );
                        return;
                    }
                }
                state.slots[previous_index] = None;
            }
            let slot_index = state.slots.len();
            state
                .sub_block_indices
                .insert(sub_block.id.clone(), slot_index);
            state
                .slots
                .push(Some(BlockMember::SubBlock(sub_block.clone())));
        }
    }
}

/// Applies one targeted [`VaultLocalPluginPolicyRevocation`] directly onto a consolidated
/// `vault_local` `plugins` Top-Level Block, returning true when any field or sub-block changed.
fn apply_vault_local_plugin_revocation(
    block: &mut BlockNode,
    revocation: VaultLocalPluginPolicyRevocation<'_>,
) -> bool {
    match revocation {
        VaultLocalPluginPolicyRevocation::AllowExternal => {
            let previous_len = block.children.len();
            block.children.retain(|member| {
                !matches!(
                    member,
                    BlockMember::Field(field)
                        if field.name == "allow_external" && field_has_bare_bool(field, true)
                )
            });
            block.children.len() != previous_len
        }
        VaultLocalPluginPolicyRevocation::PluginEnabled { plugin_id } => {
            mutate_plugin_policy_sub_block(block, plugin_id, |sub_children| {
                let previous_len = sub_children.len();
                sub_children.retain(|member| {
                    !matches!(
                        member,
                        BlockMember::Field(field)
                            if field.name == "enabled" && field_has_bare_bool(field, true)
                    )
                });
                sub_children.len() != previous_len
            })
        }
        VaultLocalPluginPolicyRevocation::WasmApproval { plugin_id } => {
            mutate_plugin_policy_sub_block(block, plugin_id, |sub_children| {
                let has_explicit_deny = sub_children.iter().any(|member| {
                    matches!(
                        member,
                        BlockMember::Field(field)
                            if field.name == "wasm_approved" && field_has_bare_bool(field, false)
                    )
                });
                if has_explicit_deny {
                    return false;
                }
                let has_grant_or_pin = sub_children.iter().any(|member| {
                    matches!(
                        member,
                        BlockMember::Field(field)
                            if (field.name == "wasm_approved" && field_has_bare_bool(field, true))
                                || matches!(field.name.as_str(), "wasm_sha256" | "wasm_approved_at")
                    )
                });
                if !has_grant_or_pin {
                    return false;
                }
                let previous_len = sub_children.len();
                strip_direct_fields(
                    sub_children,
                    &["wasm_approved", "wasm_sha256", "wasm_approved_at"],
                );
                sub_children.len() != previous_len
            })
        }
        VaultLocalPluginPolicyRevocation::HostPermissions { plugin_id } => {
            mutate_plugin_policy_sub_block(block, plugin_id, |sub_children| {
                let previous_len = sub_children.len();
                strip_direct_fields(
                    sub_children,
                    &[
                        "approved_permissions",
                        "permissions_sha256",
                        "permissions_approved_at",
                    ],
                );
                sub_children.len() != previous_len
            })
        }
    }
}

/// Returns true when `field` carries a single `BareWord` matching `expected`.
fn field_has_bare_bool(field: &FieldNode, expected: bool) -> bool {
    let target = if expected { "true" } else { "false" };
    matches!(
        field.arguments.as_slice(),
        [ArgumentToken::BareWord(token)] if token == target
    )
}

/// Returns true when `field_name` belongs to a coupled SHA-256-pinned plugin approval group.
fn is_plugin_approval_group_field(field_name: &str) -> bool {
    matches!(
        field_name,
        "approved_permissions"
            | "permissions_approved_at"
            | "permissions_sha256"
            | "wasm_approved"
            | "wasm_approved_at"
            | "wasm_sha256"
    )
}

/// Returns true when `field` inside a Core block (`parent_directive`, `tier`) is valid to retain
/// during duplicate-scope consolidation without clobbering prior valid fields or breaking raw save.
fn is_valid_core_overlay_field(
    parent_directive: &str,
    tier: ConfigTier,
    field: &FieldNode,
) -> bool {
    match parent_directive {
        "file-handling" | "link-handling" => false,
        "handler" => true,
        "plugin" => {
            is_valid_option_key_for_directive("plugin", &field.name)
                && parse_field_to_config_value(field).is_some_and(|value| value.validate().is_ok())
        }
        "vault" => {
            if field.name == "path" {
                matches!(
                    field.arguments.as_slice(),
                    [ArgumentToken::QuotedString(text)]
                        if !text.trim().is_empty() && VaultPath::parse(text).is_ok()
                )
            } else {
                is_valid_option_key_for_directive("vault", &field.name)
                    && parse_field_to_config_value(field)
                        .is_some_and(|value| value.validate().is_ok())
            }
        }
        "vaults" => {
            if field.name == "active_id" {
                matches!(
                    field.arguments.as_slice(),
                    [ArgumentToken::BareWord(raw)] if is_valid_entity_id(raw)
                )
            } else {
                is_valid_option_key_for_directive("vaults", &field.name)
                    && parse_field_to_config_value(field)
                        .is_some_and(|value| value.validate().is_ok())
            }
        }
        _ => {
            is_tier_allowed_for_option(tier, parent_directive, &field.name)
                && is_valid_option_key_for_directive(parent_directive, &field.name)
                && parse_field_to_config_value(field).is_some_and(|value| {
                    value.validate().is_ok()
                        && validate_core_option_value(parent_directive, &field.name, &value).is_ok()
                })
        }
    }
}

/// Mutates every matching `plugin <plugin_id>` sub-block inside `plugins`, pruning empty sub-blocks.
fn mutate_plugin_policy_sub_block(
    plugins_block: &mut BlockNode,
    plugin_id: &str,
    mut mutate: impl FnMut(&mut Vec<BlockMember>) -> bool,
) -> bool {
    let mut changed = false;
    plugins_block.children.retain_mut(|member| {
        let BlockMember::SubBlock(sub_block) = member else {
            return true;
        };
        if sub_block.directive != "plugin" || sub_block.id != plugin_id {
            return true;
        }
        if mutate(&mut sub_block.children) {
            changed = true;
        }
        !sub_block.children.is_empty()
    });
    changed
}

/// Overlays `source` members onto `target` by field name / sub-block ID for duplicate scope folding.
fn overlay_block_children(
    target: &mut Vec<BlockMember>,
    source: &[BlockMember],
    parent_directive: &str,
    tier: ConfigTier,
    preserve_repeatable_fields: bool,
) {
    let mut state = OverlayAccumulator {
        field_indices: BTreeMap::new(),
        preserve_repeatable_fields,
        slots: Vec::with_capacity(target.len().saturating_add(source.len())),
        sub_block_indices: BTreeMap::new(),
    };

    for member in target.drain(..) {
        let slot_index = state.slots.len();
        match &member {
            BlockMember::Field(field) => {
                if preserve_repeatable_fields {
                    state
                        .field_indices
                        .entry(field.name.clone())
                        .or_default()
                        .push(slot_index);
                } else if let Some(previous_indices) = state
                    .field_indices
                    .insert(field.name.clone(), vec![slot_index])
                {
                    for previous_index in previous_indices {
                        state.slots[previous_index] = None;
                    }
                }
            }
            BlockMember::SubBlock(sub_block) => {
                if let Some(previous_index) = state
                    .sub_block_indices
                    .insert(sub_block.id.clone(), slot_index)
                {
                    state.slots[previous_index] = None;
                }
            }
        }
        state.slots.push(Some(member));
    }

    for member in source {
        apply_overlay_member(member, parent_directive, tier, &mut state);
    }

    target.extend(state.slots.into_iter().flatten());
}

/// Overlays one `file-handling` -> `handler <ext>` sub-block, ignoring incomplete or invalid
/// handler pairs and clearing stale `action`/`plugin_id` fields on valid override.
fn overlay_file_handler_sub_block(
    sub_block: &BlockNode,
    tier: ConfigTier,
    slots: &mut Vec<Option<BlockMember>>,
    sub_block_indices: &mut BTreeMap<String, usize>,
) {
    let (sanitized_children, has_valid_action) = sanitize_file_handler_sub_block(sub_block);
    if let Some(&previous_index) = sub_block_indices.get(&sub_block.id) {
        if let Some(BlockMember::SubBlock(existing)) = slots[previous_index].as_mut() {
            if existing.directive == sub_block.directive {
                if has_valid_action {
                    strip_direct_fields(&mut existing.children, &["action", "plugin_id"]);
                }
                overlay_block_children(
                    &mut existing.children,
                    &sanitized_children,
                    &existing.directive,
                    tier,
                    false,
                );
                return;
            }
        }
        if !has_valid_action {
            return;
        }
        slots[previous_index] = None;
    } else if !has_valid_action {
        return;
    }
    let mut normalized_children = Vec::new();
    overlay_block_children(
        &mut normalized_children,
        &sanitized_children,
        &sub_block.directive,
        tier,
        false,
    );
    let slot_index = slots.len();
    sub_block_indices.insert(sub_block.id.clone(), slot_index);
    slots.push(Some(BlockMember::SubBlock(BlockNode {
        attributes: BTreeMap::new(),
        children: normalized_children,
        directive: sub_block.directive.clone(),
        id: sub_block.id.clone(),
        modified: sub_block.modified,
        span: sub_block.span,
    })));
}

/// Overlays one `plugins` -> `plugin <id>` sub-block with policy-aware fail-closed sanitization so
/// consolidation never collapses duplicate fields into valid pins or marries orphan SHA-256 digests.
fn overlay_plugin_policy_sub_block(
    sub_block: &BlockNode,
    tier: ConfigTier,
    slots: &mut Vec<Option<BlockMember>>,
    sub_block_indices: &mut BTreeMap<String, usize>,
) {
    let (sanitized_children, has_wasm_approved, has_approved_permissions) =
        sanitize_plugin_policy_sub_block(sub_block, tier);
    if let Some(&previous_index) = sub_block_indices.get(&sub_block.id) {
        if let Some(BlockMember::SubBlock(existing)) = slots[previous_index].as_mut() {
            if existing.directive == sub_block.directive {
                if has_wasm_approved {
                    strip_direct_fields(
                        &mut existing.children,
                        &["wasm_approved", "wasm_sha256", "wasm_approved_at"],
                    );
                }
                if has_approved_permissions {
                    strip_direct_fields(
                        &mut existing.children,
                        &[
                            "approved_permissions",
                            "permissions_sha256",
                            "permissions_approved_at",
                        ],
                    );
                }
                overlay_block_children(
                    &mut existing.children,
                    &sanitized_children,
                    &existing.directive,
                    tier,
                    false,
                );
                return;
            }
        }
        slots[previous_index] = None;
    }
    let mut normalized_children = Vec::new();
    overlay_block_children(
        &mut normalized_children,
        &sanitized_children,
        &sub_block.directive,
        tier,
        false,
    );
    let slot_index = slots.len();
    sub_block_indices.insert(sub_block.id.clone(), slot_index);
    slots.push(Some(BlockMember::SubBlock(BlockNode {
        attributes: BTreeMap::new(),
        children: normalized_children,
        directive: sub_block.directive.clone(),
        id: sub_block.id.clone(),
        modified: sub_block.modified,
        span: sub_block.span,
    })));
}

/// Replaces all sibling Fields matching `field.name` with a single `field`, or appends `field`.
fn replace_or_push_field(children: &mut Vec<BlockMember>, field: FieldNode) {
    let target_name = field.name.clone();
    let mut replacement = Some(field);
    children.retain_mut(|member| match member {
        BlockMember::Field(existing) if existing.name == target_name => {
            if let Some(next_field) = replacement.take() {
                *existing = next_field;
                true
            } else {
                false
            }
        }
        BlockMember::Field(_) | BlockMember::SubBlock(_) => true,
    });
    if let Some(next_field) = replacement {
        children.push(BlockMember::Field(next_field));
    }
}

/// Sanitizes one `handler <ext>` sub-block's children, returning `(children, has_valid_action)`.
fn sanitize_file_handler_sub_block(sub_block: &BlockNode) -> (Vec<BlockMember>, bool) {
    let mut action_field: Option<&FieldNode> = None;
    let mut plugin_id_field: Option<&FieldNode> = None;
    let mut has_duplicate_handler_field = false;
    let mut other_children = Vec::new();

    for member in &sub_block.children {
        match member {
            BlockMember::Field(field) if field.name == "action" => {
                if action_field.is_some() {
                    has_duplicate_handler_field = true;
                } else {
                    action_field = Some(field);
                }
            }
            BlockMember::Field(field) if field.name == "plugin_id" => {
                if plugin_id_field.is_some() {
                    has_duplicate_handler_field = true;
                } else {
                    plugin_id_field = Some(field);
                }
            }
            _ => other_children.push(member.clone()),
        }
    }

    if has_duplicate_handler_field {
        return (other_children, false);
    }
    let action_word = action_field.and_then(|field| match field.arguments.as_slice() {
        [ArgumentToken::BareWord(token)] => Some(token.as_str()),
        _ => None,
    });
    let plugin_id_word = plugin_id_field.and_then(|field| match field.arguments.as_slice() {
        [ArgumentToken::BareWord(token)] if is_valid_plugin_namespace(token) => {
            Some(token.as_str())
        }
        _ => None,
    });

    let mut sanitized = Vec::with_capacity(other_children.len() + 2);
    match (action_word, plugin_id_field, plugin_id_word) {
        (Some("external" | "none"), None, None) => {
            if let Some(field) = action_field {
                sanitized.push(BlockMember::Field(field.clone()));
            }
            sanitized.extend(other_children);
            (sanitized, true)
        }
        (Some("plugin"), Some(id_field), Some(_)) => {
            if let Some(field) = action_field {
                sanitized.push(BlockMember::Field(field.clone()));
            }
            sanitized.push(BlockMember::Field(id_field.clone()));
            sanitized.extend(other_children);
            (sanitized, true)
        }
        _ => (other_children, false),
    }
}

/// Sanitizes one `plugin <id>` sub-block using the exact fail-closed policy parser, returning
/// `(sanitized_children, wasm_approved_present, approved_permissions_present)`.
fn sanitize_plugin_policy_sub_block(
    sub_block: &BlockNode,
    tier: ConfigTier,
) -> (Vec<BlockMember>, bool, bool) {
    let parsed = parse_plugin_policy_sub_block(sub_block);
    let mut sanitized: Vec<BlockMember> = sub_block
        .children
        .iter()
        .filter(|member| {
            !matches!(
                member,
                BlockMember::Field(field)
                    if field.name == "enabled" || is_plugin_approval_group_field(&field.name)
            )
        })
        .cloned()
        .collect();
    if let Some(enabled) = parsed.enabled {
        sanitized.push(BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord(enabled.to_string())],
            name: "enabled".to_owned(),
            span: None,
        }));
    }
    append_host_permission_fields(&parsed, &mut sanitized);
    append_wasm_approval_fields(tier, &parsed, &mut sanitized);
    (
        sanitized,
        parsed.wasm_approved_present,
        parsed.approved_permissions_present,
    )
}

/// Sort key placing Core module blocks (group 0) before Plugin blocks (group 1), alphabetically.
fn scope_sort_key(directive: &str) -> (u8, &str) {
    let group = u8::from(directive.contains("::"));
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
    fields.sort_by(|left, right| left.name.as_bytes().cmp(right.name.as_bytes()));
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

/// Removes all direct [`BlockMember::Field`] entries matching any name in `field_names`.
fn strip_direct_fields(children: &mut Vec<BlockMember>, field_names: &[&str]) {
    children.retain(|member| {
        !matches!(
            member,
            BlockMember::Field(field) if field_names.contains(&field.name.as_str())
        )
    });
}

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;

    use super::super::types::{ConfigTier, MAX_CONFIG_STRING_BYTES};
    use super::super::validation::MAX_PLUGIN_CONFIG_BYTES;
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
        for bad_address in ["0.0.0.0:3847", "127.0.0.1:0", "localhost:0", "[::1]:00"] {
            assert!(matches!(
                stored.set_option(
                    &server_scope,
                    "bind_address",
                    ConfigValue::String(bad_address.to_owned()),
                    false,
                    now
                ),
                Err(CoreError::ConfigInvalidValue { .. })
            ));
        }

        let editor_scope = ConfigScope::module("editor").expect("editor");
        for bad_tab in [0_i64, -2, 9] {
            assert!(matches!(
                stored.set_option(
                    &editor_scope,
                    "tab_width",
                    ConfigValue::Integer(bad_tab),
                    false,
                    now
                ),
                Err(CoreError::ConfigInvalidValue { .. })
            ));
        }

        let global_scope = ConfigScope::module("global").expect("global");
        for bad_lang in ["", "e", "en; rm -rf /", "en US"] {
            assert!(matches!(
                stored.set_option(
                    &global_scope,
                    "language",
                    ConfigValue::String(bad_lang.to_owned()),
                    false,
                    now
                ),
                Err(CoreError::ConfigInvalidValue { .. })
            ));
        }
        stored
            .set_option(
                &global_scope,
                "language",
                ConfigValue::String("en-US".to_owned()),
                false,
                now,
            )
            .expect("valid BCP-47 language must succeed");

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

    #[test]
    fn file_handling_set_and_remove_support_numeric_extensions_and_raw_save_validates_core_options()
    {
        let now = NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid timestamp");
        let mut stored = StoredConfigFile::new_minimal(ConfigTier::Device, now);
        let fh_scope = ConfigScope::module("file-handling").expect("file-handling");
        stored
            .set_option(
                &fh_scope,
                "7z",
                ConfigValue::String("external".to_owned()),
                false,
                now,
            )
            .expect("numeric extension 7z must be writable via set_option");
        stored
            .set_option(
                &fh_scope,
                "3gp",
                ConfigValue::String("none".to_owned()),
                false,
                now,
            )
            .expect("numeric extension 3gp must be writable via set_option");
        assert_eq!(
            stored.to_effective_document().get_str(&fh_scope, "7z"),
            Some("external")
        );
        assert!(stored
            .remove_option(&fh_scope, "7z", now)
            .expect("remove_option must remove file-handling handler 7z"));
        assert_eq!(
            stored.to_effective_document().get_str(&fh_scope, "7z"),
            None
        );
        assert_eq!(
            stored.to_effective_document().get_str(&fh_scope, "3gp"),
            Some("none")
        );

        let invalid_raws = [
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-05T12:10:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    server 3xN9rT 2026-12-05T12:00:00Z {\n",
                "        bind_address \"0.0.0.0:3847\"\n",
                "    }\n",
                "}\n",
            ),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-05T12:10:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    server 3xN9rT 2026-12-05T12:00:00Z {\n",
                "        bind_address \"127.0.0.1:0\"\n",
                "    }\n",
                "}\n",
            ),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-05T12:10:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    sync 3xN9rT 2026-12-05T12:00:00Z {\n",
                "        tombstone_retention_days -5\n",
                "    }\n",
                "}\n",
            ),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-05T12:10:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    logging 3xN9rT 2026-12-05T12:00:00Z {\n",
                "        level bogus\n",
                "    }\n",
                "}\n",
            ),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-05T12:10:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    plugins 3xN9rT 2026-12-05T12:00:00Z {\n",
                "        plugin sample-ext {\n",
                "            wasm_approved true\n",
                "        }\n",
                "    }\n",
                "}\n",
            ),
        ];
        for raw in invalid_raws {
            assert!(
                matches!(
                    StoredConfigFile::parse_strict_raw(raw, Some(ConfigTier::Device)),
                    Err(CoreError::ConfigInvalidValue { .. })
                ),
                "raw save must reject invalid Core config:\n{raw}"
            );
        }
    }

    #[test]
    fn raw_save_must_reject_sync_subblock_secrets_and_shadowed_insecure_http_flag() {
        let raw_subblock_secret = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    sync 3xN9rT 2026-12-06T12:00:00Z {\n",
            "        creds a1 {\n",
            "            webdav_password \"hunter2\"\n",
            "            api_key \"sk-secret\"\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        assert!(
            StoredConfigFile::parse_strict_raw(raw_subblock_secret, Some(ConfigTier::Device))
                .is_err()
        );

        let raw_shadowed_http = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    sync 3xN9rT 2026-12-06T12:00:00Z {\n",
            "        webdav_allow_insecure_local_http true\n",
            "        webdav_allow_insecure_local_http false\n",
            "        webdav_url \"http://127.0.0.1:8080/dav\"\n",
            "    }\n",
            "}\n",
        );
        assert!(
            StoredConfigFile::parse_strict_raw(raw_shadowed_http, Some(ConfigTier::Device))
                .is_err()
        );
    }

    #[test]
    fn duplicate_plugins_scope_consolidation_must_merge_sub_block_fields_recursively() {
        let sha = "a".repeat(64);
        let duplicated = format!(
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:10:00Z {{\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    plugins 3xN9rT 2026-12-06T12:00:00Z {{\n",
                "        plugin ext-a {{\n",
                "            enabled false\n",
                "        }}\n",
                "        plugin ext-b {{\n",
                "            approved_permissions system_fs:read\n",
                "            permissions_sha256 \"{sha}\"\n",
                "        }}\n",
                "    }}\n\n",
                "    plugins 8pQr2m 2026-12-06T12:05:00Z {{\n",
                "        plugin ext-a {{\n",
                "            wasm_approved true\n",
                "            wasm_sha256 \"{sha}\"\n",
                "        }}\n",
                "        plugin ext-b {{\n",
                "            approved_permissions system_fs:read os:launch\n",
                "        }}\n",
                "    }}\n",
                "}}\n",
            ),
            sha = sha
        );
        let mut stored =
            StoredConfigFile::parse_strict_bytes(duplicated.as_bytes(), Some(ConfigTier::Device))
                .expect("load duplicated plugins blocks");
        assert_eq!(stored.read_plugin_policies()["ext-a"].enabled, Some(false));
        assert_eq!(
            stored.read_plugin_policies()["ext-b"].permissions_sha256,
            None
        );

        let now = NomUtcTimestamp::parse_strict("2026-12-06T12:15:00Z").expect("timestamp");
        stored
            .set_option(
                &ConfigScope::module("plugins").expect("plugins"),
                "allow_external",
                ConfigValue::Bool(true),
                false,
                now,
            )
            .expect("set allow_external");
        let after = stored.read_plugin_policies();
        assert_eq!(after["ext-a"].enabled, Some(false));
        assert!(after["ext-a"].wasm_approved);
        assert_eq!(after["ext-a"].wasm_sha256.as_deref(), Some(sha.as_str()));
        assert_eq!(
            after["ext-b"].permissions_sha256, None,
            "consolidation must not attach older SHA-256 pin to newer unpinned permissions"
        );

        let duplicated_file_handling = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-06T12:10:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    file-handling 3xN9rT 2026-12-06T12:00:00Z {\n",
            "        handler pdf {\n",
            "            action plugin\n",
            "            plugin_id pdf\n",
            "        }\n",
            "    }\n\n",
            "    file-handling 8pQr2m 2026-12-06T12:05:00Z {\n",
            "        handler pdf {\n",
            "            action external\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        let mut stored_file_handling = StoredConfigFile::parse_strict_bytes(
            duplicated_file_handling.as_bytes(),
            Some(ConfigTier::Device),
        )
        .expect("load duplicated file-handling");
        stored_file_handling
            .set_file_handler("zip", Some(("none", None)), now)
            .expect("consolidate file-handling");
        let rendered_file_handling = stored_file_handling
            .to_canonical_nom()
            .expect("serialize consolidated file-handling");
        let reparsed_file_handling =
            StoredConfigFile::parse_strict_raw(&rendered_file_handling, Some(ConfigTier::Device))
                .expect(
                    "consolidated file-handling must not leave stale plugin_id on action external",
                );
        assert_eq!(
            reparsed_file_handling
                .to_effective_document()
                .get_module_str("file-handling", "pdf"),
            Some("external")
        );
    }

    #[test]
    fn plugins_validation_must_reject_direct_policy_lists_uppercase_keys_and_orphan_timestamps() {
        let now = NomUtcTimestamp::parse_strict("2026-12-06T12:00:00Z").expect("timestamp");
        let mut stored = StoredConfigFile::new_minimal(ConfigTier::Device, now);
        let plugins_scope = ConfigScope::module("plugins").expect("plugins");
        assert!(matches!(
            stored.set_option(
                &plugins_scope,
                "approved_external_wasm",
                ConfigValue::StringList(vec!["evil-a".to_owned(), "evil-b".to_owned()]),
                false,
                now,
            ),
            Err(CoreError::ConfigInvalidKey)
        ));
        assert!(matches!(
            stored.set_option(
                &plugins_scope,
                "disabled",
                ConfigValue::StringList(vec!["app-docs".to_owned()]),
                false,
                now,
            ),
            Err(CoreError::ConfigInvalidKey)
        ));

        for bad_raw in [
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    plugins 3xN9rT 2026-12-06T12:00:00Z {\n",
                "        BadKey true\n",
                "    }\n",
                "}\n",
            ),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    plugins 3xN9rT 2026-12-06T12:00:00Z {\n",
                "        plugin sample {\n",
                "            wasm_approved_at 2026-12-06T12:00:00Z\n",
                "        }\n",
                "    }\n",
                "}\n",
            ),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    plugins 3xN9rT 2026-12-06T12:00:00Z {\n",
                "        plugin sample {\n",
                "            permissions_approved_at 2026-12-06T12:00:00Z\n",
                "        }\n",
                "    }\n",
                "}\n",
            ),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    plugins 3xN9rT 2026-12-06T12:00:00Z {\n",
                "        plugin sample {\n",
                "            BadSubKey \"ok\"\n",
                "        }\n",
                "    }\n",
                "}\n",
            ),
        ] {
            assert!(
                StoredConfigFile::parse_strict_raw(bad_raw, Some(ConfigTier::Device)).is_err(),
                "must reject invalid plugins raw config:\n{bad_raw}"
            );
        }
    }

    #[test]
    fn sync_webdav_sync_mode_must_reject_whitespace_padded_values_at_validation() {
        let now = NomUtcTimestamp::parse_strict("2026-12-06T12:00:00Z").expect("timestamp");
        let mut stored = StoredConfigFile::new_minimal(ConfigTier::Device, now);
        let sync_scope = ConfigScope::module("sync").expect("sync");

        for padded in [" manual ", "\tinterval", "manual\n"] {
            let result = stored.set_option(
                &sync_scope,
                "webdav_sync_mode",
                ConfigValue::String(padded.to_owned()),
                false,
                now,
            );
            assert!(
                matches!(result, Err(CoreError::ConfigInvalidValue { .. })),
                "must reject padded webdav_sync_mode {padded:?}"
            );
        }
    }

    #[test]
    fn raw_save_must_reject_more_than_max_known_vaults_and_empty_vault_paths() {
        let mut raw = String::from(
            "NOM 1.0.0\n\nconfig 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n    config_spec 0.8.0\n    tier device\n\n    vaults 6hJ3kM 2026-12-06T12:00:00Z {\n",
        );
        for index in 0..66 {
            let _ = write!(
                raw,
                "        vault 2vAuLt{index:04} {{\n            path \"/tmp/vault-{index}\"\n        }}\n"
            );
        }
        raw.push_str("    }\n}\n");
        assert!(StoredConfigFile::parse_strict_raw(&raw, Some(ConfigTier::Device)).is_err());

        for bad_vaults in [
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    vaults 6hJ3kM 2026-12-06T12:00:00Z {\n",
                "        vault 8pQr2mK4nV {\n",
                "            path \"\"\n",
                "        }\n",
                "    }\n",
                "}\n",
            ),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    vaults 6hJ3kM 2026-12-06T12:00:00Z {\n",
                "        active_id 8pQr2mK4nV\n",
                "        active_id 8pQr2mK4nV\n",
                "        vault 8pQr2mK4nV {\n",
                "            path \"/tmp/v1\"\n",
                "        }\n",
                "    }\n",
                "}\n",
            ),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    vaults 6hJ3kM 2026-12-06T12:00:00Z {\n",
                "        other 8pQr2mK4nV {\n",
                "            path \"/tmp/v1\"\n",
                "        }\n",
                "    }\n",
                "}\n",
            ),
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    vaults 6hJ3kM 2026-12-06T12:00:00Z {\n",
                "        vault 8pQr2mK4nV {\n",
                "            path \"/tmp/../escape\"\n",
                "        }\n",
                "    }\n",
                "}\n",
            ),
        ] {
            assert!(
                StoredConfigFile::parse_strict_raw(bad_vaults, Some(ConfigTier::Device)).is_err(),
                "must reject invalid vaults raw config:\n{bad_vaults}"
            );
        }
    }

    #[test]
    fn duplicate_plugins_consolidation_must_not_escalate_duplicate_fields_or_repin_orphan_sha256() {
        let sha_a = "a".repeat(64);
        let sha_b = "b".repeat(64);
        let duplicated = format!(
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-06T12:10:00Z {{\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    plugins blk001 2026-12-06T12:00:00Z {{\n",
                "        plugin ext-dup {{\n",
                "            enabled true\n",
                "        }}\n",
                "        plugin ext-dup-first {{\n",
                "            approved_permissions system_fs:read\n",
                "            permissions_sha256 \"{sha_a}\"\n",
                "            approved_permissions system_fs:read os:launch\n",
                "        }}\n",
                "        plugin ext-orphan {{\n",
                "            wasm_approved true\n",
                "            wasm_sha256 \"{sha_a}\"\n",
                "        }}\n",
                "        plugin ext-orphan-perms {{\n",
                "            approved_permissions system_fs:read\n",
                "            permissions_sha256 \"{sha_a}\"\n",
                "        }}\n",
                "    }}\n\n",
                "    plugins blk002 2026-12-06T12:05:00Z {{\n",
                "        plugin ext-dup {{\n",
                "            approved_permissions system_fs:read\n",
                "            permissions_sha256 \"{sha_a}\"\n",
                "            approved_permissions system_fs:read os:launch\n",
                "        }}\n",
                "        plugin ext-dup-first {{\n",
                "            enabled false\n",
                "        }}\n",
                "        plugin ext-orphan {{\n",
                "            wasm_sha256 \"{sha_b}\"\n",
                "        }}\n",
                "        plugin ext-orphan-perms {{\n",
                "            permissions_sha256 \"{sha_b}\"\n",
                "        }}\n",
                "    }}\n",
                "}}\n",
            ),
            sha_a = sha_a,
            sha_b = sha_b
        );

        let mut stored =
            StoredConfigFile::parse_strict_bytes(duplicated.as_bytes(), Some(ConfigTier::Device))
                .expect("load duplicated plugins blocks");
        let before = stored.read_plugin_policies();
        assert_eq!(before["ext-dup"].permissions_sha256, None);
        assert_eq!(before["ext-dup-first"].permissions_sha256, None);
        assert_eq!(
            before["ext-orphan"].wasm_sha256.as_deref(),
            Some(sha_a.as_str())
        );
        assert_eq!(
            before["ext-orphan-perms"].permissions_sha256.as_deref(),
            Some(sha_a.as_str())
        );

        let now = NomUtcTimestamp::parse_strict("2026-12-06T12:15:00Z").expect("timestamp");
        stored
            .set_option(
                &ConfigScope::module("plugins").expect("plugins"),
                "wasm_enabled",
                ConfigValue::Bool(false),
                false,
                now,
            )
            .expect("unrelated plugins write");

        let after = stored.read_plugin_policies();
        assert_eq!(
            after["ext-dup"].permissions_sha256, None,
            "consolidation must not collapse duplicate approved_permissions into valid grant"
        );
        assert_eq!(
            after["ext-dup-first"].permissions_sha256, None,
            "consolidation must not collapse blk001 duplicate approved_permissions into valid grant"
        );
        assert_eq!(
            after["ext-orphan"].wasm_sha256.as_deref(),
            Some(sha_a.as_str()),
            "consolidation must not re-pin blk001 wasm_approved with blk002 orphan wasm_sha256"
        );
        assert_eq!(
            after["ext-orphan-perms"].permissions_sha256.as_deref(),
            Some(sha_a.as_str()),
            "consolidation must not re-pin blk001 permissions with blk002 orphan permissions_sha256"
        );

        let rendered = stored.to_canonical_nom().expect("serialize consolidated");
        assert!(
            StoredConfigFile::parse_strict_raw(&rendered, Some(ConfigTier::Device)).is_ok(),
            "consolidated plugins config must remain valid for parse_strict_raw:\n{rendered}"
        );

        // Duplicate file-handling with orphan plugin_id in newer block must not corrupt action external.
        let duplicated_file_handling = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-06T12:10:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    file-handling blk001 2026-12-06T12:00:00Z {\n",
            "        handler pdf {\n",
            "            action external\n",
            "        }\n",
            "    }\n\n",
            "    file-handling blk002 2026-12-06T12:05:00Z {\n",
            "        handler pdf {\n",
            "            plugin_id pdf\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        let mut stored_file_handling = StoredConfigFile::parse_strict_bytes(
            duplicated_file_handling.as_bytes(),
            Some(ConfigTier::Device),
        )
        .expect("load duplicated file-handling");
        stored_file_handling
            .set_file_handler("zip", Some(("none", None)), now)
            .expect("consolidate file-handling");
        let rendered_file_handling = stored_file_handling
            .to_canonical_nom()
            .expect("canonical file-handling");
        assert!(
            StoredConfigFile::parse_strict_raw(&rendered_file_handling, Some(ConfigTier::Device))
                .is_ok(),
            "orphan plugin_id must not corrupt action external:\n{rendered_file_handling}"
        );
        assert_eq!(
            stored_file_handling
                .to_effective_document()
                .get_module_str("file-handling", "pdf"),
            Some("external")
        );
    }

    #[test]
    fn duplicate_plugin_scope_consolidation_must_preserve_repeatable_fields_as_unit() {
        let duplicated = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-06T12:10:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    sample::config blk001 2026-12-06T12:00:00Z {\n",
            "        kept \"a\"\n",
            "        kept \"b\"\n",
            "        item \"old-1\"\n",
            "        item \"old-2\"\n",
            "        nested sub001 {\n",
            "            tag \"keep-1\"\n",
            "            tag \"keep-2\"\n",
            "            rule \"old-r1\"\n",
            "            rule \"old-r2\"\n",
            "        }\n",
            "    }\n\n",
            "    sample::config blk002 2026-12-06T12:05:00Z {\n",
            "        item \"new-1\"\n",
            "        item \"new-2\"\n",
            "        item \"new-3\"\n",
            "        nested sub001 {\n",
            "            rule \"new-r1\"\n",
            "            rule \"new-r2\"\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        let mut stored =
            StoredConfigFile::parse_strict_bytes(duplicated.as_bytes(), Some(ConfigTier::Device))
                .expect("load duplicated plugin blocks");
        let now = NomUtcTimestamp::parse_strict("2026-12-06T12:15:00Z").expect("timestamp");
        stored
            .set_option(
                &ConfigScope::plugin("sample").expect("sample scope"),
                "alpha",
                ConfigValue::Bool(true),
                false,
                now,
            )
            .expect("unrelated write consolidates sample::config");

        let rendered = stored.to_canonical_nom().expect("serialize");
        assert!(
            rendered.contains("        kept \"a\"\n        kept \"b\"\n"),
            "untouched repeatable fields in older block must survive consolidation:\n{rendered}"
        );
        assert!(
            rendered.contains(
                "        item \"new-1\"\n        item \"new-2\"\n        item \"new-3\"\n"
            ),
            "newer block repeatable field sequence must survive intact as a unit:\n{rendered}"
        );
        assert!(
            !rendered.contains("old-1") && !rendered.contains("old-2"),
            "older block sequence must be replaced as a unit:\n{rendered}"
        );
        assert!(
            rendered.contains("            tag \"keep-1\"\n            tag \"keep-2\"\n"),
            "nested untouched repeatable fields must survive consolidation:\n{rendered}"
        );
        assert!(
            rendered.contains("            rule \"new-r1\"\n            rule \"new-r2\"\n"),
            "nested repeatable sequence must replace older sequence as a unit:\n{rendered}"
        );
        assert!(
            !rendered.contains("old-r1") && !rendered.contains("old-r2"),
            "older nested repeatable sequence must be replaced as a unit:\n{rendered}"
        );
    }

    #[test]
    fn duplicate_file_handling_consolidation_must_ignore_incomplete_plugin_action_and_empty_handlers(
    ) {
        let duplicated = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-06T12:10:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    file-handling blk001 2026-12-06T12:00:00Z {\n",
            "        handler pdf {\n",
            "            action external\n",
            "        }\n",
            "        handler png {\n",
            "            action plugin\n",
            "            plugin_id app-images\n",
            "        }\n",
            "        handler orphan {\n",
            "            plugin_id pdf\n",
            "        }\n",
            "    }\n\n",
            "    file-handling blk002 2026-12-06T12:05:00Z {\n",
            "        handler pdf {\n",
            "            action plugin\n",
            "        }\n",
            "        handler png {\n",
            "            action external\n",
            "            plugin_id app-images\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        let mut stored =
            StoredConfigFile::parse_strict_bytes(duplicated.as_bytes(), Some(ConfigTier::Device))
                .expect("load duplicated file-handling");
        assert_eq!(
            stored
                .to_effective_document()
                .get_module_str("file-handling", "pdf"),
            Some("external")
        );
        assert_eq!(
            stored
                .to_effective_document()
                .get_module_str("file-handling", "png"),
            Some("plugin:app-images")
        );

        let now = NomUtcTimestamp::parse_strict("2026-12-06T12:15:00Z").expect("timestamp");
        stored
            .set_file_handler("zip", Some(("none", None)), now)
            .expect("consolidate file-handling");
        let rendered = stored.to_canonical_nom().expect("serialize");
        assert!(
            StoredConfigFile::parse_strict_raw(&rendered, Some(ConfigTier::Device)).is_ok(),
            "consolidated file-handling must remain valid for parse_strict_raw:\n{rendered}"
        );
        assert_eq!(
            stored
                .to_effective_document()
                .get_module_str("file-handling", "pdf"),
            Some("external"),
            "incomplete action plugin in newer block must not wipe valid older action external"
        );
        assert_eq!(
            stored
                .to_effective_document()
                .get_module_str("file-handling", "png"),
            Some("plugin:app-images"),
            "invalid action external with stray plugin_id must not wipe valid older action plugin"
        );
    }

    #[test]
    fn duplicate_scope_consolidation_must_ignore_malformed_vaults_sync_and_tier_disallowed_fields()
    {
        let now = NomUtcTimestamp::parse_strict("2026-12-06T12:15:00Z").expect("timestamp");
        let duplicated_device = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-06T12:10:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    server srv001 2026-12-06T12:00:00Z {\n",
            "        bind_address \"127.0.0.1:4100\"\n",
            "        future_setting \"kept\"\n",
            "    }\n\n",
            "    server srv002 2026-12-06T12:05:00Z {\n",
            "        bind_address \"0.0.0.0:3847\"\n",
            "    }\n\n",
            "    sync syn001 2026-12-06T12:00:00Z {\n",
            "        webdav_url \"https://dav.example.com/root\"\n",
            "    }\n\n",
            "    sync syn002 2026-12-06T12:05:00Z {\n",
            "        webdav_url \"http://evil.example.com/dav\"\n",
            "        webdav_password \"leaked\"\n",
            "    }\n\n",
            "    vaults vlt001 2026-12-06T12:00:00Z {\n",
            "        active_id 2vAuLtId01\n",
            "        vault 2vAuLtId01 {\n",
            "            path \"/tmp/vault-one\"\n",
            "        }\n",
            "    }\n\n",
            "    vaults vlt002 2026-12-06T12:05:00Z {\n",
            "        active_id invalid-id\n",
            "        vault 2vAuLtId01 {\n",
            "            path \"/tmp/../escape\"\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        let mut stored = StoredConfigFile::parse_strict_bytes(
            duplicated_device.as_bytes(),
            Some(ConfigTier::Device),
        )
        .expect("load duplicated device config");

        stored
            .set_option(
                &ConfigScope::module("server").expect("server"),
                "auto_start",
                ConfigValue::Bool(true),
                false,
                now,
            )
            .expect("consolidate server");
        stored
            .set_option(
                &ConfigScope::module("sync").expect("sync"),
                "webdav_enabled",
                ConfigValue::Bool(true),
                false,
                now,
            )
            .expect("consolidate sync");
        let _ = stored
            .remove_option(
                &ConfigScope::module("vaults").expect("vaults"),
                "nonexistent_key",
                now,
            )
            .expect("consolidate vaults");

        let effective = stored.to_effective_document();
        assert_eq!(
            effective.get_module_str("server", "bind_address"),
            Some("127.0.0.1:4100"),
            "malformed bind_address must not overwrite valid loopback address"
        );
        assert_eq!(
            effective.get_module_str("server", "future_setting"),
            Some("kept"),
            "forward-compatible unknown Core keys must survive consolidation"
        );
        assert_eq!(
            effective.get_module_str("sync", "webdav_url"),
            Some("https://dav.example.com/root"),
            "malformed remote HTTP webdav_url must not overwrite valid HTTPS URL"
        );
        let (active_id, records) = stored.read_vault_entries();
        assert_eq!(
            active_id.as_deref(),
            Some("2vAuLtId01"),
            "malformed active_id must not overwrite valid active_id"
        );
        assert_eq!(records.len(), 1);
        assert_eq!(
            records[0].path, "/tmp/vault-one",
            "malformed traversal vault path must not overwrite valid vault path"
        );

        let rendered = stored.to_canonical_nom().expect("serialize consolidated");
        assert!(
            StoredConfigFile::parse_strict_raw(&rendered, Some(ConfigTier::Device)).is_ok(),
            "consolidated config must pass strict raw validation:\n{rendered}"
        );

        // VaultLocal tier must drop device-only plugins.wasm_enabled during consolidation.
        let duplicated_vault_local = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-06T12:10:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier vault_local\n",
            "    vault_id 2vAuLtId01\n\n",
            "    plugins plg001 2026-12-06T12:00:00Z {\n",
            "        allow_external false\n",
            "    }\n\n",
            "    plugins plg002 2026-12-06T12:05:00Z {\n",
            "        allow_external bogus\n",
            "        wasm_enabled false\n",
            "    }\n",
            "}\n",
        );
        let mut stored_local = StoredConfigFile::parse_strict_bytes_for_vault_local(
            duplicated_vault_local.as_bytes(),
            "2vAuLtId01",
        )
        .expect("load duplicated vault_local");
        let _ = stored_local
            .remove_option(
                &ConfigScope::module("plugins").expect("plugins"),
                "missing_key",
                now,
            )
            .expect("consolidate vault_local plugins");
        let rendered_local = stored_local
            .to_canonical_nom()
            .expect("serialize vault_local");
        assert!(
            StoredConfigFile::parse_strict_raw(&rendered_local, Some(ConfigTier::VaultLocal))
                .is_ok(),
            "consolidated vault_local must drop device-only wasm_enabled and malformed fields:\n{rendered_local}"
        );
        assert_eq!(
            stored_local
                .to_effective_document()
                .get_module_bool("plugins", "allow_external"),
            Some(false)
        );
    }
}
