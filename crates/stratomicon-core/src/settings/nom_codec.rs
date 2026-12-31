// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Bijective `NOM Base 1.0.0` codec for synced `vault_shared` files:
//! - `<vault>/.stratomicon/settings.nom` (global vault settings, singleton `VaultCfg01`)
//! - `<vault>/.stratomicon/settings/plugins/<plugin_id>.nom` (per-plugin synced settings,
//!   deterministic 10-character Base62 entity ID derived from `<plugin_id>`).
//!
//! Enforces strict per-file scope isolation (global files ignore/strip plugin scopes and disallowed
//! global domains; plugin files require matching `plugin_id` and ignore/strip global or foreign
//! plugin scopes), deterministic Top-Level `<block_id>`s (`g-<domain>`, `p-<plugin_id>`),
//! empty-scope preservation, and unambiguous value encoding.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::{
    format_canonical_top_level_block, parse_nom_base, serialize_nom_base, ArgumentToken,
    BlockMember, BlockNode, EntityNode, FieldNode, FileNode, NomBaseError, NomBaseErrorCode,
    NOM_BASE_VERSION,
};
use stratomicon_library::NomUtcTimestamp;

use crate::error::CoreError;

use super::registry::{is_bucket_allowed, validate_global_option};
use super::types::{
    deterministic_plugin_settings_entity_id, is_forbidden_secret_key, is_valid_plugin_scope_name,
    is_valid_record_key, validate_scope_key, validate_settings_string, FiniteFloat, SettingsBucket,
    SettingsDocument, SettingsScope, SettingsValue, MAX_CORE_SYNCED_SCOPE_BYTES,
    MAX_EXTERNAL_SYNCED_PLUGIN_BYTES, MAX_SETTINGS_KEYS_PER_SCOPE, MAX_SETTINGS_LIST_ITEMS,
    MAX_SETTINGS_SCOPES, MAX_SYNCED_DELETED_RECORDS, MAX_SYNCED_NOM_DEPTH, MAX_SYNCED_RECORD_DEPTH,
    MAX_SYNCED_SETTINGS_FILE_BYTES, MAX_SYNCED_TOTAL_BLOCKS, SETTINGS_NOM_SPEC_VERSION,
    VAULT_SHARED_ENTITY_DIRECTIVE, VAULT_SHARED_ROOT_ENTITY_ID,
};

/// Sub-block directive encoding a bijective `StringList` (`0..=64` strings).
pub(crate) const NOM_LIST_SUB_BLOCK_DIRECTIVE: &str = "list";

/// Direct field name holding string elements inside a `list <key>` sub-block.
pub(crate) const NOM_LIST_VALUES_FIELD: &str = "values";

/// Sub-block directive encoding a recursive keyed [`SettingsValue::Record`].
pub(crate) const NOM_RECORD_SUB_BLOCK_DIRECTIVE: &str = "record";

/// Identifies whether a synced `vault_shared` `.nom` file stores global vault settings or one
/// isolated plugin's settings.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum VaultSharedFileTarget<'a> {
    /// `<vault>/.stratomicon/settings.nom` (permitted Global Store domains only).
    Global,
    /// `<vault>/.stratomicon/settings/plugins/<plugin_id>.nom` (`plugin:<plugin_id>` only).
    Plugin(&'a str),
}

impl VaultSharedFileTarget<'_> {
    /// Returns true when `scope` is permitted inside this specific `vault_shared` file.
    #[must_use]
    pub(crate) fn permits_scope(&self, scope: &SettingsScope) -> bool {
        match (self, scope) {
            (Self::Global, SettingsScope::Global(_)) => {
                is_bucket_allowed(scope, None, SettingsBucket::VaultShared)
            }
            (Self::Plugin(expected_id), SettingsScope::Plugin(actual_id)) => {
                actual_id == expected_id
                    && is_bucket_allowed(scope, None, SettingsBucket::VaultShared)
            }
            _ => false,
        }
    }
}

/// Validated `NOM Base 1.0.0` `FileNode` backing one synced `vault_shared` `.nom` file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct StoredNomSettings {
    /// Complete Layer 1 AST preserving Top-Level Block timestamps for `NOM Sync 1.0.0`.
    pub(crate) file_node: FileNode,
}

