// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Parameterized `SQLite` execution, `LIMIT + 1` single-pass pagination probing, and
//! zero-clone batched field-projection hydration for [`VaultQuery`].

use std::collections::HashMap;

use rusqlite::{params_from_iter, Connection, Row};
use stratomicon_library::nom_base::{ArgumentToken, FieldNode};
use stratomicon_library::NomUtcTimestamp;
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::index_health::IndexHealthStatus;
use crate::query_engine::{
    compile_query, validate_query, BlockQueryHit, CompiledSqlQuery, EntityQueryHit,
    ProjectedBlockFields, QueryResult, QueryResultItem, QueryTarget, ValidatedBlockFieldProjection,
    VaultQuery,
};

use super::schema::{encode_offset_cursor, wrap_sqlite_error, ReadSnapshotGuard};

/// Maximum entity IDs queried per batched `IN (...)` statement when attaching entity fields.
const ENTITY_FIELDS_CHUNK_SIZE: usize = 200;

/// Maximum projection bind variables (`directive` + `field_name` parameters) per SQLite batch so
/// `ENTITY_FIELDS_CHUNK_SIZE + BLOCK_PROJECTION_MAX_EXTRA_PARAMS` stays strictly below 999.
const BLOCK_PROJECTION_MAX_EXTRA_PARAMS: usize = 256;

/// Maximum `(entity_id, block_path)` pairs queried per row-value `IN (VALUES ...)` batch.
const BLOCK_FIELDS_CHUNK_SIZE: usize = 100;

/// Single decoded row returned by the batched projected `block_fields` query.
struct ProjectedBlockFieldRow {
    block_path: String,
    entity_id: String,
    field_index: i64,
    field_name: String,
    token_kind: String,
    value_raw: String,
}

/// Single decoded row returned by the batched projected entity `block_fields` query.
struct ProjectedEntityBlockFieldRow {
    block_directive: String,
    block_id: String,
    entity_id: String,
    field_index: i64,
    field_name: String,
    position: i64,
    token_kind: String,
    value_raw: String,
}

/// Single decoded row returned by the batched projected `entity_fields` query.
struct ProjectedEntityFieldRow {
    entity_id: String,
    field_index: i64,
    field_name: String,
    token_kind: String,
    value_raw: String,
}

/// Validates, compiles, and executes `query` over a read-only or writer `SQLite` connection.
///
/// Uses a `LIMIT + 1` probe on the paginated `SELECT` so single-page, final-page, and empty
/// queries compute exact `total_count` and `has_more = false` without running a second `COUNT(*)`
/// pass across the index.
///
/// # Errors
///
/// Returns [`CoreError::InvalidQuery`] on validation/type/bound failure or
/// [`CoreError::IndexFailure`] on `SQLite` execution failure.
pub(super) fn execute_vault_query_on_connection(
    connection: &Connection,
    query: &VaultQuery,
    registry: &CompiledRegistry,
    index_status: IndexHealthStatus,
) -> Result<QueryResult, CoreError> {
    let validated = validate_query(query)?;
    let compiled = compile_query(&validated, registry)?;

    let snapshot = ReadSnapshotGuard::begin(connection)?;
    let (items, has_more_from_probe) = match compiled.target {
        QueryTarget::Entities => execute_entity_rows(connection, &compiled)?,
        QueryTarget::Blocks => execute_block_rows(connection, &compiled)?,
    };

    let total_count = if !has_more_from_probe && (compiled.offset == 0 || !items.is_empty()) {
        compiled.offset.saturating_add(items.len())
    } else {
        execute_total_count(connection, &compiled)?
    };
    snapshot.finish()?;

    let end_offset = compiled.offset.saturating_add(items.len());
    let has_more = end_offset < total_count;
    let next_offset = has_more.then_some(end_offset);
    let next_cursor = next_offset.map(encode_offset_cursor);
    Ok(QueryResult {
        has_more,
        index_status,
        items,
        limit: compiled.limit,
        next_cursor,
        next_offset,
        offset: compiled.offset,
        target: compiled.target,
        total_count,
    })
}

/// Appends one decoded token row onto a hit's ordered `Vec<FieldNode>`.
fn append_projected_field_token(
    fields: &mut Vec<FieldNode>,
    active_group: &mut Option<(usize, i64)>,
    slot: usize,
    field_index: i64,
    field_name: String,
    token_kind: &str,
    value_raw: String,
) {
    let token = if token_kind == "bare" {
        ArgumentToken::BareWord(value_raw)
    } else {
        ArgumentToken::QuotedString(value_raw)
    };
    if *active_group == Some((slot, field_index)) {
        if let Some(last) = fields.last_mut() {
            last.arguments.push(token);
        }
        return;
    }
    *active_group = Some((slot, field_index));
    fields.push(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![token],
        name: field_name,
        span: None,
    });
}

/// Attaches projected direct `block_fields` onto each matched [`BlockQueryHit`] in bounded batches.
fn attach_projected_block_fields(
    connection: &Connection,
    hits: &mut [BlockQueryHit],
    select_fields: Option<&[String]>,
) -> Result<(), CoreError> {
    if hits.is_empty() || matches!(select_fields, Some([])) {
        return Ok(());
    }
    for chunk in hits.chunks_mut(BLOCK_FIELDS_CHUNK_SIZE) {
        attach_projected_block_fields_chunk(connection, chunk, select_fields)?;
    }
    Ok(())
}

