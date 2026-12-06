// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Rule-blind `NOM Base 1.0.0` Layer 1 AST, single-pass parser, and canonical serializer.

pub(crate) mod model;
pub(crate) mod parser;
pub(crate) mod serializer;

pub(crate) use crate::nom_base::model::{
    ArgumentToken, BlockMember, BlockNode, EntityNode, FieldNode, FileNode, NOM_BASE_VERSION,
};
pub use crate::nom_base::model::{NomBaseError, NomBaseErrorCode};
pub(crate) use crate::nom_base::parser::{parse_nom_base, parse_nom_base_str};
pub(crate) use crate::nom_base::serializer::serialize_nom_base;
