// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deferred `arg` Sub-Block field capture and constraint resolution (`STRAT-RULESET-006`,
//! `STRAT-RULESET-009`).

use std::collections::BTreeSet;

use stratomicon_library::nom_base::model::{FieldNode, SourceSpan, MAX_ARGS_PER_STMT};

use crate::arg_parser::sink::{
    bare_arg, extract_single_bare_word, parse_description_field, push_constraint_error,
    push_duplicate_field, push_meta_arg_error, push_unknown_field, single_arg_or_field_span,
    ErrorSink,
};
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::model::{
    ArgSlotKind, DefaultValue, FloatRange, IntRange, LengthRange, PrimitiveType, MAX_ENUM_VALUES,
    MAX_IDENT_LENGTH_BYTES, MAX_STRING_LENGTH_SCALARS, MAX_URL_BYTES,
};
use crate::primitives::{parse_bool, parse_default_value, parse_float, parse_int};

/// Raw deferred fields captured while scanning an `arg` Sub-Block before `type` is resolved.
#[derive(Default)]
pub(super) struct RawArgFields<'a> {
    /// Captured `default` constraint field, evaluated after all value constraints resolve.
    pub(super) default_field: Option<&'a FieldNode>,
    /// Optional plain-text `description` parsed during the initial field scan.
    pub(super) description: Option<String>,
    length_field: Option<&'a FieldNode>,
    /// Captured `max_args` field for `arg rest` span reporting.
    pub(super) max_args_field: Option<&'a FieldNode>,
    /// Captured `min_args` field for `arg rest` span reporting.
    pub(super) min_args_field: Option<&'a FieldNode>,
    optional_field: Option<&'a FieldNode>,
    order: Vec<ArgFieldKind>,
    /// Resolved primitive slot type from `type <primitive>`.
    pub(super) primitive_type: Option<PrimitiveType>,
    range_field: Option<&'a FieldNode>,
    /// Singleton field names already encountered inside this `arg` Sub-Block.
    pub(super) seen: BTreeSet<&'static str>,
    values_field: Option<&'a FieldNode>,
}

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

