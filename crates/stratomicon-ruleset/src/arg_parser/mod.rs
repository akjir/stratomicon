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
    RawArgFields,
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

/// Collected `arg` sub-blocks inside one `field` or `any_field` rule.
#[derive(Default)]
struct CollectedArgSlots {
    declared_fixed: BTreeMap<u8, SourceSpan>,
    declared_rest: Option<SourceSpan>,
    fixed_slots: BTreeMap<u8, ParsedArgSlot>,
    rest_slot: Option<ParsedArgSlot>,
    seen_any_arg: bool,
}

/// Parsed `arg` slot with source span for cross-slot compatibility checks.
struct ParsedArgSlot {
    slot: ArgSlotRule,
    span: SourceSpan,
}

/// Parses and validates a named `field <id> { ... }` Sub-Block (`STRAT-RULESET-006`).
pub(crate) fn parse_named_field_block(
    sub: &BlockNode,
    entity_id: &str,
    rule_id: &str,
    seen_names: &mut BTreeSet<String>,
    sink: &mut ErrorSink,
) -> Option<FieldRule> {
    let mut seen = BTreeSet::new();
    let mut name: Option<String> = None;
    let mut cardinality: Option<(usize, usize)> = None;
    let mut description: Option<String> = None;
    let mut collected = CollectedArgSlots::default();

    for member in &sub.children {
        if sink.is_full() {
            break;
        }
        match member {
            BlockMember::Field(field) => match field.name.as_str() {
                "name" => {
                    if !seen.insert("name") {
                        push_duplicate_field(sink, field, entity_id, Some(rule_id));
                        continue;
                    }
                    name = parse_field_name_value(field, entity_id, rule_id, seen_names, sink);
                }
                "cardinality" => {
                    if !seen.insert("cardinality") {
                        push_duplicate_field(sink, field, entity_id, Some(rule_id));
                        continue;
                    }
                    cardinality = parse_cardinality_field(field, entity_id, rule_id, sink);
                }
                "description" => {
                    if !seen.insert("description") {
                        push_duplicate_field(sink, field, entity_id, Some(rule_id));
                        continue;
                    }
                    description = parse_description_field(field, entity_id, Some(rule_id), sink);
                }
                _ => push_unknown_field(sink, field, entity_id, Some(rule_id)),
            },
            BlockMember::SubBlock(arg_block) => {
                collect_arg_sub_block(arg_block, entity_id, rule_id, &mut collected, sink);
            }
        }
    }

    if !seen.contains("name") {
        push_missing_field(sink, sub.location(), entity_id, Some(rule_id), "name");
    }
    if !seen.contains("cardinality") {
        push_missing_field(
            sink,
            sub.location(),
            entity_id,
            Some(rule_id),
            "cardinality",
        );
    }
    let (fixed_args, rest_arg) =
        finalize_arg_slots(sub.location(), collected, entity_id, rule_id, sink)?;

    let (Some(name), Some((min_occurrences, max_occurrences))) = (name, cardinality) else {
        return None;
    };
    Some(FieldRule::from_parts(FieldRuleParts {
        description,
        fixed_args,
        max_occurrences,
        min_occurrences,
        name,
        rest_arg,
    }))
}

