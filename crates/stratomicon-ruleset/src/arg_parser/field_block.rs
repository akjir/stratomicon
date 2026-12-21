// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Named `field` and wildcard `any_field` Sub-Block meta-parsers (`STRAT-RULESET-006`).

use std::collections::BTreeSet;

use stratomicon_library::is_valid_directive_name;
use stratomicon_library::nom_base::model::{
    BlockMember, BlockNode, FieldNode, MAX_STMTS_PER_BLOCK,
};

use crate::arg_parser::sink::{
    extract_single_bare_word, parse_description_field, push_constraint_error, push_duplicate_field,
    push_meta_arg_error, push_missing_field, push_unknown_field, single_arg_or_field_span,
    ErrorSink,
};
use crate::arg_parser::slot::{collect_arg_sub_block, finalize_arg_slots, CollectedArgSlots};
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::model::{FieldRule, FieldRuleParts, WildcardFieldRule, WildcardFieldRuleParts};
use crate::primitives::{bare_word, parse_bool, parse_int};

/// Bitflag indicating `cardinality` was encountered inside a `field` or `any_field` Sub-Block.
const SEEN_FIELD_CARDINALITY: u16 = 1 << 0;

/// Bitflag indicating `description` was encountered inside a `field` or `any_field` Sub-Block.
const SEEN_FIELD_DESCRIPTION: u16 = 1 << 1;

/// Total distinct singleton `SEEN_FIELD_*` bitflags tracked in `u16`.
const SEEN_FIELD_FLAG_COUNT: u32 = 4;

/// Bitflag indicating `name` was encountered inside a `field` Sub-Block.
const SEEN_FIELD_NAME: u16 = 1 << 2;

/// Bitflag indicating `unique_keys` was encountered inside an `any_field` Sub-Block.
const SEEN_FIELD_UNIQUE_KEYS: u16 = 1 << 3;

const _: () = assert!(SEEN_FIELD_FLAG_COUNT <= u16::BITS);

/// Accumulated direct fields parsed while scanning a named `field` Sub-Block.
#[derive(Default)]
struct NamedFieldState {
    cardinality: Option<(usize, usize)>,
    description: Option<String>,
    name: Option<String>,
    seen_flags: u16,
}

/// Accumulated direct fields parsed while scanning a wildcard `any_field` Sub-Block.
#[derive(Default)]
struct WildcardFieldState {
    cardinality: Option<(usize, usize)>,
    description: Option<String>,
    seen_flags: u16,
    unique_keys: bool,
}

/// Parses and validates a named `field <id> { ... }` Sub-Block (`STRAT-RULESET-006`).
pub(crate) fn parse_named_field_block<'a>(
    sub_block: &'a BlockNode,
    entity_id: &str,
    rule_id: &str,
    seen_names: &mut BTreeSet<&'a str>,
    sink: &mut ErrorSink,
) -> Option<FieldRule> {
    let mut state = NamedFieldState::default();
    let mut collected = CollectedArgSlots::default();

    for member in &sub_block.children {
        if sink.is_full() {
            break;
        }
        match member {
            BlockMember::Field(field) => {
                parse_named_field_directive(
                    field, entity_id, rule_id, &mut state, seen_names, sink,
                );
            }
            BlockMember::SubBlock(arg_block) => {
                collect_arg_sub_block(arg_block, entity_id, rule_id, &mut collected, sink);
            }
        }
    }

    if (state.seen_flags & SEEN_FIELD_NAME) == 0 {
        push_missing_field(sink, sub_block.location(), entity_id, Some(rule_id), "name");
    }
    if (state.seen_flags & SEEN_FIELD_CARDINALITY) == 0 {
        push_missing_field(
            sink,
            sub_block.location(),
            entity_id,
            Some(rule_id),
            "cardinality",
        );
    }
    let (fixed_args, rest_arg) =
        finalize_arg_slots(sub_block.location(), collected, entity_id, rule_id, sink)?;

    let (Some(name), Some((min_occurrences, max_occurrences))) = (state.name, state.cardinality)
    else {
        return None;
    };
    Some(FieldRule::from_parts(FieldRuleParts {
        description: state.description,
        fixed_args,
        max_occurrences,
        min_occurrences,
        name,
        rest_arg,
    }))
}

