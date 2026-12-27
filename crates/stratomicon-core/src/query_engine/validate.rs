// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Strict upfront validation and resource-bound enforcement for [`VaultQuery`].

use std::collections::BTreeSet;

use stratomicon_library::{
    is_valid_directive_name, is_valid_entity_id, is_valid_nom_date, NomUtcTimestamp,
};

use crate::error::CoreError;
use crate::runtime::RelativeFolderPath;

use super::model::{
    BlockFieldProjection, FieldFilterOp, QueryComparisonOp, QueryFilter, QuerySort, QuerySortBy,
    QuerySortDirection, QueryTarget, QueryValue, VaultQuery, DEFAULT_QUERY_LIMIT,
    MAX_QUERY_FILTER_DEPTH, MAX_QUERY_IN_VALUES, MAX_QUERY_LIMIT, MAX_QUERY_OFFSET,
    MAX_QUERY_PREDICATES, MAX_QUERY_SELECT_BLOCK_DIRECTIVES, MAX_QUERY_SELECT_FIELDS,
    MAX_QUERY_SORT_TERMS, MAX_QUERY_VALUE_BYTES,
};

/// Maximum positional argument slot index allowed in field queries (`STRAT-RULESET-006`).
const MAX_QUERY_ARG_INDEX: usize = 63;

/// Validated, merged Top-Level Block field projection entry ready for batched `SQLite` hydration.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ValidatedBlockFieldProjection {
    pub(crate) block_directive: String,
    pub(crate) fields: Option<Vec<String>>,
}

/// Validated, normalized query ready for deterministic `SQLite` compilation.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ValidatedQuery {
    pub(crate) filter: Option<ValidatedFilter>,
    pub(crate) limit: usize,
    pub(crate) offset: usize,
    pub(crate) select_block_fields: Vec<ValidatedBlockFieldProjection>,
    pub(crate) select_fields: Option<Vec<String>>,
    pub(crate) sort: Vec<ValidatedSort>,
    pub(crate) target: QueryTarget,
}

/// Validated, normalized boolean filter node.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ValidatedFilter {
    And(Vec<Self>),
    BlockType(String),
    EntityId(String),
    EntityType(String),
    Field(ValidatedFieldFilter),
    HasValidationErrors(bool),
    IncomingLinkCount { op: QueryComparisonOp, value: i64 },
    LinkedFrom(String),
    LinksTo(String),
    MissingRequiredFields(bool),
    ModifiedBefore(String),
    ModifiedSince(String),
    Not(Box<Self>),
    Or(Vec<Self>),
    OutgoingLinkCount { op: QueryComparisonOp, value: i64 },
    PathPrefix(String),
}

/// Validated field comparison predicate.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ValidatedFieldFilter {
    pub(crate) arg_index: Option<i64>,
    pub(crate) block_directive: Option<String>,
    pub(crate) case_sensitive: Option<bool>,
    pub(crate) field: String,
    pub(crate) op: FieldFilterOp,
    pub(crate) value: Option<QueryValue>,
    pub(crate) values: Option<Vec<QueryValue>>,
}

/// Validated deterministic sort clause.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ValidatedSort {
    pub(crate) block_directive: Option<String>,
    pub(crate) by: QuerySortBy,
    pub(crate) direction: QuerySortDirection,
    pub(crate) field: Option<String>,
}

/// Validates every structural invariant, identifier, timestamp, and resource bound on `query`.
///
/// # Errors
///
/// Returns [`CoreError::InvalidQuery`] whenever any limit, identifier, value, or target rule fails.
pub(crate) fn validate_query(query: &VaultQuery) -> Result<ValidatedQuery, CoreError> {
    let limit = validate_limit(query.pagination.limit)?;
    let offset = validate_offset(query.pagination.cursor.as_deref(), query.pagination.offset)?;
    let select_block_fields =
        validate_select_block_fields(query.target, query.select_block_fields.as_deref())?;
    let select_fields = validate_select_fields(query.select_fields.as_deref())?;
    let sort = validate_sorts(query.target, &query.sort)?;
    let mut predicate_count: usize = 0;
    let filter = match query.filter.as_ref() {
        Some(root) => Some(validate_filter_node(
            query.target,
            root,
            1,
            &mut predicate_count,
        )?),
        None => None,
    };

    Ok(ValidatedQuery {
        filter,
        limit,
        offset,
        select_block_fields,
        select_fields,
        sort,
        target: query.target,
    })
}

