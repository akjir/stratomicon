// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind wire DTOs for entity summaries, details, link resolution, filters, `SQLite` index
//! statistics, Layer 1 diagnostics, and raw `.nom` save/validation payloads.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    BacklinkEntry, CoreError, CreateEntityRequest, EntityDetail, EntityFilter, EntityPage,
    EntitySummary, IndexHealthSnapshot, IndexRepairReport, IndexStats, LinkGraph,
    LinkGraphDirection, LinkGraphEdge, LinkGraphNode, LinkGraphRequest, LinkGraphUnresolvedLink,
    NomDiagnostic, OutgoingLinkEntry, RawNomSaveResult, RawNomValidation,
};

use crate::nom_ast::{self, NomBlockDto, NomFieldDto, NomFileDto};
use crate::ruleset_validation::{CompileErrorDto, ValidationReportDto};

/// Serializable incoming backlink DTO targeting an indexed entity.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BacklinkEntryDto {
    /// Optional explicit inline interlink label.
    pub label: Option<String>,
    /// Link origin classification (`"inline"` or `"field_ref"`).
    pub link_kind: &'static str,
    /// Optional colon-joined source block path (`None` for entity direct fields).
    pub source_block_path: Option<String>,
    /// Stable 10-character Base62 ID of the referencing entity.
    pub source_entity_id: String,
    /// Source `<field_name>` containing the link.
    pub source_field: String,
    /// Normalized relative `.nom` path of the referencing entity.
    pub source_relative_path: String,
    /// Display title derived from the referencing `.nom` filename stem.
    pub source_title_plain: String,
}

impl From<BacklinkEntry> for BacklinkEntryDto {
    fn from(entry: BacklinkEntry) -> Self {
        Self {
            label: entry.label,
            link_kind: entry.link_kind.as_str(),
            source_block_path: entry.source_block_path,
            source_entity_id: entry.source_entity_id,
            source_field: entry.source_field,
            source_relative_path: entry.source_relative_path,
            source_title_plain: entry.source_title_plain,
        }
    }
}

/// Request DTO accepted across IPC, HTTP, and MCP to create any Layer-1-valid `.nom` entity.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateEntityRequestDto {
    /// Optional rule-blind `key=value` Entity header attributes (`0..=16`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub attributes: BTreeMap<String, String>,
    /// Optional initial Top-Level Blocks supplied by the caller or plugin.
    #[serde(default)]
    pub blocks: Vec<NomBlockDto>,
    /// Target root `<entity_directive>` name.
    pub directive: String,
    /// Optional initial direct Entity Fields supplied by the caller or plugin.
    #[serde(default)]
    pub fields: Vec<NomFieldDto>,
    /// Optional explicit relative `.nom` file path inside the vault.
    #[serde(default)]
    pub relative_path: Option<String>,
    /// Display title used to derive the `.nom` filename stem when `relative_path` is omitted.
    pub title: String,
}

impl CreateEntityRequestDto {
    /// Converts this wire request into a validated [`CreateEntityRequest`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when nested blocks, fields, arguments, header attributes, or timestamps violate bounds.
    pub fn try_into_core(self) -> Result<CreateEntityRequest, CoreError> {
        nom_ast::validate_wire_entity_statement_count(self.fields.len(), self.blocks.len())?;
        nom_ast::validate_wire_header_attributes(&self.attributes, true)?;
        let fields = nom_ast::convert_wire_fields(self.fields)?;
        let blocks = nom_ast::convert_wire_blocks(self.blocks)?;
        Ok(CreateEntityRequest {
            attributes: self.attributes,
            blocks,
            directive: self.directive,
            fields,
            relative_path: self.relative_path,
            title: self.title,
        })
    }
}