/// Parses and validates a wildcard `any_field <id> { ... }` Sub-Block (`STRAT-RULESET-006`).
pub(crate) fn parse_wildcard_field_block(
    sub_block: &BlockNode,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<WildcardFieldRule> {
    let mut state = WildcardFieldState::default();
    let mut collected = CollectedArgSlots::default();

    for member in &sub_block.children {
        if sink.is_full() {
            break;
        }
        match member {
            BlockMember::Field(field) => {
                parse_wildcard_field_directive(field, entity_id, rule_id, &mut state, sink);
            }
            BlockMember::SubBlock(arg_block) => {
                collect_arg_sub_block(arg_block, entity_id, rule_id, &mut collected, sink);
            }
        }
    }

    if (state.seen_flags & SEEN_FIELD_CARDINALITY) == 0 {
        push_missing_field(
            sink,
            sub_block.location(),
            entity_id,
            Some(rule_id),
            "cardinality",
        );
    }
    let (fixed_args, rest_arg) =
        finalize_arg_slots(sub_block.location(), collected, entity_id, rule_id, sink)?;

    let (min_occurrences, max_occurrences) = state.cardinality?;
    Some(WildcardFieldRule::from_parts(WildcardFieldRuleParts {
        description: state.description,
        fixed_args,
        max_occurrences,
        min_occurrences,
        rest_arg,
        unique_keys: state.unique_keys,
    }))
}

/// Marks `flag` inside `seen_flags`, returning `true` when it was not already set.
fn mark_seen_flag(seen_flags: &mut u16, flag: u16) -> bool {
    if (*seen_flags & flag) != 0 {
        return false;
    }
    *seen_flags |= flag;
    true
}

/// Parses `cardinality <min> <max>` inside `field` or `any_field`.
fn parse_cardinality_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<(usize, usize)> {
    let [min_token, max_token] = field.arguments.as_slice() else {
        push_meta_arg_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Field cardinality requires exactly two bare integer bounds.",
        );
        return None;
    };
    let (Some(min_value), Some(max_value)) = (
        bare_word(min_token).and_then(parse_int),
        bare_word(max_token).and_then(parse_int),
    ) else {
        push_meta_arg_error(
            sink,
            field.argument_location(0),
            entity_id,
            rule_id,
            "Field cardinality bounds must be valid bare integers.",
        );
        return None;
    };
    if max_value > i64::try_from(MAX_STMTS_PER_BLOCK).unwrap_or(2_048) {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.argument_location(1),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            "Field cardinality maximum exceeds MAX_STMTS_PER_BLOCK (2048).",
        ));
        return None;
    }
    if min_value < 0 || max_value < 1 || min_value > max_value {
        push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Field cardinality must satisfy 0 <= min <= max and max >= 1.",
        );
        return None;
    }
    let (Ok(min), Ok(max)) = (usize::try_from(min_value), usize::try_from(max_value)) else {
        return None;
    };
    Some((min, max))
}

/// Validates a named `field`'s `name <field_name>` directive and detects duplicate sibling names.
fn parse_field_name_value<'a>(
    field: &'a FieldNode,
    entity_id: &str,
    rule_id: &str,
    seen_names: &mut BTreeSet<&'a str>,
    sink: &mut ErrorSink,
) -> Option<String> {
    let Some(raw) = extract_single_bare_word(field).filter(|value| is_valid_directive_name(value))
    else {
        push_meta_arg_error(
            sink,
            single_arg_or_field_span(field),
            entity_id,
            rule_id,
            "Field name must be a valid NOM directive name.",
        );
        return None;
    };
    if seen_names.insert(raw) {
        Some(raw.to_owned())
    } else {
        sink.push(CompileError::new(
            CompileErrorCode::DuplicateFieldRule,
            field.argument_location(0),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Duplicate field rule for `{raw}`."),
        ));
        None
    }
}

/// Dispatches one direct meta-field inside a named `field` Sub-Block.
fn parse_named_field_directive<'a>(
    field: &'a FieldNode,
    entity_id: &str,
    rule_id: &str,
    state: &mut NamedFieldState,
    seen_names: &mut BTreeSet<&'a str>,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "name" => {
            if !mark_seen_flag(&mut state.seen_flags, SEEN_FIELD_NAME) {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            state.name = parse_field_name_value(field, entity_id, rule_id, seen_names, sink);
        }
        "cardinality" => {
            if !mark_seen_flag(&mut state.seen_flags, SEEN_FIELD_CARDINALITY) {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            state.cardinality = parse_cardinality_field(field, entity_id, rule_id, sink);
        }
        "description" => {
            if !mark_seen_flag(&mut state.seen_flags, SEEN_FIELD_DESCRIPTION) {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            state.description = parse_description_field(field, entity_id, Some(rule_id), sink);
        }
        _ => push_unknown_field(sink, field, entity_id, Some(rule_id)),
    }
}

/// Dispatches one direct meta-field inside a wildcard `any_field` Sub-Block.
fn parse_wildcard_field_directive(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    state: &mut WildcardFieldState,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "cardinality" => {
            if !mark_seen_flag(&mut state.seen_flags, SEEN_FIELD_CARDINALITY) {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            state.cardinality = parse_cardinality_field(field, entity_id, rule_id, sink);
        }
        "unique_keys" => {
            if !mark_seen_flag(&mut state.seen_flags, SEEN_FIELD_UNIQUE_KEYS) {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            match extract_single_bare_word(field).and_then(parse_bool) {
                Some(flag) => state.unique_keys = flag,
                None => push_meta_arg_error(
                    sink,
                    single_arg_or_field_span(field),
                    entity_id,
                    rule_id,
                    "Field unique_keys must be bare true or false.",
                ),
            }
        }
        "description" => {
            if !mark_seen_flag(&mut state.seen_flags, SEEN_FIELD_DESCRIPTION) {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            state.description = parse_description_field(field, entity_id, Some(rule_id), sink);
        }
        _ => push_unknown_field(sink, field, entity_id, Some(rule_id)),
    }
}
