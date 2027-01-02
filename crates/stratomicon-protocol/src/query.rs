// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind declarative query request and result wire DTOs shared across Tauri IPC,
//! HTTP REST (`POST /api/query`), and MCP (`query_vault`).

use serde::{Deserialize, Serialize};
use stratomicon_core::{
    BlockFieldProjection, BlockQueryHit, CoreError, EntityQueryHit, FieldFilterOp,
    ProjectedBlockFields, QueryComparisonOp, QueryFilter, QueryPagination, QueryResult,
    QueryResultItem, QuerySort, QuerySortBy, QuerySortDirection, QueryTarget, QueryValue,
    VaultQuery, MAX_QUERY_FILTER_DEPTH, MAX_QUERY_IN_VALUES, MAX_QUERY_SELECT_BLOCK_DIRECTIVES,
    MAX_QUERY_SORT_TERMS,
};

use crate::nom_ast::NomFieldDto;

/// Maximum total filter AST nodes accepted in a single [`VaultQueryDto`] request.
pub const MAX_QUERY_FILTER_NODES: usize = 128;

/// Maximum projected field entries accepted in [`VaultQueryDto::select_fields`] or across
/// [`VaultQueryDto::select_block_fields`].
const MAX_QUERY_DTO_PROJECTIONS: usize = 32;

/// Maximum sort clauses accepted at the DTO validation boundary (`<= 32`).
const MAX_QUERY_DTO_SORT_TERMS: usize = if MAX_QUERY_SORT_TERMS < 32 {
    MAX_QUERY_SORT_TERMS
} else {
    32
};

/// Wire Top-Level Block field projection selector accepted inside [`VaultQueryDto::select_block_fields`].
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockFieldProjectionDto {
    /// Target Top-Level Block `<directive_name>` (for example `"properties"`).
    pub block_directive: String,
    /// Optional projected field allowlist (`None` projects all fields on matching blocks).
    #[serde(default)]
    pub fields: Option<Vec<String>>,
}

impl From<BlockFieldProjectionDto> for BlockFieldProjection {
    fn from(dto: BlockFieldProjectionDto) -> Self {
        Self {
            block_directive: dto.block_directive,
            fields: dto.fields,
        }
    }
}

/// Single Top-Level Block hit serialized inside [`QueryResultDto::items`].
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockQueryHitDto {
    /// Stable block identifier (`<block_id>`).
    pub block_id: String,
    /// Canonical colon-joined block path inside the parent entity.
    pub block_path: String,
    /// Top-Level Block directive name.
    pub directive: String,
    /// Parent entity root `<entity_directive>`.
    pub entity_directive: String,
    /// Stable 10-character Base62 `<entity_id>` of the enclosing entity.
    pub entity_id: String,
    /// Display title of the enclosing entity derived from its `.nom` filename stem.
    pub entity_title_plain: String,
    /// Projected direct fields on this block.
    pub fields: Vec<NomFieldDto>,
    /// Optional block UTC revision timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
    pub modified: Option<String>,
    /// Bounded extracted plain-text summary of this block.
    pub plain_text: String,
    /// Zero-based declaration index of this Top-Level Block inside the parent entity.
    pub position: usize,
    /// Normalized relative `.nom` file path of the enclosing entity.
    pub relative_path: String,
}

impl From<BlockQueryHit> for BlockQueryHitDto {
    fn from(hit: BlockQueryHit) -> Self {
        Self {
            block_id: hit.block_id,
            block_path: hit.block_path,
            directive: hit.directive,
            entity_directive: hit.entity_directive,
            entity_id: hit.entity_id,
            entity_title_plain: hit.entity_title_plain,
            fields: hit.fields.into_iter().map(NomFieldDto::from).collect(),
            modified: hit.modified.map(|ts| ts.to_string()),
            plain_text: hit.plain_text,
            position: hit.position,
            relative_path: hit.relative_path,
        }
    }
}

