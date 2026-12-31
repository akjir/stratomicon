// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind vault link-graph and local `N`-hop neighborhood queries over the disposable
//! `SQLite` v9 index (`entities`, `entity_fields`, and `links`).

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fmt::{Display, Formatter, Result as FmtResult, Write as _};
use std::str::FromStr;
use std::sync::{Mutex, PoisonError};

use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row};
use stratomicon_library::nom_base::{ArgumentToken, FieldNode};
use stratomicon_library::{is_valid_directive_name, is_valid_entity_id};

use crate::error::CoreError;
use crate::index_health::IndexHealthStatus;
use crate::nom::IndexStats;

use super::query::{collect_rows, query_count};
use super::schema::{wrap_sqlite_error, ReadSnapshotGuard};

/// Default local neighborhood hop depth when `center_entity_id` is supplied without `max_hops`.
pub const DEFAULT_GRAPH_LOCAL_HOPS: usize = 1;

/// Default maximum nodes returned by a single [`crate::CoreApi::get_link_graph`] query.
pub const DEFAULT_GRAPH_MAX_NODES: usize = 2_000;

/// Hard upper bound on deduplicated directed edges returned by a single link-graph query.
pub const MAX_GRAPH_EDGES: usize = 20_000;

/// Hard upper bound on local neighborhood BFS hop depth.
pub const MAX_GRAPH_HOPS: usize = 5;

/// Hard upper bound on nodes returned by a single link-graph query.
pub const MAX_GRAPH_NODES: usize = 5_000;

/// Hard upper bound on field names requested via [`LinkGraphRequest::select_fields`].
pub const MAX_GRAPH_SELECT_FIELDS: usize = 64;

/// Hard upper bound on deduplicated unresolved link entries returned in [`LinkGraph`].
pub const MAX_GRAPH_UNRESOLVED_LINKS: usize = 200;

/// Maximum entity IDs bound in one `IN (?, ...)` `SQLite` chunk to stay well below bind limits.
const GRAPH_SQL_CHUNK_SIZE: usize = 200;

/// Fixed cached SQL loading globally ordered graph nodes including zero-degree orphans.
const GLOBAL_GRAPH_NODES_WITH_ORPHANS_SQL: &str = "WITH resolved_links AS (
     SELECT l.source_entity_id, l.target_entity_id
     FROM links l
     INNER JOIN entities dst ON dst.id = l.target_entity_id
     WHERE l.source_entity_id != l.target_entity_id
 ),
 in_counts AS (
     SELECT target_entity_id AS entity_id, COUNT(*) AS cnt
     FROM resolved_links
     GROUP BY target_entity_id
 ),
 out_counts AS (
     SELECT source_entity_id AS entity_id, COUNT(*) AS cnt
     FROM resolved_links
     GROUP BY source_entity_id
 )
 SELECT
     e.id,
     e.relative_path,
     e.directive,
     e.title_plain,
     e.block_count,
     e.modified,
     e.validation_error_count,
     e.validation_warning_count,
     COALESCE(ic.cnt, 0) AS incoming_link_count,
     COALESCE(oc.cnt, 0) AS outgoing_link_count
 FROM entities e
 LEFT JOIN in_counts ic ON ic.entity_id = e.id
 LEFT JOIN out_counts oc ON oc.entity_id = e.id
 ORDER BY (COALESCE(ic.cnt, 0) + COALESCE(oc.cnt, 0)) DESC,
          e.title_plain COLLATE NOCASE ASC,
          e.relative_path ASC,
          e.id ASC
 LIMIT ?1";

/// Fixed cached SQL loading globally ordered graph nodes excluding zero-degree orphans.
const GLOBAL_GRAPH_NODES_NO_ORPHANS_SQL: &str = "WITH resolved_links AS (
     SELECT l.source_entity_id, l.target_entity_id
     FROM links l
     INNER JOIN entities dst ON dst.id = l.target_entity_id
     WHERE l.source_entity_id != l.target_entity_id
 ),
 in_counts AS (
     SELECT target_entity_id AS entity_id, COUNT(*) AS cnt
     FROM resolved_links
     GROUP BY target_entity_id
 ),
 out_counts AS (
     SELECT source_entity_id AS entity_id, COUNT(*) AS cnt
     FROM resolved_links
     GROUP BY source_entity_id
 )
 SELECT
     e.id,
     e.relative_path,
     e.directive,
     e.title_plain,
     e.block_count,
     e.modified,
     e.validation_error_count,
     e.validation_warning_count,
     COALESCE(ic.cnt, 0) AS incoming_link_count,
     COALESCE(oc.cnt, 0) AS outgoing_link_count
 FROM entities e
 LEFT JOIN in_counts ic ON ic.entity_id = e.id
 LEFT JOIN out_counts oc ON oc.entity_id = e.id
 WHERE (COALESCE(ic.cnt, 0) + COALESCE(oc.cnt, 0)) > 0
 ORDER BY (COALESCE(ic.cnt, 0) + COALESCE(oc.cnt, 0)) DESC,
          e.title_plain COLLATE NOCASE ASC,
          e.relative_path ASC,
          e.id ASC
 LIMIT ?1";

/// Fixed cached SQL loading globally ordered resolved directed graph edges via covering index.
const GLOBAL_GRAPH_EDGES_SQL: &str = "SELECT
     l.source_entity_id,
     l.target_entity_id,
     COUNT(*) AS weight,
     MAX(CASE WHEN l.link_kind = 'inline' THEN 1 ELSE 0 END) AS has_inline,
     MAX(CASE WHEN l.link_kind = 'field_ref' THEN 1 ELSE 0 END) AS has_field_ref
 FROM links l INDEXED BY idx_links_source_target
 INNER JOIN entities dst ON dst.id = l.target_entity_id
 WHERE l.target_entity_id != l.source_entity_id
 GROUP BY l.source_entity_id, l.target_entity_id
 ORDER BY weight DESC, l.source_entity_id ASC, l.target_entity_id ASC
 LIMIT ?1";

/// Entity-blind vault link graph snapshot returned by [`crate::CoreApi::get_link_graph`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LinkGraph {
    /// Center entity ID when this graph represents a local `N`-hop neighborhood (`None` for global).
    pub center_entity_id: Option<String>,
    /// Effective local BFS traversal direction (`None` for global).
    pub direction: Option<LinkGraphDirection>,
    /// Deduplicated directed inter-document edges whose endpoints are both present in `nodes`.
    pub edges: Vec<LinkGraphEdge>,
    /// Observable `SQLite` index consistency status at the time this graph snapshot was read.
    pub index_status: IndexHealthStatus,
    /// Effective hop depth applied in local neighborhood mode (`None` for global).
    pub max_hops: Option<usize>,
    /// Ordered graph nodes matching the requested scope and bounds.
    pub nodes: Vec<LinkGraphNode>,
    /// Total distinct resolved inter-document directed edges across the entire vault index.
    pub total_edge_count: usize,
    /// Total indexed entities across the entire vault index.
    pub total_entity_count: usize,
    /// True when node or edge caps truncated the returned graph relative to the requested scope.
    pub truncated: bool,
    /// Total indexed links across the vault whose target entity ID does not exist in `entities`.
    pub unresolved_link_count: usize,
    /// Bounded deduplicated unresolved link details (scoped to `nodes` in local mode).
    pub unresolved_links: Vec<LinkGraphUnresolvedLink>,
}