/// Complete resolved `.nom` entity payload shared across Tauri IPC, HTTP REST, and MCP.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityDetailDto {
    /// Incoming backlinks targeting this entity from across the vault.
    pub backlinks: Vec<BacklinkEntryDto>,
    /// Complete Layer 1 `NOM Base 1.0.0` AST.
    pub file: NomFileDto,
    /// Consistency status of the disposable `SQLite` index (`"current"`, `"dirty"`, `"rebuilding"`, `"degraded"`).
    pub index_status: &'static str,
    /// Outgoing interlinks and ruleset-typed field references emitted by this entity.
    pub outgoing_links: Vec<OutgoingLinkEntryDto>,
    /// Exact UTF-8 `.nom` source text persisted on disk.
    pub raw_nom: String,
    /// Normalized relative `.nom` file path inside the active vault.
    pub relative_path: String,
    /// Canonical `sha256:<64-lowercase-hex>` revision computed over the exact raw file bytes.
    pub revision: String,
    /// Isolated `check_ruleset` authoring errors when `file.entity.directive == "ruleset"`.
    pub ruleset_errors: Vec<CompileErrorDto>,
    /// Aggregate rule-blind `SQLite` index statistics.
    pub stats: IndexStatsDto,
    /// Display title derived from the `.nom` filename stem.
    pub title: String,
    /// Read-only Layer 2 `STRAT-RULESET 0.5.0` validation report.
    pub validation: ValidationReportDto,
}

impl From<EntityDetail> for EntityDetailDto {
    fn from(detail: EntityDetail) -> Self {
        Self {
            backlinks: detail
                .backlinks
                .into_iter()
                .map(BacklinkEntryDto::from)
                .collect(),
            file: NomFileDto::from(detail.file),
            index_status: detail.index_status.as_str(),
            outgoing_links: detail
                .outgoing_links
                .into_iter()
                .map(OutgoingLinkEntryDto::from)
                .collect(),
            raw_nom: detail.raw_nom,
            relative_path: detail.relative_path,
            revision: detail.revision,
            ruleset_errors: detail
                .ruleset_errors
                .into_iter()
                .map(CompileErrorDto::from)
                .collect(),
            stats: IndexStatsDto::from(detail.stats),
            title: detail.title,
            validation: ValidationReportDto::from(detail.validation),
        }
    }
}

/// Universal rule-blind filter DTO accepted by `list_entities` across IPC, HTTP, and MCP.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityFilterDto {
    /// Optional Top-Level or Nested Block directive filter.
    #[serde(default)]
    pub block_directive: Option<String>,
    /// Optional block field name filter.
    #[serde(default)]
    pub block_field_name: Option<String>,
    /// Optional block field plain-text value filter paired with `block_field_name`.
    #[serde(default)]
    pub block_field_value: Option<String>,
    /// Optional opaque pagination cursor (`"offset:<N>"`) taking precedence over `offset`.
    #[serde(default)]
    pub cursor: Option<String>,
    /// Optional exact root `<entity_directive>` filter.
    #[serde(default)]
    pub directive: Option<String>,
    /// Optional direct Entity field name filter.
    #[serde(default)]
    pub entity_field_name: Option<String>,
    /// Optional hierarchical slash-delimited prefix filter paired with `entity_field_name`.
    #[serde(default)]
    pub entity_field_prefix: Option<String>,
    /// Optional direct Entity field plain-text value filter paired with `entity_field_name`.
    #[serde(default)]
    pub entity_field_value: Option<String>,
    /// Optional maximum number of entities to return.
    #[serde(default)]
    pub limit: Option<usize>,
    /// Optional zero-based result offset applied after deterministic ordering.
    #[serde(default)]
    pub offset: Option<usize>,
    /// Optional case-insensitive substring query across titles, paths, fields, and block text.
    #[serde(default)]
    pub search_query: Option<String>,
}

impl From<EntityFilterDto> for EntityFilter {
    fn from(dto: EntityFilterDto) -> Self {
        Self {
            block_directive: dto.block_directive,
            block_field_name: dto.block_field_name,
            block_field_value: dto.block_field_value,
            cursor: dto.cursor,
            directive: dto.directive,
            entity_field_name: dto.entity_field_name,
            entity_field_prefix: dto.entity_field_prefix,
            entity_field_value: dto.entity_field_value,
            limit: dto.limit,
            offset: dto.offset,
            search_query: dto.search_query,
        }
    }
}

/// Paginated `.nom` entity listing DTO with deterministic continuation metadata.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityPageDto {
    /// True when additional matching entities exist beyond this page.
    pub has_more: bool,
    /// Ordered entity summaries belonging to this page.
    pub items: Vec<EntitySummaryDto>,
    /// Effective clamped page size applied to this query.
    pub limit: usize,
    /// Opaque continuation cursor for the next page (`None` when `has_more` is false).
    pub next_cursor: Option<String>,
    /// Zero-based offset of the next page (`None` when `has_more` is false).
    pub next_offset: Option<usize>,
    /// Zero-based offset applied to this page.
    pub offset: usize,
    /// Total number of matching entities across all pages.
    pub total_count: usize,
}