/// Single entity hit serialized inside [`QueryResultDto::items`].
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityQueryHitDto {
    /// Number of Top-Level Blocks inside this entity.
    pub block_count: usize,
    /// Projected Top-Level Block fields in declaration order (omitted when empty).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub block_fields: Vec<ProjectedBlockFieldsDto>,
    /// Root `<entity_directive>` name.
    pub directive: String,
    /// Projected direct entity fields in declaration order.
    pub fields: Vec<NomFieldDto>,
    /// True when active Layer 2 validation reported at least one `MissingRequiredField` diagnostic.
    pub has_missing_required_fields: bool,
    /// True when active Layer 2 validation reported at least one `Error` diagnostic or truncation.
    pub has_validation_errors: bool,
    /// Immutable 10-character Base62 `<entity_id>`.
    pub id: String,
    /// Count of indexed incoming links targeting this entity.
    pub incoming_link_count: usize,
    /// Entity UTC revision timestamp (`YYYY-MM-DDTHH:MM:SSZ`).
    pub modified: String,
    /// Count of indexed outgoing links emitted by this entity.
    pub outgoing_link_count: usize,
    /// Normalized relative `.nom` file path inside the active vault.
    pub relative_path: String,
    /// Canonical `sha256:<64-lowercase-hex>` content revision of the `.nom` file.
    pub revision: String,
    /// Display title derived from the `.nom` filename stem.
    pub title_plain: String,
    /// Count of `Error`-severity Layer 2 diagnostics recorded for this entity.
    pub validation_error_count: usize,
    /// Layer 2 entity match status (`"matched"`, `"meta_ruleset"`, or `"unrecognized_entity"`).
    pub validation_status: String,
    /// Count of `Warning`-severity Layer 2 diagnostics recorded for this entity.
    pub validation_warning_count: usize,
}

impl From<EntityQueryHit> for EntityQueryHitDto {
    fn from(hit: EntityQueryHit) -> Self {
        Self {
            block_count: hit.block_count,
            block_fields: hit
                .block_fields
                .into_iter()
                .map(ProjectedBlockFieldsDto::from)
                .collect(),
            directive: hit.directive,
            fields: hit.fields.into_iter().map(NomFieldDto::from).collect(),
            has_missing_required_fields: hit.has_missing_required_fields,
            has_validation_errors: hit.has_validation_errors,
            id: hit.id,
            incoming_link_count: hit.incoming_link_count,
            modified: hit.modified.to_string(),
            outgoing_link_count: hit.outgoing_link_count,
            relative_path: hit.relative_path,
            revision: hit.revision,
            title_plain: hit.title_plain,
            validation_error_count: hit.validation_error_count,
            validation_status: hit.validation_status,
            validation_warning_count: hit.validation_warning_count,
        }
    }
}

/// Wire operator token applied to named entity or block fields in [`QueryFilterDto::Field`].
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FieldFilterOpDto {
    /// Substring match.
    Contains,
    /// Exact equality.
    Eq,
    /// Field statement exists.
    Exists,
    /// Strictly greater than.
    Gt,
    /// Greater than or equal to.
    Gte,
    /// Value matches any scalar in `values`.
    In,
    /// Strictly less than.
    Lt,
    /// Less than or equal to.
    Lte,
    /// Field statement is absent.
    Missing,
    /// Field exists and none of its values equal `value`.
    Neq,
}

impl From<FieldFilterOpDto> for FieldFilterOp {
    fn from(op: FieldFilterOpDto) -> Self {
        match op {
            FieldFilterOpDto::Contains => Self::Contains,
            FieldFilterOpDto::Eq => Self::Eq,
            FieldFilterOpDto::Exists => Self::Exists,
            FieldFilterOpDto::Gt => Self::Gt,
            FieldFilterOpDto::Gte => Self::Gte,
            FieldFilterOpDto::In => Self::In,
            FieldFilterOpDto::Lt => Self::Lt,
            FieldFilterOpDto::Lte => Self::Lte,
            FieldFilterOpDto::Missing => Self::Missing,
            FieldFilterOpDto::Neq => Self::Neq,
        }
    }
}

/// Projected Top-Level Block fields hydrated onto an [`EntityQueryHitDto`].
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectedBlockFieldsDto {
    /// Top-Level Block `<directive_name>` (for example `"properties"`).
    pub block_directive: String,
    /// Stable `<block_id>` of the source Top-Level Block.
    pub block_id: String,
    /// Projected fields on this Top-Level Block in canonical declaration order.
    pub fields: Vec<NomFieldDto>,
}

impl From<ProjectedBlockFields> for ProjectedBlockFieldsDto {
    fn from(group: ProjectedBlockFields) -> Self {
        Self {
            block_directive: group.block_directive,
            block_id: group.block_id,
            fields: group.fields.into_iter().map(NomFieldDto::from).collect(),
        }
    }
}

/// Wire numeric comparison operator used for incoming/outgoing link-count predicates.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QueryComparisonOpDto {
    /// Equal to.
    Eq,
    /// Strictly greater than.
    Gt,
    /// Greater than or equal to.
    Gte,
    /// Strictly less than.
    Lt,
    /// Less than or equal to.
    Lte,
    /// Not equal to.
    Neq,
}

impl From<QueryComparisonOpDto> for QueryComparisonOp {
    fn from(op: QueryComparisonOpDto) -> Self {
        match op {
            QueryComparisonOpDto::Eq => Self::Eq,
            QueryComparisonOpDto::Gt => Self::Gt,
            QueryComparisonOpDto::Gte => Self::Gte,
            QueryComparisonOpDto::Lt => Self::Lt,
            QueryComparisonOpDto::Lte => Self::Lte,
            QueryComparisonOpDto::Neq => Self::Neq,
        }
    }
}

