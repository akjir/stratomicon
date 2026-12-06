// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `STRAT-RULESET 0.5.0` `field`, `any_field`, and `arg` slot/constraint meta-parser plus
//! shared [`ErrorSink`] and low-level meta-field helpers (`STRAT-RULESET-006`, `STRAT-RULESET-009`).

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::is_valid_directive_name;
use stratomicon_library::nom_base::model::{
    ArgumentToken, BlockMember, BlockNode, FieldNode, SourceSpan, MAX_ARGS_PER_STMT,
    MAX_STMTS_PER_BLOCK,
};

use crate::ruleset::diagnostics::{CompileError, CompileErrorCode};
use crate::ruleset::model::{
    ArgSlotKind, ArgSlotParts, ArgSlotRule, DefaultValue, FieldRule, FieldRuleParts, FloatRange,
    IntRange, LengthRange, PrimitiveType, WildcardFieldRule, WildcardFieldRuleParts,
    MAX_DESCRIPTION_SCALARS, MAX_ENUM_VALUES, MAX_IDENT_LENGTH_BYTES, MAX_STRING_LENGTH_SCALARS,
    MAX_URL_BYTES,
};
use crate::ruleset::primitives::{parse_bool, parse_default_value, parse_float, parse_int};

/// Bounded error collector shared by fail-fast `compile` (`cap = 1`) and `check_ruleset` (`cap = 256`).
pub(crate) struct ErrorSink {
    errors: Vec<CompileError>,
    max_errors: usize,
}

impl ErrorSink {
    /// Creates an empty [`ErrorSink`] bounded to at most `max_errors` entries.
    #[must_use]
    pub(crate) fn new(max_errors: usize) -> Self {
        Self {
            errors: Vec::new(),
            max_errors,
        }
    }

    /// Returns true when at least one error was recorded.
    #[must_use]
    pub(crate) fn has_errors(&self) -> bool {
        !self.errors.is_empty()
    }

    /// Consumes the sink and returns all recorded [`CompileError`]s in order.
    #[must_use]
    pub(crate) fn into_errors(self) -> Vec<CompileError> {
        self.errors
    }

    /// Returns true when the error cap has been reached and scanning should stop.
    #[must_use]
    pub(crate) fn is_full(&self) -> bool {
        self.errors.len() >= self.max_errors
    }

    /// Appends `error` unless the cap is already reached.
    pub(crate) fn push(&mut self, error: CompileError) {
        if self.errors.len() < self.max_errors {
            self.errors.push(error);
        }
    }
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

/// Collected `arg` sub-blocks inside one `field` or `any_field` rule.
#[derive(Default)]
struct CollectedArgSlots {
    declared_fixed: BTreeMap<u8, SourceSpan>,
    declared_rest: Option<SourceSpan>,
    fixed_slots: BTreeMap<u8, ParsedArgSlot>,
    rest_slot: Option<ParsedArgSlot>,
    seen_any_arg: bool,
}

/// Resolved constraints accumulated while evaluating one `arg` Sub-Block.
#[derive(Default)]
struct ResolvedArgConstraints {
    enum_values: Vec<String>,
    float_range: Option<FloatRange>,
    has_default: bool,
    int_range: Option<IntRange>,
    length_range: Option<LengthRange>,
    max_args: Option<i64>,
    min_args: Option<i64>,
    optional: bool,
}

/// Parsed `arg` slot with source span for cross-slot compatibility checks.
struct ParsedArgSlot {
    slot: ArgSlotRule,
    span: SourceSpan,
}

/// Raw deferred fields captured while scanning an `arg` Sub-Block before `type` is resolved.
#[derive(Default)]
struct RawArgFields<'a> {
    default_field: Option<&'a FieldNode>,
    description: Option<String>,
    length_field: Option<&'a FieldNode>,
    max_args_field: Option<&'a FieldNode>,
    min_args_field: Option<&'a FieldNode>,
    optional_field: Option<&'a FieldNode>,
    order: Vec<ArgFieldKind>,
    primitive_type: Option<PrimitiveType>,
    range_field: Option<&'a FieldNode>,
    seen: BTreeSet<&'static str>,
    values_field: Option<&'a FieldNode>,
}

/// Extracts a borrowed bare-word slice from an [`ArgumentToken`].
#[must_use]
pub(crate) fn bare_arg(token: &ArgumentToken) -> Option<&str> {
    match token {
        ArgumentToken::BareWord(raw) => Some(raw.as_str()),
        ArgumentToken::QuotedString(_) => None,
    }
}

/// Extracts a single bare word when `field` carries exactly one `BareWord` argument.
#[must_use]
pub(crate) fn extract_single_bare_word(field: &FieldNode) -> Option<&str> {
    if field.arguments.len() != 1 {
        return None;
    }
    bare_arg(&field.arguments[0])
}