/// Constructs a typed [`CoreError::InvalidQuery`] with a concise sanitized diagnostic detail.
pub(super) fn invalid_query(detail: impl Into<String>) -> CoreError {
    CoreError::InvalidQuery {
        detail: detail.into(),
    }
}

/// Normalizes a strict `NOM-TYPE-001` UTC timestamp or `YYYY-MM-DD` date into a 20-byte UTC timestamp.
fn normalize_timestamp_bound(raw: &str, label: &str) -> Result<String, CoreError> {
    let trimmed = raw.trim();
    if let Some(parsed) = NomUtcTimestamp::parse_strict(trimmed) {
        return Ok(parsed.to_string());
    }
    if is_valid_nom_date(trimmed) {
        return Ok(format!("{trimmed}T00:00:00Z"));
    }
    Err(invalid_query(format!(
        "{label} must be a valid UTC timestamp (YYYY-MM-DDTHH:MM:SSZ) or YYYY-MM-DD date."
    )))
}

/// Validates a directive or field identifier against strict `NOM-LEX-003` grammar.
fn validate_directive_ident(raw: &str, label: &str) -> Result<String, CoreError> {
    if !is_valid_directive_name(raw) {
        return Err(invalid_query(format!(
            "{label} must be a valid lowercase NOM identifier."
        )));
    }
    Ok(raw.to_owned())
}

/// Validates a 10-character Base62 entity identifier.
fn validate_entity_id_field(raw: &str, label: &str) -> Result<String, CoreError> {
    if !is_valid_entity_id(raw) {
        return Err(invalid_query(format!(
            "{label} must be a valid 10-character Base62 entity ID."
        )));
    }
    Ok(raw.to_owned())
}

/// Borrowed unvalidated inputs extracted from [`QueryFilter::Field`].
#[derive(Clone, Copy)]
struct RawFieldFilter<'a> {
    arg_index: Option<usize>,
    block_directive: Option<&'a str>,
    case_sensitive: Option<bool>,
    field: &'a str,
    op: FieldFilterOp,
    value: Option<&'a QueryValue>,
    values: Option<&'a [QueryValue]>,
}