/// Wire composable boolean filter AST serialized with `{ "kind": "<variant>", ... }`.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum QueryFilterDto {
    /// Logical conjunction of child filters.
    #[serde(rename_all = "camelCase")]
    And {
        /// Non-empty list of child filters.
        filters: Vec<Self>,
    },
    /// Matches a Top-Level Block directive.
    #[serde(rename_all = "camelCase")]
    BlockType {
        /// Target Top-Level Block directive name.
        directive: String,
    },
    /// Matches an exact 10-character Base62 entity ID.
    #[serde(rename_all = "camelCase")]
    EntityId {
        /// Target 10-character Base62 entity ID.
        entity_id: String,
    },
    /// Matches the root entity directive.
    #[serde(rename_all = "camelCase")]
    EntityType {
        /// Target root entity directive name.
        directive: String,
    },
    /// Type-aware field predicate on direct entity fields or Top-Level Block fields.
    #[serde(rename_all = "camelCase")]
    Field {
        /// Optional zero-based argument index filter.
        #[serde(default)]
        arg_index: Option<usize>,
        /// Optional Top-Level Block directive when querying `entities` by a block field.
        #[serde(default)]
        block_directive: Option<String>,
        /// Optional case-sensitivity override for string comparisons.
        #[serde(default)]
        case_sensitive: Option<bool>,
        /// Target `<field_name>`.
        field: String,
        /// Comparison operator.
        op: FieldFilterOpDto,
        /// Scalar operand for `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `contains`.
        #[serde(default)]
        value: Option<QueryValueDto>,
        /// Scalar list operand for `in`.
        #[serde(default)]
        values: Option<Vec<QueryValueDto>>,
    },
    /// Matches items with or without Layer 2 `Error` validation diagnostics.
    #[serde(rename_all = "camelCase")]
    HasValidationErrors {
        /// Required boolean flag (`true` selects items with errors; `false` selects error-free items).
        value: bool,
    },
    /// Matches by indexed incoming link count (`eq 0` finds orphan documents).
    #[serde(rename_all = "camelCase")]
    IncomingLinkCount {
        /// Comparison operator.
        op: QueryComparisonOpDto,
        /// Non-negative link count threshold.
        value: usize,
    },
    /// Matches items receiving at least one link from `source_entity_id`.
    #[serde(rename_all = "camelCase")]
    LinkedFrom {
        /// Source 10-character Base62 entity ID.
        source_entity_id: String,
    },
    /// Matches items emitting at least one link targeting `target_entity_id`.
    #[serde(rename_all = "camelCase")]
    LinksTo {
        /// Target 10-character Base62 entity ID.
        target_entity_id: String,
    },
    /// Matches items with or without `MissingRequiredField` Layer 2 diagnostics.
    #[serde(rename_all = "camelCase")]
    MissingRequiredFields {
        /// Required boolean flag.
        value: bool,
    },
    /// Matches items modified strictly before `timestamp` (`<`).
    #[serde(rename_all = "camelCase")]
    ModifiedBefore {
        /// Strict UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) or `YYYY-MM-DD` date.
        timestamp: String,
    },
    /// Matches items modified at or after `timestamp` (`>=`).
    #[serde(rename_all = "camelCase")]
    ModifiedSince {
        /// Strict UTC timestamp (`YYYY-MM-DDTHH:MM:SSZ`) or `YYYY-MM-DD` date.
        timestamp: String,
    },
    /// Logical negation of a child filter.
    #[serde(rename_all = "camelCase")]
    Not {
        /// Negated child filter.
        filter: Box<Self>,
    },
    /// Logical disjunction of child filters.
    #[serde(rename_all = "camelCase")]
    Or {
        /// Non-empty list of child filters.
        filters: Vec<Self>,
    },
    /// Matches by indexed outgoing link count.
    #[serde(rename_all = "camelCase")]
    OutgoingLinkCount {
        /// Comparison operator.
        op: QueryComparisonOpDto,
        /// Non-negative link count threshold.
        value: usize,
    },
    /// Matches items strictly inside vault-relative folder `prefix`.
    #[serde(rename_all = "camelCase")]
    PathPrefix {
        /// Safe vault-relative folder prefix.
        prefix: String,
    },
}

impl QueryFilterDto {
    /// Converts this wire filter tree into a core [`QueryFilter`] while enforcing nesting depth,
    /// total node count (`MAX_QUERY_FILTER_NODES`), `In` list length, and finite-float bounds.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidQuery`] when nesting depth, node count, `In` list size, or
    /// float finiteness bounds are violated.
    pub fn try_into_core(self) -> Result<QueryFilter, CoreError> {
        let mut node_count: usize = 0;
        self.try_into_core_bounded(1, &mut node_count)
    }

