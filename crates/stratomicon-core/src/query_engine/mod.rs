// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind, schema-aware generic vault query model, resource-bounded validator,
//! and strictly parameterized `SQLite` query compiler.

mod compiler;
mod model;
mod validate;
mod view_compiler;

pub use self::model::{
    BlockFieldProjection, BlockQueryHit, EntityQueryHit, FieldFilterOp, ProjectedBlockFields,
    QueryComparisonOp, QueryFilter, QueryPagination, QueryResult, QueryResultItem, QuerySort,
    QuerySortBy, QuerySortDirection, QueryTarget, QueryValue, VaultQuery, DEFAULT_QUERY_LIMIT,
    MAX_QUERY_COMPILED_PARAMS, MAX_QUERY_FILTER_DEPTH, MAX_QUERY_IN_VALUES, MAX_QUERY_LIMIT,
    MAX_QUERY_OFFSET, MAX_QUERY_PREDICATES, MAX_QUERY_SELECT_BLOCK_DIRECTIVES,
    MAX_QUERY_SELECT_FIELDS, MAX_QUERY_SORT_TERMS, MAX_QUERY_VALUE_BYTES,
};
pub use self::view_compiler::{compile_declarative_view_query, DeclarativeViewQueryOverrides};

pub(crate) use self::compiler::{compile_query, CompiledSqlQuery};
pub(crate) use self::validate::{validate_query, ValidatedBlockFieldProjection};