/// Traversal direction applied during local `N`-hop BFS neighborhood expansion.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum LinkGraphDirection {
    /// Traverse both outgoing and incoming links (undirected neighborhood).
    #[default]
    Both,
    /// Traverse only incoming backlinks (`source -> frontier`).
    Incoming,
    /// Traverse only outgoing forward links (`frontier -> target`).
    Outgoing,
}

impl LinkGraphDirection {
    /// Returns the canonical wire string representation for this direction.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Both => "both",
            Self::Incoming => "incoming",
            Self::Outgoing => "outgoing",
        }
    }
}

impl Display for LinkGraphDirection {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.as_str())
    }
}

impl FromStr for LinkGraphDirection {
    type Err = CoreError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value.trim() {
            "both" => Ok(Self::Both),
            "incoming" => Ok(Self::Incoming),
            "outgoing" => Ok(Self::Outgoing),
            _ => Err(CoreError::InvalidQuery {
                detail: "Graph direction must be one of both, incoming, or outgoing.".to_owned(),
            }),
        }
    }
}

/// Deduplicated directed link edge between two distinct indexed entities in [`LinkGraph`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LinkGraphEdge {
    /// True when at least one `field_ref` link connects `source_id` to `target_id`.
    pub has_field_ref: bool,
    /// True when at least one `inline` `[[...]]` link connects `source_id` to `target_id`.
    pub has_inline: bool,
    /// Stable 10-character Base62 `<entity_id>` of the linking entity.
    pub source_id: String,
    /// Stable 10-character Base62 `<entity_id>` of the referenced entity.
    pub target_id: String,
    /// Total indexed link occurrences from `source_id` to `target_id`.
    pub weight: usize,
}

/// Indexed entity node entry inside [`LinkGraph`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LinkGraphNode {
    /// Number of Top-Level Blocks inside this entity (`0` identifies a canonical stub entity).
    pub block_count: usize,
    /// Root `<entity_directive>` name (for example `document`, `template`, or `<plugin>::<noun>`).
    pub directive: String,
    /// Direct entity fields in declaration order (projected by `select_fields` when specified).
    pub fields: Vec<FieldNode>,
    /// Minimum link hop distance from `center_entity_id` (`None` in global mode).
    pub hop_distance: Option<usize>,
    /// Immutable 10-character Base62 `<entity_id>`.
    pub id: String,
    /// Total resolved incoming inter-document links targeting this entity across the full vault.
    pub incoming_link_count: usize,
    /// Canonical UTC ISO-8601 entity modified timestamp from the `.nom` header.
    pub modified: String,
    /// Total resolved outgoing inter-document links emitted by this entity across the full vault.
    pub outgoing_link_count: usize,
    /// Normalized relative `.nom` file path inside the active vault.
    pub relative_path: String,
    /// Display title derived from the `.nom` filename stem.
    pub title_plain: String,
    /// Number of Layer 2 validation error diagnostics indexed for this entity.
    pub validation_error_count: usize,
    /// Number of Layer 2 validation warning diagnostics indexed for this entity.
    pub validation_warning_count: usize,
}

/// Parameters controlling [`crate::CoreApi::get_link_graph`] scope, bounds, and field projection.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct LinkGraphRequest {
    /// Optional center `<entity_id>` for a local `N`-hop neighborhood (`None` returns global graph).
    pub center_entity_id: Option<String>,
    /// Local BFS traversal direction (`both`, `incoming`, or `outgoing`; defaults to `both`).
    pub direction: Option<LinkGraphDirection>,
    /// Whether zero-degree entities are included in global mode (defaults to `true`).
    pub include_orphans: Option<bool>,
    /// Local neighborhood hop depth (`1..=MAX_GRAPH_HOPS`, defaults to `1` when centered).
    pub max_hops: Option<usize>,
    /// Maximum nodes returned (`1..=MAX_GRAPH_NODES`, defaults to [`DEFAULT_GRAPH_MAX_NODES`]).
    pub max_nodes: Option<usize>,
    /// Optional direct entity field allowlist (`None` returns all fields; `Some([])` returns none).
    pub select_fields: Option<Vec<String>>,
}

/// Deduplicated unresolved link entry referencing an entity ID absent from the active index.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LinkGraphUnresolvedLink {
    /// Total unresolved link occurrences from `source_id` targeting `target_entity_id`.
    pub count: usize,
    /// True when at least one unresolved `field_ref` link targets `target_entity_id`.
    pub has_field_ref: bool,
    /// True when at least one unresolved `inline` `[[...]]` link targets `target_entity_id`.
    pub has_inline: bool,
    /// Stable 10-character Base62 `<entity_id>` of the linking indexed entity.
    pub source_id: String,
    /// Target `<entity_id>` absent from `entities`.
    pub target_entity_id: String,
}

/// Cached vault-wide link-graph aggregate totals keyed by `SQLite` `PRAGMA data_version`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct VaultGraphTotals {
    pub(super) edges: usize,
    pub(super) entities: usize,
    pub(super) unresolved_links: usize,
}

/// Borrowed write-invalidated / `data_version`-keyed caches passed from [`super::store::VaultIndex`].
pub(super) struct GraphQueryCaches<'a> {
    pub(super) graph_totals: &'a Mutex<Option<(i64, VaultGraphTotals)>>,
    pub(super) stats: &'a Mutex<Option<(i64, IndexStats)>>,
}

/// Single decoded row returned by the batched `entity_fields` projection query.
struct EntityFieldRow {
    entity_id: String,
    field_index: i64,
    field_name: String,
    token_kind: String,
    value_raw: String,
}

/// Validated, normalized request parameters for link-graph execution.
struct ValidatedGraphRequest {
    center_entity_id: Option<String>,
    direction: Option<LinkGraphDirection>,
    include_orphans: bool,
    max_hops: Option<usize>,
    max_nodes: usize,
    select_fields: Option<Vec<String>>,
}

