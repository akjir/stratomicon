// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, I/O-free `STRAT-CONFIG 0.8.0` codec, effective-document projection, and structured readers.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::{
    parse_nom_base, parse_nom_base_str, serialize_nom_base, ArgumentToken, BlockMember, BlockNode,
    EntityNode, FieldNode, FileNode, NomBaseError, NomBaseErrorCode, NOM_BASE_VERSION,
};
use stratomicon_library::{
    generate_entity_id, is_valid_entity_id, is_valid_sha256_hex, NomUtcTimestamp,
};
use stratomicon_plugin::PluginPermission;

use crate::error::CoreError;

use super::raw_validation::validate_raw_config_blocks;
use super::types::{
    ConfigDocument, ConfigScope, ConfigTier, ConfigValue, StoredPluginPolicy, StoredVaultRecord,
    MAX_CONFIG_FILE_BYTES,
};
use super::validation::{
    directive_to_scope, is_tier_allowed_for_directive, is_tier_allowed_for_option,
    is_valid_config_key, is_valid_plugin_namespace, parse_config_entity_headers,
    parse_field_to_config_value, validate_config_bounds, validate_config_scopes,
    CONFIG_SPEC_VERSION,
};

/// Validated in-memory `STRAT-CONFIG 0.8.0` file backed directly by a lossless `NOM Base 1.0.0` [`FileNode`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct StoredConfigFile {
    /// Lossless `NOM Base 1.0.0` AST preserving IDs, timestamps, sub-blocks, and unknown scopes.
    pub(super) file_node: FileNode,
    /// Verified tier declared in the file's `tier` direct Entity Field.
    pub(super) tier: ConfigTier,
    /// Optional validated 10-character Base62 vault identifier (`tier == vault_local` only).
    pub(super) vault_id: Option<String>,
}

impl StoredConfigFile {
    /// Creates a minimal valid `STRAT-CONFIG 0.8.0` file with zero blocks (`STRAT-CONFIG-014`).
    #[must_use]
    pub(crate) fn new_minimal(tier: ConfigTier, now: NomUtcTimestamp) -> Self {
        Self::new_minimal_with_vault_id(tier, None, now)
    }

    /// Creates a minimal valid `tier vault_local` `config.nom` bound to `vault_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::ConfigInvalidValue`] when `vault_id` is not a valid 10-char Base62 ID.
    pub(crate) fn new_minimal_for_vault_local(
        vault_id: &str,
        now: NomUtcTimestamp,
    ) -> Result<Self, CoreError> {
        if !is_valid_entity_id(vault_id) {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        }
        Ok(Self::new_minimal_with_vault_id(
            ConfigTier::VaultLocal,
            Some(vault_id.to_owned()),
            now,
        ))
    }

    /// Creates a minimal valid `STRAT-CONFIG 0.8.0` file with optional `vault_id` header.
    fn new_minimal_with_vault_id(
        tier: ConfigTier,
        vault_id: Option<String>,
        now: NomUtcTimestamp,
    ) -> Self {
        let mut fields = vec![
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
        if let Some(ref id) = vault_id {
            fields.push(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord(id.clone())],
                name: "vault_id".to_owned(),
                span: None,
            });
        }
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
        Self {
            file_node,
            tier,
            vault_id,
        }
    }

    /// Overlays this tier file's permitted options onto `document` (`STRAT-CONFIG-014`).
    pub(crate) fn apply_overlay_to_document(&self, document: &mut ConfigDocument) {
        let folded_blocks = self.ordered_scope_blocks_folded();
        for (directive, blocks) in folded_blocks {
            if !is_tier_allowed_for_directive(self.tier, &directive) {
                continue;
            }
            let Some(scope) = directive_to_scope(&directive) else {
                continue;
            };
            apply_folded_blocks_to_document(document, self.tier, &scope, &directive, &blocks);
        }
    }

    /// Parses UTF-8 bytes of a `tier vault_local` `config.nom` and verifies `vault_id` matches.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when parsing, framing, tier verification, or `vault_id` check fails.
    pub(crate) fn parse_strict_bytes_for_vault_local(
        bytes: &[u8],
        expected_vault_id: &str,
    ) -> Result<Self, CoreError> {
        let parsed = Self::parse_strict_bytes(bytes, Some(ConfigTier::VaultLocal))?;
        if parsed.vault_id.as_deref() != Some(expected_vault_id) {
            return Err(CoreError::ConfigInvalidValue { line: 1 });
        }
        Ok(parsed)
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
        self.apply_overlay_to_document(&mut document);
        document
    }

    /// Returns all Top-Level Blocks matching `directive` in ascending `(modified, id)` order.
    fn blocks_for_directive(&self, directive: &str) -> Vec<&BlockNode> {
        let mut matched: Vec<&BlockNode> = self
            .file_node
            .entity
            .blocks
            .iter()
            .filter(|block| block.directive == directive)
            .collect();
        matched.sort_unstable_by(|left, right| compare_duplicate_scope_blocks(left, right));
        matched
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
                blocks.sort_unstable_by(|left, right| compare_duplicate_scope_blocks(left, right));
            }
        }
        grouped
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

