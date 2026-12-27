// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-pass `arg` Sub-Block field and constraint evaluation (`type`, `description`, `range`,
//! `length`, `values`, `optional`, `min_args`, `max_args`, and `default`; `STRAT-RULESET-006`,
//! `STRAT-RULESET-009`, `STRAT-RULESET-011`).

use std::collections::BTreeSet;

use stratomicon_library::nom_base::model::{FieldNode, SourceSpan, MAX_ARGS_PER_STMT};

use crate::arg_parser::raw_capture::{
    length_bounds_for_type, ArgSeenFlags, PreScannedArgFields, SEEN_ARG_DEFAULT,
    SEEN_ARG_DESCRIPTION, SEEN_ARG_LENGTH, SEEN_ARG_MAX_ARGS, SEEN_ARG_MIN_ARGS, SEEN_ARG_OPTIONAL,
    SEEN_ARG_RANGE, SEEN_ARG_TYPE, SEEN_ARG_VALUES,
};
use crate::arg_parser::sink::{
    extract_single_bare_word, parse_description_field, push_constraint_error, push_duplicate_field,
    push_meta_arg_error, push_unknown_field, single_arg_or_field_span, ErrorSink,
};
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::model::{
    ArgSlotKind, DefaultValue, FloatRange, IntRange, LengthRange, PrimitiveType, MAX_ENUM_VALUES,
};
use crate::primitives::{bare_word, parse_bool, parse_default_value, parse_float, parse_int};

/// Immutable slot and diagnostic identity passed while evaluating direct fields of one `arg` block.
#[derive(Clone, Copy)]
pub(super) struct ArgFieldContext<'a> {
    pub(super) entity_id: &'a str,
    pub(super) is_fixed_first: bool,
    pub(super) is_rest: bool,
    pub(super) rule_id: &'a str,
}

/// Resolved constraints and metadata accumulated while evaluating one `arg` Sub-Block in source order.
#[derive(Default)]
pub(super) struct ResolvedArgConstraints {
    /// Validated `default` value for fixed positional slots.
    pub(super) default_value: Option<DefaultValue>,
    /// Optional plain-text `description`.
    pub(super) description: Option<String>,
    /// Declared `enum` allowed bare-word values.
    pub(super) enum_values: Vec<String>,
    /// Optional inclusive `float` range constraint.
    pub(super) float_range: Option<FloatRange>,
    /// Optional inclusive `int` range constraint.
    pub(super) int_range: Option<IntRange>,
    /// Optional inclusive `length` constraint for `string`, `ident`, or `url`.
    pub(super) length_range: Option<LengthRange>,
    /// Validated `max_args` (`1..=MAX_ARGS_PER_STMT`) for `arg rest`.
    pub(super) max_args: Option<usize>,
    /// Validated `min_args` (`>= 0`) for `arg rest`.
    pub(super) min_args: Option<i64>,
    /// Source span of the `min_args` field for relational `min_args <= max_args` errors.
    pub(super) min_args_span: Option<SourceSpan>,
    /// True when `optional true` was validly declared on a fixed positional slot (`2..=64`).
    pub(super) optional: bool,
    /// True when the relational `min_args <= max_args` check already recorded a failure.
    pub(super) rest_bounds_failed: bool,
}

/// Builds [`ArgSlotKind::Rest`] when both bounds parsed cleanly and satisfied `min_args <= max_args`.
#[must_use]
pub(super) fn build_rest_slot_kind(resolved: &ResolvedArgConstraints) -> Option<ArgSlotKind> {
    if resolved.rest_bounds_failed {
        return None;
    }
    let (Some(min_value), Some(max_value)) = (resolved.min_args, resolved.max_args) else {
        return None;
    };
    let min_usize = usize::try_from(min_value).ok()?;
    Some(ArgSlotKind::Rest {
        max_args: max_value,
        min_args: min_usize,
    })
}

