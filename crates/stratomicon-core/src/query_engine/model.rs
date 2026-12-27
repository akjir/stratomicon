// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Typed, entity-blind declarative query request and result models plus fixed safety bounds.

use stratomicon_library::nom_base::FieldNode;
use stratomicon_library::NomUtcTimestamp;

use crate::index_health::IndexHealthStatus;

/// Default page size applied when [`QueryPagination::limit`] is omitted.
pub const DEFAULT_QUERY_LIMIT: usize = 50;

/// Maximum bound `SQLite` parameter count permitted in a single compiled query.
pub const MAX_QUERY_COMPILED_PARAMS: usize = 512;

/// Maximum logical nesting depth for `And` / `Or` / `Not` filter trees.
pub const MAX_QUERY_FILTER_DEPTH: usize = 8;

/// Maximum number of scalar elements accepted in a single `FieldFilterOp::In` predicate.
pub const MAX_QUERY_IN_VALUES: usize = 64;

/// Hard upper bound on items returned by a single query page.
pub const MAX_QUERY_LIMIT: usize = 200;

/// Hard upper bound on zero-based pagination offsets (aligned with `MAX_VAULT_FILES`).
pub const MAX_QUERY_OFFSET: usize = 250_000;

/// Maximum total filter nodes permitted in a single [`QueryFilter`] tree.
pub const MAX_QUERY_PREDICATES: usize = 64;

/// Maximum distinct Top-Level Block directives projected per [`VaultQuery::select_block_fields`].
pub const MAX_QUERY_SELECT_BLOCK_DIRECTIVES: usize = 16;

/// Maximum projected field names permitted in [`VaultQuery::select_fields`] and across [`VaultQuery::select_block_fields`].
pub const MAX_QUERY_SELECT_FIELDS: usize = 64;

/// Maximum number of sort terms permitted in [`VaultQuery::sort`].
pub const MAX_QUERY_SORT_TERMS: usize = 4;

/// Maximum UTF-8 byte length of a single string filter value.
pub const MAX_QUERY_VALUE_BYTES: usize = 1_024;

/// Declarative projection selector extracting fields from matching Top-Level Blocks onto each [`EntityQueryHit`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BlockFieldProjection {
    /// Target Top-Level Block `<directive_name>` (for example `"properties"`).
    pub block_directive: String,
    /// Optional field allowlist (`None` projects all fields on matching blocks; `Some([])` projects none).
    pub fields: Option<Vec<String>>,
}

/// Single Top-Level Block row returned when [`VaultQuery::target`] is [`QueryTarget::Blocks`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BlockQueryHit {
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
    /// Direct fields on this block (projected by `select_fields` when specified).
    pub fields: Vec<FieldNode>,
    /// Optional block UTC revision timestamp (`NOM-TYPE-001`).
    pub modified: Option<NomUtcTimestamp>,
    /// Bounded extracted plain-text summary of this block.
    pub plain_text: String,
    /// Zero-based declaration index of this Top-Level Block inside the parent entity.
    pub position: usize,
    /// Normalized relative `.nom` file path of the enclosing entity.
    pub relative_path: String,
}