impl StoredNomSettings {
    /// Creates an empty canonical global `vault_shared` `FileNode` with fixed root ID `VaultCfg01`.
    #[must_use]
    pub(crate) fn new_minimal_global(now: NomUtcTimestamp) -> Self {
        let fields = vec![
            FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord(
                    SETTINGS_NOM_SPEC_VERSION.to_owned(),
                )],
                name: "settings_spec".to_owned(),
                span: None,
            },
            FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord(
                    SettingsBucket::VaultShared.as_str().to_owned(),
                )],
                name: "tier".to_owned(),
                span: None,
            },
        ];
        Self {
            file_node: FileNode {
                deleted: Vec::new(),
                entity: EntityNode {
                    attributes: BTreeMap::new(),
                    blocks: Vec::new(),
                    directive: VAULT_SHARED_ENTITY_DIRECTIVE.to_owned(),
                    fields,
                    id: VAULT_SHARED_ROOT_ENTITY_ID.to_owned(),
                    modified: now,
                    span: None,
                },
                nom_version: NOM_BASE_VERSION.to_owned(),
            },
        }
    }

    /// Creates an empty canonical per-plugin `vault_shared` `FileNode` with deterministic `<entity_id>`.
    #[must_use]
    pub(crate) fn new_minimal_plugin(plugin_id: &str, now: NomUtcTimestamp) -> Self {
        let fields = vec![
            FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord(
                    SETTINGS_NOM_SPEC_VERSION.to_owned(),
                )],
                name: "settings_spec".to_owned(),
                span: None,
            },
            FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord(
                    SettingsBucket::VaultShared.as_str().to_owned(),
                )],
                name: "tier".to_owned(),
                span: None,
            },
            FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord(plugin_id.to_owned())],
                name: "plugin_id".to_owned(),
                span: None,
            },
        ];
        Self {
            file_node: FileNode {
                deleted: Vec::new(),
                entity: EntityNode {
                    attributes: BTreeMap::new(),
                    blocks: Vec::new(),
                    directive: VAULT_SHARED_ENTITY_DIRECTIVE.to_owned(),
                    fields,
                    id: deterministic_plugin_settings_entity_id(plugin_id),
                    modified: now,
                    span: None,
                },
                nom_version: NOM_BASE_VERSION.to_owned(),
            },
        }
    }

    /// Applies security-filtered scopes permitted by `target` onto `document`.
    pub(crate) fn apply_overlay_for(
        &self,
        target: VaultSharedFileTarget<'_>,
        document: &mut SettingsDocument,
    ) {
        for (scope, entries) in self.extract_permitted_scopes_for(target) {
            document.overlay_scope(scope, &entries);
        }
    }

    /// Enforces per-scope serialized byte quotas (`16 KiB` External plugin, `64 KiB` Core/Global).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigValueTooLarge`] when the canonical block exceeds `max_bytes`.
    pub(crate) fn enforce_scope_quota(
        &self,
        scope: &SettingsScope,
        is_external_plugin: bool,
    ) -> Result<(), CoreError> {
        let directive = scope.to_nom_directive();
        let max_bytes = if is_external_plugin {
            MAX_EXTERNAL_SYNCED_PLUGIN_BYTES
        } else {
            MAX_CORE_SYNCED_SCOPE_BYTES
        };
        let mut total_bytes: usize = 0;
        for block in self
            .file_node
            .entity
            .blocks
            .iter()
            .filter(|block| block.directive == directive)
        {
            let formatted = format_canonical_top_level_block(block);
            total_bytes = total_bytes.saturating_add(formatted.len());
            if total_bytes > max_bytes {
                return Err(CoreError::ConfigValueTooLarge {
                    length: total_bytes,
                    max_length: max_bytes,
                });
            }
        }
        Ok(())
    }

    /// Extracts all security-filtered `(SettingsScope, entries)` maps permitted for `target`.
    #[must_use]
    pub(crate) fn extract_permitted_scopes_for(
        &self,
        target: VaultSharedFileTarget<'_>,
    ) -> BTreeMap<SettingsScope, BTreeMap<String, SettingsValue>> {
        let mut grouped: BTreeMap<String, Vec<&BlockNode>> = BTreeMap::new();
        for block in &self.file_node.entity.blocks {
            grouped
                .entry(block.directive.clone())
                .or_default()
                .push(block);
        }
        let mut result = BTreeMap::new();
        for (directive, mut blocks) in grouped {
            let Some(scope) = SettingsScope::from_nom_directive(&directive) else {
                continue;
            };
            if !target.permits_scope(&scope) {
                continue;
            }
            if blocks.len() > 1 {
                blocks.sort_unstable_by(|left, right| compare_blocks_for_folding(left, right));
            }
            let mut merged_entries = BTreeMap::new();
            for block in blocks {
                decode_scope_block_into(&scope, block, &mut merged_entries);
            }
            if !merged_entries.is_empty() {
                result.insert(scope, merged_entries);
            }
        }
        result
    }

    /// Returns `true` when zero Top-Level Scope Blocks exist in this file.
    #[must_use]
    pub(crate) fn is_empty(&self) -> bool {
        self.file_node.entity.blocks.is_empty()
    }

    /// Parses and strictly validates raw UTF-8 `NOM Base 1.0.0` bytes for `target`
    /// (`VaultSharedFileTarget::Global` or `VaultSharedFileTarget::Plugin(plugin_id)`).
    ///
    /// Rejects forged `tier != vault_shared`, wrong `settings_spec`, non-`settings` entities,
    /// mismatched `<entity_id>`, mismatched or missing `plugin_id` on plugin files, unexpected
    /// `plugin_id` on global files, header attributes, and bound violations.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when syntax, framing, tier verification, or bounds fail.
    pub(crate) fn parse_bytes_for(
        bytes: &[u8],
        target: VaultSharedFileTarget<'_>,
    ) -> Result<Self, CoreError> {
        if bytes.len() > MAX_SYNCED_SETTINGS_FILE_BYTES {
            return Err(CoreError::ConfigFileTooLarge {
                length: bytes.len(),
                max_length: MAX_SYNCED_SETTINGS_FILE_BYTES,
            });
        }
        let file_node = parse_nom_base(bytes).map_err(map_nom_base_error)?;
        validate_nom_settings_file_node(&file_node, target)?;
        Ok(Self { file_node })
    }

    /// Returns a security-filtered copy containing ONLY scopes and keys permitted for `target`.
    ///
    /// Used when committing inbound synced bytes so disallowed privilege scopes, global blocks
    /// inside plugin files, or foreign plugin blocks are stripped before persisting locally.
    #[must_use]
    pub(crate) fn strip_disallowed_scopes_for(&self, target: VaultSharedFileTarget<'_>) -> Self {
        let mut filtered_blocks = Vec::with_capacity(self.file_node.entity.blocks.len());
        for block in &self.file_node.entity.blocks {
            let Some(scope) = SettingsScope::from_nom_directive(&block.directive) else {
                continue;
            };
            if !target.permits_scope(&scope) {
                continue;
            }
            let mut entries = BTreeMap::new();
            decode_scope_block_into(&scope, block, &mut entries);
            let canonical_children = encode_entries_to_members(&entries);
            filtered_blocks.push(BlockNode {
                attributes: BTreeMap::new(),
                children: canonical_children,
                directive: block.directive.clone(),
                id: block.id.clone(),
                modified: block.modified,
                span: None,
            });
        }
        let mut entity = self.file_node.entity.clone();
        entity.blocks = filtered_blocks;
        Self {
            file_node: FileNode {
                deleted: self.file_node.deleted.clone(),
                entity,
                nom_version: NOM_BASE_VERSION.to_owned(),
            },
        }
    }

    /// Reads all security-filtered entries stored directly in `vault_shared` for `scope`.
    #[must_use]
    pub(crate) fn read_scope(&self, scope: &SettingsScope) -> BTreeMap<String, SettingsValue> {
        if !is_bucket_allowed(scope, None, SettingsBucket::VaultShared) {
            return BTreeMap::new();
        }
        let directive = scope.to_nom_directive();
        let mut blocks: Vec<&BlockNode> = self
            .file_node
            .entity
            .blocks
            .iter()
            .filter(|block| block.directive == directive)
            .collect();
        if blocks.is_empty() {
            return BTreeMap::new();
        }
        if blocks.len() > 1 {
            blocks.sort_unstable_by(|left, right| compare_blocks_for_folding(left, right));
        }
        let mut entries = BTreeMap::new();
        for block in blocks {
            decode_scope_block_into(scope, block, &mut entries);
        }
        entries
    }

    /// Removes one key from `scope` inside `vault_shared`, preserving the deterministic Top-Level
    /// Scope Block (with empty body when the last key is removed) so `NOM Sync` never emits a
    /// conflicting tombstone (`DeletionConflict`) on later re-writes.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `scope` or `key` fails validation or bucket checks.
    pub(crate) fn remove_key(
        &mut self,
        scope: &SettingsScope,
        key: &str,
        now: NomUtcTimestamp,
    ) -> Result<bool, CoreError> {
        validate_scope_key(scope, key)?;
        if !is_bucket_allowed(scope, Some(key), SettingsBucket::VaultShared) {
            return Err(CoreError::ConfigScopeForbidden);
        }
        let mut entries = self.read_scope(scope);
        if entries.remove(key).is_none() {
            return Ok(false);
        }
        self.write_scope_entries(scope, &entries, now)?;
        Ok(true)
    }

    /// Clears all keys from `scope` inside `vault_shared` while preserving the deterministic block.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `scope` fails validation or bucket checks.
    pub(crate) fn reset_scope(
        &mut self,
        scope: &SettingsScope,
        now: NomUtcTimestamp,
    ) -> Result<Vec<String>, CoreError> {
        scope.validate()?;
        if !is_bucket_allowed(scope, None, SettingsBucket::VaultShared) {
            return Err(CoreError::ConfigScopeForbidden);
        }
        let existing = self.read_scope(scope);
        if existing.is_empty() {
            return Ok(Vec::new());
        }
        let removed_keys: Vec<String> = existing.into_keys().collect();
        self.write_scope_entries(scope, &BTreeMap::new(), now)?;
        Ok(removed_keys)
    }

    /// Validates and sets `key = value` inside `scope` in `vault_shared`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when key, value, tier, domain, or bound checks fail.
    pub(crate) fn set_key(
        &mut self,
        scope: &SettingsScope,
        key: &str,
        value: SettingsValue,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        validate_scope_key(scope, key)?;
        if !is_bucket_allowed(scope, Some(key), SettingsBucket::VaultShared) {
            return Err(CoreError::ConfigScopeForbidden);
        }
        value.validate_for_bucket(SettingsBucket::VaultShared)?;
        if let SettingsScope::Global(domain) = scope {
            validate_global_option(domain, key, &value)?;
        }
        let mut entries = self.read_scope(scope);
        if !entries.contains_key(key) && entries.len() >= MAX_SETTINGS_KEYS_PER_SCOPE {
            return Err(CoreError::ConfigMaxOptionsExceeded {
                max_options: MAX_SETTINGS_KEYS_PER_SCOPE,
            });
        }
        entries.insert(key.to_owned(), value);
        self.write_scope_entries(scope, &entries, now)
    }

    /// Serializes this file into canonical `NOM Base 1.0.0` UTF-8 enforcing [`MAX_SYNCED_SETTINGS_FILE_BYTES`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when validation, serialization, or byte bounds fail.
    pub(crate) fn to_canonical_nom_for(
        &self,
        target: VaultSharedFileTarget<'_>,
    ) -> Result<String, CoreError> {
        validate_nom_settings_file_node(&self.file_node, target)?;
        let rendered = serialize_nom_base(&self.file_node).map_err(map_nom_base_error)?;
        if rendered.len() > MAX_SYNCED_SETTINGS_FILE_BYTES {
            return Err(CoreError::ConfigFileTooLarge {
                length: rendered.len(),
                max_length: MAX_SYNCED_SETTINGS_FILE_BYTES,
            });
        }
        Ok(rendered)
    }

    /// Updates an existing scope block in place (advancing ONLY its block `modified` per
    /// `NOM-SYNC-005`), or inserts a new deterministic Top-Level Block in canonical sorted position
    /// (advancing `entity.modified`).
    fn write_scope_entries(
        &mut self,
        scope: &SettingsScope,
        entries: &BTreeMap<String, SettingsValue>,
        now: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        let target = match scope {
            SettingsScope::Global(_) => VaultSharedFileTarget::Global,
            SettingsScope::Plugin(plugin_id) => VaultSharedFileTarget::Plugin(plugin_id.as_str()),
        };
        let directive = scope.to_nom_directive();
        let canonical_id = scope.to_nom_block_id();
        let new_children = encode_entries_to_members(entries);

        // Consolidate any duplicate scope blocks (from hand-edited files) if present.
        let matching_indices: Vec<usize> = self
            .file_node
            .entity
            .blocks
            .iter()
            .enumerate()
            .filter_map(|(index, block)| (block.directive == directive).then_some(index))
            .collect();

        if let Some(&first_index) = matching_indices.first() {
            let block = &mut self.file_node.entity.blocks[first_index];
            let previous_modified = block.modified.unwrap_or(now);
            let next_modified = bump_monotonic_timestamp(previous_modified, now);
            block.children = new_children;
            block.modified = Some(next_modified);
            if matching_indices.len() > 1 {
                for &extra_index in matching_indices.iter().skip(1).rev() {
                    self.file_node.entity.blocks.remove(extra_index);
                }
                self.file_node.entity.modified =
                    bump_monotonic_timestamp(self.file_node.entity.modified, now);
            }
        } else {
            if self.file_node.entity.blocks.len() >= MAX_SETTINGS_SCOPES {
                return Err(CoreError::ConfigMaxScopesExceeded {
                    max_scopes: MAX_SETTINGS_SCOPES,
                });
            }
            let new_block = BlockNode {
                attributes: BTreeMap::new(),
                children: new_children,
                directive: directive.clone(),
                id: canonical_id,
                modified: Some(now),
                span: None,
            };
            let insert_pos = self
                .file_node
                .entity
                .blocks
                .iter()
                .position(|existing| {
                    compare_scope_directives(&directive, &existing.directive) == Ordering::Less
                })
                .unwrap_or(self.file_node.entity.blocks.len());
            self.file_node.entity.blocks.insert(insert_pos, new_block);
            self.file_node.entity.modified =
                bump_monotonic_timestamp(self.file_node.entity.modified, now);
        }
        validate_nom_settings_file_node(&self.file_node, target)
    }
}