/// Validates a single [`QueryFilter::Field`] leaf predicate.
fn validate_field_filter(
    target: QueryTarget,
    raw: RawFieldFilter<'_>,
) -> Result<ValidatedFieldFilter, CoreError> {
    let RawFieldFilter {
        arg_index,
        block_directive,
        case_sensitive,
        field,
        op,
        value,
        values,
    } = raw;
    let validated_field = validate_directive_ident(field, "Field name")?;
    let validated_arg_index = match arg_index {
        Some(index) if index > MAX_QUERY_ARG_INDEX => {
            return Err(invalid_query(format!(
                "Field arg_index exceeds maximum allowed slot ({MAX_QUERY_ARG_INDEX})."
            )));
        }
        Some(index) => Some(i64::try_from(index).map_err(|_| invalid_query("Invalid arg_index."))?),
        None => None,
    };
    let validated_block_directive = match block_directive {
        Some(_) if target != QueryTarget::Entities => {
            return Err(invalid_query(
                "Field block_directive scope is only supported for entities queries.",
            ));
        }
        Some(directive) => Some(validate_directive_ident(directive, "Block directive")?),
        None => None,
    };

    match op {
        FieldFilterOp::Exists | FieldFilterOp::Missing => {
            if value.is_some() || values.is_some() {
                return Err(invalid_query(format!(
                    "Field operator `{}` must not specify value or values.",
                    op.as_str()
                )));
            }
            Ok(ValidatedFieldFilter {
                arg_index: validated_arg_index,
                block_directive: validated_block_directive,
                case_sensitive,
                field: validated_field,
                op,
                value: None,
                values: None,
            })
        }
        FieldFilterOp::In => {
            if value.is_some() {
                return Err(invalid_query(
                    "Field operator `in` must provide `values` rather than `value`.",
                ));
            }
            let Some(list) = values else {
                return Err(invalid_query(
                    "Field operator `in` requires a non-empty `values` list.",
                ));
            };
            if list.is_empty() {
                return Err(invalid_query(
                    "Field operator `in` requires at least one value.",
                ));
            }
            if list.len() > MAX_QUERY_IN_VALUES {
                return Err(invalid_query(format!(
                    "Field operator `in` exceeds maximum list length ({MAX_QUERY_IN_VALUES})."
                )));
            }
            validate_in_values_homogeneous(list)?;
            let mut unique_values: Vec<QueryValue> = Vec::with_capacity(list.len());
            for item in list {
                if !unique_values.contains(item) {
                    unique_values.push(item.clone());
                }
            }
            if unique_values.len() == 1 {
                return Ok(ValidatedFieldFilter {
                    arg_index: validated_arg_index,
                    block_directive: validated_block_directive,
                    case_sensitive,
                    field: validated_field,
                    op: FieldFilterOp::Eq,
                    value: unique_values.pop(),
                    values: None,
                });
            }
            Ok(ValidatedFieldFilter {
                arg_index: validated_arg_index,
                block_directive: validated_block_directive,
                case_sensitive,
                field: validated_field,
                op,
                value: None,
                values: Some(unique_values),
            })
        }
        FieldFilterOp::Contains => {
            if values.is_some() {
                return Err(invalid_query(
                    "Field operator `contains` must provide `value` rather than `values`.",
                ));
            }
            let Some(scalar) = value else {
                return Err(invalid_query(
                    "Field operator `contains` requires a string `value`.",
                ));
            };
            validate_scalar_value(scalar)?;
            match scalar {
                QueryValue::String(text) if !text.is_empty() => Ok(ValidatedFieldFilter {
                    arg_index: validated_arg_index,
                    block_directive: validated_block_directive,
                    case_sensitive,
                    field: validated_field,
                    op,
                    value: Some(scalar.clone()),
                    values: None,
                }),
                QueryValue::String(_) => Err(invalid_query(
                    "Field operator `contains` requires a non-empty string value.",
                )),
                _ => Err(invalid_query(
                    "Field operator `contains` requires a string value.",
                )),
            }
        }
        FieldFilterOp::Eq
        | FieldFilterOp::Neq
        | FieldFilterOp::Gt
        | FieldFilterOp::Gte
        | FieldFilterOp::Lt
        | FieldFilterOp::Lte => {
            if values.is_some() {
                return Err(invalid_query(format!(
                    "Field operator `{}` must provide `value` rather than `values`.",
                    op.as_str()
                )));
            }
            let Some(scalar) = value else {
                return Err(invalid_query(format!(
                    "Field operator `{}` requires a scalar `value`.",
                    op.as_str()
                )));
            };
            validate_scalar_value(scalar)?;
            if matches!(scalar, QueryValue::Bool(_))
                && matches!(
                    op,
                    FieldFilterOp::Gt | FieldFilterOp::Gte | FieldFilterOp::Lt | FieldFilterOp::Lte
                )
            {
                return Err(invalid_query(format!(
                    "Field operator `{}` is not valid for boolean values.",
                    op.as_str()
                )));
            }
            Ok(ValidatedFieldFilter {
                arg_index: validated_arg_index,
                block_directive: validated_block_directive,
                case_sensitive,
                field: validated_field,
                op,
                value: Some(scalar.clone()),
                values: None,
            })
        }
    }
}

