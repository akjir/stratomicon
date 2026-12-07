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

/// Bitflag indicating `max_args` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_MAX_ARGS: u16 = 1 << 0;

/// Bitflag indicating `min_args` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_MIN_ARGS: u16 = 1 << 1;

/// Bitflag indicating `type` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_TYPE: u16 = 1 << 2;

/// Bitflag indicating `values` was encountered inside an `arg` Sub-Block.
pub(super) const SEEN_ARG_VALUES: u16 = 1 << 3;

/// Maximum number of distinct deferred singleton fields inside one `arg` Sub-Block.
const MAX_DEFERRED_ARG_FIELDS: usize = 7;

/// Bitflag indicating `default` was encountered inside an `arg` Sub-Block.
const SEEN_ARG_DEFAULT: u16 = 1 << 4;

/// Bitflag indicating `description` was encountered inside an `arg` Sub-Block.
const SEEN_ARG_DESCRIPTION: u16 = 1 << 5;

/// Total distinct singleton `SEEN_ARG_*` bitflags tracked in `u16`.
const SEEN_ARG_FLAG_COUNT: u32 = 9;

/// Bitflag indicating `length` was encountered inside an `arg` Sub-Block.
const SEEN_ARG_LENGTH: u16 = 1 << 6;

/// Bitflag indicating `optional` was encountered inside an `arg` Sub-Block.
const SEEN_ARG_OPTIONAL: u16 = 1 << 7;

/// Bitflag indicating `range` was encountered inside an `arg` Sub-Block.
const SEEN_ARG_RANGE: u16 = 1 << 8;

const _: () = assert!(SEEN_ARG_FLAG_COUNT <= u16::BITS);

/// Raw deferred fields captured while scanning an `arg` Sub-Block before `type` is resolved.
#[derive(Default)]
pub(super) struct RawArgFields<'a> {
    /// Captured `default` constraint field, evaluated after all value constraints resolve.
    pub(super) default_field: Option<&'a FieldNode>,
    /// Optional plain-text `description` parsed during the initial field scan.
    pub(super) description: Option<String>,
    /// Captured `max_args` field for `arg rest` span reporting.
    pub(super) max_args_field: Option<&'a FieldNode>,
    /// Captured `min_args` field for `arg rest` span reporting.
    pub(super) min_args_field: Option<&'a FieldNode>,
    /// Resolved primitive slot type from `type <primitive>`.
    pub(super) primitive_type: Option<PrimitiveType>,
    length_field: Option<&'a FieldNode>,
    optional_field: Option<&'a FieldNode>,
    order: [ArgFieldKind; MAX_DEFERRED_ARG_FIELDS],
    order_len: usize,
    range_field: Option<&'a FieldNode>,
    seen_flags: u16,
    values_field: Option<&'a FieldNode>,
}

impl RawArgFields<'_> {
    /// Returns true when the given `SEEN_ARG_*` singleton bitflag was already recorded.
    #[must_use]
    pub(super) const fn has_seen(&self, flag: u16) -> bool {
        (self.seen_flags & flag) != 0
    }

    /// Returns deferred constraint field kinds in declared source order.
    fn deferred_order(&self) -> &[ArgFieldKind] {
        self.order.get(..self.order_len).unwrap_or(&[])
    }

    /// Marks `flag` as seen and returns `true` when it was not previously set.
    fn mark_seen(&mut self, flag: u16) -> bool {
        if (self.seen_flags & flag) != 0 {
            return false;
        }
        self.seen_flags |= flag;
        true
    }

    /// Appends one deferred constraint kind onto the fixed-capacity stack order buffer.
    fn push_deferred(&mut self, kind: ArgFieldKind) {
        if let Some(slot) = self.order.get_mut(self.order_len) {
            *slot = kind;
            self.order_len = self.order_len.saturating_add(1);
        }
    }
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
#[derive(Clone, Copy, Default)]
enum ArgFieldKind {
    #[default]
    Default,
    Length,
    MaxArgs,
    MinArgs,
    Optional,
    Range,
    Values,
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
            if !raw.mark_seen(SEEN_ARG_TYPE) {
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
            if !raw.mark_seen(SEEN_ARG_DESCRIPTION) {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            raw.description = parse_description_field(field, entity_id, Some(rule_id), sink);
        }
        "optional" => defer_arg_field(
            field,
            SEEN_ARG_OPTIONAL,
            ArgFieldKind::Optional,
            raw,
            entity_id,
            rule_id,
            sink,
        ),
        "min_args" => defer_arg_field(
            field,
            SEEN_ARG_MIN_ARGS,
            ArgFieldKind::MinArgs,
            raw,
            entity_id,
            rule_id,
            sink,
        ),
        "max_args" => defer_arg_field(
            field,
            SEEN_ARG_MAX_ARGS,
            ArgFieldKind::MaxArgs,
            raw,
            entity_id,
            rule_id,
            sink,
        ),
        "range" => defer_arg_field(
            field,
            SEEN_ARG_RANGE,
            ArgFieldKind::Range,
            raw,
            entity_id,
            rule_id,
            sink,
        ),
        "length" => defer_arg_field(
            field,
            SEEN_ARG_LENGTH,
            ArgFieldKind::Length,
            raw,
            entity_id,
            rule_id,
            sink,
        ),
        "values" => defer_arg_field(
            field,
            SEEN_ARG_VALUES,
            ArgFieldKind::Values,
            raw,
            entity_id,
            rule_id,
            sink,
        ),
        "default" => defer_arg_field(
            field,
            SEEN_ARG_DEFAULT,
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

/// Records a deferred singleton constraint field inside [`RawArgFields`].
fn defer_arg_field<'a>(
    field: &'a FieldNode,
    flag: u16,
    kind: ArgFieldKind,
    raw: &mut RawArgFields<'a>,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) {
    if !raw.mark_seen(flag) {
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
    raw.push_deferred(kind);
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

/// Validates `range <min> <max>` for a `float` slot.
fn parse_float_range_constraint(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<FloatRange> {
    let [min_token, max_token] = field.arguments.as_slice() else {
        push_meta_arg_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Field range requires exactly two bare float bounds.",
        );
        return None;
    };
    let (Some(min_value), Some(max_value)) = (
        bare_arg(min_token).and_then(parse_float),
        bare_arg(max_token).and_then(parse_float),
    ) else {
        push_meta_arg_error(
            sink,
            field.argument_location(0),
            entity_id,
            rule_id,
            "Float range bounds must be valid bare finite floats.",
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
    Some(FloatRange {
        max: max_value,
        min: min_value,
    })
}

/// Validates `range <min> <max>` for an `int` slot.
fn parse_int_range_constraint(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<IntRange> {
    let [min_token, max_token] = field.arguments.as_slice() else {
        push_meta_arg_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Field range requires exactly two bare integer bounds.",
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
            "Integer range bounds must be valid bare integers.",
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
    Some(IntRange {
        max: max_value,
        min: min_value,
    })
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
        bare_arg(min_token).and_then(parse_int),
        bare_arg(max_token).and_then(parse_int),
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
            if let Some(parsed) = parse_int_range_constraint(field, entity_id, rule_id, sink) {
                *int_range = Some(parsed);
            }
        }
        PrimitiveType::Float => {
            if let Some(parsed) = parse_float_range_constraint(field, entity_id, rule_id, sink) {
                *float_range = Some(parsed);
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
