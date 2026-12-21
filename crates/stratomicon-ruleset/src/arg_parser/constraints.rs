// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deferred `arg` Sub-Block constraint evaluation (`range`, `length`, `values`, `optional`,
//! `min_args`, `max_args`, and `default`; `STRAT-RULESET-006`, `STRAT-RULESET-009`).

use std::collections::BTreeSet;

use stratomicon_library::nom_base::model::{FieldNode, SourceSpan, MAX_ARGS_PER_STMT};

use crate::arg_parser::raw_capture::{ArgFieldKind, RawArgFields};
use crate::arg_parser::sink::{
    extract_single_bare_word, push_constraint_error, push_meta_arg_error, single_arg_or_field_span,
    ErrorSink,
};
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::model::{
    ArgSlotKind, DefaultValue, FloatRange, IntRange, LengthRange, PrimitiveType, MAX_ENUM_VALUES,
    MAX_IDENT_LENGTH_BYTES, MAX_STRING_LENGTH_SCALARS, MAX_URL_BYTES,
};
use crate::primitives::{bare_word, parse_bool, parse_default_value, parse_float, parse_int};

/// Resolved constraints accumulated while evaluating one `arg` Sub-Block.
#[derive(Default)]
pub(super) struct ResolvedArgConstraints {
    /// Declared `enum` allowed bare-word values.
    pub(super) enum_values: Vec<String>,
    /// Optional inclusive `float` range constraint.
    pub(super) float_range: Option<FloatRange>,
    /// True when a `default` meta-field was encountered on this slot.
    pub(super) has_default: bool,
    /// Optional inclusive `int` range constraint.
    pub(super) int_range: Option<IntRange>,
    /// Optional inclusive `length` constraint for `string`, `ident`, or `url`.
    pub(super) length_range: Option<LengthRange>,
    /// Parsed `max_args` value for `arg rest` validation.
    pub(super) max_args: Option<i64>,
    /// Parsed `min_args` value for `arg rest` validation.
    pub(super) min_args: Option<i64>,
    /// True when `optional true` was declared on a fixed positional slot.
    pub(super) optional: bool,
}

/// Shared immutable context for resolving deferred constraints on one `arg` Sub-Block.
#[derive(Clone, Copy)]
struct ArgResolveContext<'a> {
    entity_id: &'a str,
    is_rest: bool,
    primitive_type: PrimitiveType,
    rule_id: &'a str,
}

/// Validates `default <value>` against slot kind, type, and active value constraints (`STRAT-RULESET-009`).
pub(super) fn parse_default_constraint(
    field: &FieldNode,
    is_rest: bool,
    primitive_type: PrimitiveType,
    resolved: &ResolvedArgConstraints,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<DefaultValue> {
    if is_rest {
        push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Field default is forbidden on arg rest.",
        );
        return None;
    }
    if matches!(
        primitive_type,
        PrimitiveType::EntityId | PrimitiveType::NodeAddress | PrimitiveType::AnyScalar
    ) {
        push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Field default is forbidden for entity_id, node_address, and any_scalar slots.",
        );
        return None;
    }
    let [token] = field.arguments.as_slice() else {
        push_meta_arg_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Field default requires exactly one argument.",
        );
        return None;
    };
    let Some(parsed) = parse_default_value(
        token,
        primitive_type,
        resolved.int_range,
        resolved.float_range,
        resolved.length_range,
        &resolved.enum_values,
    ) else {
        push_constraint_error(
            sink,
            field.argument_location(0),
            entity_id,
            rule_id,
            "Default value violates slot type, token form, or declared constraints.",
        );
        return None;
    };
    Some(parsed)
}

