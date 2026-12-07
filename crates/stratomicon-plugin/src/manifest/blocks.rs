// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Section block decoders (`ui`, `ui_slot`, `wasm`, `file_handler`, `entity_handler`,
//! `block_handler`, `ruleset_file`, `vault_seed`, `config_section`, `sync`) and shared field
//! argument extractors for `plugin.nom` manifests.

use std::collections::HashSet;

use stratomicon_library::{
    is_valid_config_section_suffix, is_valid_lowercase_identifier, ArgumentToken, BlockMember,
    BlockNode, FieldNode,
};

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

/// Seen-field bitmask slots shared across single-block manifest decoders (up to 9 fields per block).
const SEEN_BIT_0: u16 = 1 << 0;
const SEEN_BIT_1: u16 = 1 << 1;
const SEEN_BIT_2: u16 = 1 << 2;
const SEEN_BIT_3: u16 = 1 << 3;
const SEEN_BIT_4: u16 = 1 << 4;
const SEEN_BIT_5: u16 = 1 << 5;
const SEEN_BIT_6: u16 = 1 << 6;
const SEEN_BIT_7: u16 = 1 << 7;
const SEEN_BIT_8: u16 = 1 << 8;

const _: () = assert!(SEEN_BIT_8 != 0);

/// Internal accumulator populated while decoding a `block_handler` Top-Level Block.
struct BlockHandlerAccumulator {
    applies_to: Option<Vec<String>>,
    directive: Option<String>,
    priority: u32,
    tag_name: Option<String>,
}

impl BlockHandlerAccumulator {
    /// Creates an empty [`BlockHandlerAccumulator`] with canonical defaults.
    const fn new() -> Self {
        Self {
            applies_to: None,
            directive: None,
            priority: DEFAULT_HANDLER_PRIORITY,
            tag_name: None,
        }
    }
}

/// Internal accumulator populated while decoding a `config_section` Top-Level Block.
struct ConfigSectionAccumulator {
    description: Option<String>,
    section: Option<String>,
    tier_policy: ConfigTierPolicy,
}

impl ConfigSectionAccumulator {
    /// Creates an empty [`ConfigSectionAccumulator`] with canonical defaults.
    const fn new() -> Self {
        Self {
            description: None,
            section: None,
            tier_policy: ConfigTierPolicy::Portable,
        }
    }
}

/// Internal accumulator populated while decoding an `entity_handler` Top-Level Block.
struct EntityHandlerAccumulator {
    directive: Option<String>,
    priority: u32,
    tag_name: Option<String>,
}

impl EntityHandlerAccumulator {
    /// Creates an empty [`EntityHandlerAccumulator`] with canonical defaults.
    const fn new() -> Self {
        Self {
            directive: None,
            priority: DEFAULT_HANDLER_PRIORITY,
            tag_name: None,
        }
    }
}

/// Internal accumulator populated while decoding a `file_handler` Top-Level Block.
struct FileHandlerAccumulator {
    extensions: Vec<String>,
    mime_types: Vec<String>,
    mode: FileHandlerMode,
    priority: u32,
}

impl FileHandlerAccumulator {
    /// Creates an empty [`FileHandlerAccumulator`] with canonical defaults.
    const fn new() -> Self {
        Self {
            extensions: Vec::new(),
            mime_types: Vec::new(),
            mode: FileHandlerMode::View,
            priority: DEFAULT_HANDLER_PRIORITY,
        }
    }
}

/// Internal accumulator populated while decoding a `ui` Top-Level Block.
struct UiAccumulator {
    entry: Option<String>,
    styles: Option<String>,
    tag_name: Option<String>,
}