/// Deferred `arg` field category tracked in source declaration order.
#[derive(Clone, Copy)]
enum ArgFieldKind {
    Default,
    Length,
    MaxArgs,
    MinArgs,
    Optional,
    Range,
    Values,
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
    if field.arguments.len() != 1 {
        push_meta_arg_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Field default requires exactly one argument.",
        );
        return None;
    }
    let Some(parsed) = parse_default_value(
        &field.arguments[0],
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

/// Captures one direct field inside an `arg` Sub-Block, checking unknown/duplicate fields immediately.
pub(super) fn record_raw_arg_field<'a>(
    field: &'a FieldNode,
    entity_id: &str,
    rule_id: &str,
    raw: &mut RawArgFields<'a>,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "type" => {
            if !raw.seen.insert("type") {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            match extract_single_bare_word(field).and_then(PrimitiveType::from_token) {
                Some(parsed) => raw.primitive_type = Some(parsed),
                None => push_meta_arg_error(
                    sink,
                    single_arg_or_field_span(field),
                    entity_id,
                    rule_id,
                    "Field type must be one of the 13 STRAT-RULESET primitive types.",
                ),
            }
        }
        "description" => {
            if !raw.seen.insert("description") {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            raw.description = parse_description_field(field, entity_id, Some(rule_id), sink);
        }
        "optional" => defer_arg_field(
            field,
            "optional",
            ArgFieldKind::Optional,
            raw,
            entity_id,
            rule_id,
            sink,
        ),
        "min_args" => defer_arg_field(
            field,
            "min_args",
            ArgFieldKind::MinArgs,
            raw,
            entity_id,
            rule_id,
            sink,
        ),
        "max_args" => defer_arg_field(
            field,
            "max_args",
            ArgFieldKind::MaxArgs,
            raw,
            entity_id,
            rule_id,
            sink,
        ),
        "range" => defer_arg_field(
            field,
            "range",
            ArgFieldKind::Range,
            raw,
            entity_id,
            rule_id,
            sink,
        ),
        "length" => defer_arg_field(
            field,
            "length",
            ArgFieldKind::Length,
            raw,
            entity_id,
            rule_id,
            sink,
        ),
        "values" => defer_arg_field(
            field,
            "values",
            ArgFieldKind::Values,
            raw,
            entity_id,
            rule_id,
            sink,
        ),
        "default" => defer_arg_field(
            field,
            "default",
            ArgFieldKind::Default,
            raw,
            entity_id,
            rule_id,
            sink,
        ),
        _ => push_unknown_field(sink, field, entity_id, Some(rule_id)),
    }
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
    let mut resolved = ResolvedArgConstraints::default();
    for kind in &raw.order {
        if sink.is_full() {
            break;
        }
        match kind {
            ArgFieldKind::Optional => {
                if let Some(field) = raw.optional_field {
                    if is_rest {
                        push_constraint_error(
                            sink,
                            field.location(),
                            entity_id,
                            rule_id,
                            "Field optional is forbidden on arg rest.",
                        );
                    } else if let Some(flag) = extract_single_bare_word(field).and_then(parse_bool)
                    {
                        resolved.optional = flag;
                    } else {
                        push_meta_arg_error(
                            sink,
                            single_arg_or_field_span(field),
                            entity_id,
                            rule_id,
                            "Field optional must be bare true or false.",
                        );
                    }
                }
            }
            ArgFieldKind::MinArgs => {
                if let Some(field) = raw.min_args_field {
                    resolved.min_args = parse_rest_bound_field(
                        field, is_rest, "min_args", entity_id, rule_id, sink,
                    );
                }
            }
            ArgFieldKind::MaxArgs => {
                if let Some(field) = raw.max_args_field {
                    resolved.max_args = parse_rest_bound_field(
                        field, is_rest, "max_args", entity_id, rule_id, sink,
                    );
                }
            }
            ArgFieldKind::Range => {
                if let Some(field) = raw.range_field {
                    parse_range_constraint(
                        field,
                        primitive_type,
                        entity_id,
                        rule_id,
                        &mut resolved.int_range,
                        &mut resolved.float_range,
                        sink,
                    );
                }
            }
            ArgFieldKind::Length => {
                if let Some(field) = raw.length_field {
                    resolved.length_range =
                        parse_length_constraint(field, primitive_type, entity_id, rule_id, sink);
                }
            }
            ArgFieldKind::Values => {
                if let Some(field) = raw.values_field {
                    resolved.enum_values = parse_enum_values_constraint(
                        field,
                        primitive_type,
                        entity_id,
                        rule_id,
                        sink,
                    );
                }
            }
            ArgFieldKind::Default => resolved.has_default = true,
        }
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

/// Records a deferred singleton constraint field inside [`RawArgFields`].
fn defer_arg_field<'a>(
    field: &'a FieldNode,
    key: &'static str,
    kind: ArgFieldKind,
    raw: &mut RawArgFields<'a>,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) {
    if !raw.seen.insert(key) {
        push_duplicate_field(sink, field, entity_id, Some(rule_id));
        return;
    }
    match kind {
        ArgFieldKind::Default => raw.default_field = Some(field),
        ArgFieldKind::Length => raw.length_field = Some(field),
        ArgFieldKind::MaxArgs => raw.max_args_field = Some(field),
        ArgFieldKind::MinArgs => raw.min_args_field = Some(field),
        ArgFieldKind::Optional => raw.optional_field = Some(field),
        ArgFieldKind::Range => raw.range_field = Some(field),
        ArgFieldKind::Values => raw.values_field = Some(field),
    }
    raw.order.push(kind);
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
        let Some(raw) = bare_arg(token) else {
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
    if field.arguments.len() != 2 {
        push_meta_arg_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Field length requires exactly two bare integer bounds.",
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
            "Field length bounds must be valid bare integers.",
        );
        return None;
    };
    if max_val > i64::try_from(upper_ceiling).unwrap_or(i64::MAX) {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.argument_location(1),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Length maximum exceeds ceiling ({upper_ceiling})."),
        ));
        return None;
    }
    if min_val < lower_bound || max_val < lower_bound || min_val > max_val {
        push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Length bounds must satisfy type minimum <= min <= max.",
        );
        return None;
    }
    let (Ok(min_usize), Ok(max_usize)) = (usize::try_from(min_val), usize::try_from(max_val))
    else {
        return None;
    };
    Some(LengthRange {
        max: max_usize,
        min: min_usize,
    })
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
            if field.arguments.len() != 2 {
                push_meta_arg_error(
                    sink,
                    field.location(),
                    entity_id,
                    rule_id,
                    "Field range requires exactly two bare integer bounds.",
                );
                return;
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
                    "Integer range bounds must be valid bare integers.",
                );
                return;
            };
            if min_val > max_val {
                push_constraint_error(
                    sink,
                    field.location(),
                    entity_id,
                    rule_id,
                    "Range minimum must not exceed range maximum.",
                );
                return;
            }
            *int_range = Some(IntRange {
                max: max_val,
                min: min_val,
            });
        }
        PrimitiveType::Float => {
            if field.arguments.len() != 2 {
                push_meta_arg_error(
                    sink,
                    field.location(),
                    entity_id,
                    rule_id,
                    "Field range requires exactly two bare float bounds.",
                );
                return;
            }
            let (Some(min_val), Some(max_val)) = (
                bare_arg(&field.arguments[0]).and_then(parse_float),
                bare_arg(&field.arguments[1]).and_then(parse_float),
            ) else {
                push_meta_arg_error(
                    sink,
                    field.argument_location(0),
                    entity_id,
                    rule_id,
                    "Float range bounds must be valid bare finite floats.",
                );
                return;
            };
            if min_val > max_val {
                push_constraint_error(
                    sink,
                    field.location(),
                    entity_id,
                    rule_id,
                    "Range minimum must not exceed range maximum.",
                );
                return;
            }
            *float_range = Some(FloatRange {
                max: max_val,
                min: min_val,
            });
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
