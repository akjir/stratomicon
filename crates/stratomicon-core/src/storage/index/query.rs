// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Parameterized `SQLite` query builders, row mappers, chunked batch field attachment, and stats queries.

use std::collections::{BTreeMap, HashMap};

use rusqlite::types::{Type as SqlType, Value as SqlValue};
use rusqlite::{params_from_iter, Connection, Row, Rows};
use stratomicon_library::nom_base::{ArgumentToken, FieldNode};
use stratomicon_library::NomUtcTimestamp;

use crate::error::CoreError;
use crate::nom::{BacklinkEntry, EntitySummary, LinkKind, OutgoingLinkEntry};

use super::schema::{wrap_sqlite_error, EntityFilter, MAX_SEARCH_QUERY_BYTES, MAX_SEARCH_RESULTS};

/// Maximum number of entity IDs queried per chunked `IN (...)` batch for `entity_fields`.
const ATTACH_FIELDS_CHUNK_SIZE: usize = 200;

/// Attaches all ordered direct `entity_fields` onto `summaries` in a single cached full-index
/// scan (`idx_entity_fields_entity`) instead of `ceil(N / 200)` chunked `IN (...)` queries.
pub(super) fn attach_all_entity_fields_single_pass(
    connection: &Connection,
    summaries: &mut [EntitySummary],
) -> Result<(), CoreError> {
    if summaries.is_empty() {
        return Ok(());
    }
    let mut fields_by_slot: Vec<Vec<FieldNode>> = vec![Vec::new(); summaries.len()];
    {
        let mut index_by_id: HashMap<&str, usize> = HashMap::with_capacity(summaries.len());
        for (slot, summary) in summaries.iter().enumerate() {
            index_by_id.insert(summary.id.as_str(), slot);
        }
        let mut statement = connection
            .prepare(
                "SELECT entity_id, field_index, field_name, token_kind, value_raw
                 FROM entity_fields
                 ORDER BY entity_id ASC, field_index ASC, arg_index ASC",
            )
            .map_err(wrap_sqlite_error)?;
        let rows = statement.query([]).map_err(wrap_sqlite_error)?;
        consume_entity_field_rows(rows, &index_by_id, &mut fields_by_slot)?;
    }
    for (summary, mut fields) in summaries.iter_mut().zip(fields_by_slot) {
        if fields.capacity() > fields.len() {
            fields.shrink_to_fit();
        }
        summary.fields = fields;
    }
    Ok(())
}

/// Attaches ordered direct Entity `FieldNode`s from `entity_fields` onto each [`EntitySummary`]
/// using chunked batched `IN (...)` queries instead of per-entity `N+1` lookups.
pub(super) fn attach_fields_to_summaries(
    connection: &Connection,
    summaries: &mut [EntitySummary],
) -> Result<(), CoreError> {
    hydrate_entity_fields_batch(
        connection,
        summaries,
        None,
        |summary| summary.id.as_str(),
        |summary| &mut summary.fields,
    )
}

/// Hydrates ordered direct `entity_fields` onto target records in bounded `IN (...)` chunks
/// while borrowing `&str` entity IDs with zero key-string duplication.
pub(super) fn hydrate_entity_fields_batch<T>(
    connection: &Connection,
    items: &mut [T],
    select_fields: Option<&[String]>,
    entity_id: impl Fn(&T) -> &str,
    fields_mut: impl Fn(&mut T) -> &mut Vec<FieldNode>,
) -> Result<(), CoreError> {
    if items.is_empty() || matches!(select_fields, Some([])) {
        return Ok(());
    }
    for chunk in items.chunks_mut(ATTACH_FIELDS_CHUNK_SIZE) {
        hydrate_entity_fields_chunk(connection, chunk, select_fields, &entity_id, &fields_mut)?;
    }
    Ok(())
}

