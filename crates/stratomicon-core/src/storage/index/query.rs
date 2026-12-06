// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Parameterized `SQLite` query builders, row mappers, field reconstruction, and stats queries.

use std::collections::BTreeMap;

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, Connection, Row};
use stratomicon_library::nom_base::{ArgumentToken, FieldNode};
use stratomicon_library::NomUtcTimestamp;

use super::schema::{wrap_sqlite_error, EntityFilter, MAX_SEARCH_RESULTS};
use crate::error::CoreError;
use crate::nom::{BacklinkEntry, EntitySummary, LinkKind, OutgoingLinkEntry};

/// Attaches ordered direct Entity `FieldNode`s from `entity_fields` onto each [`EntitySummary`].
pub(super) fn attach_fields_to_summaries(
    connection: &Connection,
    summaries: &mut [EntitySummary],
) -> Result<(), CoreError> {
    if summaries.is_empty() {
        return Ok(());
    }
    let mut stmt = connection
        .prepare(
            "SELECT field_index, field_name, token_kind, value_raw
             FROM entity_fields
             WHERE entity_id = ?1
             ORDER BY field_index ASC, arg_index ASC",
        )
        .map_err(wrap_sqlite_error)?;

    for summary in summaries {
        let rows = stmt
            .query_map(params![summary.id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .map_err(wrap_sqlite_error)?;
        let raw_rows = collect_rows(rows)?;
        summary.fields = reconstruct_field_nodes(&raw_rows);
    }
    Ok(())
}

/// Builds the parameterized `SELECT` statement for entity listing and search queries.
pub(super) fn build_list_entities_query(filter: &EntityFilter) -> (String, Vec<SqlValue>) {
    let mut query = String::from(
        "SELECT id, relative_path, directive, title_plain, modified, block_count FROM entities e WHERE 1 = 1",
    );
    let mut params_out: Vec<SqlValue> = Vec::new();

    if let Some(directive) = filter
        .directive
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        query.push_str(" AND e.directive = ?");
        params_out.push(SqlValue::Text(directive.to_owned()));
    }

    append_entity_field_filter(filter, &mut query, &mut params_out);
    append_block_filter(filter, &mut query, &mut params_out);
    append_search_query_filter(filter, &mut query, &mut params_out);

    query.push_str(" ORDER BY e.title_plain COLLATE NOCASE ASC, e.relative_path ASC LIMIT ?");
    let effective_limit = filter
        .limit
        .unwrap_or(MAX_SEARCH_RESULTS)
        .clamp(1, MAX_SEARCH_RESULTS);
    let limit_i64 = i64::try_from(effective_limit).unwrap_or(200);
    params_out.push(SqlValue::Integer(limit_i64));
    (query, params_out)
}

/// Collects mapped `rusqlite` rows into a `Vec`, translating `SQLite` failures into [`CoreError::IndexFailure`].
pub(super) fn collect_rows<T>(
    rows: impl Iterator<Item = Result<T, rusqlite::Error>>,
) -> Result<Vec<T>, CoreError> {
    let mut output = Vec::new();
    for row_result in rows {
        output.push(row_result.map_err(wrap_sqlite_error)?);
    }
    Ok(output)
}

/// Escapes `%`, `_`, and `\` for safe parameterized `SQLite` `LIKE ... ESCAPE '\'` queries.
pub(super) fn escape_like_pattern(raw: &str) -> String {
    let mut escaped = String::with_capacity(raw.len());
    for character in raw.chars() {
        if matches!(character, '%' | '_' | '\\') {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    escaped
}

/// Maps one backlinks SQL row into [`BacklinkEntry`].
pub(super) fn map_backlink_row(row: &Row<'_>) -> Result<BacklinkEntry, rusqlite::Error> {
    let raw_kind: String = row.get(5)?;
    let link_kind = LinkKind::from_str_name(&raw_kind).unwrap_or(LinkKind::Inline);
    Ok(BacklinkEntry {
        label: row.get(6)?,
        link_kind,
        source_block_path: row.get(3)?,
        source_entity_id: row.get(0)?,
        source_field: row.get(4)?,
        source_relative_path: row.get(2)?,
        source_title_plain: row.get(1)?,
    })
}

/// Maps one entity summary SQL row into [`EntitySummary`] (with empty `fields` attached afterward).
pub(super) fn map_entity_summary_row(row: &Row<'_>) -> Result<EntitySummary, rusqlite::Error> {
    let raw_modified: String = row.get(4)?;
    let modified =
        NomUtcTimestamp::parse_strict(&raw_modified).unwrap_or_else(NomUtcTimestamp::now);
    let block_count_i64: i64 = row.get(5)?;
    Ok(EntitySummary {
        block_count: usize::try_from(block_count_i64).unwrap_or(0),
        directive: row.get(2)?,
        fields: Vec::new(),
        id: row.get(0)?,
        modified,
        relative_path: row.get(1)?,
        title_plain: row.get(3)?,
    })
}

/// Maps one outgoing-link SQL row into [`OutgoingLinkEntry`].
pub(super) fn map_outgoing_link_row(row: &Row<'_>) -> Result<OutgoingLinkEntry, rusqlite::Error> {
    let raw_kind: String = row.get(2)?;
    let link_kind = LinkKind::from_str_name(&raw_kind).unwrap_or(LinkKind::Inline);
    Ok(OutgoingLinkEntry {
        label: row.get(5)?,
        link_kind,
        source_block_path: row.get(0)?,
        source_field: row.get(1)?,
        target_block_path: row.get(4)?,
        target_entity_id: row.get(3)?,
        target_relative_path: row.get(7)?,
        target_title_plain: row.get(6)?,
    })
}

/// Executes a single `COUNT(*)` query returning `usize`.
pub(super) fn query_count(connection: &Connection, sql: &str) -> Result<usize, CoreError> {
    let count: i64 = connection
        .query_row(sql, [], |row| row.get(0))
        .map_err(wrap_sqlite_error)?;
    Ok(usize::try_from(count).unwrap_or(0))
}

/// Computes deterministic per-directive entity counts (`GROUP BY directive ORDER BY directive ASC`).
pub(super) fn query_directive_counts(
    connection: &Connection,
) -> Result<BTreeMap<String, usize>, CoreError> {
    let mut statement = connection
        .prepare(
            "SELECT directive, COUNT(*) FROM entities GROUP BY directive ORDER BY directive ASC",
        )
        .map_err(wrap_sqlite_error)?;
    let rows = statement
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })
        .map_err(wrap_sqlite_error)?;
    let mut counts = BTreeMap::new();
    for pair in collect_rows(rows)? {
        counts.insert(pair.0, usize::try_from(pair.1).unwrap_or(0));
    }
    Ok(counts)
}

/// Appends optional `block_directive` / `block_field_name` / `block_field_value` predicates to `query`.
fn append_block_filter(filter: &EntityFilter, query: &mut String, params_out: &mut Vec<SqlValue>) {
    let block_dir = filter
        .block_directive
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let field_name = filter
        .block_field_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let field_value = filter
        .block_field_value
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    if let Some(name) = field_name {
        query.push_str(
            " AND EXISTS (SELECT 1 FROM block_fields bf WHERE bf.entity_id = e.id AND bf.field_name = ?",
        );
        params_out.push(SqlValue::Text(name.to_owned()));
        if let Some(directive) = block_dir {
            query.push_str(" AND bf.block_directive = ?");
            params_out.push(SqlValue::Text(directive.to_owned()));
        }
        if let Some(value) = field_value {
            query.push_str(" AND LOWER(bf.value_plain) = LOWER(?)");
            params_out.push(SqlValue::Text(value.to_owned()));
        }
        query.push(')');
    } else if let Some(directive) = block_dir {
        query.push_str(
            " AND EXISTS (SELECT 1 FROM blocks b WHERE b.entity_id = e.id AND b.directive = ?)",
        );
        params_out.push(SqlValue::Text(directive.to_owned()));
    }
}

/// Appends optional `entity_field_name` / `entity_field_value` predicates to `query`.
fn append_entity_field_filter(
    filter: &EntityFilter,
    query: &mut String,
    params_out: &mut Vec<SqlValue>,
) {
    let Some(field_name) = filter
        .entity_field_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return;
    };
    query.push_str(
        " AND EXISTS (SELECT 1 FROM entity_fields ef WHERE ef.entity_id = e.id AND ef.field_name = ?",
    );
    params_out.push(SqlValue::Text(field_name.to_owned()));
    if let Some(field_value) = filter
        .entity_field_value
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        query.push_str(" AND LOWER(ef.value_plain) = LOWER(?)");
        params_out.push(SqlValue::Text(field_value.to_owned()));
    }
    query.push(')');
}