impl UiAccumulator {
    /// Creates an empty [`UiAccumulator`].
    const fn new() -> Self {
        Self {
            entry: None,
            styles: None,
            tag_name: None,
        }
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

/// Internal accumulator populated while decoding a `vault_seed` Top-Level Block.
struct VaultSeedAccumulator {
    source: Option<String>,
    target: Option<String>,
}

impl VaultSeedAccumulator {
    /// Creates an empty [`VaultSeedAccumulator`].
    const fn new() -> Self {
        Self {
            source: None,
            target: None,
        }
    }
}

/// Internal accumulator populated while decoding a `wasm` Top-Level Block.
struct WasmAccumulator {
    commands: Vec<String>,
    hooks: Vec<SyncHookKind>,
    mode: Option<WasmDependencyMode>,
    path: Option<String>,
}

impl WasmAccumulator {
    /// Creates an empty [`WasmAccumulator`].
    const fn new() -> Self {
        Self {
            commands: Vec::new(),
            hooks: Vec::new(),
            mode: None,
            path: None,
        }
    }
}

/// Records `bit` in `seen_mask` or fails with [`PluginError::ManifestDuplicateField`].
pub(crate) fn mark_unique_field(
    seen_mask: &mut u16,
    bit: u16,
    field_name: &'static str,
    line: usize,
) -> Result<(), PluginError> {
    if (*seen_mask & bit) != 0 {
        return Err(PluginError::ManifestDuplicateField {
            field: field_name.to_owned(),
            line,
        });
    }
    *seen_mask |= bit;
    Ok(())
}

/// Parses a `block_handler` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_block_handler_block(
    block: &BlockNode,
) -> Result<BlockHandlerSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = BlockHandlerAccumulator::new();

    for field in fields {
        apply_block_handler_field(&mut accumulator, &mut seen_mask, field)?;
    }

    let directive = accumulator
        .directive
        .ok_or(PluginError::ManifestMissingField { field: "directive" })?;
    let tag_name = accumulator
        .tag_name
        .ok_or(PluginError::ManifestMissingField { field: "tag_name" })?;
    Ok(BlockHandlerSpec {
        applies_to: accumulator
            .applies_to
            .unwrap_or_else(|| vec!["*".to_owned()]),
        directive,
        priority: accumulator.priority,
        tag_name,
    })
}

/// Parses a single `BareWord` boolean argument (`true` or `false`).
pub(crate) fn parse_bool_argument(field: &FieldNode) -> Result<bool, PluginError> {
    let raw = single_bare_argument(field)?;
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
    let mut seen_mask: u16 = 0;
    let mut accumulator = ConfigSectionAccumulator::new();

    for field in fields {
        apply_config_section_field(&mut accumulator, &mut seen_mask, field)?;
    }

    let section = accumulator
        .section
        .ok_or(PluginError::ManifestMissingField { field: "section" })?;
    Ok(ConfigSectionSpec {
        description: accumulator.description,
        section,
        tier_policy: accumulator.tier_policy,
    })
}

/// Parses an `entity_handler` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_entity_handler_block(
    block: &BlockNode,
) -> Result<EntityHandlerSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = EntityHandlerAccumulator::new();

    for field in fields {
        apply_entity_handler_field(&mut accumulator, &mut seen_mask, field)?;
    }

    let directive = accumulator
        .directive
        .ok_or(PluginError::ManifestMissingField { field: "directive" })?;
    let tag_name = accumulator
        .tag_name
        .ok_or(PluginError::ManifestMissingField { field: "tag_name" })?;
    Ok(EntityHandlerSpec {
        directive,
        priority: accumulator.priority,
        tag_name,
    })
}

/// Parses a `file_handler` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_file_handler_block(block: &BlockNode) -> Result<FileHandlerSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = FileHandlerAccumulator::new();

    for field in fields {
        apply_file_handler_field(&mut accumulator, &mut seen_mask, field)?;
    }

    if accumulator.extensions.is_empty() && accumulator.mime_types.is_empty() {
        return Err(PluginError::ManifestMissingField {
            field: "extensions",
        });
    }
    Ok(FileHandlerSpec {
        extensions: accumulator.extensions,
        mime_types: accumulator.mime_types,
        mode: accumulator.mode,
        priority: accumulator.priority,
    })
}

/// Parses a `ruleset_file` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_ruleset_file_block(block: &BlockNode) -> Result<RulesetDeclSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen_mask: u16 = 0;
    let mut path: Option<String> = None;

    for field in fields {
        let line = field.location().line;
        if field.name != "path" {
            return Err(PluginError::ManifestUnexpectedDirective {
                directive: field.name.clone(),
                line,
            });
        }
        mark_unique_field(&mut seen_mask, SEEN_BIT_0, "path", line)?;
        path = Some(validate::validate_manifest_runtime_path(
            single_quoted_argument(field)?,
        )?);
    }

    let resolved_path = path.ok_or(PluginError::ManifestMissingField { field: "path" })?;
    Ok(RulesetDeclSpec {
        path: resolved_path,
    })
}

