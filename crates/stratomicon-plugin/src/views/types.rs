// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Serializable data model and hard resource bounds for declarative `.nom` views
//! (`STRAT-PLUGIN 0.5.0`).

use std::fmt::{Display, Formatter, Result as FmtResult};

use serde::de::{Error as DeError, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// Default ribbon and menu display sort order applied when `view.order` is omitted.
pub const DEFAULT_VIEW_ORDER: u32 = 100;

/// Default pagination page size applied when `view.page_size` is omitted.
pub const DEFAULT_VIEW_PAGE_SIZE: u32 = 50;

/// Maximum declarative action blocks allowed in a single view definition.
pub const MAX_VIEW_ACTIONS: usize = 16;

/// Maximum column/field projection blocks allowed in a single view definition.
pub const MAX_VIEW_COLUMNS: usize = 32;

/// Maximum open-brace nesting depth inside a declarative view `.nom` file (`view -> source -> filter|sort`).
pub const MAX_VIEW_DEPTH: usize = 3;

/// Maximum Unicode scalar count for optional `view.description`.
pub const MAX_VIEW_DESCRIPTION_SCALARS: usize = 512;

/// Maximum raw UTF-8 byte length of a single declarative view `.nom` file (`256 KiB`).
pub const MAX_VIEW_FILE_BYTES: usize = 262_144;

/// Maximum base filter sub-blocks allowed inside `source`.
pub const MAX_VIEW_FILTERS: usize = 16;

/// Maximum scalar items allowed inside a single `filter.values` (`in`) clause.
pub const MAX_VIEW_FILTER_IN_VALUES: usize = 64;

/// Maximum explicit board group columns allowed in `view.group_order`.
pub const MAX_VIEW_GROUP_ORDER: usize = 32;

/// Maximum Unicode scalar count for column and action display labels.
pub const MAX_VIEW_LABEL_SCALARS: usize = 128;

/// Maximum page size allowed for a declarative view (aligned with Step 14 `MAX_QUERY_LIMIT`).
pub const MAX_VIEW_PAGE_SIZE: u32 = 200;

/// Maximum byte length for vault-relative folder or template paths inside a view definition.
pub const MAX_VIEW_PATH_BYTES: usize = 256;

/// Maximum default sort sub-blocks allowed inside `source` (aligned with Step 14 `MAX_QUERY_SORT_TERMS`).
pub const MAX_VIEW_SORTS: usize = 4;

/// Maximum Unicode scalar count for `view.title`.
pub const MAX_VIEW_TITLE_SCALARS: usize = 128;

/// Maximum UTF-8 byte length for a single filter scalar or action token value.
pub const MAX_VIEW_VALUE_BYTES: usize = 1024;

/// Exact supported declarative view specification version (`view_spec`).
pub const VIEW_SPEC_VERSION: &str = "0.1.0";

/// Strict allowlist of safe declarative actions executable without plugin JavaScript or WASM.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeclarativeActionKind {
    /// Creates a new vault entity from a declared template or entity directive and opens it.
    CreateEntity,
    /// Opens the selected entity through the host workspace document state machine.
    OpenEntity,
    /// Updates one direct entity field to a fixed value via OCC-protected `set_entity_field`.
    SetEntityField,
}

impl DeclarativeActionKind {
    /// Returns the canonical `snake_case` action kind token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::CreateEntity => "create_entity",
            Self::OpenEntity => "open_entity",
            Self::SetEntityField => "set_entity_field",
        }
    }

    /// Parses a `BareWord` action kind token into [`DeclarativeActionKind`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "create_entity" => Some(Self::CreateEntity),
            "open_entity" => Some(Self::OpenEntity),
            "set_entity_field" => Some(Self::SetEntityField),
            _ => None,
        }
    }
}

/// Strict allowlist of typed safe-DOM cell and card field renderers.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeclarativeFieldRenderer {
    /// Compact semantic status or tag badge rendered via `stratomicon-ui`.
    Badge,
    /// Accessible boolean indicator (`Yes` / `No`).
    Boolean,
    /// Compact calendar date or UTC timestamp display with tabular numerals.
    Date,
    /// Clickable interlink chip resolving `[[<entity_id>[:<block_id>]*[|<label>]]]` targets.
    Link,
    /// Tabular numeric value display.
    Number,
    /// Escaped plain text rendered exclusively via `textContent`.
    Text,
}

