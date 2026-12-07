// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `STRAT-RULESET 0.5.0` `field`, `any_field`, and `arg` slot/constraint meta-parser plus
//! shared [`ErrorSink`] and low-level meta-field helpers (`STRAT-RULESET-006`, `STRAT-RULESET-009`).

mod constraints;
mod sink;

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::is_valid_directive_name;
use stratomicon_library::nom_base::model::{
    BlockMember, BlockNode, FieldNode, SourceSpan, MAX_ARGS_PER_STMT, MAX_STMTS_PER_BLOCK,
};

use crate::arg_parser::constraints::{
    parse_default_constraint, record_raw_arg_field, resolve_arg_constraints, validate_rest_bounds,
    RawArgFields, SEEN_ARG_MAX_ARGS, SEEN_ARG_MIN_ARGS, SEEN_ARG_TYPE, SEEN_ARG_VALUES,
};
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::model::{
    ArgSlotKind, ArgSlotParts, ArgSlotRule, FieldRule, FieldRuleParts, PrimitiveType,
    WildcardFieldRule, WildcardFieldRuleParts,
};
use crate::primitives::{parse_bool, parse_int};

pub(crate) use crate::arg_parser::sink::{
    bare_arg, extract_single_bare_word, parse_description_field, push_constraint_error,
    push_duplicate_field, push_meta_arg_error, push_missing_field, push_unknown_field,
    single_arg_or_field_span, ErrorSink,
};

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

/// Parsed `<block_id>` header identity of one `arg` Sub-Block (`1..=64` or `rest`).
#[derive(Clone, Copy)]
enum ArgSlotHeader {
    Fixed(u8),
    Rest,
}

/// Collected `arg` sub-blocks inside one `field` or `any_field` rule.
#[derive(Default)]
struct CollectedArgSlots {
    declared_fixed: BTreeMap<u8, SourceSpan>,
    declared_rest: Option<SourceSpan>,
    fixed_slots: BTreeMap<u8, ParsedArgSlot>,
    rest_slot: Option<ParsedArgSlot>,
    seen_any_arg: bool,
}

/// Accumulated direct fields parsed while scanning a named `field` Sub-Block.
#[derive(Default)]
struct NamedFieldState {
    cardinality: Option<(usize, usize)>,
    description: Option<String>,
    name: Option<String>,
    seen_flags: u16,
}