/// Parses a `sync` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_sync_block(block: &BlockNode) -> Result<SyncRuleSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen_mask: u16 = 0;
    let mut rules = SyncRuleSpec::default_binary();

    for field in fields {
        apply_sync_field(&mut rules, &mut seen_mask, field)?;
    }
    Ok(rules)
}

/// Parses a `ui` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_ui_block(block: &BlockNode) -> Result<UiSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = UiAccumulator::new();

    for field in fields {
        apply_ui_field(&mut accumulator, &mut seen_mask, field)?;
    }

    let entry = accumulator
        .entry
        .ok_or(PluginError::ManifestMissingField { field: "entry" })?;
    Ok(UiSpec {
        entry,
        styles: accumulator.styles,
        tag_name: accumulator.tag_name,
    })
}

/// Parses a `ui_slot` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_ui_slot_block(block: &BlockNode) -> Result<UiSlotSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = UiSlotAccumulator::new();

    for field in fields {
        apply_ui_slot_field(&mut accumulator, &mut seen_mask, field)?;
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
    let mut seen_mask: u16 = 0;
    let mut accumulator = VaultSeedAccumulator::new();

    for field in fields {
        apply_vault_seed_field(&mut accumulator, &mut seen_mask, field)?;
    }

    let source = accumulator
        .source
        .ok_or(PluginError::ManifestMissingField { field: "source" })?;
    let target = accumulator
        .target
        .ok_or(PluginError::ManifestMissingField { field: "target" })?;
    Ok(VaultSeedSpec { source, target })
}

/// Parses a `wasm` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_wasm_block(block: &BlockNode) -> Result<WasmSpec, PluginError> {
    let fields = collect_block_fields(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = WasmAccumulator::new();

    for field in fields {
        apply_wasm_field(&mut accumulator, &mut seen_mask, field)?;
    }

    let path = accumulator
        .path
        .ok_or(PluginError::ManifestMissingField { field: "path" })?;
    let mode = accumulator
        .mode
        .ok_or(PluginError::ManifestMissingField { field: "wasm.mode" })?;
    Ok(WasmSpec {
        commands: accumulator.commands,
        hooks: accumulator.hooks,
        mode,
        path,
    })
}

/// Extracts a single `BareWord` argument from `field`.
pub(crate) fn single_bare_argument(field: &FieldNode) -> Result<&str, PluginError> {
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
pub(crate) fn single_quoted_argument(field: &FieldNode) -> Result<&str, PluginError> {
    let line = field.location().line;
    if field.arguments.len() != 1 {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    match &field.arguments[0] {
        ArgumentToken::QuotedString(raw) => Ok(raw.as_str()),
        ArgumentToken::BareWord(_) => Err(PluginError::ManifestInvalidValue { line }),
    }
}

/// Applies one direct field inside a `block_handler` block to `accumulator`.
fn apply_block_handler_field(
    accumulator: &mut BlockHandlerAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "directive" => {
            mark_unique_field(seen_mask, SEEN_BIT_0, "directive", line)?;
            accumulator.directive = Some(parse_lowercase_identifier_argument(field)?);
        }
        "applies_to" => {
            mark_unique_field(seen_mask, SEEN_BIT_1, "applies_to", line)?;
            accumulator.applies_to = Some(parse_applies_to_field(field)?);
        }
        "tag_name" => {
            mark_unique_field(seen_mask, SEEN_BIT_2, "tag_name", line)?;
            accumulator.tag_name = Some(parse_custom_element_tag_argument(field)?);
        }
        "priority" => {
            mark_unique_field(seen_mask, SEEN_BIT_3, "priority", line)?;
            accumulator.priority = parse_u32_argument(field)?;
        }
        other => {
            return Err(PluginError::ManifestUnexpectedDirective {
                directive: other.to_owned(),
                line,
            });
        }
    }
    Ok(())
}

/// Applies one direct field inside a `config_section` block to `accumulator`.
fn apply_config_section_field(
    accumulator: &mut ConfigSectionAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "section" => {
            mark_unique_field(seen_mask, SEEN_BIT_0, "section", line)?;
            let raw = single_bare_argument(field)?;
            if !is_valid_config_section_suffix(raw) {
                return Err(PluginError::ManifestInvalidValue { line });
            }
            accumulator.section = Some(raw.to_owned());
        }
        "tier_policy" => {
            mark_unique_field(seen_mask, SEEN_BIT_1, "tier_policy", line)?;
            let raw = single_bare_argument(field)?;
            accumulator.tier_policy = ConfigTierPolicy::from_str_name(raw)
                .ok_or(PluginError::ManifestInvalidValue { line })?;
        }
        "description" => {
            mark_unique_field(seen_mask, SEEN_BIT_2, "description", line)?;
            let raw = single_quoted_argument(field)?;
            validate::validate_non_empty_text(raw, MAX_MANIFEST_DESCRIPTION_SCALARS, line)?;
            accumulator.description = Some(raw.to_owned());
        }
        other => {
            return Err(PluginError::ManifestUnexpectedDirective {
                directive: other.to_owned(),
                line,
            });
        }
    }
    Ok(())
}

