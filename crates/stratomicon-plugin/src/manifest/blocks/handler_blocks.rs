// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Decoders for `file_handler`, `entity_handler`, and `block_handler` Top-Level Blocks inside `plugin.nom`.

use std::collections::HashSet;

use stratomicon_library::{
    is_valid_lowercase_directive, is_valid_lowercase_identifier, ArgumentToken, BlockMember,
    BlockNode, FieldNode,
};

use crate::error::PluginError;
use crate::manifest::blocks::args::{
    self, SEEN_BIT_0, SEEN_BIT_1, SEEN_BIT_2, SEEN_BIT_3, SEEN_BIT_4,
};
use crate::manifest::types::{
    BlockHandlerSpec, EntityHandlerSpec, FileHandlerMode, FileHandlerSpec, LinkHandlerSpec,
    LinkTargetKind, ThumbnailProviderSpec, DEFAULT_HANDLER_PRIORITY,
    MAX_MANIFEST_FILE_HANDLER_EXTENSIONS, MAX_MANIFEST_FILE_HANDLER_MIME_TYPES,
    MAX_MANIFEST_HANDLER_TARGETS,
};
use crate::manifest::validate;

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
    window_slot: Option<String>,
}

impl FileHandlerAccumulator {
    /// Creates an empty [`FileHandlerAccumulator`] with canonical defaults.
    const fn new() -> Self {
        Self {
            extensions: Vec::new(),
            mime_types: Vec::new(),
            mode: FileHandlerMode::View,
            priority: DEFAULT_HANDLER_PRIORITY,
            window_slot: None,
        }
    }
}

/// Internal accumulator populated while decoding a `link_handler` Top-Level Block.
struct LinkHandlerAccumulator {
    priority: u32,
    targets: Vec<LinkTargetKind>,
    window_slot: Option<String>,
}

impl LinkHandlerAccumulator {
    /// Creates an empty [`LinkHandlerAccumulator`] with canonical defaults.
    const fn new() -> Self {
        Self {
            priority: DEFAULT_HANDLER_PRIORITY,
            targets: Vec::new(),
            window_slot: None,
        }
    }
}

/// Internal accumulator populated while decoding a `thumbnail_provider` Top-Level Block.
struct ThumbnailProviderAccumulator {
    extensions: Vec<String>,
    mime_types: Vec<String>,
    priority: u32,
    supports_system_files: bool,
    wasm_command: Option<String>,
}

impl ThumbnailProviderAccumulator {
    /// Creates an empty [`ThumbnailProviderAccumulator`] with canonical defaults.
    const fn new() -> Self {
        Self {
            extensions: Vec::new(),
            mime_types: Vec::new(),
            priority: DEFAULT_HANDLER_PRIORITY,
            supports_system_files: false,
            wasm_command: None,
        }
    }
}

/// Parses a `block_handler` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_block_handler_block(
    block: &BlockNode,
) -> Result<BlockHandlerSpec, PluginError> {
    args::ensure_no_sub_blocks(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = BlockHandlerAccumulator::new();

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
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

/// Parses an `entity_handler` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_entity_handler_block(
    block: &BlockNode,
) -> Result<EntityHandlerSpec, PluginError> {
    args::ensure_no_sub_blocks(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = EntityHandlerAccumulator::new();

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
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
    args::ensure_no_sub_blocks(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = FileHandlerAccumulator::new();

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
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
        window_slot: accumulator.window_slot,
    })
}

/// Parses a `link_handler` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_link_handler_block(block: &BlockNode) -> Result<LinkHandlerSpec, PluginError> {
    args::ensure_no_sub_blocks(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = LinkHandlerAccumulator::new();

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        apply_link_handler_field(&mut accumulator, &mut seen_mask, field)?;
    }

    if accumulator.targets.is_empty() {
        return Err(PluginError::ManifestMissingField { field: "targets" });
    }
    let window_slot = accumulator
        .window_slot
        .ok_or(PluginError::ManifestMissingField {
            field: "window_slot",
        })?;
    Ok(LinkHandlerSpec {
        priority: accumulator.priority,
        targets: accumulator.targets,
        window_slot,
    })
}

/// Parses a `thumbnail_provider` Top-Level Block (`STRAT-PLUGIN 0.5.0-draft`).
pub(crate) fn parse_thumbnail_provider_block(
    block: &BlockNode,
) -> Result<ThumbnailProviderSpec, PluginError> {
    args::ensure_no_sub_blocks(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = ThumbnailProviderAccumulator::new();

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        apply_thumbnail_provider_field(&mut accumulator, &mut seen_mask, field)?;
    }

    if accumulator.extensions.is_empty() && accumulator.mime_types.is_empty() {
        return Err(PluginError::ManifestMissingField {
            field: "extensions",
        });
    }
    let wasm_command = accumulator
        .wasm_command
        .ok_or(PluginError::ManifestMissingField {
            field: "wasm_command",
        })?;
    Ok(ThumbnailProviderSpec {
        extensions: accumulator.extensions,
        mime_types: accumulator.mime_types,
        priority: accumulator.priority,
        supports_system_files: accumulator.supports_system_files,
        wasm_command,
    })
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
            args::mark_unique_field(seen_mask, SEEN_BIT_0, "directive", line)?;
            accumulator.directive = Some(parse_handler_directive_argument(field)?);
        }
        "applies_to" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_1, "applies_to", line)?;
            accumulator.applies_to = Some(parse_applies_to_field(field)?);
        }
        "tag_name" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_2, "tag_name", line)?;
            accumulator.tag_name = Some(args::parse_custom_element_tag_argument(field)?);
        }
        "priority" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_3, "priority", line)?;
            accumulator.priority = args::parse_u32_argument(field)?;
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
            args::mark_unique_field(seen_mask, SEEN_BIT_0, "directive", line)?;
            accumulator.directive = Some(parse_handler_directive_argument(field)?);
        }
        "tag_name" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_1, "tag_name", line)?;
            accumulator.tag_name = Some(args::parse_custom_element_tag_argument(field)?);
        }
        "priority" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_2, "priority", line)?;
            accumulator.priority = args::parse_u32_argument(field)?;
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
            args::mark_unique_field(seen_mask, SEEN_BIT_0, "extensions", line)?;
            accumulator.extensions = parse_extensions_field(field)?;
        }
        "mime_types" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_1, "mime_types", line)?;
            accumulator.mime_types = parse_mime_types_field(field)?;
        }
        "mode" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_2, "mode", line)?;
            let raw = args::single_bare_argument(field)?;
            accumulator.mode = FileHandlerMode::from_str_name(raw)
                .ok_or(PluginError::ManifestInvalidValue { line })?;
        }
        "priority" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_3, "priority", line)?;
            accumulator.priority = args::parse_u32_argument(field)?;
        }
        "window_slot" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_4, "window_slot", line)?;
            let raw = args::single_bare_argument(field)?;
            if !is_valid_lowercase_identifier(raw) {
                return Err(PluginError::ManifestInvalidValue { line });
            }
            accumulator.window_slot = Some(raw.to_owned());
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

