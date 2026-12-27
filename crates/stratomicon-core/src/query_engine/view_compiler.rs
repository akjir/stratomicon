// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic compiler translating validated [`DeclarativeViewSpec`] definitions into
//! resource-bounded Step 14 [`VaultQuery`] specifications.

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_plugin::{
    is_builtin_view_field, DeclarativeFilterOp, DeclarativeFilterValue, DeclarativeSortBy,
    DeclarativeSortDirection, DeclarativeViewFilterSpec, DeclarativeViewSortSpec,
    DeclarativeViewSpec, DeclarativeViewTarget,
};

use crate::error::CoreError;
use crate::query_engine::model::{
    BlockFieldProjection, FieldFilterOp, QueryFilter, QueryPagination, QuerySort, QuerySortBy,
    QuerySortDirection, QueryTarget, QueryValue, VaultQuery,
};
use crate::query_engine::validate::validate_query;

/// Runtime user-interaction overrides layered deterministically over a declarative view's base query.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct DeclarativeViewQueryOverrides {
    /// Optional opaque pagination cursor (`offset:<N>`), superseding `offset` when present.
    pub cursor: Option<String>,
    /// Optional runtime user filter combined with base source filters via logical `AND`.
    pub extra_filter: Option<QueryFilter>,
    /// Optional explicit page size override (`1..=200`), defaulting to `view.page_size`.
    pub limit: Option<usize>,
    /// Optional explicit 0-based result offset.
    pub offset: Option<usize>,
    /// Optional active user sort clauses overriding `view.source.sorts` when non-empty.
    pub sort: Option<Vec<QuerySort>>,
}

/// Compiles a validated [`DeclarativeViewSpec`] and optional runtime [`DeclarativeViewQueryOverrides`]
/// deterministically into a validated Step 14 [`VaultQuery`].
///
/// # Errors
///
/// Returns [`CoreError::Plugin`] if `view` fails declarative view validation, or
/// [`CoreError::InvalidQuery`] if the compiled query violates Step 14 query engine invariants.
pub fn compile_declarative_view_query(
    view: &DeclarativeViewSpec,
    overrides: &DeclarativeViewQueryOverrides,
) -> Result<VaultQuery, CoreError> {
    view.validate()?;

    let target = map_target(view.source.target);
    let filter = build_combined_filter(view, overrides.extra_filter.as_ref());
    let sort = build_sort_clauses(view, overrides.sort.as_deref());
    let select_fields = collect_projected_fields(view);
    let select_block_fields = collect_projected_block_fields(view);
    let pagination = QueryPagination {
        cursor: overrides.cursor.clone(),
        limit: Some(overrides.limit.unwrap_or(view.page_size as usize)),
        offset: overrides.offset,
    };

    let query = VaultQuery {
        filter,
        pagination,
        select_block_fields,
        select_fields: Some(select_fields),
        sort,
        target,
    };
    let _ = validate_query(&query)?;
    Ok(query)
}

/// Composes source entity/block/path/field filters and optional runtime filter with logical `AND`.
fn build_combined_filter(
    view: &DeclarativeViewSpec,
    extra_filter: Option<&QueryFilter>,
) -> Option<QueryFilter> {
    let mut clauses = Vec::with_capacity(view.source.filters.len() + 4);
    if let Some(directive) = &view.source.entity_type {
        clauses.push(QueryFilter::EntityType {
            directive: directive.clone(),
        });
    }
    if let Some(directive) = &view.source.block_type {
        clauses.push(QueryFilter::BlockType {
            directive: directive.clone(),
        });
    }
    if let Some(prefix) = &view.source.path_prefix {
        clauses.push(QueryFilter::PathPrefix {
            prefix: prefix.clone(),
        });
    }
    for source_filter in &view.source.filters {
        clauses.push(map_field_filter(source_filter));
    }
    if let Some(runtime_filter) = extra_filter {
        clauses.push(runtime_filter.clone());
    }

    match clauses.len() {
        0 => None,
        1 => clauses.pop(),
        _ => Some(QueryFilter::And { filters: clauses }),
    }
}

