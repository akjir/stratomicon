// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structural, allowlist, cross-field, and resource-bound validator for declarative `.nom` views.

use std::collections::HashSet;

use stratomicon_library::nom_base::model::{is_forbidden_nom_scalar, is_valid_bare_word};
use stratomicon_library::{
    has_unsafe_relative_path_pattern, is_valid_directive_name, is_valid_entity_id,
    is_valid_folder_name, is_valid_lowercase_identifier,
};

use crate::error::{self, PluginError};
use crate::manifest::paths;
use crate::views::types::{
    DeclarativeActionKind, DeclarativeFieldToken, DeclarativeFilterOp, DeclarativeFilterValue,
    DeclarativeSortBy, DeclarativeTokenKind, DeclarativeViewActionSpec, DeclarativeViewColumnSpec,
    DeclarativeViewFilterSpec, DeclarativeViewSortSpec, DeclarativeViewSourceSpec,
    DeclarativeViewSpec, DeclarativeViewTarget, DeclarativeViewType, MAX_VIEW_ACTIONS,
    MAX_VIEW_COLUMNS, MAX_VIEW_DESCRIPTION_SCALARS, MAX_VIEW_FILTERS, MAX_VIEW_FILTER_IN_VALUES,
    MAX_VIEW_GROUP_ORDER, MAX_VIEW_LABEL_SCALARS, MAX_VIEW_PAGE_SIZE, MAX_VIEW_PATH_BYTES,
    MAX_VIEW_SORTS, MAX_VIEW_TITLE_SCALARS, MAX_VIEW_VALUE_BYTES, VIEW_SPEC_VERSION,
};

/// Built-in metadata keys resolved directly from `EntityQueryHit` or `BlockQueryHit` without
/// querying `entity_fields` or `block_fields`.
const BUILTIN_VIEW_FIELDS: &[&str] = &[
    "directive",
    "entity_id",
    "incoming_link_count",
    "modified",
    "outgoing_link_count",
    "path",
    "plain_text",
    "title",
    "validation_status",
];

impl DeclarativeViewSpec {
    /// Validates every field, identifier, path, cross-field rule, and resource bound on this view.
    ///
    /// # Errors
    ///
    /// Returns a typed [`PluginError`] when any specification version, identifier, type, renderer,
    /// action, filter, sort, path, or bound check fails.
    pub fn validate(&self) -> Result<(), PluginError> {
        if self.view_spec != VIEW_SPEC_VERSION {
            return Err(PluginError::UnsupportedViewSpec {
                found: error::sanitize_spec_token(&self.view_spec),
                line: 1,
            });
        }
        if !is_valid_entity_id(&self.entity_id) || !is_valid_lowercase_identifier(&self.id) {
            return Err(PluginError::ViewInvalidValue { line: 1 });
        }
        validate_non_blank_text(&self.title, MAX_VIEW_TITLE_SCALARS, 1)?;
        if self.description.as_bytes().contains(&0) {
            return Err(PluginError::ViewInvalidValue { line: 1 });
        }
        if exceeds_scalar_limit(&self.description, MAX_VIEW_DESCRIPTION_SCALARS) {
            return Err(PluginError::ViewLimitExceeded {
                limit: MAX_VIEW_DESCRIPTION_SCALARS,
            });
        }
        if self
            .icon
            .as_deref()
            .is_some_and(|icon| !is_valid_lowercase_identifier(icon))
        {
            return Err(PluginError::ViewInvalidValue { line: 1 });
        }
        if self.page_size == 0 || self.page_size > MAX_VIEW_PAGE_SIZE {
            return Err(PluginError::ViewInvalidValue { line: 1 });
        }

        validate_board_grouping(self.view_type, self.group_by.as_deref(), &self.group_order)?;
        validate_source(&self.source)?;
        validate_columns(self.source.target, &self.columns)?;
        validate_actions(&self.actions)?;
        Ok(())
    }
}

/// Returns true when `field` names a built-in query hit metadata property rather than a custom
/// `.nom` entity or block field directive.
#[must_use]
pub fn is_builtin_view_field(field: &str) -> bool {
    BUILTIN_VIEW_FIELDS.contains(&field)
}

/// Returns true when `text` contains strictly more than `max_scalars` Unicode scalar values.
pub(crate) fn exceeds_scalar_limit(text: &str, max_scalars: usize) -> bool {
    text.len() > max_scalars
        && text.chars().take(max_scalars.saturating_add(1)).count() > max_scalars
}