/// Applies one direct field inside an `entity_handler` block to `accumulator`.
fn apply_entity_handler_field(
    accumulator: &mut EntityHandlerAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "directive" => {
            mark_unique_field(seen_mask, SEEN_BIT_0, "directive", line)?;
            accumulator.directive = Some(parse_lowercase_identifier_argument(field)?);
        }
        "tag_name" => {
            mark_unique_field(seen_mask, SEEN_BIT_1, "tag_name", line)?;
            accumulator.tag_name = Some(parse_custom_element_tag_argument(field)?);
        }
        "priority" => {
            mark_unique_field(seen_mask, SEEN_BIT_2, "priority", line)?;
            accumulator.priority = parse_u32_argument(field)?;
        }
        other => {
            return Err(PluginError::ManifestUnexpectedDirective {
                directive: other.to_owned(),
                line,
            });
        }
    }
    Ok(())
}

/// Applies one direct field inside a `file_handler` block to `accumulator`.
fn apply_file_handler_field(
    accumulator: &mut FileHandlerAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "extensions" => {
            mark_unique_field(seen_mask, SEEN_BIT_0, "extensions", line)?;
            accumulator.extensions = parse_extensions_field(field)?;
        }
        "mime_types" => {
            mark_unique_field(seen_mask, SEEN_BIT_1, "mime_types", line)?;
            accumulator.mime_types = parse_mime_types_field(field)?;
        }
        "mode" => {
            mark_unique_field(seen_mask, SEEN_BIT_2, "mode", line)?;
            let raw = single_bare_argument(field)?;
            accumulator.mode = FileHandlerMode::from_str_name(raw)
                .ok_or(PluginError::ManifestInvalidValue { line })?;
        }
        "priority" => {
            mark_unique_field(seen_mask, SEEN_BIT_3, "priority", line)?;
            accumulator.priority = parse_u32_argument(field)?;
        }
        other => {
            return Err(PluginError::ManifestUnexpectedDirective {
                directive: other.to_owned(),
                line,
            });
        }
    }
    Ok(())
}

/// Applies one direct field inside a `sync` block to `rules`.
fn apply_sync_field(
    rules: &mut SyncRuleSpec,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "strategy" => {
            mark_unique_field(seen_mask, SEEN_BIT_0, "strategy", line)?;
            let raw = single_bare_argument(field)?;
            rules.strategy = SyncStrategy::from_str_name(raw)
                .ok_or(PluginError::ManifestInvalidValue { line })?;
        }
        "on_conflict" => {
            mark_unique_field(seen_mask, SEEN_BIT_1, "on_conflict", line)?;
            let raw = single_bare_argument(field)?;
            rules.on_conflict = ConflictResolutionPolicy::from_str_name(raw)
                .ok_or(PluginError::ManifestInvalidValue { line })?;
        }
        "watch_external_changes" => {
            mark_unique_field(seen_mask, SEEN_BIT_2, "watch_external_changes", line)?;
            let raw = single_bare_argument(field)?;
            rules.watch_external_changes = ExternalChangePolicy::from_str_name(raw)
                .ok_or(PluginError::ManifestInvalidValue { line })?;
        }
        "memory_authority" => {
            mark_unique_field(seen_mask, SEEN_BIT_3, "memory_authority", line)?;
            let raw = single_bare_argument(field)?;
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
    Ok(())
}

/// Applies one direct field inside a `ui` block to `accumulator`.
fn apply_ui_field(
    accumulator: &mut UiAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "entry" => {
            mark_unique_field(seen_mask, SEEN_BIT_0, "entry", line)?;
            accumulator.entry = Some(validate::validate_manifest_runtime_path(
                single_quoted_argument(field)?,
            )?);
        }
        "styles" => {
            mark_unique_field(seen_mask, SEEN_BIT_1, "styles", line)?;
            accumulator.styles = Some(validate::validate_manifest_runtime_path(
                single_quoted_argument(field)?,
            )?);
        }
        "tag_name" => {
            mark_unique_field(seen_mask, SEEN_BIT_2, "tag_name", line)?;
            accumulator.tag_name = Some(parse_custom_element_tag_argument(field)?);
        }
        other => {
            return Err(PluginError::ManifestUnexpectedDirective {
                directive: other.to_owned(),
                line,
            });
        }
    }
    Ok(())
}