/// Recursively validates a [`QueryFilter`] tree while enforcing depth and predicate-count bounds.
fn validate_filter_node(
    target: QueryTarget,
    filter: &QueryFilter,
    depth: usize,
    predicate_count: &mut usize,
) -> Result<ValidatedFilter, CoreError> {
    if depth > MAX_QUERY_FILTER_DEPTH {
        return Err(invalid_query(format!(
            "Query filter nesting depth exceeds maximum allowed limit ({MAX_QUERY_FILTER_DEPTH})."
        )));
    }
    *predicate_count = predicate_count.saturating_add(1);
    if *predicate_count > MAX_QUERY_PREDICATES {
        return Err(invalid_query(format!(
            "Query filter exceeds maximum allowed predicate count ({MAX_QUERY_PREDICATES})."
        )));
    }

    match filter {
        QueryFilter::And { filters } => {
            if filters.is_empty() {
                return Err(invalid_query(
                    "Logical `and` filter requires at least one child filter.",
                ));
            }
            let mut validated = Vec::with_capacity(filters.len());
            for child in filters {
                let normalized = validate_filter_node(target, child, depth + 1, predicate_count)?;
                if let ValidatedFilter::And(nested) = normalized {
                    validated.extend(nested);
                } else {
                    validated.push(normalized);
                }
            }
            if validated.len() == 1 {
                if let Some(single) = validated.pop() {
                    return Ok(single);
                }
            }
            Ok(ValidatedFilter::And(validated))
        }
        QueryFilter::Or { filters } => {
            if filters.is_empty() {
                return Err(invalid_query(
                    "Logical `or` filter requires at least one child filter.",
                ));
            }
            let mut validated = Vec::with_capacity(filters.len());
            for child in filters {
                let normalized = validate_filter_node(target, child, depth + 1, predicate_count)?;
                if let ValidatedFilter::Or(nested) = normalized {
                    validated.extend(nested);
                } else {
                    validated.push(normalized);
                }
            }
            if validated.len() == 1 {
                if let Some(single) = validated.pop() {
                    return Ok(single);
                }
            }
            Ok(ValidatedFilter::Or(validated))
        }
        QueryFilter::Not { filter: child } => {
            let normalized = validate_filter_node(target, child, depth + 1, predicate_count)?;
            if let ValidatedFilter::Not(double_negated) = normalized {
                return Ok(*double_negated);
            }
            Ok(ValidatedFilter::Not(Box::new(normalized)))
        }
        QueryFilter::EntityType { directive } => Ok(ValidatedFilter::EntityType(
            validate_directive_ident(directive, "Entity directive")?,
        )),
        QueryFilter::BlockType { directive } => Ok(ValidatedFilter::BlockType(
            validate_directive_ident(directive, "Block directive")?,
        )),
        QueryFilter::PathPrefix { prefix } => {
            let normalized = RelativeFolderPath::parse(prefix).map_err(|_| {
                invalid_query("Path prefix must be a safe vault-relative folder path.")
            })?;
            Ok(ValidatedFilter::PathPrefix(normalized.as_str().to_owned()))
        }
        QueryFilter::EntityId { entity_id } => Ok(ValidatedFilter::EntityId(
            validate_entity_id_field(entity_id, "Entity ID")?,
        )),
        QueryFilter::Field {
            arg_index,
            block_directive,
            case_sensitive,
            field,
            op,
            value,
            values,
        } => Ok(ValidatedFilter::Field(validate_field_filter(
            target,
            RawFieldFilter {
                arg_index: *arg_index,
                block_directive: block_directive.as_deref(),
                case_sensitive: *case_sensitive,
                field,
                op: *op,
                value: value.as_ref(),
                values: values.as_deref(),
            },
        )?)),
        QueryFilter::ModifiedSince { timestamp } => Ok(ValidatedFilter::ModifiedSince(
            normalize_timestamp_bound(timestamp, "modified_since")?,
        )),
        QueryFilter::ModifiedBefore { timestamp } => Ok(ValidatedFilter::ModifiedBefore(
            normalize_timestamp_bound(timestamp, "modified_before")?,
        )),
        QueryFilter::LinksTo { target_entity_id } => Ok(ValidatedFilter::LinksTo(
            validate_entity_id_field(target_entity_id, "links_to target entity ID")?,
        )),
        QueryFilter::LinkedFrom { source_entity_id } => Ok(ValidatedFilter::LinkedFrom(
            validate_entity_id_field(source_entity_id, "linked_from source entity ID")?,
        )),
        QueryFilter::IncomingLinkCount { op, value } => {
            let count_i64 = validate_link_count(*value)?;
            Ok(ValidatedFilter::IncomingLinkCount {
                op: *op,
                value: count_i64,
            })
        }
        QueryFilter::OutgoingLinkCount { op, value } => {
            let count_i64 = validate_link_count(*value)?;
            Ok(ValidatedFilter::OutgoingLinkCount {
                op: *op,
                value: count_i64,
            })
        }
        QueryFilter::HasValidationErrors { value } => {
            Ok(ValidatedFilter::HasValidationErrors(*value))
        }
        QueryFilter::MissingRequiredFields { value } => {
            Ok(ValidatedFilter::MissingRequiredFields(*value))
        }
    }
}

/// Validates that all values inside a `FieldFilterOp::In` list share one compatible scalar category.
fn validate_in_values_homogeneous(values: &[QueryValue]) -> Result<(), CoreError> {
    let mut saw_bool = false;
    let mut saw_number = false;
    let mut saw_string = false;
    for item in values {
        validate_scalar_value(item)?;
        match item {
            QueryValue::Bool(_) => saw_bool = true,
            QueryValue::Float(_) | QueryValue::Int(_) => saw_number = true,
            QueryValue::String(_) => saw_string = true,
        }
    }
    let category_count = usize::from(saw_bool) + usize::from(saw_number) + usize::from(saw_string);
    if category_count > 1 {
        return Err(invalid_query(
            "Field operator `in` values must share one scalar type category (string, number, or boolean).",
        ));
    }
    Ok(())
}