/// Parses and validates a wildcard `any_field <id> { ... }` Sub-Block (`STRAT-RULESET-006`).
pub(crate) fn parse_wildcard_field_block(
    sub: &BlockNode,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<WildcardFieldRule> {
    let mut seen = BTreeSet::new();
    let mut cardinality: Option<(usize, usize)> = None;
    let mut unique_keys = false;
    let mut description: Option<String> = None;
    let mut collected = CollectedArgSlots::default();

    for member in &sub.children {
        if sink.is_full() {
            break;
        }
        match member {
            BlockMember::Field(field) => match field.name.as_str() {
                "cardinality" => {
                    if !seen.insert("cardinality") {
                        push_duplicate_field(sink, field, entity_id, Some(rule_id));
                        continue;
                    }
                    cardinality = parse_cardinality_field(field, entity_id, rule_id, sink);
                }
                "unique_keys" => {
                    if !seen.insert("unique_keys") {
                        push_duplicate_field(sink, field, entity_id, Some(rule_id));
                        continue;
                    }
                    match extract_single_bare_word(field).and_then(parse_bool) {
                        Some(flag) => unique_keys = flag,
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
                    if !seen.insert("description") {
                        push_duplicate_field(sink, field, entity_id, Some(rule_id));
                        continue;
                    }
                    description = parse_description_field(field, entity_id, Some(rule_id), sink);
                }
                _ => push_unknown_field(sink, field, entity_id, Some(rule_id)),
            },
            BlockMember::SubBlock(arg_block) => {
                collect_arg_sub_block(arg_block, entity_id, rule_id, &mut collected, sink);
            }
        }
    }

    if !seen.contains("cardinality") {
        push_missing_field(
            sink,
            sub.location(),
            entity_id,
            Some(rule_id),
            "cardinality",
        );
    }
    let (fixed_args, rest_arg) =
        finalize_arg_slots(sub.location(), collected, entity_id, rule_id, sink)?;

    let (min_occurrences, max_occurrences) = cardinality?;
    Some(WildcardFieldRule::from_parts(WildcardFieldRuleParts {
        description,
        fixed_args,
        max_occurrences,
        min_occurrences,
        rest_arg,
        unique_keys,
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

    let slot_header = if arg_block.id == "rest" {
        if collected.declared_rest.is_some() {
            sink.push(CompileError::new(
                CompileErrorCode::InvalidArgSlot,
                arg_block.location(),
                Some(entity_id.to_owned()),
                Some(rule_id.to_owned()),
                "Duplicate arg rest slot.",
            ));
            return;
        }
        collected.declared_rest = Some(arg_block.location());
        None
    } else if let Some(position) = parse_fixed_slot_id(&arg_block.id) {
        if collected.declared_fixed.contains_key(&position) {
            sink.push(CompileError::new(
                CompileErrorCode::InvalidArgSlot,
                arg_block.location(),
                Some(entity_id.to_owned()),
                Some(rule_id.to_owned()),
                format!("Duplicate fixed arg slot {position}."),
            ));
            return;
        }
        collected
            .declared_fixed
            .insert(position, arg_block.location());
        Some(position)
    } else {
        sink.push(CompileError::new(
            CompileErrorCode::InvalidArgSlot,
            arg_block.location(),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Invalid arg slot `{}`.", arg_block.id),
        ));
        return;
    };

    if let Some(parsed) = parse_arg_body(arg_block, slot_header, entity_id, rule_id, sink) {
        match slot_header {
            Some(position) => {
                collected.fixed_slots.insert(position, parsed);
            }
            None => {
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
    let rest_slot = collected.rest_slot;

    if let Some(rest) = rest_slot {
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
        return Some((fixed_rules, Some(rest.slot)));
    }

    if fixed_list.is_empty() {
        return None;
    }
    if fixed_list[0].slot.optional() {
        push_constraint_error(
            sink,
            fixed_list[0].span,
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

/// Parses and validates the body of an `arg` Sub-Block (`depth == 4`, `STRAT-RULESET-006`, `STRAT-RULESET-009`).
fn parse_arg_body(
    arg_block: &BlockNode,
    fixed_position: Option<u8>,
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
        if !raw.seen.contains("type") {
            push_missing_field(sink, arg_block.location(), entity_id, Some(rule_id), "type");
        }
        return None;
    };

    let is_rest = fixed_position.is_none();
    let resolved = resolve_arg_constraints(&raw, is_rest, primitive_type, entity_id, rule_id, sink);

    if primitive_type == PrimitiveType::Enum && !raw.seen.contains("values") {
        push_missing_field(
            sink,
            arg_block.location(),
            entity_id,
            Some(rule_id),
            "values",
        );
    }

    let kind = if let Some(position) = fixed_position {
        ArgSlotKind::Fixed(position)
    } else {
        if !raw.seen.contains("min_args") {
            push_missing_field(
                sink,
                arg_block.location(),
                entity_id,
                Some(rule_id),
                "min_args",
            );
        }
        if !raw.seen.contains("max_args") {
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

/// Parses `cardinality <min> <max>` inside `field` or `any_field`.
fn parse_cardinality_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<(usize, usize)> {
    if field.arguments.len() != 2 {
        push_meta_arg_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Field cardinality requires exactly two bare integer bounds.",
        );
        return None;
    }
    let (Some(min_val), Some(max_val)) = (
        bare_arg(&field.arguments[0]).and_then(parse_int),
        bare_arg(&field.arguments[1]).and_then(parse_int),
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
    if max_val > i64::try_from(MAX_STMTS_PER_BLOCK).unwrap_or(2_048) {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.argument_location(1),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            "Field cardinality maximum exceeds MAX_STMTS_PER_BLOCK (2048).",
        ));
        return None;
    }
    if min_val < 0 || max_val < 1 || min_val > max_val {
        push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Field cardinality must satisfy 0 <= min <= max and max >= 1.",
        );
        return None;
    }
    let (Ok(min), Ok(max)) = (usize::try_from(min_val), usize::try_from(max_val)) else {
        return None;
    };
    Some((min, max))
}

/// Validates a named `field`'s `name <field_name>` directive and detects duplicate sibling names.
fn parse_field_name_value(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    seen_names: &mut BTreeSet<String>,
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
    if seen_names.insert(raw.to_owned()) {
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
    let bytes = raw.as_bytes();
    if bytes.is_empty() || bytes.len() > 2 || !(b'1'..=b'9').contains(&bytes[0]) {
        return None;
    }
    if !bytes[1..].iter().all(u8::is_ascii_digit) {
        return None;
    }
    let parsed = raw.parse::<u8>().ok()?;
    (1..=64).contains(&parsed).then_some(parsed)
}