/// Validates a non-blank text value against `max_scalars` and NUL-byte prohibition.
pub(crate) fn validate_non_blank_text(
    text: &str,
    max_scalars: usize,
    line: usize,
) -> Result<(), PluginError> {
    if text.trim().is_empty() || text.as_bytes().contains(&0) {
        return Err(PluginError::ViewInvalidValue { line });
    }
    if exceeds_scalar_limit(text, max_scalars) {
        return Err(PluginError::ViewLimitExceeded { limit: max_scalars });
    }
    Ok(())
}

/// Validates a non-empty text value against `max_scalars` and NUL-byte prohibition.
pub(crate) fn validate_non_empty_text(
    text: &str,
    max_scalars: usize,
    line: usize,
) -> Result<(), PluginError> {
    if text.is_empty() || text.as_bytes().contains(&0) {
        return Err(PluginError::ViewInvalidValue { line });
    }
    if exceeds_scalar_limit(text, max_scalars) {
        return Err(PluginError::ViewLimitExceeded { limit: max_scalars });
    }
    Ok(())
}

/// Validates a safe vault-relative folder path (no traversal, leading slash, or invalid segment).
pub(crate) fn validate_vault_folder_path(raw: &str, line: usize) -> Result<(), PluginError> {
    if raw.is_empty()
        || raw.len() > MAX_VIEW_PATH_BYTES
        || raw.trim() != raw
        || has_unsafe_relative_path_pattern(raw)
    {
        return Err(PluginError::ViewInvalidValue { line });
    }
    for segment in raw.split('/') {
        if !is_valid_folder_name(segment) {
            return Err(PluginError::ViewInvalidValue { line });
        }
    }
    Ok(())
}

/// Validates a template reference: either a 10-character Base62 Entity ID or a safe vault-relative `.nom` path.
pub(crate) fn validate_template_reference(raw: &str, line: usize) -> Result<(), PluginError> {
    if raw.is_empty() || raw.len() > MAX_VIEW_PATH_BYTES || raw.trim() != raw {
        return Err(PluginError::ViewInvalidValue { line });
    }
    if is_valid_entity_id(raw) {
        return Ok(());
    }
    if has_unsafe_relative_path_pattern(raw) || !paths::has_non_empty_extension(raw, ".nom") {
        return Err(PluginError::ViewInvalidValue { line });
    }
    for segment in raw.split('/') {
        if !is_valid_folder_name(segment) {
            return Err(PluginError::ViewInvalidValue { line });
        }
    }
    Ok(())
}

/// Returns true when `field` is either a valid `.nom` directive name or built-in metadata key.
fn is_valid_view_field_name(field: &str) -> bool {
    is_builtin_view_field(field) || is_valid_directive_name(field)
}