/// Validates `pagination.limit` strictly without silently clamping oversized values.
fn validate_limit(limit: Option<usize>) -> Result<usize, CoreError> {
    let effective = limit.unwrap_or(DEFAULT_QUERY_LIMIT);
    if effective == 0 {
        return Err(invalid_query("Query pagination limit must be at least 1."));
    }
    if effective > MAX_QUERY_LIMIT {
        return Err(invalid_query(format!(
            "Query pagination limit exceeds maximum allowed bound ({MAX_QUERY_LIMIT})."
        )));
    }
    Ok(effective)
}

/// Validates a non-negative link-count threshold fits safely in `SQLite` `INTEGER`.
fn validate_link_count(value: usize) -> Result<i64, CoreError> {
    i64::try_from(value).map_err(|_| invalid_query("Link count threshold exceeds integer range."))
}

/// Resolves and validates `pagination.cursor` (taking precedence) or `pagination.offset`.
fn validate_offset(cursor: Option<&str>, offset: Option<usize>) -> Result<usize, CoreError> {
    let effective = if let Some(raw_cursor) = cursor.map(str::trim).filter(|val| !val.is_empty()) {
        let Some(digits) = raw_cursor.strip_prefix("offset:") else {
            return Err(invalid_query(
                "Query pagination cursor must use canonical `offset:<N>` format.",
            ));
        };
        if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(invalid_query(
                "Query pagination cursor must contain a non-negative integer offset.",
            ));
        }
        digits
            .parse::<usize>()
            .map_err(|_| invalid_query("Query pagination cursor offset overflows usize."))?
    } else {
        offset.unwrap_or(0)
    };
    if effective > MAX_QUERY_OFFSET {
        return Err(invalid_query(format!(
            "Query pagination offset exceeds maximum allowed bound ({MAX_QUERY_OFFSET})."
        )));
    }
    Ok(effective)
}

/// Validates a single [`QueryValue`] scalar for finite numbers, NUL safety, and byte length.
fn validate_scalar_value(value: &QueryValue) -> Result<(), CoreError> {
    match value {
        QueryValue::Bool(_) | QueryValue::Int(_) => Ok(()),
        QueryValue::Float(number) => {
            if !number.is_finite() {
                return Err(invalid_query("Query numeric value must be finite."));
            }
            Ok(())
        }
        QueryValue::String(text) => {
            if text.len() > MAX_QUERY_VALUE_BYTES {
                return Err(invalid_query(format!(
                    "Query string value exceeds maximum allowed byte length ({MAX_QUERY_VALUE_BYTES})."
                )));
            }
            if text.as_bytes().contains(&0) {
                return Err(invalid_query(
                    "Query string value must not contain NUL bytes.",
                ));
            }
            Ok(())
        }
    }
}