/// Single entity row returned when [`VaultQuery::target`] is [`QueryTarget::Entities`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EntityQueryHit {
    /// Number of Top-Level Blocks inside this entity.
    pub block_count: usize,
    /// Projected Top-Level Block fields in document declaration order (populated only when `select_block_fields` is set).
    pub block_fields: Vec<ProjectedBlockFields>,
    /// Root `<entity_directive>` name.
    pub directive: String,
    /// Direct entity fields in declaration order (projected by `select_fields` when specified).
    pub fields: Vec<FieldNode>,
    /// True when active Layer 2 validation reported at least one `MissingRequiredField` diagnostic.
    pub has_missing_required_fields: bool,
    /// True when active Layer 2 validation reported at least one `Error` diagnostic or truncation.
    pub has_validation_errors: bool,
    /// Immutable 10-character Base62 `<entity_id>`.
    pub id: String,
    /// Count of indexed incoming links (`inline` and `field_ref`) targeting this entity.
    pub incoming_link_count: usize,
    /// Entity UTC revision timestamp (`NOM-TYPE-001`).
    pub modified: NomUtcTimestamp,
    /// Count of indexed outgoing links (`inline` and `field_ref`) emitted by this entity.
    pub outgoing_link_count: usize,
    /// Normalized relative `.nom` file path inside the active vault.
    pub relative_path: String,
    /// Canonical `sha256:<64-lowercase-hex>` content revision of the `.nom` file.
    pub revision: String,
    /// Display title derived from the `.nom` filename stem.
    pub title_plain: String,
    /// Number of `Error`-severity Layer 2 diagnostics recorded for this entity.
    pub validation_error_count: usize,
    /// Layer 2 entity match status (`"matched"`, `"meta_ruleset"`, or `"unrecognized_entity"`).
    pub validation_status: String,
    /// Number of `Warning`-severity Layer 2 diagnostics recorded for this entity.
    pub validation_warning_count: usize,
}

/// Comparison operator applied to a named entity or block field in [`QueryFilter::Field`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FieldFilterOp {
    /// Case-insensitive (or case-sensitive when explicitly requested) substring match.
    Contains,
    /// Exact equality (type-aware via active `CompiledRegistry` or query scalar type).
    Eq,
    /// Field statement exists on the target entity or block.
    Exists,
    /// Strictly greater than.
    Gt,
    /// Greater than or equal to.
    Gte,
    /// Value matches at least one scalar in `values`.
    In,
    /// Strictly less than.
    Lt,
    /// Less than or equal to.
    Lte,
    /// Field statement is absent on the target entity or block.
    Missing,
    /// Field exists and none of its argument values equal `value`.
    Neq,
}

impl FieldFilterOp {
    /// Returns the canonical lowercase `snake_case` operator token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Contains => "contains",
            Self::Eq => "eq",
            Self::Exists => "exists",
            Self::Gt => "gt",
            Self::Gte => "gte",
            Self::In => "in",
            Self::Lt => "lt",
            Self::Lte => "lte",
            Self::Missing => "missing",
            Self::Neq => "neq",
        }
    }
}

/// Projected Top-Level Block fields hydrated onto an [`EntityQueryHit`] when `select_block_fields` is requested.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProjectedBlockFields {
    /// Top-Level Block `<directive_name>` (for example `"properties"`).
    pub block_directive: String,
    /// Stable `<block_id>` of the source Top-Level Block.
    pub block_id: String,
    /// Projected fields on this Top-Level Block in canonical declaration order.
    pub fields: Vec<FieldNode>,
}

/// Numeric comparison operator used for link-count graph predicates.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum QueryComparisonOp {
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

impl QueryComparisonOp {
    /// Returns the exact static `SQLite` binary comparison operator token.
    #[must_use]
    pub(crate) const fn sql_operator(self) -> &'static str {
        match self {
            Self::Eq => "=",
            Self::Gt => ">",
            Self::Gte => ">=",
            Self::Lt => "<",
            Self::Lte => "<=",
            Self::Neq => "!=",
        }
    }
}