/// Evaluates one direct field inside an `arg` Sub-Block inline in exact source declaration order.
pub(super) fn parse_arg_field(
    field: &FieldNode,
    context: ArgFieldContext<'_>,
    prescanned: &PreScannedArgFields<'_>,
    seen: &mut ArgSeenFlags,
    resolved: &mut ResolvedArgConstraints,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "type" => parse_type_field(field, context, prescanned, seen, sink),
        "description" => {
            if !seen.mark_seen(SEEN_ARG_DESCRIPTION) {
                push_duplicate_field(sink, field, context.entity_id, Some(context.rule_id));
                return;
            }
            resolved.description =
                parse_description_field(field, context.entity_id, Some(context.rule_id), sink);
        }
        "optional" => {
            if !seen.mark_seen(SEEN_ARG_OPTIONAL) {
                push_duplicate_field(sink, field, context.entity_id, Some(context.rule_id));
                return;
            }
            if let Some(flag) = parse_optional_constraint(field, context, sink) {
                resolved.optional = flag;
            }
        }
        "min_args" => {
            if !seen.mark_seen(SEEN_ARG_MIN_ARGS) {
                push_duplicate_field(sink, field, context.entity_id, Some(context.rule_id));
                return;
            }
            resolved.min_args_span = Some(field.location());
            resolved.min_args = parse_min_args_field(field, context, sink);
            check_rest_bounds_order(resolved, context, sink);
        }
        "max_args" => {
            if !seen.mark_seen(SEEN_ARG_MAX_ARGS) {
                push_duplicate_field(sink, field, context.entity_id, Some(context.rule_id));
                return;
            }
            resolved.max_args = parse_max_args_field(field, context, sink);
            check_rest_bounds_order(resolved, context, sink);
        }
        "range" => {
            if !seen.mark_seen(SEEN_ARG_RANGE) {
                push_duplicate_field(sink, field, context.entity_id, Some(context.rule_id));
                return;
            }
            if let Some(primitive_type) = prescanned.primitive_type {
                parse_range_constraint(
                    field,
                    primitive_type,
                    context.entity_id,
                    context.rule_id,
                    &mut resolved.int_range,
                    &mut resolved.float_range,
                    sink,
                );
            }
        }
        "length" => {
            if !seen.mark_seen(SEEN_ARG_LENGTH) {
                push_duplicate_field(sink, field, context.entity_id, Some(context.rule_id));
                return;
            }
            if let Some(primitive_type) = prescanned.primitive_type {
                resolved.length_range = parse_length_constraint(
                    field,
                    primitive_type,
                    context.entity_id,
                    context.rule_id,
                    sink,
                );
            }
        }
        "values" => {
            if !seen.mark_seen(SEEN_ARG_VALUES) {
                push_duplicate_field(sink, field, context.entity_id, Some(context.rule_id));
                return;
            }
            if let Some(primitive_type) = prescanned.primitive_type {
                resolved.enum_values = parse_enum_values_constraint(
                    field,
                    primitive_type,
                    context.entity_id,
                    context.rule_id,
                    sink,
                );
            }
        }
        "default" => {
            if !seen.mark_seen(SEEN_ARG_DEFAULT) {
                push_duplicate_field(sink, field, context.entity_id, Some(context.rule_id));
                return;
            }
            resolved.default_value = parse_default_constraint(field, context, prescanned, sink);
        }
        _ => push_unknown_field(sink, field, context.entity_id, Some(context.rule_id)),
    }
}

/// Checks the relational `min_args <= max_args` invariant once both unary bounds are valid.
fn check_rest_bounds_order(
    resolved: &mut ResolvedArgConstraints,
    context: ArgFieldContext<'_>,
    sink: &mut ErrorSink,
) {
    let (Some(min_value), Some(max_value)) = (resolved.min_args, resolved.max_args) else {
        return;
    };
    if min_value > i64::try_from(max_value).unwrap_or(64) {
        let min_span = resolved.min_args_span.unwrap_or(SourceSpan::ORIGIN);
        push_constraint_error(
            sink,
            min_span,
            context.entity_id,
            context.rule_id,
            "arg rest min_args must not exceed max_args.",
        );
        resolved.rest_bounds_failed = true;
    }
}

