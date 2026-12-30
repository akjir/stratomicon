// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `NOM Base 1.0.0` decoder for declarative `.nom` view definition files (`view` root entity).

use stratomicon_library::{
    is_valid_directive_name, is_valid_lowercase_identifier, parse_nom_base_str, ArgumentToken,
    BlockMember, BlockNode, FieldNode,
};

use crate::error::{self, PluginError};
use crate::views::types::{
    DeclarativeActionKind, DeclarativeFieldRenderer, DeclarativeFieldToken, DeclarativeFilterOp,
    DeclarativeFilterValue, DeclarativeFloat, DeclarativeSortBy, DeclarativeSortDirection,
    DeclarativeTokenKind, DeclarativeViewActionSpec, DeclarativeViewColumnSpec,
    DeclarativeViewFilterSpec, DeclarativeViewSortSpec, DeclarativeViewSourceSpec,
    DeclarativeViewSpec, DeclarativeViewTarget, DeclarativeViewType, DEFAULT_VIEW_ORDER,
    DEFAULT_VIEW_PAGE_SIZE, MAX_VIEW_ACTIONS, MAX_VIEW_COLUMNS, MAX_VIEW_DEPTH,
    MAX_VIEW_DESCRIPTION_SCALARS, MAX_VIEW_FILE_BYTES, MAX_VIEW_FILTERS, MAX_VIEW_FILTER_IN_VALUES,
    MAX_VIEW_GROUP_ORDER, MAX_VIEW_LABEL_SCALARS, MAX_VIEW_PAGE_SIZE, MAX_VIEW_SORTS,
    MAX_VIEW_TITLE_SCALARS, MAX_VIEW_VALUE_BYTES, VIEW_SPEC_VERSION,
};
use crate::views::validate::{
    is_builtin_view_field, validate_non_blank_text, validate_non_empty_text,
    validate_template_reference, validate_vault_folder_path,
};

/// Seen-field bitmask slots shared across declarative view decoders.
const BIT_0: u16 = 1 << 0;
const BIT_1: u16 = 1 << 1;
const BIT_2: u16 = 1 << 2;
const BIT_3: u16 = 1 << 3;
const BIT_4: u16 = 1 << 4;
const BIT_5: u16 = 1 << 5;
const BIT_6: u16 = 1 << 6;
const BIT_7: u16 = 1 << 7;
const BIT_8: u16 = 1 << 8;
const BIT_9: u16 = 1 << 9;

const _: () = assert!(BIT_9 != 0);

/// Internal accumulator populated while decoding a `NOM Base 1.0.0` `view` entity.
struct ViewBuilder {
    actions: Vec<DeclarativeViewActionSpec>,
    columns: Vec<DeclarativeViewColumnSpec>,
    description: String,
    entity_id: String,
    group_by: Option<String>,
    group_order: Vec<String>,
    icon: Option<String>,
    id: Option<String>,
    order: u32,
    page_size: u32,
    seen_fields: u16,
    source: Option<DeclarativeViewSourceSpec>,
    title: Option<String>,
    view_spec: Option<String>,
    view_type: Option<DeclarativeViewType>,
}

impl ViewBuilder {
    /// Creates an empty view builder anchored to `entity_id`.
    const fn new(entity_id: String) -> Self {
        Self {
            actions: Vec::new(),
            columns: Vec::new(),
            description: String::new(),
            entity_id,
            group_by: None,
            group_order: Vec::new(),
            icon: None,
            id: None,
            order: DEFAULT_VIEW_ORDER,
            page_size: DEFAULT_VIEW_PAGE_SIZE,
            seen_fields: 0,
            source: None,
            title: None,
            view_spec: None,
            view_type: None,
        }
    }