/// Composable boolean filter AST evaluated over indexed entities or Top-Level Blocks.
#[derive(Clone, Debug, PartialEq)]
pub enum QueryFilter {
    /// Logical conjunction of one or more sub-filters.
    And {
        /// Non-empty list of child filters that must all match.
        filters: Vec<Self>,
    },
    /// Matches a Top-Level Block directive (`b.directive` on `Blocks`, or entity containing one).
    BlockType {
        /// Target Top-Level Block `<directive_name>`.
        directive: String,
    },
    /// Matches an exact 10-character Base62 entity ID (entity itself or parent entity of blocks).
    EntityId {
        /// Target 10-character Base62 `<entity_id>`.
        entity_id: String,
    },
    /// Matches the root `<entity_directive>` (entity itself or parent entity of blocks).
    EntityType {
        /// Target root `<entity_directive>`.
        directive: String,
    },
    /// Evaluates a type-aware predicate against a named direct entity field or block field.
    Field {
        /// Optional zero-based argument slot filter (defaults to matching any argument slot).
        arg_index: Option<usize>,
        /// Optional Top-Level Block directive when querying `Entities` by a block field (for example `"properties"`).
        block_directive: Option<String>,
        /// Optional explicit case-sensitivity override for string comparisons.
        case_sensitive: Option<bool>,
        /// Target `<field_name>`.
        field: String,
        /// Comparison operator.
        op: FieldFilterOp,
        /// Single scalar operand (required for `Eq`, `Neq`, `Gt`, `Gte`, `Lt`, `Lte`, `Contains`).
        value: Option<QueryValue>,
        /// Scalar list operand (required for `In`).
        values: Option<Vec<QueryValue>>,
    },
    /// Matches entities (or blocks) with or without Layer 2 validation errors.
    HasValidationErrors {
        /// When `true`, selects items with at least one `Error` diagnostic; when `false`, zero errors.
        value: bool,
    },
    /// Matches by count of indexed incoming links (`== 0` finds orphan documents).
    IncomingLinkCount {
        /// Comparison operator.
        op: QueryComparisonOp,
        /// Non-negative link count threshold.
        value: usize,
    },
    /// Matches items that receive at least one link emitted by `source_entity_id`.
    LinkedFrom {
        /// Source 10-character Base62 `<entity_id>`.
        source_entity_id: String,
    },
    /// Matches items that emit at least one link targeting `target_entity_id`.
    LinksTo {
        /// Target 10-character Base62 `<entity_id>`.
        target_entity_id: String,
    },
    /// Matches entities (or blocks) with or without `MissingRequiredField` Layer 2 diagnostics.
    MissingRequiredFields {
        /// When `true`, selects items missing required fields; when `false`, zero missing-required diagnostics.
        value: bool,
    },
    /// Matches items modified strictly before `timestamp` (`<`, accepts UTC timestamp or `YYYY-MM-DD`).
    ModifiedBefore {
        /// Strict `NOM-TYPE-001` UTC timestamp or `YYYY-MM-DD` date.
        timestamp: String,
    },
    /// Matches items modified at or after `timestamp` (`>=`, accepts UTC timestamp or `YYYY-MM-DD`).
    ModifiedSince {
        /// Strict `NOM-TYPE-001` UTC timestamp or `YYYY-MM-DD` date.
        timestamp: String,
    },
    /// Logical negation of a child filter.
    Not {
        /// Negated child filter.
        filter: Box<Self>,
    },
    /// Logical disjunction of one or more sub-filters.
    Or {
        /// Non-empty list of child filters where at least one must match.
        filters: Vec<Self>,
    },
    /// Matches by count of indexed outgoing links.
    OutgoingLinkCount {
        /// Comparison operator.
        op: QueryComparisonOp,
        /// Non-negative link count threshold.
        value: usize,
    },
    /// Matches entities (or parent entities of blocks) strictly inside vault-relative folder `prefix`.
    PathPrefix {
        /// Safe vault-relative folder prefix (without leading/trailing slash).
        prefix: String,
    },
}

/// Deterministic pagination controls aligned with Step 09 cursor/offset conventions.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct QueryPagination {
    /// Optional opaque continuation cursor (`"offset:<N>"`), taking precedence over `offset`.
    pub cursor: Option<String>,
    /// Optional maximum items per page (`1..=MAX_QUERY_LIMIT`, defaults to [`DEFAULT_QUERY_LIMIT`]).
    pub limit: Option<usize>,
    /// Optional zero-based offset (`0..=MAX_QUERY_OFFSET`).
    pub offset: Option<usize>,
}

