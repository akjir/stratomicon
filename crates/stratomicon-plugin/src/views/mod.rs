// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Declarative `NOM Base 1.0.0` view model, strict allowlist validation, and `.nom` parser
//! (`STRAT-PLUGIN 0.4.0-draft`).
//!
//! Declarative views define zero-code `table`, `list`, and `board` surfaces compiled directly
//! into typed Step 14 vault queries without JavaScript or WebAssembly execution.

mod parser;
mod types;
mod validate;

pub use self::parser::parse_declarative_view;
pub use self::types::{
    DeclarativeActionKind, DeclarativeFieldRenderer, DeclarativeFieldToken, DeclarativeFilterOp,
    DeclarativeFilterValue, DeclarativeFloat, DeclarativeSortBy, DeclarativeSortDirection,
    DeclarativeTokenKind, DeclarativeViewActionSpec, DeclarativeViewColumnSpec,
    DeclarativeViewDiagnostic, DeclarativeViewFilterSpec, DeclarativeViewSortSpec,
    DeclarativeViewSourceSpec, DeclarativeViewSpec, DeclarativeViewTarget, DeclarativeViewType,
    DEFAULT_VIEW_ORDER, DEFAULT_VIEW_PAGE_SIZE, MAX_VIEW_ACTIONS, MAX_VIEW_COLUMNS, MAX_VIEW_DEPTH,
    MAX_VIEW_DESCRIPTION_SCALARS, MAX_VIEW_FILE_BYTES, MAX_VIEW_FILTERS, MAX_VIEW_FILTER_IN_VALUES,
    MAX_VIEW_GROUP_ORDER, MAX_VIEW_LABEL_SCALARS, MAX_VIEW_PAGE_SIZE, MAX_VIEW_PATH_BYTES,
    MAX_VIEW_SORTS, MAX_VIEW_TITLE_SCALARS, MAX_VIEW_VALUE_BYTES, VIEW_SPEC_VERSION,
};
pub use self::validate::is_builtin_view_field;