    /// Applies one direct Entity Field (`depth == 1`) inside `view <entity_id> <modified>`.
    fn apply_direct_field(&mut self, field: &FieldNode) -> Result<(), PluginError> {
        let line = field.location().line;
        match field.name.as_str() {
            "view_spec" => {
                mark_unique_field(&mut self.seen_fields, BIT_0, "view_spec", line)?;
                let raw = single_bare_arg(field).map_err(|_| PluginError::UnsupportedViewSpec {
                    found: field
                        .arguments
                        .first()
                        .and_then(|token| error::sanitize_spec_token(token.as_str())),
                    line,
                })?;
                if raw != VIEW_SPEC_VERSION {
                    return Err(PluginError::UnsupportedViewSpec {
                        found: error::sanitize_spec_token(raw),
                        line,
                    });
                }
                self.view_spec = Some(raw.to_owned());
            }
            "id" => {
                mark_unique_field(&mut self.seen_fields, BIT_1, "id", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_lowercase_identifier(raw) {
                    return Err(PluginError::ViewInvalidValue { line });
                }
                self.id = Some(raw.to_owned());
            }
            "title" => {
                mark_unique_field(&mut self.seen_fields, BIT_2, "title", line)?;
                let raw = single_quoted_arg(field)?;
                validate_non_blank_text(raw, MAX_VIEW_TITLE_SCALARS, line)?;
                self.title = Some(raw.to_owned());
            }
            "view_type" => {
                mark_unique_field(&mut self.seen_fields, BIT_3, "view_type", line)?;
                let raw = single_bare_arg(field)?;
                self.view_type = Some(
                    DeclarativeViewType::from_str_name(raw)
                        .ok_or(PluginError::ViewInvalidValue { line })?,
                );
            }
            "icon" => {
                mark_unique_field(&mut self.seen_fields, BIT_4, "icon", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_lowercase_identifier(raw) {
                    return Err(PluginError::ViewInvalidValue { line });
                }
                self.icon = Some(raw.to_owned());
            }
            "order" => {
                mark_unique_field(&mut self.seen_fields, BIT_5, "order", line)?;
                self.order = parse_u32_arg(field)?;
            }
            "page_size" => {
                mark_unique_field(&mut self.seen_fields, BIT_6, "page_size", line)?;
                let page_size = parse_u32_arg(field)?;
                if page_size == 0 || page_size > MAX_VIEW_PAGE_SIZE {
                    return Err(PluginError::ViewInvalidValue { line });
                }
                self.page_size = page_size;
            }
            "group_by" => {
                mark_unique_field(&mut self.seen_fields, BIT_7, "group_by", line)?;
                let raw = single_bare_arg(field)?;
                if !is_builtin_view_field(raw) && !is_valid_directive_name(raw) {
                    return Err(PluginError::ViewInvalidValue { line });
                }
                self.group_by = Some(raw.to_owned());
            }
            "group_order" => {
                mark_unique_field(&mut self.seen_fields, BIT_8, "group_order", line)?;
                self.group_order = parse_group_order_field(field)?;
            }
            "description" => {
                mark_unique_field(&mut self.seen_fields, BIT_9, "description", line)?;
                let raw = single_quoted_arg(field)?;
                validate_non_empty_text(raw, MAX_VIEW_DESCRIPTION_SCALARS, line)?;
                raw.clone_into(&mut self.description);
            }
            other => {
                return Err(PluginError::ViewUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
        Ok(())
    }

    /// Applies one Top-Level Block (`depth == 2`) inside `view`.
    fn apply_top_level_block(&mut self, block: &BlockNode) -> Result<(), PluginError> {
        let line = block.location().line;
        match block.directive.as_str() {
            "source" => {
                if self.source.is_some() {
                    return Err(PluginError::ViewDuplicateBlock {
                        directive: "source".to_owned(),
                        line,
                    });
                }
                self.source = Some(parse_source_block(block)?);
            }
            "column" => {
                if self.columns.len() >= MAX_VIEW_COLUMNS {
                    return Err(PluginError::ViewLimitExceeded {
                        limit: MAX_VIEW_COLUMNS,
                    });
                }
                self.columns.push(parse_column_block(block)?);
            }
            "action" => {
                if self.actions.len() >= MAX_VIEW_ACTIONS {
                    return Err(PluginError::ViewLimitExceeded {
                        limit: MAX_VIEW_ACTIONS,
                    });
                }
                self.actions.push(parse_action_block(block)?);
            }
            other => {
                return Err(PluginError::ViewUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
        Ok(())
    }

    /// Finalizes and validates the constructed [`DeclarativeViewSpec`].
    fn build(self, entity_line: usize) -> Result<DeclarativeViewSpec, PluginError> {
        let view_spec = self.view_spec.ok_or(PluginError::UnsupportedViewSpec {
            found: None,
            line: entity_line,
        })?;
        let id = self
            .id
            .ok_or(PluginError::ViewMissingField { field: "id" })?;
        let title = self
            .title
            .ok_or(PluginError::ViewMissingField { field: "title" })?;
        let view_type = self
            .view_type
            .ok_or(PluginError::ViewMissingField { field: "view_type" })?;
        let source = self
            .source
            .ok_or(PluginError::ViewMissingField { field: "source" })?;

        let spec = DeclarativeViewSpec {
            actions: self.actions,
            columns: self.columns,
            description: self.description,
            entity_id: self.entity_id,
            group_by: self.group_by,
            group_order: self.group_order,
            icon: self.icon,
            id,
            order: self.order,
            page_size: self.page_size,
            source,
            title,
            view_spec,
            view_type,
        };
        spec.validate()?;
        Ok(spec)
    }
}

/// Parses a `NOM Base 1.0.0` declarative view `.nom` document into a validated [`DeclarativeViewSpec`].
///
/// # Errors
///
/// Returns a typed [`PluginError`] when size limits, Layer 1 `NOM Base 1.0.0` parsing, root entity
/// framing, allowlist checks, or structural/cross-field invariants fail.
pub fn parse_declarative_view(source: &str) -> Result<DeclarativeViewSpec, PluginError> {
    if source.len() > MAX_VIEW_FILE_BYTES {
        return Err(PluginError::ViewFileTooLarge {
            length: source.len(),
            max_length: MAX_VIEW_FILE_BYTES,
        });
    }

    let file_node = parse_nom_base_str(source).map_err(PluginError::ViewNomBase)?;
    let entity = &file_node.entity;
    let entity_line = entity.location().line;
    if entity.directive != "view" {
        return Err(PluginError::ViewInvalidEntity { line: entity_line });
    }
    if !entity.attributes.is_empty() {
        return Err(PluginError::ViewInvalidValue { line: entity_line });
    }

    let mut builder = ViewBuilder::new(entity.id.clone());
    for field in &entity.fields {
        builder.apply_direct_field(field)?;
    }
    for block in &entity.blocks {
        if !block.attributes.is_empty() {
            return Err(PluginError::ViewInvalidValue {
                line: block.location().line,
            });
        }
        builder.apply_top_level_block(block)?;
    }
    builder.build(entity_line)
}

/// Extracts all direct fields from a leaf block, rejecting any nested sub-block.
fn collect_leaf_fields(block: &BlockNode) -> Result<Vec<&FieldNode>, PluginError> {
    let mut fields = Vec::with_capacity(block.children.len());
    for member in &block.children {
        match member {
            BlockMember::Field(field) => fields.push(field),
            BlockMember::SubBlock(_) => {
                return Err(PluginError::ViewMaxDepthExceeded {
                    max_depth: MAX_VIEW_DEPTH,
                });
            }
        }
    }
    Ok(fields)
}

/// Records `bit` in `seen_mask` or fails with [`PluginError::ViewDuplicateField`].
fn mark_unique_field(
    seen_mask: &mut u16,
    bit: u16,
    field_name: &'static str,
    line: usize,
) -> Result<(), PluginError> {
    if (*seen_mask & bit) != 0 {
        return Err(PluginError::ViewDuplicateField {
            field: field_name.to_owned(),
            line,
        });
    }
    *seen_mask |= bit;
    Ok(())
}

/// Decodes an `action` Top-Level Block (`open_entity`, `create_entity`, or `set_entity_field`).
fn parse_action_block(block: &BlockNode) -> Result<DeclarativeViewActionSpec, PluginError> {
    let fields = collect_leaf_fields(block)?;
    let mut seen_mask: u16 = 0;
    let mut kind: Option<DeclarativeActionKind> = None;
    let mut label: Option<String> = None;
    let mut template: Option<String> = None;
    let mut entity_type: Option<String> = None;
    let mut target_folder: Option<String> = None;
    let mut field_name: Option<String> = None;
    let mut value: Option<DeclarativeFieldToken> = None;

    for field in fields {
        let line = field.location().line;
        match field.name.as_str() {
            "kind" => {
                mark_unique_field(&mut seen_mask, BIT_0, "kind", line)?;
                let raw = single_bare_arg(field)?;
                kind = Some(
                    DeclarativeActionKind::from_str_name(raw)
                        .ok_or(PluginError::ViewInvalidValue { line })?,
                );
            }
            "label" => {
                mark_unique_field(&mut seen_mask, BIT_1, "label", line)?;
                let raw = single_quoted_arg(field)?;
                validate_non_blank_text(raw, MAX_VIEW_LABEL_SCALARS, line)?;
                label = Some(raw.to_owned());
            }
            "template" => {
                mark_unique_field(&mut seen_mask, BIT_2, "template", line)?;
                let raw = single_quoted_arg(field)?;
                validate_template_reference(raw, line)?;
                template = Some(raw.to_owned());
            }
            "entity_type" => {
                mark_unique_field(&mut seen_mask, BIT_3, "entity_type", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_directive_name(raw) {
                    return Err(PluginError::ViewInvalidValue { line });
                }
                entity_type = Some(raw.to_owned());
            }
            "target_folder" => {
                mark_unique_field(&mut seen_mask, BIT_4, "target_folder", line)?;
                let raw = single_quoted_arg(field)?;
                validate_vault_folder_path(raw, line)?;
                target_folder = Some(raw.to_owned());
            }
            "field" => {
                mark_unique_field(&mut seen_mask, BIT_5, "field", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_directive_name(raw) {
                    return Err(PluginError::ViewInvalidValue { line });
                }
                field_name = Some(raw.to_owned());
            }
            "value" => {
                mark_unique_field(&mut seen_mask, BIT_6, "value", line)?;
                value = Some(parse_action_value_token(field)?);
            }
            other => {
                return Err(PluginError::ViewUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
    }

    let resolved_kind = kind.ok_or(PluginError::ViewMissingField { field: "kind" })?;
    let resolved_label = match (resolved_kind, label) {
        (DeclarativeActionKind::OpenEntity, None) => "Open".to_owned(),
        (_, Some(explicit)) => explicit,
        (_, None) => return Err(PluginError::ViewMissingField { field: "label" }),
    };

    Ok(DeclarativeViewActionSpec {
        entity_type,
        field: field_name,
        kind: resolved_kind,
        label: resolved_label,
        target_folder,
        template,
        value,
    })
}

/// Parses a single `BareWord` or `QuotedString` into a Layer 1 [`DeclarativeFieldToken`].
fn parse_action_value_token(field: &FieldNode) -> Result<DeclarativeFieldToken, PluginError> {
    let line = field.location().line;
    if field.arguments.len() != 1 {
        return Err(PluginError::ViewInvalidValue { line });
    }
    let (kind, raw) = match &field.arguments[0] {
        ArgumentToken::BareWord(text) => (DeclarativeTokenKind::Bare, text.as_str()),
        ArgumentToken::QuotedString(text) => (DeclarativeTokenKind::Quoted, text.as_str()),
    };
    if raw.as_bytes().contains(&0) {
        return Err(PluginError::ViewInvalidValue { line });
    }
    if raw.len() > MAX_VIEW_VALUE_BYTES {
        return Err(PluginError::ViewLimitExceeded {
            limit: MAX_VIEW_VALUE_BYTES,
        });
    }
    Ok(DeclarativeFieldToken {
        kind,
        value: raw.to_owned(),
    })
}

/// Parses a single `BareWord` boolean argument (`true` or `false`).
fn parse_bool_arg(field: &FieldNode) -> Result<bool, PluginError> {
    let line = field.location().line;
    match single_bare_arg(field)? {
        "true" => Ok(true),
        "false" => Ok(false),
        _ => Err(PluginError::ViewInvalidValue { line }),
    }
}

/// Decodes a `column` Top-Level Block inside `view`.
fn parse_column_block(block: &BlockNode) -> Result<DeclarativeViewColumnSpec, PluginError> {
    let fields = collect_leaf_fields(block)?;
    let mut seen_mask: u16 = 0;
    let mut block_directive: Option<String> = None;
    let mut field_name: Option<String> = None;
    let mut label: Option<String> = None;
    let mut renderer: Option<DeclarativeFieldRenderer> = None;
    let mut sortable = true;

    for field in fields {
        let line = field.location().line;
        match field.name.as_str() {
            "field" => {
                mark_unique_field(&mut seen_mask, BIT_0, "field", line)?;
                let raw = single_bare_arg(field)?;
                if !is_builtin_view_field(raw) && !is_valid_directive_name(raw) {
                    return Err(PluginError::ViewInvalidValue { line });
                }
                field_name = Some(raw.to_owned());
            }
            "label" => {
                mark_unique_field(&mut seen_mask, BIT_1, "label", line)?;
                let raw = single_quoted_arg(field)?;
                validate_non_blank_text(raw, MAX_VIEW_LABEL_SCALARS, line)?;
                label = Some(raw.to_owned());
            }
            "renderer" => {
                mark_unique_field(&mut seen_mask, BIT_2, "renderer", line)?;
                let raw = single_bare_arg(field)?;
                renderer = Some(
                    DeclarativeFieldRenderer::from_str_name(raw)
                        .ok_or(PluginError::ViewInvalidValue { line })?,
                );
            }
            "sortable" => {
                mark_unique_field(&mut seen_mask, BIT_3, "sortable", line)?;
                sortable = parse_bool_arg(field)?;
            }
            "block_directive" => {
                mark_unique_field(&mut seen_mask, BIT_4, "block_directive", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_directive_name(raw) {
                    return Err(PluginError::ViewInvalidValue { line });
                }
                block_directive = Some(raw.to_owned());
            }
            other => {
                return Err(PluginError::ViewUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
    }

    Ok(DeclarativeViewColumnSpec {
        block_directive,
        field: field_name.ok_or(PluginError::ViewMissingField { field: "field" })?,
        label: label.ok_or(PluginError::ViewMissingField { field: "label" })?,
        renderer: renderer.ok_or(PluginError::ViewMissingField { field: "renderer" })?,
        sortable,
    })
}

/// Decodes a `filter` Nested Sub-Block (`depth == 3`) inside `source`.
fn parse_filter_sub_block(block: &BlockNode) -> Result<DeclarativeViewFilterSpec, PluginError> {
    let fields = collect_leaf_fields(block)?;
    let mut seen_mask: u16 = 0;
    let mut field_name: Option<String> = None;
    let mut op: Option<DeclarativeFilterOp> = None;
    let mut value: Option<DeclarativeFilterValue> = None;
    let mut values: Vec<DeclarativeFilterValue> = Vec::new();
    let mut block_directive: Option<String> = None;
    let mut case_sensitive = false;

    for field in fields {
        let line = field.location().line;
        match field.name.as_str() {
            "field" => {
                mark_unique_field(&mut seen_mask, BIT_0, "field", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_directive_name(raw) {
                    return Err(PluginError::ViewInvalidValue { line });
                }
                field_name = Some(raw.to_owned());
            }
            "op" => {
                mark_unique_field(&mut seen_mask, BIT_1, "op", line)?;
                let raw = single_bare_arg(field)?;
                op = Some(
                    DeclarativeFilterOp::from_str_name(raw)
                        .ok_or(PluginError::ViewInvalidValue { line })?,
                );
            }
            "value" => {
                mark_unique_field(&mut seen_mask, BIT_2, "value", line)?;
                if field.arguments.len() != 1 {
                    return Err(PluginError::ViewInvalidValue { line });
                }
                value = Some(parse_filter_scalar_token(&field.arguments[0], line)?);
            }
            "values" => {
                mark_unique_field(&mut seen_mask, BIT_3, "values", line)?;
                if field.arguments.len() > MAX_VIEW_FILTER_IN_VALUES {
                    return Err(PluginError::ViewLimitExceeded {
                        limit: MAX_VIEW_FILTER_IN_VALUES,
                    });
                }
                let mut parsed = Vec::with_capacity(field.arguments.len());
                for token in &field.arguments {
                    parsed.push(parse_filter_scalar_token(token, line)?);
                }
                values = parsed;
            }
            "block_directive" => {
                mark_unique_field(&mut seen_mask, BIT_4, "block_directive", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_directive_name(raw) {
                    return Err(PluginError::ViewInvalidValue { line });
                }
                block_directive = Some(raw.to_owned());
            }
            "case_sensitive" => {
                mark_unique_field(&mut seen_mask, BIT_5, "case_sensitive", line)?;
                case_sensitive = parse_bool_arg(field)?;
            }
            other => {
                return Err(PluginError::ViewUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
    }

    Ok(DeclarativeViewFilterSpec {
        block_directive,
        case_sensitive,
        field: field_name.ok_or(PluginError::ViewMissingField { field: "field" })?,
        op: op.ok_or(PluginError::ViewMissingField { field: "op" })?,
        value,
        values,
    })
}

/// Converts one `NOM Base 1.0.0` argument token into a typed [`DeclarativeFilterValue`].
fn parse_filter_scalar_token(
    token: &ArgumentToken,
    line: usize,
) -> Result<DeclarativeFilterValue, PluginError> {
    match token {
        ArgumentToken::QuotedString(text) => {
            if text.as_bytes().contains(&0) {
                return Err(PluginError::ViewInvalidValue { line });
            }
            if text.len() > MAX_VIEW_VALUE_BYTES {
                return Err(PluginError::ViewLimitExceeded {
                    limit: MAX_VIEW_VALUE_BYTES,
                });
            }
            Ok(DeclarativeFilterValue::String(text.clone()))
        }
        ArgumentToken::BareWord(raw) => {
            if raw.len() > MAX_VIEW_VALUE_BYTES {
                return Err(PluginError::ViewLimitExceeded {
                    limit: MAX_VIEW_VALUE_BYTES,
                });
            }
            if raw == "true" {
                return Ok(DeclarativeFilterValue::Bool(true));
            }
            if raw == "false" {
                return Ok(DeclarativeFilterValue::Bool(false));
            }
            if let Ok(integer) = raw.parse::<i64>() {
                return Ok(DeclarativeFilterValue::Int(integer));
            }
            if let Ok(float) = raw.parse::<f64>() {
                if let Some(finite) = DeclarativeFloat::new(float) {
                    return Ok(DeclarativeFilterValue::Float(finite));
                }
            }
            Ok(DeclarativeFilterValue::String(raw.clone()))
        }
    }
}

/// Parses `view.group_order` multi-argument tokens (`BareWord` or `QuotedString`).
fn parse_group_order_field(field: &FieldNode) -> Result<Vec<String>, PluginError> {
    let line = field.location().line;
    if field.arguments.len() > MAX_VIEW_GROUP_ORDER {
        return Err(PluginError::ViewLimitExceeded {
            limit: MAX_VIEW_GROUP_ORDER,
        });
    }
    let mut parsed = Vec::with_capacity(field.arguments.len());
    for token in &field.arguments {
        let raw = match token {
            ArgumentToken::BareWord(value) | ArgumentToken::QuotedString(value) => value.as_str(),
        };
        validate_non_blank_text(raw, MAX_VIEW_LABEL_SCALARS, line)?;
        parsed.push(raw.to_owned());
    }
    Ok(parsed)
}

/// Decodes a `sort` Nested Sub-Block (`depth == 3`) inside `source`.
fn parse_sort_sub_block(block: &BlockNode) -> Result<DeclarativeViewSortSpec, PluginError> {
    let fields = collect_leaf_fields(block)?;
    let mut seen_mask: u16 = 0;
    let mut by: Option<DeclarativeSortBy> = None;
    let mut field_name: Option<String> = None;
    let mut block_directive: Option<String> = None;
    let mut direction = DeclarativeSortDirection::Asc;

    for field in fields {
        let line = field.location().line;
        match field.name.as_str() {
            "by" => {
                mark_unique_field(&mut seen_mask, BIT_0, "by", line)?;
                let raw = single_bare_arg(field)?;
                by = Some(
                    DeclarativeSortBy::from_str_name(raw)
                        .ok_or(PluginError::ViewInvalidValue { line })?,
                );
            }
            "field" => {
                mark_unique_field(&mut seen_mask, BIT_1, "field", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_directive_name(raw) {
                    return Err(PluginError::ViewInvalidValue { line });
                }
                field_name = Some(raw.to_owned());
            }
            "block_directive" => {
                mark_unique_field(&mut seen_mask, BIT_2, "block_directive", line)?;
                let raw = single_bare_arg(field)?;
                if !is_valid_directive_name(raw) {
                    return Err(PluginError::ViewInvalidValue { line });
                }
                block_directive = Some(raw.to_owned());
            }
            "direction" => {
                mark_unique_field(&mut seen_mask, BIT_3, "direction", line)?;
                let raw = single_bare_arg(field)?;
                direction = DeclarativeSortDirection::from_str_name(raw)
                    .ok_or(PluginError::ViewInvalidValue { line })?;
            }
            other => {
                return Err(PluginError::ViewUnexpectedDirective {
                    directive: other.to_owned(),
                    line,
                });
            }
        }
    }

    Ok(DeclarativeViewSortSpec {
        block_directive,
        by: by.ok_or(PluginError::ViewMissingField { field: "by" })?,
        direction,
        field: field_name,
    })
}

/// Decodes the required `source` Top-Level Block (`depth == 2`) with nested `filter` and `sort` sub-blocks.
fn parse_source_block(block: &BlockNode) -> Result<DeclarativeViewSourceSpec, PluginError> {
    let mut seen_mask: u16 = 0;
    let mut target = DeclarativeViewTarget::Entities;
    let mut entity_type: Option<String> = None;
    let mut block_type: Option<String> = None;
    let mut path_prefix: Option<String> = None;
    let mut filters = Vec::new();
    let mut sorts = Vec::new();

    for member in &block.children {
        match member {
            BlockMember::Field(field) => {
                let line = field.location().line;
                match field.name.as_str() {
                    "target" => {
                        mark_unique_field(&mut seen_mask, BIT_0, "target", line)?;
                        let raw = single_bare_arg(field)?;
                        target = DeclarativeViewTarget::from_str_name(raw)
                            .ok_or(PluginError::ViewInvalidValue { line })?;
                    }
                    "entity_type" => {
                        mark_unique_field(&mut seen_mask, BIT_1, "entity_type", line)?;
                        let raw = single_bare_arg(field)?;
                        if !is_valid_directive_name(raw) {
                            return Err(PluginError::ViewInvalidValue { line });
                        }
                        entity_type = Some(raw.to_owned());
                    }
                    "block_type" => {
                        mark_unique_field(&mut seen_mask, BIT_2, "block_type", line)?;
                        let raw = single_bare_arg(field)?;
                        if !is_valid_directive_name(raw) {
                            return Err(PluginError::ViewInvalidValue { line });
                        }
                        block_type = Some(raw.to_owned());
                    }
                    "path_prefix" => {
                        mark_unique_field(&mut seen_mask, BIT_3, "path_prefix", line)?;
                        let raw = single_quoted_arg(field)?;
                        validate_vault_folder_path(raw, line)?;
                        path_prefix = Some(raw.to_owned());
                    }
                    other => {
                        return Err(PluginError::ViewUnexpectedDirective {
                            directive: other.to_owned(),
                            line,
                        });
                    }
                }
            }
            BlockMember::SubBlock(sub_block) => {
                let line = sub_block.location().line;
                match sub_block.directive.as_str() {
                    "filter" => {
                        if filters.len() >= MAX_VIEW_FILTERS {
                            return Err(PluginError::ViewLimitExceeded {
                                limit: MAX_VIEW_FILTERS,
                            });
                        }
                        filters.push(parse_filter_sub_block(sub_block)?);
                    }
                    "sort" => {
                        if sorts.len() >= MAX_VIEW_SORTS {
                            return Err(PluginError::ViewLimitExceeded {
                                limit: MAX_VIEW_SORTS,
                            });
                        }
                        sorts.push(parse_sort_sub_block(sub_block)?);
                    }
                    other => {
                        return Err(PluginError::ViewUnexpectedDirective {
                            directive: other.to_owned(),
                            line,
                        });
                    }
                }
            }
        }
    }

    Ok(DeclarativeViewSourceSpec {
        block_type,
        entity_type,
        filters,
        path_prefix,
        sorts,
        target,
    })
}

/// Parses a single `BareWord` non-negative `u32` integer argument (rejecting leading zeros).
fn parse_u32_arg(field: &FieldNode) -> Result<u32, PluginError> {
    let line = field.location().line;
    let raw = single_bare_arg(field)?;
    if raw.len() > 1 && raw.starts_with('0') {
        return Err(PluginError::ViewInvalidValue { line });
    }
    if !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(PluginError::ViewInvalidValue { line });
    }
    raw.parse::<u32>()
        .map_err(|_| PluginError::ViewInvalidValue { line })
}

/// Extracts a single `BareWord` argument from `field`.
fn single_bare_arg(field: &FieldNode) -> Result<&str, PluginError> {
    let line = field.location().line;
    if field.arguments.len() != 1 {
        return Err(PluginError::ViewInvalidValue { line });
    }
    match &field.arguments[0] {
        ArgumentToken::BareWord(raw) => Ok(raw.as_str()),
        ArgumentToken::QuotedString(_) => Err(PluginError::ViewInvalidValue { line }),
    }
}

/// Extracts a single `QuotedString` argument from `field`.
fn single_quoted_arg(field: &FieldNode) -> Result<&str, PluginError> {
    let line = field.location().line;
    if field.arguments.len() != 1 {
        return Err(PluginError::ViewInvalidValue { line });
    }
    match &field.arguments[0] {
        ArgumentToken::QuotedString(raw) => Ok(raw.as_str()),
        ArgumentToken::BareWord(_) => Err(PluginError::ViewInvalidValue { line }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn declarative_view_parser_rejects_entity_and_block_header_attributes() {
        let entity_attr = concat!(
            "NOM 1.0.0\n\n",
            "view 8vIeWaTtR1 2026-12-27T00:00:00Z fixed=all {\n",
            "    view_spec 0.1.0\n",
            "    id items\n",
            "    title \"Items\"\n",
            "    view_type table\n",
            "}\n",
        );
        assert!(matches!(
            parse_declarative_view(entity_attr),
            Err(PluginError::ViewInvalidValue { line: 3 })
        ));

        let block_attr = concat!(
            "NOM 1.0.0\n\n",
            "view 8vIeWaTtR2 2026-12-27T00:00:00Z {\n",
            "    view_spec 0.1.0\n",
            "    id items\n",
            "    title \"Items\"\n",
            "    view_type table\n",
            "    source s1 2026-12-27T00:00:00Z fixed=top {\n",
            "        entity_type document\n",
            "    }\n",
            "}\n",
        );
        assert!(matches!(
            parse_declarative_view(block_attr),
            Err(PluginError::ViewInvalidValue { line: 8 })
        ));
    }
}