/// Executes an entity-blind global or local `N`-hop link-graph query inside one atomic
/// `SQLite` WAL read snapshot, reusing cached vault-wide totals when valid for the current
/// `SQLite` `PRAGMA data_version` and filtering/limiting edges inside `SQLite`.
///
/// # Errors
///
/// Returns [`CoreError::InvalidIdentifier`], [`CoreError::InvalidQuery`],
/// [`CoreError::EntityNotFound`], or [`CoreError::IndexFailure`].
pub(super) fn query_link_graph(
    connection: &Connection,
    request: &LinkGraphRequest,
    index_status: IndexHealthStatus,
    caches: &GraphQueryCaches<'_>,
) -> Result<LinkGraph, CoreError> {
    query_link_graph_with_edge_limit(connection, request, index_status, caches, MAX_GRAPH_EDGES)
}

/// Internal parameterized link-graph implementation allowing unit tests to exercise `max_edges`
/// SQLite `LIMIT` truncation deterministically without building 20,000+ fixtures.
fn query_link_graph_with_edge_limit(
    connection: &Connection,
    request: &LinkGraphRequest,
    index_status: IndexHealthStatus,
    caches: &GraphQueryCaches<'_>,
    max_edges: usize,
) -> Result<LinkGraph, CoreError> {
    let validated = validate_graph_request(request)?;
    let snapshot = ReadSnapshotGuard::begin(connection)?;
    let data_version: i64 = connection
        .query_row("PRAGMA data_version", [], |row| row.get(0))
        .map_err(wrap_sqlite_error)?;

    let cached_totals = {
        let guard = caches
            .graph_totals
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        guard
            .filter(|(version, _)| *version == data_version)
            .map(|(_, totals)| totals)
    };
    let cached_stats_counts = if cached_totals.is_none() {
        let guard = caches.stats.lock().unwrap_or_else(PoisonError::into_inner);
        guard
            .as_ref()
            .filter(|(version, _)| *version == data_version)
            .map(|(_, stats)| (stats.entity_count, stats.broken_link_count))
    } else {
        None
    };

    let (total_entity_count, unresolved_link_count) = if let Some(totals) = cached_totals {
        (totals.entities, totals.unresolved_links)
    } else if let Some((entity_count, broken_count)) = cached_stats_counts {
        (entity_count, broken_count)
    } else {
        let entities = query_count(connection, "SELECT COUNT(*) FROM entities")?;
        let broken = query_count(
            connection,
            "SELECT COUNT(*) FROM links l
             WHERE NOT EXISTS (
                 SELECT 1 FROM entities dst WHERE dst.id = l.target_entity_id
             )",
        )?;
        (entities, broken)
    };

    let (mut nodes, nodes_truncated) = match validated.center_entity_id.as_deref() {
        Some(center_id) => {
            let max_hops = validated.max_hops.unwrap_or(DEFAULT_GRAPH_LOCAL_HOPS);
            let direction = validated.direction.unwrap_or_default();
            load_local_graph_nodes(
                connection,
                center_id,
                max_hops,
                direction,
                validated.max_nodes,
            )?
        }
        None => {
            load_global_graph_nodes(connection, validated.include_orphans, validated.max_nodes)?
        }
    };

    attach_fields_to_graph_nodes(connection, &mut nodes, validated.select_fields.as_deref())?;
    let is_complete_global_node_set = validated.center_entity_id.is_none() && !nodes_truncated;
    let (edges, edges_truncated) = if nodes.len() < 2 {
        (Vec::new(), false)
    } else if is_complete_global_node_set {
        load_global_graph_edges_with_limit(connection, max_edges)?
    } else {
        load_subgraph_edges_with_limit(connection, &nodes, max_edges)?
    };

    let unresolved_links = if unresolved_link_count == 0 {
        Vec::new()
    } else if validated.center_entity_id.is_some() {
        load_local_unresolved_links(connection, &nodes)?
    } else {
        load_global_unresolved_links(connection)?
    };
    let truncated = nodes_truncated || edges_truncated;

    // Reuse cached vault-wide edge count or non-truncated global edges before running a full scan.
    let total_edge_count = if let Some(totals) = cached_totals {
        totals.edges
    } else if is_complete_global_node_set && !edges_truncated {
        edges.len()
    } else {
        query_count(
            connection,
            "SELECT COUNT(*) FROM (
                 SELECT 1
                 FROM links l
                 INNER JOIN entities dst ON dst.id = l.target_entity_id
                 WHERE l.source_entity_id != l.target_entity_id
                 GROUP BY l.source_entity_id, l.target_entity_id
             )",
        )?
    };

    if cached_totals.is_none() {
        let mut guard = caches
            .graph_totals
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        *guard = Some((
            data_version,
            VaultGraphTotals {
                edges: total_edge_count,
                entities: total_entity_count,
                unresolved_links: unresolved_link_count,
            },
        ));
    }

    snapshot.finish()?;

    Ok(LinkGraph {
        center_entity_id: validated.center_entity_id,
        direction: validated.direction,
        edges,
        index_status,
        max_hops: validated.max_hops,
        nodes,
        total_edge_count,
        total_entity_count,
        truncated,
        unresolved_link_count,
        unresolved_links,
    })
}

/// Appends one ordered `entity_fields` row directly onto a graph node's field list.
fn append_graph_node_field_row(
    fields: &mut Vec<FieldNode>,
    active_group: &mut Option<(usize, i64)>,
    slot: usize,
    row: EntityFieldRow,
) {
    let token = if row.token_kind == "bare" {
        ArgumentToken::BareWord(row.value_raw)
    } else {
        ArgumentToken::QuotedString(row.value_raw)
    };
    if *active_group == Some((slot, row.field_index)) {
        if let Some(last) = fields.last_mut() {
            last.arguments.push(token);
        }
        return;
    }
    *active_group = Some((slot, row.field_index));
    fields.push(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![token],
        name: row.field_name,
        span: None,
    });
}

/// Attaches optional direct entity fields onto every selected [`LinkGraphNode`] in bounded chunks.
fn attach_fields_to_graph_nodes(
    connection: &Connection,
    nodes: &mut [LinkGraphNode],
    select_fields: Option<&[String]>,
) -> Result<(), CoreError> {
    if nodes.is_empty() || matches!(select_fields, Some([])) {
        return Ok(());
    }
    for chunk in nodes.chunks_mut(GRAPH_SQL_CHUNK_SIZE) {
        attach_fields_chunk(connection, chunk, select_fields)?;
    }
    Ok(())
}