impl From<EntityPage> for EntityPageDto {
    fn from(page: EntityPage) -> Self {
        Self {
            has_more: page.has_more,
            items: page.items.into_iter().map(EntitySummaryDto::from).collect(),
            limit: page.limit,
            next_cursor: page.next_cursor,
            next_offset: page.next_offset,
            offset: page.offset,
            total_count: page.total_count,
        }
    }
}

/// Indexed entity metadata summary DTO exposed in vault listings and search results.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntitySummaryDto {
    /// Number of Top-Level Blocks inside the entity.
    pub block_count: usize,
    /// Root `<entity_directive>` name.
    pub directive: String,
    /// Direct Entity Fields stored on the root Entity node in declaration order.
    pub fields: Vec<NomFieldDto>,
    /// Immutable 10-character Base62 `<entity_id>`.
    pub id: String,
    /// Entity UTC revision timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
    pub modified: String,
    /// Normalized relative `.nom` file path inside the active vault.
    pub relative_path: String,
    /// Display title derived from the `.nom` filename stem.
    pub title_plain: String,
}

impl From<EntitySummary> for EntitySummaryDto {
    fn from(summary: EntitySummary) -> Self {
        Self {
            block_count: summary.block_count,
            directive: summary.directive,
            fields: summary.fields.into_iter().map(NomFieldDto::from).collect(),
            id: summary.id,
            modified: summary.modified.to_string(),
            relative_path: summary.relative_path,
            title_plain: summary.title_plain,
        }
    }
}

/// Detailed observable consistency snapshot DTO for the active vault's disposable `SQLite` index.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexHealthSnapshotDto {
    /// Sorted unique vault-relative file paths awaiting targeted `SQLite` repair.
    pub dirty_paths: Vec<String>,
    /// Sorted unique vault-relative folder prefixes awaiting subtree reconciliation.
    pub dirty_prefixes: Vec<String>,
    /// True when targeted single-file repair is insufficient and a full rebuild is required.
    pub full_rebuild_required: bool,
    /// Sanitized diagnostic message of the most recent index error (`None` when `current`).
    pub last_error: Option<String>,
    /// True when the index requires targeted repair or a full rebuild to reach `"current"`.
    pub recovery_required: bool,
    /// Monotonic counter incremented on every observable index health state transition.
    pub revision: u64,
    /// Lowercase consistency status (`"current"`, `"dirty"`, `"rebuilding"`, or `"degraded"`).
    pub status: &'static str,
}

impl From<IndexHealthSnapshot> for IndexHealthSnapshotDto {
    fn from(snapshot: IndexHealthSnapshot) -> Self {
        Self {
            dirty_paths: snapshot.dirty_paths,
            dirty_prefixes: snapshot.dirty_prefixes,
            full_rebuild_required: snapshot.full_rebuild_required,
            last_error: snapshot.last_error,
            recovery_required: snapshot.recovery_required,
            revision: snapshot.revision,
            status: snapshot.status.as_str(),
        }
    }
}

/// Structured repair report DTO returned after executing `repair_index`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexRepairReportDto {
    /// Recovery action performed (`"none"`, `"single_file_repair"`, or `"full_rebuild"`).
    pub action: &'static str,
    /// Updated observable consistency snapshot of the `SQLite` index.
    pub health: IndexHealthSnapshotDto,
    /// Vault-relative paths and folder prefixes repaired during targeted single-file repair.
    pub repaired_paths: Vec<String>,
    /// Refreshed aggregate `SQLite` index statistics.
    pub stats: IndexStatsDto,
}

impl From<IndexRepairReport> for IndexRepairReportDto {
    fn from(report: IndexRepairReport) -> Self {
        Self {
            action: report.action.as_str(),
            health: IndexHealthSnapshotDto::from(report.health),
            repaired_paths: report.repaired_paths,
            stats: IndexStatsDto::from(report.stats),
        }
    }
}

