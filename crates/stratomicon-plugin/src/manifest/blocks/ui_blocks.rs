// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Decoders for `ui` and `ui_slot` Top-Level Blocks inside `plugin.nom`.

use stratomicon_library::{ArgumentToken, BlockMember, BlockNode, FieldNode};

use crate::error::PluginError;
use crate::manifest::blocks::args::{
    self, SEEN_BIT_0, SEEN_BIT_1, SEEN_BIT_10, SEEN_BIT_11, SEEN_BIT_12, SEEN_BIT_13, SEEN_BIT_2,
    SEEN_BIT_3, SEEN_BIT_4, SEEN_BIT_5, SEEN_BIT_6, SEEN_BIT_7, SEEN_BIT_8, SEEN_BIT_9,
};
use crate::manifest::paths;
use crate::manifest::types::{
    SlotPlacement, UiRegion, UiSlotSpec, UiSpec, WindowCapability, WindowMode,
    DEFAULT_UI_SLOT_ORDER, DEFAULT_WINDOW_MIN_HEIGHT, DEFAULT_WINDOW_MIN_WIDTH,
    MAX_MANIFEST_NAME_SCALARS, MAX_MANIFEST_SLOT_CAPABILITIES, MAX_WINDOW_MIN_HEIGHT,
    MAX_WINDOW_MIN_WIDTH, MIN_WINDOW_MIN_HEIGHT, MIN_WINDOW_MIN_WIDTH,
};
use crate::manifest::validate;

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
    capabilities: Vec<WindowCapability>,
    default: bool,
    entry: Option<String>,
    has_capabilities: bool,
    icon: Option<String>,
    id: Option<String>,
    min_height: Option<u32>,
    min_width: Option<u32>,
    order: u32,
    placement: Option<SlotPlacement>,
    region: Option<UiRegion>,
    styles: Option<String>,
    tag_name: Option<String>,
    title: Option<String>,
    window_mode: Option<WindowMode>,
}

impl UiSlotAccumulator {
    /// Creates an empty [`UiSlotAccumulator`] with canonical defaults.
    const fn new() -> Self {
        Self {
            capabilities: Vec::new(),
            default: false,
            entry: None,
            has_capabilities: false,
            icon: None,
            id: None,
            min_height: None,
            min_width: None,
            order: DEFAULT_UI_SLOT_ORDER,
            placement: None,
            region: None,
            styles: None,
            tag_name: None,
            title: None,
            window_mode: None,
        }
    }
}