/// Attaches projected `entity_fields` rows for one bounded slice of graph nodes.
fn attach_fields_chunk(
    connection: &Connection,
    chunk: &mut [LinkGraphNode],
    select_fields: Option<&[String]>,
) -> Result<(), CoreError> {
    let field_filter_len = select_fields.map_or(0, <[String]>::len);
    let mut index_by_id: HashMap<String, usize> = HashMap::with_capacity(chunk.len());
    let mut parameters: Vec<SqlValue> = Vec::with_capacity(chunk.len() + field_filter_len);
    for (slot, node) in chunk.iter().enumerate() {
        index_by_id.insert(node.id.clone(), slot);
        parameters.push(SqlValue::Text(node.id.clone()));
    }

    let mut sql = String::with_capacity(180 + (chunk.len() + field_filter_len).saturating_mul(2));
    sql.push_str(
        "SELECT entity_id, field_index, field_name, token_kind, value_raw
         FROM entity_fields
         WHERE entity_id IN (",
    );
    push_placeholders(&mut sql, chunk.len());
    sql.push(')');

    if let Some(field_names) = select_fields {
        sql.push_str(" AND field_name IN (");
        push_placeholders(&mut sql, field_names.len());
        sql.push(')');
        for field_name in field_names {
            parameters.push(SqlValue::Text(field_name.clone()));
        }
    }
    sql.push_str(" ORDER BY entity_id ASC, field_index ASC, arg_index ASC");

    let mut statement = connection.prepare(&sql).map_err(wrap_sqlite_error)?;
    let rows = statement
        .query_map(params_from_iter(parameters), map_entity_field_row)
        .map_err(wrap_sqlite_error)?;
    let mut active_group: Option<(usize, i64)> = None;
    for row_result in rows {
        let row = row_result.map_err(wrap_sqlite_error)?;
        let Some(&slot) = index_by_id.get(&row.entity_id) else {
            continue;
        };
        append_graph_node_field_row(&mut chunk[slot].fields, &mut active_group, slot, row);
    }
    Ok(())
}

/// Fetches distinct 1-hop resolved neighbors for one bounded frontier chunk according to `direction`.
fn fetch_frontier_neighbors(
    connection: &Connection,
    frontier_chunk: &[String],
    direction: LinkGraphDirection,
    distances: &HashMap<String, usize>,
    next_candidates: &mut BTreeSet<String>,
) -> Result<(), CoreError> {
    if matches!(
        direction,
        LinkGraphDirection::Both | LinkGraphDirection::Outgoing
    ) {
        let outgoing_sql = format!(
            "SELECT DISTINCT l.target_entity_id
             FROM links l
             INNER JOIN entities dst ON dst.id = l.target_entity_id
             WHERE l.source_entity_id IN ({})
               AND l.target_entity_id != l.source_entity_id",
            build_placeholder_list(frontier_chunk.len())
        );
        let outgoing_params: Vec<SqlValue> = frontier_chunk
            .iter()
            .map(|entity_id| SqlValue::Text(entity_id.clone()))
            .collect();
        let mut outgoing_stmt = connection
            .prepare(&outgoing_sql)
            .map_err(wrap_sqlite_error)?;
        let outgoing_rows = outgoing_stmt
            .query_map(params_from_iter(outgoing_params), |row| {
                row.get::<_, String>(0)
            })
            .map_err(wrap_sqlite_error)?;
        for target_id in collect_rows(outgoing_rows)? {
            if !distances.contains_key(&target_id) {
                next_candidates.insert(target_id);
            }
        }
    }

    if matches!(
        direction,
        LinkGraphDirection::Both | LinkGraphDirection::Incoming
    ) {
        let incoming_sql = format!(
            "SELECT DISTINCT l.source_entity_id
             FROM links l
             WHERE l.target_entity_id IN ({})
               AND l.source_entity_id != l.target_entity_id",
            build_placeholder_list(frontier_chunk.len())
        );
        let incoming_params: Vec<SqlValue> = frontier_chunk
            .iter()
            .map(|entity_id| SqlValue::Text(entity_id.clone()))
            .collect();
        let mut incoming_stmt = connection
            .prepare(&incoming_sql)
            .map_err(wrap_sqlite_error)?;
        let incoming_rows = incoming_stmt
            .query_map(params_from_iter(incoming_params), |row| {
                row.get::<_, String>(0)
            })
            .map_err(wrap_sqlite_error)?;
        for source_id in collect_rows(incoming_rows)? {
            if !distances.contains_key(&source_id) {
                next_candidates.insert(source_id);
            }
        }
    }
    Ok(())
}

/// Fetches metadata and full-vault resolved link counts for a bounded chunk of entity IDs
/// using batched `GROUP BY` CTEs with reused numbered bind parameters.
fn fetch_local_nodes_chunk(
    connection: &Connection,
    id_chunk: &[String],
    distances: &HashMap<String, usize>,
    output: &mut Vec<LinkGraphNode>,
) -> Result<(), CoreError> {
    let numbered_placeholders = build_numbered_placeholder_list(id_chunk.len());
    let sql = format!(
        "WITH in_counts AS (
             SELECT li.target_entity_id AS entity_id, COUNT(*) AS cnt
             FROM links li
             WHERE li.target_entity_id IN ({numbered_placeholders})
               AND li.source_entity_id != li.target_entity_id
             GROUP BY li.target_entity_id
         ),
         out_counts AS (
             SELECT lo.source_entity_id AS entity_id, COUNT(*) AS cnt
             FROM links lo
             INNER JOIN entities dst ON dst.id = lo.target_entity_id
             WHERE lo.source_entity_id IN ({numbered_placeholders})
               AND lo.target_entity_id != lo.source_entity_id
             GROUP BY lo.source_entity_id
         )
         SELECT
             e.id,
             e.relative_path,
             e.directive,
             e.title_plain,
             e.block_count,
             e.modified,
             e.validation_error_count,
             e.validation_warning_count,
             COALESCE(ic.cnt, 0) AS incoming_link_count,
             COALESCE(oc.cnt, 0) AS outgoing_link_count
         FROM entities e
         LEFT JOIN in_counts ic ON ic.entity_id = e.id
         LEFT JOIN out_counts oc ON oc.entity_id = e.id
         WHERE e.id IN ({numbered_placeholders})"
    );
    let parameters: Vec<SqlValue> = id_chunk
        .iter()
        .map(|entity_id| SqlValue::Text(entity_id.clone()))
        .collect();
    let mut statement = connection.prepare(&sql).map_err(wrap_sqlite_error)?;
    let rows = statement
        .query_map(params_from_iter(parameters), |row| {
            map_link_graph_node_row(row, None)
        })
        .map_err(wrap_sqlite_error)?;
    for mut node in collect_rows(rows)? {
        node.hop_distance = distances.get(&node.id).copied();
        output.push(node);
    }
    Ok(())
}

