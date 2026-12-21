// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `STRAT-RULESET 0.5.0` `field`, `any_field`, and `arg` slot/constraint meta-parser plus
//! shared [`ErrorSink`] and low-level meta-field helpers (`STRAT-RULESET-006`, `STRAT-RULESET-009`).

mod constraints;
mod field_block;
mod raw_capture;
mod sink;
mod slot;

pub(crate) use crate::arg_parser::field_block::{
    parse_named_field_block, parse_wildcard_field_block,
};
pub(crate) use crate::arg_parser::sink::{
    extract_single_bare_word, parse_description_field, push_constraint_error, push_duplicate_field,
    push_meta_arg_error, push_missing_field, push_unknown_field, single_arg_or_field_span,
    ErrorSink,
};
