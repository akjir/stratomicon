// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Section block decoders (`ui`, `ui_slot`, `wasm`, `file_handler`, `entity_handler`,
//! `block_handler`, `ruleset_file`, `vault_seed`, `config_section`, `sync`) and shared field
//! argument extractors for `plugin.nom` manifests.

use std::collections::HashSet;

use stratomicon_library::nom_base::{ArgumentToken, BlockMember, BlockNode, FieldNode};
use stratomicon_library::{is_valid_config_section_suffix, is_valid_lowercase_identifier};

use crate::error::PluginError;
use crate::manifest::types::{
    BlockHandlerSpec, ConfigSectionSpec, ConfigTierPolicy, EntityHandlerSpec, FileHandlerMode,
    FileHandlerSpec, RulesetDeclSpec, UiRegion, UiSlotAlignment, UiSlotSpec, UiSpec, VaultSeedSpec,
    WasmDependencyMode, WasmSpec, DEFAULT_HANDLER_PRIORITY, DEFAULT_UI_SLOT_ORDER,
    MAX_MANIFEST_DEPTH, MAX_MANIFEST_DESCRIPTION_SCALARS, MAX_MANIFEST_HANDLER_TARGETS,
    MAX_MANIFEST_NAME_SCALARS,
};
use crate::manifest::validate;
use crate::sync_contract::{
    ConflictResolutionPolicy, ExternalChangePolicy, MemoryAuthority, SyncHookKind, SyncRuleSpec,
    SyncStrategy,
};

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

/// Records `field_name` in `seen` or fails with [`PluginError::ManifestDuplicateField`].
pub(crate) fn mark_unique_field(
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

/// Parses a `block_handler` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_block_handler_block(
    block: &BlockNode,
) -> Result<BlockHandlerSpec, PluginError> {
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
                if !validate::is_valid_custom_element_tag(raw) {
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

/// Parses a single `BareWord` boolean argument (`true` or `false`).
pub(crate) fn parse_bool_arg(field: &FieldNode) -> Result<bool, PluginError> {
    let raw = single_bare_arg(field)?;
    match raw {
        "true" => Ok(true),
        "false" => Ok(false),
        _ => Err(PluginError::ManifestInvalidValue {
            line: field.location().line,
        }),
    }
}

/// Parses a `config_section` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_config_section_block(
    block: &BlockNode,
) -> Result<ConfigSectionSpec, PluginError> {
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
                validate::validate_non_empty_text(raw, MAX_MANIFEST_DESCRIPTION_SCALARS, line)?;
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

/// Parses an `entity_handler` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_entity_handler_block(
    block: &BlockNode,
) -> Result<EntityHandlerSpec, PluginError> {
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
                if !validate::is_valid_custom_element_tag(raw) {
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

/// Parses a `file_handler` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_file_handler_block(block: &BlockNode) -> Result<FileHandlerSpec, PluginError> {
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

/// Parses a `ruleset_file` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_ruleset_file_block(block: &BlockNode) -> Result<RulesetDeclSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen = HashSet::with_capacity(1);
    let mut path: Option<String> = None;

    for field in fields {
        let line = field.location().line;
        match field.name.as_str() {
            "path" => {
                mark_unique_field(&mut seen, "path", line)?;
                let raw = single_quoted_arg(field)?;
                path = Some(validate::validate_manifest_runtime_path(raw)?);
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
pub(crate) fn parse_sync_block(block: &BlockNode) -> Result<SyncRuleSpec, PluginError> {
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

/// Parses a `ui` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_ui_block(block: &BlockNode) -> Result<UiSpec, PluginError> {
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
                entry = Some(validate::validate_manifest_runtime_path(
                    single_quoted_arg(field)?,
                )?);
            }
            "styles" => {
                mark_unique_field(&mut seen, "styles", line)?;
                styles = Some(validate::validate_manifest_runtime_path(
                    single_quoted_arg(field)?,
                )?);
            }
            "tag_name" => {
                mark_unique_field(&mut seen, "tag_name", line)?;
                let raw = single_bare_arg(field)?;
                if !validate::is_valid_custom_element_tag(raw) {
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
pub(crate) fn parse_ui_slot_block(block: &BlockNode) -> Result<UiSlotSpec, PluginError> {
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

/// Parses a `vault_seed` Top-Level Block (`STRAT-PLUGIN-005`, Core-only).
pub(crate) fn parse_vault_seed_block(block: &BlockNode) -> Result<VaultSeedSpec, PluginError> {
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
                source = Some(validate::validate_manifest_runtime_path(raw)?);
            }
            "target" => {
                mark_unique_field(&mut seen, "target", line)?;
                let raw = single_quoted_arg(field)?;
                target = Some(validate::validate_vault_seed_target_path(raw)?);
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

/// Parses a `wasm` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_wasm_block(block: &BlockNode) -> Result<WasmSpec, PluginError> {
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
                path = Some(validate::validate_manifest_runtime_path(
                    single_quoted_arg(field)?,
                )?);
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

/// Extracts a single `BareWord` argument from `field`.
pub(crate) fn single_bare_arg(field: &FieldNode) -> Result<&str, PluginError> {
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
pub(crate) fn single_quoted_arg(field: &FieldNode) -> Result<&str, PluginError> {
    let line = field.location().line;
    if field.arguments.len() != 1 {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    match &field.arguments[0] {
        ArgumentToken::QuotedString(raw) => Ok(raw.as_str()),
        ArgumentToken::BareWord(_) => Err(PluginError::ManifestInvalidValue { line }),
    }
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
            validate::validate_non_blank_text(raw, MAX_MANIFEST_NAME_SCALARS, line)?;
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
            if !validate::is_valid_custom_element_tag(raw) {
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

/// Parses a quoted dot-prefixed `extensions` field rejecting duplicates and `.nom`.
fn parse_extensions_field(field: &FieldNode) -> Result<Vec<String>, PluginError> {
    let line = field.location().line;
    let mut normalized = Vec::with_capacity(field.arguments.len());
    let mut seen = HashSet::with_capacity(field.arguments.len());
    for token in &field.arguments {
        let ArgumentToken::QuotedString(raw) = token else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        let ext = validate::normalize_extension(raw, line)?;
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
        let mime = validate::normalize_mime_type(raw, line)?;
        if !seen.insert(mime.clone()) {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        normalized.push(mime);
    }
    Ok(normalized)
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