impl DeclarativeFieldRenderer {
    /// Returns the canonical `snake_case` renderer identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Badge => "badge",
            Self::Boolean => "boolean",
            Self::Date => "date",
            Self::Link => "link",
            Self::Number => "number",
            Self::Text => "text",
        }
    }

    /// Parses a `BareWord` renderer token into [`DeclarativeFieldRenderer`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "badge" => Some(Self::Badge),
            "boolean" => Some(Self::Boolean),
            "date" => Some(Self::Date),
            "link" => Some(Self::Link),
            "number" => Some(Self::Number),
            "text" => Some(Self::Text),
            _ => None,
        }
    }
}

/// Layer 1 `NOM Base 1.0.0` argument token encoding preserved for OCC `set_entity_field` mutations.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeclarativeTokenKind {
    /// Unquoted `BareWord` token (for example `done`, `true`, `42`).
    Bare,
    /// Double-quoted `QuotedString` token (for example `"In progress"`).
    Quoted,
}

impl DeclarativeTokenKind {
    /// Returns the canonical token kind wire string (`bare` or `quoted`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Bare => "bare",
            Self::Quoted => "quoted",
        }
    }
}

/// Fixed Layer 1 field argument token written by a declarative `set_entity_field` action.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeFieldToken {
    /// Layer 1 token kind (`bare` or `quoted`).
    pub kind: DeclarativeTokenKind,
    /// Unescaped literal token value.
    pub value: String,
}

/// Field comparison operator aligned 1:1 with Step 14 Query Engine `FieldFilterOp`.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeclarativeFilterOp {
    /// Substring match against scalar text.
    Contains,
    /// Exact scalar equality.
    Eq,
    /// Field is present with at least one argument.
    Exists,
    /// Strictly greater than scalar.
    Gt,
    /// Greater than or equal to scalar.
    Gte,
    /// Membership in a bounded scalar list.
    In,
    /// Strictly less than scalar.
    Lt,
    /// Less than or equal to scalar.
    Lte,
    /// Field is absent.
    Missing,
    /// Exact scalar inequality.
    Neq,
}

impl DeclarativeFilterOp {
    /// Returns the canonical `snake_case` operator token.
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

    /// Parses a `BareWord` operator token into [`DeclarativeFilterOp`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "contains" => Some(Self::Contains),
            "eq" => Some(Self::Eq),
            "exists" => Some(Self::Exists),
            "gt" => Some(Self::Gt),
            "gte" => Some(Self::Gte),
            "in" => Some(Self::In),
            "lt" => Some(Self::Lt),
            "lte" => Some(Self::Lte),
            "missing" => Some(Self::Missing),
            "neq" => Some(Self::Neq),
            _ => None,
        }
    }
}

/// Finite `f64` wrapper normalizing `-0.0` to `+0.0` so declarative view specs remain total `Eq`.
#[derive(Clone, Copy, Debug)]
pub struct DeclarativeFloat(f64);

impl DeclarativeFloat {
    /// Creates a validated finite [`DeclarativeFloat`], normalizing `-0.0` to `+0.0`.
    #[must_use]
    pub fn new(value: f64) -> Option<Self> {
        if !value.is_finite() {
            return None;
        }
        let normalized = if value == 0.0 { 0.0 } else { value };
        Some(Self(normalized))
    }

    /// Returns the underlying finite `f64` value.
    #[must_use]
    pub const fn get(self) -> f64 {
        self.0
    }
}

impl PartialEq for DeclarativeFloat {
    fn eq(&self, other: &Self) -> bool {
        self.0.to_bits() == other.0.to_bits()
    }
}

impl Eq for DeclarativeFloat {}

impl Serialize for DeclarativeFloat {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_f64(self.0)
    }
}

impl<'de> Deserialize<'de> for DeclarativeFloat {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct FiniteFloatVisitor;

        impl Visitor<'_> for FiniteFloatVisitor {
            type Value = DeclarativeFloat;

            fn expecting(&self, formatter: &mut Formatter<'_>) -> FmtResult {
                formatter.write_str("a finite floating-point number")
            }

            fn visit_f64<E: DeError>(self, value: f64) -> Result<Self::Value, E> {
                DeclarativeFloat::new(value)
                    .ok_or_else(|| E::custom("declarative float must be finite"))
            }

            fn visit_i64<E: DeError>(self, value: i64) -> Result<Self::Value, E> {
                let converted = value
                    .to_string()
                    .parse::<f64>()
                    .map_err(|_| E::custom("declarative float must be finite"))?;
                DeclarativeFloat::new(converted)
                    .ok_or_else(|| E::custom("declarative float must be finite"))
            }

            fn visit_u64<E: DeError>(self, value: u64) -> Result<Self::Value, E> {
                let converted = value
                    .to_string()
                    .parse::<f64>()
                    .map_err(|_| E::custom("declarative float must be finite"))?;
                DeclarativeFloat::new(converted)
                    .ok_or_else(|| E::custom("declarative float must be finite"))
            }
        }

        deserializer.deserialize_any(FiniteFloatVisitor)
    }
}

