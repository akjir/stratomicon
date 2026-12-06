// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Meta-field and rule child sub-block parsers shared across `entity_rule`, `block_rule`, and
//! `sub_block_rule` (`STRAT-RULESET-005`).

use std::collections::BTreeSet;

use stratomicon_library::nom_base::model::{
    BlockNode, FieldNode, MAX_ARGS_PER_STMT, MAX_STMTS_PER_BLOCK,
};

use crate::arg_parser::{
    bare_arg, extract_single_bare_word, parse_description_field, parse_named_field_block,
    parse_wildcard_field_block, push_constraint_error, push_duplicate_field, push_meta_arg_error,
    single_arg_or_field_span, ErrorSink,
};
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::meta_parser::types::{
    RuleCommonFields, RuleFieldContainer, RulesetContext, SubBlockContainerFields,
};
use crate::model::{
    BlockRefBound, BlocksMode, RulesetOrigin, TargetSelector, UnknownMemberPolicy,
    MAX_FIELDS_PER_RULE, MAX_SUB_BLOCK_REFS_PER_RULE,
};
use crate::primitives::{
    is_reserved_directive, is_valid_lowercase_directive, is_validly_prefixed_directive, parse_int,
};

/// Parses `allow_block <dir> <min> <max>` or `sub_block <dir> <min> <max>`.
pub(super) fn parse_block_ref_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    refs: &mut Vec<BlockRefBound>,
    seen: &mut BTreeSet<String>,
    sink: &mut ErrorSink,
) {
    if refs.len() >= MAX_SUB_BLOCK_REFS_PER_RULE {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.location(),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            "Rule exceeds MAX_SUB_BLOCK_REFS_PER_RULE (64).",
        ));
        return;
    }
    if field.arguments.len() != 3 {
        push_meta_arg_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Block reference requires <directive> <min> <max>.",
        );
        return;
    }
    let Some(directive) =
        bare_arg(&field.arguments[0]).filter(|raw| is_valid_lowercase_directive(raw))
    else {
        push_meta_arg_error(
            sink,
            field.argument_location(0),
            entity_id,
            rule_id,
            "Block reference directive must match [a-z][a-z0-9_-]{0,63}.",
        );
        return;
    };
    let (Some(min_val), Some(max_val)) = (
        bare_arg(&field.arguments[1]).and_then(parse_int),
        bare_arg(&field.arguments[2]).and_then(parse_int),
    ) else {
        push_meta_arg_error(
            sink,
            field.argument_location(1),
            entity_id,
            rule_id,
            "Block reference cardinality bounds must be valid bare integers.",
        );
        return;
    };
    if max_val > i64::try_from(MAX_STMTS_PER_BLOCK).unwrap_or(2_048) {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.argument_location(2),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            "Block reference maximum exceeds MAX_STMTS_PER_BLOCK (2048).",
        ));
        return;
    }
    if min_val < 0 || max_val < 1 || min_val > max_val {
        push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Block reference bounds must satisfy 0 <= min <= max and max >= 1.",
        );
        return;
    }
    if !seen.insert(directive.to_owned()) {
        sink.push(CompileError::new(
            CompileErrorCode::DuplicateBlockRef,
            field.argument_location(0),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Duplicate block reference `{directive}`."),
        ));
        return;
    }
    if let (Ok(min), Ok(max)) = (usize::try_from(min_val), usize::try_from(max_val)) {
        refs.push(BlockRefBound {
            directive: directive.to_owned(),
            max,
            min,
        });
    }
}

/// Parses `blocks` or `sub_blocks` (`open` | `closed`).
pub(super) fn parse_blocks_mode_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<BlocksMode> {
    match extract_single_bare_word(field) {
        Some("open") => Some(BlocksMode::Open),
        Some("closed") => Some(BlocksMode::Closed),
        _ => {
            push_meta_arg_error(
                sink,
                single_arg_or_field_span(field),
                entity_id,
                rule_id,
                "Expected bare word open or closed.",
            );
            None
        }
    }
}

