// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Rule-blind `NOM Base 1.0.0` Layer 1 AST, single-pass parser, and canonical serializer.

mod lexer;
pub mod model;
pub mod parser;
pub mod serializer;

pub use crate::nom_base::model::{
    is_valid_header_attr_key, is_valid_header_attr_value, parse_header_attr_token, ArgumentToken,
    BlockMember, BlockNode, DeletedBlockRecord, EntityNode, FieldNode, FileNode, NomBaseError,
    NomBaseErrorCode, SourceSpan, MAX_HEADER_ATTRS, MAX_HEADER_ATTR_VALUE_LENGTH, NOM_BASE_VERSION,
};
pub use crate::nom_base::parser::{parse_nom_base, parse_nom_base_str};
pub use crate::nom_base::serializer::{
    format_canonical_entity_fields_block, format_canonical_top_level_block, serialize_nom_base,
    serialize_nom_base_with_indent, validate_nom_base_in_memory,
};