/// Paginated deterministic response returned by [`crate::CoreApi::query_vault`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QueryResult {
    /// True when additional matching rows exist beyond this page.
    pub has_more: bool,
    /// Observable `SQLite` index consistency status observed during query execution.
    pub index_status: IndexHealthStatus,
    /// Ordered projected entity or block hits belonging to this page.
    pub items: Vec<QueryResultItem>,
    /// Effective page size applied to this query.
    pub limit: usize,
    /// Opaque continuation cursor for the next page (`None` when `has_more` is false).
    pub next_cursor: Option<String>,
    /// Zero-based offset of the next page (`None` when `has_more` is false).
    pub next_offset: Option<usize>,
    /// Zero-based offset applied to this page.
    pub offset: usize,
    /// Query target level evaluated (`Entities` or `Blocks`).
    pub target: QueryTarget,
    /// Total number of matching items across all pages.
    pub total_count: usize,
}

/// Tagged single result row inside [`QueryResult::items`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum QueryResultItem {
    /// Matched Top-Level Block row.
    Block(BlockQueryHit),
    /// Matched entity row.
    Entity(EntityQueryHit),
}

/// Single deterministic ordering clause in [`VaultQuery::sort`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuerySort {
    /// Optional Top-Level Block directive when sorting `Entities` by a block field.
    pub block_directive: Option<String>,
    /// Target attribute or field to sort by.
    pub by: QuerySortBy,
    /// Sort direction (`Asc` or `Desc`).
    pub direction: QuerySortDirection,
    /// Required `<field_name>` when `by == QuerySortBy::Field`; must be `None` otherwise.
    pub field: Option<String>,
}

/// Supported sortable keys for [`QuerySort`].
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum QuerySortBy {
    /// Named direct entity field or block field (missing values sort last).
    Field,
    /// Count of indexed incoming links.
    IncomingLinkCount,
    /// Entity or block `modified` UTC timestamp.
    Modified,
    /// Normalized relative `.nom` path.
    Path,
    /// Top-Level Block declaration position (`Blocks`) or block count (`Entities`).
    Position,
    /// Entity filename-stem display title (`COLLATE NOCASE`).
    Title,
}

/// Sort direction for [`QuerySort`].
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum QuerySortDirection {
    /// Ascending order (`ASC`).
    #[default]
    Asc,
    /// Descending order (`DESC`).
    Desc,
}

impl QuerySortDirection {
    /// Returns the exact static `SQLite` direction keyword.
    #[must_use]
    pub(crate) const fn sql_keyword(self) -> &'static str {
        match self {
            Self::Asc => "ASC",
            Self::Desc => "DESC",
        }
    }
}

/// Target granularity queried by [`VaultQuery`].
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum QueryTarget {
    /// Query Top-Level Blocks across indexed vault entities.
    Blocks,
    /// Query indexed `.nom` entities.
    #[default]
    Entities,
}

impl QueryTarget {
    /// Returns the canonical lowercase `snake_case` wire token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Blocks => "blocks",
            Self::Entities => "entities",
        }
    }
}

/// Typed scalar operand carried inside [`QueryFilter::Field`].
#[derive(Clone, Debug, PartialEq)]
pub enum QueryValue {
    /// Boolean scalar (`true` or `false`).
    Bool(bool),
    /// Finite IEEE-754 floating-point number.
    Float(f64),
    /// Signed 64-bit integer.
    Int(i64),
    /// Bounded UTF-8 string (also carries ISO-8601 `YYYY-MM-DD` dates and UTC timestamps).
    String(String),
}

/// Declarative, entity-blind structured query executed over the disposable `SQLite` index.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct VaultQuery {
    /// Optional composable boolean filter tree (`None` matches all indexed items of `target`).
    pub filter: Option<QueryFilter>,
    /// Deterministic pagination controls (`limit`, `offset`, `cursor`).
    pub pagination: QueryPagination,
    /// Optional Top-Level Block field projections hydrated onto `EntityQueryHit::block_fields` (`Entities` target only).
    pub select_block_fields: Option<Vec<BlockFieldProjection>>,
    /// Optional projection restricting returned `fields` on each hit (`None` returns all fields; `Some([])` returns none).
    pub select_fields: Option<Vec<String>>,
    /// Optional ordered list of sort clauses (always followed by a deterministic ID tie-breaker).
    pub sort: Vec<QuerySort>,
    /// Target granularity (`Entities` or `Blocks`).
    pub target: QueryTarget,
}