/// Validates, bounds, and merges optional [`VaultQuery::select_block_fields`] projections.
fn validate_select_block_fields(
    target: QueryTarget,
    projections: Option<&[BlockFieldProjection]>,
) -> Result<Vec<ValidatedBlockFieldProjection>, CoreError> {
    let Some(raw_entries) = projections else {
        return Ok(Vec::new());
    };
    if target != QueryTarget::Entities {
        return Err(invalid_query(
            "Query select_block_fields is only supported for entities queries.",
        ));
    }
    if raw_entries.len() > MAX_QUERY_SELECT_BLOCK_DIRECTIVES {
        return Err(invalid_query(format!(
            "Query select_block_fields exceeds maximum allowed entries ({MAX_QUERY_SELECT_BLOCK_DIRECTIVES})."
        )));
    }
    let mut merged: Vec<ValidatedBlockFieldProjection> = Vec::with_capacity(raw_entries.len());
    let mut total_field_count: usize = 0;

    for entry in raw_entries {
        let directive =
            validate_directive_ident(&entry.block_directive, "Projected block directive")?;
        let validated_fields = match entry.fields.as_deref() {
            Some(field_list) => {
                if field_list.len() > MAX_QUERY_SELECT_FIELDS {
                    return Err(invalid_query(format!(
                        "Query select_block_fields field count exceeds maximum allowed bound ({MAX_QUERY_SELECT_FIELDS})."
                    )));
                }
                let mut seen = BTreeSet::new();
                let mut ordered = Vec::with_capacity(field_list.len());
                for field_name in field_list {
                    let valid_name = validate_directive_ident(field_name, "Projected block field")?;
                    if seen.insert(valid_name.clone()) {
                        ordered.push(valid_name);
                    }
                }
                Some(ordered)
            }
            None => None,
        };

        if let Some(existing) = merged
            .iter_mut()
            .find(|item| item.block_directive == directive)
        {
            match (&mut existing.fields, validated_fields) {
                (_, None) => existing.fields = None,
                (None, Some(_)) => {}
                (Some(existing_fields), Some(extra_fields)) => {
                    for field_name in extra_fields {
                        if !existing_fields.contains(&field_name) {
                            existing_fields.push(field_name);
                        }
                    }
                }
            }
        } else {
            merged.push(ValidatedBlockFieldProjection {
                block_directive: directive,
                fields: validated_fields,
            });
        }
    }

    merged.retain(|entry| !matches!(entry.fields.as_deref(), Some([])));
    for entry in &merged {
        if let Some(field_list) = entry.fields.as_deref() {
            total_field_count = total_field_count.saturating_add(field_list.len());
            if total_field_count > MAX_QUERY_SELECT_FIELDS {
                return Err(invalid_query(format!(
                    "Total projected block fields exceed maximum allowed bound ({MAX_QUERY_SELECT_FIELDS})."
                )));
            }
        }
    }
    Ok(merged)
}

/// Validates and deduplicates optional [`VaultQuery::select_fields`] names.
fn validate_select_fields(
    select_fields: Option<&[String]>,
) -> Result<Option<Vec<String>>, CoreError> {
    let Some(fields) = select_fields else {
        return Ok(None);
    };
    if fields.len() > MAX_QUERY_SELECT_FIELDS {
        return Err(invalid_query(format!(
            "Query select_fields exceeds maximum allowed count ({MAX_QUERY_SELECT_FIELDS})."
        )));
    }
    let mut unique = BTreeSet::new();
    let mut ordered = Vec::with_capacity(fields.len());
    for field_name in fields {
        let validated = validate_directive_ident(field_name, "Projected field name")?;
        if unique.insert(validated.clone()) {
            ordered.push(validated);
        }
    }
    Ok(Some(ordered))
}