/// Aggregate rule-blind `SQLite` index statistics DTO.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatsDto {
    /// Total indexed block nodes across the vault.
    pub block_count: usize,
    /// Total indexed links whose target entity ID does not match any indexed entity.
    pub broken_link_count: usize,
    /// Total indexed Layer-1-valid `.nom` entities in the vault.
    pub entity_count: usize,
    /// Deterministic entity counts grouped by root `<entity_directive>`.
    pub entity_counts_by_directive: BTreeMap<String, usize>,
    /// Current `SQLite` index consistency status (`"current"`, `"dirty"`, `"rebuilding"`, or `"degraded"`).
    pub index_status: &'static str,
    /// Total indexed outgoing links (`inline` and `field_ref`) across the vault.
    pub link_count: usize,
}

impl Default for IndexStatsDto {
    fn default() -> Self {
        Self {
            block_count: 0,
            broken_link_count: 0,
            entity_count: 0,
            entity_counts_by_directive: BTreeMap::new(),
            index_status: "current",
            link_count: 0,
        }
    }
}

impl From<IndexStats> for IndexStatsDto {
    fn from(stats: IndexStats) -> Self {
        Self {
            block_count: stats.block_count,
            broken_link_count: stats.broken_link_count,
            entity_count: stats.entity_count,
            entity_counts_by_directive: stats.entity_counts_by_directive,
            index_status: stats.index_status.as_str(),
            link_count: stats.link_count,
        }
    }
}

/// Traversal direction DTO applied during local `N`-hop BFS neighborhood expansion.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkGraphDirectionDto {
    /// Traverse both outgoing and incoming links.
    #[default]
    Both,
    /// Traverse only incoming backlinks.
    Incoming,
    /// Traverse only outgoing forward links.
    Outgoing,
}

impl From<LinkGraphDirectionDto> for LinkGraphDirection {
    fn from(dto: LinkGraphDirectionDto) -> Self {
        match dto {
            LinkGraphDirectionDto::Both => Self::Both,
            LinkGraphDirectionDto::Incoming => Self::Incoming,
            LinkGraphDirectionDto::Outgoing => Self::Outgoing,
        }
    }
}

/// Entity-blind vault link graph snapshot DTO returned by `get_link_graph`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkGraphDto {
    /// Center entity ID when this graph represents a local `N`-hop neighborhood (`None` for global).
    pub center_entity_id: Option<String>,
    /// Effective local BFS traversal direction (`"both"`, `"incoming"`, `"outgoing"`, or `None`).
    pub direction: Option<&'static str>,
    /// Deduplicated directed inter-document edges whose endpoints are both present in `nodes`.
    pub edges: Vec<LinkGraphEdgeDto>,
    /// Observable `SQLite` index consistency status (`"current"`, `"dirty"`, `"rebuilding"`, `"degraded"`).
    pub index_status: &'static str,
    /// Effective hop depth applied in local neighborhood mode (`None` for global).
    pub max_hops: Option<usize>,
    /// Ordered graph nodes matching the requested scope and bounds.
    pub nodes: Vec<LinkGraphNodeDto>,
    /// Total distinct resolved inter-document directed edges across the entire vault index.
    pub total_edge_count: usize,
    /// Total indexed entities across the entire vault index.
    pub total_entity_count: usize,
    /// True when node or edge caps truncated the returned graph relative to the requested scope.
    pub truncated: bool,
    /// Total indexed links across the vault whose target entity ID does not exist in `entities`.
    pub unresolved_link_count: usize,
    /// Bounded deduplicated unresolved link details (scoped to `nodes` in local mode).
    pub unresolved_links: Vec<LinkGraphUnresolvedLinkDto>,
}

impl From<LinkGraph> for LinkGraphDto {
    fn from(graph: LinkGraph) -> Self {
        Self {
            center_entity_id: graph.center_entity_id,
            direction: graph.direction.map(LinkGraphDirection::as_str),
            edges: graph
                .edges
                .into_iter()
                .map(LinkGraphEdgeDto::from)
                .collect(),
            index_status: graph.index_status.as_str(),
            max_hops: graph.max_hops,
            nodes: graph
                .nodes
                .into_iter()
                .map(LinkGraphNodeDto::from)
                .collect(),
            total_edge_count: graph.total_edge_count,
            total_entity_count: graph.total_entity_count,
            truncated: graph.truncated,
            unresolved_link_count: graph.unresolved_link_count,
            unresolved_links: graph
                .unresolved_links
                .into_iter()
                .map(LinkGraphUnresolvedLinkDto::from)
                .collect(),
        }
    }
}