/// Loads up to `max_nodes` globally ordered graph nodes, detecting truncation via `LIMIT + 1`.
fn load_global_graph_nodes(
    connection: &Connection,
    include_orphans: bool,
    max_nodes: usize,
) -> Result<(Vec<LinkGraphNode>, bool), CoreError> {
    let sql = if include_orphans {
        GLOBAL_GRAPH_NODES_WITH_ORPHANS_SQL
    } else {
        GLOBAL_GRAPH_NODES_NO_ORPHANS_SQL
    };
    let fetch_limit = i64::try_from(max_nodes.saturating_add(1)).unwrap_or(i64::MAX);
    let mut statement = connection.prepare(sql).map_err(wrap_sqlite_error)?;
    let rows = statement
        .query_map(params![fetch_limit], |row| {
            map_link_graph_node_row(row, None)
        })
        .map_err(wrap_sqlite_error)?;
    let mut nodes = collect_rows(rows)?;
    let truncated = nodes.len() > max_nodes;
    if truncated {
        nodes.truncate(max_nodes);
    }
    Ok((nodes, truncated))
}

/// Loads up to [`MAX_GRAPH_UNRESOLVED_LINKS`] deduplicated vault-wide unresolved link records.
fn load_global_unresolved_links(
    connection: &Connection,
) -> Result<Vec<LinkGraphUnresolvedLink>, CoreError> {
    let limit = i64::try_from(MAX_GRAPH_UNRESOLVED_LINKS).unwrap_or(i64::MAX);
    let mut statement = connection
        .prepare(
            "SELECT
                 l.source_entity_id,
                 l.target_entity_id,
                 COUNT(*) AS cnt,
                 MAX(CASE WHEN l.link_kind = 'inline' THEN 1 ELSE 0 END) AS has_inline,
                 MAX(CASE WHEN l.link_kind = 'field_ref' THEN 1 ELSE 0 END) AS has_field_ref
             FROM links l
             WHERE NOT EXISTS (
                 SELECT 1 FROM entities dst WHERE dst.id = l.target_entity_id
             )
             GROUP BY l.source_entity_id, l.target_entity_id
             ORDER BY cnt DESC, l.source_entity_id ASC, l.target_entity_id ASC
             LIMIT ?1",
        )
        .map_err(wrap_sqlite_error)?;
    let rows = statement
        .query_map(params![limit], map_unresolved_link_row)
        .map_err(wrap_sqlite_error)?;
    collect_rows(rows)
}

/// Loads up to `max_edges` globally ordered resolved inter-document edges directly inside `SQLite`
/// using `ORDER BY weight DESC, source_entity_id ASC, target_entity_id ASC LIMIT (max_edges + 1)`.
fn load_global_graph_edges_with_limit(
    connection: &Connection,
    max_edges: usize,
) -> Result<(Vec<LinkGraphEdge>, bool), CoreError> {
    let fetch_limit = i64::try_from(max_edges.saturating_add(1)).unwrap_or(i64::MAX);
    let mut statement = connection
        .prepare(GLOBAL_GRAPH_EDGES_SQL)
        .map_err(wrap_sqlite_error)?;
    let rows = statement
        .query_map(params![fetch_limit], map_link_graph_edge_row)
        .map_err(wrap_sqlite_error)?;
    let mut edges = collect_rows(rows)?;
    let truncated = edges.len() > max_edges;
    if truncated {
        edges.truncate(max_edges);
    }
    Ok((edges, truncated))
}

/// Loads up to `max_edges` deduplicated directed edges strictly connecting entities in `nodes`,
/// chunking source-endpoint queries by [`GRAPH_SQL_CHUNK_SIZE`] to avoid `SQLite` parameter
/// limits, filtering target endpoints against an in-memory `HashSet<&str>`, and keeping bounded
/// top-`max_edges` retention in deterministic `(weight DESC, source ASC, target ASC)` order.
fn load_subgraph_edges_with_limit(
    connection: &Connection,
    nodes: &[LinkGraphNode],
    max_edges: usize,
) -> Result<(Vec<LinkGraphEdge>, bool), CoreError> {
    if nodes.len() < 2 || max_edges == 0 {
        return Ok((Vec::new(), false));
    }
    let node_ids: HashSet<&str> = nodes.iter().map(|node| node.id.as_str()).collect();
    let compact_threshold = max_edges.saturating_mul(2).max(256);
    let mut edges: Vec<LinkGraphEdge> = Vec::new();
    let mut truncated = false;

    for chunk in nodes.chunks(GRAPH_SQL_CHUNK_SIZE) {
        let placeholders = build_placeholder_list(chunk.len());
        let sql = format!(
            "SELECT
                 l.source_entity_id,
                 l.target_entity_id,
                 COUNT(*) AS weight,
                 MAX(CASE WHEN l.link_kind = 'inline' THEN 1 ELSE 0 END) AS has_inline,
                 MAX(CASE WHEN l.link_kind = 'field_ref' THEN 1 ELSE 0 END) AS has_field_ref
             FROM links l
             WHERE l.source_entity_id IN ({placeholders})
               AND l.target_entity_id != l.source_entity_id
             GROUP BY l.source_entity_id, l.target_entity_id"
        );
        let parameters: Vec<SqlValue> = chunk
            .iter()
            .map(|node| SqlValue::Text(node.id.clone()))
            .collect();
        let mut statement = connection.prepare(&sql).map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map(params_from_iter(parameters), map_link_graph_edge_row)
            .map_err(wrap_sqlite_error)?;
        for row_result in rows {
            let edge = row_result.map_err(wrap_sqlite_error)?;
            if !node_ids.contains(edge.target_id.as_str()) {
                continue;
            }
            edges.push(edge);
            if edges.len() > compact_threshold {
                sort_link_graph_edges(&mut edges);
                edges.truncate(max_edges);
                truncated = true;
            }
        }
    }

    sort_link_graph_edges(&mut edges);
    if edges.len() > max_edges {
        truncated = true;
        edges.truncate(max_edges);
    }
    Ok((edges, truncated))
}

/// Sorts directed graph edges into canonical `(weight DESC, source_id ASC, target_id ASC)` order.
fn sort_link_graph_edges(edges: &mut [LinkGraphEdge]) {
    edges.sort_unstable_by(|left, right| {
        right
            .weight
            .cmp(&left.weight)
            .then_with(|| left.source_id.cmp(&right.source_id))
            .then_with(|| left.target_id.cmp(&right.target_id))
    });
}