/// Ensures monotonic UTC progression when two writes happen inside the same wall-clock second.
#[must_use]
fn bump_monotonic_timestamp(
    previous: NomUtcTimestamp,
    candidate: NomUtcTimestamp,
) -> NomUtcTimestamp {
    if candidate > previous {
        candidate
    } else {
        NomUtcTimestamp::from_utc_seconds(previous.to_utc_seconds().saturating_add(1))
            .unwrap_or(previous)
    }
}

/// Deterministic folding order for duplicate `<scope_directive>` blocks (`(modified, canonical_bytes)`).
fn compare_blocks_for_folding(left: &BlockNode, right: &BlockNode) -> Ordering {
    left.modified.cmp(&right.modified).then_with(|| {
        let left_bytes = format_canonical_top_level_block(left);
        let right_bytes = format_canonical_top_level_block(right);
        left_bytes.as_bytes().cmp(right_bytes.as_bytes())
    })
}

/// Orders Global domains before Plugin blocks (`::`), each sorted by ascending ASCII byte order.
fn compare_scope_directives(left: &str, right: &str) -> Ordering {
    let left_is_plugin = left.contains("::");
    let right_is_plugin = right.contains("::");
    left_is_plugin
        .cmp(&right_is_plugin)
        .then_with(|| left.as_bytes().cmp(right.as_bytes()))
}