/// Validates `default <value>` against slot kind, type, and pre-scanned value constraints (`STRAT-RULESET-009`).
fn parse_default_constraint(
    field: &FieldNode,
    context: ArgFieldContext<'_>,
    prescanned: &PreScannedArgFields<'_>,
    sink: &mut ErrorSink,
) -> Option<DefaultValue> {
    if context.is_rest {
        push_constraint_error(
            sink,
            field.location(),
            context.entity_id,
            context.rule_id,
            "Field default is forbidden on arg rest.",
        );
        return None;
    }
    let primitive_type = prescanned.primitive_type?;
    if matches!(
        primitive_type,
        PrimitiveType::EntityId | PrimitiveType::NodeAddress | PrimitiveType::AnyScalar
    ) {
        push_constraint_error(
            sink,
            field.location(),
            context.entity_id,
            context.rule_id,
            "Field default is forbidden for entity_id, node_address, and any_scalar slots.",
        );
        return None;
    }
    let [token] = field.arguments.as_slice() else {
        push_meta_arg_error(
            sink,
            field.location(),
            context.entity_id,
            context.rule_id,
            "Field default requires exactly one argument.",
        );
        return None;
    };
    if primitive_type == PrimitiveType::Enum {
        let Some(raw) = bare_word(token) else {
            push_constraint_error(
                sink,
                field.argument_location(0),
                context.entity_id,
                context.rule_id,
                "Default value violates slot type, token form, or declared constraints.",
            );
            return None;
        };
        let allowed_values = prescanned.enum_values.as_deref()?;
        if allowed_values.contains(&raw) {
            return Some(DefaultValue::Enum(raw.to_owned()));
        }
        push_constraint_error(
            sink,
            field.argument_location(0),
            context.entity_id,
            context.rule_id,
            "Default value violates slot type, token form, or declared constraints.",
        );
        return None;
    }
    let Some(parsed) = parse_default_value(
        token,
        primitive_type,
        prescanned.int_range,
        prescanned.float_range,
        prescanned.length_range,
        &[],
    ) else {
        push_constraint_error(
            sink,
            field.argument_location(0),
            context.entity_id,
            context.rule_id,
            "Default value violates slot type, token form, or declared constraints.",
        );
        return None;
    };
    Some(parsed)
}

/// Validates `values <v1> [<v2> ...]` for `enum`, forbidding it on all other types.
fn parse_enum_values_constraint(
    field: &FieldNode,
    primitive_type: PrimitiveType,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Vec<String> {
    if primitive_type != PrimitiveType::Enum {
        push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Constraint values is permitted only on enum slots.",
        );
        return Vec::new();
    }
    if field.arguments.len() > MAX_ENUM_VALUES {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.location(),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            "Enum values exceeds MAX_ENUM_VALUES (64).",
        ));
        return Vec::new();
    }
    if field.arguments.is_empty() {
        push_meta_arg_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Enum values requires at least one bare word.",
        );
        return Vec::new();
    }

    let mut seen = BTreeSet::new();
    let mut values = Vec::with_capacity(field.arguments.len());
    for (index, token) in field.arguments.iter().enumerate() {
        let Some(raw) = bare_word(token) else {
            push_meta_arg_error(
                sink,
                field.argument_location(index),
                entity_id,
                rule_id,
                "Enum values entries must be unquoted bare words.",
            );
            return Vec::new();
        };
        if !seen.insert(raw) {
            push_constraint_error(
                sink,
                field.argument_location(index),
                entity_id,
                rule_id,
                &format!("Duplicate enum value `{raw}`."),
            );
            return Vec::new();
        }
        values.push(raw.to_owned());
    }
    values
}

/// Validates `length <min> <max>` for `string`, `ident`, or `url`, forbidding it on all other types.
fn parse_length_constraint(
    field: &FieldNode,
    primitive_type: PrimitiveType,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<LengthRange> {
    let Some((lower_bound, upper_ceiling)) = length_bounds_for_type(primitive_type) else {
        push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Constraint length is permitted only on string, ident, or url slots.",
        );
        return None;
    };
    let [min_token, max_token] = field.arguments.as_slice() else {
        push_meta_arg_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Field length requires exactly two bare integer bounds.",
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
            "Field length bounds must be valid bare integers.",
        );
        return None;
    };
    if max_value > i64::try_from(upper_ceiling).unwrap_or(i64::MAX) {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.argument_location(1),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Length maximum exceeds ceiling ({upper_ceiling})."),
        ));
        return None;
    }
    if min_value < lower_bound || max_value < lower_bound || min_value > max_value {
        push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Length bounds must satisfy type minimum <= min <= max.",
        );
        return None;
    }
    let (Ok(min_usize), Ok(max_usize)) = (usize::try_from(min_value), usize::try_from(max_value))
    else {
        return None;
    };
    Some(LengthRange {
        max: max_usize,
        min: min_usize,
    })
}

/// Validates `max_args <n>` on `arg rest`, enforcing `1 <= max_args <= MAX_ARGS_PER_STMT` inline.
fn parse_max_args_field(
    field: &FieldNode,
    context: ArgFieldContext<'_>,
    sink: &mut ErrorSink,
) -> Option<usize> {
    let value = parse_rest_bound_int(field, context, "max_args", sink)?;
    if value > i64::try_from(MAX_ARGS_PER_STMT).unwrap_or(64) {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.argument_location(0),
            Some(context.entity_id.to_owned()),
            Some(context.rule_id.to_owned()),
            "Field max_args exceeds MAX_ARGS_PER_STMT (64).",
        ));
        return None;
    }
    if value < 1 {
        push_constraint_error(
            sink,
            field.location(),
            context.entity_id,
            context.rule_id,
            "Field max_args must be >= 1.",
        );
        return None;
    }
    usize::try_from(value).ok()
}