/// Appends optional case-insensitive full-text search predicate across titles, paths, fields, and blocks.
fn append_search_query_filter(
    filter: &EntityFilter,
    query: &mut String,
    params_out: &mut Vec<SqlValue>,
) {
    let Some(search) = filter
        .search_query
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return;
    };
    let like_pattern = format!("%{}%", escape_like_pattern(&search.to_lowercase()));
    query.push_str(
        " AND (
            LOWER(e.title_plain) LIKE ? ESCAPE '\\'
            OR LOWER(e.relative_path) LIKE ? ESCAPE '\\'
            OR LOWER(e.directive) LIKE ? ESCAPE '\\'
            OR EXISTS (SELECT 1 FROM entity_fields ef WHERE ef.entity_id = e.id AND LOWER(ef.value_plain) LIKE ? ESCAPE '\\')
            OR EXISTS (SELECT 1 FROM blocks b WHERE b.entity_id = e.id AND LOWER(b.plain_text) LIKE ? ESCAPE '\\')
            OR EXISTS (SELECT 1 FROM block_fields bf WHERE bf.entity_id = e.id AND (LOWER(bf.field_name) LIKE ? ESCAPE '\\' OR LOWER(bf.value_plain) LIKE ? ESCAPE '\\'))
        )",
    );
    for _ in 0..7 {
        params_out.push(SqlValue::Text(like_pattern.clone()));
    }
}

/// Reconstructs ordered direct [`FieldNode`]s from sorted `(field_index, field_name, token_kind, value_raw)` rows.
fn reconstruct_field_nodes(raw_rows: &[(i64, String, String, String)]) -> Vec<FieldNode> {
    let mut fields: Vec<FieldNode> = Vec::new();
    let mut current_index: Option<i64> = None;

    for (field_index, field_name, token_kind, value_raw) in raw_rows {
        let token = if token_kind == "bare" {
            ArgumentToken::BareWord(value_raw.clone())
        } else {
            ArgumentToken::QuotedString(value_raw.clone())
        };
        if current_index == Some(*field_index) {
            if let Some(last) = fields.last_mut() {
                last.arguments.push(token);
            }
        } else {
            current_index = Some(*field_index);
            fields.push(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![token],
                name: field_name.clone(),
                span: None,
            });
        }
    }
    fields
}