/// Fetches and attaches projected `block_fields` for one bounded slice using row-value `IN (VALUES ...)`.
fn attach_projected_block_fields_chunk(
    connection: &Connection,
    chunk: &mut [BlockQueryHit],
    select_fields: Option<&[String]>,
) -> Result<(), CoreError> {
    let mut fields_by_slot: Vec<Vec<FieldNode>> = vec![Vec::new(); chunk.len()];
    {
        let mut index_by_key: HashMap<(&str, &str), usize> = HashMap::with_capacity(chunk.len());
        let mut sql = String::with_capacity(160 + chunk.len() * 8);
        sql.push_str(
            "SELECT entity_id, block_path, field_index, field_name, token_kind, value_raw
             FROM block_fields
             WHERE (entity_id, block_path) IN (VALUES ",
        );
        let mut params: Vec<&str> = Vec::with_capacity(
            chunk
                .len()
                .saturating_mul(2)
                .saturating_add(select_fields.map_or(0, <[String]>::len)),
        );
        for (slot, hit) in chunk.iter().enumerate() {
            if slot > 0 {
                sql.push(',');
            }
            sql.push_str("(?,?)");
            index_by_key.insert((hit.entity_id.as_str(), hit.block_path.as_str()), slot);
            params.push(hit.entity_id.as_str());
            params.push(hit.block_path.as_str());
        }
        sql.push(')');

        if let Some(selected) = select_fields {
            append_field_name_in_clause(selected, &mut sql, &mut params);
        }
        sql.push_str(" ORDER BY entity_id ASC, block_path ASC, field_index ASC, arg_index ASC");

        let mut statement = connection.prepare(&sql).map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map(params_from_iter(params), map_projected_block_field_row)
            .map_err(wrap_sqlite_error)?;
        let mut active_group: Option<(usize, i64)> = None;
        for row_result in rows {
            let row = row_result.map_err(wrap_sqlite_error)?;
            let Some(&slot) = index_by_key.get(&(row.entity_id.as_str(), row.block_path.as_str()))
            else {
                continue;
            };
            append_projected_field_token(
                &mut fields_by_slot[slot],
                &mut active_group,
                slot,
                row.field_index,
                row.field_name,
                &row.token_kind,
                row.value_raw,
            );
        }
    }
    for (hit, fields) in chunk.iter_mut().zip(fields_by_slot) {
        hit.fields = fields;
    }
    Ok(())
}

/// Attaches projected Top-Level Block fields onto each matched [`EntityQueryHit`] in bounded batches.
fn attach_projected_entity_block_fields(
    connection: &Connection,
    hits: &mut [EntityQueryHit],
    projections: &[ValidatedBlockFieldProjection],
) -> Result<(), CoreError> {
    if hits.is_empty() || projections.is_empty() {
        return Ok(());
    }
    for chunk in hits.chunks_mut(ENTITY_FIELDS_CHUNK_SIZE) {
        attach_projected_entity_block_fields_chunk(connection, chunk, projections)?;
    }
    Ok(())
}

/// Fetches and attaches projected Top-Level Block fields for one bounded entity slice in document order.
fn attach_projected_entity_block_fields_chunk(
    connection: &Connection,
    chunk: &mut [EntityQueryHit],
    projections: &[ValidatedBlockFieldProjection],
) -> Result<(), CoreError> {
    let mut blocks_by_slot: Vec<Vec<(i64, ProjectedBlockFields)>> = vec![Vec::new(); chunk.len()];
    let mut batch_count: usize = 0;
    {
        let mut index_by_id: HashMap<&str, usize> = HashMap::with_capacity(chunk.len());
        for (slot, hit) in chunk.iter().enumerate() {
            index_by_id.insert(hit.id.as_str(), slot);
        }

        let mut start: usize = 0;
        while start < projections.len() {
            let mut end = start;
            let mut batch_param_count: usize = 0;
            while end < projections.len() {
                let entry_params = 1usize.saturating_add(
                    projections[end]
                        .fields
                        .as_deref()
                        .map_or(0, <[String]>::len),
                );
                if end > start
                    && batch_param_count.saturating_add(entry_params)
                        > BLOCK_PROJECTION_MAX_EXTRA_PARAMS
                {
                    break;
                }
                batch_param_count = batch_param_count.saturating_add(entry_params);
                end += 1;
            }
            let batch = &projections[start..end];
            batch_count += 1;
            query_projected_entity_block_fields_batch(
                connection,
                chunk,
                &index_by_id,
                batch,
                batch_param_count,
                &mut blocks_by_slot,
            )?;
            start = end;
        }
    }
    for (hit, mut positioned_blocks) in chunk.iter_mut().zip(blocks_by_slot) {
        if batch_count > 1 {
            positioned_blocks.sort_by(|(pos_a, blk_a), (pos_b, blk_b)| {
                pos_a
                    .cmp(pos_b)
                    .then_with(|| blk_a.block_id.cmp(&blk_b.block_id))
            });
        }
        hit.block_fields = positioned_blocks
            .into_iter()
            .map(|(_, block)| block)
            .collect();
    }
    Ok(())
}

/// Executes one bind-variable-bounded SQLite batch of projected Top-Level Block fields.
fn query_projected_entity_block_fields_batch(
    connection: &Connection,
    chunk: &[EntityQueryHit],
    index_by_id: &HashMap<&str, usize>,
    projections: &[ValidatedBlockFieldProjection],
    extra_param_count: usize,
    blocks_by_slot: &mut [Vec<(i64, ProjectedBlockFields)>],
) -> Result<(), CoreError> {
    let mut sql = String::with_capacity(280 + chunk.len() * 2 + extra_param_count * 12);
    sql.push_str(
        "SELECT b.entity_id, b.block_id, b.directive, b.position, bf.field_index, bf.field_name, bf.token_kind, bf.value_raw
         FROM blocks b
         INNER JOIN block_fields bf
             ON bf.entity_id = b.entity_id AND bf.block_path = b.block_path
         WHERE b.entity_id IN (",
    );
    let mut params: Vec<&str> = Vec::with_capacity(chunk.len().saturating_add(extra_param_count));
    for (slot, hit) in chunk.iter().enumerate() {
        if slot > 0 {
            sql.push(',');
        }
        sql.push('?');
        params.push(hit.id.as_str());
    }
    sql.push_str(") AND b.parent_path IS NULL AND (");
    for (proj_index, projection) in projections.iter().enumerate() {
        if proj_index > 0 {
            sql.push_str(" OR ");
        }
        sql.push_str("(b.directive = ?");
        params.push(projection.block_directive.as_str());
        if let Some(selected) = projection.fields.as_deref() {
            sql.push_str(" AND bf.field_name IN (");
            for (field_idx, field_name) in selected.iter().enumerate() {
                if field_idx > 0 {
                    sql.push(',');
                }
                sql.push('?');
                params.push(field_name.as_str());
            }
            sql.push(')');
        }
        sql.push(')');
    }
    sql.push_str(
        ") ORDER BY b.entity_id ASC, b.position ASC, b.block_id ASC, bf.field_index ASC, bf.arg_index ASC",
    );

    let mut statement = connection.prepare(&sql).map_err(wrap_sqlite_error)?;
    let rows = statement
        .query_map(
            params_from_iter(params),
            map_projected_entity_block_field_row,
        )
        .map_err(wrap_sqlite_error)?;
    let mut active_block: Option<(usize, String)> = None;
    let mut active_field: Option<(usize, i64)> = None;
    for row_result in rows {
        let row = row_result.map_err(wrap_sqlite_error)?;
        let Some(&slot) = index_by_id.get(row.entity_id.as_str()) else {
            continue;
        };
        let is_same_block = active_block
            .as_ref()
            .is_some_and(|(active_slot, active_id)| {
                *active_slot == slot && active_id == &row.block_id
            });
        if !is_same_block {
            active_block = Some((slot, row.block_id.clone()));
            active_field = None;
            blocks_by_slot[slot].push((
                row.position,
                ProjectedBlockFields {
                    block_directive: row.block_directive,
                    block_id: row.block_id,
                    fields: Vec::new(),
                },
            ));
        }
        if let Some((_, target_block)) = blocks_by_slot[slot].last_mut() {
            append_projected_field_token(
                &mut target_block.fields,
                &mut active_field,
                slot,
                row.field_index,
                row.field_name,
                &row.token_kind,
                row.value_raw,
            );
        }
    }
    Ok(())
}

/// Attaches projected direct `entity_fields` onto each matched [`EntityQueryHit`] in bounded batches.
fn attach_projected_entity_fields(
    connection: &Connection,
    hits: &mut [EntityQueryHit],
    select_fields: Option<&[String]>,
) -> Result<(), CoreError> {
    if hits.is_empty() || matches!(select_fields, Some([])) {
        return Ok(());
    }
    for chunk in hits.chunks_mut(ENTITY_FIELDS_CHUNK_SIZE) {
        attach_projected_entity_fields_chunk(connection, chunk, select_fields)?;
    }
    Ok(())
}

/// Fetches and attaches projected `entity_fields` for one bounded slice without duplicating key strings.
fn attach_projected_entity_fields_chunk(
    connection: &Connection,
    chunk: &mut [EntityQueryHit],
    select_fields: Option<&[String]>,
) -> Result<(), CoreError> {
    let mut fields_by_slot: Vec<Vec<FieldNode>> = vec![Vec::new(); chunk.len()];
    {
        let mut index_by_id: HashMap<&str, usize> = HashMap::with_capacity(chunk.len());
        let mut sql = String::with_capacity(140 + chunk.len() * 2);
        sql.push_str(
            "SELECT entity_id, field_index, field_name, token_kind, value_raw
             FROM entity_fields
             WHERE entity_id IN (",
        );
        let mut params: Vec<&str> = Vec::with_capacity(
            chunk
                .len()
                .saturating_add(select_fields.map_or(0, <[String]>::len)),
        );
        for (slot, hit) in chunk.iter().enumerate() {
            if slot > 0 {
                sql.push(',');
            }
            sql.push('?');
            index_by_id.insert(hit.id.as_str(), slot);
            params.push(hit.id.as_str());
        }
        sql.push(')');

        if let Some(selected) = select_fields {
            append_field_name_in_clause(selected, &mut sql, &mut params);
        }
        sql.push_str(" ORDER BY entity_id ASC, field_index ASC, arg_index ASC");

        let mut statement = connection.prepare(&sql).map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map(params_from_iter(params), map_projected_entity_field_row)
            .map_err(wrap_sqlite_error)?;
        let mut active_group: Option<(usize, i64)> = None;
        for row_result in rows {
            let row = row_result.map_err(wrap_sqlite_error)?;
            let Some(&slot) = index_by_id.get(row.entity_id.as_str()) else {
                continue;
            };
            append_projected_field_token(
                &mut fields_by_slot[slot],
                &mut active_group,
                slot,
                row.field_index,
                row.field_name,
                &row.token_kind,
                row.value_raw,
            );
        }
    }
    for (hit, fields) in chunk.iter_mut().zip(fields_by_slot) {
        hit.fields = fields;
    }
    Ok(())
}

/// Appends a parameterized `AND field_name IN (?, ...)` filter clause onto `sql` and `params`.
fn append_field_name_in_clause<'a>(
    selected: &'a [String],
    sql: &mut String,
    params: &mut Vec<&'a str>,
) {
    sql.push_str(" AND field_name IN (");
    for (index, field_name) in selected.iter().enumerate() {
        if index > 0 {
            sql.push(',');
        }
        sql.push('?');
        params.push(field_name.as_str());
    }
    sql.push(')');
}

/// Collects mapped `rusqlite` rows into a pre-sized `Vec` to avoid repeated reallocations.
fn collect_rows_with_capacity<T>(
    rows: impl Iterator<Item = Result<T, rusqlite::Error>>,
    capacity: usize,
) -> Result<Vec<T>, CoreError> {
    let mut output = Vec::with_capacity(capacity);
    for row_result in rows {
        output.push(row_result.map_err(wrap_sqlite_error)?);
    }
    Ok(output)
}

/// Executes the compiled block `SELECT` statement, truncating any `+1` probe row before
/// hydrating projected block fields.
fn execute_block_rows(
    connection: &Connection,
    compiled: &CompiledSqlQuery,
) -> Result<(Vec<QueryResultItem>, bool), CoreError> {
    let mut hits = {
        let mut statement = connection
            .prepare(&compiled.select_sql)
            .map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map(
                params_from_iter(compiled.select_params.iter()),
                map_block_hit_row,
            )
            .map_err(wrap_sqlite_error)?;
        collect_rows_with_capacity(rows, compiled.limit.saturating_add(1))?
    };
    let has_more = hits.len() > compiled.limit;
    if has_more {
        hits.truncate(compiled.limit);
    }
    attach_projected_block_fields(connection, &mut hits, compiled.select_fields.as_deref())?;
    Ok((
        hits.into_iter().map(QueryResultItem::Block).collect(),
        has_more,
    ))
}

/// Executes the compiled entity `SELECT` statement, truncating any `+1` probe row before
/// hydrating projected entity fields.
fn execute_entity_rows(
    connection: &Connection,
    compiled: &CompiledSqlQuery,
) -> Result<(Vec<QueryResultItem>, bool), CoreError> {
    let mut hits = {
        let mut statement = connection
            .prepare(&compiled.select_sql)
            .map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map(
                params_from_iter(compiled.select_params.iter()),
                map_entity_hit_row,
            )
            .map_err(wrap_sqlite_error)?;
        collect_rows_with_capacity(rows, compiled.limit.saturating_add(1))?
    };
    let has_more = hits.len() > compiled.limit;
    if has_more {
        hits.truncate(compiled.limit);
    }
    attach_projected_entity_fields(connection, &mut hits, compiled.select_fields.as_deref())?;
    attach_projected_entity_block_fields(connection, &mut hits, &compiled.select_block_fields)?;
    Ok((
        hits.into_iter().map(QueryResultItem::Entity).collect(),
        has_more,
    ))
}

/// Executes the `COUNT(*)` query when pagination spans beyond the probed page.
fn execute_total_count(
    connection: &Connection,
    compiled: &CompiledSqlQuery,
) -> Result<usize, CoreError> {
    let mut count_stmt = connection
        .prepare(&compiled.count_sql)
        .map_err(wrap_sqlite_error)?;
    let total_i64: i64 = count_stmt
        .query_row(params_from_iter(compiled.count_params().iter()), |row| {
            row.get(0)
        })
        .map_err(wrap_sqlite_error)?;
    Ok(usize::try_from(total_i64).unwrap_or(0))
}

/// Maps one compiled Top-Level Block SQL row into [`BlockQueryHit`].
fn map_block_hit_row(row: &Row<'_>) -> Result<BlockQueryHit, rusqlite::Error> {
    let position_i64: i64 = row.get(7)?;
    let raw_modified: Option<String> = row.get(8)?;
    let modified = raw_modified.and_then(|value| NomUtcTimestamp::parse_strict(&value));
    Ok(BlockQueryHit {
        block_id: row.get(4)?,
        block_path: row.get(5)?,
        directive: row.get(6)?,
        entity_directive: row.get(1)?,
        entity_id: row.get(0)?,
        entity_title_plain: row.get(3)?,
        fields: Vec::new(),
        modified,
        plain_text: row.get(9)?,
        position: usize::try_from(position_i64).unwrap_or(0),
        relative_path: row.get(2)?,
    })
}

/// Maps one compiled entity SQL row into [`EntityQueryHit`].
fn map_entity_hit_row(row: &Row<'_>) -> Result<EntityQueryHit, rusqlite::Error> {
    let raw_modified: String = row.get(4)?;
    let modified =
        NomUtcTimestamp::parse_strict(&raw_modified).unwrap_or_else(NomUtcTimestamp::now);
    let block_count_i64: i64 = row.get(5)?;
    let error_count_i64: i64 = row.get(8)?;
    let warning_count_i64: i64 = row.get(9)?;
    let has_errors_i64: i64 = row.get(10)?;
    let has_missing_i64: i64 = row.get(11)?;
    let incoming_i64: i64 = row.get(12)?;
    let outgoing_i64: i64 = row.get(13)?;
    Ok(EntityQueryHit {
        block_count: usize::try_from(block_count_i64).unwrap_or(0),
        block_fields: Vec::new(),
        directive: row.get(2)?,
        fields: Vec::new(),
        has_missing_required_fields: has_missing_i64 != 0,
        has_validation_errors: has_errors_i64 != 0,
        id: row.get(0)?,
        incoming_link_count: usize::try_from(incoming_i64).unwrap_or(0),
        modified,
        outgoing_link_count: usize::try_from(outgoing_i64).unwrap_or(0),
        relative_path: row.get(1)?,
        revision: row.get(6)?,
        title_plain: row.get(3)?,
        validation_error_count: usize::try_from(error_count_i64).unwrap_or(0),
        validation_status: row.get(7)?,
        validation_warning_count: usize::try_from(warning_count_i64).unwrap_or(0),
    })
}

/// Maps one batched `block_fields` SQL row into [`ProjectedBlockFieldRow`].
fn map_projected_block_field_row(row: &Row<'_>) -> Result<ProjectedBlockFieldRow, rusqlite::Error> {
    Ok(ProjectedBlockFieldRow {
        block_path: row.get(1)?,
        entity_id: row.get(0)?,
        field_index: row.get(2)?,
        field_name: row.get(3)?,
        token_kind: row.get(4)?,
        value_raw: row.get(5)?,
    })
}

/// Maps one batched entity `block_fields` SQL row into [`ProjectedEntityBlockFieldRow`].
fn map_projected_entity_block_field_row(
    row: &Row<'_>,
) -> Result<ProjectedEntityBlockFieldRow, rusqlite::Error> {
    Ok(ProjectedEntityBlockFieldRow {
        block_directive: row.get(2)?,
        block_id: row.get(1)?,
        entity_id: row.get(0)?,
        field_index: row.get(4)?,
        field_name: row.get(5)?,
        position: row.get(3)?,
        token_kind: row.get(6)?,
        value_raw: row.get(7)?,
    })
}

/// Maps one batched `entity_fields` SQL row into [`ProjectedEntityFieldRow`].
fn map_projected_entity_field_row(
    row: &Row<'_>,
) -> Result<ProjectedEntityFieldRow, rusqlite::Error> {
    Ok(ProjectedEntityFieldRow {
        entity_id: row.get(0)?,
        field_index: row.get(1)?,
        field_name: row.get(2)?,
        token_kind: row.get(3)?,
        value_raw: row.get(4)?,
    })
}

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;

    use rusqlite::Connection;
    use stratomicon_library::nom_base::parse_nom_base_str;
    use stratomicon_ruleset::{compile, RulesetInput, RulesetOrigin};

    use crate::fs_util::FileStatSignature;
    use crate::query_engine::{
        FieldFilterOp, QueryComparisonOp, QueryFilter, QueryPagination, QuerySort, QuerySortBy,
        QuerySortDirection, QueryTarget, QueryValue, VaultQuery,
    };
    use crate::runtime::RelativeNomPath;
    use crate::storage::index::extract::prepare_entity_rows;
    use crate::storage::index::schema::{
        InsertStatements, INDEX_CONNECTION_PRAGMAS_SQL, INDEX_SECONDARY_INDEXES_SQL,
        INDEX_TABLES_SQL,
    };

    use super::*;

    const PLAN_TEST_RULESET: &str = r"NOM 1.0.0

ruleset 9pLaNrS001 2026-12-23T00:00:00Z {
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
        field assignee {
            name assignee
            cardinality 1 1
            arg 1 {
                type string
            }
        }
        field priority {
            name priority
            cardinality 0 1
            arg 1 {
                type int
                range 1 100
            }
        }
        field due_date {
            name due_date
            cardinality 0 1
            arg 1 {
                type date
            }
        }
        field archived {
            name archived
            cardinality 0 1
            arg 1 {
                type bool
            }
        }
    }

    entity_rule ent-contract 2026-12-23T00:00:00Z {
        directive acme::contract
        blocks open
        field customer {
            name customer
            cardinality 1 1
            arg 1 {
                type string
            }
        }
        field expires_on {
            name expires_on
            cardinality 1 1
            arg 1 {
                type date
            }
        }
    }

    block_rule blk-update 2026-12-23T00:00:00Z {
        directive acme::update
        applies_to acme::task
        field severity {
            name severity
            cardinality 0 1
            arg 1 {
                type int
            }
        }
        field owner {
            name owner
            cardinality 0 1
            arg 1 {
                type string
            }
        }
    }
}
";

    fn build_plan_registry() -> CompiledRegistry {
        let ast = parse_nom_base_str(PLAN_TEST_RULESET).expect("parse ruleset");
        compile(&[RulesetInput {
            file_node: &ast,
            origin: RulesetOrigin::External,
            verified_namespace: "acme",
        }])
        .expect("compile ruleset")
    }

    fn make_entity_id(prefix: char, index: usize) -> String {
        format!("{prefix}pLaN{index:05}")
    }

    fn seed_1500_entity_index(registry: &CompiledRegistry) -> Connection {
        let mut connection = Connection::open_in_memory().expect("open memory sqlite");
        super::super::schema::register_unicode_lower_function(&connection)
            .expect("register unicode_lower");
        connection
            .execute_batch(INDEX_CONNECTION_PRAGMAS_SQL)
            .expect("pragmas");
        connection
            .execute_batch(INDEX_TABLES_SQL)
            .expect("tables schema");
        connection
            .execute_batch(INDEX_SECONDARY_INDEXES_SQL)
            .expect("secondary indexes schema");

        let transaction = connection.transaction().expect("begin tx");
        {
            let mut inserts = InsertStatements::prepare(&transaction).expect("prepare inserts");
            for idx in 0..500usize {
                let id = make_entity_id('1', idx);
                let status = match idx % 10 {
                    0 => "open",
                    1 | 2 => "in_progress",
                    _ => "done",
                };
                let assignee = match idx % 20 {
                    0 => "Alice",
                    1 => "Bob",
                    2 => "Carol",
                    _ => "Dave",
                };
                let priority = (idx % 10) + 1;
                let month = (idx % 12) + 1;
                let day = (idx % 28) + 1;
                let archived = if idx % 25 == 0 { "true" } else { "false" };
                let target_doc = make_entity_id('3', idx % 400);
                let block_mod = if idx < 15 {
                    "2026-12-20T12:00:00Z"
                } else {
                    "2026-01-15T12:00:00Z"
                };
                let status_line = if idx < 10 {
                    String::new()
                } else {
                    format!("    status {status}\n")
                };
                let raw = format!(
                    "NOM 1.0.0\n\nacme::task {id} 2026-{month:02}-{day:02}T10:00:00Z {{\n{status_line}    assignee \"{assignee}\"\n    priority {priority}\n    due_date 2026-{month:02}-{day:02}\n    archived {archived}\n    acme::update u1 {block_mod} {{\n        severity {priority}\n        owner \"{assignee}\"\n    }}\n    text t1 2026-01-10T00:00:00Z {{\n        body \"See [[{target_doc}]]\"\n    }}\n}}\n"
                );
                let file = parse_nom_base_str(&raw).expect("parse task");
                let rel =
                    RelativeNomPath::parse(&format!("tasks/Task-{idx:04}.nom")).expect("path");
                let prepared = prepare_entity_rows(
                    &rel,
                    &file,
                    registry,
                    FileStatSignature::default(),
                    "sha256:plan",
                );
                inserts.insert_prepared(&prepared).expect("insert task");
            }

            for idx in 0..500usize {
                let id = make_entity_id('2', idx);
                let year = 2025 + (idx / 250);
                let month = (idx % 12) + 1;
                let day = (idx % 28) + 1;
                let raw = format!(
                    "NOM 1.0.0\n\nacme::contract {id} 2026-{month:02}-{day:02}T09:00:00Z {{\n    customer \"Customer {idx}\"\n    expires_on {year:04}-{month:02}-{day:02}\n}}\n"
                );
                let file = parse_nom_base_str(&raw).expect("parse contract");
                let rel = RelativeNomPath::parse(&format!("contracts/Contract-{idx:04}.nom"))
                    .expect("path");
                let prepared = prepare_entity_rows(
                    &rel,
                    &file,
                    registry,
                    FileStatSignature::default(),
                    "sha256:plan",
                );
                inserts.insert_prepared(&prepared).expect("insert contract");
            }

            for idx in 0..500usize {
                let id = make_entity_id('3', idx);
                let month = (idx % 12) + 1;
                let day = (idx % 28) + 1;
                let extra_block = if idx < 10 {
                    "    mermaid_diagram m1 2026-12-21T00:00:00Z {\n        source \"graph TD; A-->B\"\n    }\n"
                } else {
                    ""
                };
                let raw = format!(
                    "NOM 1.0.0\n\ndocument {id} 2026-{month:02}-{day:02}T08:00:00Z {{\n    doc_spec 0.1.0\n    properties p1 2026-02-01T00:00:00Z {{\n        owner \"team-{}\"\n    }}\n{extra_block}    text b1 2026-02-01T00:00:00Z {{\n        body \"Doc {idx}\"\n    }}\n}}\n",
                    idx % 25
                );
                let file = parse_nom_base_str(&raw).expect("parse doc");
                let rel = RelativeNomPath::parse(&format!("docs/Doc-{idx:04}.nom")).expect("path");
                let prepared = prepare_entity_rows(
                    &rel,
                    &file,
                    registry,
                    FileStatSignature::default(),
                    "sha256:plan",
                );
                inserts.insert_prepared(&prepared).expect("insert doc");
            }
        }
        transaction.commit().expect("commit seed");
        connection
            .execute_batch("PRAGMA analysis_limit = 400; ANALYZE;")
            .expect("analyze");
        connection
    }

    fn explain_plan(
        connection: &Connection,
        sql: &str,
        params: &[rusqlite::types::Value],
    ) -> String {
        let explain_sql = format!("EXPLAIN QUERY PLAN {sql}");
        let mut stmt = connection.prepare(&explain_sql).expect("prepare eqp");
        let rows = stmt
            .query_map(params_from_iter(params.iter()), |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .expect("query eqp");
        let mut out = String::new();
        for item in rows {
            let (id, parent, detail) = item.expect("eqp row");
            let _ = writeln!(out, "  [{id}<-{parent}] {detail}");
        }
        out
    }

    #[test]
    fn optimized_query_plans_use_covering_partial_indexes_driving_semijoins_and_zero_unneeded_sorts(
    ) {
        let registry = build_plan_registry();
        let conn = seed_1500_entity_index(&registry);

        // 1. Combined enum + case-insensitive string field + numeric field sort.
        let open_alice = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "acme::task".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "status".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("open".to_owned())),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "assignee".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("alice".to_owned())),
                        values: None,
                    },
                ],
            }),
            pagination: QueryPagination {
                limit: Some(50),
                ..QueryPagination::default()
            },
            select_block_fields: None,
            select_fields: Some(vec!["status".to_owned(), "priority".to_owned()]),
            sort: vec![QuerySort {
                block_directive: None,
                by: QuerySortBy::Field,
                direction: QuerySortDirection::Asc,
                field: Some("priority".to_owned()),
            }],
            target: QueryTarget::Entities,
        };
        let compiled =
            compile_query(&validate_query(&open_alice).expect("val"), &registry).expect("cmp");
        let plan = explain_plan(&conn, &compiled.select_sql, &compiled.select_params);
        assert!(plan.contains("CO-ROUTINE p"), "{plan}");
        assert!(
            plan.contains("COVERING INDEX idx_entity_fields_lookup "),
            "{plan}"
        );
        assert!(
            plan.contains("COVERING INDEX idx_entity_fields_lookup_nocase "),
            "{plan}"
        );
        assert!(
            plan.contains("COVERING INDEX idx_entity_fields_entity_name "),
            "{plan}"
        );
        assert!(
            plan.contains("COVERING INDEX idx_links_target_source ")
                && plan.contains("COVERING INDEX idx_links_source_target "),
            "{plan}"
        );
        assert!(!plan.contains("SCAN e"), "{plan}");
        let res = execute_vault_query_on_connection(
            &conn,
            &open_alice,
            &registry,
            IndexHealthStatus::Current,
        )
        .expect("exec");
        assert_eq!(res.items.len(), 24);
        assert_eq!(res.total_count, 24);
        assert!(!res.has_more);

        // 2. Date-range contracts fuse into a single covering B-tree range seek.
        let date_range = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "acme::contract".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "expires_on".to_owned(),
                        op: FieldFilterOp::Gte,
                        value: Some(QueryValue::String("2026-07-01".to_owned())),
                        values: None,
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "expires_on".to_owned(),
                        op: FieldFilterOp::Lte,
                        value: Some(QueryValue::String("2026-08-31".to_owned())),
                        values: None,
                    },
                ],
            }),
            pagination: QueryPagination {
                limit: Some(50),
                ..QueryPagination::default()
            },
            select_block_fields: None,
            select_fields: Some(vec!["customer".to_owned(), "expires_on".to_owned()]),
            sort: vec![QuerySort {
                block_directive: None,
                by: QuerySortBy::Field,
                direction: QuerySortDirection::Asc,
                field: Some("expires_on".to_owned()),
            }],
            target: QueryTarget::Entities,
        };
        let compiled =
            compile_query(&validate_query(&date_range).expect("val"), &registry).expect("cmp");
        let plan = explain_plan(&conn, &compiled.select_sql, &compiled.select_params);
        assert_eq!(plan.matches("LIST SUBQUERY").count(), 1, "{plan}");
        assert!(
            plan.contains("COVERING INDEX idx_entity_fields_lookup (field_name=? AND value_plain>? AND value_plain<?)"),
            "{plan}"
        );
        let res = execute_vault_query_on_connection(
            &conn,
            &date_range,
            &registry,
            IndexHealthStatus::Current,
        )
        .expect("exec");
        assert_eq!(res.items.len(), 42);
        assert_eq!(res.total_count, 42);

        // 2b. Numeric priority range fuses into a single partial covering index range seek.
        let priority_range = VaultQuery {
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
                        field: "priority".to_owned(),
                        op: FieldFilterOp::Lte,
                        value: Some(QueryValue::Int(4)),
                        values: None,
                    },
                ],
            }),
            pagination: QueryPagination {
                limit: Some(200),
                ..QueryPagination::default()
            },
            select_block_fields: None,
            select_fields: Some(vec![]),
            sort: vec![],
            target: QueryTarget::Entities,
        };
        let compiled =
            compile_query(&validate_query(&priority_range).expect("val"), &registry).expect("cmp");
        let plan = explain_plan(&conn, &compiled.select_sql, &compiled.select_params);
        assert_eq!(plan.matches("LIST SUBQUERY").count(), 1, "{plan}");
        assert!(
            plan.contains(
                "COVERING INDEX idx_entity_fields_num (field_name=? AND value_num>? AND value_num<?)"
            ),
            "{plan}"
        );
        let res = execute_vault_query_on_connection(
            &conn,
            &priority_range,
            &registry,
            IndexHealthStatus::Current,
        )
        .expect("exec");
        assert_eq!(res.total_count, 150);

        // 3. Orphan documents: NOT EXISTS + streaming modified DESC index with zero temp B-tree.
        let orphans = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "document".to_owned(),
                    },
                    QueryFilter::IncomingLinkCount {
                        op: QueryComparisonOp::Eq,
                        value: 0,
                    },
                ],
            }),
            pagination: QueryPagination {
                limit: Some(50),
                ..QueryPagination::default()
            },
            select_block_fields: None,
            select_fields: Some(vec![]),
            sort: vec![QuerySort {
                block_directive: None,
                by: QuerySortBy::Modified,
                direction: QuerySortDirection::Desc,
                field: None,
            }],
            target: QueryTarget::Entities,
        };
        let compiled =
            compile_query(&validate_query(&orphans).expect("val"), &registry).expect("cmp");
        assert!(
            compiled
                .select_sql
                .contains("NOT EXISTS (SELECT 1 FROM links l"),
            "{}",
            compiled.select_sql
        );
        let plan = explain_plan(&conn, &compiled.select_sql, &compiled.select_params);
        assert!(plan.contains("idx_entities_directive_modified"), "{plan}");
        assert!(!plan.contains("TEMP B-TREE"), "{plan}");
        let res = execute_vault_query_on_connection(
            &conn,
            &orphans,
            &registry,
            IndexHealthStatus::Current,
        )
        .expect("exec");
        assert_eq!(res.items.len(), 50);
        assert_eq!(res.total_count, 100);
        assert!(res.has_more);

        // 4. LinksTo drives from covering links index into entities PK.
        let links_to = VaultQuery {
            filter: Some(QueryFilter::LinksTo {
                target_entity_id: make_entity_id('3', 5),
            }),
            pagination: QueryPagination {
                limit: Some(50),
                ..QueryPagination::default()
            },
            select_block_fields: None,
            select_fields: Some(vec![]),
            sort: vec![],
            target: QueryTarget::Entities,
        };
        let compiled =
            compile_query(&validate_query(&links_to).expect("val"), &registry).expect("cmp");
        let plan = explain_plan(&conn, &compiled.select_sql, &compiled.select_params);
        assert!(plan.contains("LIST SUBQUERY"), "{plan}");
        assert!(
            plan.contains("COVERING INDEX idx_links_target_source"),
            "{plan}"
        );
        assert!(!plan.contains("SCAN e"), "{plan}");

        // 5. Blocks modified_since streams partial index with zero temp B-tree and no entities join in COUNT(*).
        let recent_blocks = VaultQuery {
            filter: Some(QueryFilter::ModifiedSince {
                timestamp: "2026-12-01".to_owned(),
            }),
            pagination: QueryPagination {
                limit: Some(50),
                ..QueryPagination::default()
            },
            select_block_fields: None,
            select_fields: None,
            sort: vec![QuerySort {
                block_directive: None,
                by: QuerySortBy::Modified,
                direction: QuerySortDirection::Desc,
                field: None,
            }],
            target: QueryTarget::Blocks,
        };
        let compiled =
            compile_query(&validate_query(&recent_blocks).expect("val"), &registry).expect("cmp");
        assert!(
            !compiled.count_sql.contains("INNER JOIN entities"),
            "{}",
            compiled.count_sql
        );
        let plan = explain_plan(&conn, &compiled.select_sql, &compiled.select_params);
        assert!(plan.contains("idx_blocks_top_modified"), "{plan}");
        assert!(!plan.contains("TEMP B-TREE"), "{plan}");

        // 6. Blocks filtered by directive + field drives from covering block_fields index with zero temp B-tree.
        let block_field = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::BlockType {
                        directive: "acme::update".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "owner".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::String("alice".to_owned())),
                        values: None,
                    },
                ],
            }),
            pagination: QueryPagination {
                limit: Some(50),
                ..QueryPagination::default()
            },
            select_block_fields: None,
            select_fields: Some(vec!["severity".to_owned(), "owner".to_owned()]),
            sort: vec![],
            target: QueryTarget::Blocks,
        };
        let compiled =
            compile_query(&validate_query(&block_field).expect("val"), &registry).expect("cmp");
        let plan = explain_plan(&conn, &compiled.select_sql, &compiled.select_params);
        assert!(
            plan.contains("COVERING INDEX idx_block_fields_name_nocase"),
            "{plan}"
        );
        assert!(!plan.contains("TEMP B-TREE"), "{plan}");
        let res = execute_vault_query_on_connection(
            &conn,
            &block_field,
            &registry,
            IndexHealthStatus::Current,
        )
        .expect("exec");
        assert_eq!(res.items.len(), 25);
        assert_eq!(res.total_count, 25);

        // 7. Entities filtered by rare BlockType drives from partial blocks index without scanning entities.
        let rare_block = VaultQuery {
            filter: Some(QueryFilter::BlockType {
                directive: "mermaid_diagram".to_owned(),
            }),
            pagination: QueryPagination {
                limit: Some(50),
                ..QueryPagination::default()
            },
            select_block_fields: None,
            select_fields: Some(vec![]),
            sort: vec![],
            target: QueryTarget::Entities,
        };
        let compiled =
            compile_query(&validate_query(&rare_block).expect("val"), &registry).expect("cmp");
        let plan = explain_plan(&conn, &compiled.select_sql, &compiled.select_params);
        assert!(plan.contains("idx_blocks_top_directive_modified"), "{plan}");
        assert!(!plan.contains("SCAN e"), "{plan}");
        let res = execute_vault_query_on_connection(
            &conn,
            &rare_block,
            &registry,
            IndexHealthStatus::Current,
        )
        .expect("exec");
        assert_eq!(res.items.len(), 10);
        assert_eq!(res.total_count, 10);

        // 8. Entities validation + 9. Bool field + 10. Blocks validation use partial/covering indexes.
        let val_entities = VaultQuery {
            filter: Some(QueryFilter::HasValidationErrors { value: true }),
            pagination: QueryPagination {
                limit: Some(50),
                ..QueryPagination::default()
            },
            select_block_fields: None,
            select_fields: Some(vec![]),
            sort: vec![],
            target: QueryTarget::Entities,
        };
        let compiled =
            compile_query(&validate_query(&val_entities).expect("val"), &registry).expect("cmp");
        let plan = explain_plan(&conn, &compiled.select_sql, &compiled.select_params);
        assert!(plan.contains("idx_entities_validation"), "{plan}");

        let bool_field = VaultQuery {
            filter: Some(QueryFilter::And {
                filters: vec![
                    QueryFilter::EntityType {
                        directive: "acme::task".to_owned(),
                    },
                    QueryFilter::Field {
                        arg_index: None,
                        block_directive: None,
                        case_sensitive: None,
                        field: "archived".to_owned(),
                        op: FieldFilterOp::Eq,
                        value: Some(QueryValue::Bool(true)),
                        values: None,
                    },
                ],
            }),
            pagination: QueryPagination {
                limit: Some(50),
                ..QueryPagination::default()
            },
            select_block_fields: None,
            select_fields: Some(vec!["archived".to_owned()]),
            sort: vec![],
            target: QueryTarget::Entities,
        };
        let compiled =
            compile_query(&validate_query(&bool_field).expect("val"), &registry).expect("cmp");
        let plan = explain_plan(&conn, &compiled.select_sql, &compiled.select_params);
        assert!(
            plan.contains("COVERING INDEX idx_entity_fields_bool"),
            "{plan}"
        );

        let val_blocks = VaultQuery {
            filter: Some(QueryFilter::HasValidationErrors { value: true }),
            pagination: QueryPagination {
                limit: Some(50),
                ..QueryPagination::default()
            },
            select_block_fields: None,
            select_fields: Some(vec![]),
            sort: vec![],
            target: QueryTarget::Blocks,
        };
        let compiled =
            compile_query(&validate_query(&val_blocks).expect("val"), &registry).expect("cmp");
        let plan = explain_plan(&conn, &compiled.select_sql, &compiled.select_params);
        assert!(
            plan.contains("COVERING INDEX idx_entity_diagnostics_top_severity"),
            "{plan}"
        );
        assert!(!plan.contains("SCAN b"), "{plan}");

        // 11. Row-value block_fields hydration seeks idx_block_fields_block with zero temp B-tree.
        let bf_sql = "SELECT entity_id, block_path, field_index, field_name, token_kind, value_raw FROM block_fields WHERE (entity_id, block_path) IN (VALUES (?,?),(?,?)) ORDER BY entity_id ASC, block_path ASC, field_index ASC, arg_index ASC";
        let bf_params = vec![
            rusqlite::types::Value::Text(make_entity_id('1', 0)),
            rusqlite::types::Value::Text("u1".to_owned()),
            rusqlite::types::Value::Text(make_entity_id('1', 1)),
            rusqlite::types::Value::Text("u1".to_owned()),
        ];
        let bf_plan = explain_plan(&conn, bf_sql, &bf_params);
        assert!(
            bf_plan.contains("SEARCH block_fields USING INDEX idx_block_fields_block"),
            "{bf_plan}"
        );
        assert!(!bf_plan.contains("TEMP B-TREE"), "{bf_plan}");

        // 12. Large match with ORDER BY + LIMIT defers link-count subqueries outside CO-ROUTINE p.
        let top_tasks = VaultQuery {
            filter: Some(QueryFilter::EntityType {
                directive: "acme::task".to_owned(),
            }),
            pagination: QueryPagination {
                limit: Some(20),
                ..QueryPagination::default()
            },
            select_block_fields: None,
            select_fields: Some(vec!["priority".to_owned()]),
            sort: vec![QuerySort {
                block_directive: None,
                by: QuerySortBy::Field,
                direction: QuerySortDirection::Asc,
                field: Some("priority".to_owned()),
            }],
            target: QueryTarget::Entities,
        };
        let compiled =
            compile_query(&validate_query(&top_tasks).expect("val"), &registry).expect("cmp");
        let plan = explain_plan(&conn, &compiled.select_sql, &compiled.select_params);
        let sort_pos = plan
            .find("USE TEMP B-TREE FOR ORDER BY")
            .expect("sort step");
        let link_pos = plan.find("idx_links_target_source").expect("link step");
        assert!(
            sort_pos < link_pos,
            "link-count subqueries must execute strictly after CO-ROUTINE ORDER BY + LIMIT:\n{plan}"
        );
        let res = execute_vault_query_on_connection(
            &conn,
            &top_tasks,
            &registry,
            IndexHealthStatus::Current,
        )
        .expect("exec");
        assert_eq!(res.items.len(), 20);
        assert_eq!(res.total_count, 500);
        assert!(res.has_more);
        for item in &res.items {
            let QueryResultItem::Entity(hit) = item else {
                continue;
            };
            assert_eq!(hit.outgoing_link_count, 1);
            assert_eq!(hit.incoming_link_count, 0);
        }
    }

    #[test]
    fn limit_plus_one_pagination_probe_preserves_exact_boundaries_and_out_of_range_totals() {
        let registry = build_plan_registry();
        let conn = seed_1500_entity_index(&registry);

        let base_filter = QueryFilter::And {
            filters: vec![
                QueryFilter::EntityType {
                    directive: "acme::task".to_owned(),
                },
                QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "status".to_owned(),
                    op: FieldFilterOp::Eq,
                    value: Some(QueryValue::String("open".to_owned())),
                    values: None,
                },
                QueryFilter::Field {
                    arg_index: None,
                    block_directive: None,
                    case_sensitive: None,
                    field: "assignee".to_owned(),
                    op: FieldFilterOp::Eq,
                    value: Some(QueryValue::String("alice".to_owned())),
                    values: None,
                },
            ],
        };

        // Exact boundary: total == limit (24 == 24) -> skips COUNT(*), has_more == false.
        let exact = execute_vault_query_on_connection(
            &conn,
            &VaultQuery {
                filter: Some(base_filter.clone()),
                pagination: QueryPagination {
                    limit: Some(24),
                    offset: Some(0),
                    cursor: None,
                },
                select_block_fields: None,
                select_fields: Some(vec![]),
                ..VaultQuery::default()
            },
            &registry,
            IndexHealthStatus::Current,
        )
        .expect("exact boundary");
        assert_eq!(exact.items.len(), 24);
        assert_eq!(exact.total_count, 24);
        assert!(!exact.has_more);
        assert!(exact.next_offset.is_none());

        // One below total: limit == 23 -> probe finds 24th row, runs COUNT(*), has_more == true.
        let one_below = execute_vault_query_on_connection(
            &conn,
            &VaultQuery {
                filter: Some(base_filter.clone()),
                pagination: QueryPagination {
                    limit: Some(23),
                    offset: Some(0),
                    cursor: None,
                },
                select_block_fields: None,
                select_fields: Some(vec![]),
                ..VaultQuery::default()
            },
            &registry,
            IndexHealthStatus::Current,
        )
        .expect("one below");
        assert_eq!(one_below.items.len(), 23);
        assert_eq!(one_below.total_count, 24);
        assert!(one_below.has_more);
        assert_eq!(one_below.next_offset, Some(23));

        // Final partial page: offset == 20, limit == 10 -> 4 items, total_count == 24, skips COUNT(*).
        let tail = execute_vault_query_on_connection(
            &conn,
            &VaultQuery {
                filter: Some(base_filter.clone()),
                pagination: QueryPagination {
                    limit: Some(10),
                    offset: Some(20),
                    cursor: None,
                },
                select_block_fields: None,
                select_fields: Some(vec![]),
                ..VaultQuery::default()
            },
            &registry,
            IndexHealthStatus::Current,
        )
        .expect("tail page");
        assert_eq!(tail.items.len(), 4);
        assert_eq!(tail.total_count, 24);
        assert!(!tail.has_more);

        // Out-of-range offset: offset == 100, limit == 10 -> 0 items, MUST fall back to COUNT(*) == 24.
        let past_end = execute_vault_query_on_connection(
            &conn,
            &VaultQuery {
                filter: Some(base_filter),
                pagination: QueryPagination {
                    limit: Some(10),
                    offset: Some(100),
                    cursor: None,
                },
                select_block_fields: None,
                select_fields: Some(vec![]),
                ..VaultQuery::default()
            },
            &registry,
            IndexHealthStatus::Current,
        )
        .expect("out of range");
        assert_eq!(past_end.items, Vec::new());
        assert_eq!(past_end.total_count, 24);
        assert!(!past_end.has_more);

        // Empty result at offset 0 -> total_count == 0 without COUNT(*).
        let empty = execute_vault_query_on_connection(
            &conn,
            &VaultQuery {
                filter: Some(QueryFilter::EntityType {
                    directive: "nonexistent_entity".to_owned(),
                }),
                pagination: QueryPagination {
                    limit: Some(10),
                    offset: Some(0),
                    cursor: None,
                },
                select_block_fields: None,
                select_fields: Some(vec![]),
                ..VaultQuery::default()
            },
            &registry,
            IndexHealthStatus::Current,
        )
        .expect("empty");
        assert_eq!(empty.items, Vec::new());
        assert_eq!(empty.total_count, 0);
        assert!(!empty.has_more);
    }
}