/// Runs a bounded BFS from `center_id` up to `max_hops` over `links` indexes honoring `direction`.
fn load_local_graph_nodes(
    connection: &Connection,
    center_id: &str,
    max_hops: usize,
    direction: LinkGraphDirection,
    max_nodes: usize,
) -> Result<(Vec<LinkGraphNode>, bool), CoreError> {
    let center_exists: Option<i64> = connection
        .prepare("SELECT 1 FROM entities WHERE id = ?1")
        .map_err(wrap_sqlite_error)?
        .query_row(params![center_id], |row| row.get(0))
        .optional()
        .map_err(wrap_sqlite_error)?;
    if center_exists.is_none() {
        return Err(CoreError::EntityNotFound);
    }

    let mut distances: HashMap<String, usize> = HashMap::new();
    distances.insert(center_id.to_owned(), 0);
    let mut frontier: Vec<String> = vec![center_id.to_owned()];
    let mut truncated = false;

    for hop in 1..=max_hops {
        if frontier.is_empty() {
            break;
        }
        let mut next_candidates = BTreeSet::new();
        for chunk in frontier.chunks(GRAPH_SQL_CHUNK_SIZE) {
            fetch_frontier_neighbors(
                connection,
                chunk,
                direction,
                &distances,
                &mut next_candidates,
            )?;
        }
        if next_candidates.is_empty() {
            break;
        }
        let remaining = max_nodes.saturating_sub(distances.len());
        if remaining == 0 {
            truncated = true;
            break;
        }
        if next_candidates.len() > remaining {
            truncated = true;
        }
        let mut next_frontier = Vec::with_capacity(next_candidates.len().min(remaining));
        for candidate_id in next_candidates.into_iter().take(remaining) {
            distances.insert(candidate_id.clone(), hop);
            next_frontier.push(candidate_id);
        }
        frontier = next_frontier;
    }

    let mut ordered_ids: Vec<String> = distances.keys().cloned().collect();
    ordered_ids.sort_unstable();
    let mut nodes = Vec::with_capacity(ordered_ids.len());
    for chunk in ordered_ids.chunks(GRAPH_SQL_CHUNK_SIZE) {
        fetch_local_nodes_chunk(connection, chunk, &distances, &mut nodes)?;
    }

    nodes.sort_unstable_by(|left, right| {
        let left_hop = left.hop_distance.unwrap_or(usize::MAX);
        let right_hop = right.hop_distance.unwrap_or(usize::MAX);
        let left_degree = left
            .incoming_link_count
            .saturating_add(left.outgoing_link_count);
        let right_degree = right
            .incoming_link_count
            .saturating_add(right.outgoing_link_count);
        left_hop
            .cmp(&right_hop)
            .then_with(|| right_degree.cmp(&left_degree))
            .then_with(|| cmp_case_insensitive(&left.title_plain, &right.title_plain))
            .then_with(|| left.relative_path.cmp(&right.relative_path))
            .then_with(|| left.id.cmp(&right.id))
    });

    Ok((nodes, truncated))
}

/// Loads up to [`MAX_GRAPH_UNRESOLVED_LINKS`] deduplicated unresolved links emitted by `nodes`.
fn load_local_unresolved_links(
    connection: &Connection,
    nodes: &[LinkGraphNode],
) -> Result<Vec<LinkGraphUnresolvedLink>, CoreError> {
    if nodes.is_empty() {
        return Ok(Vec::new());
    }
    let chunk_limit = i64::try_from(MAX_GRAPH_UNRESOLVED_LINKS).unwrap_or(i64::MAX);
    let mut unresolved = Vec::with_capacity(MAX_GRAPH_UNRESOLVED_LINKS);
    for chunk in nodes.chunks(GRAPH_SQL_CHUNK_SIZE) {
        let placeholders = build_placeholder_list(chunk.len());
        let sql = format!(
            "SELECT
                 l.source_entity_id,
                 l.target_entity_id,
                 COUNT(*) AS cnt,
                 MAX(CASE WHEN l.link_kind = 'inline' THEN 1 ELSE 0 END) AS has_inline,
                 MAX(CASE WHEN l.link_kind = 'field_ref' THEN 1 ELSE 0 END) AS has_field_ref
             FROM links l
             WHERE l.source_entity_id IN ({placeholders})
               AND NOT EXISTS (
                   SELECT 1 FROM entities dst WHERE dst.id = l.target_entity_id
               )
             GROUP BY l.source_entity_id, l.target_entity_id
             ORDER BY cnt DESC, l.source_entity_id ASC, l.target_entity_id ASC
             LIMIT ?"
        );
        let mut parameters: Vec<SqlValue> = Vec::with_capacity(chunk.len().saturating_add(1));
        for node in chunk {
            parameters.push(SqlValue::Text(node.id.clone()));
        }
        parameters.push(SqlValue::Integer(chunk_limit));
        let mut statement = connection.prepare(&sql).map_err(wrap_sqlite_error)?;
        let rows = statement
            .query_map(params_from_iter(parameters), map_unresolved_link_row)
            .map_err(wrap_sqlite_error)?;
        unresolved.extend(collect_rows(rows)?);
        if unresolved.len() > MAX_GRAPH_UNRESOLVED_LINKS {
            unresolved.sort_unstable_by(|left, right| {
                right
                    .count
                    .cmp(&left.count)
                    .then_with(|| left.source_id.cmp(&right.source_id))
                    .then_with(|| left.target_entity_id.cmp(&right.target_entity_id))
            });
            unresolved.truncate(MAX_GRAPH_UNRESOLVED_LINKS);
        }
    }

    unresolved.sort_unstable_by(|left, right| {
        right
            .count
            .cmp(&left.count)
            .then_with(|| left.source_id.cmp(&right.source_id))
            .then_with(|| left.target_entity_id.cmp(&right.target_entity_id))
    });
    unresolved.truncate(MAX_GRAPH_UNRESOLVED_LINKS);
    Ok(unresolved)
}

/// Builds a comma-separated numbered placeholder list (`?1,?2,...`) of length `count`.
fn build_numbered_placeholder_list(count: usize) -> String {
    let mut output = String::with_capacity(count.saturating_mul(4));
    for index in 1..=count {
        if index > 1 {
            output.push(',');
        }
        let _ = write!(output, "?{index}");
    }
    output
}

/// Builds a comma-separated placeholder list (`?,?,...`) of length `count`.
fn build_placeholder_list(count: usize) -> String {
    let mut output = String::with_capacity(count.saturating_mul(2));
    push_placeholders(&mut output, count);
    output
}

/// Zero-allocation case-insensitive string comparator with an ASCII fast path.
fn cmp_case_insensitive(left: &str, right: &str) -> std::cmp::Ordering {
    if left.is_ascii() && right.is_ascii() {
        return left
            .bytes()
            .map(|byte| byte.to_ascii_lowercase())
            .cmp(right.bytes().map(|byte| byte.to_ascii_lowercase()));
    }
    left.chars()
        .flat_map(char::to_lowercase)
        .cmp(right.chars().flat_map(char::to_lowercase))
}

/// Maps one batched `entity_fields` SQL row into [`EntityFieldRow`].
fn map_entity_field_row(row: &Row<'_>) -> Result<EntityFieldRow, rusqlite::Error> {
    Ok(EntityFieldRow {
        entity_id: row.get(0)?,
        field_index: row.get(1)?,
        field_name: row.get(2)?,
        token_kind: row.get(3)?,
        value_raw: row.get(4)?,
    })
}