/// Builds the parameterized `SELECT COUNT(*)` statement matching `filter` for pagination totals.
pub(super) fn build_count_entities_query(filter: &EntityFilter) -> (String, Vec<SqlValue>) {
    let mut query = String::from("SELECT COUNT(*) FROM entities e WHERE 1 = 1");
    let mut parameters: Vec<SqlValue> = Vec::new();
    append_entity_filter_predicates(filter, &mut query, &mut parameters);
    (query, parameters)
}

/// Builds the parameterized `SELECT` statement for entity listing and search queries with `LIMIT` and `OFFSET`.
pub(super) fn build_list_entities_query(
    filter: &EntityFilter,
    effective_limit: usize,
    effective_offset: usize,
) -> (String, Vec<SqlValue>) {
    let mut query = String::from(
        "SELECT id, relative_path, directive, title_plain, modified, block_count FROM entities e WHERE 1 = 1",
    );
    let mut parameters: Vec<SqlValue> = Vec::new();
    append_entity_filter_predicates(filter, &mut query, &mut parameters);

    query.push_str(
        " ORDER BY e.title_plain COLLATE NOCASE ASC, e.relative_path ASC LIMIT ? OFFSET ?",
    );
    let limit_i64 = i64::try_from(effective_limit.clamp(1, MAX_SEARCH_RESULTS.saturating_add(1)))
        .unwrap_or(201);
    let offset_i64 = i64::try_from(effective_offset).unwrap_or(i64::MAX);
    parameters.push(SqlValue::Integer(limit_i64));
    parameters.push(SqlValue::Integer(offset_i64));
    (query, parameters)
}

/// Appends all shared `WHERE` filter predicates from `filter` onto `query` and `parameters`.
fn append_entity_filter_predicates(
    filter: &EntityFilter,
    query: &mut String,
    parameters: &mut Vec<SqlValue>,
) {
    if let Some(directive) = filter
        .directive
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        query.push_str(" AND e.directive = ?");
        parameters.push(SqlValue::Text(directive.to_owned()));
    }

    append_entity_field_filter(filter, query, parameters);
    append_block_filter(filter, query, parameters);
    append_search_query_filter(filter, query, parameters);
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

/// Computes exact half-open binary B-tree prefix bounds `[lower, upper)` matching `"{folder_prefix}/..."`.
///
/// Relies on exact ASCII codepoint adjacency (`'/' = 0x2F`, `'0' = 0x30`) so `SQLite` uses the
/// `UNIQUE(relative_path)` index instead of a full-table `LIKE` scan.
#[must_use]
pub(super) fn folder_prefix_bounds(folder_prefix: &str) -> (String, String) {
    let mut lower = String::with_capacity(folder_prefix.len() + 1);
    lower.push_str(folder_prefix);
    lower.push('/');
    let mut upper = String::with_capacity(folder_prefix.len() + 1);
    upper.push_str(folder_prefix);
    upper.push('0');
    (lower, upper)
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

/// Maps one entity summary SQL row into [`EntitySummary`] (with empty `fields` attached afterward),
/// parsing `modified` directly from the borrowed `SQLite` text buffer without heap allocation.
pub(super) fn map_entity_summary_row(row: &Row<'_>) -> Result<EntitySummary, rusqlite::Error> {
    let raw_modified = borrow_row_str(row, 4)?;
    let modified = NomUtcTimestamp::parse_strict(raw_modified).unwrap_or_else(NomUtcTimestamp::now);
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

/// Executes a cached single `COUNT(*)` query returning `usize`.
pub(super) fn query_count(connection: &Connection, sql: &str) -> Result<usize, CoreError> {
    let mut statement = connection.prepare(sql).map_err(wrap_sqlite_error)?;
    let count: i64 = statement
        .query_row([], |row| row.get(0))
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

/// Validates caller-supplied [`EntityFilter`] bounds and NUL-byte hygiene before executing `SQLite`.
///
/// # Errors
///
/// Returns [`CoreError::InvalidQuery`] when `search_query` contains a NUL byte or exceeds
/// [`MAX_SEARCH_QUERY_BYTES`].
pub(super) fn validate_entity_filter(filter: &EntityFilter) -> Result<(), CoreError> {
    if let Some(raw_search) = filter.search_query.as_deref() {
        validate_filter_text_bound("Search query", raw_search)?;
    }
    if let Some(raw_prefix) = filter.entity_field_prefix.as_deref() {
        validate_filter_text_bound("Entity field prefix", raw_prefix)?;
    }
    Ok(())
}

/// Appends optional `block_directive` / `block_field_name` / `block_field_value` predicates to `query`.
fn append_block_filter(filter: &EntityFilter, query: &mut String, parameters: &mut Vec<SqlValue>) {
    let block_directive = filter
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
        parameters.push(SqlValue::Text(name.to_owned()));
        if let Some(directive) = block_directive {
            query.push_str(" AND bf.block_directive = ?");
            parameters.push(SqlValue::Text(directive.to_owned()));
        }
        if let Some(value) = field_value {
            query.push_str(" AND bf.value_plain = ? COLLATE NOCASE");
            parameters.push(SqlValue::Text(value.to_owned()));
        }
        query.push(')');
    } else if let Some(directive) = block_directive {
        query.push_str(
            " AND EXISTS (SELECT 1 FROM blocks b WHERE b.entity_id = e.id AND b.directive = ?)",
        );
        parameters.push(SqlValue::Text(directive.to_owned()));
    }
}

/// Borrows a UTF-8 text column directly from a `SQLite` row without heap allocation.
fn borrow_row_str<'a>(row: &'a Row<'_>, column_index: usize) -> Result<&'a str, rusqlite::Error> {
    row.get_ref(column_index)?.as_str().map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(column_index, SqlType::Text, Box::new(error))
    })
}