/// Orders duplicate Top-Level Blocks sharing the same `<scope_directive>` per `NOM-SYNC-013`.
pub(super) fn compare_duplicate_scope_blocks(left: &BlockNode, right: &BlockNode) -> Ordering {
    left.modified
        .cmp(&right.modified)
        .then_with(|| left.id.as_bytes().cmp(right.id.as_bytes()))
}

/// Maps a Layer 1 [`NomBaseError`] onto the corresponding [`CoreError`].
pub(super) fn map_nom_base_error(error: NomBaseError) -> CoreError {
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

/// Projects one folded scope directive's blocks onto `document`.
fn apply_folded_blocks_to_document(
    document: &mut ConfigDocument,
    tier: ConfigTier,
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
        "plugins" => project_plugins_blocks(document, tier, scope, blocks),
        "vaults" => project_vaults_blocks(document, scope, blocks),
        _ => {
            for block in blocks {
                project_scalar_fields(document, tier, scope, directive, block);
            }
        }
    }
}

/// Applies one direct field from a `plugin <id>` sub-block onto `entry`.
fn apply_plugin_policy_field(field: &FieldNode, entry: &mut StoredPluginPolicy) {
    let Some(first) = field.arguments.first() else {
        return;
    };
    match field.name.as_str() {
        "approved_permissions" => {
            entry.approved_permissions = collect_approved_host_permissions(&field.arguments);
            entry.approved_permissions_present = true;
        }
        "enabled" => {
            if let Some(flag) = parse_bare_bool(first) {
                entry.enabled = Some(flag);
            }
        }
        "permissions_approved_at" => {
            if let Some(timestamp) = parse_bare_timestamp(first) {
                entry.permissions_approved_at = Some(timestamp);
            }
        }
        "permissions_sha256" => {
            if let Some(digest) = parse_quoted_sha256(first) {
                entry.permissions_sha256 = Some(digest);
            }
        }
        "wasm_approved" => {
            if let Some(flag) = parse_bare_bool(first) {
                entry.wasm_approved = flag;
                entry.wasm_approved_present = true;
            }
        }
        "wasm_approved_at" => {
            if let Some(timestamp) = parse_bare_timestamp(first) {
                entry.wasm_approved_at = Some(timestamp);
            }
        }
        "wasm_sha256" => {
            if let Some(digest) = parse_quoted_sha256(first) {
                entry.wasm_sha256 = Some(digest);
            }
        }
        _ => {}
    }
}

/// Applies fields from one `plugin <id>` sub-block onto `entry`.
fn apply_plugin_sub_block_fields(sub_block: &BlockNode, entry: &mut StoredPluginPolicy) {
    for member in &sub_block.children {
        if let BlockMember::Field(field) = member {
            apply_plugin_policy_field(field, entry);
        }
    }
}