    /// Recursively converts wire filter nodes with explicit nesting depth and total node guards.
    fn try_into_core_bounded(
        self,
        depth: usize,
        node_count: &mut usize,
    ) -> Result<QueryFilter, CoreError> {
        if depth > MAX_QUERY_FILTER_DEPTH {
            return Err(CoreError::InvalidQuery {
                detail: format!(
                    "Filter nesting depth exceeds the maximum of {MAX_QUERY_FILTER_DEPTH}."
                ),
            });
        }
        *node_count = node_count.saturating_add(1);
        if *node_count > MAX_QUERY_FILTER_NODES {
            return Err(CoreError::InvalidQuery {
                detail: format!(
                    "Filter node count exceeds the maximum of {MAX_QUERY_FILTER_NODES}."
                ),
            });
        }
        match self {
            Self::And { filters } => Ok(QueryFilter::And {
                filters: convert_filter_list(filters, depth.saturating_add(1), node_count)?,
            }),
            Self::BlockType { directive } => Ok(QueryFilter::BlockType { directive }),
            Self::EntityId { entity_id } => Ok(QueryFilter::EntityId { entity_id }),
            Self::EntityType { directive } => Ok(QueryFilter::EntityType { directive }),
            Self::Field {
                arg_index,
                block_directive,
                case_sensitive,
                field,
                op,
                value,
                values,
            } => {
                let converted_value = match value {
                    Some(scalar) => Some(scalar.try_into_core()?),
                    None => None,
                };
                let converted_values = match values {
                    Some(list) => {
                        if list.len() > MAX_QUERY_IN_VALUES {
                            return Err(CoreError::InvalidQuery {
                                detail: format!(
                                    "Filter 'in' list exceeds the maximum of {MAX_QUERY_IN_VALUES} values."
                                ),
                            });
                        }
                        let mut out = Vec::with_capacity(list.len());
                        for item in list {
                            out.push(item.try_into_core()?);
                        }
                        Some(out)
                    }
                    None => None,
                };
                Ok(QueryFilter::Field {
                    arg_index,
                    block_directive,
                    case_sensitive,
                    field,
                    op: op.into(),
                    value: converted_value,
                    values: converted_values,
                })
            }
            Self::HasValidationErrors { value } => Ok(QueryFilter::HasValidationErrors { value }),
            Self::IncomingLinkCount { op, value } => Ok(QueryFilter::IncomingLinkCount {
                op: op.into(),
                value,
            }),
            Self::LinkedFrom { source_entity_id } => {
                Ok(QueryFilter::LinkedFrom { source_entity_id })
            }
            Self::LinksTo { target_entity_id } => Ok(QueryFilter::LinksTo { target_entity_id }),
            Self::MissingRequiredFields { value } => {
                Ok(QueryFilter::MissingRequiredFields { value })
            }
            Self::ModifiedBefore { timestamp } => Ok(QueryFilter::ModifiedBefore { timestamp }),
            Self::ModifiedSince { timestamp } => Ok(QueryFilter::ModifiedSince { timestamp }),
            Self::Not { filter } => Ok(QueryFilter::Not {
                filter: Box::new(
                    filter.try_into_core_bounded(depth.saturating_add(1), node_count)?,
                ),
            }),
            Self::Or { filters } => Ok(QueryFilter::Or {
                filters: convert_filter_list(filters, depth.saturating_add(1), node_count)?,
            }),
            Self::OutgoingLinkCount { op, value } => Ok(QueryFilter::OutgoingLinkCount {
                op: op.into(),
                value,
            }),
            Self::PathPrefix { prefix } => Ok(QueryFilter::PathPrefix { prefix }),
        }
    }
}

/// Wire pagination controls for [`VaultQueryDto`].
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryPaginationDto {
    /// Optional opaque continuation cursor (`"offset:<N>"`), taking precedence over `offset`.
    #[serde(default)]
    pub cursor: Option<String>,
    /// Optional maximum items per page (`1..=200`, default `50`).
    #[serde(default)]
    pub limit: Option<usize>,
    /// Optional zero-based offset (`0..=250000`).
    #[serde(default)]
    pub offset: Option<usize>,
}

impl From<QueryPaginationDto> for QueryPagination {
    fn from(dto: QueryPaginationDto) -> Self {
        Self {
            cursor: dto.cursor,
            limit: dto.limit,
            offset: dto.offset,
        }
    }
}