/// Maps one aggregated link edge SQL row into [`LinkGraphEdge`].
fn map_link_graph_edge_row(row: &Row<'_>) -> Result<LinkGraphEdge, rusqlite::Error> {
    let weight_i64: i64 = row.get(2)?;
    let has_inline_i64: i64 = row.get(3)?;
    let has_field_ref_i64: i64 = row.get(4)?;
    Ok(LinkGraphEdge {
        has_field_ref: has_field_ref_i64 != 0,
        has_inline: has_inline_i64 != 0,
        source_id: row.get(0)?,
        target_id: row.get(1)?,
        weight: usize::try_from(weight_i64).unwrap_or(1).max(1),
    })
}

/// Maps one entity + degree SQL row into [`LinkGraphNode`].
fn map_link_graph_node_row(
    row: &Row<'_>,
    hop_distance: Option<usize>,
) -> Result<LinkGraphNode, rusqlite::Error> {
    let block_count_i64: i64 = row.get(4)?;
    let validation_error_i64: i64 = row.get(6)?;
    let validation_warning_i64: i64 = row.get(7)?;
    let incoming_i64: i64 = row.get(8)?;
    let outgoing_i64: i64 = row.get(9)?;
    Ok(LinkGraphNode {
        block_count: usize::try_from(block_count_i64).unwrap_or(0),
        directive: row.get(2)?,
        fields: Vec::new(),
        hop_distance,
        id: row.get(0)?,
        incoming_link_count: usize::try_from(incoming_i64).unwrap_or(0),
        modified: row.get(5)?,
        outgoing_link_count: usize::try_from(outgoing_i64).unwrap_or(0),
        relative_path: row.get(1)?,
        title_plain: row.get(3)?,
        validation_error_count: usize::try_from(validation_error_i64).unwrap_or(0),
        validation_warning_count: usize::try_from(validation_warning_i64).unwrap_or(0),
    })
}

/// Maps one aggregated unresolved link SQL row into [`LinkGraphUnresolvedLink`].
fn map_unresolved_link_row(row: &Row<'_>) -> Result<LinkGraphUnresolvedLink, rusqlite::Error> {
    let count_i64: i64 = row.get(2)?;
    let has_inline_i64: i64 = row.get(3)?;
    let has_field_ref_i64: i64 = row.get(4)?;
    Ok(LinkGraphUnresolvedLink {
        count: usize::try_from(count_i64).unwrap_or(1).max(1),
        has_field_ref: has_field_ref_i64 != 0,
        has_inline: has_inline_i64 != 0,
        source_id: row.get(0)?,
        target_entity_id: row.get(1)?,
    })
}

/// Appends `count` comma-separated `?` bind placeholders onto `sql`.
fn push_placeholders(sql: &mut String, count: usize) {
    for index in 0..count {
        if index > 0 {
            sql.push(',');
        }
        sql.push('?');
    }
}

