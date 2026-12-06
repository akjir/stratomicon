// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, I/O-free `STRAT-CONFIG 0.8.0` codec, validator, and sync-aware mutator on `NOM Base 1.0.0`.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::{
    parse_nom_base, parse_nom_base_str, serialize_nom_base, ArgumentToken, BlockMember, BlockNode,
    EntityNode, FieldNode, FileNode, NomBaseError, NomBaseErrorCode, NOM_BASE_VERSION,
};
use stratomicon_library::{
    generate_entity_id, generate_unique_block_id, generate_unique_entity_id, is_valid_entity_id,
    is_valid_sha256_hex, NomUtcTimestamp,
};
use stratomicon_plugin::PluginPermission;

use crate::config_types::{
    ConfigDocument, ConfigScope, ConfigValue, MAX_CONFIG_FILE_BYTES, MAX_CONFIG_LIST_ITEMS,
    MAX_CONFIG_SCOPES, MAX_CONFIG_STRING_BYTES,
};
use crate::error::CoreError;

/// Canonical `STRAT-CONFIG` entity schema version (`STRAT-CONFIG-004`).
pub(crate) const CONFIG_SPEC_VERSION: &str = "0.8.0";

/// Maximum Top-Level `<plugin_id>_*` blocks owned by one plugin per config file (`STRAT-CONFIG-012`).
pub(crate) const MAX_BLOCKS_PER_PLUGIN: usize = 8;

/// Maximum total Block nodes (Top-Level plus Nested Sub-Blocks) in one config file (`STRAT-CONFIG-012`).
pub(crate) const MAX_CONFIG_BLOCKS_TOTAL: usize = 1_024;

/// Maximum `deleted` tombstones permitted inside one config file (`STRAT-CONFIG-012`).
pub(crate) const MAX_CONFIG_DELETED_RECORDS: usize = 256;

/// Maximum open-brace nesting depth inside a `STRAT-CONFIG 0.8.0` file (`STRAT-CONFIG-012`).
pub(crate) const MAX_CONFIG_DEPTH: usize = 6;

/// Maximum direct statements (Fields plus Sub-Blocks) inside one config block (`STRAT-CONFIG-012`).
pub(crate) const MAX_CONFIG_STMTS_PER_BLOCK: usize = 128;

/// Maximum combined canonical UTF-8 bytes owned by one External plugin per tier file (`STRAT-CONFIG-012`).
pub(crate) const MAX_PLUGIN_CONFIG_BYTES: usize = 16_384;

/// Maximum total Nested Sub-Blocks inside one Top-Level Scope Block (`STRAT-CONFIG-012`).
pub(crate) const MAX_SUB_BLOCKS_PER_SCOPE: usize = 128;

/// Maximum `sync.tombstone_retention_days` value (`NOM-SYNC-007`).
const MAX_TOMBSTONE_RETENTION_DAYS: i64 = 3_650;

/// Minimum `sync.tombstone_retention_days` value (`NOM-SYNC-007`).
const MIN_TOMBSTONE_RETENTION_DAYS: i64 = 1;

/// Configuration storage tier (`STRAT-CONFIG-003`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ConfigTier {
    /// Device-local global configuration (`<app_local_data_dir>/config.nom`, never synced).
    Device,
    /// Per-vault device-local override (`<app_local_data_dir>/vaults/<vault_id>/config.nom`, never synced).
    VaultLocal,
    /// Sync-eligible vault configuration (`<vault>/.stratomicon/config.nom`).
    VaultShared,
}

impl ConfigTier {
    /// Returns the exact canonical `BareWord` token for this tier (`STRAT-CONFIG-004`).
    #[must_use]
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Device => "device",
            Self::VaultLocal => "vault_local",
            Self::VaultShared => "vault_shared",
        }
    }

    /// Parses a `tier` field `BareWord` token.
    #[must_use]
    pub(crate) fn from_token(raw: &str) -> Option<Self> {
        match raw {
            "device" => Some(Self::Device),
            "vault_local" => Some(Self::VaultLocal),
            "vault_shared" => Some(Self::VaultShared),
            _ => None,
        }
    }
}

/// Persisted per-plugin policy record inside `plugins` -> `plugin <plugin_id> { ... }`.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub(crate) struct StoredPluginPolicy {
    /// Sorted list of explicitly approved desktop host permissions (`system_fs:*`, `os:launch`).
    pub(crate) approved_permissions: Vec<String>,
    /// Explicit enablement flag (`Some(false)` disables; `None` or `Some(true)` enables).
    pub(crate) enabled: Option<bool>,
    /// Optional UTC timestamp when desktop host permissions were approved.
    pub(crate) permissions_approved_at: Option<NomUtcTimestamp>,
    /// Optional 64-char lowercase SHA-256 hex digest pinned when desktop host permissions were approved.
    pub(crate) permissions_sha256: Option<String>,
    /// True when external WASM execution was explicitly approved by the user.
    pub(crate) wasm_approved: bool,
    /// Optional UTC timestamp when `wasm_approved` was granted.
    pub(crate) wasm_approved_at: Option<NomUtcTimestamp>,
    /// Optional 64-char lowercase SHA-256 hex digest pinned at WASM approval time.
    pub(crate) wasm_sha256: Option<String>,
}

