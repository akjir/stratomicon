// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `arg` Sub-Block header decoding, body parsing, contiguity validation, and fixed/rest
//! cross-slot finalization (`STRAT-RULESET-006`, `STRAT-RULESET-009`).

use std::collections::BTreeMap;

use stratomicon_library::nom_base::model::{BlockMember, BlockNode, SourceSpan, MAX_ARGS_PER_STMT};

use crate::arg_parser::constraints::{
    build_rest_slot_kind, parse_arg_field, ArgFieldContext, ResolvedArgConstraints,
};
use crate::arg_parser::raw_capture::{
    prescan_arg_fields, ArgSeenFlags, SEEN_ARG_MAX_ARGS, SEEN_ARG_MIN_ARGS, SEEN_ARG_TYPE,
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

/// Validates fixed-only `arg` slot optionality ordering (trailing optional suffix).
fn finalize_fixed_arg_slots(
    fixed_list: Vec<ParsedArgSlot>,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<(Vec<ArgSlotRule>, Option<ArgSlotRule>)> {
    if fixed_list.is_empty() {
        return None;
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

/// Parses and validates the body of an `arg` Sub-Block in single-pass source order (`depth == 4`).
fn parse_arg_body(
    arg_block: &BlockNode,
    slot_header: ArgSlotHeader,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<ParsedArgSlot> {
    let is_rest = matches!(slot_header, ArgSlotHeader::Rest);
    let is_fixed_first = matches!(slot_header, ArgSlotHeader::Fixed(1));
    let prescanned = prescan_arg_fields(&arg_block.children, is_rest);
    let field_context = ArgFieldContext {
        entity_id,
        is_fixed_first,
        is_rest,
        rule_id,
    };
    let mut seen = ArgSeenFlags::default();
    let mut resolved = ResolvedArgConstraints::default();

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
                parse_arg_field(
                    field,
                    field_context,
                    &prescanned,
                    &mut seen,
                    &mut resolved,
                    sink,
                );
            }
        }
    }

    if sink.is_full() {
        return None;
    }

    let Some(primitive_type) = prescanned.primitive_type else {
        if !seen.has_seen(SEEN_ARG_TYPE) {
            push_missing_field(sink, arg_block.location(), entity_id, Some(rule_id), "type");
        }
        if is_rest {
            push_missing_rest_bounds(arg_block.location(), &seen, entity_id, rule_id, sink);
        }
        return None;
    };

    if primitive_type == PrimitiveType::Enum && !seen.has_seen(SEEN_ARG_VALUES) {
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
            push_missing_rest_bounds(arg_block.location(), &seen, entity_id, rule_id, sink);
            build_rest_slot_kind(&resolved)?
        }
    };

    Some(ParsedArgSlot {
        slot: ArgSlotRule::from_parts(ArgSlotParts {
            default_value: resolved.default_value,
            description: resolved.description,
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

/// Emits `MissingMetaField` for omitted `min_args` and `max_args` on `arg rest`.
fn push_missing_rest_bounds(
    span: SourceSpan,
    seen: &ArgSeenFlags,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) {
    if !seen.has_seen(SEEN_ARG_MIN_ARGS) {
        push_missing_field(sink, span, entity_id, Some(rule_id), "min_args");
    }
    if !seen.has_seen(SEEN_ARG_MAX_ARGS) {
        push_missing_field(sink, span, entity_id, Some(rule_id), "max_args");
    }
}

#[cfg(test)]
mod tests {
    use stratomicon_library::nom_base::parser::parse_nom_base_str;

    use crate::compiler::{check_ruleset, compile, RulesetInput};
    use crate::diagnostics::{CompileError, CompileErrorCode};
    use crate::model::{DefaultValue, IntRange, RulesetOrigin};

    fn check_core(source: &str) -> Result<(), Vec<CompileError>> {
        let file_node = parse_nom_base_str(source).expect("valid L1");
        check_ruleset(&file_node, Some((RulesetOrigin::Core, "core")))
    }

    fn compile_core(source: &str) -> Result<crate::CompiledRegistry, CompileError> {
        let file_node = parse_nom_base_str(source).expect("valid L1");
        compile(&[RulesetInput {
            file_node: &file_node,
            origin: RulesetOrigin::Core,
            verified_namespace: "core",
        }])
    }

    fn error_pairs(errors: &[CompileError]) -> Vec<(CompileErrorCode, usize)> {
        errors
            .iter()
            .map(|error| (error.code, error.line))
            .collect()
    }

    #[test]
    fn arg_body_reports_earliest_error_in_file_traversal_order() {
        let range_before_description = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name title
            cardinality 1 1
            arg 1 {
                type string
                range 1 10
                description \"\"
            }
        }
    }
}
";
        let range_error = compile_core(range_before_description).expect_err("must fail");
        assert_eq!(range_error.code, CompileErrorCode::InvalidRuleConstraint);
        assert_eq!(
            range_error.line, 14,
            "earliest error is `range 1 10` on line 14, not `description` on line 15"
        );
        let range_errors = check_core(range_before_description).expect_err("must fail");
        assert_eq!(
            error_pairs(&range_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 14),
                (CompileErrorCode::InvalidMetaArgument, 15),
            ]
        );

        let range_before_duplicate = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name count
            cardinality 1 1
            arg 1 {
                type int
                range 10 5
                range 1 2
            }
        }
    }
}
";
        let duplicate_error = compile_core(range_before_duplicate).expect_err("must fail");
        assert_eq!(
            (duplicate_error.code, duplicate_error.line),
            (CompileErrorCode::InvalidRuleConstraint, 14)
        );
        let duplicate_errors = check_core(range_before_duplicate).expect_err("must fail");
        assert_eq!(
            error_pairs(&duplicate_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 14),
                (CompileErrorCode::DuplicateMetaField, 15),
            ]
        );

        let default_before_length = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name target
            cardinality 1 1
            arg 1 {
                type entity_id
                default 1a2b3c4d5e
                length 1 10
            }
        }
    }
}
";
        let default_length_error = compile_core(default_before_length).expect_err("must fail");
        assert_eq!(
            (default_length_error.code, default_length_error.line),
            (CompileErrorCode::InvalidRuleConstraint, 14)
        );
        let default_length_errors = check_core(default_before_length).expect_err("must fail");
        assert_eq!(
            error_pairs(&default_length_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 14),
                (CompileErrorCode::InvalidRuleConstraint, 15),
            ]
        );

        let default_before_rest_bounds = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name items
            cardinality 1 1
            arg rest {
                type int
                default 1
                min_args 5
                max_args 2
            }
        }
    }
}
";
        let rest_error = compile_core(default_before_rest_bounds).expect_err("must fail");
        assert_eq!(
            (rest_error.code, rest_error.line),
            (CompileErrorCode::InvalidRuleConstraint, 14),
            "earliest error is forbidden `default` on line 14, not `min_args` on line 15"
        );
        let rest_errors = check_core(default_before_rest_bounds).expect_err("must fail");
        assert_eq!(
            error_pairs(&rest_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 14),
                (CompileErrorCode::InvalidRuleConstraint, 15),
            ],
            "must not drop `default` error when rest bounds also fail"
        );

        let enum_default_arity_before_bad_values = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name status
            cardinality 1 1
            arg 1 {
                type enum
                default a b
                values \"bad\"
            }
        }
    }
}
";
        let enum_arity_error =
            compile_core(enum_default_arity_before_bad_values).expect_err("must fail");
        assert_eq!(
            (enum_arity_error.code, enum_arity_error.line),
            (CompileErrorCode::InvalidMetaArgument, 14)
        );
        let enum_arity_errors =
            check_core(enum_default_arity_before_bad_values).expect_err("must fail");
        assert_eq!(
            error_pairs(&enum_arity_errors),
            vec![
                (CompileErrorCode::InvalidMetaArgument, 14),
                (CompileErrorCode::InvalidMetaArgument, 15),
            ]
        );

        let enum_default_quoted_before_bad_values = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name status
            cardinality 1 1
            arg 1 {
                type enum
                default \"quoted\"
                values \"bad\"
            }
        }
    }
}
";
        let enum_quoted_errors =
            check_core(enum_default_quoted_before_bad_values).expect_err("must fail");
        assert_eq!(
            error_pairs(&enum_quoted_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 14),
                (CompileErrorCode::InvalidMetaArgument, 15),
            ]
        );

        let enum_bare_default_before_bad_values = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name status
            cardinality 1 1
            arg 1 {
                type enum
                default open
                values \"bad\"
            }
        }
    }
}
";
        let enum_bare_errors =
            check_core(enum_bare_default_before_bad_values).expect_err("must fail");
        assert_eq!(
            error_pairs(&enum_bare_errors),
            vec![(CompileErrorCode::InvalidMetaArgument, 15)],
            "valid bare enum default must not emit spurious error when values fails"
        );

        let forward_order_valid = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name rank
            cardinality 1 1
            arg 1 {
                default 5
                range 1 10
                type int
            }
        }
        field f2 {
            name status
            cardinality 1 1
            arg 1 {
                default open
                values open closed
                type enum
            }
        }
    }
}
";
        let registry = compile_core(forward_order_valid).expect("valid forward-referenced arg");
        let entity_rule = registry.entity_rule("doc").expect("doc entity");
        let rank_slot = &entity_rule
            .field_by_name("rank")
            .expect("rank")
            .fixed_args()[0];
        assert_eq!(rank_slot.int_range(), Some(IntRange { max: 10, min: 1 }));
        assert_eq!(rank_slot.default_value(), Some(&DefaultValue::Int(5)));
        let status_slot = &entity_rule
            .field_by_name("status")
            .expect("status")
            .fixed_args()[0];
        assert_eq!(
            status_slot.default_value(),
            Some(&DefaultValue::Enum("open".to_owned()))
        );

        let forward_default_out_of_range = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name rank
            cardinality 1 1
            arg 1 {
                default 99
                range 1 10
                type int
            }
        }
    }
}
";
        let forward_error = compile_core(forward_default_out_of_range).expect_err("must fail");
        assert_eq!(
            (forward_error.code, forward_error.line),
            (CompileErrorCode::InvalidRuleConstraint, 13)
        );

        let invalid_type_then_duplicate_type = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name rank
            cardinality 1 1
            arg 1 {
                type bogus
                type int
                range 1 10
            }
        }
    }
}
";
        let dup_type_errors = check_core(invalid_type_then_duplicate_type).expect_err("must fail");
        assert_eq!(
            error_pairs(&dup_type_errors),
            vec![
                (CompileErrorCode::InvalidMetaArgument, 13),
                (CompileErrorCode::DuplicateMetaField, 14),
            ],
            "duplicate type must not override invalid first type in pre-scan"
        );
    }

    #[test]
    fn fixed_arg_1_optional_true_fails_immediately_without_being_dropped_or_cascading() {
        let dropped_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name title
            cardinality 1 1
            arg 1 {
                type string
                optional true
            }
            arg 2 {
                type bogus
            }
        }
    }
}
";
        let compile_error = compile_core(dropped_source).expect_err("must fail");
        assert_eq!(compile_error.code, CompileErrorCode::InvalidRuleConstraint);
        assert_eq!(
            compile_error.line, 14,
            "earliest error is `optional true` on arg 1 (line 14), not `type bogus` on arg 2 (line 17)"
        );

        let check_errors = check_core(dropped_source).expect_err("must fail");
        assert_eq!(
            error_pairs(&check_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 14),
                (CompileErrorCode::InvalidMetaArgument, 17),
            ],
            "must report both arg 1 optional true and arg 2 invalid type; got {check_errors:?}"
        );

        let gap_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name title
            cardinality 1 1
            arg 1 {
                type string
                optional true
            }
            arg 3 {
                type string
            }
        }
    }
}
";
        let gap_error = compile_core(gap_source).expect_err("must fail");
        assert_eq!(
            (gap_error.code, gap_error.line),
            (CompileErrorCode::InvalidRuleConstraint, 14)
        );
        let gap_errors = check_core(gap_source).expect_err("must fail");
        assert_eq!(
            error_pairs(&gap_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 14),
                (CompileErrorCode::NonContiguousArgSlots, 16),
            ]
        );

        let cascade_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name title
            cardinality 1 1
            arg 1 {
                type string
                optional true
            }
            arg 2 {
                type string
            }
        }
    }
}
";
        let cascade_errors = check_core(cascade_source).expect_err("must fail");
        assert_eq!(
            error_pairs(&cascade_errors),
            vec![(CompileErrorCode::InvalidRuleConstraint, 14)],
            "arg 1 optional true must not trigger a spurious cascading error on valid arg 2; got {cascade_errors:?}"
        );

        let explicit_false_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name title
            cardinality 1 1
            arg 1 {
                type string
                optional false
            }
        }
    }
}
";
        assert!(compile_core(explicit_false_source).is_ok());
    }

    #[test]
    fn rest_bound_unary_checks_preserve_limit_exceeded_order_and_span() {
        let dropped_limit = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name items
            cardinality 1 1
            arg rest {
                type string
                max_args 65
                min_args \"bad\"
            }
        }
    }
}
";
        let limit_error = compile_core(dropped_limit).expect_err("must fail");
        assert_eq!(limit_error.code, CompileErrorCode::LimitExceeded);
        assert_eq!(
            limit_error.line, 14,
            "must fail on `max_args 65` (line 14) before `min_args \"bad\"` (line 15)"
        );
        let limit_errors = check_core(dropped_limit).expect_err("must fail");
        assert_eq!(
            error_pairs(&limit_errors),
            vec![
                (CompileErrorCode::LimitExceeded, 14),
                (CompileErrorCode::InvalidMetaArgument, 15),
            ],
            "check_ruleset must not drop LimitExceeded for max_args 65; got {limit_errors:?}"
        );

        let min_before_limit = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name items
            cardinality 1 1
            arg rest {
                type string
                min_args -1
                max_args 65
            }
        }
    }
}
";
        let min_first_error = compile_core(min_before_limit).expect_err("must fail");
        assert_eq!(
            (min_first_error.code, min_first_error.line),
            (CompileErrorCode::InvalidRuleConstraint, 14)
        );
        let min_first_errors = check_core(min_before_limit).expect_err("must fail");
        assert_eq!(
            error_pairs(&min_first_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 14),
                (CompileErrorCode::LimitExceeded, 15),
            ]
        );

        let wrong_span = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name items
            cardinality 1 1
            arg 1 {
                type string
            }
            arg rest {
                type string
                min_args 0
                max_args 0
            }
        }
    }
}
";
        let span_error = compile_core(wrong_span).expect_err("must fail");
        assert_eq!(span_error.code, CompileErrorCode::InvalidRuleConstraint);
        assert_eq!(
            span_error.line, 18,
            "violation is `max_args 0` on line 18, not `min_args 0` on line 17"
        );

        let negative_max_before_min = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name items
            cardinality 1 1
            arg rest {
                type string
                max_args -5
                min_args 1
            }
        }
    }
}
";
        let negative_max_error = compile_core(negative_max_before_min).expect_err("must fail");
        assert_eq!(
            (negative_max_error.code, negative_max_error.line),
            (CompileErrorCode::InvalidRuleConstraint, 14)
        );

        let inverted_bounds_before_description = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        field f1 {
            name items
            cardinality 1 1
            arg rest {
                type string
                min_args 5
                max_args 2
                description \"\"
            }
        }
    }
}
";
        let inverted_error =
            compile_core(inverted_bounds_before_description).expect_err("must fail");
        assert_eq!(
            (inverted_error.code, inverted_error.line),
            (CompileErrorCode::InvalidRuleConstraint, 14)
        );
        let inverted_errors =
            check_core(inverted_bounds_before_description).expect_err("must fail");
        assert_eq!(
            error_pairs(&inverted_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 14),
                (CompileErrorCode::InvalidMetaArgument, 16),
            ]
        );
    }
}
