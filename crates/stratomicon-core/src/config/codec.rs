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
    is_valid_option_key_for_directive, is_valid_plugin_namespace, parse_config_entity_headers,
    parse_field_to_config_value, scope_to_directive, validate_config_bounds,
    validate_config_scopes, validate_core_option_value, CONFIG_SPEC_VERSION,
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
                attributes: BTreeMap::new(),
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
        let mut indices = BTreeMap::new();

        for block in self.blocks_for_directive("vaults") {
            collect_vault_entries_from_block(block, &mut active_id, &mut records, &mut indices);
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

    /// Projects the options stored directly inside this tier file for `scope` without merging defaults.
    #[must_use]
    pub(crate) fn read_scope_options(&self, scope: &ConfigScope) -> BTreeMap<String, ConfigValue> {
        let Ok(directive) = scope_to_directive(scope) else {
            return BTreeMap::new();
        };
        if !is_tier_allowed_for_directive(self.tier, &directive) {
            return BTreeMap::new();
        }
        let blocks = self.blocks_for_directive(&directive);
        if blocks.is_empty() {
            return BTreeMap::new();
        }
        let mut isolated = ConfigDocument::empty();
        apply_folded_blocks_to_document(&mut isolated, self.tier, scope, &directive, &blocks);
        isolated.get_section(scope)
    }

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

/// Per-sub-block policy accumulator preventing stale SHA-256 pin inheritance across blocks or fields.
#[derive(Default)]
struct LocalPluginPolicyState {
    approved_permissions_count: u8,
    permissions_sha256_count: u8,
    permissions_sha256_invalid: bool,
    policy: StoredPluginPolicy,
    wasm_approved_count: u8,
    wasm_sha256_count: u8,
    wasm_sha256_invalid: bool,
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

/// Parses one `plugin <id>` sub-block into an isolated [`StoredPluginPolicy`], failing closed on
/// malformed, missing, or duplicated SHA-256 pins while preserving explicit-presence flags for
/// cross-tier revocation.
pub(super) fn parse_plugin_policy_sub_block(sub_block: &BlockNode) -> StoredPluginPolicy {
    let mut state = LocalPluginPolicyState::default();
    for member in &sub_block.children {
        if let BlockMember::Field(field) = member {
            apply_local_plugin_policy_field(field, &mut state);
        }
    }
    if !state.policy.wasm_approved
        || state.policy.wasm_sha256.is_none()
        || state.wasm_sha256_invalid
        || state.wasm_approved_count > 1
        || state.wasm_sha256_count > 1
    {
        state.policy.wasm_approved = false;
        state.policy.wasm_sha256 = None;
        state.policy.wasm_approved_at = None;
    }
    if state.policy.approved_permissions.is_empty()
        || state.policy.permissions_sha256.is_none()
        || state.permissions_sha256_invalid
        || state.approved_permissions_count > 1
        || state.permissions_sha256_count > 1
    {
        state.policy.approved_permissions.clear();
        state.policy.permissions_sha256 = None;
        state.policy.permissions_approved_at = None;
    }
    state.policy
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
        "file-handling" | "link-handling" => {
            for block in blocks {
                project_handler_scope_block(document, scope, directive, block);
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

/// Applies one direct field from a `plugin <id>` sub-block onto a fresh local policy state.
fn apply_local_plugin_policy_field(field: &FieldNode, state: &mut LocalPluginPolicyState) {
    match field.name.as_str() {
        "approved_permissions" => {
            state.approved_permissions_count = state.approved_permissions_count.saturating_add(1);
            state.policy.approved_permissions = collect_approved_host_permissions(&field.arguments);
            state.policy.approved_permissions_present = true;
        }
        "enabled" => {
            if let [first] = field.arguments.as_slice() {
                if let Some(flag) = parse_bare_bool(first) {
                    state.policy.enabled = Some(flag);
                }
            }
        }
        "permissions_approved_at" => {
            state.policy.permissions_approved_at = match field.arguments.as_slice() {
                [first] => parse_bare_timestamp(first),
                _ => None,
            };
        }
        "permissions_sha256" => {
            state.permissions_sha256_count = state.permissions_sha256_count.saturating_add(1);
            if let Some(digest) = parse_single_quoted_sha256(&field.arguments) {
                state.policy.permissions_sha256 = Some(digest);
            } else {
                state.policy.permissions_sha256 = None;
                state.permissions_sha256_invalid = true;
            }
        }
        "wasm_approved" => {
            state.wasm_approved_count = state.wasm_approved_count.saturating_add(1);
            state.policy.wasm_approved_present = true;
            if let Some(flag) = parse_single_bare_bool(&field.arguments) {
                state.policy.wasm_approved = flag;
            } else {
                state.policy.wasm_approved = false;
                state.wasm_sha256_invalid = true;
            }
        }
        "wasm_approved_at" => {
            state.policy.wasm_approved_at = match field.arguments.as_slice() {
                [first] => parse_bare_timestamp(first),
                _ => None,
            };
        }
        "wasm_sha256" => {
            state.wasm_sha256_count = state.wasm_sha256_count.saturating_add(1);
            if let Some(digest) = parse_single_quoted_sha256(&field.arguments) {
                state.policy.wasm_sha256 = Some(digest);
            } else {
                state.policy.wasm_sha256 = None;
                state.wasm_sha256_invalid = true;
            }
        }
        _ => {}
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

/// Extracts `plugin <id>` sub-blocks from a `plugins` Top-Level Block, merging policy groups atomically.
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
        let parsed = parse_plugin_policy_sub_block(sub_block);
        let entry = policies.entry(sub_block.id.clone()).or_default();
        merge_plugin_policy_groups(entry, parsed);
    }
}

/// Extracts `active_id` and ordered `vault <id> { path "..." }` entries from a `vaults` block.
fn collect_vault_entries_from_block(
    block: &BlockNode,
    active_id: &mut Option<String>,
    records: &mut Vec<StoredVaultRecord>,
    indices: &mut BTreeMap<String, usize>,
) {
    for member in &block.children {
        match member {
            BlockMember::Field(field) if field.name == "active_id" => {
                update_vault_active_id(field, active_id);
            }
            BlockMember::SubBlock(sub_block) if sub_block.directive == "vault" => {
                record_vault_sub_block(sub_block, records, indices);
            }
            BlockMember::Field(_) | BlockMember::SubBlock(_) => {}
        }
    }
}

/// Extracts the single non-empty quoted `path` field value from one `vault <id>` sub-block.
fn extract_vault_path_field(sub_block: &BlockNode) -> Option<String> {
    for child in &sub_block.children {
        let BlockMember::Field(field) = child else {
            continue;
        };
        if field.name != "path" {
            continue;
        }
        if let [ArgumentToken::QuotedString(text)] = field.arguments.as_slice() {
            if !text.trim().is_empty() {
                return Some(text.clone());
            }
        }
    }
    None
}

/// Atomically merges `incoming` policy groups onto `target` so newer approvals never inherit prior pins.
fn merge_plugin_policy_groups(target: &mut StoredPluginPolicy, incoming: StoredPluginPolicy) {
    if incoming.enabled.is_some() {
        target.enabled = incoming.enabled;
    }
    if incoming.wasm_approved_present {
        target.wasm_approved = incoming.wasm_approved;
        target.wasm_approved_present = true;
        target.wasm_sha256 = incoming.wasm_sha256;
        target.wasm_approved_at = incoming.wasm_approved_at;
    }
    if incoming.approved_permissions_present {
        target.approved_permissions = incoming.approved_permissions;
        target.approved_permissions_present = true;
        target.permissions_sha256 = incoming.permissions_sha256;
        target.permissions_approved_at = incoming.permissions_approved_at;
    }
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

/// Parses an exact single-argument `BareWord` boolean token list.
fn parse_single_bare_bool(arguments: &[ArgumentToken]) -> Option<bool> {
    let [first] = arguments else {
        return None;
    };
    parse_bare_bool(first)
}

/// Parses an exact single-argument `QuotedString` SHA-256 hex digest token list.
fn parse_single_quoted_sha256(arguments: &[ArgumentToken]) -> Option<String> {
    let [first] = arguments else {
        return None;
    };
    parse_quoted_sha256(first)
}

/// Projects `file-handling` or `link-handling` `handler <id>` sub-blocks into flat `ConfigDocument` overrides.
fn project_handler_scope_block(
    document: &mut ConfigDocument,
    scope: &ConfigScope,
    directive: &str,
    block: &BlockNode,
) {
    for member in &block.children {
        let BlockMember::SubBlock(sub_block) = member else {
            continue;
        };
        if !is_valid_option_key_for_directive(directive, &sub_block.id) {
            continue;
        }
        if let Some(value) = project_handler_sub_block(sub_block) {
            let _ = document.upsert_resolved_option(
                scope.clone(),
                &sub_block.id,
                ConfigValue::String(value),
            );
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
        project_plugins_scalar_fields(document, tier, scope, block);
        collect_plugin_policy_sub_blocks(block, &mut policies);
    }
    let mut disabled_set: BTreeSet<String> = document
        .get_string_list(scope, "disabled")
        .map_or_default(|items| items.iter().cloned().collect());
    let mut approved_set: BTreeSet<String> = document
        .get_string_list(scope, "approved_external_wasm")
        .map_or_default(|items| items.iter().cloned().collect());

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
            if policy.wasm_approved && policy.wasm_sha256.is_some() {
                approved_set.insert(plugin_id.clone());
            } else {
                approved_set.remove(plugin_id);
            }
        }
    }

    let _ = document.upsert_resolved_option(
        scope.clone(),
        "disabled",
        ConfigValue::StringList(disabled_set.into_iter().collect()),
    );
    let _ = document.upsert_resolved_option(
        scope.clone(),
        "approved_external_wasm",
        ConfigValue::StringList(approved_set.into_iter().collect()),
    );
}

/// Projects only permitted scalar fields (`allow_external`, `wasm_enabled`) from a `plugins` block,
/// preventing arbitrary direct fields from overwriting synthesized policy lists.
fn project_plugins_scalar_fields(
    document: &mut ConfigDocument,
    tier: ConfigTier,
    scope: &ConfigScope,
    block: &BlockNode,
) {
    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        if !matches!(field.name.as_str(), "allow_external" | "wasm_enabled") {
            continue;
        }
        if !is_tier_allowed_for_option(tier, "plugins", &field.name) {
            continue;
        }
        if let Some(value @ ConfigValue::Bool(_)) = parse_field_to_config_value(field) {
            let _ = document.upsert_resolved_option(scope.clone(), &field.name, value);
        }
    }
}

/// Projects direct scalar/list Fields of `block` into `document`, enforcing field-level tier,
/// secret-hygiene, and Core option validation (`STRAT-CONFIG-008`, `STRAT-CONFIG-014`).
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
        if !is_tier_allowed_for_option(tier, directive, &field.name)
            || !is_valid_option_key_for_directive(directive, &field.name)
        {
            continue;
        }
        let Some(mut value) = parse_field_to_config_value(field) else {
            continue;
        };
        if matches!(scope, ConfigScope::Module(_))
            && validate_core_option_value(directive, &field.name, &value).is_err()
        {
            continue;
        }
        if matches!(
            (directive, field.name.as_str()),
            ("app", "ribbon_order") | ("core" | "history", "excluded_paths")
        ) {
            if let ConfigValue::String(single) = value {
                value = ConfigValue::StringList(vec![single]);
            }
        }
        let _ = document.upsert_resolved_option(scope.clone(), &field.name, value);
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
    let mut indices = BTreeMap::new();
    for block in blocks {
        collect_vault_entries_from_block(block, &mut active_id, &mut records, &mut indices);
    }
    let valid_active_id =
        active_id.filter(|active| records.iter().any(|entry| entry.id == *active));
    let mut ids = Vec::with_capacity(records.len());
    for record in records {
        ids.push(record.id.clone());
        let _ = document.upsert_resolved_option(
            scope.clone(),
            &record.id,
            ConfigValue::String(record.path),
        );
    }
    let _ =
        document.upsert_resolved_option(scope.clone(), "vault_ids", ConfigValue::StringList(ids));
    if let Some(active) = valid_active_id {
        let _ = document.upsert_resolved_option(
            scope.clone(),
            "active_id",
            ConfigValue::String(active),
        );
    }
}

/// Records or updates one `vault <id>` sub-block with a validated Base62 ID and non-empty quoted `path`.
fn record_vault_sub_block(
    sub_block: &BlockNode,
    records: &mut Vec<StoredVaultRecord>,
    indices: &mut BTreeMap<String, usize>,
) {
    if !is_valid_entity_id(&sub_block.id) {
        return;
    }
    let Some(vault_path) = extract_vault_path_field(sub_block) else {
        return;
    };
    if let Some(&existing_index) = indices.get(&sub_block.id) {
        records[existing_index].path = vault_path;
    } else {
        indices.insert(sub_block.id.clone(), records.len());
        records.push(StoredVaultRecord {
            id: sub_block.id.clone(),
            path: vault_path,
        });
    }
}

/// Updates `active_id` when a `vaults` `active_id` field carries a valid 10-char Base62 vault ID.
fn update_vault_active_id(field: &FieldNode, active_id: &mut Option<String>) {
    let [first] = field.arguments.as_slice() else {
        return;
    };
    let candidate = first.as_str();
    if is_valid_entity_id(candidate) {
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
    if !file_node.entity.attributes.is_empty() {
        return Err(CoreError::ConfigInvalidValue {
            line: file_node.entity.location().line,
        });
    }
    for block in &file_node.entity.blocks {
        if !block.attributes.is_empty() {
            return Err(CoreError::ConfigInvalidValue {
                line: block.location().line,
            });
        }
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

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;

    use super::*;

    #[test]
    fn duplicate_plugins_block_cannot_inherit_prior_sha256_pin_for_escalated_permissions() {
        let digest = "a".repeat(64);
        let raw_malformed_pin = format!(
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-05T12:10:00Z {{\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    plugins blk001 2026-12-05T12:00:00Z {{\n",
                "        plugin ext {{\n",
                "            approved_permissions system_fs:read\n",
                "            permissions_sha256 \"{digest}\"\n",
                "            wasm_approved true\n",
                "            wasm_sha256 \"{digest}\"\n",
                "        }}\n",
                "    }}\n\n",
                "    plugins blk002 2026-12-05T12:05:00Z {{\n",
                "        plugin ext {{\n",
                "            approved_permissions system_fs:read system_fs:write os:launch\n",
                "            permissions_sha256 \"not-a-sha256\"\n",
                "            wasm_approved true\n",
                "            wasm_sha256 \"bad-digest\"\n",
                "        }}\n",
                "    }}\n",
                "}}\n",
            ),
            digest = digest
        );
        let stored = StoredConfigFile::parse_strict_bytes(
            raw_malformed_pin.as_bytes(),
            Some(ConfigTier::Device),
        )
        .expect("read-only load tolerates duplicate scopes");
        let policies = stored.read_plugin_policies();
        let external_policy = policies.get("ext").expect("ext policy");
        assert_eq!(external_policy.permissions_sha256, None);
        assert_eq!(external_policy.wasm_sha256, None);

        let raw_omitted_pin = format!(
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-05T12:10:00Z {{\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    plugins blk001 2026-12-05T12:00:00Z {{\n",
                "        plugin ext {{\n",
                "            approved_permissions system_fs:read\n",
                "            permissions_sha256 \"{digest}\"\n",
                "            wasm_approved true\n",
                "            wasm_sha256 \"{digest}\"\n",
                "        }}\n",
                "    }}\n\n",
                "    plugins blk002 2026-12-05T12:05:00Z {{\n",
                "        plugin ext {{\n",
                "            approved_permissions system_fs:read os:launch\n",
                "            wasm_approved true\n",
                "        }}\n",
                "    }}\n",
                "}}\n",
            ),
            digest = digest
        );
        let stored_omitted = StoredConfigFile::parse_strict_bytes(
            raw_omitted_pin.as_bytes(),
            Some(ConfigTier::Device),
        )
        .expect("read-only load tolerates duplicate scopes");
        let omitted_ext = stored_omitted
            .read_plugin_policies()
            .remove("ext")
            .expect("ext policy");
        assert_eq!(omitted_ext.permissions_sha256, None);
        assert_eq!(omitted_ext.wasm_sha256, None);

        let raw_intra_block_dup_and_extra_args = format!(
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-05T12:10:00Z {{\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    plugins blk001 2026-12-05T12:00:00Z {{\n",
                "        plugin ext-dup {{\n",
                "            approved_permissions system_fs:read\n",
                "            permissions_sha256 \"{digest}\"\n",
                "            approved_permissions system_fs:read os:launch\n",
                "        }}\n",
                "        plugin ext-extra {{\n",
                "            wasm_approved true trailing\n",
                "            wasm_sha256 \"{digest}\" extra\n",
                "        }}\n",
                "        plugin ext-reversed {{\n",
                "            permissions_sha256 \"{digest}\"\n",
                "            approved_permissions system_fs:read\n",
                "        }}\n",
                "    }}\n",
                "}}\n",
            ),
            digest = digest
        );
        let stored_intra = StoredConfigFile::parse_strict_bytes(
            raw_intra_block_dup_and_extra_args.as_bytes(),
            Some(ConfigTier::Device),
        )
        .expect("parse intra-block cases");
        let intra_policies = stored_intra.read_plugin_policies();
        assert_eq!(intra_policies["ext-dup"].permissions_sha256, None);
        assert_eq!(intra_policies["ext-extra"].wasm_sha256, None);
        assert_eq!(
            intra_policies["ext-reversed"].permissions_sha256.as_deref(),
            Some(digest.as_str())
        );
    }

    #[test]
    fn read_only_load_must_not_project_sync_secret_keys_or_userinfo_urls_into_config_document() {
        let raw = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-05T12:00:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    sync 3xN9rT 2026-12-05T12:00:00Z {\n",
            "        webdav_password \"super-secret-password\"\n",
            "        WebDav_PassWord \"upper-secret\"\n",
            "        api_token \"bearer-secret-token\"\n",
            "        authorization \"Basic dXNlcjpwYXNz\"\n",
            "        webdav_url \"https://alice:hunter2@dav.example.com/dav\"\n",
            "    }\n",
            "}\n",
        );
        let stored = StoredConfigFile::parse_strict_bytes(raw.as_bytes(), Some(ConfigTier::Device))
            .expect("parse_strict_bytes succeeds");
        let effective = stored.to_effective_document();
        assert_eq!(effective.get_module_str("sync", "webdav_password"), None);
        assert_eq!(effective.get_module_str("sync", "WebDav_PassWord"), None);
        assert_eq!(effective.get_module_str("sync", "api_token"), None);
        assert_eq!(effective.get_module_str("sync", "authorization"), None);
        assert_eq!(effective.get_module_str("sync", "webdav_url"), Some(""));

        let remote_http_raw = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-05T12:00:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    sync 3xN9rT 2026-12-05T12:00:00Z {\n",
            "        webdav_url \"http://public.example.com/dav\"\n",
            "    }\n",
            "}\n",
        );
        let stored_remote_http = StoredConfigFile::parse_strict_bytes(
            remote_http_raw.as_bytes(),
            Some(ConfigTier::Device),
        )
        .expect("parse remote http");
        assert_eq!(
            stored_remote_http
                .to_effective_document()
                .get_module_str("sync", "webdav_url"),
            Some("")
        );
    }

    #[test]
    fn duplicate_vaults_blocks_must_use_newer_path_and_skip_invalid_vault_ids() {
        let raw = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-05T12:10:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    vaults blk001 2026-12-05T12:00:00Z {\n",
            "        active_id 9dAnGlInG1\n",
            "        vault 2vAuLtId01 {\n",
            "            path \"/tmp/old-vault-path\"\n",
            "        }\n",
            "        vault bad_vault_id {\n",
            "            path \"/tmp/bad-id-vault\"\n",
            "        }\n",
            "    }\n\n",
            "    vaults blk002 2026-12-05T12:05:00Z {\n",
            "        vault 2vAuLtId01 {\n",
            "            path \"/tmp/new-vault-path\"\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        let stored = StoredConfigFile::parse_strict_bytes(raw.as_bytes(), Some(ConfigTier::Device))
            .expect("parse duplicate vaults");
        let (active_id, entries) = stored.read_vault_entries();
        assert_eq!(active_id, None);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].id, "2vAuLtId01");
        assert_eq!(entries[0].path, "/tmp/new-vault-path");

        let effective = stored.to_effective_document();
        assert_eq!(effective.get_module_str("vaults", "active_id"), None);
        assert_eq!(
            effective.get_module_str("vaults", "2vAuLtId01"),
            Some("/tmp/new-vault-path")
        );
    }

    #[test]
    fn project_plugins_blocks_must_not_let_direct_disabled_field_wipe_device_disabled_or_drop_65_entries(
    ) {
        let device_raw = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-05T12:00:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    plugins 3xN9rT 2026-12-05T12:00:00Z {\n",
            "        plugin pdf {\n",
            "            enabled false\n",
            "        }\n",
            "        plugin unpinned-wasm {\n",
            "            wasm_approved true\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        let local_raw = concat!(
            "NOM 1.0.0\n\n",
            "config 5mN8qRs3Uy 2026-12-05T12:05:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier vault_local\n",
            "    vault_id 2vAuLtId01\n\n",
            "    plugins 9aB3cD 2026-12-05T12:05:00Z {\n",
            "        disabled \"bogus\"\n",
            "        approved_external_wasm \"spoof-a\" \"spoof-b\"\n",
            "    }\n",
            "}\n",
        );
        let device =
            StoredConfigFile::parse_strict_bytes(device_raw.as_bytes(), Some(ConfigTier::Device))
                .expect("device");
        let local = StoredConfigFile::parse_strict_bytes(
            local_raw.as_bytes(),
            Some(ConfigTier::VaultLocal),
        )
        .expect("local read-only load");
        let mut document = device.to_effective_document();
        local.apply_overlay_to_document(&mut document);
        assert_eq!(
            document.get_module_string_list("plugins", "disabled"),
            Some(&["pdf".to_owned()][..])
        );
        assert_eq!(
            document.get_module_string_list("plugins", "approved_external_wasm"),
            Some(&[][..]),
            "unpinned wasm_approved and direct approved_external_wasm must never populate approved list"
        );

        let mut many = String::from(
            "NOM 1.0.0\n\nconfig 4kM9pQr2Tx 2026-12-05T12:00:00Z {\n    config_spec 0.8.0\n    tier device\n\n    plugins 3xN9rT 2026-12-05T12:00:00Z {\n",
        );
        for index in 0..65 {
            let _ = write!(
                many,
                "        plugin p-{index:02} {{\n            enabled false\n        }}\n"
            );
        }
        many.push_str("    }\n}\n");
        let stored_many = StoredConfigFile::parse_strict_raw(&many, Some(ConfigTier::Device))
            .expect("65 plugin sub-blocks are valid per STRAT-CONFIG-008/012");
        let effective_many = stored_many.to_effective_document();
        assert_eq!(
            effective_many
                .get_module_string_list("plugins", "disabled")
                .map(<[String]>::len),
            Some(65)
        );
    }

    #[test]
    fn invalid_higher_tier_core_options_must_not_overwrite_valid_lower_tier_or_defaults() {
        let device_raw = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    editor 1aB2cD 2026-12-06T12:00:00Z {\n",
            "        tab_width 2\n",
            "    }\n\n",
            "    history 2eF3gH 2026-12-06T12:00:00Z {\n",
            "        excluded_paths \"private/\"\n",
            "    }\n\n",
            "    server 3iJ4kL 2026-12-06T12:00:00Z {\n",
            "        bind_address \"0.0.0.0:3847\"\n",
            "    }\n\n",
            "    sync 4mN5oP 2026-12-06T12:00:00Z {\n",
            "        tombstone_retention_days 90\n",
            "        webdav_sync_interval_seconds 120\n",
            "    }\n",
            "}\n",
        );
        let shared_raw = concat!(
            "NOM 1.0.0\n\n",
            "config 5qR6sT7uV8 2026-12-06T12:05:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier vault_shared\n\n",
            "    editor 6wX7yZ 2026-12-06T12:05:00Z {\n",
            "        tab_width 99\n",
            "    }\n\n",
            "    sync 7aB8cD 2026-12-06T12:05:00Z {\n",
            "        tombstone_retention_days -5\n",
            "    }\n",
            "}\n",
        );
        let local_raw = concat!(
            "NOM 1.0.0\n\n",
            "config 9eF0gH1iJ2 2026-12-06T12:10:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier vault_local\n",
            "    vault_id 2vAuLtId01\n\n",
            "    history 8kL9mN 2026-12-06T12:10:00Z {\n",
            "        excluded_paths \"../escape\"\n",
            "    }\n\n",
            "    sync 9oP0qR 2026-12-06T12:10:00Z {\n",
            "        webdav_sync_interval_seconds 0\n",
            "    }\n",
            "}\n",
        );

        let device =
            StoredConfigFile::parse_strict_bytes(device_raw.as_bytes(), Some(ConfigTier::Device))
                .expect("parse device");
        let shared = StoredConfigFile::parse_strict_bytes(
            shared_raw.as_bytes(),
            Some(ConfigTier::VaultShared),
        )
        .expect("parse vault_shared");
        let local = StoredConfigFile::parse_strict_bytes(
            local_raw.as_bytes(),
            Some(ConfigTier::VaultLocal),
        )
        .expect("parse vault_local");

        let mut effective = device.to_effective_document();
        shared.apply_overlay_to_document(&mut effective);
        local.apply_overlay_to_document(&mut effective);

        assert_eq!(effective.tombstone_retention_days(), 90);
        assert_eq!(effective.editor_format_options().tab_width, 2);
        assert_eq!(
            effective.get_module_str("server", "bind_address"),
            Some("127.0.0.1:3847")
        );
        assert_eq!(
            effective.history_retention_policy().excluded_paths,
            vec!["private/".to_owned()]
        );
        assert_eq!(effective.webdav_sync_config().sync_interval_seconds, 120);
    }

    #[test]
    fn persisting_unrelated_plugin_policy_must_not_emit_unpinned_approvals_that_break_raw_save() {
        let raw_malformed_pin = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-05T12:10:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    plugins blk001 2026-12-05T12:00:00Z {\n",
            "        plugin ext {\n",
            "            approved_permissions system_fs:read\n",
            "            permissions_sha256 \"not-a-sha256\"\n",
            "            wasm_approved true\n",
            "            wasm_sha256 \"bad-digest\"\n",
            "        }\n",
            "    }\n",
            "}\n",
        );
        let mut stored = StoredConfigFile::parse_strict_bytes(
            raw_malformed_pin.as_bytes(),
            Some(ConfigTier::Device),
        )
        .expect("read-only load tolerates malformed pins");

        let policies = stored.read_plugin_policies();
        assert!(!policies["ext"].wasm_approved);
        assert_eq!(policies["ext"].approved_permissions, Vec::<String>::new());

        let now = NomUtcTimestamp::parse_strict("2026-12-05T12:15:00Z").expect("timestamp");
        stored
            .set_plugin_policies(true, true, &policies, now)
            .expect("updating allow_external succeeds");

        let rendered = stored.to_canonical_nom().expect("canonical serialization");
        assert!(
            StoredConfigFile::parse_strict_raw(&rendered, Some(ConfigTier::Device)).is_ok(),
            "persisted config.nom must remain valid for save_raw_config_nom:\n{rendered}"
        );
    }

    #[test]
    fn effective_document_must_not_silently_drop_valid_scopes_or_vault_local_plugin_overrides_or_fail_validate(
    ) {
        // 1. 120 valid plugin scopes + 1 vaults block = 121 <= MAX_CONFIG_SCOPES (128).
        let mut many_scopes = String::from(
            "NOM 1.0.0\n\nconfig 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n    config_spec 0.8.0\n    tier device\n\n",
        );
        for index in 0..120 {
            let _ = write!(
                many_scopes,
                "    p-{index:03}::config b{index:05} 2026-12-06T12:00:00Z {{\n        k 1\n    }}\n\n"
            );
        }
        many_scopes.push_str(
            "    vaults v00001 2026-12-06T12:00:00Z {\n        vault 2vAuLtId01 {\n            path \"/tmp/v1\"\n        }\n    }\n}\n",
        );
        let stored = StoredConfigFile::parse_strict_raw(&many_scopes, Some(ConfigTier::Device))
            .expect("121 blocks is valid per STRAT-CONFIG-012");
        let effective = stored.to_effective_document();
        assert!(
            effective.validate().is_ok(),
            "effective document with 121 valid scopes + defaults must validate"
        );
        assert_eq!(
            effective.get_i64(&ConfigScope::plugin("p-119").expect("p-119"), "k"),
            Some(1)
        );
        assert_eq!(
            effective.get_module_str("vaults", "2vAuLtId01"),
            Some("/tmp/v1")
        );

        // 2. 80 disabled plugins in device + 60 disabled plugins and 1 re-enable in vault_local (139 effective).
        let mut device_plugins = String::from(
            "NOM 1.0.0\n\nconfig 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n    config_spec 0.8.0\n    tier device\n\n    plugins p00001 2026-12-06T12:00:00Z {\n",
        );
        for index in 0..80 {
            let _ = write!(
                device_plugins,
                "        plugin d-{index:02} {{\n            enabled false\n        }}\n"
            );
        }
        device_plugins.push_str("    }\n}\n");
        let mut local_plugins = String::from(
            "NOM 1.0.0\n\nconfig 5mN8qRs3Uy 2026-12-06T12:05:00Z {\n    config_spec 0.8.0\n    tier vault_local\n    vault_id 2vAuLtId01\n\n    plugins p00002 2026-12-06T12:05:00Z {\n        plugin d-00 {\n            enabled true\n        }\n",
        );
        for index in 0..60 {
            let _ = write!(
                local_plugins,
                "        plugin v-{index:02} {{\n            enabled false\n        }}\n"
            );
        }
        local_plugins.push_str("    }\n}\n");

        let device_stored =
            StoredConfigFile::parse_strict_raw(&device_plugins, Some(ConfigTier::Device))
                .expect("80 device plugin sub-blocks valid");
        let local_stored =
            StoredConfigFile::parse_strict_raw(&local_plugins, Some(ConfigTier::VaultLocal))
                .expect("61 vault_local plugin sub-blocks valid");
        let mut document = device_stored.to_effective_document();
        assert!(
            document.validate().is_ok(),
            "effective document must satisfy ConfigDocument::validate()"
        );
        local_stored.apply_overlay_to_document(&mut document);
        assert!(
            document.validate().is_ok(),
            "multi-tier effective document with 139 disabled plugins must validate"
        );
        let disabled = document
            .get_module_string_list("plugins", "disabled")
            .expect("disabled list");
        assert_eq!(disabled.len(), 139);
        assert!(!disabled.iter().any(|id| id == "d-00"));
        assert!(disabled.iter().any(|id| id == "v-59"));

        // 3. 127 read-only vault sub-blocks + active_id = 128 statements must preserve vault_ids and active_id.
        let mut many_vaults = String::from(
            "NOM 1.0.0\n\nconfig 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n    config_spec 0.8.0\n    tier device\n\n    vaults v00001 2026-12-06T12:00:00Z {\n        active_id 2vAuLt0000\n",
        );
        for index in 0..127 {
            let _ = write!(
                many_vaults,
                "        vault 2vAuLt{index:04} {{\n            path \"/tmp/vault-{index:04}\"\n        }}\n"
            );
        }
        many_vaults.push_str("    }\n}\n");
        let vaults_stored =
            StoredConfigFile::parse_strict_bytes(many_vaults.as_bytes(), Some(ConfigTier::Device))
                .expect("128 statements in vaults passes read-only load");
        let vaults_doc = vaults_stored.to_effective_document();
        assert_eq!(
            vaults_doc.get_module_str("vaults", "active_id"),
            Some("2vAuLt0000")
        );
        assert_eq!(
            vaults_doc
                .get_module_string_list("vaults", "vault_ids")
                .map(<[String]>::len),
            Some(127)
        );
        assert!(vaults_doc.validate().is_ok());
    }

    #[test]
    fn single_element_app_ribbon_order_projects_as_string_list() {
        let raw = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-27T10:00:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    app a00001 2026-12-27T10:00:00Z {\n",
            "        ribbon_order \"window:app-graph:app-graph:graph\"\n",
            "    }\n",
            "}\n",
        );
        let stored = StoredConfigFile::parse_strict_raw(raw, Some(ConfigTier::Device))
            .expect("single-entry app.ribbon_order must parse strictly");
        let effective = stored.to_effective_document();
        assert_eq!(
            effective.get_module_string_list("app", "ribbon_order"),
            Some(&["window:app-graph:app-graph:graph".to_owned()][..]),
            "single-element app.ribbon_order must project as a 1-element StringList"
        );
    }

    #[test]
    fn config_parser_rejects_entity_and_block_header_attributes() {
        let entity_attr = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-27T10:00:00Z fixed=all {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n",
            "}\n",
        );
        assert!(matches!(
            StoredConfigFile::parse_strict_bytes(entity_attr.as_bytes(), Some(ConfigTier::Device)),
            Err(CoreError::ConfigInvalidValue { line: 3 })
        ));

        let block_attr = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-27T10:00:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    app a00001 2026-12-27T10:00:00Z fixed=top {\n",
            "        reduced_motion true\n",
            "    }\n",
            "}\n",
        );
        assert!(matches!(
            StoredConfigFile::parse_strict_bytes(block_attr.as_bytes(), Some(ConfigTier::Device)),
            Err(CoreError::ConfigInvalidValue { line: 7 })
        ));
    }
}