/// Resolves active sort clauses, preferring non-empty runtime user sort overrides over base sorts.
fn build_sort_clauses(
    view: &DeclarativeViewSpec,
    override_sort: Option<&[QuerySort]>,
) -> Vec<QuerySort> {
    if let Some(sorts) = override_sort {
        if !sorts.is_empty() {
            return sorts.to_vec();
        }
    }
    view.source.sorts.iter().map(map_sort).collect()
}

/// Collects deduplicated Top-Level Block field projections required by block-scoped `view.columns`.
fn collect_projected_block_fields(view: &DeclarativeViewSpec) -> Option<Vec<BlockFieldProjection>> {
    if view.source.target != DeclarativeViewTarget::Entities {
        return None;
    }
    let mut grouped: BTreeMap<&str, Vec<String>> = BTreeMap::new();
    for column in &view.columns {
        let Some(block_directive) = column.block_directive.as_deref() else {
            continue;
        };
        let fields = grouped.entry(block_directive).or_default();
        if !fields.iter().any(|existing| existing == &column.field) {
            fields.push(column.field.clone());
        }
    }
    if grouped.is_empty() {
        return None;
    }
    Some(
        grouped
            .into_iter()
            .map(|(block_directive, fields)| BlockFieldProjection {
                block_directive: block_directive.to_owned(),
                fields: Some(fields),
            })
            .collect(),
    )
}

/// Collects deduplicated custom `.nom` field names required by direct `view.columns` and `view.group_by`.
fn collect_projected_fields(view: &DeclarativeViewSpec) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut projected = Vec::with_capacity(view.columns.len() + 1);
    for column in &view.columns {
        if column.block_directive.is_none()
            && !is_builtin_view_field(&column.field)
            && seen.insert(column.field.as_str())
        {
            projected.push(column.field.clone());
        }
    }
    if let Some(group_by) = view.group_by.as_deref() {
        if !is_builtin_view_field(group_by) && seen.insert(group_by) {
            projected.push(group_by.to_owned());
        }
    }
    projected
}

/// Translates one [`DeclarativeViewFilterSpec`] into a Step 14 [`QueryFilter::Field`].
fn map_field_filter(filter: &DeclarativeViewFilterSpec) -> QueryFilter {
    let values = if filter.values.is_empty() {
        None
    } else {
        Some(filter.values.iter().map(map_filter_value).collect())
    };
    QueryFilter::Field {
        arg_index: None,
        block_directive: filter.block_directive.clone(),
        case_sensitive: filter.case_sensitive.then_some(true),
        field: filter.field.clone(),
        op: map_filter_op(filter.op),
        value: filter.value.as_ref().map(map_filter_value),
        values,
    }
}

/// Maps [`DeclarativeFilterOp`] 1:1 into [`FieldFilterOp`].
const fn map_filter_op(op: DeclarativeFilterOp) -> FieldFilterOp {
    match op {
        DeclarativeFilterOp::Contains => FieldFilterOp::Contains,
        DeclarativeFilterOp::Eq => FieldFilterOp::Eq,
        DeclarativeFilterOp::Exists => FieldFilterOp::Exists,
        DeclarativeFilterOp::Gt => FieldFilterOp::Gt,
        DeclarativeFilterOp::Gte => FieldFilterOp::Gte,
        DeclarativeFilterOp::In => FieldFilterOp::In,
        DeclarativeFilterOp::Lt => FieldFilterOp::Lt,
        DeclarativeFilterOp::Lte => FieldFilterOp::Lte,
        DeclarativeFilterOp::Missing => FieldFilterOp::Missing,
        DeclarativeFilterOp::Neq => FieldFilterOp::Neq,
    }
}

/// Maps [`DeclarativeFilterValue`] 1:1 into [`QueryValue`].
fn map_filter_value(value: &DeclarativeFilterValue) -> QueryValue {
    match value {
        DeclarativeFilterValue::Bool(flag) => QueryValue::Bool(*flag),
        DeclarativeFilterValue::Float(number) => QueryValue::Float(number.get()),
        DeclarativeFilterValue::Int(integer) => QueryValue::Int(*integer),
        DeclarativeFilterValue::String(text) => QueryValue::String(text.clone()),
    }
}

