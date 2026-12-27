// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Strictly parameterized `SQLite` query compiler turning a validated [`ValidatedQuery`] and
//! active [`CompiledRegistry`] into bounded SQL statements and parameter vectors.
//!
//! Security invariant: NO user-supplied directive, field name, path prefix, timestamp, or filter
//! value is ever interpolated into SQL text. All dynamic inputs travel exclusively through `?`
//! placeholders bound via [`rusqlite::types::Value`].

use std::fmt::Write as _;

use rusqlite::types::Value as SqlValue;
use stratomicon_library::{is_valid_nom_date, NomUtcTimestamp};
use stratomicon_ruleset::{
    ArgSlotRule, BlockRule, BlocksMode, CompiledRegistry, FieldRule, PrimitiveType, TargetSelector,
    WildcardFieldRule,
};

use crate::error::CoreError;

use super::model::{
    FieldFilterOp, QueryComparisonOp, QuerySortBy, QueryTarget, QueryValue,
    MAX_QUERY_COMPILED_PARAMS,
};
use super::validate::{
    invalid_query, ValidatedBlockFieldProjection, ValidatedFieldFilter, ValidatedFilter,
    ValidatedQuery, ValidatedSort,
};

/// Parameterized `COUNT(*)` and paginated `SELECT` statements ready for read-only `SQLite` execution.
///
/// `select_params[..where_param_count]` holds the exact bound parameters for `count_sql`, avoiding
/// a duplicate parameter allocation on the common single-page fast path where `COUNT(*)` is skipped.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct CompiledSqlQuery {
    pub(crate) count_sql: String,
    pub(crate) limit: usize,
    pub(crate) offset: usize,
    pub(crate) select_block_fields: Vec<ValidatedBlockFieldProjection>,
    pub(crate) select_fields: Option<Vec<String>>,
    pub(crate) select_params: Vec<SqlValue>,
    pub(crate) select_sql: String,
    pub(crate) target: QueryTarget,
    pub(crate) where_param_count: usize,
}

impl CompiledSqlQuery {
    /// Returns the shared slice of bound parameters belonging to `count_sql`.
    #[must_use]
    pub(crate) fn count_params(&self) -> &[SqlValue] {
        &self.select_params[..self.where_param_count]
    }
}

/// Optional directive narrowings extracted conservatively from top-level `And` conjunctions.
#[derive(Clone, Copy, Default)]
struct NarrowedDirectives<'a> {
    block_directive: Option<&'a str>,
    entity_directive: Option<&'a str>,
}

/// Shared read-only compilation context passed across recursive filter emitters.
#[derive(Clone, Copy)]
struct CompileContext<'a> {
    allow_driving_semi_join: bool,
    narrowed: NarrowedDirectives<'a>,
    registry: &'a CompiledRegistry,
    target: QueryTarget,
}

/// Target field table coordinates for shared entity-field and block-field predicate generation.
#[derive(Clone, Copy)]
struct FieldSqlTarget<'a> {
    block_directive: Option<&'a str>,
    is_block_table: bool,
    outer_is_blocks: bool,
}

/// Compiles `validated` against `registry` into deterministic, strictly parameterized `SQLite` statements.
///
/// # Errors
///
/// Returns [`CoreError::InvalidQuery`] when a field filter violates a resolved ruleset primitive
/// type or exceeds [`MAX_QUERY_COMPILED_PARAMS`].
pub(crate) fn compile_query(
    validated: &ValidatedQuery,
    registry: &CompiledRegistry,
) -> Result<CompiledSqlQuery, CoreError> {
    let narrowed = extract_narrowed_directives(validated.filter.as_ref());
    let has_exact_entity_id = validated
        .filter
        .as_ref()
        .is_some_and(has_conjunctive_entity_id);
    let block_modified_is_non_null = validated.target == QueryTarget::Blocks
        && validated
            .filter
            .as_ref()
            .is_some_and(has_conjunctive_modified_bound);
    let root_context = CompileContext {
        allow_driving_semi_join: !has_exact_entity_id,
        narrowed,
        registry,
        target: validated.target,
    };

    let mut where_sql = String::with_capacity(128);
    let mut select_params: Vec<SqlValue> = Vec::with_capacity(16);
    if let Some(filter) = validated.filter.as_ref() {
        where_sql.push_str(" AND ");
        compile_filter(root_context, filter, &mut where_sql, &mut select_params)?;
    }
    let where_param_count = select_params.len();

    let mut order_sql = String::with_capacity(64);
    compile_order_by(
        validated.target,
        &validated.sort,
        narrowed,
        registry,
        block_modified_is_non_null,
        &mut order_sql,
        &mut select_params,
    );

    let blocks_count_needs_entity_join = validated.target == QueryTarget::Blocks
        && validated
            .filter
            .as_ref()
            .is_some_and(filter_references_entity_table);

    let (count_sql, select_sql) = match validated.target {
        QueryTarget::Entities => (
            format!("SELECT COUNT(*) FROM entities e WHERE 1 = 1{where_sql}"),
            format!(
                "SELECT
                    p.id,
                    p.relative_path,
                    p.directive,
                    p.title_plain,
                    p.modified,
                    p.block_count,
                    p.revision,
                    p.validation_status,
                    p.validation_error_count,
                    p.validation_warning_count,
                    p.has_validation_errors,
                    p.has_missing_required_fields,
                    (SELECT COUNT(*) FROM links l_in WHERE l_in.target_entity_id = p.id),
                    (SELECT COUNT(*) FROM links l_out WHERE l_out.source_entity_id = p.id)
                 FROM (
                     SELECT
                         e.id,
                         e.relative_path,
                         e.directive,
                         e.title_plain,
                         e.modified,
                         e.block_count,
                         e.revision,
                         e.validation_status,
                         e.validation_error_count,
                         e.validation_warning_count,
                         e.has_validation_errors,
                         e.has_missing_required_fields
                     FROM entities e
                     WHERE 1 = 1{where_sql}
                     ORDER BY {order_sql}
                     LIMIT ? OFFSET ?
                 ) p"
            ),
        ),
        QueryTarget::Blocks => {
            let count_sql = if blocks_count_needs_entity_join {
                format!(
                    "SELECT COUNT(*)
                     FROM blocks b
                     INNER JOIN entities e ON e.id = b.entity_id
                     WHERE b.parent_path IS NULL{where_sql}"
                )
            } else {
                format!("SELECT COUNT(*) FROM blocks b WHERE b.parent_path IS NULL{where_sql}")
            };
            let select_sql = format!(
                "SELECT
                    b.entity_id,
                    e.directive,
                    e.relative_path,
                    e.title_plain,
                    b.block_id,
                    b.block_path,
                    b.directive,
                    b.position,
                    b.modified,
                    b.plain_text
                 FROM blocks b
                 INNER JOIN entities e ON e.id = b.entity_id
                 WHERE b.parent_path IS NULL{where_sql}
                 ORDER BY {order_sql}
                 LIMIT ? OFFSET ?"
            );
            (count_sql, select_sql)
        }
    };

    // Fetch `limit + 1` rows so single-page, final-page, and empty queries prove `has_more = false`
    // and compute exact `total_count` without executing a second `COUNT(*)` query.
    let probe_limit_i64 = i64::try_from(validated.limit.saturating_add(1)).unwrap_or(201);
    let offset_i64 = i64::try_from(validated.offset).unwrap_or(i64::MAX);
    select_params.push(SqlValue::Integer(probe_limit_i64));
    select_params.push(SqlValue::Integer(offset_i64));

    if select_params.len() > MAX_QUERY_COMPILED_PARAMS {
        return Err(invalid_query(format!(
            "Compiled query parameter count exceeds maximum bound ({MAX_QUERY_COMPILED_PARAMS})."
        )));
    }

    Ok(CompiledSqlQuery {
        count_sql,
        limit: validated.limit,
        offset: validated.offset,
        select_block_fields: validated.select_block_fields.clone(),
        select_fields: validated.select_fields.clone(),
        select_params,
        select_sql,
        target: validated.target,
        where_param_count,
    })
}

/// Appends one schema-aware comparison expression against the inner field table alias `f`.
fn append_field_value_condition(
    field_filter: &ValidatedFieldFilter,
    resolved_type: Option<PrimitiveType>,
    sql: &mut String,
    params: &mut Vec<SqlValue>,
) -> Result<(), CoreError> {
    match field_filter.op {
        FieldFilterOp::Exists | FieldFilterOp::Missing => Ok(()),
        FieldFilterOp::In => {
            let values = field_filter
                .values
                .as_deref()
                .ok_or_else(|| invalid_query("Missing values for `in` predicate."))?;
            append_in_condition(
                values,
                field_filter.case_sensitive,
                resolved_type,
                sql,
                params,
            )
        }
        FieldFilterOp::Contains => {
            let value = field_filter
                .value
                .as_ref()
                .ok_or_else(|| invalid_query("Missing value for `contains` predicate."))?;
            append_contains_condition(
                value,
                field_filter.case_sensitive,
                resolved_type,
                sql,
                params,
            )
        }
        FieldFilterOp::Eq
        | FieldFilterOp::Neq
        | FieldFilterOp::Gt
        | FieldFilterOp::Gte
        | FieldFilterOp::Lt
        | FieldFilterOp::Lte => {
            let value = field_filter
                .value
                .as_ref()
                .ok_or_else(|| invalid_query("Missing value for field comparison."))?;
            let sql_op = match field_filter.op {
                FieldFilterOp::Gt => ">",
                FieldFilterOp::Gte => ">=",
                FieldFilterOp::Lt => "<",
                FieldFilterOp::Lte => "<=",
                FieldFilterOp::Eq
                | FieldFilterOp::Neq
                | FieldFilterOp::Contains
                | FieldFilterOp::In
                | FieldFilterOp::Exists
                | FieldFilterOp::Missing => "=",
            };
            append_scalar_comparison(
                sql_op,
                field_filter.op,
                value,
                field_filter.case_sensitive,
                resolved_type,
                sql,
                params,
            )
        }
    }
}

/// Appends a `LIKE ... ESCAPE '\'` or case-sensitive `INSTR(...) > 0` substring predicate on `f.value_plain`.
fn append_contains_condition(
    value: &QueryValue,
    case_sensitive: Option<bool>,
    resolved_type: Option<PrimitiveType>,
    sql: &mut String,
    params: &mut Vec<SqlValue>,
) -> Result<(), CoreError> {
    if matches!(
        resolved_type,
        Some(PrimitiveType::Bool | PrimitiveType::Int | PrimitiveType::Float)
    ) {
        return Err(invalid_query(
            "Operator `contains` cannot be applied to numeric or boolean schema fields.",
        ));
    }
    let QueryValue::String(needle) = value else {
        return Err(invalid_query(
            "Operator `contains` requires a string value.",
        ));
    };
    if is_case_sensitive_identifier_type(resolved_type) || case_sensitive == Some(true) {
        sql.push_str(" AND INSTR(f.value_plain, ?) > 0");
        params.push(SqlValue::Text(needle.clone()));
    } else {
        sql.push_str(" AND unicode_lower(f.value_plain) LIKE ? ESCAPE '\\'");
        params.push(SqlValue::Text(format!(
            "%{}%",
            escape_like_pattern(&needle.to_lowercase())
        )));
    }
    Ok(())
}

