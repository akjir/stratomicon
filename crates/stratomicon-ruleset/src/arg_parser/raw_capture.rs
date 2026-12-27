// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Read-only `arg` Sub-Block pre-scan and singleton field bitflags supporting single-pass
//! source-order validation (`STRAT-RULESET-006`, `STRAT-RULESET-009`, `STRAT-RULESET-011`).

use std::collections::BTreeSet;

use stratomicon_library::nom_base::model::{BlockMember, FieldNode};

use crate::arg_parser::sink::extract_single_bare_word;
use crate::model::{
    FloatRange, IntRange, LengthRange, PrimitiveType, MAX_ENUM_VALUES, MAX_IDENT_LENGTH_BYTES,
    MAX_STRING_LENGTH_SCALARS, MAX_URL_BYTES,
};
use crate::primitives::{bare_word, parse_float, parse_int};

/// Bitflag indicating `default` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_DEFAULT: u16 = 1 << 0;

/// Bitflag indicating `description` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_DESCRIPTION: u16 = 1 << 1;

/// Bitflag indicating `length` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_LENGTH: u16 = 1 << 2;

/// Bitflag indicating `max_args` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_MAX_ARGS: u16 = 1 << 3;

/// Bitflag indicating `min_args` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_MIN_ARGS: u16 = 1 << 4;

/// Bitflag indicating `optional` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_OPTIONAL: u16 = 1 << 5;

/// Bitflag indicating `range` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_RANGE: u16 = 1 << 6;

/// Bitflag indicating `type` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_TYPE: u16 = 1 << 7;

/// Bitflag indicating `values` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_VALUES: u16 = 1 << 8;

/// Total distinct singleton `SEEN_ARG_*` bitflags tracked in `u16`.
const SEEN_ARG_FLAG_COUNT: u32 = 9;

const _: () = assert!(SEEN_ARG_FLAG_COUNT <= u16::BITS);

/// Singleton field bitmask tracking seen directives during single-pass `arg` Sub-Block parsing.
#[derive(Default)]
pub(super) struct ArgSeenFlags {
    seen_flags: u16,
}

impl ArgSeenFlags {
    /// Returns true when the given `SEEN_ARG_*` singleton bitflag was already recorded.
    #[must_use]
    pub(super) const fn has_seen(&self, flag: u16) -> bool {
        (self.seen_flags & flag) != 0
    }

    /// Marks `flag` as seen and returns `true` when it was not previously set.
    pub(super) fn mark_seen(&mut self, flag: u16) -> bool {
        if (self.seen_flags & flag) != 0 {
            return false;
        }
        self.seen_flags |= flag;
        true
    }
}

/// Forward-referenced `arg` metadata resolved silently before single-pass source-order validation.
#[derive(Default)]
pub(super) struct PreScannedArgFields<'a> {
    /// Borrowed valid `values` tokens when `primitive_type == Some(Enum)` and `default` is present.
    pub(super) enum_values: Option<Vec<&'a str>>,
    /// Pre-parsed valid `float` range when `primitive_type == Some(Float)` and `default` is present.
    pub(super) float_range: Option<FloatRange>,
    /// Pre-parsed valid `int` range when `primitive_type == Some(Int)` and `default` is present.
    pub(super) int_range: Option<IntRange>,
    /// Pre-parsed valid `length` range when `primitive_type` supports `length` and `default` is present.
    pub(super) length_range: Option<LengthRange>,
    /// Resolved primitive slot type from the first declared `type` field, if valid.
    pub(super) primitive_type: Option<PrimitiveType>,
}

/// Returns `(lower_bound, upper_ceiling)` for primitive types that allow `length`, or `None`.
#[must_use]
pub(super) const fn length_bounds_for_type(primitive_type: PrimitiveType) -> Option<(i64, usize)> {
    match primitive_type {
        PrimitiveType::String => Some((0, MAX_STRING_LENGTH_SCALARS)),
        PrimitiveType::Ident => Some((1, MAX_IDENT_LENGTH_BYTES)),
        PrimitiveType::Url => Some((1, MAX_URL_BYTES)),
        _ => None,
    }
}