/// Translates one [`DeclarativeViewSortSpec`] into a Step 14 [`QuerySort`].
fn map_sort(sort: &DeclarativeViewSortSpec) -> QuerySort {
    QuerySort {
        block_directive: sort.block_directive.clone(),
        by: match sort.by {
            DeclarativeSortBy::Field => QuerySortBy::Field,
            DeclarativeSortBy::IncomingLinkCount => QuerySortBy::IncomingLinkCount,
            DeclarativeSortBy::Modified => QuerySortBy::Modified,
            DeclarativeSortBy::Path => QuerySortBy::Path,
            DeclarativeSortBy::Position => QuerySortBy::Position,
            DeclarativeSortBy::Title => QuerySortBy::Title,
        },
        direction: match sort.direction {
            DeclarativeSortDirection::Asc => QuerySortDirection::Asc,
            DeclarativeSortDirection::Desc => QuerySortDirection::Desc,
        },
        field: sort.field.clone(),
    }
}

/// Maps [`DeclarativeViewTarget`] 1:1 into [`QueryTarget`].
const fn map_target(target: DeclarativeViewTarget) -> QueryTarget {
    match target {
        DeclarativeViewTarget::Blocks => QueryTarget::Blocks,
        DeclarativeViewTarget::Entities => QueryTarget::Entities,
    }
}

#[cfg(test)]
mod tests {
    use stratomicon_plugin::parse_declarative_view;

    use super::*;

    const VIEW_WITH_OMITTED_AND_EXPLICIT_CASE_SENSITIVE: &str = r#"NOM 1.0.0

view 7vIwCas001 2026-12-23T00:00:00Z {
    view_spec 0.1.0
    id project-tasks
    title "Project tasks"
    view_type list
    page_size 50

    source src001 2026-12-23T00:00:00Z {
        target entities
        entity_type acme::task

        filter flt001 {
            field project
            op eq
            value "000000000A"
        }

        filter flt002 {
            field title_tag
            op eq
            value "Urgent"
            case_sensitive true
        }
    }

    column col001 2026-12-23T00:00:00Z {
        field title
        label "Title"
        renderer text
    }
}
"#;

    #[test]
    fn omitted_case_sensitive_compiles_to_none_while_true_compiles_to_some_true() {
        let view = parse_declarative_view(VIEW_WITH_OMITTED_AND_EXPLICIT_CASE_SENSITIVE)
            .expect("parse declarative view");
        let query =
            compile_declarative_view_query(&view, &DeclarativeViewQueryOverrides::default())
                .expect("compile declarative view");

        assert_eq!(
            query.filter,
            Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "acme::task".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "project".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("000000000A".to_owned())),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: Some(true),
                        field: "title_tag".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("Urgent".to_owned())),
                        values: None,
                    },
                ],
            })
        );
    }

    #[test]
    fn block_directive_columns_compile_into_select_block_fields_and_validate_target() {
        let view_source = r#"NOM 1.0.0

view 7vIwBlk001 2026-12-27T00:00:00Z {
    view_spec 0.1.0
    id sector-planets
    title "Sector planets"
    view_type table
    page_size 25

    source src001 2026-12-27T00:00:00Z {
        target entities
        entity_type document
        path_prefix "Galaxie/Planeten"
    }

    column col001 2026-12-27T00:00:00Z {
        field title
        label "Planet"
        renderer text
    }

    column col002 2026-12-27T00:00:00Z {
        block_directive properties
        field typ
        label "Type"
        renderer badge
    }

    column col003 2026-12-27T00:00:00Z {
        block_directive properties
        field bevoelkerung
        label "Population"
        renderer number
    }
}
"#;
        let view = parse_declarative_view(view_source).expect("parse block-directive view");
        let query =
            compile_declarative_view_query(&view, &DeclarativeViewQueryOverrides::default())
                .expect("compile block-directive view");
        assert_eq!(query.select_fields, Some(Vec::new()));
        assert_eq!(
            query.select_block_fields,
            Some(vec![BlockFieldProjection {
                block_directive: "properties".to_owned(),
                fields: Some(vec!["typ".to_owned(), "bevoelkerung".to_owned()]),
            }])
        );

        let invalid_builtin = view_source.replace("field typ", "field title");
        assert!(
            parse_declarative_view(&invalid_builtin).is_err(),
            "block_directive must not be combined with builtin field `title`"
        );

        let invalid_blocks_target = view_source.replace("target entities", "target blocks");
        assert!(
            parse_declarative_view(&invalid_blocks_target).is_err(),
            "block_directive columns must be rejected on target blocks"
        );
    }
}