/// Paginated deterministic query response DTO returned across Tauri IPC, HTTP REST, and MCP.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResultDto {
    /// True when additional matching rows exist beyond this page.
    pub has_more: bool,
    /// Observable `SQLite` index consistency status (`"current"`, `"dirty"`, `"rebuilding"`, `"degraded"`).
    pub index_status: &'static str,
    /// Ordered projected entity or block hits belonging to this page.
    pub items: Vec<QueryResultItemDto>,
    /// Effective page size applied to this query.
    pub limit: usize,
    /// Opaque continuation cursor for the next page (`None` when `has_more` is false).
    pub next_cursor: Option<String>,
    /// Zero-based offset of the next page (`None` when `has_more` is false).
    pub next_offset: Option<usize>,
    /// Zero-based offset applied to this page.
    pub offset: usize,
    /// Query target level evaluated (`"entities"` or `"blocks"`).
    pub target: QueryTargetDto,
    /// Total number of matching items across all pages.
    pub total_count: usize,
}

impl From<QueryResult> for QueryResultDto {
    fn from(result: QueryResult) -> Self {
        Self {
            has_more: result.has_more,
            index_status: result.index_status.as_str(),
            items: result
                .items
                .into_iter()
                .map(QueryResultItemDto::from)
                .collect(),
            limit: result.limit,
            next_cursor: result.next_cursor,
            next_offset: result.next_offset,
            offset: result.offset,
            target: QueryTargetDto::from(result.target),
            total_count: result.total_count,
        }
    }
}

/// Tagged single result row inside [`QueryResultDto::items`].
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum QueryResultItemDto {
    /// Matched Top-Level Block hit.
    Block(BlockQueryHitDto),
    /// Matched entity hit.
    Entity(EntityQueryHitDto),
}

impl From<QueryResultItem> for QueryResultItemDto {
    fn from(item: QueryResultItem) -> Self {
        match item {
            QueryResultItem::Block(hit) => Self::Block(BlockQueryHitDto::from(hit)),
            QueryResultItem::Entity(hit) => Self::Entity(EntityQueryHitDto::from(hit)),
        }
    }
}

/// Wire sort key selector inside [`QuerySortDto`].
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QuerySortByDto {
    /// Named direct entity field or block field.
    Field,
    /// Count of indexed incoming links.
    IncomingLinkCount,
    /// Entity or block `modified` UTC timestamp.
    Modified,
    /// Normalized relative `.nom` file path.
    Path,
    /// Top-Level Block declaration position (`blocks`) or block count (`entities`).
    Position,
    /// Entity display title derived from `.nom` filename stem.
    Title,
}

impl From<QuerySortByDto> for QuerySortBy {
    fn from(by: QuerySortByDto) -> Self {
        match by {
            QuerySortByDto::Field => Self::Field,
            QuerySortByDto::IncomingLinkCount => Self::IncomingLinkCount,
            QuerySortByDto::Modified => Self::Modified,
            QuerySortByDto::Path => Self::Path,
            QuerySortByDto::Position => Self::Position,
            QuerySortByDto::Title => Self::Title,
        }
    }
}

/// Wire sort direction inside [`QuerySortDto`].
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QuerySortDirectionDto {
    /// Ascending order.
    #[default]
    Asc,
    /// Descending order.
    Desc,
}

impl From<QuerySortDirectionDto> for QuerySortDirection {
    fn from(direction: QuerySortDirectionDto) -> Self {
        match direction {
            QuerySortDirectionDto::Asc => Self::Asc,
            QuerySortDirectionDto::Desc => Self::Desc,
        }
    }
}

/// Single deterministic ordering clause accepted inside [`VaultQueryDto::sort`].
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuerySortDto {
    /// Optional Top-Level Block directive when sorting `entities` by a block field.
    #[serde(default)]
    pub block_directive: Option<String>,
    /// Target attribute or field to sort by.
    pub by: QuerySortByDto,
    /// Sort direction (`"asc"` default or `"desc"`).
    #[serde(default)]
    pub direction: QuerySortDirectionDto,
    /// Required `<field_name>` when `by == "field"`; omitted otherwise.
    #[serde(default)]
    pub field: Option<String>,
}

impl From<QuerySortDto> for QuerySort {
    fn from(dto: QuerySortDto) -> Self {
        Self {
            block_directive: dto.block_directive,
            by: dto.by.into(),
            direction: dto.direction.into(),
            field: dto.field,
        }
    }
}

/// Wire target granularity selector (`"entities"` or `"blocks"`).
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QueryTargetDto {
    /// Query Top-Level Blocks across indexed vault entities.
    Blocks,
    /// Query indexed `.nom` entities.
    #[default]
    Entities,
}

impl From<QueryTargetDto> for QueryTarget {
    fn from(target: QueryTargetDto) -> Self {
        match target {
            QueryTargetDto::Blocks => Self::Blocks,
            QueryTargetDto::Entities => Self::Entities,
        }
    }
}