/// Validates a Layer 1 `NOM Base 1.0.0` token used by `set_entity_field` actions.
fn validate_action_field_token(token: &DeclarativeFieldToken) -> Result<(), PluginError> {
    if token.value.len() > MAX_VIEW_VALUE_BYTES {
        return Err(PluginError::ViewLimitExceeded {
            limit: MAX_VIEW_VALUE_BYTES,
        });
    }
    match token.kind {
        DeclarativeTokenKind::Bare => {
            if !is_valid_bare_word(&token.value) {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
        }
        DeclarativeTokenKind::Quoted => {
            if token.value.chars().any(|scalar| {
                !matches!(scalar, '\n' | '\r' | '\t') && is_forbidden_nom_scalar(scalar)
            }) {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
        }
    }
    Ok(())
}

/// Validates all declarative actions against strict allowlist field rules and count limits.
fn validate_actions(actions: &[DeclarativeViewActionSpec]) -> Result<(), PluginError> {
    if actions.len() > MAX_VIEW_ACTIONS {
        return Err(PluginError::ViewLimitExceeded {
            limit: MAX_VIEW_ACTIONS,
        });
    }
    for action in actions {
        validate_single_action(action)?;
    }
    Ok(())
}

/// Validates board-only `group_by` and `group_order` invariants.
fn validate_board_grouping(
    view_type: DeclarativeViewType,
    group_by: Option<&str>,
    group_order: &[String],
) -> Result<(), PluginError> {
    match view_type {
        DeclarativeViewType::Board => {
            let Some(field) = group_by else {
                return Err(PluginError::ViewMissingField { field: "group_by" });
            };
            if !is_valid_view_field_name(field) {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
            if group_order.len() > MAX_VIEW_GROUP_ORDER {
                return Err(PluginError::ViewLimitExceeded {
                    limit: MAX_VIEW_GROUP_ORDER,
                });
            }
            let mut seen = HashSet::with_capacity(group_order.len());
            for group_value in group_order {
                validate_non_blank_text(group_value, MAX_VIEW_LABEL_SCALARS, 1)?;
                if group_value.len() > MAX_VIEW_VALUE_BYTES || !seen.insert(group_value.as_str()) {
                    return Err(PluginError::ViewInvalidValue { line: 1 });
                }
            }
        }
        DeclarativeViewType::List | DeclarativeViewType::Table => {
            if group_by.is_some() || !group_order.is_empty() {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
        }
    }
    Ok(())
}

/// Validates declared columns for count bounds, non-emptiness, valid names, block scope, labels, and uniqueness.
fn validate_columns(
    target: DeclarativeViewTarget,
    columns: &[DeclarativeViewColumnSpec],
) -> Result<(), PluginError> {
    if columns.is_empty() {
        return Err(PluginError::ViewMissingField { field: "column" });
    }
    if columns.len() > MAX_VIEW_COLUMNS {
        return Err(PluginError::ViewLimitExceeded {
            limit: MAX_VIEW_COLUMNS,
        });
    }
    let mut seen_columns = HashSet::with_capacity(columns.len());
    for column in columns {
        if let Some(block_directive) = column.block_directive.as_deref() {
            if target != DeclarativeViewTarget::Entities
                || !is_valid_directive_name(block_directive)
                || is_builtin_view_field(&column.field)
                || !is_valid_directive_name(&column.field)
            {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
        } else if !is_valid_view_field_name(&column.field) {
            return Err(PluginError::ViewInvalidValue { line: 1 });
        }
        if !seen_columns.insert((column.block_directive.as_deref(), column.field.as_str())) {
            return Err(PluginError::ViewInvalidValue { line: 1 });
        }
        validate_non_blank_text(&column.label, MAX_VIEW_LABEL_SCALARS, 1)?;
    }
    Ok(())
}

/// Validates one declarative filter value scalar against byte length and NUL safety.
fn validate_filter_scalar(value: &DeclarativeFilterValue) -> Result<(), PluginError> {
    if let DeclarativeFilterValue::String(text) = value {
        if text.as_bytes().contains(&0) {
            return Err(PluginError::ViewInvalidValue { line: 1 });
        }
        if text.len() > MAX_VIEW_VALUE_BYTES {
            return Err(PluginError::ViewLimitExceeded {
                limit: MAX_VIEW_VALUE_BYTES,
            });
        }
    }
    Ok(())
}

/// Validates `in` filter operand bounds, scalar safety, and single scalar-category homogeneity.
fn validate_in_filter_values(values: &[DeclarativeFilterValue]) -> Result<(), PluginError> {
    if values.is_empty() {
        return Err(PluginError::ViewInvalidValue { line: 1 });
    }
    if values.len() > MAX_VIEW_FILTER_IN_VALUES {
        return Err(PluginError::ViewLimitExceeded {
            limit: MAX_VIEW_FILTER_IN_VALUES,
        });
    }
    let mut saw_bool = false;
    let mut saw_number = false;
    let mut saw_string = false;
    for item in values {
        validate_filter_scalar(item)?;
        match item {
            DeclarativeFilterValue::Bool(_) => saw_bool = true,
            DeclarativeFilterValue::Float(_) | DeclarativeFilterValue::Int(_) => saw_number = true,
            DeclarativeFilterValue::String(_) => saw_string = true,
        }
    }
    let category_count = usize::from(saw_bool) + usize::from(saw_number) + usize::from(saw_string);
    if category_count > 1 {
        return Err(PluginError::ViewInvalidValue { line: 1 });
    }
    Ok(())
}

/// Validates one declarative action against its per-kind required and forbidden attributes.
fn validate_single_action(action: &DeclarativeViewActionSpec) -> Result<(), PluginError> {
    validate_non_blank_text(&action.label, MAX_VIEW_LABEL_SCALARS, 1)?;
    match action.kind {
        DeclarativeActionKind::OpenEntity => {
            if action.entity_type.is_some()
                || action.field.is_some()
                || action.target_folder.is_some()
                || action.template.is_some()
                || action.value.is_some()
            {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
        }
        DeclarativeActionKind::CreateEntity => {
            if action.field.is_some() || action.value.is_some() {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
            if action.template.is_none() && action.entity_type.is_none() {
                return Err(PluginError::ViewMissingField {
                    field: "template|entity_type",
                });
            }
            if let Some(template) = action.template.as_deref() {
                validate_template_reference(template, 1)?;
            }
            if let Some(entity_type) = action.entity_type.as_deref() {
                if !is_valid_directive_name(entity_type) {
                    return Err(PluginError::ViewInvalidValue { line: 1 });
                }
            }
            if let Some(folder) = action.target_folder.as_deref() {
                validate_vault_folder_path(folder, 1)?;
            }
        }
        DeclarativeActionKind::SetEntityField => {
            if action.entity_type.is_some()
                || action.target_folder.is_some()
                || action.template.is_some()
            {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
            let Some(field) = action.field.as_deref() else {
                return Err(PluginError::ViewMissingField { field: "field" });
            };
            if !is_valid_directive_name(field) {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
            let Some(token) = action.value.as_ref() else {
                return Err(PluginError::ViewMissingField { field: "value" });
            };
            validate_action_field_token(token)?;
        }
    }
    Ok(())
}

/// Validates one base filter predicate inside `source`.
fn validate_single_filter(
    target: DeclarativeViewTarget,
    filter: &DeclarativeViewFilterSpec,
) -> Result<(), PluginError> {
    if !is_valid_directive_name(&filter.field) {
        return Err(PluginError::ViewInvalidValue { line: 1 });
    }
    if let Some(block_directive) = filter.block_directive.as_deref() {
        if target != DeclarativeViewTarget::Entities || !is_valid_directive_name(block_directive) {
            return Err(PluginError::ViewInvalidValue { line: 1 });
        }
    }
    match filter.op {
        DeclarativeFilterOp::Exists | DeclarativeFilterOp::Missing => {
            if filter.value.is_some() || !filter.values.is_empty() {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
        }
        DeclarativeFilterOp::In => {
            if filter.value.is_some() {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
            validate_in_filter_values(&filter.values)?;
        }
        DeclarativeFilterOp::Contains => {
            if !filter.values.is_empty() {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
            let Some(scalar) = filter.value.as_ref() else {
                return Err(PluginError::ViewMissingField { field: "value" });
            };
            validate_filter_scalar(scalar)?;
            if !matches!(scalar, DeclarativeFilterValue::String(text) if !text.is_empty()) {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
        }
        DeclarativeFilterOp::Eq
        | DeclarativeFilterOp::Gt
        | DeclarativeFilterOp::Gte
        | DeclarativeFilterOp::Lt
        | DeclarativeFilterOp::Lte
        | DeclarativeFilterOp::Neq => {
            if !filter.values.is_empty() {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
            let Some(scalar) = filter.value.as_ref() else {
                return Err(PluginError::ViewMissingField { field: "value" });
            };
            validate_filter_scalar(scalar)?;
            if matches!(scalar, DeclarativeFilterValue::Bool(_))
                && matches!(
                    filter.op,
                    DeclarativeFilterOp::Gt
                        | DeclarativeFilterOp::Gte
                        | DeclarativeFilterOp::Lt
                        | DeclarativeFilterOp::Lte
                )
            {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
        }
    }
    Ok(())
}

/// Validates one default sort clause inside `source`.
fn validate_single_sort(
    target: DeclarativeViewTarget,
    sort: &DeclarativeViewSortSpec,
) -> Result<(), PluginError> {
    match sort.by {
        DeclarativeSortBy::Field => {
            let Some(field) = sort.field.as_deref() else {
                return Err(PluginError::ViewMissingField { field: "field" });
            };
            if !is_valid_directive_name(field) {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
            if let Some(block_directive) = sort.block_directive.as_deref() {
                if target != DeclarativeViewTarget::Entities
                    || !is_valid_directive_name(block_directive)
                {
                    return Err(PluginError::ViewInvalidValue { line: 1 });
                }
            }
        }
        DeclarativeSortBy::IncomingLinkCount
        | DeclarativeSortBy::Modified
        | DeclarativeSortBy::Path
        | DeclarativeSortBy::Position
        | DeclarativeSortBy::Title => {
            if sort.field.is_some() || sort.block_directive.is_some() {
                return Err(PluginError::ViewInvalidValue { line: 1 });
            }
        }
    }
    Ok(())
}

/// Validates the declarative query `source` specification.
fn validate_source(source: &DeclarativeViewSourceSpec) -> Result<(), PluginError> {
    if let Some(entity_type) = source.entity_type.as_deref() {
        if !is_valid_directive_name(entity_type) {
            return Err(PluginError::ViewInvalidValue { line: 1 });
        }
    }
    if let Some(block_type) = source.block_type.as_deref() {
        if !is_valid_directive_name(block_type) {
            return Err(PluginError::ViewInvalidValue { line: 1 });
        }
    }
    if let Some(path_prefix) = source.path_prefix.as_deref() {
        validate_vault_folder_path(path_prefix, 1)?;
    }
    if source.filters.len() > MAX_VIEW_FILTERS {
        return Err(PluginError::ViewLimitExceeded {
            limit: MAX_VIEW_FILTERS,
        });
    }
    for filter in &source.filters {
        validate_single_filter(source.target, filter)?;
    }
    if source.sorts.len() > MAX_VIEW_SORTS {
        return Err(PluginError::ViewLimitExceeded {
            limit: MAX_VIEW_SORTS,
        });
    }
    for sort in &source.sorts {
        validate_single_sort(source.target, sort)?;
    }
    Ok(())
}