/// Appends an `IN (?, ...)` comparison on `f.value_num`, `f.value_bool`, or `f.value_plain`.
fn append_in_condition(
    values: &[QueryValue],
    case_sensitive: Option<bool>,
    resolved_type: Option<PrimitiveType>,
    sql: &mut String,
    params: &mut Vec<SqlValue>,
) -> Result<(), CoreError> {
    let Some(first) = values.first() else {
        return Err(invalid_query("Empty `in` values list."));
    };
    let use_numeric = matches!(
        resolved_type,
        Some(PrimitiveType::Int | PrimitiveType::Float)
    ) || (resolved_type.is_none()
        && matches!(first, QueryValue::Int(_) | QueryValue::Float(_)));
    let use_bool = matches!(resolved_type, Some(PrimitiveType::Bool))
        || (resolved_type.is_none() && matches!(first, QueryValue::Bool(_)));

    if use_numeric {
        sql.push_str(" AND f.value_num IS NOT NULL AND f.value_num IN (");
        for (index, item) in values.iter().enumerate() {
            if index > 0 {
                sql.push(',');
            }
            sql.push('?');
            params.push(coerce_numeric_param(item, resolved_type)?);
        }
        sql.push(')');
        return Ok(());
    }

    if use_bool {
        sql.push_str(" AND f.value_bool IS NOT NULL AND f.value_bool IN (");
        for (index, item) in values.iter().enumerate() {
            if index > 0 {
                sql.push(',');
            }
            sql.push('?');
            params.push(coerce_bool_param(item)?);
        }
        sql.push(')');
        return Ok(());
    }

    let binary_collation = should_use_binary_collation(resolved_type, case_sensitive);
    if binary_collation {
        sql.push_str(" AND f.value_plain IN (");
    } else {
        sql.push_str(" AND f.value_plain COLLATE NOCASE IN (");
    }
    for (index, item) in values.iter().enumerate() {
        if index > 0 {
            sql.push(',');
        }
        sql.push('?');
        params.push(coerce_string_param(item, resolved_type, FieldFilterOp::In)?);
    }
    sql.push(')');
    Ok(())
}

/// Appends one typed scalar comparison (`=`, `>`, `>=`, `<`, `<=`) against `f`.
fn append_scalar_comparison(
    sql_op: &'static str,
    logical_op: FieldFilterOp,
    value: &QueryValue,
    case_sensitive: Option<bool>,
    resolved_type: Option<PrimitiveType>,
    sql: &mut String,
    params: &mut Vec<SqlValue>,
) -> Result<(), CoreError> {
    match resolved_type {
        Some(PrimitiveType::Int | PrimitiveType::Float) => {
            let bound = coerce_numeric_param(value, resolved_type)?;
            let _ = write!(
                sql,
                " AND f.value_num IS NOT NULL AND f.value_num {sql_op} ?"
            );
            params.push(bound);
            Ok(())
        }
        Some(PrimitiveType::Bool) => {
            if matches!(
                logical_op,
                FieldFilterOp::Gt | FieldFilterOp::Gte | FieldFilterOp::Lt | FieldFilterOp::Lte
            ) {
                return Err(invalid_query(
                    "Ordering comparison operators are not valid on boolean schema fields.",
                ));
            }
            let bound = coerce_bool_param(value)?;
            let _ = write!(
                sql,
                " AND f.value_bool IS NOT NULL AND f.value_bool {sql_op} ?"
            );
            params.push(bound);
            Ok(())
        }
        Some(other_type) => {
            let bound = coerce_string_param(value, Some(other_type), logical_op)?;
            if should_use_binary_collation(Some(other_type), case_sensitive) {
                let _ = write!(sql, " AND f.value_plain {sql_op} ?");
            } else {
                let _ = write!(sql, " AND f.value_plain {sql_op} ? COLLATE NOCASE");
            }
            params.push(bound);
            Ok(())
        }
        None => match value {
            QueryValue::Bool(_) => {
                let bound = coerce_bool_param(value)?;
                let _ = write!(
                    sql,
                    " AND f.value_bool IS NOT NULL AND f.value_bool {sql_op} ?"
                );
                params.push(bound);
                Ok(())
            }
            QueryValue::Int(_) | QueryValue::Float(_) => {
                let bound = coerce_numeric_param(value, None)?;
                let _ = write!(
                    sql,
                    " AND f.value_num IS NOT NULL AND f.value_num {sql_op} ?"
                );
                params.push(bound);
                Ok(())
            }
            QueryValue::String(text) => {
                if case_sensitive == Some(true) {
                    let _ = write!(sql, " AND f.value_plain {sql_op} ?");
                } else {
                    let _ = write!(sql, " AND f.value_plain {sql_op} ? COLLATE NOCASE");
                }
                params.push(SqlValue::Text(text.clone()));
                Ok(())
            }
        },
    }
}

/// Converts a [`QueryValue`] into a bound `SQLite` boolean integer (`0` or `1`).
fn coerce_bool_param(value: &QueryValue) -> Result<SqlValue, CoreError> {
    match value {
        QueryValue::Bool(flag) => Ok(SqlValue::Integer(i64::from(*flag))),
        _ => Err(invalid_query(
            "Boolean field comparison requires a boolean value (`true` or `false`).",
        )),
    }
}

/// Converts a [`QueryValue`] into a bound `SQLite` numeric parameter (`Integer` or finite `Real`).
fn coerce_numeric_param(
    value: &QueryValue,
    resolved_type: Option<PrimitiveType>,
) -> Result<SqlValue, CoreError> {
    match value {
        QueryValue::Int(integer) => Ok(SqlValue::Integer(*integer)),
        QueryValue::Float(number) if number.is_finite() => Ok(SqlValue::Real(*number)),
        QueryValue::String(raw) if matches!(resolved_type, Some(PrimitiveType::Int)) => {
            let parsed = raw
                .trim()
                .parse::<i64>()
                .map_err(|_| invalid_query("Integer schema field requires an integer value."))?;
            Ok(SqlValue::Integer(parsed))
        }
        QueryValue::String(raw) if matches!(resolved_type, Some(PrimitiveType::Float)) => {
            let parsed = raw
                .trim()
                .parse::<f64>()
                .ok()
                .filter(|num| num.is_finite())
                .ok_or_else(|| {
                    invalid_query("Float schema field requires a finite numeric value.")
                })?;
            Ok(SqlValue::Real(parsed))
        }
        _ => Err(invalid_query(
            "Numeric field comparison requires a finite integer or float value.",
        )),
    }
}

/// Converts a [`QueryValue`] into a schema-checked `SQLite` text parameter (`Date`, `UtcTimestamp`, etc.).
fn coerce_string_param(
    value: &QueryValue,
    resolved_type: Option<PrimitiveType>,
    logical_op: FieldFilterOp,
) -> Result<SqlValue, CoreError> {
    let QueryValue::String(text) = value else {
        return Err(invalid_query(
            "Text or date schema field comparison requires a string value.",
        ));
    };
    match resolved_type {
        Some(PrimitiveType::Date) => {
            let trimmed = text.trim();
            if !is_valid_nom_date(trimmed) {
                return Err(invalid_query(
                    "Date schema field comparison requires a valid `YYYY-MM-DD` date.",
                ));
            }
            Ok(SqlValue::Text(trimmed.to_owned()))
        }
        Some(PrimitiveType::UtcTimestamp) => {
            let trimmed = text.trim();
            if let Some(parsed) = NomUtcTimestamp::parse_strict(trimmed) {
                return Ok(SqlValue::Text(parsed.to_string()));
            }
            if is_valid_nom_date(trimmed)
                && matches!(
                    logical_op,
                    FieldFilterOp::Gt | FieldFilterOp::Gte | FieldFilterOp::Lt | FieldFilterOp::Lte
                )
            {
                let suffix = match logical_op {
                    FieldFilterOp::Gt | FieldFilterOp::Lte => "T23:59:59Z",
                    _ => "T00:00:00Z",
                };
                return Ok(SqlValue::Text(format!("{trimmed}{suffix}")));
            }
            Err(invalid_query(
                "UTC timestamp schema field comparison requires `YYYY-MM-DDTHH:MM:SSZ`.",
            ))
        }
        _ => Ok(SqlValue::Text(text.clone())),
    }
}

/// Emits an uncorrelated driving semi-join (`e.id IN (SELECT ...)` or `(b.entity_id, b.block_path)
/// IN (SELECT ...)`) for selective top-level conjunctive field filters or a correlated
/// `EXISTS`/`NOT EXISTS` subquery otherwise.
fn compile_field_filter(
    ctx: CompileContext<'_>,
    field_filter: &ValidatedFieldFilter,
    sql: &mut String,
    params: &mut Vec<SqlValue>,
) -> Result<(), CoreError> {
    compile_field_filter_group(ctx, &[field_filter], sql, params)
}

/// Compiles one field predicate or a schema-verified single-valued range group sharing the same
/// `(field, block_directive, arg_index, case_sensitive)` into one `SQLite` semi-join or `EXISTS`.
fn compile_field_filter_group(
    ctx: CompileContext<'_>,
    group: &[&ValidatedFieldFilter],
    sql: &mut String,
    params: &mut Vec<SqlValue>,
) -> Result<(), CoreError> {
    let Some(&primary) = group.first() else {
        return Ok(());
    };
    let sql_target = match ctx.target {
        QueryTarget::Entities => FieldSqlTarget {
            block_directive: primary.block_directive.as_deref(),
            is_block_table: primary.block_directive.is_some(),
            outer_is_blocks: false,
        },
        QueryTarget::Blocks => FieldSqlTarget {
            block_directive: None,
            is_block_table: true,
            outer_is_blocks: true,
        },
    };
    let arg_slot = primary.arg_index.and_then(|idx| usize::try_from(idx).ok());
    let resolved_type = resolve_field_primitive_type(
        ctx.registry,
        ctx.target,
        ctx.narrowed,
        primary.block_directive.as_deref(),
        &primary.field,
        arg_slot,
    );

    let can_use_driving_semi_join = ctx.allow_driving_semi_join
        && primary.arg_index.is_none()
        && group.iter().all(|item| {
            matches!(
                item.op,
                FieldFilterOp::Eq
                    | FieldFilterOp::In
                    | FieldFilterOp::Gt
                    | FieldFilterOp::Gte
                    | FieldFilterOp::Lt
                    | FieldFilterOp::Lte
            )
        });
    if can_use_driving_semi_join {
        match ctx.target {
            QueryTarget::Entities => {
                if let Some(block_directive) = primary.block_directive.as_deref() {
                    sql.push_str(
                        "e.id IN (SELECT f.entity_id FROM block_fields f WHERE f.block_directive = ? AND f.field_name = ? AND INSTR(f.block_path, ':') = 0",
                    );
                    params.push(SqlValue::Text(block_directive.to_owned()));
                    params.push(SqlValue::Text(primary.field.clone()));
                } else {
                    sql.push_str(
                        "e.id IN (SELECT f.entity_id FROM entity_fields f WHERE f.field_name = ?",
                    );
                    params.push(SqlValue::Text(primary.field.clone()));
                }
            }
            QueryTarget::Blocks => {
                let binary_text_with_directive = ctx.narrowed.block_directive.filter(|_| {
                    !matches!(
                        resolved_type,
                        Some(PrimitiveType::Int | PrimitiveType::Float | PrimitiveType::Bool)
                    ) && should_use_binary_collation(resolved_type, primary.case_sensitive)
                });
                if let Some(block_directive) = binary_text_with_directive {
                    sql.push_str(
                        "(b.entity_id, b.block_path) IN (SELECT f.entity_id, f.block_path FROM block_fields f WHERE f.block_directive = ? AND f.field_name = ?",
                    );
                    params.push(SqlValue::Text(block_directive.to_owned()));
                    params.push(SqlValue::Text(primary.field.clone()));
                } else {
                    sql.push_str(
                        "(b.entity_id, b.block_path) IN (SELECT f.entity_id, f.block_path FROM block_fields f WHERE f.field_name = ?",
                    );
                    params.push(SqlValue::Text(primary.field.clone()));
                }
            }
        }
        for item in group {
            append_field_value_condition(item, resolved_type, sql, params)?;
        }
        sql.push(')');
        return Ok(());
    }

    if group.len() > 1 {
        sql.push_str("EXISTS (");
        append_field_subquery_prefix(sql_target, &primary.field, primary.arg_index, sql, params);
        for item in group {
            append_field_value_condition(item, resolved_type, sql, params)?;
        }
        sql.push(')');
        return Ok(());
    }

    match primary.op {
        FieldFilterOp::Exists => {
            sql.push_str("EXISTS (");
            append_field_subquery_prefix(
                sql_target,
                &primary.field,
                primary.arg_index,
                sql,
                params,
            );
            sql.push(')');
            Ok(())
        }
        FieldFilterOp::Missing => {
            sql.push_str("NOT EXISTS (");
            append_field_subquery_prefix(
                sql_target,
                &primary.field,
                primary.arg_index,
                sql,
                params,
            );
            sql.push(')');
            Ok(())
        }
        FieldFilterOp::Neq => {
            sql.push_str("(EXISTS (");
            append_field_subquery_prefix(
                sql_target,
                &primary.field,
                primary.arg_index,
                sql,
                params,
            );
            sql.push_str(") AND NOT EXISTS (");
            append_field_subquery_prefix(
                sql_target,
                &primary.field,
                primary.arg_index,
                sql,
                params,
            );
            append_field_value_condition(primary, resolved_type, sql, params)?;
            sql.push_str("))");
            Ok(())
        }
        _ => {
            sql.push_str("EXISTS (");
            append_field_subquery_prefix(
                sql_target,
                &primary.field,
                primary.arg_index,
                sql,
                params,
            );
            append_field_value_condition(primary, resolved_type, sql, params)?;
            sql.push(')');
            Ok(())
        }
    }
}