impl From<QueryTarget> for QueryTargetDto {
    fn from(target: QueryTarget) -> Self {
        match target {
            QueryTarget::Blocks => Self::Blocks,
            QueryTarget::Entities => Self::Entities,
        }
    }
}

/// Untagged JSON scalar operand accepted inside [`QueryFilterDto::Field`].
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(untagged)]
pub enum QueryValueDto {
    /// Boolean scalar (`true` / `false`).
    Bool(bool),
    /// Signed 64-bit integer scalar (checked before `Float` so exact integers keep precision).
    Int(i64),
    /// Finite IEEE-754 floating-point scalar.
    Float(f64),
    /// UTF-8 string scalar (including `YYYY-MM-DD` dates and `YYYY-MM-DDTHH:MM:SSZ` timestamps).
    String(String),
}

impl QueryValueDto {
    /// Converts this wire scalar into [`QueryValue`], rejecting non-finite IEEE-754 floats
    /// (`NaN`, `+Infinity`, `-Infinity`).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidQuery`] when a floating-point operand is not finite.
    pub fn try_into_core(self) -> Result<QueryValue, CoreError> {
        match self {
            Self::Bool(flag) => Ok(QueryValue::Bool(flag)),
            Self::Int(integer) => Ok(QueryValue::Int(integer)),
            Self::Float(number) => {
                if !number.is_finite() {
                    return Err(CoreError::InvalidQuery {
                        detail: "Query numeric float value must be finite.".to_owned(),
                    });
                }
                Ok(QueryValue::Float(number))
            }
            Self::String(text) => Ok(QueryValue::String(text)),
        }
    }
}

impl From<QueryValueDto> for QueryValue {
    fn from(value: QueryValueDto) -> Self {
        match value {
            QueryValueDto::Bool(flag) => Self::Bool(flag),
            QueryValueDto::Int(integer) => Self::Int(integer),
            QueryValueDto::Float(number) => Self::Float(number),
            QueryValueDto::String(text) => Self::String(text),
        }
    }
}

/// Declarative, entity-blind vault query request DTO shared across IPC, HTTP REST, and MCP.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultQueryDto {
    /// Optional composable boolean filter tree (`None` matches all indexed items of `target`).
    #[serde(default)]
    pub filter: Option<QueryFilterDto>,
    /// Deterministic pagination controls (`limit`, `offset`, `cursor`).
    #[serde(default)]
    pub pagination: QueryPaginationDto,
    /// Optional Top-Level Block field projections hydrated onto `EntityQueryHitDto::block_fields` (`entities` target only).
    #[serde(default)]
    pub select_block_fields: Option<Vec<BlockFieldProjectionDto>>,
    /// Optional field projection (`None` returns all fields; `Some([])` returns none).
    #[serde(default)]
    pub select_fields: Option<Vec<String>>,
    /// Optional ordered list of sort clauses (always followed by deterministic ID tie-breaker).
    #[serde(default)]
    pub sort: Vec<QuerySortDto>,
    /// Target granularity (`"entities"` default or `"blocks"`).
    #[serde(default)]
    pub target: QueryTargetDto,
}

impl VaultQueryDto {
    /// Converts this wire request DTO into a core [`VaultQuery`], enforcing filter depth, total
    /// filter node count, `In` list cap, sort/projection caps, and finite-float validation.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidQuery`] when any query bound or float finiteness rule fails.
    pub fn try_into_core(self) -> Result<VaultQuery, CoreError> {
        if self.sort.len() > MAX_QUERY_DTO_SORT_TERMS {
            return Err(CoreError::InvalidQuery {
                detail: format!(
                    "Sort clause count exceeds the maximum of {MAX_QUERY_DTO_SORT_TERMS}."
                ),
            });
        }
        if let Some(ref fields) = self.select_fields {
            if fields.len() > MAX_QUERY_DTO_PROJECTIONS {
                return Err(CoreError::InvalidQuery {
                    detail: format!(
                        "Projected field count exceeds the maximum of {MAX_QUERY_DTO_PROJECTIONS}."
                    ),
                });
            }
        }
        if let Some(ref block_projections) = self.select_block_fields {
            let max_block_directives =
                MAX_QUERY_SELECT_BLOCK_DIRECTIVES.min(MAX_QUERY_DTO_PROJECTIONS);
            if block_projections.len() > max_block_directives {
                return Err(CoreError::InvalidQuery {
                    detail: format!(
                        "Block projection count exceeds the maximum of {max_block_directives}."
                    ),
                });
            }
            let mut total_block_fields: usize = 0;
            for projection in block_projections {
                if let Some(ref projected_fields) = projection.fields {
                    total_block_fields = total_block_fields.saturating_add(projected_fields.len());
                    if total_block_fields > MAX_QUERY_DTO_PROJECTIONS {
                        return Err(CoreError::InvalidQuery {
                            detail: format!(
                                "Projected block field count exceeds the maximum of {MAX_QUERY_DTO_PROJECTIONS}."
                            ),
                        });
                    }
                }
            }
        }
        let filter = match self.filter {
            Some(node) => Some(node.try_into_core()?),
            None => None,
        };
        Ok(VaultQuery {
            filter,
            pagination: self.pagination.into(),
            select_block_fields: self
                .select_block_fields
                .map(|list| list.into_iter().map(BlockFieldProjection::from).collect()),
            select_fields: self.select_fields,
            sort: self.sort.into_iter().map(QuerySort::from).collect(),
            target: self.target.into(),
        })
    }
}