/// Evaluates deferred constraint fields on an `arg` Sub-Block in declared source order.
pub(super) fn resolve_arg_constraints(
    raw: &RawArgFields<'_>,
    is_rest: bool,
    primitive_type: PrimitiveType,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> ResolvedArgConstraints {
    let context = ArgResolveContext {
        entity_id,
        is_rest,
        primitive_type,
        rule_id,
    };
    let mut resolved = ResolvedArgConstraints::default();
    for &kind in raw.deferred_order() {
        if sink.is_full() {
            break;
        }
        resolve_one_arg_constraint(kind, raw, context, &mut resolved, sink);
    }
    resolved
}

/// Validates `arg rest` `(min_args, max_args)` ceilings and ordering (`STRAT-RULESET-006`).
pub(super) fn validate_rest_bounds(
    min_args: Option<i64>,
    max_args: Option<i64>,
    min_field: Option<&FieldNode>,
    max_field: Option<&FieldNode>,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<ArgSlotKind> {
    let (Some(min_value), Some(max_value)) = (min_args, max_args) else {
        return None;
    };
    let max_span = max_field.map_or(SourceSpan::ORIGIN, FieldNode::location);
    let min_span = min_field.map_or(SourceSpan::ORIGIN, FieldNode::location);
    if max_value > i64::try_from(MAX_ARGS_PER_STMT).unwrap_or(64) {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            max_span,
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            "Field max_args exceeds MAX_ARGS_PER_STMT (64).",
        ));
        return None;
    }
    if min_value < 0 || max_value < 1 || min_value > max_value {
        push_constraint_error(
            sink,
            min_span,
            entity_id,
            rule_id,
            "arg rest bounds must satisfy 0 <= min_args <= max_args and max_args >= 1.",
        );
        return None;
    }
    let (Ok(min_usize), Ok(max_usize)) = (usize::try_from(min_value), usize::try_from(max_value))
    else {
        return None;
    };
    Some(ArgSlotKind::Rest {
        max_args: max_usize,
        min_args: min_usize,
    })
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
    let (lower_bound, upper_ceiling): (i64, usize) = match primitive_type {
        PrimitiveType::String => (0, MAX_STRING_LENGTH_SCALARS),
        PrimitiveType::Ident => (1, MAX_IDENT_LENGTH_BYTES),
        PrimitiveType::Url => (1, MAX_URL_BYTES),
        _ => {
            push_constraint_error(
                sink,
                field.location(),
                entity_id,
                rule_id,
                "Constraint length is permitted only on string, ident, or url slots.",
            );
            return None;
        }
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

/// Validates `optional true|false` on fixed positional `arg` slots, forbidding it on `arg rest`.
fn parse_optional_constraint(
    field: &FieldNode,
    is_rest: bool,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<bool> {
    if is_rest {
        push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Field optional is forbidden on arg rest.",
        );
        return None;
    }
    let Some(flag) = extract_single_bare_word(field).and_then(parse_bool) else {
        push_meta_arg_error(
            sink,
            single_arg_or_field_span(field),
            entity_id,
            rule_id,
            "Field optional must be bare true or false.",
        );
        return None;
    };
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

/// Parses `min_args` or `max_args`, forbidding them on fixed positional slots.
fn parse_rest_bound_field(
    field: &FieldNode,
    is_rest: bool,
    label: &str,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<i64> {
    if !is_rest {
        push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            &format!("Field {label} is forbidden on fixed positional arg slots."),
        );
        return None;
    }
    let Some(value) = extract_single_bare_word(field).and_then(parse_int) else {
        push_meta_arg_error(
            sink,
            single_arg_or_field_span(field),
            entity_id,
            rule_id,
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

/// Evaluates one deferred constraint field inside an `arg` Sub-Block.
fn resolve_one_arg_constraint(
    kind: ArgFieldKind,
    raw: &RawArgFields<'_>,
    context: ArgResolveContext<'_>,
    resolved: &mut ResolvedArgConstraints,
    sink: &mut ErrorSink,
) {
    match kind {
        ArgFieldKind::Default => resolved.has_default = true,
        ArgFieldKind::Length => {
            if let Some(field) = raw.length_field {
                resolved.length_range = parse_length_constraint(
                    field,
                    context.primitive_type,
                    context.entity_id,
                    context.rule_id,
                    sink,
                );
            }
        }
        ArgFieldKind::MaxArgs => {
            if let Some(field) = raw.max_args_field {
                resolved.max_args = parse_rest_bound_field(
                    field,
                    context.is_rest,
                    "max_args",
                    context.entity_id,
                    context.rule_id,
                    sink,
                );
            }
        }
        ArgFieldKind::MinArgs => {
            if let Some(field) = raw.min_args_field {
                resolved.min_args = parse_rest_bound_field(
                    field,
                    context.is_rest,
                    "min_args",
                    context.entity_id,
                    context.rule_id,
                    sink,
                );
            }
        }
        ArgFieldKind::Optional => {
            if let Some(field) = raw.optional_field {
                if let Some(flag) = parse_optional_constraint(
                    field,
                    context.is_rest,
                    context.entity_id,
                    context.rule_id,
                    sink,
                ) {
                    resolved.optional = flag;
                }
            }
        }
        ArgFieldKind::Range => {
            if let Some(field) = raw.range_field {
                parse_range_constraint(
                    field,
                    context.primitive_type,
                    context.entity_id,
                    context.rule_id,
                    &mut resolved.int_range,
                    &mut resolved.float_range,
                    sink,
                );
            }
        }
        ArgFieldKind::Values => {
            if let Some(field) = raw.values_field {
                resolved.enum_values = parse_enum_values_constraint(
                    field,
                    context.primitive_type,
                    context.entity_id,
                    context.rule_id,
                    sink,
                );
            }
        }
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
            let mut err_sink = ErrorSink::new(4);
            let mut parsed_int = None;
            let mut parsed_float = None;
            parse_range_constraint(
                &range_field(args),
                primitive_type,
                "1a2b3c4d5e",
                "r1",
                &mut parsed_int,
                &mut parsed_float,
                &mut err_sink,
            );
            assert!(parsed_int.is_none() && parsed_float.is_none());
            let errors = err_sink.into_errors();
            assert_eq!(errors.len(), 1);
            assert_eq!(errors[0].code, expected_code);
        }
    }
}