/// Appends the `SELECT 1 FROM entity_fields|block_fields f WHERE ...` prefix with bound field name.
fn append_field_subquery_prefix(
    target: FieldSqlTarget<'_>,
    field_name: &str,
    arg_index: Option<i64>,
    sql: &mut String,
    params: &mut Vec<SqlValue>,
) {
    if target.is_block_table {
        if target.outer_is_blocks {
            sql.push_str(
                "SELECT 1 FROM block_fields f WHERE f.entity_id = b.entity_id AND f.block_path = b.block_path AND f.field_name = ?",
            );
            params.push(SqlValue::Text(field_name.to_owned()));
        } else {
            sql.push_str(
                "SELECT 1 FROM block_fields f WHERE f.entity_id = e.id AND f.field_name = ? AND INSTR(f.block_path, ':') = 0",
            );
            params.push(SqlValue::Text(field_name.to_owned()));
            if let Some(block_directive) = target.block_directive {
                sql.push_str(" AND f.block_directive = ?");
                params.push(SqlValue::Text(block_directive.to_owned()));
            }
        }
    } else {
        sql.push_str("SELECT 1 FROM entity_fields f WHERE f.entity_id = e.id AND f.field_name = ?");
        params.push(SqlValue::Text(field_name.to_owned()));
    }
    if let Some(index) = arg_index {
        sql.push_str(" AND f.arg_index = ?");
        params.push(SqlValue::Integer(index));
    }
}

/// Compiles one validated filter node into strictly boolean (non-NULL) parameterized SQL.
fn compile_filter(
    ctx: CompileContext<'_>,
    filter: &ValidatedFilter,
    sql: &mut String,
    params: &mut Vec<SqlValue>,
) -> Result<(), CoreError> {
    match filter {
        ValidatedFilter::And(children) => compile_and_combinator(ctx, children, sql, params),
        ValidatedFilter::Or(children) => {
            let nested_ctx = CompileContext {
                allow_driving_semi_join: false,
                ..ctx
            };
            compile_or_combinator(nested_ctx, children, sql, params)
        }
        ValidatedFilter::Not(child) => {
            let nested_ctx = CompileContext {
                allow_driving_semi_join: false,
                ..ctx
            };
            sql.push_str("(NOT ");
            compile_filter(nested_ctx, child, sql, params)?;
            sql.push(')');
            Ok(())
        }
        ValidatedFilter::EntityType(directive) => {
            sql.push_str("e.directive = ?");
            params.push(SqlValue::Text(directive.clone()));
            Ok(())
        }
        ValidatedFilter::BlockType(directive) => {
            match ctx.target {
                QueryTarget::Blocks => sql.push_str("b.directive = ?"),
                QueryTarget::Entities if ctx.allow_driving_semi_join => sql.push_str(
                    "e.id IN (SELECT bt.entity_id FROM blocks bt WHERE bt.parent_path IS NULL AND bt.directive = ?)",
                ),
                QueryTarget::Entities => sql.push_str(
                    "EXISTS (SELECT 1 FROM blocks bt WHERE bt.entity_id = e.id AND bt.parent_path IS NULL AND bt.directive = ?)",
                ),
            }
            params.push(SqlValue::Text(directive.clone()));
            Ok(())
        }
        ValidatedFilter::PathPrefix(prefix) => {
            let (lower, upper) = folder_prefix_bounds(prefix);
            sql.push_str("(e.relative_path >= ? AND e.relative_path < ?)");
            params.push(SqlValue::Text(lower));
            params.push(SqlValue::Text(upper));
            Ok(())
        }
        ValidatedFilter::EntityId(entity_id) => {
            match ctx.target {
                QueryTarget::Entities => sql.push_str("e.id = ?"),
                QueryTarget::Blocks => sql.push_str("b.entity_id = ?"),
            }
            params.push(SqlValue::Text(entity_id.clone()));
            Ok(())
        }
        ValidatedFilter::Field(field_filter) => {
            compile_field_filter(ctx, field_filter, sql, params)
        }
        ValidatedFilter::ModifiedSince(timestamp) => {
            match ctx.target {
                QueryTarget::Entities => sql.push_str("e.modified >= ?"),
                QueryTarget::Blocks => sql.push_str("(b.modified IS NOT NULL AND b.modified >= ?)"),
            }
            params.push(SqlValue::Text(timestamp.clone()));
            Ok(())
        }
        ValidatedFilter::ModifiedBefore(timestamp) => {
            match ctx.target {
                QueryTarget::Entities => sql.push_str("e.modified < ?"),
                QueryTarget::Blocks => sql.push_str("(b.modified IS NOT NULL AND b.modified < ?)"),
            }
            params.push(SqlValue::Text(timestamp.clone()));
            Ok(())
        }
        ValidatedFilter::LinksTo(target_entity_id) => {
            match ctx.target {
                QueryTarget::Entities if ctx.allow_driving_semi_join => sql.push_str(
                    "e.id IN (SELECT l.source_entity_id FROM links l WHERE l.target_entity_id = ?)",
                ),
                QueryTarget::Entities => sql.push_str(
                    "EXISTS (SELECT 1 FROM links l WHERE l.source_entity_id = e.id AND l.target_entity_id = ?)",
                ),
                QueryTarget::Blocks if ctx.allow_driving_semi_join => sql.push_str(
                    "(b.entity_id, b.block_path) IN (SELECT l.source_entity_id, l.source_block_path FROM links l WHERE l.target_entity_id = ? AND l.source_block_path IS NOT NULL)",
                ),
                QueryTarget::Blocks => sql.push_str(
                    "EXISTS (SELECT 1 FROM links l WHERE l.source_entity_id = b.entity_id AND l.source_block_path = b.block_path AND l.target_entity_id = ?)",
                ),
            }
            params.push(SqlValue::Text(target_entity_id.clone()));
            Ok(())
        }
        ValidatedFilter::LinkedFrom(source_entity_id) => {
            match ctx.target {
                QueryTarget::Entities if ctx.allow_driving_semi_join => sql.push_str(
                    "e.id IN (SELECT l.target_entity_id FROM links l WHERE l.source_entity_id = ?)",
                ),
                QueryTarget::Entities => sql.push_str(
                    "EXISTS (SELECT 1 FROM links l WHERE l.target_entity_id = e.id AND l.source_entity_id = ?)",
                ),
                QueryTarget::Blocks if ctx.allow_driving_semi_join => sql.push_str(
                    "(b.entity_id, b.block_path) IN (SELECT l.target_entity_id, l.target_block_path FROM links l WHERE l.source_entity_id = ? AND l.target_block_path IS NOT NULL)",
                ),
                QueryTarget::Blocks => sql.push_str(
                    "EXISTS (SELECT 1 FROM links l WHERE l.target_entity_id = b.entity_id AND l.target_block_path = b.block_path AND l.source_entity_id = ?)",
                ),
            }
            params.push(SqlValue::Text(source_entity_id.clone()));
            Ok(())
        }
        ValidatedFilter::IncomingLinkCount { op, value } => {
            compile_link_count_filter(ctx.target, true, *op, *value, sql, params);
            Ok(())
        }
        ValidatedFilter::OutgoingLinkCount { op, value } => {
            compile_link_count_filter(ctx.target, false, *op, *value, sql, params);
            Ok(())
        }
        ValidatedFilter::HasValidationErrors(expected) => {
            match ctx.target {
                QueryTarget::Entities => {
                    sql.push_str("e.has_validation_errors = ?");
                    params.push(SqlValue::Integer(i64::from(*expected)));
                }
                QueryTarget::Blocks if *expected && ctx.allow_driving_semi_join => {
                    sql.push_str(
                        "(b.entity_id, b.block_path) IN (SELECT d.entity_id, d.top_block_id FROM entity_diagnostics d WHERE d.top_block_id IS NOT NULL AND d.severity = 'error')",
                    );
                }
                QueryTarget::Blocks if *expected => {
                    sql.push_str(
                        "EXISTS (SELECT 1 FROM entity_diagnostics d WHERE d.entity_id = b.entity_id AND d.top_block_id = b.block_id AND d.severity = 'error')",
                    );
                }
                QueryTarget::Blocks => {
                    sql.push_str(
                        "NOT EXISTS (SELECT 1 FROM entity_diagnostics d WHERE d.entity_id = b.entity_id AND d.top_block_id = b.block_id AND d.severity = 'error')",
                    );
                }
            }
            Ok(())
        }
        ValidatedFilter::MissingRequiredFields(expected) => {
            match ctx.target {
                QueryTarget::Entities => {
                    sql.push_str("e.has_missing_required_fields = ?");
                    params.push(SqlValue::Integer(i64::from(*expected)));
                }
                QueryTarget::Blocks if *expected && ctx.allow_driving_semi_join => {
                    sql.push_str(
                        "(b.entity_id, b.block_path) IN (SELECT d.entity_id, d.top_block_id FROM entity_diagnostics d WHERE d.top_block_id IS NOT NULL AND d.code = 'MissingRequiredField')",
                    );
                }
                QueryTarget::Blocks if *expected => {
                    sql.push_str(
                        "EXISTS (SELECT 1 FROM entity_diagnostics d WHERE d.entity_id = b.entity_id AND d.top_block_id = b.block_id AND d.code = 'MissingRequiredField')",
                    );
                }
                QueryTarget::Blocks => {
                    sql.push_str(
                        "NOT EXISTS (SELECT 1 FROM entity_diagnostics d WHERE d.entity_id = b.entity_id AND d.top_block_id = b.block_id AND d.code = 'MissingRequiredField')",
                    );
                }
            }
            Ok(())
        }
    }
}