/// Collects deduplicated sorted host-privileged permissions from an `approved_permissions` field.
fn collect_approved_host_permissions(arguments: &[ArgumentToken]) -> Vec<String> {
    let mut collected = BTreeSet::new();
    for argument in arguments {
        let ArgumentToken::BareWord(raw) = argument else {
            continue;
        };
        if PluginPermission::from_str_name(raw).is_some_and(PluginPermission::is_host_privileged) {
            collected.insert(raw.clone());
        }
    }
    collected.into_iter().collect()
}

/// Extracts `plugin <id>` sub-blocks from a `plugins` Top-Level Block.
fn collect_plugin_policy_sub_blocks(
    block: &BlockNode,
    policies: &mut BTreeMap<String, StoredPluginPolicy>,
) {
    for member in &block.children {
        let BlockMember::SubBlock(sub_block) = member else {
            continue;
        };
        if sub_block.directive != "plugin" || !is_valid_plugin_namespace(&sub_block.id) {
            continue;
        }
        let entry = policies.entry(sub_block.id.clone()).or_default();
        apply_plugin_sub_block_fields(sub_block, entry);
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
                update_vault_active_id(field, active_id);
            }
            BlockMember::SubBlock(sub_block) if sub_block.directive == "vault" => {
                record_vault_sub_block(sub_block, records, seen);
            }
            BlockMember::Field(_) | BlockMember::SubBlock(_) => {}
        }
    }
}

/// Extracts the quoted `path` field value from one `vault <id>` sub-block.
fn extract_vault_path_field(sub_block: &BlockNode) -> Option<String> {
    for child in &sub_block.children {
        let BlockMember::Field(field) = child else {
            continue;
        };
        if field.name != "path" {
            continue;
        }
        if let Some(ArgumentToken::QuotedString(text)) = field.arguments.first() {
            return Some(text.clone());
        }
    }
    None
}

/// Parses a `BareWord` boolean token (`true` or `false`).
fn parse_bare_bool(token: &ArgumentToken) -> Option<bool> {
    let ArgumentToken::BareWord(raw) = token else {
        return None;
    };
    raw.parse::<bool>().ok()
}

/// Parses a `BareWord` strict UTC timestamp token (`NOM-TYPE-001`).
fn parse_bare_timestamp(token: &ArgumentToken) -> Option<NomUtcTimestamp> {
    let ArgumentToken::BareWord(raw) = token else {
        return None;
    };
    NomUtcTimestamp::parse_strict(raw)
}

/// Parses a `QuotedString` token validated as a 64-character lowercase SHA-256 hex digest.
fn parse_quoted_sha256(token: &ArgumentToken) -> Option<String> {
    let ArgumentToken::QuotedString(hex) = token else {
        return None;
    };
    is_valid_sha256_hex(hex).then(|| hex.clone())
}

/// Projects `file-handling` `handler <ext>` sub-blocks into flat `ConfigDocument` override strings.
fn project_file_handling_block(
    document: &mut ConfigDocument,
    scope: &ConfigScope,
    block: &BlockNode,
) {
    for member in &block.children {
        let BlockMember::SubBlock(sub_block) = member else {
            continue;
        };
        if let Some(value) = project_handler_sub_block(sub_block) {
            let _ = document.set(scope.clone(), &sub_block.id, ConfigValue::String(value));
        }
    }
}

/// Projects one `handler <ext>` sub-block into `"external"`, `"none"`, or `"plugin:<id>"`.
fn project_handler_sub_block(sub_block: &BlockNode) -> Option<String> {
    if sub_block.directive != "handler" {
        return None;
    }
    let mut action: Option<&str> = None;
    let mut plugin_id: Option<&str> = None;
    for child in &sub_block.children {
        let BlockMember::Field(field) = child else {
            continue;
        };
        let first_value = field.arguments.first().map(ArgumentToken::as_str);
        if field.name == "action" && action.is_none() {
            action = first_value;
        } else if field.name == "plugin_id" && plugin_id.is_none() {
            plugin_id = first_value;
        }
    }
    match (action, plugin_id) {
        (Some("external"), None) => Some("external".to_owned()),
        (Some("none"), None) => Some("none".to_owned()),
        (Some("plugin"), Some(id)) if is_valid_plugin_namespace(id) => Some(format!("plugin:{id}")),
        _ => None,
    }
}