/// Silently resolves the first `type` and any active value constraint needed to validate `default`
/// inline during the single source-order pass over `arg` Sub-Block children.
#[must_use]
pub(super) fn prescan_arg_fields<'a>(
    children: &'a [BlockMember],
    is_rest: bool,
) -> PreScannedArgFields<'a> {
    let mut first_type: Option<&'a FieldNode> = None;
    let mut first_range: Option<&'a FieldNode> = None;
    let mut first_length: Option<&'a FieldNode> = None;
    let mut first_values: Option<&'a FieldNode> = None;
    let mut has_default = false;

    for member in children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        match field.name.as_str() {
            "type" if first_type.is_none() => first_type = Some(field),
            "range" if first_range.is_none() => first_range = Some(field),
            "length" if first_length.is_none() => first_length = Some(field),
            "values" if first_values.is_none() => first_values = Some(field),
            "default" => has_default = true,
            _ => {}
        }
    }

    let primitive_type = first_type
        .and_then(extract_single_bare_word)
        .and_then(PrimitiveType::from_token);
    let mut prescanned = PreScannedArgFields {
        primitive_type,
        ..PreScannedArgFields::default()
    };
    if !has_default || is_rest {
        return prescanned;
    }

    let Some(slot_type) = primitive_type else {
        return prescanned;
    };
    match slot_type {
        PrimitiveType::Int => {
            prescanned.int_range = first_range.and_then(prescan_int_range);
        }
        PrimitiveType::Float => {
            prescanned.float_range = first_range.and_then(prescan_float_range);
        }
        PrimitiveType::String | PrimitiveType::Ident | PrimitiveType::Url => {
            prescanned.length_range =
                first_length.and_then(|field| prescan_length_range(field, slot_type));
        }
        PrimitiveType::Enum => {
            prescanned.enum_values = first_values.and_then(prescan_enum_values);
        }
        _ => {}
    }
    prescanned
}

/// Silently validates `values <v1> [<v2> ...]` into borrowed tokens for `default` membership checks.
fn prescan_enum_values(field: &FieldNode) -> Option<Vec<&str>> {
    if field.arguments.is_empty() || field.arguments.len() > MAX_ENUM_VALUES {
        return None;
    }
    let mut seen = BTreeSet::new();
    let mut values = Vec::with_capacity(field.arguments.len());
    for token in &field.arguments {
        let raw = bare_word(token)?;
        if !seen.insert(raw) {
            return None;
        }
        values.push(raw);
    }
    Some(values)
}

/// Silently parses valid `float` `range <min> <max>` bounds for inline `default` validation.
fn prescan_float_range(field: &FieldNode) -> Option<FloatRange> {
    let [min_token, max_token] = field.arguments.as_slice() else {
        return None;
    };
    let min = bare_word(min_token).and_then(parse_float)?;
    let max = bare_word(max_token).and_then(parse_float)?;
    (min <= max).then_some(FloatRange { max, min })
}

/// Silently parses valid `int` `range <min> <max>` bounds for inline `default` validation.
fn prescan_int_range(field: &FieldNode) -> Option<IntRange> {
    let [min_token, max_token] = field.arguments.as_slice() else {
        return None;
    };
    let min = bare_word(min_token).and_then(parse_int)?;
    let max = bare_word(max_token).and_then(parse_int)?;
    (min <= max).then_some(IntRange { max, min })
}

/// Silently parses valid `length <min> <max>` bounds for inline `default` validation.
fn prescan_length_range(field: &FieldNode, primitive_type: PrimitiveType) -> Option<LengthRange> {
    let (lower_bound, upper_ceiling) = length_bounds_for_type(primitive_type)?;
    let [min_token, max_token] = field.arguments.as_slice() else {
        return None;
    };
    let min_value = bare_word(min_token).and_then(parse_int)?;
    let max_value = bare_word(max_token).and_then(parse_int)?;
    if max_value > i64::try_from(upper_ceiling).unwrap_or(i64::MAX)
        || min_value < lower_bound
        || max_value < lower_bound
        || min_value > max_value
    {
        return None;
    }
    let min = usize::try_from(min_value).ok()?;
    let max = usize::try_from(max_value).ok()?;
    Some(LengthRange { max, min })
}