/// Validates and normalizes caller-supplied [`LinkGraphRequest`] parameters.
fn validate_graph_request(request: &LinkGraphRequest) -> Result<ValidatedGraphRequest, CoreError> {
    let center_entity_id = match request.center_entity_id.as_deref() {
        Some(raw_id) => {
            let trimmed = raw_id.trim();
            if !is_valid_entity_id(trimmed) {
                return Err(CoreError::InvalidIdentifier);
            }
            Some(trimmed.to_owned())
        }
        None => None,
    };

    if let Some(hops) = request.max_hops {
        if hops == 0 || hops > MAX_GRAPH_HOPS {
            return Err(CoreError::InvalidQuery {
                detail: format!("Graph max_hops must be between 1 and {MAX_GRAPH_HOPS}."),
            });
        }
    }
    let max_hops = center_entity_id
        .as_ref()
        .map(|_| request.max_hops.unwrap_or(DEFAULT_GRAPH_LOCAL_HOPS));
    let direction = center_entity_id
        .as_ref()
        .map(|_| request.direction.unwrap_or_default());

    let max_nodes = match request.max_nodes {
        Some(limit) if limit == 0 || limit > MAX_GRAPH_NODES => {
            return Err(CoreError::InvalidQuery {
                detail: format!("Graph max_nodes must be between 1 and {MAX_GRAPH_NODES}."),
            });
        }
        Some(limit) => limit,
        None => DEFAULT_GRAPH_MAX_NODES,
    };

    let select_fields = match request.select_fields.as_deref() {
        None => None,
        Some(fields) => {
            if fields.len() > MAX_GRAPH_SELECT_FIELDS {
                return Err(CoreError::InvalidQuery {
                    detail: format!(
                        "Graph select_fields exceeds maximum allowed count ({MAX_GRAPH_SELECT_FIELDS})."
                    ),
                });
            }
            let mut unique = BTreeSet::new();
            let mut ordered = Vec::with_capacity(fields.len());
            for field_name in fields {
                if !is_valid_directive_name(field_name) {
                    return Err(CoreError::InvalidQuery {
                        detail:
                            "Graph projected field name must be a valid lowercase NOM identifier."
                                .to_owned(),
                    });
                }
                if unique.insert(field_name.clone()) {
                    ordered.push(field_name.clone());
                }
            }
            Some(ordered)
        }
    };

    Ok(ValidatedGraphRequest {
        center_entity_id,
        direction,
        include_orphans: request.include_orphans.unwrap_or(true),
        max_hops,
        max_nodes,
        select_fields,
    })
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
    use super::super::store::{ReadOnlyVaultIndex, VaultIndex};
    use super::*;

    static GRAPH_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_graph_db(label: &str) -> (PathBuf, PathBuf) {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let seq = GRAPH_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-graph-unit-{label}-{}-{nanos}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        let db = dir.join(INDEX_FILE_NAME);
        (dir, db)
    }

    #[test]
    fn sqlite_filtered_subgraph_edges_enforce_weight_order_limit_and_exact_totals() {
        let (dir, db_path) = temp_graph_db("edge-limit-scaling");
        let mut index = VaultIndex::open(&db_path).expect("open index");
        let registry = CompiledRegistry::empty();

        // Build 220 nodes (> GRAPH_SQL_CHUNK_SIZE): 2 hubs linking to 218 spokes + weighted hub-to-hub.
        let primary_hub = "4hUbGrPh01";
        let secondary_hub = "4hUbGrPh02";
        let mut primary_links = String::from("[[4hUbGrPh02]] [[4hUbGrPh02]] [[4hUbGrPh02]]");
        let mut secondary_links = String::from("[[4hUbGrPh01]] [[4hUbGrPh01]]");
        for idx in 0..218_u32 {
            let spoke_id = format!("4sPk{idx:06}");
            let _ = write!(primary_links, " [[{spoke_id}]]");
            if idx < 50 {
                let _ = write!(secondary_links, " [[{spoke_id}]]");
            }
            let spoke_body = if idx < 10 {
                format!("[[{primary_hub}]] [[{secondary_hub}]]")
            } else {
                String::new()
            };
            let source = format!(
                "NOM 1.0.0\n\ndocument {spoke_id} 2026-12-28T00:00:00Z {{\n    text b1 2026-12-28T00:00:00Z {{\n        body \"{spoke_body}\"\n    }}\n}}\n"
            );
            let file = parse_nom_base_str(&source).expect("parse spoke");
            let rel = RelativeNomPath::parse(&format!("spokes/S{idx:03}.nom")).expect("path");
            index
                .upsert_entity(
                    &rel,
                    &file,
                    &registry,
                    FileStatSignature::default(),
                    "sha256:spoke",
                )
                .expect("upsert spoke");
        }
        for (id, name, links) in [
            (primary_hub, "HubA.nom", primary_links),
            (secondary_hub, "HubB.nom", secondary_links),
        ] {
            let source = format!(
                "NOM 1.0.0\n\ndocument {id} 2026-12-28T00:00:00Z {{\n    text b1 2026-12-28T00:00:00Z {{\n        body \"{links}\"\n    }}\n}}\n"
            );
            let file = parse_nom_base_str(&source).expect("parse hub");
            let rel = RelativeNomPath::parse(name).expect("hub path");
            index
                .upsert_entity(
                    &rel,
                    &file,
                    &registry,
                    FileStatSignature::default(),
                    "sha256:hub",
                )
                .expect("upsert hub");
        }

        // Exact distinct edges: HubA->(HubB + 218 spokes) = 219; HubB->(HubA + 50 spokes) = 51;
        // 10 spokes->(HubA + HubB) = 20 => 290 total distinct edges across 220 entities.
        let full_global = index
            .get_link_graph(&LinkGraphRequest::default(), IndexHealthStatus::Current)
            .expect("full global graph");
        assert_eq!(full_global.total_entity_count, 220);
        assert_eq!(full_global.total_edge_count, 290);
        assert_eq!(full_global.edges.len(), 290);
        assert!(!full_global.truncated);
        assert_eq!(full_global.edges[0].source_id, primary_hub);
        assert_eq!(full_global.edges[0].target_id, secondary_hub);
        assert_eq!(full_global.edges[0].weight, 3);
        assert_eq!(full_global.edges[1].source_id, secondary_hub);
        assert_eq!(full_global.edges[1].target_id, primary_hub);
        assert_eq!(full_global.edges[1].weight, 2);

        // Verify SQLite edge LIMIT truncation preserves exact vault-wide total_edge_count (290)
        // and returns the top-weighted edges in deterministic order on both global and local queries.
        let totals_cache = Mutex::new(None);
        let stats_cache = Mutex::new(None);
        let caches = GraphQueryCaches {
            graph_totals: &totals_cache,
            stats: &stats_cache,
        };
        let limited_global = query_link_graph_with_edge_limit(
            index.connection_for_test(),
            &LinkGraphRequest::default(),
            IndexHealthStatus::Current,
            &caches,
            25,
        )
        .expect("edge-limited global graph");
        assert!(limited_global.truncated);
        assert_eq!(limited_global.edges.len(), 25);
        assert_eq!(limited_global.total_edge_count, 290);
        assert_eq!(limited_global.edges, full_global.edges[..25]);

        let limited_local = query_link_graph_with_edge_limit(
            index.connection_for_test(),
            &LinkGraphRequest {
                center_entity_id: Some(primary_hub.to_owned()),
                max_hops: Some(1),
                ..LinkGraphRequest::default()
            },
            IndexHealthStatus::Current,
            &caches,
            25,
        )
        .expect("edge-limited local graph reusing cached totals");
        assert!(limited_local.truncated);
        assert_eq!(limited_local.nodes.len(), 220);
        assert_eq!(limited_local.edges.len(), 25);
        assert_eq!(limited_local.total_edge_count, 290);
        assert_eq!(limited_local.edges, full_global.edges[..25]);

        // Verify ReadOnlyVaultIndex (PRAGMA query_only = ON) executes the 220-node subgraph query
        // cleanly and invalidates cached totals after a writer mutation.
        let read_only = ReadOnlyVaultIndex::open(&db_path).expect("open read-only index");
        let ro_local = read_only
            .get_link_graph(
                &LinkGraphRequest {
                    center_entity_id: Some(secondary_hub.to_owned()),
                    max_hops: Some(1),
                    ..LinkGraphRequest::default()
                },
                IndexHealthStatus::Current,
            )
            .expect("read-only local graph");
        assert_eq!(ro_local.total_entity_count, 220);
        assert_eq!(ro_local.total_edge_count, 290);
        assert_eq!(ro_local.nodes.len(), 52);

        // Writer adds a new orphan entity -> ReadOnlyVaultIndex must observe 221 via data_version.
        let orphan_file =
            parse_nom_base_str("NOM 1.0.0\n\ndocument 4oRpHn9999 2026-12-28T00:00:00Z {\n}\n")
                .expect("parse orphan");
        let orphan_path = RelativeNomPath::parse("Orphan.nom").expect("orphan path");
        index
            .upsert_entity(
                &orphan_path,
                &orphan_file,
                &registry,
                FileStatSignature::default(),
                "sha256:orphan",
            )
            .expect("upsert orphan");
        let ro_local_after = read_only
            .get_link_graph(
                &LinkGraphRequest {
                    center_entity_id: Some(secondary_hub.to_owned()),
                    max_hops: Some(1),
                    ..LinkGraphRequest::default()
                },
                IndexHealthStatus::Current,
            )
            .expect("read-only local graph after writer commit");
        assert_eq!(ro_local_after.total_entity_count, 221);
        assert_eq!(ro_local_after.total_edge_count, 290);

        drop(read_only);
        drop(index);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn global_graph_edges_query_uses_covering_idx_links_source_target() {
        let (dir, db_path) = temp_graph_db("covering-links-edge-scan");
        let index = VaultIndex::open(&db_path).expect("open index");
        let explain_sql = format!("EXPLAIN QUERY PLAN {GLOBAL_GRAPH_EDGES_SQL}");
        let mut stmt = index
            .connection_for_test()
            .prepare(&explain_sql)
            .expect("prepare explain");
        let plan_lines: Vec<String> = stmt
            .query_map(params![100_i64], |row| row.get::<_, String>(3))
            .expect("query explain")
            .collect::<Result<Vec<_>, _>>()
            .expect("collect explain");
        let joined = plan_lines.join(" | ");
        assert!(
            joined.contains("COVERING INDEX idx_links_source_target"),
            "global link graph edge scan must be covered by idx_links_source_target, got: {joined}"
        );
        drop(stmt);
        drop(index);
        let _ = fs::remove_dir_all(&dir);
    }
}