/// Applies one direct field inside a `ui_slot` block to `accumulator`.
fn apply_ui_slot_field(
    accumulator: &mut UiSlotAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "id" => {
            mark_unique_field(seen_mask, SEEN_BIT_0, "id", line)?;
            accumulator.id = Some(parse_lowercase_identifier_argument(field)?);
        }
        "region" => {
            mark_unique_field(seen_mask, SEEN_BIT_1, "region", line)?;
            let raw = single_bare_argument(field)?;
            accumulator.region = Some(
                UiRegion::from_str_name(raw).ok_or(PluginError::ManifestInvalidValue { line })?,
            );
        }
        "title" => {
            mark_unique_field(seen_mask, SEEN_BIT_2, "title", line)?;
            let raw = single_quoted_argument(field)?;
            validate::validate_non_blank_text(raw, MAX_MANIFEST_NAME_SCALARS, line)?;
            accumulator.title = Some(raw.to_owned());
        }
        "icon" => {
            mark_unique_field(seen_mask, SEEN_BIT_3, "icon", line)?;
            accumulator.icon = Some(parse_lowercase_identifier_argument(field)?);
        }
        "tag_name" => {
            mark_unique_field(seen_mask, SEEN_BIT_4, "tag_name", line)?;
            accumulator.tag_name = Some(parse_custom_element_tag_argument(field)?);
        }
        "tabs" | "default" | "order" | "align" => {
            apply_ui_slot_layout_field(accumulator, seen_mask, field)?;
        }
        other => {
            return Err(PluginError::ManifestUnexpectedDirective {
                directive: other.to_owned(),
                line,
            });
        }
    }
    Ok(())
}

/// Applies layout and flag fields (`tabs`, `default`, `order`, `align`) inside a `ui_slot` block.
fn apply_ui_slot_layout_field(
    accumulator: &mut UiSlotAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "tabs" => {
            mark_unique_field(seen_mask, SEEN_BIT_5, "tabs", line)?;
            accumulator.tabs = parse_bool_argument(field)?;
        }
        "default" => {
            mark_unique_field(seen_mask, SEEN_BIT_6, "default", line)?;
            accumulator.default = parse_bool_argument(field)?;
        }
        "order" => {
            mark_unique_field(seen_mask, SEEN_BIT_7, "order", line)?;
            accumulator.order = parse_u32_argument(field)?;
        }
        "align" => {
            mark_unique_field(seen_mask, SEEN_BIT_8, "align", line)?;
            let raw = single_bare_argument(field)?;
            accumulator.align = Some(
                UiSlotAlignment::from_str_name(raw)
                    .ok_or(PluginError::ManifestInvalidValue { line })?,
            );
        }
        other => {
            return Err(PluginError::ManifestUnexpectedDirective {
                directive: other.to_owned(),
                line,
            });
        }
    }
    Ok(())
}

/// Applies one direct field inside a `vault_seed` block to `accumulator`.
fn apply_vault_seed_field(
    accumulator: &mut VaultSeedAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "source" => {
            mark_unique_field(seen_mask, SEEN_BIT_0, "source", line)?;
            accumulator.source = Some(validate::validate_manifest_runtime_path(
                single_quoted_argument(field)?,
            )?);
        }
        "target" => {
            mark_unique_field(seen_mask, SEEN_BIT_1, "target", line)?;
            accumulator.target = Some(validate::validate_vault_seed_target_path(
                single_quoted_argument(field)?,
            )?);
        }
        other => {
            return Err(PluginError::ManifestUnexpectedDirective {
                directive: other.to_owned(),
                line,
            });
        }
    }
    Ok(())
}