/// Projects folded `plugins` Top-Level Blocks into flat `ConfigDocument` fields and policy lists,
/// merging overlay sub-blocks onto any prior tier entries already present in `document`.
fn project_plugins_blocks(
    document: &mut ConfigDocument,
    tier: ConfigTier,
    scope: &ConfigScope,
    blocks: &[&BlockNode],
) {
    let mut policies = BTreeMap::new();
    for block in blocks {
        project_scalar_fields(document, tier, scope, "plugins", block);
        collect_plugin_policy_sub_blocks(block, &mut policies);
    }
    let mut disabled_set: BTreeSet<String> = document
        .get_string_list(scope, "disabled")
        .map(|items| items.iter().cloned().collect())
        .unwrap_or_default();
    let mut approved_set: BTreeSet<String> = document
        .get_string_list(scope, "approved_external_wasm")
        .map(|items| items.iter().cloned().collect())
        .unwrap_or_default();

    for (plugin_id, policy) in &policies {
        match policy.enabled {
            Some(false) => {
                disabled_set.insert(plugin_id.clone());
            }
            Some(true) => {
                disabled_set.remove(plugin_id);
            }
            None => {}
        }
        if policy.wasm_approved_present {
            if policy.wasm_approved {
                approved_set.insert(plugin_id.clone());
            } else {
                approved_set.remove(plugin_id);
            }
        }
    }

    let _ = document.set(
        scope.clone(),
        "disabled",
        ConfigValue::StringList(disabled_set.into_iter().collect()),
    );
    let _ = document.set(
        scope.clone(),
        "approved_external_wasm",
        ConfigValue::StringList(approved_set.into_iter().collect()),
    );
}

/// Projects direct scalar/list Fields of `block` into `document`, enforcing field-level tier policy.
fn project_scalar_fields(
    document: &mut ConfigDocument,
    tier: ConfigTier,
    scope: &ConfigScope,
    directive: &str,
    block: &BlockNode,
) {
    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        if !is_tier_allowed_for_option(tier, directive, &field.name) {
            continue;
        }
        if let Some(value) = parse_field_to_config_value(field) {
            let _ = document.set(scope.clone(), &field.name, value);
        }
    }
}

/// Projects folded `vaults` Top-Level Blocks into flat `ConfigDocument` vault entries.
fn project_vaults_blocks(
    document: &mut ConfigDocument,
    scope: &ConfigScope,
    blocks: &[&BlockNode],
) {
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

/// Records one unique `vault <id>` sub-block with a quoted `path` into `records`.
fn record_vault_sub_block(
    sub_block: &BlockNode,
    records: &mut Vec<StoredVaultRecord>,
    seen: &mut BTreeSet<String>,
) {
    let Some(vault_path) = extract_vault_path_field(sub_block) else {
        return;
    };
    if seen.insert(sub_block.id.clone()) {
        records.push(StoredVaultRecord {
            id: sub_block.id.clone(),
            path: vault_path,
        });
    }
}

/// Updates `active_id` when a `vaults` `active_id` field carries a valid vault identifier.
fn update_vault_active_id(field: &FieldNode, active_id: &mut Option<String>) {
    let Some(first) = field.arguments.first() else {
        return;
    };
    let candidate = first.as_str();
    if is_valid_entity_id(candidate) || is_valid_config_key(candidate) {
        *active_id = Some(candidate.to_owned());
    }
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
    if reject_duplicate_scopes {
        validate_raw_config_blocks(tier, &file_node.entity.blocks)?;
    }
    Ok(StoredConfigFile {
        file_node,
        tier,
        vault_id,
    })
}