/// Decodes one Top-Level Scope Block's members into `target`, applying security and domain filters.
fn decode_scope_block_into(
    scope: &SettingsScope,
    block: &BlockNode,
    target: &mut BTreeMap<String, SettingsValue>,
) {
    for member in &block.children {
        let Some((key, value)) = decode_block_member(member, 0) else {
            continue;
        };
        if validate_scope_key(scope, &key).is_err() {
            continue;
        }
        if !is_bucket_allowed(scope, Some(&key), SettingsBucket::VaultShared) {
            continue;
        }
        if value
            .validate_for_bucket(SettingsBucket::VaultShared)
            .is_err()
        {
            continue;
        }
        if let SettingsScope::Global(domain) = scope {
            if validate_global_option(domain, &key, &value).is_err() {
                continue;
            }
        }
        target.insert(key, value);
    }
}

/// Decodes one `FieldNode`, `list <k>`, or `record <k>` member into `(key, SettingsValue)`.
fn decode_block_member(
    member: &BlockMember,
    record_depth: usize,
) -> Option<(String, SettingsValue)> {
    match member {
        BlockMember::Field(field) => {
            let value = decode_scalar_field(field)?;
            Some((field.name.clone(), value))
        }
        BlockMember::SubBlock(sub_block) => {
            if sub_block.directive == NOM_LIST_SUB_BLOCK_DIRECTIVE {
                let items = decode_list_sub_block(sub_block)?;
                Some((sub_block.id.clone(), SettingsValue::StringList(items)))
            } else if sub_block.directive == NOM_RECORD_SUB_BLOCK_DIRECTIVE {
                if record_depth >= MAX_SYNCED_RECORD_DEPTH {
                    return None;
                }
                let mut record = BTreeMap::new();
                for child in &sub_block.children {
                    let (child_key, child_val) = decode_block_member(child, record_depth + 1)?;
                    if !is_valid_record_key(&child_key) || is_forbidden_secret_key(&child_key) {
                        return None;
                    }
                    record.insert(child_key, child_val);
                }
                Some((sub_block.id.clone(), SettingsValue::Record(record)))
            } else {
                None
            }
        }
    }
}