/// Emits an incoming or outgoing link-count predicate, short-circuiting zero/existence thresholds
/// (`== 0`, `<= 0`, `< 1`, `> 0`, `>= 1`, `!= 0`) to `O(1)` `EXISTS`/`NOT EXISTS` probes.
fn compile_link_count_filter(
    target: QueryTarget,
    is_incoming: bool,
    op: QueryComparisonOp,
    value: i64,
    sql: &mut String,
    params: &mut Vec<SqlValue>,
) {
    let link_predicate = match (target, is_incoming) {
        (QueryTarget::Entities, true) => "l.target_entity_id = e.id",
        (QueryTarget::Entities, false) => "l.source_entity_id = e.id",
        (QueryTarget::Blocks, true) => {
            "l.target_entity_id = b.entity_id AND l.target_block_path = b.block_path"
        }
        (QueryTarget::Blocks, false) => {
            "l.source_entity_id = b.entity_id AND l.source_block_path = b.block_path"
        }
    };
    match (op, value) {
        (QueryComparisonOp::Lt, 0) => sql.push_str("0 = 1"),
        (QueryComparisonOp::Gte, 0) => sql.push_str("1 = 1"),
        (QueryComparisonOp::Eq | QueryComparisonOp::Lte, 0) | (QueryComparisonOp::Lt, 1) => {
            let _ = write!(
                sql,
                "NOT EXISTS (SELECT 1 FROM links l WHERE {link_predicate})"
            );
        }
        (QueryComparisonOp::Gt | QueryComparisonOp::Neq, 0) | (QueryComparisonOp::Gte, 1) => {
            let _ = write!(sql, "EXISTS (SELECT 1 FROM links l WHERE {link_predicate})");
        }
        _ => {
            let op_str = op.sql_operator();
            let _ = write!(
                sql,
                "(SELECT COUNT(*) FROM links l WHERE {link_predicate}) {op_str} ?"
            );
            params.push(SqlValue::Integer(value));
        }
    }
}

/// Compiles a parenthesized `AND` chain, fusing conjunctive range bounds (`>`, `>=`, `<`, `<=`)
/// on the same schema-verified single-valued field into one B-tree range seek.
fn compile_and_combinator(
    ctx: CompileContext<'_>,
    children: &[ValidatedFilter],
    sql: &mut String,
    params: &mut Vec<SqlValue>,
) -> Result<(), CoreError> {
    let local_context = CompileContext {
        narrowed: narrow_directives_for_and(ctx.narrowed, children),
        ..ctx
    };
    let mut consumed = vec![false; children.len()];
    let mut emitted = 0usize;
    sql.push('(');
    for (index, child) in children.iter().enumerate() {
        if consumed[index] {
            continue;
        }
        if emitted > 0 {
            sql.push_str(" AND ");
        }
        emitted = emitted.saturating_add(1);
        if let ValidatedFilter::Field(primary) = child {
            if is_range_field_op(primary.op)
                && is_single_value_schema_field(
                    local_context.registry,
                    local_context.target,
                    local_context.narrowed,
                    primary.block_directive.as_deref(),
                    &primary.field,
                )
            {
                let mut fused: Vec<&ValidatedFieldFilter> = vec![primary];
                for (other_idx, other) in children.iter().enumerate().skip(index + 1) {
                    if consumed[other_idx] {
                        continue;
                    }
                    if let ValidatedFilter::Field(candidate) = other {
                        if is_range_field_op(candidate.op)
                            && candidate.field == primary.field
                            && candidate.block_directive == primary.block_directive
                            && candidate.arg_index == primary.arg_index
                            && candidate.case_sensitive == primary.case_sensitive
                        {
                            consumed[other_idx] = true;
                            fused.push(candidate);
                        }
                    }
                }
                compile_field_filter_group(local_context, &fused, sql, params)?;
                continue;
            }
        }
        compile_filter(local_context, child, sql, params)?;
    }
    sql.push(')');
    Ok(())
}

/// Compiles a parenthesized `OR` chain of child filters.
fn compile_or_combinator(
    ctx: CompileContext<'_>,
    children: &[ValidatedFilter],
    sql: &mut String,
    params: &mut Vec<SqlValue>,
) -> Result<(), CoreError> {
    sql.push('(');
    for (index, child) in children.iter().enumerate() {
        if index > 0 {
            sql.push_str(" OR ");
        }
        compile_filter(ctx, child, sql, params)?;
    }
    sql.push(')');
    Ok(())
}

/// Compiles deterministic `ORDER BY` terms always terminated by a unique ID tie-breaker.
fn compile_order_by(
    target: QueryTarget,
    sorts: &[ValidatedSort],
    narrowed: NarrowedDirectives<'_>,
    registry: &CompiledRegistry,
    block_modified_is_non_null: bool,
    sql: &mut String,
    params: &mut Vec<SqlValue>,
) {
    if sorts.is_empty() {
        match target {
            QueryTarget::Entities => {
                sql.push_str("e.title_plain COLLATE NOCASE ASC, e.relative_path ASC, e.id ASC");
            }
            QueryTarget::Blocks => {
                sql.push_str("b.entity_id ASC, b.position ASC, b.block_id ASC");
            }
        }
        return;
    }

    for (index, sort) in sorts.iter().enumerate() {
        if index > 0 {
            sql.push_str(", ");
        }
        let dir = sort.direction.sql_keyword();
        match sort.by {
            QuerySortBy::Title => {
                let _ = write!(sql, "e.title_plain COLLATE NOCASE {dir}");
            }
            QuerySortBy::Path => {
                let _ = write!(sql, "e.relative_path {dir}");
            }
            QuerySortBy::Modified => match target {
                QueryTarget::Entities => {
                    let _ = write!(sql, "e.modified {dir}");
                }
                QueryTarget::Blocks if block_modified_is_non_null => {
                    let _ = write!(sql, "b.modified {dir}");
                }
                QueryTarget::Blocks => {
                    let _ = write!(sql, "b.modified {dir} NULLS LAST");
                }
            },
            QuerySortBy::Position => match target {
                QueryTarget::Entities => {
                    let _ = write!(sql, "e.block_count {dir}");
                }
                QueryTarget::Blocks => {
                    let _ = write!(sql, "b.position {dir}");
                }
            },
            QuerySortBy::IncomingLinkCount => match target {
                QueryTarget::Entities => {
                    let _ = write!(
                        sql,
                        "(SELECT COUNT(*) FROM links l_sort WHERE l_sort.target_entity_id = e.id) {dir}"
                    );
                }
                QueryTarget::Blocks => {
                    let _ = write!(
                        sql,
                        "(SELECT COUNT(*) FROM links l_sort WHERE l_sort.target_entity_id = b.entity_id AND l_sort.target_block_path = b.block_path) {dir}"
                    );
                }
            },
            QuerySortBy::Field => {
                if let Some(field_name) = sort.field.as_deref() {
                    compile_field_sort_term(
                        FieldSortInput {
                            block_directive: sort.block_directive.as_deref(),
                            direction: dir,
                            field_name,
                            narrowed,
                            registry,
                            target,
                        },
                        sql,
                        params,
                    );
                }
            }
        }
    }

    match target {
        QueryTarget::Entities => sql.push_str(", e.id ASC"),
        QueryTarget::Blocks => sql.push_str(", b.entity_id ASC, b.position ASC, b.block_id ASC"),
    }
}

/// Borrowed parameters for compiling one schema-aware `ORDER BY` field sort expression.
#[derive(Clone, Copy)]
struct FieldSortInput<'a> {
    block_directive: Option<&'a str>,
    direction: &'static str,
    field_name: &'a str,
    narrowed: NarrowedDirectives<'a>,
    registry: &'a CompiledRegistry,
    target: QueryTarget,
}

/// Emits one schema-aware `ORDER BY (<scalar subquery>) <ASC|DESC> NULLS LAST` clause for a field.
fn compile_field_sort_term(
    input: FieldSortInput<'_>,
    sql: &mut String,
    params: &mut Vec<SqlValue>,
) {
    let FieldSortInput {
        block_directive,
        direction,
        field_name,
        narrowed,
        registry,
        target,
    } = input;
    let resolved_type = resolve_field_primitive_type(
        registry,
        target,
        narrowed,
        block_directive,
        field_name,
        Some(0),
    );
    let (value_expr, collation) = match resolved_type {
        Some(PrimitiveType::Int | PrimitiveType::Float) => ("fs.value_num", ""),
        Some(PrimitiveType::Bool) => ("fs.value_bool", ""),
        Some(
            PrimitiveType::Date
            | PrimitiveType::UtcTimestamp
            | PrimitiveType::Enum
            | PrimitiveType::Ident
            | PrimitiveType::EntityId
            | PrimitiveType::NodeAddress
            | PrimitiveType::Semver,
        ) => ("fs.value_plain", ""),
        Some(PrimitiveType::String | PrimitiveType::Url) => {
            ("fs.value_plain", " COLLATE NOCASE")
        }
        Some(PrimitiveType::AnyScalar) | None => (
            "CASE WHEN fs.value_num IS NOT NULL THEN fs.value_num WHEN fs.value_bool IS NOT NULL THEN fs.value_bool ELSE fs.value_plain END",
            " COLLATE NOCASE",
        ),
    };

    match target {
        QueryTarget::Blocks => {
            let _ = write!(
                sql,
                "(SELECT {value_expr} FROM block_fields fs WHERE fs.entity_id = b.entity_id AND fs.block_path = b.block_path AND fs.field_name = ? ORDER BY fs.field_index ASC, fs.arg_index ASC LIMIT 1){collation} {direction} NULLS LAST"
            );
            params.push(SqlValue::Text(field_name.to_owned()));
        }
        QueryTarget::Entities => {
            if let Some(directive) = block_directive {
                let _ = write!(
                    sql,
                    "(SELECT {value_expr} FROM block_fields fs WHERE fs.entity_id = e.id AND fs.block_directive = ? AND fs.field_name = ? AND INSTR(fs.block_path, ':') = 0 ORDER BY fs.block_path ASC, fs.field_index ASC, fs.arg_index ASC LIMIT 1){collation} {direction} NULLS LAST"
                );
                params.push(SqlValue::Text(directive.to_owned()));
                params.push(SqlValue::Text(field_name.to_owned()));
            } else {
                let _ = write!(
                    sql,
                    "(SELECT {value_expr} FROM entity_fields fs WHERE fs.entity_id = e.id AND fs.field_name = ? ORDER BY fs.field_index ASC, fs.arg_index ASC LIMIT 1){collation} {direction} NULLS LAST"
                );
                params.push(SqlValue::Text(field_name.to_owned()));
            }
        }
    }
}