/// Validates `min_args <n>` on `arg rest`, enforcing `min_args >= 0` inline.
fn parse_min_args_field(
    field: &FieldNode,
    context: ArgFieldContext<'_>,
    sink: &mut ErrorSink,
) -> Option<i64> {
    let value = parse_rest_bound_int(field, context, "min_args", sink)?;
    if value < 0 {
        push_constraint_error(
            sink,
            field.location(),
            context.entity_id,
            context.rule_id,
            "Field min_args must be >= 0.",
        );
        return None;
    }
    Some(value)
}

/// Validates `optional true|false` on fixed positional `arg` slots, rejecting `arg rest` and `arg 1 optional true` inline.
fn parse_optional_constraint(
    field: &FieldNode,
    context: ArgFieldContext<'_>,
    sink: &mut ErrorSink,
) -> Option<bool> {
    if context.is_rest {
        push_constraint_error(
            sink,
            field.location(),
            context.entity_id,
            context.rule_id,
            "Field optional is forbidden on arg rest.",
        );
        return None;
    }
    let Some(flag) = extract_single_bare_word(field).and_then(parse_bool) else {
        push_meta_arg_error(
            sink,
            single_arg_or_field_span(field),
            context.entity_id,
            context.rule_id,
            "Field optional must be bare true or false.",
        );
        return None;
    };
    if flag && context.is_fixed_first {
        push_constraint_error(
            sink,
            field.location(),
            context.entity_id,
            context.rule_id,
            "Fixed arg 1 must not declare optional true.",
        );
        return None;
    }
    Some(flag)
}

/// Validates `range <min> <max>` for `int` or `float`, forbidding it on all other types.
fn parse_range_constraint(
    field: &FieldNode,
    primitive_type: PrimitiveType,
    entity_id: &str,
    rule_id: &str,
    int_range: &mut Option<IntRange>,
    float_range: &mut Option<FloatRange>,
    sink: &mut ErrorSink,
) {
    match primitive_type {
        PrimitiveType::Int => {
            if let Some((min, max)) = parse_two_range_bounds(
                field,
                parse_int,
                "Field range requires exactly two bare integer bounds.",
                "Integer range bounds must be valid bare integers.",
                entity_id,
                rule_id,
                sink,
            ) {
                *int_range = Some(IntRange { max, min });
            }
        }
        PrimitiveType::Float => {
            if let Some((min, max)) = parse_two_range_bounds(
                field,
                parse_float,
                "Field range requires exactly two bare float bounds.",
                "Float range bounds must be valid bare finite floats.",
                entity_id,
                rule_id,
                sink,
            ) {
                *float_range = Some(FloatRange { max, min });
            }
        }
        _ => push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Constraint range is permitted only on int or float slots.",
        ),
    }
}

/// Parses the bare integer argument of `min_args` or `max_args`, forbidding them on fixed slots.
fn parse_rest_bound_int(
    field: &FieldNode,
    context: ArgFieldContext<'_>,
    label: &str,
    sink: &mut ErrorSink,
) -> Option<i64> {
    if !context.is_rest {
        push_constraint_error(
            sink,
            field.location(),
            context.entity_id,
            context.rule_id,
            &format!("Field {label} is forbidden on fixed positional arg slots."),
        );
        return None;
    }
    let Some(value) = extract_single_bare_word(field).and_then(parse_int) else {
        push_meta_arg_error(
            sink,
            single_arg_or_field_span(field),
            context.entity_id,
            context.rule_id,
            &format!("Field {label} must be a single bare decimal integer."),
        );
        return None;
    };
    Some(value)
}

/// Parses two bare-word `range` bounds `(min, max)` enforcing `min <= max` via `parse_bound`.
fn parse_two_range_bounds<T: PartialOrd>(
    field: &FieldNode,
    parse_bound: fn(&str) -> Option<T>,
    arity_message: &str,
    syntax_message: &str,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<(T, T)> {
    let [min_token, max_token] = field.arguments.as_slice() else {
        push_meta_arg_error(sink, field.location(), entity_id, rule_id, arity_message);
        return None;
    };
    let (Some(min_value), Some(max_value)) = (
        bare_word(min_token).and_then(parse_bound),
        bare_word(max_token).and_then(parse_bound),
    ) else {
        push_meta_arg_error(
            sink,
            field.argument_location(0),
            entity_id,
            rule_id,
            syntax_message,
        );
        return None;
    };
    if min_value > max_value {
        push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Range minimum must not exceed range maximum.",
        );
        return None;
    }
    Some((min_value, max_value))
}