/// Persisted registered vault entry inside `vaults` -> `vault <10-char Base62 id> { path "..." }`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct StoredVaultRecord {
    /// Stable 10-character Base62 vault identifier (`[0-9A-Za-z]{10}`).
    pub(crate) id: String,
    /// Normalized full directory path on disk.
    pub(crate) path: String,
}

/// Validated in-memory `STRAT-CONFIG 0.8.0` file backed directly by a lossless `NOM Base 1.0.0` [`FileNode`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct StoredConfigFile {
    /// Lossless `NOM Base 1.0.0` AST preserving IDs, timestamps, sub-blocks, and unknown scopes.
    file_node: FileNode,
    /// Verified tier declared in the file's `tier` direct Entity Field.
    tier: ConfigTier,
}

impl StoredConfigFile {
    /// Creates a minimal valid `STRAT-CONFIG 0.8.0` file with zero blocks (`STRAT-CONFIG-014`).
    #[must_use]
    pub(crate) fn new_minimal(tier: ConfigTier, now: NomUtcTimestamp) -> Self {
        let fields = vec![
            FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord(CONFIG_SPEC_VERSION.to_owned())],
                name: "config_spec".to_owned(),
                span: None,
            },
            FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord(tier.as_str().to_owned())],
                name: "tier".to_owned(),
                span: None,
            },
        ];
        let file_node = FileNode {
            deleted: Vec::new(),
            entity: EntityNode {
                blocks: Vec::new(),
                directive: "config".to_owned(),
                fields,
                id: generate_entity_id(),
                modified: now,
                span: None,
            },
            nom_version: NOM_BASE_VERSION.to_owned(),
        };
        Self { file_node, tier }
    }

    /// Migrates a legacy pre-1.0 [`ConfigDocument`] into a canonical `tier device` `STRAT-CONFIG 0.8.0` file.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when bounds or validation fail.
    pub(crate) fn from_legacy_document(
        legacy: &ConfigDocument,
        now: NomUtcTimestamp,
    ) -> Result<Self, CoreError> {
        let mut stored = Self::new_minimal(ConfigTier::Device, now);
        for (scope, options) in legacy.sections() {
            if options.is_empty() {
                continue;
            }
            match scope {
                ConfigScope::Module(name) if name == "file_handling" || name == "file-handling" => {
                    migrate_legacy_file_handling(&mut stored, options, now)?;
                }
                ConfigScope::Module(name) if name == "plugins" => {
                    migrate_legacy_plugins(&mut stored, options, now)?;
                }
                ConfigScope::Module(name) if name == "vaults" => {
                    migrate_legacy_vaults(&mut stored, options, now)?;
                }
                ConfigScope::Module(_) | ConfigScope::Plugin(_) => {
                    stored.replace_section(scope, options, now)?;
                }
            }
        }
        Ok(stored)
    }

    /// Parses UTF-8 bytes of a `STRAT-CONFIG 0.8.0` `NOM Base 1.0.0` file for read-only loading.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when Layer 1 decoding, framing, tier verification, or bounds fail.
    pub(crate) fn parse_strict_bytes(
        bytes: &[u8],
        expected_tier: Option<ConfigTier>,
    ) -> Result<Self, CoreError> {
        if bytes.len() > MAX_CONFIG_FILE_BYTES {
            return Err(CoreError::ConfigFileTooLarge {
                length: bytes.len(),
                max_length: MAX_CONFIG_FILE_BYTES,
            });
        }
        let file_node = parse_nom_base(bytes).map_err(map_nom_base_error)?;
        validate_config_file_node(file_node, expected_tier, false)
    }

    /// Parses raw `STRAT-CONFIG 0.8.0` text for host `save_raw_config_nom`, rejecting duplicate scopes.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on Layer 1 syntax, framing, duplicate scope, tier, or bound violations.
    pub(crate) fn parse_strict_raw(
        source: &str,
        expected_tier: Option<ConfigTier>,
    ) -> Result<Self, CoreError> {
        if source.len() > MAX_CONFIG_FILE_BYTES {
            return Err(CoreError::ConfigFileTooLarge {
                length: source.len(),
                max_length: MAX_CONFIG_FILE_BYTES,
            });
        }
        let file_node = parse_nom_base_str(source).map_err(map_nom_base_error)?;
        validate_config_file_node(file_node, expected_tier, true)
    }

    /// Reads structured per-plugin policy entries from the `plugins` Top-Level Block.
    #[must_use]
    pub(crate) fn read_plugin_policies(&self) -> BTreeMap<String, StoredPluginPolicy> {
        let mut policies = BTreeMap::new();
        for block in self.blocks_for_directive("plugins") {
            collect_plugin_policy_sub_blocks(block, &mut policies);
        }
        policies
    }

    /// Reads the ordered vault list and optional `active_id` from the `vaults` Top-Level Block.
    #[must_use]
    pub(crate) fn read_vault_entries(&self) -> (Option<String>, Vec<StoredVaultRecord>) {
        let mut active_id: Option<String> = None;
        let mut records = Vec::new();
        let mut seen = BTreeSet::new();

        for block in self.blocks_for_directive("vaults") {
            collect_vault_entries_from_block(block, &mut active_id, &mut records, &mut seen);
        }

        if let Some(ref saved) = active_id {
            if !records.iter().any(|entry| entry.id == *saved) {
                active_id = None;
            }
        }
        (active_id, records)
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
        let before = self.file_node.entity.blocks[index].children.clone();
        self.file_node.entity.blocks[index]
            .children
            .retain(|member| !matches!(member, BlockMember::Field(field) if field.name == key));
        let removed = self.file_node.entity.blocks[index].children != before;
        if !removed {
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
            let preserved_subs: Vec<BlockMember> = self.file_node.entity.blocks[existing_index]
                .children
                .iter()
                .filter(|member| matches!(member, BlockMember::SubBlock(_)))
                .cloned()
                .collect();
            new_children.extend(preserved_subs);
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
        ext_key: &str,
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
            let before = block.children.clone();
            block.children.retain(|member| {
                !matches!(
                    member,
                    BlockMember::SubBlock(sub) if sub.directive == "handler" && sub.id == ext_key
                )
            });
            if block.children == before {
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

        let sub_block = build_handler_sub_block(ext_key, action, plugin_id);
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
        ensure_tier_allows_directive(self.tier, &directive)?;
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
            if let ConfigScope::Plugin(plugin_id) = scope {
                enforce_plugin_byte_quota(&self.file_node, plugin_id)?;
            }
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
            if let Some(sub) = build_plugin_policy_sub_block(plugin_id, policy) {
                children.push(BlockMember::SubBlock(sub));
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

    /// Serializes this [`StoredConfigFile`] into canonical `NOM Base 1.0.0` UTF-8 (`NOM-SER-002`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when serialization fails or output exceeds `MAX_CONFIG_FILE_BYTES`.
    pub(crate) fn to_canonical_nom(&self) -> Result<String, CoreError> {
        let rendered = serialize_nom_base(&self.file_node).map_err(map_nom_base_error)?;
        if rendered.len() > MAX_CONFIG_FILE_BYTES {
            return Err(CoreError::ConfigFileTooLarge {
                length: rendered.len(),
                max_length: MAX_CONFIG_FILE_BYTES,
            });
        }
        Ok(rendered)
    }

    /// Resolves this file overlaid onto built-in Core defaults into a flat [`ConfigDocument`].
    #[must_use]
    pub(crate) fn to_effective_document(&self) -> ConfigDocument {
        let mut document = ConfigDocument::with_defaults();
        let folded_blocks = self.ordered_scope_blocks_folded();

        for (directive, blocks) in folded_blocks {
            if !is_tier_allowed_for_directive(self.tier, &directive) {
                continue;
            }
            let Some(scope) = directive_to_scope(&directive) else {
                continue;
            };
            apply_folded_blocks_to_document(&mut document, &scope, &directive, &blocks);
        }
        document
    }

    /// Advances `Entity.modified` per `NOM-SYNC-005`.
    fn advance_entity_modified(&mut self, now: NomUtcTimestamp) -> Result<(), CoreError> {
        let updated = NomUtcTimestamp::advance_for_mutation(self.file_node.entity.modified, now)
            .ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
        self.file_node.entity.modified = updated;
        Ok(())
    }

    /// Returns all Top-Level Blocks matching `directive` in ascending `(modified, canonical_bytes)` order.
    fn blocks_for_directive(&self, directive: &str) -> Vec<&BlockNode> {
        let mut matched: Vec<&BlockNode> = self
            .file_node
            .entity
            .blocks
            .iter()
            .filter(|block| block.directive == directive)
            .collect();
        matched.sort_by(|left, right| compare_duplicate_scope_blocks(left, right));
        matched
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
            .filter_map(|(idx, block)| (block.directive == directive).then_some(idx))
            .collect();
        if indices.len() <= 1 {
            return Ok(());
        }

        let mut ordered_indices = indices;
        ordered_indices.sort_by(|&left, &right| {
            compare_duplicate_scope_blocks(
                &self.file_node.entity.blocks[left],
                &self.file_node.entity.blocks[right],
            )
        });
        let Some(&winner_index) = ordered_indices.last() else {
            return Ok(());
        };
        let mut merged_children = Vec::new();
        for &idx in &ordered_indices {
            overlay_block_children(
                &mut merged_children,
                &self.file_node.entity.blocks[idx].children,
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

    /// Groups all Top-Level Blocks by `<scope_directive>`, each sorted for deterministic duplicate folding.
    fn ordered_scope_blocks_folded(&self) -> BTreeMap<String, Vec<&BlockNode>> {
        let mut grouped: BTreeMap<String, Vec<&BlockNode>> = BTreeMap::new();
        for block in &self.file_node.entity.blocks {
            grouped
                .entry(block.directive.clone())
                .or_default()
                .push(block);
        }
        for blocks in grouped.values_mut() {
            if blocks.len() > 1 {
                blocks.sort_by(|left, right| compare_duplicate_scope_blocks(left, right));
            }
        }
        grouped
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
        for (ext_key, value) in options {
            let ConfigValue::String(raw_handler) = value else {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            };
            let (action, plugin_id) = split_file_handler_value(raw_handler)?;
            children.push(BlockMember::SubBlock(build_handler_sub_block(
                ext_key, action, plugin_id,
            )));
        }
        self.replace_block_children_exact("file-handling", children, now)?;
        validate_config_bounds(&self.file_node)
    }

    /// Updates one `file-handling` extension entry from a flat string value (`"external"`, `"none"`, `"plugin:<id>"`).
    fn set_file_handling_from_string_option(
        &mut self,
        ext_key: &str,
        value: &ConfigValue,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        let ConfigValue::String(raw_handler) = value else {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        };
        let (action, plugin_id) = split_file_handler_value(raw_handler)?;
        self.set_file_handler(ext_key, Some((action, plugin_id)), now)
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

/// Returns true when raw bytes begin with a `NOM 1.0.0` header (after optional blank lines and `#` comments).
#[must_use]
pub(crate) fn looks_like_nom_base_file(bytes: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return false;
    };
    for line in text.lines() {
        let trimmed = line.trim_start_matches([' ', '\t']);
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        return trimmed.starts_with("NOM ") || trimmed.starts_with("NOM\t") || trimmed == "NOM";
    }
    false
}

/// Returns true when `name` is a valid Core module directive (`[a-z][a-z0-9-]{0,31}`, zero `_`).
#[must_use]
pub(crate) fn is_valid_core_module_name(name: &str) -> bool {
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

/// Returns true when `plugin_id` is a valid plugin namespace identifier (`[a-z][a-z0-9-]{0,31}`, `!= "core"`).
#[must_use]
pub(crate) fn is_valid_plugin_namespace(plugin_id: &str) -> bool {
    plugin_id != "core" && is_valid_core_module_name(plugin_id)
}

/// Validates a `STRAT-CONFIG 0.8.0` option key (`[a-z][a-z0-9_-]{0,63}`).
#[must_use]
pub(crate) fn is_valid_config_key(key: &str) -> bool {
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

/// Advances one Top-Level Block's `modified` timestamp per `NOM-SYNC-005`.
fn advance_block_modified(block: &mut BlockNode, now: NomUtcTimestamp) -> Result<(), CoreError> {
    let previous = block.modified.unwrap_or(now);
    let updated = NomUtcTimestamp::advance_for_mutation(previous, now)
        .ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
    block.modified = Some(updated);
    Ok(())
}

/// Projects one folded scope directive's blocks onto `document`.
fn apply_folded_blocks_to_document(
    document: &mut ConfigDocument,
    scope: &ConfigScope,
    directive: &str,
    blocks: &[&BlockNode],
) {
    match directive {
        "file-handling" => {
            for block in blocks {
                project_file_handling_block(document, scope, block);
            }
        }
        "plugins" => {
            let mut policies = BTreeMap::new();
            for block in blocks {
                project_scalar_fields(document, scope, block);
                collect_plugin_policy_sub_blocks(block, &mut policies);
            }
            let disabled: Vec<String> = policies
                .iter()
                .filter(|(_, policy)| policy.enabled == Some(false))
                .map(|(id, _)| id.clone())
                .collect();
            let approved: Vec<String> = policies
                .iter()
                .filter(|(_, policy)| policy.wasm_approved)
                .map(|(id, _)| id.clone())
                .collect();
            let _ = document.set(scope.clone(), "disabled", ConfigValue::StringList(disabled));
            let _ = document.set(
                scope.clone(),
                "approved_external_wasm",
                ConfigValue::StringList(approved),
            );
        }
        "vaults" => {
            let mut active_id = None;
            let mut records = Vec::new();
            let mut seen = BTreeSet::new();
            for block in blocks {
                collect_vault_entries_from_block(block, &mut active_id, &mut records, &mut seen);
            }
            let mut ids = Vec::with_capacity(records.len());
            for record in records {
                ids.push(record.id.clone());
                let _ = document.set(scope.clone(), &record.id, ConfigValue::String(record.path));
            }
            let _ = document.set(scope.clone(), "vault_ids", ConfigValue::StringList(ids));
            if let Some(active) = active_id {
                let _ = document.set(scope.clone(), "active_id", ConfigValue::String(active));
            }
        }
        _ => {
            for block in blocks {
                project_scalar_fields(document, scope, block);
            }
        }
    }
}

/// Builds a canonical `handler <ext> { action ...; [plugin_id ...] }` Nested Sub-Block.
fn build_handler_sub_block(ext_key: &str, action: &str, plugin_id: Option<&str>) -> BlockNode {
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
        id: ext_key.to_owned(),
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
        let mut unique_tokens = BTreeSet::new();
        for token in &policy.approved_permissions {
            if PluginPermission::from_str_name(token)
                .is_some_and(PluginPermission::is_host_privileged)
            {
                unique_tokens.insert(token.clone());
            }
        }
        if !unique_tokens.is_empty() {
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
    }
    if let Some(enabled) = policy.enabled {
        children.push(BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord(enabled.to_string())],
            name: "enabled".to_owned(),
            span: None,
        }));
    }
    if policy.wasm_approved {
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

/// Extracts `plugin <id>` sub-blocks from a `plugins` Top-Level Block.
fn collect_plugin_policy_sub_blocks(
    block: &BlockNode,
    policies: &mut BTreeMap<String, StoredPluginPolicy>,
) {
    for member in &block.children {
        let BlockMember::SubBlock(sub) = member else {
            continue;
        };
        if sub.directive != "plugin" || !is_valid_plugin_namespace(&sub.id) {
            continue;
        }
        let entry = policies.entry(sub.id.clone()).or_default();
        apply_plugin_sub_block_fields(sub, entry);
    }
}

/// Applies fields from one `plugin <id>` sub-block onto `entry`.
fn apply_plugin_sub_block_fields(sub: &BlockNode, entry: &mut StoredPluginPolicy) {
    for member in &sub.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        let Some(first) = field.arguments.first() else {
            continue;
        };
        match field.name.as_str() {
            "approved_permissions" => {
                let mut collected = BTreeSet::new();
                for arg in &field.arguments {
                    if let ArgumentToken::BareWord(raw) = arg {
                        if PluginPermission::from_str_name(raw)
                            .is_some_and(PluginPermission::is_host_privileged)
                        {
                            collected.insert(raw.clone());
                        }
                    }
                }
                entry.approved_permissions = collected.into_iter().collect();
            }
            "enabled" => {
                if let ArgumentToken::BareWord(raw) = first {
                    if let Ok(flag) = raw.parse::<bool>() {
                        entry.enabled = Some(flag);
                    }
                }
            }
            "permissions_approved_at" => {
                if let ArgumentToken::BareWord(raw) = first {
                    entry.permissions_approved_at = NomUtcTimestamp::parse_strict(raw);
                }
            }
            "permissions_sha256" => {
                if let ArgumentToken::QuotedString(hex) = first {
                    if is_valid_sha256_hex(hex) {
                        entry.permissions_sha256 = Some(hex.clone());
                    }
                }
            }
            "wasm_approved" => {
                if let ArgumentToken::BareWord(raw) = first {
                    if let Ok(flag) = raw.parse::<bool>() {
                        entry.wasm_approved = flag;
                    }
                }
            }
            "wasm_sha256" => {
                if let ArgumentToken::QuotedString(hex) = first {
                    if is_valid_sha256_hex(hex) {
                        entry.wasm_sha256 = Some(hex.clone());
                    }
                }
            }
            "wasm_approved_at" => {
                if let ArgumentToken::BareWord(raw) = first {
                    entry.wasm_approved_at = NomUtcTimestamp::parse_strict(raw);
                }
            }
            _ => {}
        }
    }
}

/// Extracts `active_id` and ordered `vault <id> { path "..." }` entries from a `vaults` block.
fn collect_vault_entries_from_block(
    block: &BlockNode,
    active_id: &mut Option<String>,
    records: &mut Vec<StoredVaultRecord>,
    seen: &mut BTreeSet<String>,
) {
    for member in &block.children {
        match member {
            BlockMember::Field(field) if field.name == "active_id" => {
                if let Some(first) = field.arguments.first() {
                    let candidate = first.as_str();
                    if is_valid_entity_id(candidate) || is_valid_config_key(candidate) {
                        *active_id = Some(candidate.to_owned());
                    }
                }
            }
            BlockMember::SubBlock(sub) if sub.directive == "vault" => {
                let path = sub.children.iter().find_map(|child| match child {
                    BlockMember::Field(field) if field.name == "path" => {
                        match field.arguments.first() {
                            Some(ArgumentToken::QuotedString(text)) => Some(text.clone()),
                            _ => None,
                        }
                    }
                    _ => None,
                });
                if let Some(vault_path) = path {
                    if seen.insert(sub.id.clone()) {
                        records.push(StoredVaultRecord {
                            id: sub.id.clone(),
                            path: vault_path,
                        });
                    }
                }
            }
            _ => {}
        }
    }
}

/// Orders duplicate Top-Level Blocks sharing the same `<scope_directive>` per `NOM-SYNC-013`.
fn compare_duplicate_scope_blocks(left: &BlockNode, right: &BlockNode) -> std::cmp::Ordering {
    left.modified
        .cmp(&right.modified)
        .then_with(|| left.id.as_bytes().cmp(right.id.as_bytes()))
}

/// Maps a `<scope_directive>` back into [`ConfigScope`] (primary `<plugin_id>_config` -> `Plugin`).
fn directive_to_scope(directive: &str) -> Option<ConfigScope> {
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
    let header_overhead = serialized.find('\n').map_or(0, |first_nl| first_nl + 2);
    let owned_bytes = serialized.len().saturating_sub(header_overhead);
    if owned_bytes > MAX_PLUGIN_CONFIG_BYTES {
        return Err(CoreError::ConfigValueTooLarge {
            length: owned_bytes,
            max_length: MAX_PLUGIN_CONFIG_BYTES,
        });
    }
    Ok(())
}

/// Rejects writes of `device_only` or `local_only` directives to disallowed tiers (`STRAT-CONFIG-007`).
fn ensure_tier_allows_directive(tier: ConfigTier, directive: &str) -> Result<(), CoreError> {
    if is_tier_allowed_for_directive(tier, directive) {
        Ok(())
    } else {
        Err(CoreError::ConfigScopeForbidden)
    }
}

/// Evaluates the `STRAT-CONFIG-007` tier policy matrix for one `<scope_directive>`.
fn is_tier_allowed_for_directive(tier: ConfigTier, directive: &str) -> bool {
    match directive {
        "app" | "file-handling" | "logging" | "server" | "vaults" => tier == ConfigTier::Device,
        "plugins" => matches!(tier, ConfigTier::Device | ConfigTier::VaultLocal),
        _ => true,
    }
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

/// Validates a loopback socket address (`127.0.0.1:<port>`, `[::1]:<port>`, or `localhost:<port>`).
fn is_valid_loopback_bind_address(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.len() < 3 || trimmed.len() > 256 {
        return false;
    }
    let Some((host, port_str)) = trimmed.rsplit_once(':') else {
        return false;
    };
    if port_str.is_empty() || port_str.parse::<u16>().is_err() {
        return false;
    }
    matches!(host, "127.0.0.1" | "[::1]" | "localhost")
}

/// Maps a Layer 1 [`NomBaseError`] onto the corresponding [`CoreError`].
fn map_nom_base_error(error: NomBaseError) -> CoreError {
    match error.code {
        NomBaseErrorCode::UnterminatedString => {
            CoreError::ConfigUnterminatedString { line: error.line }
        }
        NomBaseErrorCode::InvalidEscapeSequence => {
            CoreError::ConfigInvalidEscape { line: error.line }
        }
        NomBaseErrorCode::LimitExceeded => CoreError::ConfigValueTooLarge {
            length: MAX_CONFIG_FILE_BYTES + 1,
            max_length: MAX_CONFIG_FILE_BYTES,
        },
        NomBaseErrorCode::InvalidDirectiveName | NomBaseErrorCode::InvalidIdentifier => {
            CoreError::ConfigInvalidScope
        }
        NomBaseErrorCode::InvalidTimestamp
        | NomBaseErrorCode::MissingDirectiveArgument
        | NomBaseErrorCode::UnsupportedVersion => {
            CoreError::ConfigInvalidValue { line: error.line }
        }
        NomBaseErrorCode::DuplicateIdentifier
        | NomBaseErrorCode::InvalidBlockHeader
        | NomBaseErrorCode::InvalidStructure
        | NomBaseErrorCode::MissingVersionHeader
        | NomBaseErrorCode::UnclosedBlock
        | NomBaseErrorCode::UnexpectedToken => {
            CoreError::ConfigUnexpectedToken { line: error.line }
        }
    }
}

/// Migrates legacy `section "file_handling"` entries into `file-handling` `handler <ext>` sub-blocks.
fn migrate_legacy_file_handling(
    stored: &mut StoredConfigFile,
    options: &BTreeMap<String, ConfigValue>,
    now: NomUtcTimestamp,
) -> Result<(), CoreError> {
    for (ext_key, value) in options {
        if let ConfigValue::String(raw_handler) = value {
            if let Ok((action, plugin_id)) = split_file_handler_value(raw_handler) {
                stored.set_file_handler(ext_key, Some((action, plugin_id)), now)?;
            }
        }
    }
    Ok(())
}

/// Migrates legacy `section "plugins"` lists into `plugins` `plugin <id>` sub-blocks.
fn migrate_legacy_plugins(
    stored: &mut StoredConfigFile,
    options: &BTreeMap<String, ConfigValue>,
    now: NomUtcTimestamp,
) -> Result<(), CoreError> {
    let allow_external = matches!(options.get("allow_external"), Some(ConfigValue::Bool(true)));
    let wasm_enabled = !matches!(options.get("wasm_enabled"), Some(ConfigValue::Bool(false)));
    let mut policies: BTreeMap<String, StoredPluginPolicy> = BTreeMap::new();
    if let Some(ConfigValue::StringList(disabled)) = options.get("disabled") {
        for plugin_id in disabled {
            if is_valid_plugin_namespace(plugin_id) {
                policies.entry(plugin_id.clone()).or_default().enabled = Some(false);
            }
        }
    }
    stored.set_plugin_policies(allow_external, wasm_enabled, &policies, now)
}

/// Migrates legacy `section "vaults"` into ordered `vault <10-char Base62>` sub-blocks (`Appendix C`).
fn migrate_legacy_vaults(
    stored: &mut StoredConfigFile,
    options: &BTreeMap<String, ConfigValue>,
    now: NomUtcTimestamp,
) -> Result<(), CoreError> {
    let mut ordered_legacy_ids = Vec::new();
    if let Some(ConfigValue::StringList(raw_ids)) = options.get("vault_ids") {
        for candidate in raw_ids {
            if options.contains_key(candidate) && !ordered_legacy_ids.contains(candidate) {
                ordered_legacy_ids.push(candidate.clone());
            }
        }
    }
    for key in options.keys() {
        if key != "active_id" && key != "vault_ids" && !ordered_legacy_ids.contains(key) {
            ordered_legacy_ids.push(key.clone());
        }
    }

    let mut id_remap = BTreeMap::new();
    let mut used_ids = BTreeSet::new();
    let mut records = Vec::with_capacity(ordered_legacy_ids.len());
    for legacy_id in ordered_legacy_ids {
        let Some(ConfigValue::String(path)) = options.get(&legacy_id) else {
            continue;
        };
        let new_id = if is_valid_entity_id(&legacy_id) && used_ids.insert(legacy_id.clone()) {
            legacy_id.clone()
        } else {
            let generated = generate_unique_entity_id(|candidate| used_ids.contains(candidate))
                .ok_or(CoreError::ConfigMaxScopesExceeded {
                    max_scopes: MAX_CONFIG_SCOPES,
                })?;
            used_ids.insert(generated.clone());
            generated
        };
        id_remap.insert(legacy_id, new_id.clone());
        records.push(StoredVaultRecord {
            id: new_id,
            path: path.clone(),
        });
    }

    let active_id = match options.get("active_id") {
        Some(ConfigValue::String(raw_active)) => id_remap.get(raw_active).cloned(),
        _ => None,
    };
    stored.set_vault_registry(&records, active_id.as_deref(), now)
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
    for member in source {
        match member {
            BlockMember::Field(field) => replace_or_push_field(target, field.clone()),
            BlockMember::SubBlock(sub) => {
                target.retain(|existing| {
                    !matches!(existing, BlockMember::SubBlock(prev) if prev.id == sub.id)
                });
                target.push(BlockMember::SubBlock(sub.clone()));
            }
        }
    }
}

/// Parses a `NOM Base 1.0.0` [`FieldNode`] into a typed [`ConfigValue`].
fn parse_field_to_config_value(field: &FieldNode) -> Option<ConfigValue> {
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

/// Projects `file-handling` `handler <ext>` sub-blocks into flat `ConfigDocument` override strings.
fn project_file_handling_block(
    document: &mut ConfigDocument,
    scope: &ConfigScope,
    block: &BlockNode,
) {
    for member in &block.children {
        let BlockMember::SubBlock(sub) = member else {
            continue;
        };
        if sub.directive != "handler" {
            continue;
        }
        let action = sub.children.iter().find_map(|child| match child {
            BlockMember::Field(field) if field.name == "action" => {
                field.arguments.first().map(ArgumentToken::as_str)
            }
            _ => None,
        });
        let plugin_id = sub.children.iter().find_map(|child| match child {
            BlockMember::Field(field) if field.name == "plugin_id" => {
                field.arguments.first().map(ArgumentToken::as_str)
            }
            _ => None,
        });
        let projected = match (action, plugin_id) {
            (Some("external"), None) => Some("external".to_owned()),
            (Some("none"), None) => Some("none".to_owned()),
            (Some("plugin"), Some(id)) if is_valid_plugin_namespace(id) => {
                Some(format!("plugin:{id}"))
            }
            _ => None,
        };
        if let Some(value) = projected {
            let _ = document.set(scope.clone(), &sub.id, ConfigValue::String(value));
        }
    }
}

/// Projects direct scalar/list Fields of `block` into `document`.
fn project_scalar_fields(document: &mut ConfigDocument, scope: &ConfigScope, block: &BlockNode) {
    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        if let Some(value) = parse_field_to_config_value(field) {
            let _ = document.set(scope.clone(), &field.name, value);
        }
    }
}

/// Replaces an existing Field with the same name or appends `field`.
fn replace_or_push_field(children: &mut Vec<BlockMember>, field: FieldNode) {
    if let Some(existing) = children
        .iter_mut()
        .find(|member| matches!(member, BlockMember::Field(prev) if prev.name == field.name))
    {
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

/// Converts a [`ConfigScope`] into its canonical `STRAT-CONFIG 0.8.0` `<scope_directive>`.
fn scope_to_directive(scope: &ConfigScope) -> Result<String, CoreError> {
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

/// Sorts direct Fields then Nested Sub-Blocks canonically inside a modified block (`STRAT-CONFIG-014`).
fn sort_block_members_canonical(block: &mut BlockNode) {
    let preserve_sub_block_order = block.directive == "vaults";
    let mut fields = Vec::new();
    let mut sub_blocks = Vec::new();
    for member in block.children.drain(..) {
        match member {
            BlockMember::Field(field) => fields.push(field),
            BlockMember::SubBlock(mut sub) => {
                sort_block_members_canonical(&mut sub);
                sub_blocks.push(sub);
            }
        }
    }
    fields.sort_by(|left, right| left.name.as_bytes().cmp(right.name.as_bytes()));
    if !preserve_sub_block_order {
        sub_blocks.sort_by(|left, right| {
            left.directive
                .as_bytes()
                .cmp(right.directive.as_bytes())
                .then_with(|| left.id.as_bytes().cmp(right.id.as_bytes()))
        });
    }
    for field in fields {
        block.children.push(BlockMember::Field(field));
    }
    for sub in sub_blocks {
        block.children.push(BlockMember::SubBlock(sub));
    }
}

/// Splits `"external"`, `"none"`, or `"plugin:<id>"` into `(action, optional plugin_id)`.
fn split_file_handler_value(raw: &str) -> Result<(&str, Option<&str>), CoreError> {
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

/// Validates a decoded `NOM Base 1.0.0` [`FileNode`] against `STRAT-CONFIG 0.8.0` framing and bounds.
fn validate_config_file_node(
    file_node: FileNode,
    expected_tier: Option<ConfigTier>,
    reject_duplicate_scopes: bool,
) -> Result<StoredConfigFile, CoreError> {
    if file_node.entity.directive != "config" {
        return Err(CoreError::ConfigInvalidScope);
    }

    let (tier, vault_id) = parse_config_entity_headers(&file_node.entity.fields)?;
    if let Some(required_tier) = expected_tier {
        if tier != required_tier {
            return Err(CoreError::ConfigInvalidScope);
        }
    }
    if vault_id.is_some() && tier != ConfigTier::VaultLocal {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }

    validate_config_scopes(&file_node.entity.blocks, reject_duplicate_scopes)?;
    validate_config_bounds(&file_node)?;
    Ok(StoredConfigFile { file_node, tier })
}

/// Parses required `config_spec 0.8.0`, required `tier`, and optional `vault_id` direct Entity Fields.
fn parse_config_entity_headers(
    fields: &[FieldNode],
) -> Result<(ConfigTier, Option<String>), CoreError> {
    let mut has_spec = false;
    let mut tier: Option<ConfigTier> = None;
    let mut vault_id: Option<String> = None;

    for field in fields {
        match field.name.as_str() {
            "config_spec" => {
                if has_spec
                    || field.arguments.len() != 1
                    || !matches!(&field.arguments[0], ArgumentToken::BareWord(v) if v == CONFIG_SPEC_VERSION)
                {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
                has_spec = true;
            }
            "tier" => {
                if tier.is_some() || field.arguments.len() != 1 {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
                let ArgumentToken::BareWord(raw) = &field.arguments[0] else {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                };
                tier = Some(
                    ConfigTier::from_token(raw).ok_or(CoreError::ConfigInvalidValue { line: 1 })?,
                );
            }
            "vault_id" => {
                if vault_id.is_some() || field.arguments.len() != 1 {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
                let ArgumentToken::BareWord(raw) = &field.arguments[0] else {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                };
                if !is_valid_entity_id(raw) {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
                vault_id = Some(raw.clone());
            }
            _ => {}
        }
    }

    if !has_spec {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    let resolved_tier = tier.ok_or(CoreError::ConfigInvalidValue { line: 1 })?;
    Ok((resolved_tier, vault_id))
}

/// Validates every Top-Level Scope Block's directive partition and optional duplicate rejection.
fn validate_config_scopes(
    blocks: &[BlockNode],
    reject_duplicate_scopes: bool,
) -> Result<(), CoreError> {
    let mut seen_directives = BTreeSet::new();
    let mut plugin_block_counts: BTreeMap<&str, usize> = BTreeMap::new();

    for block in blocks {
        if reject_duplicate_scopes && !seen_directives.insert(block.directive.as_str()) {
            return Err(CoreError::ConfigInvalidScope);
        }
        if let Some((plugin_id, section)) = block.directive.split_once('_') {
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
        } else if !is_valid_core_module_name(&block.directive) {
            return Err(CoreError::ConfigInvalidScope);
        }
    }
    Ok(())
}

/// Enforces all `STRAT-CONFIG-012` file, scope, depth, block, statement, and string bounds.
fn validate_config_bounds(file_node: &FileNode) -> Result<(), CoreError> {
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
        match member {
            BlockMember::Field(field) => validate_config_field_bounds(field)?,
            BlockMember::SubBlock(sub) => {
                *scope_sub_blocks += 1;
                if *scope_sub_blocks > MAX_SUB_BLOCKS_PER_SCOPE {
                    return Err(CoreError::ConfigMaxOptionsExceeded {
                        max_options: MAX_SUB_BLOCKS_PER_SCOPE,
                    });
                }
                validate_config_block_bounds(sub, body_depth + 1, total_blocks, scope_sub_blocks)?;
            }
        }
    }
    Ok(())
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
        if let ArgumentToken::QuotedString(text) = argument {
            if text.len() > MAX_CONFIG_STRING_BYTES {
                return Err(CoreError::ConfigValueTooLarge {
                    length: text.len(),
                    max_length: MAX_CONFIG_STRING_BYTES,
                });
            }
        }
    }
    Ok(())
}

/// Validates one option key and Core domain invariants on write (`STRAT-CONFIG-008`).
fn validate_option_entry(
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

/// Enforces built-in Core section field constraints (`STRAT-CONFIG-008`).
fn validate_core_option_value(
    module_name: &str,
    key: &str,
    value: &ConfigValue,
) -> Result<(), CoreError> {
    match (module_name, key) {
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
            ConfigValue::String(addr) if is_valid_loopback_bind_address(addr) => Ok(()),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minimal_config_serializes_as_canonical_nom_base_1_0_0_and_roundtrips() {
        let now = NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid ts");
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
        let fh_scope = ConfigScope::module("file-handling").expect("file-handling");
        assert_eq!(effective.get_str(&fh_scope, "7z"), Some("external"));
        assert_eq!(effective.get_str(&fh_scope, "pdf"), Some("plugin:pdf"));
    }

    #[test]
    fn enforces_external_plugin_byte_quota_and_loopback_bind_address() {
        let now = NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid ts");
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

        let ext_scope = ConfigScope::plugin("sample").expect("sample");
        let big = "a".repeat(MAX_CONFIG_STRING_BYTES);
        for index in 0..3 {
            let key = format!("chunk_{index}");
            stored
                .set_option(
                    &ext_scope,
                    &key,
                    ConfigValue::String(big.clone()),
                    true,
                    now,
                )
                .expect("under 16 KiB quota");
        }
        assert!(matches!(
            stored.set_option(
                &ext_scope,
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
    }
}
