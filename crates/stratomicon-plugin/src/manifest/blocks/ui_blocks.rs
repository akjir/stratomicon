// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Decoders for `ui` and `ui_slot` Top-Level Blocks inside `plugin.nom`.

use stratomicon_library::{BlockNode, FieldNode};

use crate::error::PluginError;
use crate::manifest::blocks::args::{
    self, SEEN_BIT_0, SEEN_BIT_1, SEEN_BIT_2, SEEN_BIT_3, SEEN_BIT_4, SEEN_BIT_5, SEEN_BIT_6,
    SEEN_BIT_7, SEEN_BIT_8,
};
use crate::manifest::paths;
use crate::manifest::types::{
    UiRegion, UiSlotAlignment, UiSlotSpec, UiSpec, DEFAULT_UI_SLOT_ORDER, MAX_MANIFEST_NAME_SCALARS,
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

/// Parses a `ui` Top-Level Block (`STRAT-PLUGIN-005`).
pub(crate) fn parse_ui_block(block: &BlockNode) -> Result<UiSpec, PluginError> {
    let fields = args::collect_block_fields(block)?;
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
    let fields = args::collect_block_fields(block)?;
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
            args::mark_unique_field(seen_mask, SEEN_BIT_5, "tabs", line)?;
            accumulator.tabs = args::parse_bool_argument(field)?;
        }
        "default" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_6, "default", line)?;
            accumulator.default = args::parse_bool_argument(field)?;
        }
        "order" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_7, "order", line)?;
            accumulator.order = args::parse_u32_argument(field)?;
        }
        "align" => {
            args::mark_unique_field(seen_mask, SEEN_BIT_8, "align", line)?;
            let raw = args::single_bare_argument(field)?;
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