/// Deduplicates `type <primitive>` and records an error in source order when the first `type` was invalid.
fn parse_type_field(
    field: &FieldNode,
    context: ArgFieldContext<'_>,
    prescanned: &PreScannedArgFields<'_>,
    seen: &mut ArgSeenFlags,
    sink: &mut ErrorSink,
) {
    if !seen.mark_seen(SEEN_ARG_TYPE) {
        push_duplicate_field(sink, field, context.entity_id, Some(context.rule_id));
        return;
    }
    if prescanned.primitive_type.is_none() {
        push_meta_arg_error(
            sink,
            single_arg_or_field_span(field),
            context.entity_id,
            context.rule_id,
            "Field type must be one of the 13 STRAT-RULESET primitive types.",
        );
    }
}

#[cfg(test)]
mod tests {
    use stratomicon_library::nom_base::model::ArgumentToken;

    use super::*;

    fn range_field(arguments: Vec<ArgumentToken>) -> FieldNode {
        FieldNode {
            argument_spans: Vec::new(),
            arguments,
            name: "range".to_owned(),
            span: None,
        }
    }

    #[test]
    fn shared_range_bound_parser_handles_int_and_float_valid_and_error_cases() {
        let mut sink = ErrorSink::new(16);
        let mut int_range = None;
        let mut float_range = None;
        parse_range_constraint(
            &range_field(vec![
                ArgumentToken::BareWord("-10".to_owned()),
                ArgumentToken::BareWord("42".to_owned()),
            ]),
            PrimitiveType::Int,
            "1a2b3c4d5e",
            "r1",
            &mut int_range,
            &mut float_range,
            &mut sink,
        );
        assert_eq!(int_range, Some(IntRange { max: 42, min: -10 }));
        assert!(float_range.is_none());
        assert!(!sink.has_errors());

        parse_range_constraint(
            &range_field(vec![
                ArgumentToken::BareWord("-1.5e1".to_owned()),
                ArgumentToken::BareWord("2.25".to_owned()),
            ]),
            PrimitiveType::Float,
            "1a2b3c4d5e",
            "r1",
            &mut int_range,
            &mut float_range,
            &mut sink,
        );
        assert_eq!(
            float_range,
            Some(FloatRange {
                max: 2.25,
                min: -15.0
            })
        );
        assert!(!sink.has_errors());

        for (primitive_type, args, expected_code) in [
            (
                PrimitiveType::Int,
                vec![ArgumentToken::BareWord("1".to_owned())],
                CompileErrorCode::InvalidMetaArgument,
            ),
            (
                PrimitiveType::Int,
                vec![
                    ArgumentToken::QuotedString("1".to_owned()),
                    ArgumentToken::BareWord("2".to_owned()),
                ],
                CompileErrorCode::InvalidMetaArgument,
            ),
            (
                PrimitiveType::Int,
                vec![
                    ArgumentToken::BareWord("10".to_owned()),
                    ArgumentToken::BareWord("5".to_owned()),
                ],
                CompileErrorCode::InvalidRuleConstraint,
            ),
            (
                PrimitiveType::Float,
                vec![
                    ArgumentToken::BareWord("NaN".to_owned()),
                    ArgumentToken::BareWord("1.0".to_owned()),
                ],
                CompileErrorCode::InvalidMetaArgument,
            ),
            (
                PrimitiveType::Float,
                vec![
                    ArgumentToken::BareWord("3.5".to_owned()),
                    ArgumentToken::BareWord("2.5".to_owned()),
                ],
                CompileErrorCode::InvalidRuleConstraint,
            ),
        ] {
            let mut error_sink = ErrorSink::new(4);
            let mut parsed_int = None;
            let mut parsed_float = None;
            parse_range_constraint(
                &range_field(args),
                primitive_type,
                "1a2b3c4d5e",
                "r1",
                &mut parsed_int,
                &mut parsed_float,
                &mut error_sink,
            );
            assert!(parsed_int.is_none() && parsed_float.is_none());
            let errors = error_sink.into_errors();
            assert_eq!(errors.len(), 1);
            assert_eq!(errors[0].code, expected_code);
        }
    }
}