/// Returns `Some(primitive_type)` iff an iterator yields at least one type and every yielded type equals it.
fn consensus_type(mut types: impl Iterator<Item = PrimitiveType>) -> Option<PrimitiveType> {
    let first = types.next()?;
    if types.all(|other| other == first) {
        Some(first)
    } else {
        None
    }
}

/// Escapes `%`, `_`, and `\` for parameterized `SQLite` `LIKE ... ESCAPE '\'` patterns.
fn escape_like_pattern(raw: &str) -> String {
    let mut escaped = String::with_capacity(raw.len());
    for character in raw.chars() {
        if matches!(character, '%' | '_' | '\\') {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    escaped
}

/// Conservatively extracts unambiguous top-level `EntityType` / `BlockType` narrowings from `And` chains.
fn extract_narrowed_directives(filter: Option<&ValidatedFilter>) -> NarrowedDirectives<'_> {
    let mut entity_candidates: Vec<&str> = Vec::new();
    let mut block_candidates: Vec<&str> = Vec::new();
    if let Some(root) = filter {
        collect_conjunctive_directives(root, &mut entity_candidates, &mut block_candidates);
    }
    NarrowedDirectives {
        block_directive: unique_single_str(&block_candidates),
        entity_directive: unique_single_str(&entity_candidates),
    }
}

/// Collects `EntityType` and `BlockType` directives present along conjunctive `And` branches only.
fn collect_conjunctive_directives<'a>(
    filter: &'a ValidatedFilter,
    entities: &mut Vec<&'a str>,
    blocks: &mut Vec<&'a str>,
) {
    match filter {
        ValidatedFilter::And(children) => {
            for child in children {
                collect_conjunctive_directives(child, entities, blocks);
            }
        }
        ValidatedFilter::EntityType(directive) => entities.push(directive.as_str()),
        ValidatedFilter::BlockType(directive) => blocks.push(directive.as_str()),
        _ => {}
    }
}

/// Returns true when a `Blocks` filter tree touches columns on `entities` (`EntityType`, `PathPrefix`).
fn filter_references_entity_table(filter: &ValidatedFilter) -> bool {
    match filter {
        ValidatedFilter::EntityType(_) | ValidatedFilter::PathPrefix(_) => true,
        ValidatedFilter::And(children) | ValidatedFilter::Or(children) => {
            children.iter().any(filter_references_entity_table)
        }
        ValidatedFilter::Not(child) => filter_references_entity_table(child),
        _ => false,
    }
}

/// Returns true when the top-level conjunctive filter already pins an exact `EntityId`.
fn has_conjunctive_entity_id(filter: &ValidatedFilter) -> bool {
    match filter {
        ValidatedFilter::EntityId(_) => true,
        ValidatedFilter::And(children) => children.iter().any(has_conjunctive_entity_id),
        _ => false,
    }
}

/// Returns true when the top-level conjunctive filter guarantees `modified IS NOT NULL`.
fn has_conjunctive_modified_bound(filter: &ValidatedFilter) -> bool {
    match filter {
        ValidatedFilter::ModifiedSince(_) | ValidatedFilter::ModifiedBefore(_) => true,
        ValidatedFilter::And(children) => children.iter().any(has_conjunctive_modified_bound),
        _ => false,
    }
}

/// Returns true when any `blocks closed` [`EntityRule`] permits `block_directive` without an
/// explicit [`BlockRule`] targeting that entity (`STRAT-RULESET-014`).
fn has_ungoverned_closed_entity(registry: &CompiledRegistry, block_directive: &str) -> bool {
    registry.entity_rules().iter().any(|entity_rule| {
        entity_rule.blocks_mode() == BlocksMode::Closed
            && entity_rule.allows_block(block_directive)
            && registry
                .resolve_block_rule(entity_rule.directive(), block_directive, false)
                .is_none()
    })
}

/// Returns true for case-sensitive Base62 schema identifier types (`EntityId`, `NodeAddress`).
const fn is_case_sensitive_identifier_type(resolved_type: Option<PrimitiveType>) -> bool {
    matches!(
        resolved_type,
        Some(PrimitiveType::EntityId | PrimitiveType::NodeAddress)
    )
}

/// Returns true for ordered range comparison operators eligible for single-field range fusion.
const fn is_range_field_op(op: FieldFilterOp) -> bool {
    matches!(
        op,
        FieldFilterOp::Gt | FieldFilterOp::Gte | FieldFilterOp::Lt | FieldFilterOp::Lte
    )
}

/// Returns true when the active ruleset guarantees at most one occurrence and one scalar argument
/// for `field_name`, allowing conjunctive range bounds to fuse safely into one B-tree range seek.
fn is_single_value_schema_field(
    registry: &CompiledRegistry,
    target: QueryTarget,
    narrowed: NarrowedDirectives<'_>,
    explicit_block_directive: Option<&str>,
    field_name: &str,
) -> bool {
    let is_single =
        |rule: &FieldRule| rule.max_occurrences() == 1 && rule.argument_arity_bounds().1 == 1;
    if target == QueryTarget::Entities && explicit_block_directive.is_some() {
        return false;
    }
    if target == QueryTarget::Blocks {
        let Some(block_directive) = explicit_block_directive.or(narrowed.block_directive) else {
            return false;
        };
        if let Some(entity_directive) = narrowed.entity_directive {
            return resolve_effective_block_rule(registry, entity_directive, block_directive)
                .and_then(|rule| rule.field_by_name(field_name))
                .is_some_and(is_single);
        }
        let mut has_wildcard = false;
        for rule in registry
            .all_block_rules()
            .iter()
            .filter(|rule| rule.directive() == block_directive)
        {
            if matches!(rule.applies_to(), TargetSelector::Wildcard) {
                has_wildcard = true;
            }
            let Some(field_rule) = rule.field_by_name(field_name) else {
                return false;
            };
            if !is_single(field_rule) {
                return false;
            }
        }
        if !has_wildcard {
            return false;
        }
        return !has_ungoverned_closed_entity(registry, block_directive);
    }

    let Some(entity_directive) = narrowed.entity_directive else {
        return false;
    };
    registry
        .entity_rule(entity_directive)
        .and_then(|rule| rule.field_by_name(field_name))
        .is_some_and(is_single)
}

/// Computes exact half-open ASCII B-tree prefix bounds `[prefix/, prefix0)` for folder scoping.
fn folder_prefix_bounds(folder_prefix: &str) -> (String, String) {
    let mut lower = String::with_capacity(folder_prefix.len() + 1);
    lower.push_str(folder_prefix);
    lower.push('/');
    let mut upper = String::with_capacity(folder_prefix.len() + 1);
    upper.push_str(folder_prefix);
    upper.push('0');
    (lower, upper)
}

/// Merges `outer` narrowings with conjunctive directives found inside `children` of an `And` node,
/// keeping a directive only when all collected candidates agree.
fn narrow_directives_for_and<'a>(
    outer: NarrowedDirectives<'a>,
    children: &'a [ValidatedFilter],
) -> NarrowedDirectives<'a> {
    let mut entity_candidates: Vec<&str> = Vec::new();
    let mut block_candidates: Vec<&str> = Vec::new();
    if let Some(directive) = outer.entity_directive {
        entity_candidates.push(directive);
    }
    if let Some(directive) = outer.block_directive {
        block_candidates.push(directive);
    }
    for child in children {
        collect_conjunctive_directives(child, &mut entity_candidates, &mut block_candidates);
    }
    NarrowedDirectives {
        block_directive: unique_single_str(&block_candidates),
        entity_directive: unique_single_str(&entity_candidates),
    }
}

/// Resolves the active [`BlockRule`] for `(entity_directive, block_directive)`, enforcing
/// `BlocksMode::Closed` and explicit `allow_block` lists (`STRAT-RULESET-014`).
fn resolve_effective_block_rule<'a>(
    registry: &'a CompiledRegistry,
    entity_directive: &str,
    block_directive: &str,
) -> Option<&'a BlockRule> {
    let entity_rule = registry.entity_rule(entity_directive);
    let allow_wildcard = entity_rule.is_none_or(|rule| rule.blocks_mode() == BlocksMode::Open);
    if !allow_wildcard && entity_rule.is_some_and(|rule| !rule.allows_block(block_directive)) {
        return None;
    }
    registry.resolve_block_rule(entity_directive, block_directive, allow_wildcard)
}

/// Resolves the [`PrimitiveType`] of `(field_name, arg_slot)` from `registry`, returning `None`
/// for un-narrowed, dynamic, unknown, `AnyScalar`, or multi-typed fields so queries degrade
/// gracefully.
fn resolve_field_primitive_type(
    registry: &CompiledRegistry,
    target: QueryTarget,
    narrowed: NarrowedDirectives<'_>,
    explicit_block_directive: Option<&str>,
    field_name: &str,
    arg_slot: Option<usize>,
) -> Option<PrimitiveType> {
    let is_block_field = target == QueryTarget::Blocks || explicit_block_directive.is_some();
    if is_block_field {
        let block_directive = explicit_block_directive.or(narrowed.block_directive)?;
        if let Some(entity_directive) = narrowed.entity_directive {
            let rule = resolve_effective_block_rule(registry, entity_directive, block_directive)?;
            return resolve_slot_type(rule.field_by_name(field_name), rule.any_field(), arg_slot);
        }
        return resolve_global_block_field_type(registry, block_directive, field_name, arg_slot);
    }

    let entity_directive = narrowed.entity_directive?;
    let rule = registry.entity_rule(entity_directive)?;
    resolve_slot_type(rule.field_by_name(field_name), rule.any_field(), arg_slot)
}

/// Resolves a uniform [`PrimitiveType`] for `block_directive.field_name` across all entities
/// only when a wildcard `BlockRule` governs open/unrecognized entities, every rule for
/// `block_directive` agrees on the same concrete type, and no `blocks closed` entity allows
/// `block_directive` without an explicit `BlockRule`.
fn resolve_global_block_field_type(
    registry: &CompiledRegistry,
    block_directive: &str,
    field_name: &str,
    arg_slot: Option<usize>,
) -> Option<PrimitiveType> {
    let mut has_wildcard = false;
    let mut agreed: Option<PrimitiveType> = None;
    for rule in registry
        .all_block_rules()
        .iter()
        .filter(|rule| rule.directive() == block_directive)
    {
        if matches!(rule.applies_to(), TargetSelector::Wildcard) {
            has_wildcard = true;
        }
        let primitive_type =
            resolve_slot_type(rule.field_by_name(field_name), rule.any_field(), arg_slot)?;
        match agreed {
            None => agreed = Some(primitive_type),
            Some(existing) if existing == primitive_type => {}
            Some(_) => return None,
        }
    }
    if !has_wildcard || has_ungoverned_closed_entity(registry, block_directive) {
        return None;
    }
    agreed
}