/// Typed scalar filter literal aligned with Step 14 Query Engine `QueryValue`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(untagged)]
pub enum DeclarativeFilterValue {
    /// Boolean scalar (`true` or `false`).
    Bool(bool),
    /// Signed 64-bit integer scalar.
    Int(i64),
    /// Validated finite floating-point scalar.
    Float(DeclarativeFloat),
    /// UTF-8 string scalar.
    String(String),
}

/// Sort key selector aligned 1:1 with Step 14 Query Engine `QuerySortBy`.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeclarativeSortBy {
    /// Sort by a direct entity or block field (or nested block field for entities).
    Field,
    /// Sort by incoming backlink count (entities target).
    IncomingLinkCount,
    /// Sort by UTC modified timestamp.
    Modified,
    /// Sort by normalized relative vault path.
    Path,
    /// Sort by 0-based block position (blocks target).
    Position,
    /// Sort by entity filename-stem title.
    Title,
}

impl DeclarativeSortBy {
    /// Returns the canonical `snake_case` sort key token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Field => "field",
            Self::IncomingLinkCount => "incoming_link_count",
            Self::Modified => "modified",
            Self::Path => "path",
            Self::Position => "position",
            Self::Title => "title",
        }
    }

    /// Parses a `BareWord` sort key token into [`DeclarativeSortBy`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "field" => Some(Self::Field),
            "incoming_link_count" => Some(Self::IncomingLinkCount),
            "modified" => Some(Self::Modified),
            "path" => Some(Self::Path),
            "position" => Some(Self::Position),
            "title" => Some(Self::Title),
            _ => None,
        }
    }
}

/// Sort direction aligned 1:1 with Step 14 Query Engine `QuerySortDirection`.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeclarativeSortDirection {
    /// Ascending order (`A -> Z`, smallest first).
    #[default]
    Asc,
    /// Descending order (`Z -> A`, largest or newest first).
    Desc,
}

impl DeclarativeSortDirection {
    /// Returns the canonical `snake_case` sort direction token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Asc => "asc",
            Self::Desc => "desc",
        }
    }

    /// Parses a `BareWord` sort direction token into [`DeclarativeSortDirection`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "asc" => Some(Self::Asc),
            "desc" => Some(Self::Desc),
            _ => None,
        }
    }
}

/// Query result target aligned 1:1 with Step 14 Query Engine `QueryTarget`.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeclarativeViewTarget {
    /// Query indexed Top-Level Blocks.
    Blocks,
    /// Query indexed root `.nom` Entities (default).
    #[default]
    Entities,
}

impl DeclarativeViewTarget {
    /// Returns the canonical `snake_case` query target token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Blocks => "blocks",
            Self::Entities => "entities",
        }
    }

    /// Parses a `BareWord` target token into [`DeclarativeViewTarget`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "blocks" => Some(Self::Blocks),
            "entities" => Some(Self::Entities),
            _ => None,
        }
    }
}

/// Supported built-in declarative view layouts rendered by the vanilla JS host renderer.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DeclarativeViewType {
    /// Columns grouped by `group_by` field with cards per entry.
    Board,
    /// Compact vertical list with primary title and metadata badges.
    List,
    /// Sortable tabular grid with typed cell renderers and pagination.
    Table,
}

impl DeclarativeViewType {
    /// Returns the canonical `snake_case` view type token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Board => "board",
            Self::List => "list",
            Self::Table => "table",
        }
    }

    /// Parses a `BareWord` view type token into [`DeclarativeViewType`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "board" => Some(Self::Board),
            "list" => Some(Self::List),
            "table" => Some(Self::Table),
            _ => None,
        }
    }
}

impl Display for DeclarativeViewType {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.as_str())
    }
}

/// Declarative action entry belonging to the strict allowlist (`open_entity`, `create_entity`, `set_entity_field`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeViewActionSpec {
    /// Optional target root entity directive for `create_entity` actions.
    pub entity_type: Option<String>,
    /// Target direct field directive name for `set_entity_field` actions.
    pub field: Option<String>,
    /// Allowlisted action discriminator.
    pub kind: DeclarativeActionKind,
    /// Human-readable Sentence-case button or menu label.
    pub label: String,
    /// Optional safe vault-relative target folder for `create_entity` actions.
    pub target_folder: Option<String>,
    /// Optional vault-relative template `.nom` path or 10-char Base62 template ID for `create_entity`.
    pub template: Option<String>,
    /// Fixed Layer 1 token value written by `set_entity_field` via OCC.
    pub value: Option<DeclarativeFieldToken>,
}