/// Streams ordered `entity_fields` rows directly into `fields_by_slot`, borrowing `entity_id` and
/// `token_kind` and reading `field_name` only when starting a new `(slot, field_index)` group.
fn consume_entity_field_rows(
    mut rows: Rows<'_>,
    index_by_id: &HashMap<&str, usize>,
    fields_by_slot: &mut [Vec<FieldNode>],
) -> Result<(), CoreError> {
    let mut active_group: Option<(usize, i64)> = None;
    while let Some(row) = rows.next().map_err(wrap_sqlite_error)? {
        let entity_id = borrow_row_str(row, 0).map_err(wrap_sqlite_error)?;
        let Some(&slot) = index_by_id.get(entity_id) else {
            continue;
        };
        let field_index: i64 = row.get(1).map_err(wrap_sqlite_error)?;
        let is_bare = borrow_row_str(row, 3).map_err(wrap_sqlite_error)? == "bare";
        let value_raw: String = row.get(4).map_err(wrap_sqlite_error)?;
        let token = if is_bare {
            ArgumentToken::BareWord(value_raw)
        } else {
            ArgumentToken::QuotedString(value_raw)
        };
        if active_group == Some((slot, field_index)) {
            if let Some(last) = fields_by_slot[slot].last_mut() {
                last.arguments.push(token);
            }
            continue;
        }
        let field_name: String = row.get(2).map_err(wrap_sqlite_error)?;
        active_group = Some((slot, field_index));
        fields_by_slot[slot].push(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![token],
            name: field_name,
            span: None,
        });
    }
    Ok(())
}