/// Parses a single positive integer bound (`max_stmts` or `max_blocks`).
pub(super) fn parse_bounded_positive_int(
    field: &FieldNode,
    ceiling: usize,
    label: &str,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<usize> {
    let Some(value) = extract_single_bare_word(field).and_then(parse_int) else {
        push_meta_arg_error(
            sink,
            single_arg_or_field_span(field),
            entity_id,
            rule_id,
            &format!("Field {label} must be a single bare integer."),
        );
        return None;
    };
    if value > i64::try_from(ceiling).unwrap_or(i64::MAX) {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.argument_location(0),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Field {label} exceeds base ceiling ({ceiling})."),
        ));
        return None;
    }
    if value < 1 {
        push_constraint_error(
            sink,
            field.argument_location(0),
            entity_id,
            rule_id,
            &format!("Field {label} must be >= 1."),
        );
        return None;
    }
    usize::try_from(value).ok()
}

/// Parses one common direct field (`directive`, `description`, `unknown_fields`, or `max_stmts`).
pub(super) fn parse_common_rule_field(
    field: &FieldNode,
    context: &RulesetContext<'_>,
    rule_id: &str,
    enforce_external_prefix: bool,
    common: &mut RuleCommonFields,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "directive" => {
            if !common.seen.insert("directive") {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            let Some(raw) = extract_single_bare_word(field) else {
                push_meta_arg_error(
                    sink,
                    single_arg_or_field_span(field),
                    context.entity_id,
                    rule_id,
                    "Rule field directive must be a single bare word.",
                );
                return;
            };
            if is_reserved_directive(raw) {
                sink.push(CompileError::new(
                    CompileErrorCode::ReservedDirective,
                    field.argument_location(0),
                    Some(context.entity_id.to_owned()),
                    Some(rule_id.to_owned()),
                    format!("Directive `{raw}` is reserved."),
                ));
                return;
            }
            if !is_valid_lowercase_directive(raw) {
                push_meta_arg_error(
                    sink,
                    field.argument_location(0),
                    context.entity_id,
                    rule_id,
                    "Target directive must match [a-z][a-z0-9_-]{0,63}.",
                );
                return;
            }
            if enforce_external_prefix && context.origin == Some(RulesetOrigin::External) {
                if let Some(namespace) = context.namespace {
                    if !is_validly_prefixed_directive(raw, namespace) {
                        sink.push(CompileError::new(
                            CompileErrorCode::InvalidDirectiveNamespace,
                            field.argument_location(0),
                            Some(context.entity_id.to_owned()),
                            Some(rule_id.to_owned()),
                            format!("External directive `{raw}` must start with `{namespace}_`."),
                        ));
                        return;
                    }
                }
            }
            common.directive = Some(raw.to_owned());
        }
        "description" => {
            if !common.seen.insert("description") {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            common.description =
                parse_description_field(field, context.entity_id, Some(rule_id), sink);
        }
        "unknown_fields" => {
            if !common.seen.insert("unknown_fields") {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            if let Some(policy) =
                parse_unknown_policy_field(field, context.entity_id, rule_id, sink)
            {
                common.unknown_fields = policy;
            }
        }
        "max_stmts" => {
            if !common.seen.insert("max_stmts") {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            common.max_stmts = parse_bounded_positive_int(
                field,
                MAX_STMTS_PER_BLOCK,
                "max_stmts",
                context.entity_id,
                rule_id,
                sink,
            );
        }
        _ => {}
    }
}

/// Parses one child Sub-Block (`field` or `any_field`) inside a Top-Level Rule Block.
pub(super) fn parse_rule_child_sub_block(
    sub: &BlockNode,
    entity_id: &str,
    rule_id: &str,
    container: &mut RuleFieldContainer,
    sink: &mut ErrorSink,
) {
    match sub.directive.as_str() {
        "field" => {
            if container.fields.len() >= MAX_FIELDS_PER_RULE {
                sink.push(CompileError::new(
                    CompileErrorCode::LimitExceeded,
                    sub.location(),
                    Some(entity_id.to_owned()),
                    Some(rule_id.to_owned()),
                    "Rule exceeds MAX_FIELDS_PER_RULE (128).",
                ));
                return;
            }
            if let Some(field_rule) = parse_named_field_block(
                sub,
                entity_id,
                rule_id,
                &mut container.seen_field_names,
                sink,
            ) {
                container.fields.push(field_rule);
            }
        }
        "any_field" => {
            if container.seen_any_field {
                sink.push(CompileError::new(
                    CompileErrorCode::DuplicateWildcardField,
                    sub.location(),
                    Some(entity_id.to_owned()),
                    Some(rule_id.to_owned()),
                    "Rule may declare at most one any_field block.",
                ));
                return;
            }
            container.seen_any_field = true;
            container.any_field = parse_wildcard_field_block(sub, entity_id, rule_id, sink);
        }
        _ => sink.push(CompileError::new(
            CompileErrorCode::UnknownMetaDirective,
            sub.location(),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Unknown rule sub-block directive `{}`.", sub.directive),
        )),
    }
}

/// Parses one `sub_blocks`, `sub_block`, or `unknown_sub_blocks` field on a block or sub-block rule.
pub(super) fn parse_sub_block_container_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    seen: &mut BTreeSet<&'static str>,
    sub_container: &mut SubBlockContainerFields,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "sub_blocks" => {
            if !seen.insert("sub_blocks") {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            sub_container.sub_blocks_mode =
                parse_blocks_mode_field(field, entity_id, rule_id, sink);
        }
        "sub_block" => parse_block_ref_field(
            field,
            entity_id,
            rule_id,
            &mut sub_container.sub_block_refs,
            &mut sub_container.seen_refs,
            sink,
        ),
        "unknown_sub_blocks" => {
            if !seen.insert("unknown_sub_blocks") {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            if let Some(policy) = parse_unknown_policy_field(field, entity_id, rule_id, sink) {
                sub_container.unknown_sub_blocks = Some((policy, field.location()));
            }
        }
        _ => {}
    }
}

/// Parses `applies_to` or `parent` (`*` or `1..=64` unique lowercase directives).
pub(super) fn parse_target_selector_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<TargetSelector> {
    if field.arguments.len() > MAX_ARGS_PER_STMT {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.location(),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            "Target list exceeds MAX_ARGS_PER_STMT (64).",
        ));
        return None;
    }
    if field.arguments.is_empty() {
        push_meta_arg_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Target selector requires at least one bare directive or *.",
        );
        return None;
    }

    let mut seen = BTreeSet::new();
    let mut has_wildcard = false;
    let mut targets = Vec::with_capacity(field.arguments.len());
    for (index, token) in field.arguments.iter().enumerate() {
        let Some(raw) = bare_arg(token) else {
            push_meta_arg_error(
                sink,
                field.argument_location(index),
                entity_id,
                rule_id,
                "Target selector entries must be unquoted bare words.",
            );
            return None;
        };
        if raw == "*" {
            has_wildcard = true;
            continue;
        }
        if !is_valid_lowercase_directive(raw) {
            push_meta_arg_error(
                sink,
                field.argument_location(index),
                entity_id,
                rule_id,
                "Target directive must be * or match [a-z][a-z0-9_-]{0,63}.",
            );
            return None;
        }
        if !seen.insert(raw) {
            push_constraint_error(
                sink,
                field.argument_location(index),
                entity_id,
                rule_id,
                &format!("Duplicate target directive `{raw}`."),
            );
            return None;
        }
        targets.push(raw.to_owned());
    }

    if has_wildcard {
        if field.arguments.len() > 1 {
            push_constraint_error(
                sink,
                field.location(),
                entity_id,
                rule_id,
                "Wildcard * must not be combined or duplicated in target lists.",
            );
            return None;
        }
        return Some(TargetSelector::Wildcard);
    }
    Some(TargetSelector::Explicit(targets))
}

/// Parses `unknown_fields`, `unknown_blocks`, or `unknown_sub_blocks` (`preserve` | `warn` | `reject`).
pub(super) fn parse_unknown_policy_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<UnknownMemberPolicy> {
    match extract_single_bare_word(field) {
        Some("preserve") => Some(UnknownMemberPolicy::Preserve),
        Some("warn") => Some(UnknownMemberPolicy::Warn),
        Some("reject") => Some(UnknownMemberPolicy::Reject),
        _ => {
            push_meta_arg_error(
                sink,
                single_arg_or_field_span(field),
                entity_id,
                rule_id,
                "Unknown-member policy must be preserve, warn, or reject.",
            );
            None
        }
    }
}