/// Deduplicated directed link edge DTO inside [`LinkGraphDto`].
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkGraphEdgeDto {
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

impl From<LinkGraphEdge> for LinkGraphEdgeDto {
    fn from(edge: LinkGraphEdge) -> Self {
        Self {
            has_field_ref: edge.has_field_ref,
            has_inline: edge.has_inline,
            source_id: edge.source_id,
            target_id: edge.target_id,
            weight: edge.weight,
        }
    }
}

/// Indexed entity node DTO inside [`LinkGraphDto`].
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkGraphNodeDto {
    /// Number of Top-Level Blocks inside this entity (`0` identifies a canonical stub entity).
    pub block_count: usize,
    /// Root `<entity_directive>` name.
    pub directive: String,
    /// Direct entity fields in declaration order (projected by `select_fields` when specified).
    pub fields: Vec<NomFieldDto>,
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

impl From<LinkGraphNode> for LinkGraphNodeDto {
    fn from(node: LinkGraphNode) -> Self {
        Self {
            block_count: node.block_count,
            directive: node.directive,
            fields: node.fields.into_iter().map(NomFieldDto::from).collect(),
            hop_distance: node.hop_distance,
            id: node.id,
            incoming_link_count: node.incoming_link_count,
            modified: node.modified,
            outgoing_link_count: node.outgoing_link_count,
            relative_path: node.relative_path,
            title_plain: node.title_plain,
            validation_error_count: node.validation_error_count,
            validation_warning_count: node.validation_warning_count,
        }
    }
}

/// Request DTO accepted across IPC, HTTP, and MCP for `get_link_graph`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkGraphRequestDto {
    /// Optional center `<entity_id>` for a local `N`-hop neighborhood (`None` for global graph).
    #[serde(default)]
    pub center_entity_id: Option<String>,
    /// Local BFS traversal direction (`"both"`, `"incoming"`, or `"outgoing"`; defaults to `"both"`).
    #[serde(default)]
    pub direction: Option<LinkGraphDirectionDto>,
    /// Whether zero-degree entities are included in global mode (defaults to `true`).
    #[serde(default)]
    pub include_orphans: Option<bool>,
    /// Local neighborhood hop depth (`1..=5`, defaults to `1` when centered).
    #[serde(default)]
    pub max_hops: Option<usize>,
    /// Maximum nodes returned (`1..=5000`, defaults to `2000`).
    #[serde(default)]
    pub max_nodes: Option<usize>,
    /// Optional direct entity field allowlist (`None` returns all fields; `Some([])` returns none).
    #[serde(default)]
    pub select_fields: Option<Vec<String>>,
}

impl From<LinkGraphRequestDto> for LinkGraphRequest {
    fn from(dto: LinkGraphRequestDto) -> Self {
        Self {
            center_entity_id: dto.center_entity_id,
            direction: dto.direction.map(LinkGraphDirection::from),
            include_orphans: dto.include_orphans,
            max_hops: dto.max_hops,
            max_nodes: dto.max_nodes,
            select_fields: dto.select_fields,
        }
    }
}

/// Deduplicated unresolved link DTO inside [`LinkGraphDto`].
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkGraphUnresolvedLinkDto {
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

impl From<LinkGraphUnresolvedLink> for LinkGraphUnresolvedLinkDto {
    fn from(entry: LinkGraphUnresolvedLink) -> Self {
        Self {
            count: entry.count,
            has_field_ref: entry.has_field_ref,
            has_inline: entry.has_inline,
            source_id: entry.source_id,
            target_entity_id: entry.target_entity_id,
        }
    }
}

/// Structured Layer 1 `.nom` syntax or duplicate-ID diagnostic with UTF-16 editor coordinates.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NomDiagnosticDto {
    /// Stable machine-readable error code matching `CoreError::code`.
    pub code: String,
    /// One-based exclusive end column in UTF-16 code units.
    pub end_column: usize,
    /// One-based end line number.
    pub end_line: usize,
    /// Exclusive end offset in UTF-16 code units.
    pub end_offset: usize,
    /// Sanitized Sentence-case human-readable diagnostic message.
    pub message: String,
    /// One-based inclusive start column in UTF-16 code units.
    pub start_column: usize,
    /// One-based start line number.
    pub start_line: usize,
    /// Inclusive start offset in UTF-16 code units.
    pub start_offset: usize,
}

impl From<NomDiagnostic> for NomDiagnosticDto {
    fn from(diagnostic: NomDiagnostic) -> Self {
        Self {
            code: diagnostic.code,
            end_column: diagnostic.end_column,
            end_line: diagnostic.end_line,
            end_offset: diagnostic.end_offset,
            message: diagnostic.message,
            start_column: diagnostic.start_column,
            start_line: diagnostic.start_line,
            start_offset: diagnostic.start_offset,
        }
    }
}

/// Serializable outgoing link DTO emitted by an entity with live target resolution.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingLinkEntryDto {
    /// Optional explicit inline interlink label.
    pub label: Option<String>,
    /// Link origin classification (`"inline"` or `"field_ref"`).
    pub link_kind: &'static str,
    /// Optional colon-joined source block path (`None` for entity direct fields).
    pub source_block_path: Option<String>,
    /// Source `<field_name>` containing the link.
    pub source_field: String,
    /// Optional colon-joined target block path inside `target_entity_id`.
    pub target_block_path: Option<String>,
    /// Target 10-character Base62 `<entity_id>`.
    pub target_entity_id: String,
    /// Resolved relative `.nom` path of the target entity when indexed.
    pub target_relative_path: Option<String>,
    /// Resolved filename-stem display title of the target entity when indexed.
    pub target_title_plain: Option<String>,
}