/// Parses `description "<text>"` (`1..=512` Unicode scalars).
pub(crate) fn parse_description_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: Option<&str>,
    sink: &mut ErrorSink,
) -> Option<String> {
    if field.arguments.len() != 1 {
        sink.push(CompileError::new(
            CompileErrorCode::InvalidMetaArgument,
            field.location(),
            Some(entity_id.to_owned()),
            rule_id.map(str::to_owned),
            "Field description requires a single quoted string.",
        ));
        return None;
    }
    let ArgumentToken::QuotedString(text) = &field.arguments[0] else {
        sink.push(CompileError::new(
            CompileErrorCode::InvalidMetaArgument,
            field.argument_location(0),
            Some(entity_id.to_owned()),
            rule_id.map(str::to_owned),
            "Field description must be a quoted string.",
        ));
        return None;
    };
    let scalar_count = text.chars().count();
    if scalar_count == 0 {
        sink.push(CompileError::new(
            CompileErrorCode::InvalidMetaArgument,
            field.argument_location(0),
            Some(entity_id.to_owned()),
            rule_id.map(str::to_owned),
            "Field description must not be empty.",
        ));
        return None;
    }
    if scalar_count > MAX_DESCRIPTION_SCALARS {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.argument_location(0),
            Some(entity_id.to_owned()),
            rule_id.map(str::to_owned),
            "Field description exceeds MAX_DESCRIPTION_SCALARS (512).",
        ));
        return None;
    }
    Some(text.clone())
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

/// Records an `InvalidRuleConstraint` error on a rule block.
pub(crate) fn push_constraint_error(
    sink: &mut ErrorSink,
    span: SourceSpan,
    entity_id: &str,
    rule_id: &str,
    message: &str,
) {
    sink.push(CompileError::new(
        CompileErrorCode::InvalidRuleConstraint,
        span,
        Some(entity_id.to_owned()),
        Some(rule_id.to_owned()),
        message,
    ));
}

/// Records a `DuplicateMetaField` error.
pub(crate) fn push_duplicate_field(
    sink: &mut ErrorSink,
    field: &FieldNode,
    entity_id: &str,
    rule_id: Option<&str>,
) {
    sink.push(CompileError::new(
        CompileErrorCode::DuplicateMetaField,
        field.location(),
        Some(entity_id.to_owned()),
        rule_id.map(str::to_owned),
        format!("Duplicate singleton meta-field `{}`.", field.name),
    ));
}

/// Records an `InvalidMetaArgument` error on a rule block.
pub(crate) fn push_meta_arg_error(
    sink: &mut ErrorSink,
    span: SourceSpan,
    entity_id: &str,
    rule_id: &str,
    message: &str,
) {
    sink.push(CompileError::new(
        CompileErrorCode::InvalidMetaArgument,
        span,
        Some(entity_id.to_owned()),
        Some(rule_id.to_owned()),
        message,
    ));
}

/// Records a `MissingMetaField` error.
pub(crate) fn push_missing_field(
    sink: &mut ErrorSink,
    span: SourceSpan,
    entity_id: &str,
    rule_id: Option<&str>,
    field_name: &str,
) {
    sink.push(CompileError::new(
        CompileErrorCode::MissingMetaField,
        span,
        Some(entity_id.to_owned()),
        rule_id.map(str::to_owned),
        format!("Missing required meta-field `{field_name}`."),
    ));
}

/// Records an `UnknownMetaDirective` error for a Field statement.
pub(crate) fn push_unknown_field(
    sink: &mut ErrorSink,
    field: &FieldNode,
    entity_id: &str,
    rule_id: Option<&str>,
) {
    sink.push(CompileError::new(
        CompileErrorCode::UnknownMetaDirective,
        field.location(),
        Some(entity_id.to_owned()),
        rule_id.map(str::to_owned),
        format!("Unknown meta-field `{}`.", field.name),
    ));
}

/// Returns argument 0's span for single-argument fields, or the field span on wrong arity.
#[must_use]
pub(crate) fn single_arg_or_field_span(field: &FieldNode) -> SourceSpan {
    if field.arguments.len() == 1 {
        field.argument_location(0)
    } else {
        field.location()
    }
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

/// Evaluates deferred constraint fields on an `arg` Sub-Block in declared source order.
fn resolve_arg_constraints(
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

/// Captures one direct field inside an `arg` Sub-Block, checking unknown/duplicate fields immediately.
fn record_raw_arg_field<'a>(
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

/// Validates `default <value>` against slot kind, type, and active value constraints (`STRAT-RULESET-009`).
fn parse_default_constraint(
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

/// Validates `arg rest` `(min_args, max_args)` ceilings and ordering (`STRAT-RULESET-006`).
fn validate_rest_bounds(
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