/// Decodes a `list <key> { values "a" "b" }` (or empty `list <key> { }`) sub-block losslessly.
fn decode_list_sub_block(block: &BlockNode) -> Option<Vec<String>> {
    if block.children.is_empty() {
        return Some(Vec::new());
    }
    if block.children.len() != 1 {
        return None;
    }
    let BlockMember::Field(field) = &block.children[0] else {
        return None;
    };
    if field.name != NOM_LIST_VALUES_FIELD || field.arguments.len() > MAX_SETTINGS_LIST_ITEMS {
        return None;
    }
    let mut items = Vec::with_capacity(field.arguments.len());
    for token in &field.arguments {
        let ArgumentToken::QuotedString(text) = token else {
            return None;
        };
        validate_settings_string(text).ok()?;
        items.push(text.clone());
    }
    Some(items)
}

/// Decodes a single-argument scalar `FieldNode` losslessly (`Bool`, `Int`, `FiniteFloat`, `String`).
fn decode_scalar_field(field: &FieldNode) -> Option<SettingsValue> {
    let [token] = field.arguments.as_slice() else {
        return None;
    };
    match token {
        ArgumentToken::QuotedString(text) => {
            validate_settings_string(text).ok()?;
            Some(SettingsValue::String(text.clone()))
        }
        ArgumentToken::BareWord(raw) => {
            if raw == "true" {
                Some(SettingsValue::Bool(true))
            } else if raw == "false" {
                Some(SettingsValue::Bool(false))
            } else if !raw.contains('.') && !raw.contains('e') && !raw.contains('E') {
                raw.parse::<i64>().ok().map(SettingsValue::Int)
            } else {
                raw.parse::<f64>()
                    .ok()
                    .and_then(|float_val| FiniteFloat::new(float_val).ok())
                    .map(SettingsValue::Float)
            }
        }
    }
}

