// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `STRAT-PLUGIN 0.3.0` `plugin.nom` manifest decoder built directly on `NOM Base 1.0.0`.

use std::collections::HashSet;

use stratomicon_library::nom_base::{
    parse_nom_base_str, ArgumentToken, BlockMember, BlockNode, FieldNode,
};
use stratomicon_library::{is_valid_config_section_suffix, is_valid_lowercase_identifier};

use crate::error::PluginError;
use crate::sync_contract::{
    ConflictResolutionPolicy, ExternalChangePolicy, MemoryAuthority, SyncHookKind, SyncRuleSpec,
    SyncStrategy,
};
use crate::version::PluginVersion;

pub use crate::manifest_types::{
    is_valid_custom_element_tag, is_valid_plugin_identifier, normalize_plugin_relative_path,
    validate_manifest_runtime_path, validate_vault_seed_target_path, BlockHandlerSpec,
    ConfigSectionSpec, ConfigTierPolicy, EntityHandlerSpec, FileHandlerMode, FileHandlerSpec,
    PluginManifest, PluginOrigin, PluginPermission, RulesetDeclSpec, UiRegion, UiSlotAlignment,
    UiSlotSpec, UiSpec, VaultSeedSpec, WasmDependencyMode, WasmMode, WasmSpec,
    DEFAULT_HANDLER_PRIORITY, DEFAULT_UI_SLOT_ORDER, MAX_MANIFEST_BLOCK_HANDLERS,
    MAX_MANIFEST_BYTES, MAX_MANIFEST_CONFIG_SECTIONS, MAX_MANIFEST_DEPTH,
    MAX_MANIFEST_DESCRIPTION_SCALARS, MAX_MANIFEST_ENTITY_HANDLERS, MAX_MANIFEST_FILE_HANDLERS,
    MAX_MANIFEST_HANDLER_TARGETS, MAX_MANIFEST_NAME_SCALARS, MAX_MANIFEST_PERMISSIONS,
    MAX_MANIFEST_PLUGIN_ID_BYTES, MAX_MANIFEST_RULESETS, MAX_MANIFEST_UI_SLOTS,
    MAX_MANIFEST_VAULT_SEEDS, MAX_PLUGIN_ASSET_PATH_BYTES, MAX_RULESET_FILE_BYTES,
    MAX_SEED_FILE_BYTES, PLUGIN_MANIFEST_FILE_NAME, PLUGIN_SPEC_VERSION,
};

/// Internal accumulator populated while decoding a `NOM Base 1.0.0` `plugin` Entity.
struct ManifestBuilder {
    block_handlers: Vec<BlockHandlerSpec>,
    config_sections: Vec<ConfigSectionSpec>,
    description: String,
    entity_handlers: Vec<EntityHandlerSpec>,
    entity_id: String,
    file_handlers: Vec<FileHandlerSpec>,
    id: Option<String>,
    name: Option<String>,
    origin: Option<PluginOrigin>,
    permissions: Vec<PluginPermission>,
    plugin_spec: Option<String>,
    required: bool,
    rulesets: Vec<RulesetDeclSpec>,
    seen_fields: HashSet<&'static str>,
    sync: Option<SyncRuleSpec>,
    ui: Option<UiSpec>,
    ui_slots: Vec<UiSlotSpec>,
    vault_seeds: Vec<VaultSeedSpec>,
    version: Option<String>,
    wasm: Option<WasmSpec>,
}

impl ManifestBuilder {
    /// Creates an empty manifest builder anchored to `entity_id`.
    fn new(entity_id: String) -> Self {
        Self {
            block_handlers: Vec::new(),
            config_sections: Vec::new(),
            description: String::new(),
            entity_handlers: Vec::new(),
            entity_id,
            file_handlers: Vec::new(),
            id: None,
            name: None,
            origin: None,
            permissions: Vec::new(),
            plugin_spec: None,
            required: false,
            rulesets: Vec::new(),
            seen_fields: HashSet::with_capacity(8),
            sync: None,
            ui: None,
            ui_slots: Vec::new(),
            vault_seeds: Vec::new(),
            version: None,
            wasm: None,
        }
    }

    /// Applies one direct Entity Field (`depth == 1`) inside `plugin <entity_id> <modified>`.
    fn apply_direct_field(&mut self, field: &FieldNode) -> Result<(), PluginError> {
        let line = field.location().line;
        match field.name.as_str() {
            "plugin_spec" => {
                mark_unique_field(&mut self.seen_fields, "plugin_spec", line)?;
                let raw = single_bare_arg(field)
                    .map_err(|_| PluginError::UnsupportedPluginSpec { line })?;
                if raw != PLUGIN_SPEC_VERSION {
                    return Err(PluginError::UnsupportedPluginSpec { line });
                }
                self.plugin_spec = Some(raw.to_owned());
                Ok(())
            }
            "id" => {
                mark_unique_field(&mut self.seen_fields, "id", line)?;
                let raw = single_bare_arg(field).map_err(|_| PluginError::InvalidIdentifier)?;
                if !is_valid_plugin_identifier(raw) {
                    return Err(PluginError::InvalidIdentifier);
                }
                self.id = Some(raw.to_owned());
                Ok(())
            }
            "name" => {
                mark_unique_field(&mut self.seen_fields, "name", line)?;
                let raw = single_quoted_arg(field)?;
                validate_non_blank_text(raw, MAX_MANIFEST_NAME_SCALARS, line)?;
                self.name = Some(raw.to_owned());
                Ok(())
            }
            "version" => {
                mark_unique_field(&mut self.seen_fields, "version", line)?;
                let raw = single_bare_arg(field).map_err(|_| PluginError::InvalidVersion)?;
                let _ = PluginVersion::parse(raw)?;
                self.version = Some(raw.to_owned());
                Ok(())
            }
            "origin" => {
                mark_unique_field(&mut self.seen_fields, "origin", line)?;
                let raw = single_bare_arg(field)?;
                let parsed = PluginOrigin::from_str_name(raw)
                    .ok_or(PluginError::ManifestInvalidValue { line })?;
                self.origin = Some(parsed);
                Ok(())
            }
            "description" => {
                mark_unique_field(&mut self.seen_fields, "description", line)?;
                let raw = single_quoted_arg(field)?;
                validate_non_empty_text(raw, MAX_MANIFEST_DESCRIPTION_SCALARS, line)?;
                raw.clone_into(&mut self.description);
                Ok(())
            }
            "required" => {
                mark_unique_field(&mut self.seen_fields, "required", line)?;
                self.required = parse_bool_arg(field)?;
                Ok(())
            }
            "permissions" => {
                mark_unique_field(&mut self.seen_fields, "permissions", line)?;
                self.permissions = parse_permissions_field(field)?;
                Ok(())
            }
            other => Err(PluginError::ManifestUnexpectedDirective {
                directive: other.to_owned(),
                line,
            }),
        }
    }