/// Appends optional `entity_field_name` / `entity_field_prefix` / `entity_field_value` predicates to `query`.
fn append_entity_field_filter(
    filter: &EntityFilter,
    query: &mut String,
    parameters: &mut Vec<SqlValue>,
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
    parameters.push(SqlValue::Text(field_name.to_owned()));
    if let Some(field_value) = filter
        .entity_field_value
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        query.push_str(" AND ef.value_plain = ? COLLATE NOCASE");
        parameters.push(SqlValue::Text(field_value.to_owned()));
    }
    if let Some(prefix) = filter
        .entity_field_prefix
        .as_deref()
        .map(|raw| raw.trim().trim_matches('/'))
        .filter(|value| !value.is_empty())
    {
        if prefix.is_ascii() {
            let (lower, upper) = folder_prefix_bounds(prefix);
            query.push_str(
                " AND (ef.value_plain = ? COLLATE NOCASE OR (ef.value_plain >= ? COLLATE NOCASE AND ef.value_plain < ? COLLATE NOCASE))",
            );
            parameters.push(SqlValue::Text(prefix.to_owned()));
            parameters.push(SqlValue::Text(lower));
            parameters.push(SqlValue::Text(upper));
        } else {
            let lowered = prefix.to_lowercase();
            let (lower, upper) = folder_prefix_bounds(&lowered);
            query.push_str(
                " AND (unicode_lower(ef.value_plain) = ? OR (unicode_lower(ef.value_plain) >= ? AND unicode_lower(ef.value_plain) < ?))",
            );
            parameters.push(SqlValue::Text(lowered));
            parameters.push(SqlValue::Text(lower));
            parameters.push(SqlValue::Text(upper));
        }
    }
    query.push(')');
}

/// Validates byte-length and NUL-byte bounds on a caller-supplied text filter operand.
fn validate_filter_text_bound(label: &str, value: &str) -> Result<(), CoreError> {
    if value.len() > MAX_SEARCH_QUERY_BYTES {
        return Err(CoreError::InvalidQuery {
            detail: format!(
                "{label} exceeds maximum allowed byte length ({MAX_SEARCH_QUERY_BYTES})."
            ),
        });
    }
    if value.as_bytes().contains(&0) {
        return Err(CoreError::InvalidQuery {
            detail: format!("{label} must not contain NUL bytes."),
        });
    }
    Ok(())
}

/// Appends optional case-insensitive full-text search predicate using `FTS5` trigram indexing for
/// queries of at least three characters, falling back to escaped `LIKE` for shorter or multi-line queries.
fn append_search_query_filter(
    filter: &EntityFilter,
    query: &mut String,
    parameters: &mut Vec<SqlValue>,
) {
    let Some(raw_search) = filter.search_query.as_deref() else {
        return;
    };
    if raw_search.len() > MAX_SEARCH_QUERY_BYTES || raw_search.as_bytes().contains(&0) {
        query.push_str(" AND 0 = 1");
        return;
    }
    let search = raw_search.trim();
    if search.is_empty() {
        return;
    }
    let lowered = search.to_lowercase();
    if can_use_fts5_trigram(&lowered) {
        query.push_str(
            " AND e.rowid IN (SELECT rowid FROM entity_search_fts WHERE entity_search_fts MATCH ?)",
        );
        parameters.push(SqlValue::Text(format_fts5_literal_phrase(&lowered)));
        return;
    }

    let like_pattern = format!("%{}%", escape_like_pattern(&lowered));
    query.push_str(
        " AND e.rowid IN (
            SELECT rowid FROM entity_search_fts
            WHERE title_plain LIKE ? ESCAPE '\\'
               OR relative_path LIKE ? ESCAPE '\\'
               OR directive LIKE ? ESCAPE '\\'
               OR body_text LIKE ? ESCAPE '\\'
        )",
    );
    for _ in 0..4 {
        parameters.push(SqlValue::Text(like_pattern.clone()));
    }
}