/// Parses a `ui` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_ui_block(block: &BlockNode) -> Result<UiSpec, PluginError> {
    args::ensure_no_sub_blocks(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = UiAccumulator::new();

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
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
    args::ensure_no_sub_blocks(block)?;
    let mut seen_mask: u16 = 0;
    let mut accumulator = UiSlotAccumulator::new();

    for member in &block.children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        apply_ui_slot_field(&mut accumulator, &mut seen_mask, field)?;
    }

    let region = accumulator
        .region
        .ok_or(PluginError::ManifestMissingField { field: "region" })?;
    let line = block.location().line;
    validate_region_specific_fields(region, &accumulator, line)?;

    let id = accumulator
        .id
        .ok_or(PluginError::ManifestMissingField { field: "id" })?;
    let title = accumulator
        .title
        .ok_or(PluginError::ManifestMissingField { field: "title" })?;

    let (window_mode, min_width, min_height) = if region == UiRegion::Window {
        (
            Some(accumulator.window_mode.unwrap_or(WindowMode::Multi)),
            Some(accumulator.min_width.unwrap_or(DEFAULT_WINDOW_MIN_WIDTH)),
            Some(accumulator.min_height.unwrap_or(DEFAULT_WINDOW_MIN_HEIGHT)),
        )
    } else {
        (None, None, None)
    };
    let placement = match region {
        UiRegion::Window | UiRegion::RibbonAction => {
            Some(accumulator.placement.unwrap_or(SlotPlacement::Top))
        }
        UiRegion::TopBar | UiRegion::Settings => None,
    };

    Ok(UiSlotSpec {
        capabilities: accumulator.capabilities,
        default: accumulator.default,
        entry: accumulator.entry,
        icon: accumulator.icon,
        id,
        min_height,
        min_width,
        order: accumulator.order,
        placement,
        region,
        styles: accumulator.styles,
        tag_name: accumulator.tag_name,
        title,
        window_mode,
    })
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
            args::mark_unique_field(seen_mask, SEEN_BIT_0, "entry", line)?;
            accumulator.entry = Some(paths::validate_manifest_runtime_path(
                args::single_quoted_argument(field)?,
            )?);
        }
        "styles" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_1, "styles", line)?;
            accumulator.styles = Some(paths::validate_manifest_runtime_path(
                args::single_quoted_argument(field)?,
            )?);
        }
        "tag_name" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_2, "tag_name", line)?;
            accumulator.tag_name = Some(args::parse_custom_element_tag_argument(field)?);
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
            args::mark_unique_field(seen_mask, SEEN_BIT_0, "id", line)?;
            accumulator.id = Some(args::parse_lowercase_identifier_argument(field)?);
        }
        "region" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_1, "region", line)?;
            let raw = args::single_bare_argument(field)?;
            accumulator.region = Some(
                UiRegion::from_str_name(raw).ok_or(PluginError::ManifestInvalidValue { line })?,
            );
        }
        "title" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_2, "title", line)?;
            let raw = args::single_quoted_argument(field)?;
            validate::validate_non_blank_text(raw, MAX_MANIFEST_NAME_SCALARS, line)?;
            accumulator.title = Some(raw.to_owned());
        }
        "icon" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_3, "icon", line)?;
            accumulator.icon = Some(args::parse_lowercase_identifier_argument(field)?);
        }
        "tag_name" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_4, "tag_name", line)?;
            accumulator.tag_name = Some(args::parse_custom_element_tag_argument(field)?);
        }
        "entry" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_12, "entry", line)?;
            accumulator.entry = Some(paths::validate_manifest_runtime_path(
                args::single_quoted_argument(field)?,
            )?);
        }
        "styles" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_13, "styles", line)?;
            accumulator.styles = Some(paths::validate_manifest_runtime_path(
                args::single_quoted_argument(field)?,
            )?);
        }
        "window_mode" | "placement" | "capabilities" | "min_width" | "min_height" | "default"
        | "order" => {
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

/// Applies Tile Window and layout fields inside a `ui_slot` block.
fn apply_ui_slot_layout_field(
    accumulator: &mut UiSlotAccumulator,
    seen_mask: &mut u16,
    field: &FieldNode,
) -> Result<(), PluginError> {
    let line = field.location().line;
    match field.name.as_str() {
        "window_mode" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_5, "window_mode", line)?;
            let raw = args::single_bare_argument(field)?;
            accumulator.window_mode = Some(
                WindowMode::from_str_name(raw).ok_or(PluginError::ManifestInvalidValue { line })?,
            );
        }
        "placement" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_6, "placement", line)?;
            let raw = args::single_bare_argument(field)?;
            accumulator.placement = Some(
                SlotPlacement::from_str_name(raw)
                    .ok_or(PluginError::ManifestInvalidValue { line })?,
            );
        }
        "capabilities" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_7, "capabilities", line)?;
            accumulator.capabilities = parse_window_capabilities(field)?;
            accumulator.has_capabilities = true;
        }
        "min_width" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_8, "min_width", line)?;
            let width = args::parse_u32_argument(field)?;
            if !(MIN_WINDOW_MIN_WIDTH..=MAX_WINDOW_MIN_WIDTH).contains(&width) {
                return Err(PluginError::ManifestInvalidValue { line });
            }
            accumulator.min_width = Some(width);
        }
        "min_height" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_9, "min_height", line)?;
            let height = args::parse_u32_argument(field)?;
            if !(MIN_WINDOW_MIN_HEIGHT..=MAX_WINDOW_MIN_HEIGHT).contains(&height) {
                return Err(PluginError::ManifestInvalidValue { line });
            }
            accumulator.min_height = Some(height);
        }
        "default" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_10, "default", line)?;
            accumulator.default = args::parse_bool_argument(field)?;
        }
        "order" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_11, "order", line)?;
            accumulator.order = args::parse_u32_argument(field)?;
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

/// Parses `1..=MAX_MANIFEST_SLOT_CAPABILITIES` unique `BareWord` [`WindowCapability`] tokens.
fn parse_window_capabilities(field: &FieldNode) -> Result<Vec<WindowCapability>, PluginError> {
    let line = field.location().line;
    if field.arguments.is_empty() {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    if field.arguments.len() > MAX_MANIFEST_SLOT_CAPABILITIES {
        return Err(PluginError::ManifestLimitExceeded {
            limit: MAX_MANIFEST_SLOT_CAPABILITIES,
        });
    }
    let mut capabilities = Vec::with_capacity(field.arguments.len());
    let mut seen_mask: u8 = 0;
    for argument in &field.arguments {
        let ArgumentToken::BareWord(raw) = argument else {
            return Err(PluginError::ManifestInvalidValue { line });
        };
        let capability = WindowCapability::from_str_name(raw)
            .ok_or(PluginError::ManifestInvalidValue { line })?;
        let bit = validate::window_capability_bit(capability);
        if (seen_mask & bit) != 0 {
            return Err(PluginError::ManifestInvalidValue { line });
        }
        seen_mask |= bit;
        capabilities.push(capability);
    }
    Ok(capabilities)
}

/// Enforces cross-field restrictions tying window/placement attributes strictly to valid regions.
fn validate_region_specific_fields(
    region: UiRegion,
    accumulator: &UiSlotAccumulator,
    line: usize,
) -> Result<(), PluginError> {
    if region != UiRegion::Window
        && (accumulator.window_mode.is_some()
            || accumulator.has_capabilities
            || accumulator.min_width.is_some()
            || accumulator.min_height.is_some())
    {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    if !matches!(region, UiRegion::Window | UiRegion::RibbonAction)
        && accumulator.placement.is_some()
    {
        return Err(PluginError::ManifestInvalidValue { line });
    }
    Ok(())
}