/// Converts a slice of nested child filter DTOs while propagating depth and node count guards.
fn convert_filter_list(
    filters: Vec<QueryFilterDto>,
    depth: usize,
    node_count: &mut usize,
) -> Result<Vec<QueryFilter>, CoreError> {
    let mut converted = Vec::with_capacity(filters.len().min(MAX_QUERY_FILTER_NODES));
    for child in filters {
        converted.push(child.try_into_core_bounded(depth, node_count)?);
    }
    Ok(converted)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn vault_query_dto_round_trips_nested_filters_and_enforces_depth_limit() {
        let payload = json!({
            "target": "entities",
            "filter": {
                "kind": "and",
                "filters": [
                    { "kind": "entity_type", "directive": "crm_task" },
                    { "kind": "field", "field": "status", "op": "eq", "value": "open" },
                    { "kind": "field", "field": "priority", "op": "lte", "value": 2 },
                    { "kind": "field", "field": "archived", "op": "eq", "value": false },
                    { "kind": "incoming_link_count", "op": "eq", "value": 0 }
                ]
            },
            "sort": [
                { "by": "field", "field": "due_date", "direction": "asc" },
                { "by": "title", "direction": "desc" }
            ],
            "selectFields": ["status", "due_date"],
            "pagination": { "limit": 25, "offset": 0 }
        });

        let dto: VaultQueryDto = serde_json::from_value(payload).expect("deserialize query dto");
        let core_query = dto.try_into_core().expect("convert to core query");
        assert_eq!(core_query.target, QueryTarget::Entities);
        assert_eq!(core_query.sort.len(), 2);
        assert_eq!(core_query.pagination.limit, Some(25));
        assert_eq!(
            core_query.select_fields,
            Some(vec!["status".to_owned(), "due_date".to_owned()])
        );

        // Build depth 10 `Not` chain -> exceeds MAX_QUERY_FILTER_DEPTH (8) during DTO conversion.
        let mut deep = QueryFilterDto::EntityType {
            directive: "document".to_owned(),
        };
        for _ in 0..10 {
            deep = QueryFilterDto::Not {
                filter: Box::new(deep),
            };
        }
        let deep_dto = VaultQueryDto {
            filter: Some(deep),
            ..VaultQueryDto::default()
        };
        assert!(matches!(
            deep_dto.try_into_core(),
            Err(CoreError::InvalidQuery { .. })
        ));
    }

    #[test]
    fn query_filter_dto_rejects_exact_max_query_filter_depth_overflow_matching_core() {
        // 7 Not wrappers around a leaf = depth 8 (exact MAX_QUERY_FILTER_DEPTH) must succeed.
        let mut at_limit = QueryFilterDto::EntityType {
            directive: "document".to_owned(),
        };
        for _ in 0..(MAX_QUERY_FILTER_DEPTH - 1) {
            at_limit = QueryFilterDto::Not {
                filter: Box::new(at_limit),
            };
        }
        let at_limit_dto = VaultQueryDto {
            filter: Some(at_limit),
            ..VaultQueryDto::default()
        };
        assert!(
            at_limit_dto.try_into_core().is_ok(),
            "depth MAX_QUERY_FILTER_DEPTH (7 Not wrappers around leaf) must succeed"
        );

        // 8 Not wrappers around a leaf = depth 9 (exceeds MAX_QUERY_FILTER_DEPTH) must fail.
        let mut deep = QueryFilterDto::EntityType {
            directive: "document".to_owned(),
        };
        for _ in 0..MAX_QUERY_FILTER_DEPTH {
            deep = QueryFilterDto::Not {
                filter: Box::new(deep),
            };
        }
        let query_dto = VaultQueryDto {
            filter: Some(deep),
            ..VaultQueryDto::default()
        };
        assert!(
            matches!(query_dto.try_into_core(), Err(CoreError::InvalidQuery { .. })),
            "8 Not wrappers around a leaf (depth 9) must be rejected by QueryFilterDto::try_into_core to match core validate_query"
        );
    }

    #[test]
    fn vault_query_dto_round_trips_select_block_fields_and_omits_empty_block_fields() {
        let payload = json!({
            "target": "entities",
            "selectBlockFields": [
                { "blockDirective": "properties", "fields": ["typ", "sektor"] },
                { "blockDirective": "callout" }
            ]
        });
        let dto: VaultQueryDto =
            serde_json::from_value(payload).expect("deserialize selectBlockFields");
        let core_query = dto.try_into_core().expect("convert to core query");
        assert_eq!(
            core_query.select_block_fields,
            Some(vec![
                BlockFieldProjection {
                    block_directive: "properties".to_owned(),
                    fields: Some(vec!["typ".to_owned(), "sektor".to_owned()]),
                },
                BlockFieldProjection {
                    block_directive: "callout".to_owned(),
                    fields: None,
                },
            ])
        );

        let empty_hit = EntityQueryHitDto {
            block_count: 1,
            block_fields: Vec::new(),
            directive: "document".to_owned(),
            fields: Vec::new(),
            has_missing_required_fields: false,
            has_validation_errors: false,
            id: "4dOcTeSt01".to_owned(),
            incoming_link_count: 0,
            modified: "2026-12-27T00:00:00Z".to_owned(),
            outgoing_link_count: 0,
            relative_path: "Doc.nom".to_owned(),
            revision: "sha256:00".to_owned(),
            title_plain: "Doc".to_owned(),
            validation_error_count: 0,
            validation_status: "matched".to_owned(),
            validation_warning_count: 0,
        };
        let serialized_empty = serde_json::to_value(&empty_hit).expect("serialize empty hit");
        assert!(
            serialized_empty.get("blockFields").is_none(),
            "empty blockFields must be omitted from wire JSON"
        );
    }

    #[test]
    fn vault_query_dto_enforces_filter_node_in_list_projection_sort_and_finite_float_caps() {
        let ok_nodes = VaultQueryDto {
            filter: Some(QueryFilterDto::And {
                filters: (0..(MAX_QUERY_FILTER_NODES - 1))
                    .map(|_| QueryFilterDto::EntityType {
                        directive: "document".to_owned(),
                    })
                    .collect(),
            }),
            ..VaultQueryDto::default()
        };
        assert!(ok_nodes.try_into_core().is_ok());

        let too_many_nodes = VaultQueryDto {
            filter: Some(QueryFilterDto::And {
                filters: (0..MAX_QUERY_FILTER_NODES)
                    .map(|_| QueryFilterDto::EntityType {
                        directive: "document".to_owned(),
                    })
                    .collect(),
            }),
            ..VaultQueryDto::default()
        };
        assert!(matches!(
            too_many_nodes.try_into_core(),
            Err(CoreError::InvalidQuery { .. })
        ));

        let too_many_in = VaultQueryDto {
            filter: Some(QueryFilterDto::Field {
                arg_index: None,
                block_directive: None,
                case_sensitive: Some(false),
                field: "status".to_owned(),
                op: FieldFilterOpDto::In,
                value: None,
                values: Some(
                    (0..=MAX_QUERY_IN_VALUES)
                        .map(|index| QueryValueDto::Int(i64::try_from(index).unwrap_or(0)))
                        .collect(),
                ),
            }),
            ..VaultQueryDto::default()
        };
        assert!(matches!(
            too_many_in.try_into_core(),
            Err(CoreError::InvalidQuery { .. })
        ));

        let non_finite_float = VaultQueryDto {
            filter: Some(QueryFilterDto::Field {
                arg_index: None,
                block_directive: None,
                case_sensitive: Some(false),
                field: "score".to_owned(),
                op: FieldFilterOpDto::Eq,
                value: Some(QueryValueDto::Float(f64::NAN)),
                values: None,
            }),
            ..VaultQueryDto::default()
        };
        assert!(matches!(
            non_finite_float.try_into_core(),
            Err(CoreError::InvalidQuery { .. })
        ));

        let too_many_sorts = VaultQueryDto {
            sort: (0..=MAX_QUERY_DTO_SORT_TERMS)
                .map(|_| QuerySortDto {
                    block_directive: None,
                    by: QuerySortByDto::Path,
                    direction: QuerySortDirectionDto::Asc,
                    field: None,
                })
                .collect(),
            ..VaultQueryDto::default()
        };
        assert!(matches!(
            too_many_sorts.try_into_core(),
            Err(CoreError::InvalidQuery { .. })
        ));

        let too_many_select_fields = VaultQueryDto {
            select_fields: Some(
                (0..=MAX_QUERY_DTO_PROJECTIONS)
                    .map(|index| format!("field_{index}"))
                    .collect(),
            ),
            ..VaultQueryDto::default()
        };
        assert!(matches!(
            too_many_select_fields.try_into_core(),
            Err(CoreError::InvalidQuery { .. })
        ));
    }
}