/// Applies one direct field inside a `wasm` block to `accumulator`.
fn apply_wasm_field(
    accumulator: &mut WasmAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "path" => {
            mark_unique_field(seen_mask, SEEN_BIT_0, "path", line)?;
            accumulator.path = Some(validate::validate_manifest_runtime_path(
                single_quoted_argument(field)?,
            )?);
        }
        "mode" => {
            mark_unique_field(seen_mask, SEEN_BIT_1, "mode", line)?;
            let raw = single_bare_argument(field)?;
            accumulator.mode = Some(
                WasmDependencyMode::from_str_name(raw)
                    .ok_or(PluginError::ManifestInvalidValue { line })?,
            );
        }
        "commands" => {
            mark_unique_field(seen_mask, SEEN_BIT_2, "commands", line)?;
            accumulator.commands = parse_wasm_commands_field(field)?;
        }
        "hooks" => {
            mark_unique_field(seen_mask, SEEN_BIT_3, "hooks", line)?;
            accumulator.hooks = parse_wasm_hooks_field(field)?;
        }
        other => {
            return Err(PluginError::ManifestUnexpectedDirective {
                directive: other.to_owned(),
                line,
            });
        }
    }
    Ok(())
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
        let raw = validate_applies_to_token(
            token,
            line,
            &mut saw_wildcard,
            &mut saw_explicit,
            &mut seen,
        )?;
        parsed.push(raw.to_owned());
    }
    Ok(parsed)
}

/// Parses a single `BareWord` custom HTML element tag name argument.
fn parse_custom_element_tag_argument(field: &FieldNode) -> Result<String, PluginError> {
    let line = field.location().line;
    let raw = single_bare_argument(field)?;
    if !validate::is_valid_custom_element_tag(raw) {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    Ok(raw.to_owned())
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
        let extension = validate::normalize_extension(raw, line)?;
        if !seen.insert(extension.clone()) {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        normalized.push(extension);
    }
    Ok(normalized)
}

/// Parses a single `BareWord` lowercase identifier argument.
fn parse_lowercase_identifier_argument(field: &FieldNode) -> Result<String, PluginError> {
    let line = field.location().line;
    let raw = single_bare_argument(field)?;
    if !is_valid_lowercase_identifier(raw) {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    Ok(raw.to_owned())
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
        let mime_type = validate::normalize_mime_type(raw, line)?;
        if !seen.insert(mime_type.clone()) {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        normalized.push(mime_type);
    }
    Ok(normalized)
}

/// Parses a single `BareWord` non-negative `u32` integer argument (rejecting leading zeros).
fn parse_u32_argument(field: &FieldNode) -> Result<u32, PluginError> {
    let line = field.location().line;
    let raw = single_bare_argument(field)?;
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
    let mut seen_mask: u8 = 0;
    for token in &field.arguments {
        let ArgumentToken::BareWord(raw) = token else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        let hook =
            SyncHookKind::from_str_name(raw).ok_or(PluginError::ManifestInvalidValue { line })?;
        let bit = sync_hook_bit(hook);
        if (seen_mask & bit) != 0 {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        seen_mask |= bit;
        parsed.push(hook);
    }
    Ok(parsed)
}

/// Maps each [`SyncHookKind`] variant to its unique deduplication bit.
const fn sync_hook_bit(hook: SyncHookKind) -> u8 {
    match hook {
        SyncHookKind::OnExternalChange => 1 << 0,
        SyncHookKind::OnFileRead => 1 << 1,
        SyncHookKind::OnSyncConflict => 1 << 2,
    }
}

/// Validates one `applies_to` token against wildcard/explicit exclusivity and uniqueness.
fn validate_applies_to_token<'a>(
    token: &'a ArgumentToken,
    line: usize,
    saw_wildcard: &mut bool,
    saw_explicit: &mut bool,
    seen: &mut HashSet<&'a str>,
) -> Result<&'a str, PluginError> {
    let ArgumentToken::BareWord(raw) = token else {
        return Err(PluginError::ManifestInvalidValue { line });
    };
    if raw == "*" {
        *saw_wildcard = true;
        if *saw_explicit {
            return Err(PluginError::ManifestInvalidValue { line });
        }
    } else {
        *saw_explicit = true;
        if *saw_wildcard || !is_valid_lowercase_identifier(raw) {
            return Err(PluginError::ManifestInvalidValue { line });
        }
    }
    if !seen.insert(raw.as_str()) {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    Ok(raw.as_str())
}