    /// Applies one Top-Level Block (`depth == 2`) inside `plugin`.
    fn apply_top_level_block(&mut self, block: &BlockNode) -> Result<(), PluginError> {
        let line = block.location().line;
        match block.directive.as_str() {
            "ui" => set_singleton_block(&mut self.ui, "ui", line, || parse_ui_block(block)),
            "wasm" => set_singleton_block(&mut self.wasm, "wasm", line, || parse_wasm_block(block)),
            "sync" => set_singleton_block(&mut self.sync, "sync", line, || parse_sync_block(block)),
            "ui_slot" => push_bounded_block(&mut self.ui_slots, MAX_MANIFEST_UI_SLOTS, || {
                parse_ui_slot_block(block)
            }),
            "file_handler" => {
                push_bounded_block(&mut self.file_handlers, MAX_MANIFEST_FILE_HANDLERS, || {
                    parse_file_handler_block(block)
                })
            }
            "entity_handler" => push_bounded_block(
                &mut self.entity_handlers,
                MAX_MANIFEST_ENTITY_HANDLERS,
                || parse_entity_handler_block(block),
            ),
            "block_handler" => push_bounded_block(
                &mut self.block_handlers,
                MAX_MANIFEST_BLOCK_HANDLERS,
                || parse_block_handler_block(block),
            ),
            "ruleset_file" => push_bounded_block(&mut self.rulesets, MAX_MANIFEST_RULESETS, || {
                parse_ruleset_file_block(block)
            }),
            "config_section" => push_bounded_block(
                &mut self.config_sections,
                MAX_MANIFEST_CONFIG_SECTIONS,
                || parse_config_section_block(block),
            ),
            "vault_seed" => {
                push_bounded_block(&mut self.vault_seeds, MAX_MANIFEST_VAULT_SEEDS, || {
                    parse_vault_seed_block(block)
                })
            }
            other => Err(PluginError::ManifestUnexpectedDirective {
                directive: other.to_owned(),
                line,
            }),
        }
    }

    /// Finalizes and validates the constructed [`PluginManifest`].
    fn build(self, entity_line: usize) -> Result<PluginManifest, PluginError> {
        let plugin_spec = self
            .plugin_spec
            .ok_or(PluginError::UnsupportedPluginSpec { line: entity_line })?;
        let id = self
            .id
            .ok_or(PluginError::ManifestMissingField { field: "id" })?;
        let name = self
            .name
            .ok_or(PluginError::ManifestMissingField { field: "name" })?;
        let version = self
            .version
            .ok_or(PluginError::ManifestMissingField { field: "version" })?;
        let origin = self
            .origin
            .ok_or(PluginError::ManifestMissingField { field: "origin" })?;

        let manifest = PluginManifest {
            block_handlers: self.block_handlers,
            config_sections: self.config_sections,
            description: self.description,
            entity_handlers: self.entity_handlers,
            entity_id: self.entity_id,
            file_handlers: self.file_handlers,
            id,
            name,
            origin,
            permissions: self.permissions,
            plugin_spec,
            required: self.required,
            rulesets: self.rulesets,
            sync: self.sync,
            ui: self.ui,
            ui_slots: self.ui_slots,
            vault_seeds: self.vault_seeds,
            version,
            wasm: self.wasm,
        };
        manifest.validate()?;
        Ok(manifest)
    }
}

/// Internal accumulator populated while decoding a `ui_slot` Top-Level Block.
struct UiSlotAccumulator {
    align: Option<UiSlotAlignment>,
    default: bool,
    icon: Option<String>,
    id: Option<String>,
    order: u32,
    region: Option<UiRegion>,
    tabs: bool,
    tag_name: Option<String>,
    title: Option<String>,
}

impl UiSlotAccumulator {
    /// Creates an empty [`UiSlotAccumulator`] with canonical defaults.
    const fn new() -> Self {
        Self {
            align: None,
            default: false,
            icon: None,
            id: None,
            order: DEFAULT_UI_SLOT_ORDER,
            region: None,
            tabs: false,
            tag_name: None,
            title: None,
        }
    }
}

/// Parses a `STRAT-PLUGIN 0.3.0` `plugin.nom` file using `NOM Base 1.0.0` into a validated [`PluginManifest`].
///
/// # Errors
///
/// Returns [`PluginError`] when size limits, Layer 1 `NOM Base 1.0.0` parsing, manifest framing,
/// relative paths, bounds, or semantic invariants fail.
pub fn parse_plugin_manifest(source: &str) -> Result<PluginManifest, PluginError> {
    if source.len() > MAX_MANIFEST_BYTES {
        return Err(PluginError::ManifestFileTooLarge {
            length: source.len(),
            max_length: MAX_MANIFEST_BYTES,
        });
    }

    let file_node = parse_nom_base_str(source)?;
    let entity = &file_node.entity;
    let entity_line = entity.location().line;
    if entity.directive != "plugin" {
        return Err(PluginError::ManifestInvalidEntity { line: entity_line });
    }

    let mut builder = ManifestBuilder::new(entity.id.clone());
    for field in &entity.fields {
        builder.apply_direct_field(field)?;
    }
    for block in &entity.blocks {
        builder.apply_top_level_block(block)?;
    }
    builder.build(entity_line)
}

/// Extracts all direct fields from a Top-Level Block, rejecting any Nested Sub-Block (`depth > 2`).
fn collect_block_fields(block: &BlockNode) -> Result<Vec<&FieldNode>, PluginError> {
    let mut fields = Vec::with_capacity(block.children.len());
    for member in &block.children {
        match member {
            BlockMember::Field(field) => fields.push(field),
            BlockMember::SubBlock(_) => {
                return Err(PluginError::ManifestMaxDepthExceeded {
                    max_depth: MAX_MANIFEST_DEPTH,
                });
            }
        }
    }
    Ok(fields)
}

/// Records `field_name` in `seen` or fails with [`PluginError::ManifestDuplicateField`].
fn mark_unique_field(
    seen: &mut HashSet<&'static str>,
    field_name: &'static str,
    line: usize,
) -> Result<(), PluginError> {
    if !seen.insert(field_name) {
        return Err(PluginError::ManifestDuplicateField {
            field: field_name.to_owned(),
            line,
        });
    }
    Ok(())
}