/// Encodes a sorted map of `(key, SettingsValue)` entries into canonical `NOM Base 1.0.0` members
/// (direct scalar fields first sorted by `<name>`, followed by `list`/`record` sub-blocks sorted
/// by `(<directive>, <id>)`).
pub(crate) fn encode_entries_to_members(
    entries: &BTreeMap<String, SettingsValue>,
) -> Vec<BlockMember> {
    let mut field_members = Vec::new();
    let mut sub_blocks = Vec::new();

    for (key, value) in entries {
        match value {
            SettingsValue::Bool(flag) => {
                field_members.push(BlockMember::Field(FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord(if *flag {
                        "true".to_owned()
                    } else {
                        "false".to_owned()
                    })],
                    name: key.clone(),
                    span: None,
                }));
            }
            SettingsValue::Int(number) => {
                field_members.push(BlockMember::Field(FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord(number.to_string())],
                    name: key.clone(),
                    span: None,
                }));
            }
            SettingsValue::Float(number) => {
                field_members.push(BlockMember::Field(FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord(number.format_nom())],
                    name: key.clone(),
                    span: None,
                }));
            }
            SettingsValue::String(text) => {
                field_members.push(BlockMember::Field(FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::QuotedString(text.clone())],
                    name: key.clone(),
                    span: None,
                }));
            }
            SettingsValue::StringList(items) => {
                let children = if items.is_empty() {
                    Vec::new()
                } else {
                    vec![BlockMember::Field(FieldNode {
                        argument_spans: Vec::new(),
                        arguments: items
                            .iter()
                            .map(|item| ArgumentToken::QuotedString(item.clone()))
                            .collect(),
                        name: NOM_LIST_VALUES_FIELD.to_owned(),
                        span: None,
                    })]
                };
                sub_blocks.push(BlockNode {
                    attributes: BTreeMap::new(),
                    children,
                    directive: NOM_LIST_SUB_BLOCK_DIRECTIVE.to_owned(),
                    id: key.clone(),
                    modified: None,
                    span: None,
                });
            }
            SettingsValue::Record(map) => {
                sub_blocks.push(BlockNode {
                    attributes: BTreeMap::new(),
                    children: encode_entries_to_members(map),
                    directive: NOM_RECORD_SUB_BLOCK_DIRECTIVE.to_owned(),
                    id: key.clone(),
                    modified: None,
                    span: None,
                });
            }
            SettingsValue::Array(_) => {
                // Local-only Array values are rejected before reaching vault_shared encoding.
            }
        }
    }

    sub_blocks.sort_by(|left, right| {
        left.directive
            .as_bytes()
            .cmp(right.directive.as_bytes())
            .then_with(|| left.id.as_bytes().cmp(right.id.as_bytes()))
    });

    field_members.extend(sub_blocks.into_iter().map(BlockMember::SubBlock));
    field_members
}