impl From<OutgoingLinkEntry> for OutgoingLinkEntryDto {
    fn from(entry: OutgoingLinkEntry) -> Self {
        Self {
            label: entry.label,
            link_kind: entry.link_kind.as_str(),
            source_block_path: entry.source_block_path,
            source_field: entry.source_field,
            target_block_path: entry.target_block_path,
            target_entity_id: entry.target_entity_id,
            target_relative_path: entry.target_relative_path,
            target_title_plain: entry.target_title_plain,
        }
    }
}

/// Serializable outcome DTO returned after saving raw `.nom` text directly to a vault file.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "status")]
pub enum RawNomSaveResultDto {
    /// File was saved with Layer 1 syntax or duplicate-ID errors and removed from `SQLite`.
    #[serde(rename_all = "camelCase")]
    Invalid {
        /// Structured Layer 1 diagnostic with UTF-16 highlight coordinates.
        diagnostic: NomDiagnosticDto,
        /// Exact raw `.nom` text persisted on disk.
        raw_nom: String,
        /// Normalized relative `.nom` path inside the vault.
        relative_path: String,
        /// Canonical `sha256:<64-lowercase-hex>` revision of the raw `.nom` bytes written to disk.
        revision: String,
        /// Aggregate `SQLite` index statistics.
        stats: Box<IndexStatsDto>,
        /// Display title derived from the `.nom` filename stem.
        title: String,
    },
    /// File passed Layer 1 decoding and ID uniqueness, saved, and updated `SQLite`.
    #[serde(rename_all = "camelCase")]
    Valid {
        /// Complete resolved `.nom` entity detail (including non-blocking Layer 2 diagnostics).
        detail: Box<EntityDetailDto>,
    },
}

impl From<RawNomSaveResult> for RawNomSaveResultDto {
    fn from(result: RawNomSaveResult) -> Self {
        match result {
            RawNomSaveResult::Invalid {
                diagnostic,
                raw_nom,
                relative_path,
                revision,
                stats,
                title,
            } => Self::Invalid {
                diagnostic: NomDiagnosticDto::from(*diagnostic),
                raw_nom,
                relative_path,
                revision,
                stats: Box::new(IndexStatsDto::from(*stats)),
                title,
            },
            RawNomSaveResult::Valid { detail } => Self::Valid {
                detail: Box::new(EntityDetailDto::from(*detail)),
            },
        }
    }
}