/// Resolves the uniform [`PrimitiveType`] of `arg_slot` (or all declared slots when `None`)
/// from a named or wildcard field rule, returning `None` for unmatched, `AnyScalar`, or
/// heterogeneous slots.
fn resolve_slot_type(
    named: Option<&FieldRule>,
    wildcard: Option<&WildcardFieldRule>,
    arg_slot: Option<usize>,
) -> Option<PrimitiveType> {
    let (fixed_args, rest_arg) = if let Some(rule) = named {
        (rule.fixed_args(), rule.rest_arg())
    } else {
        let any = wildcard?;
        (any.fixed_args(), any.rest_arg())
    };

    let resolved = match arg_slot {
        Some(slot_index) => fixed_args
            .get(slot_index)
            .or(rest_arg)
            .map(ArgSlotRule::primitive_type),
        None => consensus_type(
            fixed_args
                .iter()
                .chain(rest_arg)
                .map(ArgSlotRule::primitive_type),
        ),
    };
    match resolved {
        Some(PrimitiveType::AnyScalar) | None => None,
        Some(primitive_type) => Some(primitive_type),
    }
}

/// Returns whether a text comparison should use exact `BINARY` collation instead of `COLLATE NOCASE`.
fn should_use_binary_collation(
    resolved_type: Option<PrimitiveType>,
    case_sensitive: Option<bool>,
) -> bool {
    if is_case_sensitive_identifier_type(resolved_type) {
        return true;
    }
    if let Some(explicit) = case_sensitive {
        return explicit;
    }
    matches!(
        resolved_type,
        Some(
            PrimitiveType::Date
                | PrimitiveType::UtcTimestamp
                | PrimitiveType::Enum
                | PrimitiveType::Ident
                | PrimitiveType::Semver
        )
    )
}

/// Returns `Some(value)` iff `items` is non-empty and every entry is identical.
fn unique_single_str<'a>(items: &[&'a str]) -> Option<&'a str> {
    let &first = items.first()?;
    if items.iter().all(|&item| item == first) {
        Some(first)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use stratomicon_library::nom_base::parse_nom_base_str;
    use stratomicon_ruleset::{compile, RulesetInput, RulesetOrigin};

    use crate::query_engine::model::{QueryFilter, QuerySort, VaultQuery};
    use crate::query_engine::validate::validate_query;

    use super::*;

    const TASK_RULESET: &str = r"NOM 1.0.0

ruleset 9tAsKrS001 2026-12-23T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace acme

    entity_rule ent-task 2026-12-23T00:00:00Z {
        directive acme::task
        blocks open
        field status {
            name status
            cardinality 1 1
            arg 1 {
                type enum
                values open in_progress done
            }
        }
        field priority {
            name priority
            cardinality 0 1
            arg 1 {
                type int
                range 1 10
            }
        }
        field due_date {
            name due_date
            cardinality 0 1
            arg 1 {
                type date
            }
        }
    }
}
";

    fn task_registry() -> CompiledRegistry {
        let ast = parse_nom_base_str(TASK_RULESET).expect("parse ruleset");
        compile(&[RulesetInput {
            file_node: &ast,
            origin: RulesetOrigin::External,
            verified_namespace: "acme",
        }])
        .expect("compile ruleset")
    }

    #[test]
    fn compiler_never_interpolates_user_values_into_sql_and_uses_schema_types() {
        let registry = task_registry();
        let injection_payload = "' OR 1=1; DROP TABLE entities; --";
        let query = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "acme::task".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "priority".to_owned(),
                        op: FieldFilterOp::Gte,
                        value: Some(QueryValue::Int(2)),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "assignee".to_owned(),
                        op: FieldFilterOp::Contains,
                        value: Some(QueryValue::String(injection_payload.to_owned())),
                        values: None,
                    },
                ],
            }),
            sort: vec![QuerySort {
                block_directive: None,
                by: QuerySortBy::Field,
                direction: super::super::model::QuerySortDirection::Asc,
                field: Some("priority".to_owned()),
            }],
            ..VaultQuery::default()
        };

        let validated = validate_query(&query).expect("valid query");
        let compiled = compile_query(&validated, &registry).expect("compile query");

        assert!(
            !compiled.select_sql.contains("DROP TABLE")
                && !compiled.select_sql.contains("acme::task")
                && !compiled.select_sql.contains("priority")
                && !compiled.select_sql.contains("assignee"),
            "SQL text must never contain user-supplied identifiers or filter values: {}",
            compiled.select_sql
        );
        assert!(
            compiled.select_sql.contains("f.value_num >= ?"),
            "int schema field must compile to numeric value_num comparison: {}",
            compiled.select_sql
        );
        assert!(
            compiled.select_sql.contains("fs.value_num"),
            "int schema sort field must sort by value_num: {}",
            compiled.select_sql
        );
        assert!(
            compiled.select_sql.contains("ORDER BY") && compiled.select_sql.contains(", e.id ASC"),
            "entity sort must always end with deterministic e.id ASC tie-breaker"
        );
    }

    #[test]
    fn compiler_rejects_invalid_date_against_date_schema_field() {
        let registry = task_registry();
        let query = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "acme::task".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "due_date".to_owned(),
                        op: FieldFilterOp::Lte,
                        value: Some(QueryValue::String("not-a-date".to_owned())),
                        values: None,
                    },
                ],
            }),
            ..VaultQuery::default()
        };
        let validated = validate_query(&query).expect("syntactically valid query");
        assert!(matches!(
            compile_query(&validated, &registry),
            Err(CoreError::InvalidQuery { .. })
        ));
    }

    #[test]
    fn compiler_fuses_single_value_schema_ranges_and_keeps_multivalue_fields_separate() {
        let registry = task_registry();

        // Single-value schema field (`due_date`, cardinality 0..1) fuses into ONE semi-join.
        let fused_query = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "acme::task".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "due_date".to_owned(),
                        op: FieldFilterOp::Gte,
                        value: Some(QueryValue::String("2026-01-01".to_owned())),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "due_date".to_owned(),
                        op: FieldFilterOp::Lte,
                        value: Some(QueryValue::String("2026-12-31".to_owned())),
                        values: None,
                    },
                ],
            }),
            ..VaultQuery::default()
        };
        let compiled =
            compile_query(&validate_query(&fused_query).expect("val"), &registry).expect("cmp");
        assert_eq!(
            compiled.select_sql.matches("FROM entity_fields f").count(),
            1,
            "single-value schema field range must fuse into one subquery: {}",
            compiled.select_sql
        );
        assert!(
            compiled
                .select_sql
                .contains("f.value_plain >= ? AND f.value_plain <= ?"),
            "{}",
            compiled.select_sql
        );

        // Dynamic/unknown field stays separate so multi-valued cross-row semantics remain intact.
        let dynamic_query = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "acme::task".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "dynamic_score".to_owned(),
                        op: FieldFilterOp::Gte,
                        value: Some(QueryValue::Int(1)),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "dynamic_score".to_owned(),
                        op: FieldFilterOp::Lte,
                        value: Some(QueryValue::Int(5)),
                        values: None,
                    },
                ],
            }),
            ..VaultQuery::default()
        };
        let compiled_dyn =
            compile_query(&validate_query(&dynamic_query).expect("val"), &registry).expect("cmp");
        assert_eq!(
            compiled_dyn
                .select_sql
                .matches("FROM entity_fields f")
                .count(),
            2,
            "dynamic/unconstrained field ranges must not fuse across rows: {}",
            compiled_dyn.select_sql
        );
    }

    const DOCUMENT_AND_EXTENDED_RULESET: &str = r"NOM 1.0.0