/// Applies one direct field inside a `link_handler` block to `accumulator`.
fn apply_link_handler_field(
    accumulator: &mut LinkHandlerAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "targets" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_0, "targets", line)?;
            accumulator.targets = parse_link_targets_field(field)?;
        }
        "priority" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_1, "priority", line)?;
            accumulator.priority = args::parse_u32_argument(field)?;
        }
        "window_slot" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_2, "window_slot", line)?;
            let raw = args::single_bare_argument(field)?;
            if !is_valid_lowercase_identifier(raw) {
                return Err(PluginError::ManifestInvalidValue { line });
            }
            accumulator.window_slot = Some(raw.to_owned());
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

/// Applies one direct field inside a `thumbnail_provider` block to `accumulator`.
fn apply_thumbnail_provider_field(
    accumulator: &mut ThumbnailProviderAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "extensions" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_0, "extensions", line)?;
            accumulator.extensions = parse_extensions_field(field)?;
        }
        "mime_types" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_1, "mime_types", line)?;
            accumulator.mime_types = parse_mime_types_field(field)?;
        }
        "priority" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_2, "priority", line)?;
            accumulator.priority = args::parse_u32_argument(field)?;
        }
        "supports_system_files" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_3, "supports_system_files", line)?;
            accumulator.supports_system_files = args::parse_bool_argument(field)?;
        }
        "wasm_command" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_4, "wasm_command", line)?;
            let raw = args::single_bare_argument(field)?;
            if !is_valid_lowercase_identifier(raw) {
                return Err(PluginError::InvalidCommandName);
            }
            accumulator.wasm_command = Some(raw.to_owned());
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

/// Parses a `link_handler.targets` `BareWord` list (`1..=2` unique tokens from `url`, `local_path`).
fn parse_link_targets_field(field: &FieldNode) -> Result<Vec<LinkTargetKind>, PluginError> {
    let line = field.location().line;
    if field.arguments.is_empty() || field.arguments.len() > 2 {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    let mut parsed = Vec::with_capacity(field.arguments.len());
    let mut seen_mask: u8 = 0;
    for token in &field.arguments {
        let ArgumentToken::BareWord(raw) = token else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        let target =
            LinkTargetKind::from_str_name(raw).ok_or(PluginError::ManifestInvalidValue { line })?;
        let bit = match target {
            LinkTargetKind::LocalPath => 1 << 0,
            LinkTargetKind::Url => 1 << 1,
        };
        if (seen_mask & bit) != 0 {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        seen_mask |= bit;
        parsed.push(target);
    }
    Ok(parsed)
}

/// Parses an `applies_to` `BareWord` list (`*` or `1..=64` unique non-reserved lowercase directives).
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

/// Parses a quoted dot-prefixed `extensions` field rejecting duplicates and `.nom`.
fn parse_extensions_field(field: &FieldNode) -> Result<Vec<String>, PluginError> {
    let line = field.location().line;
    if field.arguments.len() > MAX_MANIFEST_FILE_HANDLER_EXTENSIONS {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_FILE_HANDLER_EXTENSIONS,
        });
    }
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

/// Parses a handler `directive` `BareWord`, rejecting reserved Layer 1 / meta-schema names at parse time.
fn parse_handler_directive_argument(field: &FieldNode) -> Result<String, PluginError> {
    let line = field.location().line;
    let raw = args::single_bare_argument(field)?;
    if validate::is_reserved_handler_directive(raw) || !is_valid_lowercase_directive(raw) {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    Ok(raw.to_owned())
}

/// Parses a quoted `mime_types` field rejecting duplicates and malformed values.
fn parse_mime_types_field(field: &FieldNode) -> Result<Vec<String>, PluginError> {
    let line = field.location().line;
    if field.arguments.len() > MAX_MANIFEST_FILE_HANDLER_MIME_TYPES {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_FILE_HANDLER_MIME_TYPES,
        });
    }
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

/// Validates one `applies_to` token against wildcard/explicit exclusivity, reserved directives, and uniqueness.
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
        if *saw_wildcard
            || validate::is_reserved_handler_directive(raw)
            || !is_valid_lowercase_directive(raw)
        {
            return Err(PluginError::ManifestInvalidValue { line });
        }
    }
    if !seen.insert(raw.as_str()) {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    Ok(raw.as_str())
}