/// Pushes one parsed repeatable Top-Level Block onto `items` after enforcing `limit`.
fn push_bounded_block<T, F>(items: &mut Vec<T>, limit: usize, parse: F) -> Result<(), PluginError>
where
    F: FnOnce() -> Result<T, PluginError>,
{
    if items.len() >= limit {
        return Err(PluginError::ManifestLimitExceeded { limit });
    }
    items.push(parse()?);
    Ok(())
}

/// Sets one parsed singleton Top-Level Block slot or rejects duplicates.
fn set_singleton_block<T, F>(
    slot: &mut Option<T>,
    directive: &'static str,
    line: usize,
    parse: F,
) -> Result<(), PluginError>
where
    F: FnOnce() -> Result<T, PluginError>,
{
    if slot.is_some() {
        return Err(PluginError::ManifestDuplicateBlock {
            directive: directive.to_owned(),
            line,
        });
    }
    *slot = Some(parse()?);
    Ok(())
}

/// Normalizes a dot-prefixed extension string (`".pdf"`) rejecting `.nom` and invalid syntax.
fn normalize_extension(raw: &str, line: usize) -> Result<String, PluginError> {
    let Some(stripped) = raw.strip_prefix('.') else {
        return Err(PluginError::ManifestInvalidValue { line });
    };
    if stripped.is_empty() || stripped.len() > 32 || stripped.eq_ignore_ascii_case("nom") {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    if !stripped
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-' || byte == b'+')
    {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    Ok(format!(".{}", stripped.to_ascii_lowercase()))
}

/// Parses and validates a single MIME type (`type/subtype`, `3..=128` bytes, ASCII `[a-z0-9.+_-]`).
fn normalize_mime_type(raw: &str, line: usize) -> Result<String, PluginError> {
    if raw.len() < 3 || raw.len() > 128 || raw.trim() != raw {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    let lowered = raw.to_ascii_lowercase();
    let Some((media_type, subtype)) = lowered.split_once('/') else {
        return Err(PluginError::ManifestInvalidValue { line });
    };
    if media_type.is_empty()
        || subtype.is_empty()
        || subtype.contains('/')
        || !is_valid_mime_part(media_type)
        || !is_valid_mime_part(subtype)
    {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    Ok(lowered)
}

/// Returns true when every byte of a MIME type or subtype part uses ASCII `[a-z0-9.+_-]`.
fn is_valid_mime_part(part: &str) -> bool {
    part.bytes().all(|byte| {
        byte.is_ascii_lowercase()
            || byte.is_ascii_digit()
            || matches!(byte, b'.' | b'+' | b'_' | b'-')
    })
}

/// Parses a single `BareWord` boolean argument (`true` or `false`).
fn parse_bool_arg(field: &FieldNode) -> Result<bool, PluginError> {
    let raw = single_bare_arg(field)?;
    match raw {
        "true" => Ok(true),
        "false" => Ok(false),
        _ => Err(PluginError::ManifestInvalidValue {
            line: field.location().line,
        }),
    }
}

/// Parses a `block_handler` Top-Level Block (`STRAT-PLUGIN-005`).
fn parse_block_handler_block(block: &BlockNode) -> Result<BlockHandlerSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen = HashSet::with_capacity(4);
    let mut applies_to: Option<Vec<String>> = None;
    let mut directive: Option<String> = None;
    let mut priority = DEFAULT_HANDLER_PRIORITY;
    let mut tag_name: Option<String> = None;

    for field in fields {
        let line = field.location().line;
        match field.name.as_str() {
            "directive" => {
                mark_unique_field(&mut seen, "directive", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_lowercase_identifier(raw) {
                    return Err(PluginError::ManifestInvalidValue { line });
                }
                directive = Some(raw.to_owned());
            }
            "applies_to" => {
                mark_unique_field(&mut seen, "applies_to", line)?;
                applies_to = Some(parse_applies_to_field(field)?);
            }
            "tag_name" => {
                mark_unique_field(&mut seen, "tag_name", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_custom_element_tag(raw) {
                    return Err(PluginError::ManifestInvalidValue { line });
                }
                tag_name = Some(raw.to_owned());
            }
            "priority" => {
                mark_unique_field(&mut seen, "priority", line)?;
                priority = parse_u32_arg(field)?;
            }
            other => {
                return Err(PluginError::ManifestUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
    }

    let resolved_directive =
        directive.ok_or(PluginError::ManifestMissingField { field: "directive" })?;
    let resolved_tag = tag_name.ok_or(PluginError::ManifestMissingField { field: "tag_name" })?;
    Ok(BlockHandlerSpec {
        applies_to: applies_to.unwrap_or_else(|| vec!["*".to_owned()]),
        directive: resolved_directive,
        priority,
        tag_name: resolved_tag,
    })
}

/// Parses an `applies_to` `BareWord` list (`*` or `1..=64` unique lowercase entity directives).
fn parse_applies_to_field(field: &FieldNode) -> Result<Vec<String>, PluginError> {
    let line = field.location().line;
    if field.arguments.is_empty() {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    if field.arguments.len() > MAX_MANIFEST_HANDLER_TARGETS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_HANDLER_TARGETS,
        });
    }
    let mut parsed = Vec::with_capacity(field.arguments.len());
    let mut seen = HashSet::with_capacity(field.arguments.len());
    let mut saw_wildcard = false;
    let mut saw_explicit = false;
    for token in &field.arguments {
        let ArgumentToken::BareWord(raw) = token else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        if raw == "*" {
            saw_wildcard = true;
            if saw_explicit {
                return Err(PluginError::ManifestInvalidValue { line });
            }
        } else {
            saw_explicit = true;
            if saw_wildcard || !is_valid_lowercase_identifier(raw) {
                return Err(PluginError::ManifestInvalidValue { line });
            }
        }
        if !seen.insert(raw.as_str()) {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        parsed.push(raw.clone());
    }
    Ok(parsed)
}

/// Parses an `entity_handler` Top-Level Block (`STRAT-PLUGIN-005`).
fn parse_entity_handler_block(block: &BlockNode) -> Result<EntityHandlerSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen = HashSet::with_capacity(3);
    let mut directive: Option<String> = None;
    let mut priority = DEFAULT_HANDLER_PRIORITY;
    let mut tag_name: Option<String> = None;

    for field in fields {
        let line = field.location().line;
        match field.name.as_str() {
            "directive" => {
                mark_unique_field(&mut seen, "directive", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_lowercase_identifier(raw) {
                    return Err(PluginError::ManifestInvalidValue { line });
                }
                directive = Some(raw.to_owned());
            }
            "tag_name" => {
                mark_unique_field(&mut seen, "tag_name", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_custom_element_tag(raw) {
                    return Err(PluginError::ManifestInvalidValue { line });
                }
                tag_name = Some(raw.to_owned());
            }
            "priority" => {
                mark_unique_field(&mut seen, "priority", line)?;
                priority = parse_u32_arg(field)?;
            }
            other => {
                return Err(PluginError::ManifestUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
    }

    let resolved_directive =
        directive.ok_or(PluginError::ManifestMissingField { field: "directive" })?;
    let resolved_tag = tag_name.ok_or(PluginError::ManifestMissingField { field: "tag_name" })?;
    Ok(EntityHandlerSpec {
        directive: resolved_directive,
        priority,
        tag_name: resolved_tag,
    })
}

/// Parses a `vault_seed` Top-Level Block (`STRAT-PLUGIN-005`, Core-only).
fn parse_vault_seed_block(block: &BlockNode) -> Result<VaultSeedSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen = HashSet::with_capacity(2);
    let mut source: Option<String> = None;
    let mut target: Option<String> = None;

    for field in fields {
        let line = field.location().line;
        match field.name.as_str() {
            "source" => {
                mark_unique_field(&mut seen, "source", line)?;
                let raw = single_quoted_arg(field)?;
                source = Some(validate_manifest_runtime_path(raw)?);
            }
            "target" => {
                mark_unique_field(&mut seen, "target", line)?;
                let raw = single_quoted_arg(field)?;
                target = Some(validate_vault_seed_target_path(raw)?);
            }
            other => {
                return Err(PluginError::ManifestUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
    }

    let resolved_source = source.ok_or(PluginError::ManifestMissingField { field: "source" })?;
    let resolved_target = target.ok_or(PluginError::ManifestMissingField { field: "target" })?;
    Ok(VaultSeedSpec {
        source: resolved_source,
        target: resolved_target,
    })
}

/// Parses a `config_section` Top-Level Block (`STRAT-PLUGIN-005`).
fn parse_config_section_block(block: &BlockNode) -> Result<ConfigSectionSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen = HashSet::with_capacity(3);
    let mut section: Option<String> = None;
    let mut tier_policy = ConfigTierPolicy::Portable;
    let mut description: Option<String> = None;

    for field in fields {
        let line = field.location().line;
        match field.name.as_str() {
            "section" => {
                mark_unique_field(&mut seen, "section", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_config_section_suffix(raw) {
                    return Err(PluginError::ManifestInvalidValue { line });
                }
                section = Some(raw.to_owned());
            }
            "tier_policy" => {
                mark_unique_field(&mut seen, "tier_policy", line)?;
                let raw = single_bare_arg(field)?;
                tier_policy = ConfigTierPolicy::from_str_name(raw)
                    .ok_or(PluginError::ManifestInvalidValue { line })?;
            }
            "description" => {
                mark_unique_field(&mut seen, "description", line)?;
                let raw = single_quoted_arg(field)?;
                validate_non_empty_text(raw, MAX_MANIFEST_DESCRIPTION_SCALARS, line)?;
                description = Some(raw.to_owned());
            }
            other => {
                return Err(PluginError::ManifestUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
    }

    let resolved_section = section.ok_or(PluginError::ManifestMissingField { field: "section" })?;
    Ok(ConfigSectionSpec {
        description,
        section: resolved_section,
        tier_policy,
    })
}

/// Parses a `file_handler` Top-Level Block (`STRAT-PLUGIN-005`).
fn parse_file_handler_block(block: &BlockNode) -> Result<FileHandlerSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen = HashSet::with_capacity(4);
    let mut extensions = Vec::new();
    let mut mime_types = Vec::new();
    let mut mode = FileHandlerMode::View;
    let mut priority = DEFAULT_HANDLER_PRIORITY;

    for field in fields {
        let line = field.location().line;
        match field.name.as_str() {
            "extensions" => {
                mark_unique_field(&mut seen, "extensions", line)?;
                extensions = parse_extensions_field(field)?;
            }
            "mime_types" => {
                mark_unique_field(&mut seen, "mime_types", line)?;
                mime_types = parse_mime_types_field(field)?;
            }
            "mode" => {
                mark_unique_field(&mut seen, "mode", line)?;
                let raw = single_bare_arg(field)?;
                mode = FileHandlerMode::from_str_name(raw)
                    .ok_or(PluginError::ManifestInvalidValue { line })?;
            }
            "priority" => {
                mark_unique_field(&mut seen, "priority", line)?;
                priority = parse_u32_arg(field)?;
            }
            other => {
                return Err(PluginError::ManifestUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
    }

    if extensions.is_empty() && mime_types.is_empty() {
        return Err(PluginError::ManifestMissingField {
            field: "extensions",
        });
    }
    Ok(FileHandlerSpec {
        extensions,
        mime_types,
        mode,
        priority,
    })
}

/// Parses a quoted dot-prefixed `extensions` field rejecting duplicates and `.nom`.
fn parse_extensions_field(field: &FieldNode) -> Result<Vec<String>, PluginError> {
    let line = field.location().line;
    let mut normalized = Vec::with_capacity(field.arguments.len());
    let mut seen = HashSet::with_capacity(field.arguments.len());
    for token in &field.arguments {
        let ArgumentToken::QuotedString(raw) = token else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        let ext = normalize_extension(raw, line)?;
        if !seen.insert(ext.clone()) {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        normalized.push(ext);
    }
    Ok(normalized)
}

/// Parses a quoted `mime_types` field rejecting duplicates and malformed values.
fn parse_mime_types_field(field: &FieldNode) -> Result<Vec<String>, PluginError> {
    let line = field.location().line;
    let mut normalized = Vec::with_capacity(field.arguments.len());
    let mut seen = HashSet::with_capacity(field.arguments.len());
    for token in &field.arguments {
        let ArgumentToken::QuotedString(raw) = token else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        let mime = normalize_mime_type(raw, line)?;
        if !seen.insert(mime.clone()) {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        normalized.push(mime);
    }
    Ok(normalized)
}

/// Parses a `permissions` multi-argument `BareWord` field enforcing bounds and uniqueness.
fn parse_permissions_field(field: &FieldNode) -> Result<Vec<PluginPermission>, PluginError> {
    let line = field.location().line;
    if field.arguments.len() > MAX_MANIFEST_PERMISSIONS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_PERMISSIONS,
        });
    }
    let mut parsed = Vec::with_capacity(field.arguments.len());
    let mut seen = HashSet::with_capacity(field.arguments.len());
    for token in &field.arguments {
        let ArgumentToken::BareWord(raw) = token else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        let permission = PluginPermission::from_str_name(raw)
            .ok_or(PluginError::ManifestInvalidValue { line })?;
        if !seen.insert(permission) {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        parsed.push(permission);
    }
    Ok(parsed)
}

/// Parses a `ruleset_file` Top-Level Block (`STRAT-PLUGIN-005`).
fn parse_ruleset_file_block(block: &BlockNode) -> Result<RulesetDeclSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen = HashSet::with_capacity(1);
    let mut path: Option<String> = None;

    for field in fields {
        let line = field.location().line;
        match field.name.as_str() {
            "path" => {
                mark_unique_field(&mut seen, "path", line)?;
                let raw = single_quoted_arg(field)?;
                path = Some(validate_manifest_runtime_path(raw)?);
            }
            other => {
                return Err(PluginError::ManifestUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
    }

    let resolved_path = path.ok_or(PluginError::ManifestMissingField { field: "path" })?;
    Ok(RulesetDeclSpec {
        path: resolved_path,
    })
}

/// Parses a `sync` Top-Level Block (`STRAT-PLUGIN-005`).
fn parse_sync_block(block: &BlockNode) -> Result<SyncRuleSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen = HashSet::with_capacity(4);
    let mut rules = SyncRuleSpec::default_binary();

    for field in fields {
        let line = field.location().line;
        match field.name.as_str() {
            "strategy" => {
                mark_unique_field(&mut seen, "strategy", line)?;
                let raw = single_bare_arg(field)?;
                rules.strategy = SyncStrategy::from_str_name(raw)
                    .ok_or(PluginError::ManifestInvalidValue { line })?;
            }
            "on_conflict" => {
                mark_unique_field(&mut seen, "on_conflict", line)?;
                let raw = single_bare_arg(field)?;
                rules.on_conflict = ConflictResolutionPolicy::from_str_name(raw)
                    .ok_or(PluginError::ManifestInvalidValue { line })?;
            }
            "watch_external_changes" => {
                mark_unique_field(&mut seen, "watch_external_changes", line)?;
                let raw = single_bare_arg(field)?;
                rules.watch_external_changes = ExternalChangePolicy::from_str_name(raw)
                    .ok_or(PluginError::ManifestInvalidValue { line })?;
            }
            "memory_authority" => {
                mark_unique_field(&mut seen, "memory_authority", line)?;
                let raw = single_bare_arg(field)?;
                rules.memory_authority = MemoryAuthority::from_str_name(raw)
                    .ok_or(PluginError::ManifestInvalidValue { line })?;
            }
            other => {
                return Err(PluginError::ManifestUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
    }
    Ok(rules)
}

/// Parses a single `BareWord` non-negative `u32` integer argument (rejecting leading zeros).
fn parse_u32_arg(field: &FieldNode) -> Result<u32, PluginError> {
    let line = field.location().line;
    let raw = single_bare_arg(field)?;
    if raw.len() > 1 && raw.starts_with('0') {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    if !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    raw.parse::<u32>()
        .map_err(|_| PluginError::ManifestInvalidValue { line })
}

/// Parses a `ui` Top-Level Block (`STRAT-PLUGIN-005`).
fn parse_ui_block(block: &BlockNode) -> Result<UiSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen = HashSet::with_capacity(3);
    let mut entry: Option<String> = None;
    let mut styles: Option<String> = None;
    let mut tag_name: Option<String> = None;

    for field in fields {
        let line = field.location().line;
        match field.name.as_str() {
            "entry" => {
                mark_unique_field(&mut seen, "entry", line)?;
                entry = Some(validate_manifest_runtime_path(single_quoted_arg(field)?)?);
            }
            "styles" => {
                mark_unique_field(&mut seen, "styles", line)?;
                styles = Some(validate_manifest_runtime_path(single_quoted_arg(field)?)?);
            }
            "tag_name" => {
                mark_unique_field(&mut seen, "tag_name", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_custom_element_tag(raw) {
                    return Err(PluginError::ManifestInvalidValue { line });
                }
                tag_name = Some(raw.to_owned());
            }
            other => {
                return Err(PluginError::ManifestUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
    }

    let resolved_entry = entry.ok_or(PluginError::ManifestMissingField { field: "entry" })?;
    Ok(UiSpec {
        entry: resolved_entry,
        styles,
        tag_name,
    })
}

/// Parses a `ui_slot` Top-Level Block (`STRAT-PLUGIN-005`).
fn parse_ui_slot_block(block: &BlockNode) -> Result<UiSlotSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen = HashSet::with_capacity(9);
    let mut accumulator = UiSlotAccumulator::new();

    for field in fields {
        apply_ui_slot_field(&mut accumulator, &mut seen, field)?;
    }

    let id = accumulator
        .id
        .ok_or(PluginError::ManifestMissingField { field: "id" })?;
    let region = accumulator
        .region
        .ok_or(PluginError::ManifestMissingField { field: "region" })?;
    let title = accumulator
        .title
        .ok_or(PluginError::ManifestMissingField { field: "title" })?;

    Ok(UiSlotSpec {
        align: accumulator.align,
        default: accumulator.default,
        icon: accumulator.icon,
        id,
        order: accumulator.order,
        region,
        tabs: accumulator.tabs,
        tag_name: accumulator.tag_name,
        title,
    })
}

/// Applies one direct field inside a `ui_slot` block to `accumulator`.
fn apply_ui_slot_field(
    accumulator: &mut UiSlotAccumulator,
    seen: &mut HashSet<&'static str>,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "id" => {
            mark_unique_field(seen, "id", line)?;
            let raw = single_bare_arg(field)?;
            if !is_valid_lowercase_identifier(raw) {
                return Err(PluginError::ManifestInvalidValue { line });
            }
            accumulator.id = Some(raw.to_owned());
            Ok(())
        }
        "region" => {
            mark_unique_field(seen, "region", line)?;
            let raw = single_bare_arg(field)?;
            accumulator.region = Some(
                UiRegion::from_str_name(raw).ok_or(PluginError::ManifestInvalidValue { line })?,
            );
            Ok(())
        }
        "title" => {
            mark_unique_field(seen, "title", line)?;
            let raw = single_quoted_arg(field)?;
            validate_non_blank_text(raw, MAX_MANIFEST_NAME_SCALARS, line)?;
            accumulator.title = Some(raw.to_owned());
            Ok(())
        }
        "icon" => {
            mark_unique_field(seen, "icon", line)?;
            let raw = single_bare_arg(field)?;
            if !is_valid_lowercase_identifier(raw) {
                return Err(PluginError::ManifestInvalidValue { line });
            }
            accumulator.icon = Some(raw.to_owned());
            Ok(())
        }
        "tag_name" => {
            mark_unique_field(seen, "tag_name", line)?;
            let raw = single_bare_arg(field)?;
            if !is_valid_custom_element_tag(raw) {
                return Err(PluginError::ManifestInvalidValue { line });
            }
            accumulator.tag_name = Some(raw.to_owned());
            Ok(())
        }
        "tabs" => {
            mark_unique_field(seen, "tabs", line)?;
            accumulator.tabs = parse_bool_arg(field)?;
            Ok(())
        }
        "default" => {
            mark_unique_field(seen, "default", line)?;
            accumulator.default = parse_bool_arg(field)?;
            Ok(())
        }
        "order" => {
            mark_unique_field(seen, "order", line)?;
            accumulator.order = parse_u32_arg(field)?;
            Ok(())
        }
        "align" => {
            mark_unique_field(seen, "align", line)?;
            let raw = single_bare_arg(field)?;
            accumulator.align = Some(
                UiSlotAlignment::from_str_name(raw)
                    .ok_or(PluginError::ManifestInvalidValue { line })?,
            );
            Ok(())
        }
        other => Err(PluginError::ManifestUnexpectedDirective {
            directive: other.to_owned(),
            line,
        }),
    }
}

/// Parses a `wasm` Top-Level Block (`STRAT-PLUGIN-005`).
fn parse_wasm_block(block: &BlockNode) -> Result<WasmSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen = HashSet::with_capacity(4);
    let mut commands = Vec::new();
    let mut hooks = Vec::new();
    let mut mode: Option<WasmDependencyMode> = None;
    let mut path: Option<String> = None;

    for field in fields {
        let line = field.location().line;
        match field.name.as_str() {
            "path" => {
                mark_unique_field(&mut seen, "path", line)?;
                path = Some(validate_manifest_runtime_path(single_quoted_arg(field)?)?);
            }
            "mode" => {
                mark_unique_field(&mut seen, "mode", line)?;
                let raw = single_bare_arg(field)?;
                mode = Some(
                    WasmDependencyMode::from_str_name(raw)
                        .ok_or(PluginError::ManifestInvalidValue { line })?,
                );
            }
            "commands" => {
                mark_unique_field(&mut seen, "commands", line)?;
                commands = parse_wasm_commands_field(field)?;
            }
            "hooks" => {
                mark_unique_field(&mut seen, "hooks", line)?;
                hooks = parse_wasm_hooks_field(field)?;
            }
            other => {
                return Err(PluginError::ManifestUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
    }

    let resolved_path = path.ok_or(PluginError::ManifestMissingField { field: "path" })?;
    let resolved_mode = mode.ok_or(PluginError::ManifestMissingField { field: "wasm.mode" })?;
    Ok(WasmSpec {
        commands,
        hooks,
        mode: resolved_mode,
        path: resolved_path,
    })
}

/// Parses a `commands` `BareWord` list inside `wasm`, rejecting invalid or duplicate names.
fn parse_wasm_commands_field(field: &FieldNode) -> Result<Vec<String>, PluginError> {
    let line = field.location().line;
    let mut parsed = Vec::with_capacity(field.arguments.len());
    let mut seen = HashSet::with_capacity(field.arguments.len());
    for token in &field.arguments {
        let ArgumentToken::BareWord(raw) = token else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        if !is_valid_lowercase_identifier(raw) {
            return Err(PluginError::InvalidCommandName);
        }
        if !seen.insert(raw.as_str()) {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        parsed.push(raw.clone());
    }
    Ok(parsed)
}

/// Parses a `hooks` `BareWord` list inside `wasm`, rejecting unknown or duplicate hook kinds.
fn parse_wasm_hooks_field(field: &FieldNode) -> Result<Vec<SyncHookKind>, PluginError> {
    let line = field.location().line;
    let mut parsed = Vec::with_capacity(field.arguments.len());
    let mut seen = HashSet::with_capacity(field.arguments.len());
    for token in &field.arguments {
        let ArgumentToken::BareWord(raw) = token else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        let hook =
            SyncHookKind::from_str_name(raw).ok_or(PluginError::ManifestInvalidValue { line })?;
        if !seen.insert(hook) {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        parsed.push(hook);
    }
    Ok(parsed)
}

/// Extracts a single `BareWord` argument from `field`.
fn single_bare_arg(field: &FieldNode) -> Result<&str, PluginError> {
    let line = field.location().line;
    if field.arguments.len() != 1 {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    match &field.arguments[0] {
        ArgumentToken::BareWord(raw) => Ok(raw.as_str()),
        ArgumentToken::QuotedString(_) => Err(PluginError::ManifestInvalidValue { line }),
    }
}

/// Extracts a single `QuotedString` argument from `field`.
fn single_quoted_arg(field: &FieldNode) -> Result<&str, PluginError> {
    let line = field.location().line;
    if field.arguments.len() != 1 {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    match &field.arguments[0] {
        ArgumentToken::QuotedString(raw) => Ok(raw.as_str()),
        ArgumentToken::BareWord(_) => Err(PluginError::ManifestInvalidValue { line }),
    }
}

/// Validates that `text` is non-blank and fits within `max_scalars` Unicode scalar values.
fn validate_non_blank_text(text: &str, max_scalars: usize, line: usize) -> Result<(), PluginError> {
    if text.trim().is_empty() {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    if text.chars().count() > max_scalars {
        return Err(PluginError::ManifestLimitExceeded { limit: max_scalars });
    }
    Ok(())
}

/// Validates that `text` is non-empty and fits within `max_scalars` Unicode scalar values.
fn validate_non_empty_text(text: &str, max_scalars: usize, line: usize) -> Result<(), PluginError> {
    if text.is_empty() {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    if text.chars().count() > max_scalars {
        return Err(PluginError::ManifestLimitExceeded { limit: max_scalars });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const FULL_MANIFEST_WITH_WASM: &str = r#"NOM 1.0.0

plugin 7pDfV1eW2x 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id pdf
    name "PDF viewer"
    version 0.1.0
    description "Displays PDF files and inspects metadata."
    origin core
    permissions config:read config:write file:read sync:rules wasm:execute

    file_handler fh-pdf 2026-12-06T00:00:00Z {
        extensions ".pdf"
        mime_types "application/pdf"
        priority 100
        mode view
    }

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/pdf-viewer.js"
        tag_name stratomicon-pdf-viewer
        styles "ui/pdf-viewer.css"
    }

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "pdf_inspector.wasm"
        mode optional
        commands inspect_pdf
        hooks on_file_read
    }

    sync sync-main 2026-12-06T00:00:00Z {
        strategy binary_atomic
        on_conflict keep_both
        watch_external_changes reload
        memory_authority disk_first
    }
}
"#;

    const EXTERNAL_RULESET_AND_CONFIG_MANIFEST: &str = r#"NOM 1.0.0

plugin 9bRdVw3kLm 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id board-view
    name "Board view"
    version 0.2.0
    origin external
    permissions config:read config:write

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/board-view.js"
        styles "ui/board-view.css"
    }

    ui_slot slot-bottom 2026-12-06T00:00:00Z {
        id quick-add
        region bottom_panel
        title "Quick add"
        default true
        order 10
    }

    ruleset_file rs-board 2026-12-06T00:00:00Z {
        path "rulesets/board.nom"
    }

    config_section cfg-ui 2026-12-06T00:00:00Z {
        section ui
        tier_policy device_only
        description "Device-local bottom panel state."
    }
}
"#;

    #[test]
    fn parser_reads_full_strat_plugin_0_3_0_manifest_with_wasm_and_sync() {
        let manifest =
            parse_plugin_manifest(FULL_MANIFEST_WITH_WASM).expect("valid manifest must parse");
        assert_eq!(manifest.entity_id, "7pDfV1eW2x");
        assert_eq!(manifest.plugin_spec, "0.3.0");
        assert_eq!(manifest.id, "pdf");
        assert_eq!(manifest.name, "PDF viewer");
        assert_eq!(manifest.version, "0.1.0");
        assert_eq!(manifest.origin, PluginOrigin::Core);
        assert_eq!(manifest.permissions.len(), 5);
        assert!(manifest.has_permission(PluginPermission::WasmExecute));
        assert_eq!(manifest.file_handlers.len(), 1);
        assert_eq!(manifest.file_handlers[0].extensions, vec![".pdf"]);
        assert_eq!(
            manifest.file_handlers[0].mime_types,
            vec!["application/pdf"]
        );
        assert_eq!(manifest.file_handlers[0].priority, 100);
        assert_eq!(manifest.file_handlers[0].mode, FileHandlerMode::View);

        let ui = manifest.ui.expect("ui block must be present");
        assert_eq!(ui.entry, "ui/pdf-viewer.js");
        assert_eq!(ui.tag_name.as_deref(), Some("stratomicon-pdf-viewer"));
        assert_eq!(ui.styles.as_deref(), Some("ui/pdf-viewer.css"));

        let wasm = manifest.wasm.expect("wasm block must be present");
        assert_eq!(wasm.path, "pdf_inspector.wasm");
        assert_eq!(wasm.mode, WasmDependencyMode::Optional);
        assert_eq!(wasm.commands, vec!["inspect_pdf"]);
        assert_eq!(wasm.hooks, vec![SyncHookKind::OnFileRead]);

        let sync = manifest.sync.expect("sync block must be present");
        assert_eq!(sync.strategy, SyncStrategy::BinaryAtomic);
        assert_eq!(sync.on_conflict, ConflictResolutionPolicy::KeepBoth);
        assert_eq!(sync.watch_external_changes, ExternalChangePolicy::Reload);
        assert_eq!(sync.memory_authority, MemoryAuthority::DiskFirst);
    }

    #[test]
    fn parser_reads_bottom_panel_ruleset_file_and_config_section_blocks() {
        let manifest = parse_plugin_manifest(EXTERNAL_RULESET_AND_CONFIG_MANIFEST)
            .expect("external ruleset/config manifest must parse");
        assert_eq!(manifest.id, "board-view");
        assert_eq!(manifest.origin, PluginOrigin::External);
        assert_eq!(manifest.ui_slots.len(), 1);
        assert_eq!(manifest.ui_slots[0].id, "quick-add");
        assert_eq!(manifest.ui_slots[0].region, UiRegion::BottomPanel);
        assert_eq!(manifest.rulesets.len(), 1);
        assert_eq!(manifest.rulesets[0].path, "rulesets/board.nom");
        assert_eq!(manifest.config_sections.len(), 1);
        assert_eq!(manifest.config_sections[0].section, "ui");
        assert_eq!(
            manifest.config_sections[0].tier_policy,
            ConfigTierPolicy::DeviceOnly
        );
    }

    #[test]
    fn parser_rejects_legacy_syntax_wrong_spec_bad_ids_traversal_and_duplicates() {
        assert!(matches!(
            parse_plugin_manifest(
                "plugin \"legacy\" {\n    name \"Old\"\n    version \"0.1.0\"\n}\n"
            ),
            Err(PluginError::ManifestNomBase(_))
        ));

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nconfig 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n}\n"
            ),
            Err(PluginError::ManifestInvalidEntity { .. })
        ));

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.2.0\n    id bad\n    name \"Bad\"\n    version 0.1.0\n    origin external\n}\n"
            ),
            Err(PluginError::UnsupportedPluginSpec { .. })
        ));

        for bad_id in ["core", "my_plugin", "0leading", "Upper"] {
            let src = format!(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {{\n    plugin_spec 0.3.0\n    id {bad_id}\n    name \"Bad\"\n    version 0.1.0\n    origin external\n}}\n"
            );
            assert!(
                matches!(
                    parse_plugin_manifest(&src),
                    Err(PluginError::InvalidIdentifier)
                ),
                "expected InvalidIdentifier for `{bad_id}`"
            );
        }

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id bad-path\n    name \"Bad\"\n    version 0.1.0\n    origin external\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"./ui/view.js\"\n    }\n}\n"
            ),
            Err(PluginError::InvalidRelativePath)
        ));

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id dev-path\n    name \"Bad\"\n    version 0.1.0\n    origin external\n    wasm wasm-main 2026-12-06T00:00:00Z {\n        path \"wasm/module.wasm\"\n        mode optional\n    }\n}\n"
            ),
            Err(PluginError::InvalidRelativePath)
        ));

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id bad-nom-ext\n    name \"Bad\"\n    version 0.1.0\n    origin external\n    file_handler fh-1 2026-12-06T00:00:00Z {\n        extensions \".nom\"\n    }\n}\n"
            ),
            Err(PluginError::ManifestInvalidValue { .. })
        ));

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id deep\n    name \"Deep\"\n    version 0.1.0\n    origin external\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/a.js\"\n        nested sub-1 {\n            key \"val\"\n        }\n    }\n}\n"
            ),
            Err(PluginError::ManifestMaxDepthExceeded { max_depth: 2 })
        ));

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id dup-ui\n    name \"Dup\"\n    version 0.1.0\n    origin external\n    ui ui-1 2026-12-06T00:00:00Z {\n        entry \"ui/a.js\"\n    }\n    ui ui-2 2026-12-06T00:00:00Z {\n        entry \"ui/b.js\"\n    }\n}\n"
            ),
            Err(PluginError::ManifestDuplicateBlock { .. })
        ));

        assert!(matches!(
            parse_plugin_manifest(
                "NOM 1.0.0\n\nplugin 1a2b3c4d5e 2026-12-06T00:00:00Z {\n    plugin_spec 0.3.0\n    id bad-rs\n    name \"Bad RS\"\n    version 0.1.0\n    origin external\n    ruleset_file rs-1 2026-12-06T00:00:00Z {\n        path \"plugin.nom\"\n    }\n}\n"
            ),
            Err(PluginError::InvalidRelativePath)
        ));
    }

    #[test]
    fn parser_validates_entity_block_handlers_and_core_only_vault_seeds() {
        let core_src = r#"NOM 1.0.0

plugin 4bAsE1mN9p 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id app-base
    name "Workspace"
    version 0.1.0
    origin core
    required true

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/app-base.js"
    }

    entity_handler eh-doc 2026-12-06T00:00:00Z {
        directive document
        tag_name stratomicon-document-view
        priority 120
    }

    block_handler bh-text 2026-12-06T00:00:00Z {
        directive text
        applies_to document template
        tag_name stratomicon-text-block
    }

    vault_seed seed-welcome 2026-12-06T00:00:00Z {
        source "assets/starter/Welcome to Stratomicon.nom"
        target "Welcome to Stratomicon.nom"
    }
}
"#;
        let parsed = parse_plugin_manifest(core_src).expect("valid 0.3.0 core manifest must parse");
        assert_eq!(parsed.entity_handlers.len(), 1);
        assert_eq!(parsed.entity_handlers[0].directive, "document");
        assert_eq!(parsed.entity_handlers[0].priority, 120);
        assert_eq!(parsed.block_handlers.len(), 1);
        assert_eq!(parsed.block_handlers[0].directive, "text");
        assert_eq!(
            parsed.block_handlers[0].applies_to,
            vec!["document", "template"]
        );
        assert_eq!(parsed.block_handlers[0].priority, DEFAULT_HANDLER_PRIORITY);
        assert_eq!(parsed.vault_seeds.len(), 1);
        assert_eq!(parsed.vault_seeds[0].target, "Welcome to Stratomicon.nom");

        let external_ok = r#"NOM 1.0.0

plugin 9aCmEbRd01 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id acme-board
    name "Acme board"
    version 0.1.0
    origin external

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/board.js"
    }

    entity_handler eh-board 2026-12-06T00:00:00Z {
        directive acme-board_board
        tag_name acme-board-view
    }

    block_handler bh-card 2026-12-06T00:00:00Z {
        directive acme-board_card
        tag_name acme-card-block
    }
}
"#;
        let parsed_ext =
            parse_plugin_manifest(external_ok).expect("prefixed external handlers must parse");
        assert_eq!(parsed_ext.block_handlers[0].applies_to, vec!["*"]);
    }

    #[test]
    fn parser_rejects_invalid_handler_namespaces_missing_ui_external_seeds_and_mixed_applies_to() {
        assert!(matches!(
            parse_plugin_manifest(
                r#"NOM 1.0.0

plugin 9aCmEbRd02 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id acme-board
    name "Acme board"
    version 0.1.0
    origin external

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/board.js"
    }

    entity_handler eh-hijack 2026-12-06T00:00:00Z {
        directive document
        tag_name acme-hijack-view
    }
}
"#
            ),
            Err(PluginError::InvalidDirectiveNamespace)
        ));

        assert!(matches!(
            parse_plugin_manifest(
                r#"NOM 1.0.0

plugin 9aCmEbRd03 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id acme-board
    name "Acme board"
    version 0.1.0
    origin external

    block_handler bh-noui 2026-12-06T00:00:00Z {
        directive acme-board_card
        tag_name acme-card-block
    }
}
"#
            ),
            Err(PluginError::ManifestMissingField { field: "ui" })
        ));

        assert!(matches!(
            parse_plugin_manifest(
                r#"NOM 1.0.0

plugin 9aCmEbRd04 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id acme-board
    name "Acme board"
    version 0.1.0
    origin external

    vault_seed seed-bad 2026-12-06T00:00:00Z {
        source "assets/starter/Note.nom"
        target "Note.nom"
    }
}
"#
            ),
            Err(PluginError::OriginMismatch)
        ));

        assert!(matches!(
            parse_plugin_manifest(
                r#"NOM 1.0.0

plugin 9aCmEbRd05 2026-12-06T00:00:00Z {
    plugin_spec 0.3.0
    id app-base
    name "Workspace"
    version 0.1.0
    origin core

    ui ui-main 2026-12-06T00:00:00Z {
        entry "ui/app-base.js"
    }

    block_handler bh-mix 2026-12-06T00:00:00Z {
        directive text
        applies_to * document
        tag_name stratomicon-text-block
    }
}
"#
            ),
            Err(PluginError::ManifestInvalidValue { .. })
        ));
    }

    #[test]
    fn relative_path_normalizer_rejects_traversal_hidden_dot_slash_and_dev_dirs() {
        assert_eq!(
            normalize_plugin_relative_path("ui/pdf-viewer.js").expect("valid path"),
            "ui/pdf-viewer.js"
        );
        assert_eq!(
            validate_manifest_runtime_path("rulesets/board.nom").expect("valid ruleset path"),
            "rulesets/board.nom"
        );

        for invalid in [
            "",
            " ui/a.js",
            "./ui/a.js",
            "/etc/passwd",
            "../secret.js",
            "ui/../secret.js",
            "ui/.hidden.js",
            ".env",
            "ui\\windows.js",
            "C:drive.js",
            "ui/bad\0.js",
            "ui//double.js",
            "ui/",
        ] {
            assert!(
                matches!(
                    normalize_plugin_relative_path(invalid),
                    Err(PluginError::InvalidRelativePath)
                ),
                "expected rejection for `{invalid}`"
            );
        }

        for excluded in [
            "wasm/mod.wasm",
            "target/out.js",
            "node_modules/pkg/index.js",
            "tests/fixture.nom",
        ] {
            assert!(
                matches!(
                    validate_manifest_runtime_path(excluded),
                    Err(PluginError::InvalidRelativePath)
                ),
                "expected excluded dev dir rejection for `{excluded}`"
            );
        }
    }
}