ruleset 9eXtRs0001 2026-12-23T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace core

    entity_rule ent-doc 2026-12-23T00:00:00Z {
        directive document
        blocks open
    }

    entity_rule ent-widget 2026-12-23T00:00:00Z {
        directive widget
        blocks open
        field meta {
            name meta
            cardinality 0 1
            arg 1 {
                type any_scalar
            }
        }
        field project {
            name project
            cardinality 0 1
            arg 1 {
                type entity_id
            }
        }
        field anchor {
            name anchor
            cardinality 0 1
            arg 1 {
                type node_address
            }
        }
    }

    entity_rule ent-closed 2026-12-23T00:00:00Z {
        directive closed_note
        blocks closed
        allow_block wild_meta 0 10
    }

    block_rule blk-heading 2026-12-23T00:00:00Z {
        directive heading
        applies_to document
        field level {
            name level
            cardinality 1 1
            arg 1 {
                type int
                range 1 6
            }
        }
    }

    block_rule blk-properties 2026-12-23T00:00:00Z {
        directive properties
        applies_to document
        any_field entry {
            cardinality 0 256
            unique_keys true
            arg 1 {
                type string
            }
        }
    }

    block_rule blk-checklist 2026-12-23T00:00:00Z {
        directive checklist
        applies_to document
        field item {
            name item
            cardinality 0 256
            arg 1 {
                type bool
            }
            arg 2 {
                type string
            }
        }
    }

    block_rule blk-wild-meta 2026-12-23T00:00:00Z {
        directive wild_meta
        applies_to *
        field score {
            name score
            cardinality 0 1
            arg 1 {
                type int
            }
        }
    }

    block_rule blk-global-tag 2026-12-23T00:00:00Z {
        directive global_badge
        applies_to *
        field rank {
            name rank
            cardinality 0 1
            arg 1 {
                type int
            }
        }
    }
}
";

    fn extended_registry() -> CompiledRegistry {
        let ast = parse_nom_base_str(DOCUMENT_AND_EXTENDED_RULESET).expect("parse extended");
        compile(&[RulesetInput {
            file_node: &ast,
            origin: RulesetOrigin::Core,
            verified_namespace: "core",
        }])
        .expect("compile extended")
    }

    #[test]
    fn compiler_does_not_fuse_entity_block_directive_ranges_or_ungoverned_block_ranges() {
        let registry = extended_registry();

        // Entities + explicit block_directive must NOT fuse ranges across distinct top-level blocks.
        let entity_block_range = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "document".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: Some("heading".to_owned()),
                        case_sensitive: None,
                        field: "level".to_owned(),
                        op: FieldFilterOp::Lte,
                        value: Some(QueryValue::Int(1)),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: Some("heading".to_owned()),
                        case_sensitive: None,
                        field: "level".to_owned(),
                        op: FieldFilterOp::Gte,
                        value: Some(QueryValue::Int(4)),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Entities,
            ..VaultQuery::default()
        };
        let compiled_entity_range = compile_query(
            &validate_query(&entity_block_range).expect("validate entity block range"),
            &registry,
        )
        .expect("compile entity block range");
        assert_eq!(
            compiled_entity_range
                .select_sql
                .matches("FROM block_fields f")
                .count(),
            2,
            "entities block_directive ranges must not fuse across multiple blocks: {}",
            compiled_entity_range.select_sql
        );

        // Blocks without EntityType and without wildcard BlockRule must NOT fuse across untargeted entities.
        let unnarrowed_explicit_block_range = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::BlockType {
                        directive: "heading".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "level".to_owned(),
                        op: FieldFilterOp::Lte,
                        value: Some(QueryValue::Int(1)),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "level".to_owned(),
                        op: FieldFilterOp::Gte,
                        value: Some(QueryValue::Int(4)),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        let compiled_explicit = compile_query(
            &validate_query(&unnarrowed_explicit_block_range).expect("validate explicit"),
            &registry,
        )
        .expect("compile explicit");
        assert_eq!(
            compiled_explicit
                .select_sql
                .matches("FROM block_fields f")
                .count(),
            2,
            "un-narrowed block range without wildcard rule must not fuse: {}",
            compiled_explicit.select_sql
        );

        // Blocks without EntityType WITH wildcard BlockRule and no ungoverned closed entity CAN fuse.
        let unnarrowed_wildcard_block_range = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::BlockType {
                        directive: "global_badge".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "rank".to_owned(),
                        op: FieldFilterOp::Gte,
                        value: Some(QueryValue::Int(1)),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "rank".to_owned(),
                        op: FieldFilterOp::Lte,
                        value: Some(QueryValue::Int(5)),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        let compiled_wildcard = compile_query(
            &validate_query(&unnarrowed_wildcard_block_range).expect("validate wildcard"),
            &registry,
        )
        .expect("compile wildcard");
        assert_eq!(
            compiled_wildcard
                .select_sql
                .matches("FROM block_fields f")
                .count(),
            1,
            "wildcard-governed single-value block range should fuse safely: {}",
            compiled_wildcard.select_sql
        );

        // Blocks narrowed to `closed_note` must NOT inherit wildcard `wild_meta` for range fusion.
        let closed_block_range = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "closed_note".to_owned(),
                    },
                    QueryFilter::BlockType {
                        directive: "wild_meta".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "score".to_owned(),
                        op: FieldFilterOp::Lte,
                        value: Some(QueryValue::Int(1)),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "score".to_owned(),
                        op: FieldFilterOp::Gte,
                        value: Some(QueryValue::Int(4)),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        let compiled_closed = compile_query(
            &validate_query(&closed_block_range).expect("validate closed"),
            &registry,
        )
        .expect("compile closed");
        assert_eq!(
            compiled_closed
                .select_sql
                .matches("FROM block_fields f")
                .count(),
            2,
            "closed entity must not inherit wildcard block rule for range fusion: {}",
            compiled_closed.select_sql
        );
    }

    #[test]
    fn compiler_handles_heterogeneous_multi_arg_fields_without_arg_index() {
        let registry = extended_registry();

        let contains_query = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::BlockType {
                        directive: "checklist".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "item".to_owned(),
                        op: FieldFilterOp::Contains,
                        value: Some(QueryValue::String("milk".to_owned())),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        let compiled = compile_query(
            &validate_query(&contains_query).expect("validate checklist contains"),
            &registry,
        )
        .expect("heterogeneous checklist.item must accept string contains without arg_index");
        assert!(
            compiled.select_sql.contains("unicode_lower(f.value_plain)"),
            "expected string contains predicate: {}",
            compiled.select_sql
        );

        // Explicit arg_index 0 enforces Bool schema type when narrowed to `document` matching `blk-checklist`.
        let bad_slot_zero = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "document".to_owned(),
                    },
                    QueryFilter::BlockType {
                        directive: "checklist".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: Some(0),
                        block_directive: None,
                        case_sensitive: None,
                        field: "item".to_owned(),
                        op: FieldFilterOp::Contains,
                        value: Some(QueryValue::String("milk".to_owned())),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        assert!(matches!(
            compile_query(
                &validate_query(&bad_slot_zero).expect("validate slot 0"),
                &registry
            ),
            Err(CoreError::InvalidQuery { .. })
        ));
    }

    #[test]
    fn compiler_handles_any_scalar_filters_and_typed_sort() {
        let registry = extended_registry();

        let numeric_filter = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "widget".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "meta".to_owned(),
                        op: FieldFilterOp::Gt,
                        value: Some(QueryValue::Int(5)),
                        values: None,
                    },
                ],
            }),
            sort: vec![QuerySort {
                block_directive: None,
                by: QuerySortBy::Field,
                direction: super::super::model::QuerySortDirection::Asc,
                field: Some("meta".to_owned()),
            }],
            ..VaultQuery::default()
        };
        let compiled = compile_query(
            &validate_query(&numeric_filter).expect("validate any_scalar"),
            &registry,
        )
        .expect("any_scalar must accept Int filter");
        assert!(
            compiled.select_sql.contains("f.value_num > ?"),
            "any_scalar Int filter must compare value_num: {}",
            compiled.select_sql
        );
        assert!(
            compiled
                .select_sql
                .contains("CASE WHEN fs.value_num IS NOT NULL THEN fs.value_num"),
            "any_scalar sort must use typed CASE expression: {}",
            compiled.select_sql
        );

        let bool_in_filter = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "widget".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "meta".to_owned(),
                        op: FieldFilterOp::In,
                        value: None,
                        values: Some(vec![QueryValue::Bool(true), QueryValue::Bool(false)]),
                    },
                ],
            }),
            ..VaultQuery::default()
        };
        let compiled_in = compile_query(
            &validate_query(&bool_in_filter).expect("validate any_scalar bool in"),
            &registry,
        )
        .expect("any_scalar must accept Bool In filter");
        assert!(
            compiled_in.select_sql.contains("f.value_bool IN (?,?)"),
            "any_scalar Bool In filter must use value_bool: {}",
            compiled_in.select_sql
        );
    }

    #[test]
    fn compiler_enforces_binary_collation_for_entity_id_and_scopes_top_level_block_fields() {
        let registry = extended_registry();

        // Defense in depth: EntityId must always use BINARY collation even with case_sensitive: Some(false).
        let entity_id_query = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "widget".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: Some(false),
                        field: "project".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("000000000A".to_owned())),
                        values: None,
                    },
                ],
            }),
            ..VaultQuery::default()
        };
        let compiled_entity_id = compile_query(
            &validate_query(&entity_id_query).expect("validate entity_id query"),
            &registry,
        )
        .expect("compile entity_id query");
        assert!(
            !compiled_entity_id.count_sql.contains("COLLATE NOCASE")
                && compiled_entity_id
                    .select_sql
                    .contains("AND f.value_plain = ?)"),
            "entity_id filter must not use COLLATE NOCASE: {}",
            compiled_entity_id.count_sql
        );

        let node_address_query = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "widget".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: Some(false),
                        field: "anchor".to_owned(),
                        op: FieldFilterOp::In,
                        value: None,
                        values: Some(vec![
                            QueryValue::String("000000000A:b1".to_owned()),
                            QueryValue::String("000000000B:b2".to_owned()),
                        ]),
                    },
                ],
            }),
            ..VaultQuery::default()
        };
        let compiled_node_address = compile_query(
            &validate_query(&node_address_query).expect("validate node_address query"),
            &registry,
        )
        .expect("compile node_address query");
        assert!(
            !compiled_node_address.count_sql.contains("COLLATE NOCASE")
                && compiled_node_address
                    .select_sql
                    .contains("AND f.value_plain IN (?,?)"),
            "node_address filter must not use COLLATE NOCASE: {}",
            compiled_node_address.count_sql
        );

        // Entities + block_directive filter and sort must restrict to Top-Level Blocks.
        let top_level_only = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: Some("properties".to_owned()),
                        case_sensitive: None,
                        field: "status".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("open".to_owned())),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: Some("properties".to_owned()),
                        case_sensitive: None,
                        field: "owner".to_owned(),
                        op: FieldFilterOp::Neq,
                        value: Some(QueryValue::String("nobody".to_owned())),
                        values: None,
                    },
                ],
            }),
            sort: vec![QuerySort {
                block_directive: Some("properties".to_owned()),
                by: QuerySortBy::Field,
                direction: super::super::model::QuerySortDirection::Asc,
                field: Some("status".to_owned()),
            }],
            target: QueryTarget::Entities,
            ..VaultQuery::default()
        };
        let compiled_top = compile_query(
            &validate_query(&top_level_only).expect("validate top-level block_directive"),
            &registry,
        )
        .expect("compile top-level block_directive");
        assert!(
            compiled_top
                .select_sql
                .contains("INSTR(f.block_path, ':') = 0"),
            "entities block_directive filter must exclude nested sub-blocks: {}",
            compiled_top.select_sql
        );
        assert!(
            compiled_top
                .select_sql
                .contains("INSTR(fs.block_path, ':') = 0"),
            "entities block_directive sort must exclude nested sub-blocks: {}",
            compiled_top.select_sql
        );
    }

    #[test]
    fn compiler_isolates_entity_narrowed_block_rules_and_narrows_nested_and_with_any_field() {
        let registry = extended_registry();

        // Unknown entity with custom `heading` block must NOT inherit `document`'s `blk-heading`.
        let custom_heading = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "custom_note".to_owned(),
                    },
                    QueryFilter::BlockType {
                        directive: "heading".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "level".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("senior".to_owned())),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        compile_query(
            &validate_query(&custom_heading).expect("validate custom heading"),
            &registry,
        )
        .expect("custom_note heading must not inherit document blk-heading");

        // Closed entity with `allow_block wild_meta` must NOT inherit wildcard `blk-wild-meta`.
        let closed_wild = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "closed_note".to_owned(),
                    },
                    QueryFilter::BlockType {
                        directive: "wild_meta".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "score".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("high".to_owned())),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        compile_query(
            &validate_query(&closed_wild).expect("validate closed wild"),
            &registry,
        )
        .expect("closed_note must not inherit wildcard block rule");

        // Nested And inside Or narrows each branch AND un-narrowed query respects properties.any_field.
        let or_nested = VaultQuery {
            filter: Some(QueryFilter::Or {
                filters: vec![
                    QueryFilter::And {
                        filters: vec![
                            QueryFilter::BlockType {
                                directive: "heading".to_owned(),
                            },
                            QueryFilter::Field {
                                arg_index: None,
                                block_directive: None,
                                case_sensitive: None,
                                field: "level".to_owned(),
                                op: FieldFilterOp::Eq,
                                value: Some(QueryValue::Int(1)),
                                values: None,
                            },
                        ],
                    },
                    QueryFilter::And {
                        filters: vec![
                            QueryFilter::BlockType {
                                directive: "properties".to_owned(),
                            },
                            QueryFilter::Field {
                                arg_index: None,
                                block_directive: None,
                                case_sensitive: None,
                                field: "level".to_owned(),
                                op: FieldFilterOp::Eq,
                                value: Some(QueryValue::String("senior".to_owned())),
                                values: None,
                            },
                        ],
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        compile_query(
            &validate_query(&or_nested).expect("validate nested or"),
            &registry,
        )
        .expect("nested And inside Or must respect narrowed properties block rule");

        let unnarrowed_level = VaultQuery {
            filter: Some(QueryFilter::Field {
                arg_index: None,
                block_directive: None,
                case_sensitive: None,
                field: "level".to_owned(),
                op: FieldFilterOp::Eq,
                value: Some(QueryValue::String("2".to_owned())),
                values: None,
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        let compiled_unnarrowed = compile_query(
            &validate_query(&unnarrowed_level).expect("validate unnarrowed"),
            &registry,
        )
        .expect("unnarrowed block level query must include properties.any_field in consensus");
        assert!(
            compiled_unnarrowed.select_sql.contains("f.value_plain = ?"),
            "unnarrowed string level query must compare value_plain, not coerce to value_num: {}",
            compiled_unnarrowed.select_sql
        );
    }

    #[test]
    fn compiler_leaves_unnarrowed_block_and_entity_fields_dynamically_typed() {
        let extended = extended_registry();

        // Un-narrowed Blocks queries (with or without EntityType) must NOT inherit blk-properties.any_field.
        for filter_with_entity in [false, true] {
            let score_filter = QueryFilter::Field {
                arg_index: None,
                block_directive: None,
                case_sensitive: None,
                field: "score".to_owned(),
                op: FieldFilterOp::Gte,
                value: Some(QueryValue::Int(10)),
                values: None,
            };
            let enabled_filter = QueryFilter::Field {
                arg_index: None,
                block_directive: None,
                case_sensitive: None,
                field: "enabled".to_owned(),
                op: FieldFilterOp::Eq,
                value: Some(QueryValue::Bool(true)),
                values: None,
            };
            let mut filters = vec![score_filter, enabled_filter];
            if filter_with_entity {
                filters.insert(
                    0,
                    QueryFilter::EntityType {
                        directive: "document".to_owned(),
                    },
                );
            }
            let block_query = VaultQuery {
                filter: Some(QueryFilter::And { filters }),
                sort: vec![QuerySort {
                    block_directive: None,
                    by: QuerySortBy::Field,
                    direction: super::super::model::QuerySortDirection::Asc,
                    field: Some("score".to_owned()),
                }],
                target: QueryTarget::Blocks,
                ..VaultQuery::default()
            };
            let compiled = compile_query(
                &validate_query(&block_query).expect("validate unnarrowed block query"),
                &extended,
            )
            .expect("unnarrowed block query must accept Int and Bool filters");
            assert!(
                compiled.select_sql.contains("f.value_num >= ?"),
                "unnarrowed block Int filter must compare value_num: {}",
                compiled.select_sql
            );
            assert!(
                compiled.select_sql.contains("f.value_bool = ?"),
                "unnarrowed block Bool filter must compare value_bool: {}",
                compiled.select_sql
            );
            assert!(
                compiled
                    .select_sql
                    .contains("CASE WHEN fs.value_num IS NOT NULL THEN fs.value_num"),
                "unnarrowed block field sort must use numeric-aware CASE expression: {}",
                compiled.select_sql
            );
        }

        // Un-narrowed Entities query must NOT inherit widget.project (EntityId) and override case_sensitive: Some(false).
        let unnarrowed_entity_project = VaultQuery {
            filter: Some(QueryFilter::Field {
                arg_index: None,
                block_directive: None,
                case_sensitive: Some(false),
                field: "project".to_owned(),
                op: FieldFilterOp::Eq,
                value: Some(QueryValue::String("weekly review".to_owned())),
                values: None,
            }),
            target: QueryTarget::Entities,
            ..VaultQuery::default()
        };
        let compiled_project = compile_query(
            &validate_query(&unnarrowed_entity_project).expect("validate entity project"),
            &extended,
        )
        .expect("compile unnarrowed entity project");
        assert!(
            compiled_project
                .select_sql
                .contains("f.value_plain = ? COLLATE NOCASE"),
            "unnarrowed entity query must honor case_sensitive: Some(false): {}",
            compiled_project.select_sql
        );

        // Un-narrowed Entities query must NOT inherit acme::task.priority (Int).
        let tasks = task_registry();
        let unnarrowed_priority = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "priority".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("high".to_owned())),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "priority".to_owned(),
                        op: FieldFilterOp::Contains,
                        value: Some(QueryValue::String("hi".to_owned())),
                        values: None,
                    },
                ],
            }),
            sort: vec![QuerySort {
                block_directive: None,
                by: QuerySortBy::Field,
                direction: super::super::model::QuerySortDirection::Asc,
                field: Some("priority".to_owned()),
            }],
            target: QueryTarget::Entities,
            ..VaultQuery::default()
        };
        let compiled_priority = compile_query(
            &validate_query(&unnarrowed_priority).expect("validate unnarrowed priority"),
            &tasks,
        )
        .expect("unnarrowed entity priority query must accept string Eq and Contains");
        assert!(
            compiled_priority
                .select_sql
                .contains("f.value_plain = ? COLLATE NOCASE"),
            "unnarrowed entity priority Eq string must compare value_plain: {}",
            compiled_priority.select_sql
        );
        assert!(
            compiled_priority
                .select_sql
                .contains("CASE WHEN fs.value_num IS NOT NULL THEN fs.value_num"),
            "unnarrowed entity priority sort must use typed CASE expression: {}",
            compiled_priority.select_sql
        );
    }

    #[test]
    fn compiler_guards_block_directive_type_inference_without_entity_type() {
        let registry = extended_registry();

        // 1. Scoped block_rule (`blk-heading`, `applies_to document`) without EntityType must NOT force Int.
        let scoped_heading_blocks = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::BlockType {
                        directive: "heading".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "level".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("2".to_owned())),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "level".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("senior".to_owned())),
                        values: None,
                    },
                ],
            }),
            sort: vec![QuerySort {
                block_directive: None,
                by: QuerySortBy::Field,
                direction: super::super::model::QuerySortDirection::Asc,
                field: Some("level".to_owned()),
            }],
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        let compiled_scoped = compile_query(
            &validate_query(&scoped_heading_blocks).expect("validate scoped heading"),
            &registry,
        )
        .expect("BlockType(heading) without EntityType must accept string values");
        assert!(
            compiled_scoped
                .select_sql
                .contains("f.value_plain = ? COLLATE NOCASE")
                && !compiled_scoped.select_sql.contains("f.value_num"),
            "scoped BlockType(heading) string query must compare value_plain, not value_num: {}",
            compiled_scoped.select_sql
        );
        assert!(
            compiled_scoped
                .select_sql
                .contains("CASE WHEN fs.value_num IS NOT NULL THEN fs.value_num"),
            "scoped BlockType(heading) sort without EntityType must use CASE expression: {}",
            compiled_scoped.select_sql
        );

        // 2. Wildcard block_rule (`wild_meta`, `applies_to *`) WITH ungoverned closed entity (`closed_note`)
        //    must NOT force Int without EntityType.
        let ungoverned_closed_block = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::BlockType {
                        directive: "wild_meta".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "score".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("high".to_owned())),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        let compiled_closed = compile_query(
            &validate_query(&ungoverned_closed_block).expect("validate wild_meta"),
            &registry,
        )
        .expect("wild_meta allowed on closed_note without explicit rule must accept strings");
        assert!(
            compiled_closed
                .select_sql
                .contains("f.value_plain = ? COLLATE NOCASE"),
            "ungoverned closed wild_meta must compare value_plain: {}",
            compiled_closed.select_sql
        );

        // 3. Global wildcard block_rule (`global_badge`, `applies_to *`) with NO ungoverned closed entity
        //    DOES enforce Int even without EntityType.
        let global_badge_bad = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::BlockType {
                        directive: "global_badge".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "rank".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("high".to_owned())),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        assert!(
            matches!(
                compile_query(
                    &validate_query(&global_badge_bad).expect("validate global_badge"),
                    &registry
                ),
                Err(CoreError::InvalidQuery { .. })
            ),
            "globally governed wildcard block rule must still enforce Int type"
        );

        // 4. Entities + block_directive("heading") without EntityType must also degrade to dynamic typing.
        let entity_scoped_heading = VaultQuery {
            filter: Some(QueryFilter::Field {
                arg_index: None,
                block_directive: Some("heading".to_owned()),
                case_sensitive: None,
                field: "level".to_owned(),
                op: FieldFilterOp::Eq,
                value: Some(QueryValue::String("senior".to_owned())),
                values: None,
            }),
            target: QueryTarget::Entities,
            ..VaultQuery::default()
        };
        let compiled_entity_heading = compile_query(
            &validate_query(&entity_scoped_heading).expect("validate entity scoped heading"),
            &registry,
        )
        .expect("Entities + block_directive(heading) without EntityType must accept strings");
        assert!(
            compiled_entity_heading
                .select_sql
                .contains("f.value_plain = ? COLLATE NOCASE"),
            "Entities + block_directive(heading) without EntityType must compare value_plain: {}",
            compiled_entity_heading.select_sql
        );

        // 5. Unknown field on a globally governed wildcard block rule degrades cleanly to dynamic typing.
        let global_badge_unknown_field = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::BlockType {
                        directive: "global_badge".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "custom_label".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("featured".to_owned())),
                        values: None,
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        let compiled_unknown = compile_query(
            &validate_query(&global_badge_unknown_field)
                .expect("validate global_badge unknown field"),
            &registry,
        )
        .expect("unknown field on wildcard block rule must degrade cleanly");
        assert!(
            compiled_unknown
                .select_sql
                .contains("f.value_plain = ? COLLATE NOCASE"),
            "unknown field on wildcard block rule must compare value_plain: {}",
            compiled_unknown.select_sql
        );

        // 6. Outer EntityType("document") + Or of nested And branches narrows each branch independently.
        let document_or_nested = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "document".to_owned(),
                    },
                    QueryFilter::Or {
                        filters: vec![
                            QueryFilter::And {
                                filters: vec![
                                    QueryFilter::BlockType {
                                        directive: "heading".to_owned(),
                                    },
                                    QueryFilter::Field {
                                        arg_index: None,
                                        block_directive: None,
                                        case_sensitive: None,
                                        field: "level".to_owned(),
                                        op: FieldFilterOp::Eq,
                                        value: Some(QueryValue::Int(1)),
                                        values: None,
                                    },
                                ],
                            },
                            QueryFilter::And {
                                filters: vec![
                                    QueryFilter::BlockType {
                                        directive: "properties".to_owned(),
                                    },
                                    QueryFilter::Field {
                                        arg_index: None,
                                        block_directive: None,
                                        case_sensitive: None,
                                        field: "level".to_owned(),
                                        op: FieldFilterOp::Eq,
                                        value: Some(QueryValue::String("senior".to_owned())),
                                        values: None,
                                    },
                                ],
                            },
                        ],
                    },
                ],
            }),
            target: QueryTarget::Blocks,
            ..VaultQuery::default()
        };
        let compiled_document_or = compile_query(
            &validate_query(&document_or_nested).expect("validate document or nested"),
            &registry,
        )
        .expect("document Or with heading and properties branches must compile");
        assert!(
            compiled_document_or.select_sql.contains("f.value_num = ?")
                && compiled_document_or
                    .select_sql
                    .contains("f.value_plain = ? COLLATE NOCASE"),
            "document Or branches must narrow heading.level to value_num and properties.level to value_plain: {}",
            compiled_document_or.select_sql
        );
    }

    #[test]
    fn compiler_enforces_base62_case_sensitivity_for_contains_on_entity_id_and_node_address() {
        let registry = extended_registry();

        for field_name in ["project", "anchor"] {
            for case_sensitive in [None, Some(false)] {
                let query = VaultQuery {
                    filter: Some(QueryFilter::And {
                        filters: vec![
                            QueryFilter::EntityType {
                                directive: "widget".to_owned(),
                            },
                            QueryFilter::Field {
                                arg_index: None,
                                block_directive: None,
                                case_sensitive,
                                field: field_name.to_owned(),
                                op: FieldFilterOp::Contains,
                                value: Some(QueryValue::String("000000000A".to_owned())),
                                values: None,
                            },
                        ],
                    }),
                    ..VaultQuery::default()
                };
                let compiled = compile_query(
                    &validate_query(&query).expect("validate base62 contains"),
                    &registry,
                )
                .expect("compile base62 contains");
                assert!(
                    compiled.select_sql.contains("INSTR(f.value_plain, ?) > 0")
                        && !compiled.select_sql.contains("unicode_lower"),
                    "field `{field_name}` (case_sensitive={case_sensitive:?}) must enforce exact Base62 INSTR matching: {}",
                    compiled.select_sql
                );
            }
        }
    }
}
