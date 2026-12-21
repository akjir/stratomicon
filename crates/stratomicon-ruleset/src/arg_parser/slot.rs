// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `arg` Sub-Block header decoding, body parsing, contiguity validation, and fixed/rest
//! cross-slot finalization (`STRAT-RULESET-006`, `STRAT-RULESET-009`).

use std::collections::BTreeMap;

use stratomicon_library::nom_base::model::{BlockMember, BlockNode, SourceSpan, MAX_ARGS_PER_STMT};

use crate::arg_parser::constraints::{
    parse_default_constraint, resolve_arg_constraints, validate_rest_bounds,
};
use crate::arg_parser::raw_capture::{
    record_raw_arg_field, RawArgFields, SEEN_ARG_MAX_ARGS, SEEN_ARG_MIN_ARGS, SEEN_ARG_TYPE,
    SEEN_ARG_VALUES,
};
use crate::arg_parser::sink::{push_constraint_error, push_missing_field, ErrorSink};
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::model::{ArgSlotKind, ArgSlotParts, ArgSlotRule, PrimitiveType};

/// Collected `arg` sub-blocks inside one `field` or `any_field` rule.
#[derive(Default)]
pub(super) struct CollectedArgSlots {
    declared_fixed: BTreeMap<u8, SourceSpan>,
    declared_rest: Option<SourceSpan>,
    fixed_slots: BTreeMap<u8, ParsedArgSlot>,
    rest_slot: Option<ParsedArgSlot>,
    seen_any_arg: bool,
}

/// Parsed `<block_id>` header identity of one `arg` Sub-Block (`1..=64` or `rest`).
#[derive(Clone, Copy)]
enum ArgSlotHeader {
    Fixed(u8),
    Rest,
}

/// Parsed `arg` slot with source span for cross-slot compatibility checks.
struct ParsedArgSlot {
    slot: ArgSlotRule,
    span: SourceSpan,
}

/// Collects and validates one child `arg <slot_id> { ... }` Sub-Block inside `field` / `any_field`.
pub(super) fn collect_arg_sub_block(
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
pub(super) fn finalize_arg_slots(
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

/// Parses a fixed `arg` `<block_id>` (`1..=64` without leading zeros).
fn parse_fixed_slot_id(raw: &str) -> Option<u8> {
    let (first, rest) = raw.as_bytes().split_first()?;
    if raw.len() > 2 || !(b'1'..=b'9').contains(first) || !rest.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let parsed = raw.parse::<u8>().ok()?;
    (1..=64).contains(&parsed).then_some(parsed)
}