/// Non-mutating validation snapshot DTO returned by `validate_raw_nom`.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawNomValidationDto {
    /// Layer 1 syntax or duplicate-ID diagnostic when `valid == false`.
    pub diagnostic: Option<NomDiagnosticDto>,
    /// Isolated `check_ruleset` authoring errors when `entity.directive == "ruleset"`.
    pub ruleset_errors: Vec<CompileErrorDto>,
    /// True when Layer 1 decoding and vault entity-ID uniqueness succeeded.
    pub valid: bool,
    /// Read-only Layer 2 `STRAT-RULESET 0.5.0` validation report when Layer 1 succeeded.
    pub validation: Option<ValidationReportDto>,
}

impl From<RawNomValidation> for RawNomValidationDto {
    fn from(validation: RawNomValidation) -> Self {
        Self {
            diagnostic: validation.diagnostic.map(NomDiagnosticDto::from),
            ruleset_errors: validation
                .ruleset_errors
                .into_iter()
                .map(CompileErrorDto::from)
                .collect(),
            valid: validation.valid,
            validation: validation.validation.map(ValidationReportDto::from),
        }
    }
}

#[cfg(test)]
mod tests {
    use stratomicon_core::NomBaseErrorCode;

    use crate::nom_ast::{NomArgTokenDto, NomBlockMemberDto};

    use super::*;

    #[test]
    fn create_entity_request_dto_enforces_depth_8_and_missing_field_arguments() {
        let mut depth_9_block = NomBlockDto {
            attributes: BTreeMap::new(),
            children: Vec::new(),
            directive: "leaf".to_owned(),
            id: "b8".to_owned(),
            modified: None,
        };
        for level in (1..=7).rev() {
            depth_9_block = NomBlockDto {
                attributes: BTreeMap::new(),
                children: vec![NomBlockMemberDto::SubBlock(depth_9_block)],
                directive: "node".to_owned(),
                id: format!("b{level}"),
                modified: None,
            };
        }

        let too_deep = CreateEntityRequestDto {
            attributes: BTreeMap::new(),
            blocks: vec![depth_9_block],
            directive: "document".to_owned(),
            fields: Vec::new(),
            relative_path: None,
            title: "Too deep".to_owned(),
        };
        assert!(matches!(
            too_deep.try_into_core(),
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
        ));

        let empty_field = CreateEntityRequestDto {
            attributes: BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".to_owned(),
            fields: vec![NomFieldDto {
                arguments: Vec::new(),
                name: "status".to_owned(),
            }],
            relative_path: None,
            title: "Empty field".to_owned(),
        };
        assert!(matches!(
            empty_field.try_into_core(),
            Err(CoreError::NomBase(error))
                if error.code == NomBaseErrorCode::MissingDirectiveArgument
        ));
    }

    #[test]
    fn create_entity_request_dto_enforces_nom_val_002_entity_direct_statement_limit() {
        let too_many_blocks = CreateEntityRequestDto {
            attributes: BTreeMap::new(),
            blocks: (0..=2_048)
                .map(|index| NomBlockDto {
                    attributes: BTreeMap::new(),
                    children: Vec::new(),
                    directive: "text".to_owned(),
                    id: format!("b{index}"),
                    modified: None,
                })
                .collect(),
            directive: "document".to_owned(),
            fields: Vec::new(),
            relative_path: None,
            title: "Too many blocks".to_owned(),
        };
        assert!(
            matches!(
                too_many_blocks.try_into_core(),
                Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
            ),
            "CreateEntityRequestDto with > 2048 Top-Level Blocks must fail with LimitExceeded"
        );

        let combined_overflow = CreateEntityRequestDto {
            attributes: BTreeMap::new(),
            blocks: (0..1_025)
                .map(|index| NomBlockDto {
                    attributes: BTreeMap::new(),
                    children: Vec::new(),
                    directive: "text".to_owned(),
                    id: format!("b{index}"),
                    modified: None,
                })
                .collect(),
            directive: "document".to_owned(),
            fields: (0..1_025)
                .map(|index| NomFieldDto {
                    arguments: vec![NomArgTokenDto::Bare("1".to_owned())],
                    name: format!("f{index}"),
                })
                .collect(),
            relative_path: None,
            title: "Combined overflow".to_owned(),
        };
        assert!(
            matches!(
                combined_overflow.try_into_core(),
                Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
            ),
            "CreateEntityRequestDto with combined fields + blocks > 2048 must fail with LimitExceeded"
        );
    }
}