/// Attaches direct entity fields for one bounded slice using `&str`-borrowed map keys and params.
fn hydrate_entity_fields_chunk<T>(
    connection: &Connection,
    chunk: &mut [T],
    select_fields: Option<&[String]>,
    entity_id: &impl Fn(&T) -> &str,
    fields_mut: &impl Fn(&mut T) -> &mut Vec<FieldNode>,
) -> Result<(), CoreError> {
    let mut fields_by_slot: Vec<Vec<FieldNode>> = vec![Vec::new(); chunk.len()];
    {
        let selected_len = select_fields.map_or(0, <[String]>::len);
        let mut index_by_id: HashMap<&str, usize> = HashMap::with_capacity(chunk.len());
        let mut sql =
            String::with_capacity(180 + chunk.len().saturating_add(selected_len).saturating_mul(2));
        sql.push_str(
            "SELECT entity_id, field_index, field_name, token_kind, value_raw
             FROM entity_fields
             WHERE entity_id IN (",
        );
        let mut parameters: Vec<&str> =
            Vec::with_capacity(chunk.len().saturating_add(selected_len));
        for (slot, item) in chunk.iter().enumerate() {
            if slot > 0 {
                sql.push(',');
            }
            sql.push('?');
            let id = entity_id(item);
            index_by_id.insert(id, slot);
            parameters.push(id);
        }
        sql.push(')');

        if let Some(field_names) = select_fields {
            sql.push_str(" AND field_name IN (");
            for (index, field_name) in field_names.iter().enumerate() {
                if index > 0 {
                    sql.push(',');
                }
                sql.push('?');
                parameters.push(field_name.as_str());
            }
            sql.push(')');
        }
        sql.push_str(" ORDER BY entity_id ASC, field_index ASC, arg_index ASC");

        let mut statement = connection.prepare(&sql).map_err(wrap_sqlite_error)?;
        let rows = statement
            .query(params_from_iter(parameters))
            .map_err(wrap_sqlite_error)?;
        consume_entity_field_rows(rows, &index_by_id, &mut fields_by_slot)?;
    }
    for (item, fields) in chunk.iter_mut().zip(fields_by_slot) {
        *fields_mut(item) = fields;
    }
    Ok(())
}

/// Returns true when `lowered_query` can be satisfied accurately by the `FTS5` trigram index.
fn can_use_fts5_trigram(lowered_query: &str) -> bool {
    let mut char_count: usize = 0;
    for character in lowered_query.chars() {
        if matches!(character, '\0' | '\n' | '\r') {
            return false;
        }
        char_count = char_count.saturating_add(1);
    }
    char_count >= 3
}

/// Escapes `%`, `_`, and `\` for safe parameterized `SQLite` `LIKE ... ESCAPE '\'` queries.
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

/// Wraps a lowered substring query as a double-quoted `FTS5` literal phrase (`"` -> `""`).
fn format_fts5_literal_phrase(lowered_query: &str) -> String {
    let mut phrase = String::with_capacity(lowered_query.len() + 2);
    phrase.push('"');
    for character in lowered_query.chars() {
        if character == '"' {
            phrase.push('"');
        }
        phrase.push(character);
    }
    phrase.push('"');
    phrase
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_library::nom_base::parse_nom_base_str;
    use stratomicon_ruleset::CompiledRegistry;

    use crate::fs_util::FileStatSignature;
    use crate::runtime::RelativeNomPath;

    use super::super::schema::INDEX_FILE_NAME;
    use super::super::store::VaultIndex;
    use super::*;

    static QUERY_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn temp_query_index_path(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = QUERY_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir()
            .join(format!(
                "stratomicon-index-query-{tag}-{}-{nanos}-{sequence}",
                std::process::id()
            ))
            .join(INDEX_FILE_NAME)
    }

    #[test]
    fn nul_byte_in_search_query_is_rejected_and_never_triggers_like_truncation() {
        let database_path = temp_query_index_path("nul-search");
        let mut index = VaultIndex::open(&database_path).expect("open index");
        let registry = CompiledRegistry::empty();

        let alpha =
            parse_nom_base_str("NOM 1.0.0\n\nrecord 4nUlTeSt01 2026-12-06T12:00:00Z {\n}\n")
                .expect("parse alpha");
        let beta = parse_nom_base_str("NOM 1.0.0\n\nrecord 5nUlTeSt02 2026-12-06T12:00:00Z {\n}\n")
            .expect("parse beta");
        index
            .upsert_entity(
                &RelativeNomPath::parse("notes/ProjectAtlas.nom").expect("alpha path"),
                &alpha,
                &registry,
                FileStatSignature::default(),
                "sha256:alpha",
            )
            .expect("upsert alpha");
        index
            .upsert_entity(
                &RelativeNomPath::parse("other/Backlog.nom").expect("beta path"),
                &beta,
                &registry,
                FileStatSignature::default(),
                "sha256:beta",
            )
            .expect("upsert beta");

        for hostile in ["\0nonexistent", "atlas\0nonexistent", " \0 "] {
            let filter = EntityFilter {
                search_query: Some(hostile.to_owned()),
                ..EntityFilter::default()
            };
            assert!(
                matches!(
                    index.list_entities(&filter),
                    Err(CoreError::InvalidQuery { .. })
                ),
                "list_entities must reject NUL search_query `{hostile:?}` with InvalidQuery"
            );
            assert!(
                matches!(
                    index.list_entities_page(&filter),
                    Err(CoreError::InvalidQuery { .. })
                ),
                "list_entities_page must reject NUL search_query `{hostile:?}` with InvalidQuery"
            );

            // Defensive SQL builder guard must also short-circuit to `AND 0 = 1`, never `LIKE`.
            let (list_sql, _) = build_list_entities_query(&filter, 50, 0);
            let (count_sql, _) = build_count_entities_query(&filter);
            assert!(
                list_sql.contains("AND 0 = 1") && !list_sql.contains("LIKE"),
                "list SQL must short-circuit NUL query: {list_sql}"
            );
            assert!(
                count_sql.contains("AND 0 = 1") && !count_sql.contains("LIKE"),
                "count SQL must short-circuit NUL query: {count_sql}"
            );
        }

        let _ = fs::remove_dir_all(database_path.parent().expect("parent"));
    }

    #[test]
    fn oversized_search_query_returns_invalid_query_and_never_crashes_sqlite() {
        let database_path = temp_query_index_path("oversized-search");
        let mut index = VaultIndex::open(&database_path).expect("open index");
        let registry = CompiledRegistry::empty();

        let document =
            parse_nom_base_str("NOM 1.0.0\n\nrecord 4oVrSz0001 2026-12-06T12:00:00Z {\n}\n")
                .expect("parse doc");
        index
            .upsert_entity(
                &RelativeNomPath::parse("notes/Doc.nom").expect("path"),
                &document,
                &registry,
                FileStatSignature::default(),
                "sha256:doc",
            )
            .expect("upsert doc");

        let oversized_multiline = format!("a\n{}", "%".repeat(25_000));
        let oversized_single_line = "a".repeat(1_025);
        for oversized in [oversized_multiline, oversized_single_line] {
            let filter = EntityFilter {
                search_query: Some(oversized),
                ..EntityFilter::default()
            };
            let list_result = index.list_entities(&filter);
            assert!(
                matches!(list_result, Err(CoreError::InvalidQuery { .. })),
                "oversized search_query must return InvalidQuery, got {list_result:?}"
            );
            let page_result = index.list_entities_page(&filter);
            assert!(
                matches!(page_result, Err(CoreError::InvalidQuery { .. })),
                "oversized page search_query must return InvalidQuery, got {page_result:?}"
            );

            // Defensive SQL builder guard must also short-circuit to `AND 0 = 1`.
            let (list_sql, _) = build_list_entities_query(&filter, 50, 0);
            let (count_sql, _) = build_count_entities_query(&filter);
            assert!(
                list_sql.contains("AND 0 = 1")
                    && !list_sql.contains("LIKE")
                    && !list_sql.contains("MATCH"),
                "list SQL must short-circuit oversized search_query: {list_sql}"
            );
            assert!(
                count_sql.contains("AND 0 = 1")
                    && !count_sql.contains("LIKE")
                    && !count_sql.contains("MATCH"),
                "count SQL must short-circuit oversized search_query: {count_sql}"
            );
        }

        // Exact boundary (1,024 bytes) remains valid.
        let boundary_ok = index.list_entities(&EntityFilter {
            search_query: Some("a".repeat(1_024)),
            ..EntityFilter::default()
        });
        assert!(
            boundary_ok.is_ok(),
            "search_query at exact 1,024-byte boundary must succeed: {boundary_ok:?}"
        );

        let _ = fs::remove_dir_all(database_path.parent().expect("parent"));
    }
}