/// Validates all [`VaultQuery::sort`] clauses against target compatibility and term count cap.
fn validate_sorts(
    target: QueryTarget,
    sorts: &[QuerySort],
) -> Result<Vec<ValidatedSort>, CoreError> {
    if sorts.len() > MAX_QUERY_SORT_TERMS {
        return Err(invalid_query(format!(
            "Query sort exceeds maximum allowed clauses ({MAX_QUERY_SORT_TERMS})."
        )));
    }
    let mut validated = Vec::with_capacity(sorts.len());
    for term in sorts {
        let (field, block_directive) = match term.by {
            QuerySortBy::Field => {
                let Some(raw_field) = term.field.as_deref() else {
                    return Err(invalid_query(
                        "Sort clause with `by: field` requires a valid `field` name.",
                    ));
                };
                let valid_field = validate_directive_ident(raw_field, "Sort field name")?;
                let valid_block = match term.block_directive.as_deref() {
                    Some(_) if target != QueryTarget::Entities => {
                        return Err(invalid_query(
                            "Sort block_directive scope is only supported for entities queries.",
                        ));
                    }
                    Some(directive) => {
                        Some(validate_directive_ident(directive, "Sort block directive")?)
                    }
                    None => None,
                };
                (Some(valid_field), valid_block)
            }
            QuerySortBy::IncomingLinkCount
            | QuerySortBy::Modified
            | QuerySortBy::Path
            | QuerySortBy::Position
            | QuerySortBy::Title => {
                if term.field.is_some() || term.block_directive.is_some() {
                    return Err(invalid_query(
                        "Non-field sort clauses must not specify `field` or `block_directive`.",
                    ));
                }
                (None, None)
            }
        };
        validated.push(ValidatedSort {
            block_directive,
            by: term.by,
            direction: term.direction,
            field,
        });
    }
    Ok(validated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::query_engine::model::QueryPagination;

    #[test]
    fn rejects_excessive_filter_depth_and_predicate_counts_and_in_lengths() {
        let mut deep = QueryFilter::EntityType {
            directive: "document".to_owned(),
        };
        for _ in 0..MAX_QUERY_FILTER_DEPTH {
            deep = QueryFilter::Not {
                filter: Box::new(deep),
            };
        }
        let deep_query = VaultQuery {
            filter: Some(deep),
            ..VaultQuery::default()
        };
        assert!(matches!(
            validate_query(&deep_query),
            Err(CoreError::InvalidQuery { .. })
        ));

        let too_many_predicates = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: (0..MAX_QUERY_PREDICATES)
                    .map(|_| QueryFilter::EntityType {
                        directive: "document".to_owned(),
                    })
                    .collect(),
            }),
            ..VaultQuery::default()
        };
        assert!(matches!(
            validate_query(&too_many_predicates),
            Err(CoreError::InvalidQuery { .. })
        ));

        let too_many_in = VaultQuery {
            filter: Some(QueryFilter::Field {
                arg_index: None,
                block_directive: None,
                case_sensitive: None,
                field: "status".to_owned(),
                op: FieldFilterOp::In,
                value: None,
                values: Some(
                    (0..=MAX_QUERY_IN_VALUES)
                        .map(|index| QueryValue::String(format!("v{index}")))
                        .collect(),
                ),
            }),
            ..VaultQuery::default()
        };
        assert!(matches!(
            validate_query(&too_many_in),
            Err(CoreError::InvalidQuery { .. })
        ));
    }

    #[test]
    fn rejects_invalid_limits_cursors_sql_injection_field_names_and_bad_dates() {
        assert!(matches!(
            validate_query(&VaultQuery {
                pagination: QueryPagination {
                    limit: Some(0),
                    ..QueryPagination::default()
                },
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));
        assert!(matches!(
            validate_query(&VaultQuery {
                pagination: QueryPagination {
                    limit: Some(MAX_QUERY_LIMIT + 1),
                    ..QueryPagination::default()
                },
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));
        assert!(matches!(
            validate_query(&VaultQuery {
                pagination: QueryPagination {
                    cursor: Some("bad-cursor".to_owned()),
                    ..QueryPagination::default()
                },
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));
        assert!(matches!(
            validate_query(&VaultQuery {
                filter: Some(QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "status' OR '1'='1".to_owned(),
                    op: FieldFilterOp::Eq,
                    value: Some(QueryValue::String("open".to_owned())),
                    values: None,
                }),
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));
        assert!(matches!(
            validate_query(&VaultQuery {
                filter: Some(QueryFilter::ModifiedSince {
                    timestamp: "2026-02-30".to_owned(),
                }),
                ..VaultQuery::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ));
    }

    #[test]
    fn normalizes_nested_combinators_double_negation_and_deduplicated_in_lists() {
        let query = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::And {
                        filters: vec![QueryFilter::Not {
                            filter: Box::new(QueryFilter::Not {
                                filter: Box::new(QueryFilter::EntityType {
                                    directive: "acme::task".to_owned(),
                                }),
                            }),
                        }],
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "status".to_owned(),
                        op: FieldFilterOp::In,
                        value: None,
                        values: Some(vec![
                            QueryValue::String("open".to_owned()),
                            QueryValue::String("open".to_owned()),
                        ]),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "tags".to_owned(),
                        op: FieldFilterOp::In,
                        value: None,
                        values: Some(vec![
                            QueryValue::String("urgent".to_owned()),
                            QueryValue::String("backend".to_owned()),
                            QueryValue::String("urgent".to_owned()),
                        ]),
                    },
                ],
            }),
            ..VaultQuery::default()
        };

        let validated = validate_query(&query).expect("valid query");
        assert_eq!(
            validated.filter,
            Some(ValidatedFilter::And(vec![
                ValidatedFilter::EntityType("acme::task".to_owned()),
                ValidatedFilter::Field(ValidatedFieldFilter {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "status".to_owned(),
                    op: FieldFilterOp::Eq,
                    value: Some(QueryValue::String("open".to_owned())),
                    values: None,
                }),
                ValidatedFilter::Field(ValidatedFieldFilter {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "tags".to_owned(),
                    op: FieldFilterOp::In,
                    value: None,
                    values: Some(vec![
                        QueryValue::String("urgent".to_owned()),
                        QueryValue::String("backend".to_owned()),
                    ]),
                }),
            ]))
        );
    }
}