/// Maps a Layer 1 [`NomBaseError`] into the closest [`CoreError`] config error variant.
pub(crate) const fn map_nom_base_error(error: NomBaseError) -> CoreError {
    match error.code {
        NomBaseErrorCode::LimitExceeded => CoreError::ConfigFileTooLarge {
            length: MAX_SYNCED_SETTINGS_FILE_BYTES + 1,
            max_length: MAX_SYNCED_SETTINGS_FILE_BYTES,
        },
        NomBaseErrorCode::InvalidEscapeSequence => {
            CoreError::ConfigInvalidEscape { line: error.line }
        }
        NomBaseErrorCode::UnterminatedString => {
            CoreError::ConfigUnterminatedString { line: error.line }
        }
        NomBaseErrorCode::UnexpectedToken | NomBaseErrorCode::UnclosedBlock => {
            CoreError::ConfigUnexpectedToken { line: error.line }
        }
        _ => CoreError::ConfigInvalidValue { line: error.line },
    }
}

/// Enforces `vault_shared` framing (`settings`, deterministic `<entity_id>`, `settings_spec 1.0.0`,
/// `tier vault_shared`, plus exact `plugin_id` match for plugin files), zero header attributes, no
/// `vault_id` field, and all resource bounds before applying or saving.
fn validate_nom_settings_file_node(
    file_node: &FileNode,
    target: VaultSharedFileTarget<'_>,
) -> Result<(), CoreError> {
    if file_node.nom_version != NOM_BASE_VERSION
        || file_node.entity.directive != VAULT_SHARED_ENTITY_DIRECTIVE
    {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    if !file_node.entity.attributes.is_empty() {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    if file_node.deleted.len() > MAX_SYNCED_DELETED_RECORDS {
        return Err(CoreError::ConfigValueTooLarge {
            length: file_node.deleted.len(),
            max_length: MAX_SYNCED_DELETED_RECORDS,
        });
    }
    if file_node.entity.fields.len() > MAX_SETTINGS_KEYS_PER_SCOPE {
        return Err(CoreError::ConfigMaxOptionsExceeded {
            max_options: MAX_SETTINGS_KEYS_PER_SCOPE,
        });
    }

    let mut has_spec = false;
    let mut has_tier = false;
    let mut declared_plugin_id: Option<&str> = None;
    for field in &file_node.entity.fields {
        match field.name.as_str() {
            "settings_spec" => {
                let [ArgumentToken::BareWord(version)] = field.arguments.as_slice() else {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                };
                if has_spec || version != SETTINGS_NOM_SPEC_VERSION {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
                has_spec = true;
            }
            "tier" => {
                let [ArgumentToken::BareWord(raw)] = field.arguments.as_slice() else {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                };
                if has_tier || SettingsBucket::from_token(raw) != Some(SettingsBucket::VaultShared)
                {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
                has_tier = true;
            }
            "plugin_id" => {
                let [ArgumentToken::BareWord(raw_plugin)] = field.arguments.as_slice() else {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                };
                if declared_plugin_id.is_some() || !is_valid_plugin_scope_name(raw_plugin) {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
                declared_plugin_id = Some(raw_plugin.as_str());
            }
            "vault_id" | "config_spec" => return Err(CoreError::ConfigInvalidValue { line: 1 }),
            _ => {}
        }
    }
    if !has_spec || !has_tier {
        return Err(CoreError::ConfigInvalidValue { line: 1 });
    }
    match target {
        VaultSharedFileTarget::Global => {
            if declared_plugin_id.is_some() || file_node.entity.id != VAULT_SHARED_ROOT_ENTITY_ID {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
        }
        VaultSharedFileTarget::Plugin(expected_plugin) => {
            if !is_valid_plugin_scope_name(expected_plugin)
                || declared_plugin_id != Some(expected_plugin)
                || file_node.entity.id != deterministic_plugin_settings_entity_id(expected_plugin)
            {
                return Err(CoreError::ConfigInvalidValue { line: 1 });
            }
        }
    }
    if file_node.entity.blocks.len() > MAX_SETTINGS_SCOPES {
        return Err(CoreError::ConfigMaxScopesExceeded {
            max_scopes: MAX_SETTINGS_SCOPES,
        });
    }

    let mut total_blocks: usize = 0;
    for block in &file_node.entity.blocks {
        if !block.attributes.is_empty() || block.modified.is_none() {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        }
        if SettingsScope::from_nom_directive(&block.directive).is_none() {
            return Err(CoreError::ConfigInvalidScope);
        }
        validate_nom_block_bounds(block, 2, &mut total_blocks)?;
    }
    Ok(())
}

/// Recursively validates nesting depth, per-block statement count, sibling key uniqueness, total
/// block count, and string bounds.
fn validate_nom_block_bounds(
    block: &BlockNode,
    body_depth: usize,
    total_blocks: &mut usize,
) -> Result<(), CoreError> {
    if body_depth > MAX_SYNCED_NOM_DEPTH {
        return Err(CoreError::ConfigValueTooLarge {
            length: body_depth,
            max_length: MAX_SYNCED_NOM_DEPTH,
        });
    }
    *total_blocks = total_blocks.saturating_add(1);
    if *total_blocks > MAX_SYNCED_TOTAL_BLOCKS {
        return Err(CoreError::ConfigValueTooLarge {
            length: *total_blocks,
            max_length: MAX_SYNCED_TOTAL_BLOCKS,
        });
    }
    if block.children.len() > MAX_SETTINGS_KEYS_PER_SCOPE {
        return Err(CoreError::ConfigMaxOptionsExceeded {
            max_options: MAX_SETTINGS_KEYS_PER_SCOPE,
        });
    }
    let mut seen_keys = BTreeSet::new();
    for member in &block.children {
        match member {
            BlockMember::Field(field) => {
                if field.arguments.len() > MAX_SETTINGS_LIST_ITEMS {
                    return Err(CoreError::ConfigValueTooLarge {
                        length: field.arguments.len(),
                        max_length: MAX_SETTINGS_LIST_ITEMS,
                    });
                }
                for token in &field.arguments {
                    validate_settings_string(token.as_str())?;
                }
                if !seen_keys.insert(field.name.as_str()) {
                    return Err(CoreError::ConfigInvalidKey);
                }
            }
            BlockMember::SubBlock(sub_block) => {
                if !sub_block.attributes.is_empty() || sub_block.modified.is_some() {
                    return Err(CoreError::ConfigInvalidValue { line: 1 });
                }
                if !seen_keys.insert(sub_block.id.as_str()) {
                    return Err(CoreError::ConfigInvalidKey);
                }
                validate_nom_block_bounds(sub_block, body_depth + 1, total_blocks)?;
            }
        }
    }
    Ok(())
}