/// Parsed `arg` slot with source span for cross-slot compatibility checks.
struct ParsedArgSlot {
    slot: ArgSlotRule,
    span: SourceSpan,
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

/// Collects and validates one child `arg <slot_id> { ... }` Sub-Block inside `field` / `any_field`.
fn collect_arg_sub_block(
    arg_block: &BlockNode,
    entity_id: &str,
    rule_id: &str,
    collected: &mut CollectedArgSlots,
    sink: &mut ErrorSink,
) {
    if arg_block.directive != "arg" {
        sink.push(CompileError::new(
            CompileErrorCode::UnknownMetaDirective,
            arg_block.location(),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Expected arg sub-block, found `{}`.", arg_block.directive),
        ));
        return;
    }
    collected.seen_any_arg = true;

    let Some(slot_header) = parse_arg_slot_header(arg_block, entity_id, rule_id, collected, sink)
    else {
        return;
    };

    if let Some(parsed) = parse_arg_body(arg_block, slot_header, entity_id, rule_id, sink) {
        match slot_header {
            ArgSlotHeader::Fixed(position) => {
                collected.fixed_slots.insert(position, parsed);
            }
            ArgSlotHeader::Rest => {
                collected.rest_slot = Some(parsed);
            }
        }
    }
}

/// Validates contiguity and cross-slot compatibility rules across all `arg` Sub-Blocks (`STRAT-RULESET-006`).
fn finalize_arg_slots(
    field_span: SourceSpan,
    collected: CollectedArgSlots,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<(Vec<ArgSlotRule>, Option<ArgSlotRule>)> {
    if !collected.seen_any_arg {
        sink.push(CompileError::new(
            CompileErrorCode::MissingArgRule,
            field_span,
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            "Field rule must declare at least one arg sub-block.",
        ));
        return None;
    }

    let mut expected_position: u8 = 1;
    for (position, span) in &collected.declared_fixed {
        if *position != expected_position {
            sink.push(CompileError::new(
                CompileErrorCode::NonContiguousArgSlots,
                *span,
                Some(entity_id.to_owned()),
                Some(rule_id.to_owned()),
                "Fixed arg slots must form a contiguous 1..=k range.",
            ));
            return None;
        }
        expected_position = expected_position.saturating_add(1);
    }

    if collected.fixed_slots.len() != collected.declared_fixed.len()
        || collected.rest_slot.is_some() != collected.declared_rest.is_some()
    {
        return None;
    }
    let fixed_list: Vec<ParsedArgSlot> = collected.fixed_slots.into_values().collect();
    if let Some(rest) = collected.rest_slot {
        finalize_rest_arg_slots(fixed_list, rest, entity_id, rule_id, sink)
    } else {
        finalize_fixed_arg_slots(fixed_list, entity_id, rule_id, sink)
    }
}

/// Validates fixed-only `arg` slot optionality ordering (`arg 1` required, trailing optionals).
fn finalize_fixed_arg_slots(
    fixed_list: Vec<ParsedArgSlot>,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<(Vec<ArgSlotRule>, Option<ArgSlotRule>)> {
    let first = fixed_list.first()?;
    if first.slot.optional() {
        push_constraint_error(
            sink,
            first.span,
            entity_id,
            rule_id,
            "Fixed arg 1 must not declare optional true.",
        );
    }
    let mut seen_optional = false;
    for item in &fixed_list {
        if item.slot.optional() {
            seen_optional = true;
        } else if seen_optional {
            push_constraint_error(
                sink,
                item.span,
                entity_id,
                rule_id,
                "Required fixed arg slot must not follow an optional fixed arg slot.",
            );
        }
    }
    let fixed_rules = fixed_list.into_iter().map(|item| item.slot).collect();
    Some((fixed_rules, None))
}

/// Validates combined fixed plus `arg rest` arity limits and non-optional fixed slot constraints.
fn finalize_rest_arg_slots(
    fixed_list: Vec<ParsedArgSlot>,
    rest: ParsedArgSlot,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<(Vec<ArgSlotRule>, Option<ArgSlotRule>)> {
    let ArgSlotKind::Rest { max_args, min_args } = rest.slot.kind() else {
        return None;
    };
    if fixed_list.len().saturating_add(max_args) > MAX_ARGS_PER_STMT {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            rest.span,
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            "Combined fixed and rest max_args exceeds MAX_ARGS_PER_STMT (64).",
        ));
        return None;
    }
    for fixed in &fixed_list {
        if fixed.slot.optional() {
            push_constraint_error(
                sink,
                fixed.span,
                entity_id,
                rule_id,
                "Fixed arg slots must not be optional when arg rest is present.",
            );
        }
    }
    if fixed_list.is_empty() && min_args < 1 {
        push_constraint_error(
            sink,
            rest.span,
            entity_id,
            rule_id,
            "Field with only arg rest must declare min_args >= 1.",
        );
    }
    let fixed_rules = fixed_list.into_iter().map(|item| item.slot).collect();
    Some((fixed_rules, Some(rest.slot)))
}

/// Marks `flag` inside `seen_flags`, returning `true` when it was not already set.
fn mark_seen_flag(seen_flags: &mut u16, flag: u16) -> bool {
    if (*seen_flags & flag) != 0 {
        return false;
    }
    *seen_flags |= flag;
    true
}

/// Parses and validates the body of an `arg` Sub-Block (`depth == 4`, `STRAT-RULESET-006`, `STRAT-RULESET-009`).
fn parse_arg_body(
    arg_block: &BlockNode,
    slot_header: ArgSlotHeader,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<ParsedArgSlot> {
    let mut raw = RawArgFields::default();
    for member in &arg_block.children {
        if sink.is_full() {
            break;
        }
        match member {
            BlockMember::SubBlock(deep) => sink.push(CompileError::new(
                CompileErrorCode::LimitExceeded,
                deep.location(),
                Some(entity_id.to_owned()),
                Some(rule_id.to_owned()),
                "Ruleset exceeds MAX_RULE_FILE_DEPTH (4).",
            )),
            BlockMember::Field(field) => {
                record_raw_arg_field(field, entity_id, rule_id, &mut raw, sink);
            }
        }
    }

    let Some(primitive_type) = raw.primitive_type else {
        if !raw.has_seen(SEEN_ARG_TYPE) {
            push_missing_field(sink, arg_block.location(), entity_id, Some(rule_id), "type");
        }
        return None;
    };

    let is_rest = matches!(slot_header, ArgSlotHeader::Rest);
    let resolved = resolve_arg_constraints(&raw, is_rest, primitive_type, entity_id, rule_id, sink);

    if primitive_type == PrimitiveType::Enum && !raw.has_seen(SEEN_ARG_VALUES) {
        push_missing_field(
            sink,
            arg_block.location(),
            entity_id,
            Some(rule_id),
            "values",
        );
    }

    let kind = match slot_header {
        ArgSlotHeader::Fixed(position) => ArgSlotKind::Fixed(position),
        ArgSlotHeader::Rest => {
            if !raw.has_seen(SEEN_ARG_MIN_ARGS) {
                push_missing_field(
                    sink,
                    arg_block.location(),
                    entity_id,
                    Some(rule_id),
                    "min_args",
                );
            }
            if !raw.has_seen(SEEN_ARG_MAX_ARGS) {
                push_missing_field(
                    sink,
                    arg_block.location(),
                    entity_id,
                    Some(rule_id),
                    "max_args",
                );
            }
            validate_rest_bounds(
                resolved.min_args,
                resolved.max_args,
                raw.min_args_field,
                raw.max_args_field,
                entity_id,
                rule_id,
                sink,
            )?
        }
    };

    let default_value = if resolved.has_default
        && !sink.is_full()
        && !(primitive_type == PrimitiveType::Enum && resolved.enum_values.is_empty())
    {
        raw.default_field.and_then(|field| {
            parse_default_constraint(
                field,
                is_rest,
                primitive_type,
                &resolved,
                entity_id,
                rule_id,
                sink,
            )
        })
    } else {
        None
    };

    Some(ParsedArgSlot {
        slot: ArgSlotRule::from_parts(ArgSlotParts {
            default_value,
            description: raw.description,
            enum_values: resolved.enum_values,
            float_range: resolved.float_range,
            int_range: resolved.int_range,
            kind,
            length_range: resolved.length_range,
            optional: resolved.optional,
            primitive_type,
        }),
        span: arg_block.location(),
    })
}

/// Parses and deduplicates the `<block_id>` header of an `arg` Sub-Block (`1..=64` or `rest`).
fn parse_arg_slot_header(
    arg_block: &BlockNode,
    entity_id: &str,
    rule_id: &str,
    collected: &mut CollectedArgSlots,
    sink: &mut ErrorSink,
) -> Option<ArgSlotHeader> {
    if arg_block.id == "rest" {
        if collected.declared_rest.is_some() {
            sink.push(CompileError::new(
                CompileErrorCode::InvalidArgSlot,
                arg_block.location(),
                Some(entity_id.to_owned()),
                Some(rule_id.to_owned()),
                "Duplicate arg rest slot.",
            ));
            return None;
        }
        collected.declared_rest = Some(arg_block.location());
        return Some(ArgSlotHeader::Rest);
    }
    let Some(position) = parse_fixed_slot_id(&arg_block.id) else {
        sink.push(CompileError::new(
            CompileErrorCode::InvalidArgSlot,
            arg_block.location(),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Invalid arg slot `{}`.", arg_block.id),
        ));
        return None;
    };
    if collected.declared_fixed.contains_key(&position) {
        sink.push(CompileError::new(
            CompileErrorCode::InvalidArgSlot,
            arg_block.location(),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Duplicate fixed arg slot {position}."),
        ));
        return None;
    }
    collected
        .declared_fixed
        .insert(position, arg_block.location());
    Some(ArgSlotHeader::Fixed(position))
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
        bare_arg(min_token).and_then(parse_int),
        bare_arg(max_token).and_then(parse_int),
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

/// Parses a fixed `arg` `<block_id>` (`1..=64` without leading zeros).
fn parse_fixed_slot_id(raw: &str) -> Option<u8> {
    let (first, rest) = raw.as_bytes().split_first()?;
    if raw.len() > 2 || !(b'1'..=b'9').contains(first) || !rest.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let parsed = raw.parse::<u8>().ok()?;
    (1..=64).contains(&parsed).then_some(parsed)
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
