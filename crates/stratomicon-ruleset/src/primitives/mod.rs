// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass `O(L)` regex-free primitive value parsers, constraint evaluators, and namespace
//! helpers for `STRAT-RULESET 0.5.0` (`STRAT-RULESET-008`, `STRAT-RULESET-009`, `STRAT-RULESET-010`).

mod parsers;
mod validate;

pub(crate) use crate::primitives::parsers::{
    bare_word, is_reserved_directive, is_valid_lowercase_directive, is_valid_namespace,
    is_validly_prefixed_directive, parse_bool, parse_float, parse_int,
};
pub(crate) use crate::primitives::validate::{parse_default_value, validate_slot_argument};