/// Declarative column or card field projection entry.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeViewColumnSpec {
    /// Optional Top-Level Block directive scope for projecting/sorting block fields (`target == entities` only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub block_directive: Option<String>,
    /// Field directive name or built-in metadata key (`title`, `modified`, `path`, ...).
    pub field: String,
    /// Human-readable Sentence-case column or metadata label.
    pub label: String,
    /// Typed safe-DOM renderer allowlist entry.
    pub renderer: DeclarativeFieldRenderer,
    /// True when table column sorting is enabled for this column.
    pub sortable: bool,
}

/// Non-crashing validation diagnostic recorded when a packaged `view_file` fails validation.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeViewDiagnostic {
    /// Machine-readable error code matching [`crate::PluginError::code`].
    pub code: String,
    /// Optional 1-based line number where the failure occurred.
    pub line: Option<usize>,
    /// Sanitized Sentence-case human-readable diagnostic message.
    pub message: String,
    /// Normalized relative `.nom` view file path inside the plugin package.
    pub path: String,
}

/// Declarative base filter predicate inside `source`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeViewFilterSpec {
    /// Optional Top-Level Block directive scope (entities target only).
    pub block_directive: Option<String>,
    /// True when string comparisons are case-sensitive (default `false`).
    pub case_sensitive: bool,
    /// Target `.nom` field directive name.
    pub field: String,
    /// Field comparison operator.
    pub op: DeclarativeFilterOp,
    /// Single scalar comparison operand (forbidden for `in`, `exists`, and `missing`).
    pub value: Option<DeclarativeFilterValue>,
    /// Scalar membership operands (required for `in`, empty otherwise).
    pub values: Vec<DeclarativeFilterValue>,
}

/// Declarative default sort clause inside `source`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeViewSortSpec {
    /// Optional Top-Level Block directive scope (`by == field` and `target == entities` only).
    pub block_directive: Option<String>,
    /// Sort key discriminator.
    pub by: DeclarativeSortBy,
    /// Sort direction (`asc` or `desc`).
    pub direction: DeclarativeSortDirection,
    /// Direct field directive name when `by == field`.
    pub field: Option<String>,
}

/// Declarative query source specification compiled deterministically into a Step 14 `VaultQuery`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeViewSourceSpec {
    /// Optional Top-Level Block directive filter (`QueryFilter::BlockType`).
    pub block_type: Option<String>,
    /// Optional root entity directive filter (`QueryFilter::EntityType`).
    pub entity_type: Option<String>,
    /// Ordered base field filters combined with logical `AND`.
    pub filters: Vec<DeclarativeViewFilterSpec>,
    /// Optional safe relative vault folder prefix (`QueryFilter::PathPrefix`).
    pub path_prefix: Option<String>,
    /// Ordered default sort clauses (at most `MAX_VIEW_SORTS`).
    pub sorts: Vec<DeclarativeViewSortSpec>,
    /// Query target (`entities` or `blocks`).
    pub target: DeclarativeViewTarget,
}

/// Validated parsed representation of a declarative `NOM Base 1.0.0` `view` entity file.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarativeViewSpec {
    /// Allowlisted declarative actions exposed by this view.
    pub actions: Vec<DeclarativeViewActionSpec>,
    /// Ordered columns or fields projected and rendered by this view.
    pub columns: Vec<DeclarativeViewColumnSpec>,
    /// Optional concise plain-text view description (empty when omitted).
    pub description: String,
    /// Stable 10-character Base62 `NOM Base 1.0.0` Entity ID from `view <entity_id> <modified>`.
    pub entity_id: String,
    /// Grouping field name (required for `board`, forbidden for `table` and `list`).
    pub group_by: Option<String>,
    /// Optional explicit ordered column values for `board` views.
    pub group_order: Vec<String>,
    /// Optional lowercase Shell icon token displayed in the App Shell ribbon.
    pub icon: Option<String>,
    /// Canonical lowercase view identifier unique within the owning plugin.
    pub id: String,
    /// Numeric ribbon display sort order (ascending, then `id`).
    pub order: u32,
    /// Default pagination page size (`1..=200`, default `50`).
    pub page_size: u32,
    /// Declarative query source definition.
    pub source: DeclarativeViewSourceSpec,
    /// Human-readable Sentence-case display title.
    pub title: String,
    /// Declared declarative view specification version (`"0.1.0"`).
    pub view_spec: String,
    /// Layout type (`table`, `list`, or `board`).
    pub view_type: DeclarativeViewType,
}
