// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Meta-field and rule child sub-block parsers shared across `entity_rule`, `block_rule`, and
//! `sub_block_rule` (`STRAT-RULESET-005`).

use std::collections::BTreeSet;

use stratomicon_library::nom_base::model::{
    ArgumentToken, BlockMember, BlockNode, FieldNode, MAX_ARGS_PER_STMT, MAX_STMTS_PER_BLOCK,
};

use crate::arg_parser::{
    extract_single_bare_word, parse_description_field, parse_named_field_block,
    parse_wildcard_field_block, push_constraint_error, push_duplicate_field, push_meta_arg_error,
    single_arg_or_field_span, ErrorSink,
};
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::meta_parser::types::{
    PrescannedBlocksMode, RuleCommonFields, RuleFieldContainer, RulesetContext,
    SubBlockContainerFields, SEEN_RULE_DESCRIPTION, SEEN_RULE_DIRECTIVE, SEEN_RULE_EMBED_BLOCKS,
    SEEN_RULE_MAX_STMTS, SEEN_RULE_SUB_BLOCKS, SEEN_RULE_UNKNOWN_FIELDS,
    SEEN_RULE_UNKNOWN_SUB_BLOCKS,
};
use crate::model::{
    BlockRefBound, BlocksMode, RulesetOrigin, TargetSelector, UnknownMemberPolicy,
    MAX_FIELDS_PER_RULE, MAX_SUB_BLOCK_REFS_PER_RULE,
};
use crate::primitives::{
    bare_word, is_reserved_directive, is_valid_lowercase_directive, is_validly_prefixed_directive,
    parse_bool, parse_int,
};

/// Outcome of validating one token inside an `applies_to` or `parent` target list.
enum ParsedTargetToken<'a> {
    /// Explicit valid lowercase directive target.
    Directive(&'a str),
    /// Universal `*` wildcard token.
    Wildcard,
}

/// Parses `allow_block <dir> <min> <max>` or `sub_block <dir> <min> <max>`.
pub(super) fn parse_block_ref_field<'a>(
    field: &'a FieldNode,
    entity_id: &str,
    rule_id: &str,
    encountered: &mut usize,
    refs: &mut Vec<BlockRefBound>,
    seen: &mut BTreeSet<&'a str>,
    sink: &mut ErrorSink,
) {
    if *encountered >= MAX_SUB_BLOCK_REFS_PER_RULE {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.location(),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            "Rule exceeds MAX_SUB_BLOCK_REFS_PER_RULE (64).",
        ));
        return;
    }
    *encountered = encountered.saturating_add(1);

    let [directive_token, min_token, max_token] = field.arguments.as_slice() else {
        push_meta_arg_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Block reference requires <directive> <min> <max>.",
        );
        return;
    };
    let Some(directive) =
        bare_word(directive_token).filter(|raw| is_valid_lowercase_directive(raw))
    else {
        push_meta_arg_error(
            sink,
            field.argument_location(0),
            entity_id,
            rule_id,
            "Block reference directive must be a valid lowercase directive (<seg> or <seg>::<seg>, 1..=64 bytes).",
        );
        return;
    };
    if !seen.insert(directive) {
        sink.push(CompileError::new(
            CompileErrorCode::DuplicateBlockRef,
            field.argument_location(0),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Duplicate block reference `{directive}`."),
        ));
        return;
    }
    let Some(min_value) = bare_word(min_token).and_then(parse_int) else {
        push_meta_arg_error(
            sink,
            field.argument_location(1),
            entity_id,
            rule_id,
            "Block reference cardinality bounds must be valid bare integers.",
        );
        return;
    };
    let Some(max_value) = bare_word(max_token).and_then(parse_int) else {
        push_meta_arg_error(
            sink,
            field.argument_location(2),
            entity_id,
            rule_id,
            "Block reference cardinality bounds must be valid bare integers.",
        );
        return;
    };
    if max_value > i64::try_from(MAX_STMTS_PER_BLOCK).unwrap_or(2_048) {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.argument_location(2),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            "Block reference maximum exceeds MAX_STMTS_PER_BLOCK (2048).",
        ));
        return;
    }
    if min_value < 0 || max_value < 1 || min_value > max_value {
        push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Block reference bounds must satisfy 0 <= min <= max and max >= 1.",
        );
        return;
    }
    if let (Ok(min), Ok(max)) = (usize::try_from(min_value), usize::try_from(max_value)) {
        refs.push(BlockRefBound {
            directive: directive.to_owned(),
            max,
            min,
        });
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
            if !common.mark_seen(SEEN_RULE_DIRECTIVE) {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            common.directive =
                parse_rule_directive_field(field, context, rule_id, enforce_external_prefix, sink);
        }
        "description" => {
            if !common.mark_seen(SEEN_RULE_DESCRIPTION) {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            common.description =
                parse_description_field(field, context.entity_id, Some(rule_id), sink);
        }
        "unknown_fields" => {
            if !common.mark_seen(SEEN_RULE_UNKNOWN_FIELDS) {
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
            if !common.mark_seen(SEEN_RULE_MAX_STMTS) {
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
pub(super) fn parse_rule_child_sub_block<'a>(
    sub_block: &'a BlockNode,
    entity_id: &str,
    rule_id: &str,
    container: &mut RuleFieldContainer<'a>,
    sink: &mut ErrorSink,
) {
    match sub_block.directive.as_str() {
        "field" => {
            if container.encountered_fields >= MAX_FIELDS_PER_RULE {
                sink.push(CompileError::new(
                    CompileErrorCode::LimitExceeded,
                    sub_block.location(),
                    Some(entity_id.to_owned()),
                    Some(rule_id.to_owned()),
                    "Rule exceeds MAX_FIELDS_PER_RULE (128).",
                ));
                return;
            }
            container.encountered_fields = container.encountered_fields.saturating_add(1);
            if let Some(field_rule) = parse_named_field_block(
                sub_block,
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
                    sub_block.location(),
                    Some(entity_id.to_owned()),
                    Some(rule_id.to_owned()),
                    "Rule may declare at most one any_field block.",
                ));
                return;
            }
            container.seen_any_field = true;
            container.any_field = parse_wildcard_field_block(sub_block, entity_id, rule_id, sink);
        }
        _ => sink.push(CompileError::new(
            CompileErrorCode::UnknownMetaDirective,
            sub_block.location(),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!(
                "Unknown rule sub-block directive `{}`.",
                sub_block.directive
            ),
        )),
    }
}

/// Parses one `embed_blocks`, `sub_blocks`, `sub_block`, or `unknown_sub_blocks` field on a block
/// or sub-block rule.
pub(super) fn parse_sub_block_container_field<'a>(
    field: &'a FieldNode,
    entity_id: &str,
    rule_id: &str,
    common: &mut RuleCommonFields,
    sub_container: &mut SubBlockContainerFields<'a>,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "embed_blocks" => {
            if !common.mark_seen(SEEN_RULE_EMBED_BLOCKS) {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            if matches!(
                sub_container.prescanned_mode,
                PrescannedBlocksMode::Omitted | PrescannedBlocksMode::Valid(BlocksMode::Closed)
            ) {
                push_constraint_error(
                    sink,
                    field.location(),
                    entity_id,
                    rule_id,
                    "Field embed_blocks is forbidden when sub_blocks is closed.",
                );
                return;
            }
            if let Some(enabled) = extract_single_bare_word(field).and_then(parse_bool) {
                sub_container.embed_blocks = enabled;
            } else {
                push_meta_arg_error(
                    sink,
                    single_arg_or_field_span(field),
                    entity_id,
                    rule_id,
                    "Field embed_blocks must be bare true or false.",
                );
            }
        }
        "sub_blocks" => {
            if !common.mark_seen(SEEN_RULE_SUB_BLOCKS) {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            validate_prescanned_blocks_mode(
                field,
                sub_container.prescanned_mode,
                entity_id,
                rule_id,
                sink,
            );
        }
        "sub_block" => parse_block_ref_field(
            field,
            entity_id,
            rule_id,
            &mut sub_container.encountered_refs,
            &mut sub_container.sub_block_refs,
            &mut sub_container.seen_refs,
            sink,
        ),
        "unknown_sub_blocks" => {
            if !common.mark_seen(SEEN_RULE_UNKNOWN_SUB_BLOCKS) {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            if matches!(
                sub_container.prescanned_mode,
                PrescannedBlocksMode::Omitted | PrescannedBlocksMode::Valid(BlocksMode::Closed)
            ) {
                push_constraint_error(
                    sink,
                    field.location(),
                    entity_id,
                    rule_id,
                    "Field unknown_sub_blocks is forbidden when sub_blocks is closed.",
                );
                return;
            }
            if let Some(policy) = parse_unknown_policy_field(field, entity_id, rule_id, sink) {
                sub_container.unknown_sub_blocks = policy;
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
        match parse_one_target_selector_token(
            field, index, token, entity_id, rule_id, &mut seen, sink,
        )? {
            ParsedTargetToken::Directive(directive) => targets.push(directive.to_owned()),
            ParsedTargetToken::Wildcard => has_wildcard = true,
        }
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

/// Silently resolves the first `field_name` (`blocks` or `sub_blocks`) direct field on a rule block.
#[must_use]
pub(super) fn prescan_blocks_mode(
    children: &[BlockMember],
    field_name: &str,
) -> PrescannedBlocksMode {
    for member in children {
        let BlockMember::Field(field) = member else {
            continue;
        };
        if field.name == field_name {
            return match extract_single_bare_word(field) {
                Some("open") => PrescannedBlocksMode::Valid(BlocksMode::Open),
                Some("closed") => PrescannedBlocksMode::Valid(BlocksMode::Closed),
                _ => PrescannedBlocksMode::Invalid,
            };
        }
    }
    PrescannedBlocksMode::Omitted
}

/// Emits `InvalidMetaArgument` in source order when the first `blocks` or `sub_blocks` field failed pre-scan.
pub(super) fn validate_prescanned_blocks_mode(
    field: &FieldNode,
    prescanned_mode: PrescannedBlocksMode,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) {
    if prescanned_mode == PrescannedBlocksMode::Invalid {
        push_meta_arg_error(
            sink,
            single_arg_or_field_span(field),
            entity_id,
            rule_id,
            "Expected bare word open or closed.",
        );
    }
}

/// Parses and deduplicates one token inside an `applies_to` or `parent` argument list.
fn parse_one_target_selector_token<'a>(
    field: &FieldNode,
    index: usize,
    token: &'a ArgumentToken,
    entity_id: &str,
    rule_id: &str,
    seen: &mut BTreeSet<&'a str>,
    sink: &mut ErrorSink,
) -> Option<ParsedTargetToken<'a>> {
    let Some(raw) = bare_word(token) else {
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
        return Some(ParsedTargetToken::Wildcard);
    }
    if !is_valid_lowercase_directive(raw) {
        push_meta_arg_error(
            sink,
            field.argument_location(index),
            entity_id,
            rule_id,
            "Target directive must be * or a valid lowercase directive (<seg> or <seg>::<seg>, 1..=64 bytes).",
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
    Some(ParsedTargetToken::Directive(raw))
}

/// Validates `directive <name>` syntax, reserved keywords, and External namespace prefixing.
fn parse_rule_directive_field(
    field: &FieldNode,
    context: &RulesetContext<'_>,
    rule_id: &str,
    enforce_external_prefix: bool,
    sink: &mut ErrorSink,
) -> Option<String> {
    let Some(raw) = extract_single_bare_word(field) else {
        push_meta_arg_error(
            sink,
            single_arg_or_field_span(field),
            context.entity_id,
            rule_id,
            "Rule field directive must be a single bare word.",
        );
        return None;
    };
    if is_reserved_directive(raw) {
        sink.push(CompileError::new(
            CompileErrorCode::ReservedDirective,
            field.argument_location(0),
            Some(context.entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Directive `{raw}` is reserved."),
        ));
        return None;
    }
    if !is_valid_lowercase_directive(raw) {
        push_meta_arg_error(
            sink,
            field.argument_location(0),
            context.entity_id,
            rule_id,
            "Target directive must be a valid lowercase directive (<seg> or <seg>::<seg>, 1..=64 bytes).",
        );
        return None;
    }
    if context.origin == Some(RulesetOrigin::Core) && raw.contains("::") {
        sink.push(CompileError::new(
            CompileErrorCode::InvalidDirectiveNamespace,
            field.argument_location(0),
            Some(context.entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Core directive `{raw}` must be unprefixed and must not contain `::`."),
        ));
        return None;
    }
    if enforce_external_prefix && context.origin == Some(RulesetOrigin::External) {
        if let Some(namespace) = context.namespace {
            if !is_validly_prefixed_directive(raw, namespace) {
                sink.push(CompileError::new(
                    CompileErrorCode::InvalidDirectiveNamespace,
                    field.argument_location(0),
                    Some(context.entity_id.to_owned()),
                    Some(rule_id.to_owned()),
                    format!("External directive `{raw}` must start with `{namespace}::`."),
                ));
                return None;
            }
        }
    }
    Some(raw.to_owned())
}

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;

    use stratomicon_library::nom_base::parser::parse_nom_base_str;

    use crate::compiler::check_ruleset;
    use crate::diagnostics::CompileErrorCode;
    use crate::model::{
        RulesetOrigin, MAX_FIELDS_PER_RULE, MAX_RULES_PER_RULESET, MAX_SUB_BLOCK_REFS_PER_RULE,
    };

    #[test]
    fn duplicate_block_ref_is_detected_even_when_earlier_or_later_entry_has_invalid_bounds() {
        let earlier_invalid_bounds = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks closed
        allow_block sec 5 1
        allow_block sec 0 2
    }
}
";
        let earlier_ast = parse_nom_base_str(earlier_invalid_bounds).expect("valid L1");
        let earlier_errors = check_ruleset(&earlier_ast, Some((RulesetOrigin::Core, "core")))
            .expect_err("must fail");
        let earlier_pairs: Vec<(CompileErrorCode, usize)> = earlier_errors
            .iter()
            .map(|error| (error.code, error.line))
            .collect();
        assert_eq!(
            earlier_pairs,
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 9),
                (CompileErrorCode::DuplicateBlockRef, 10),
            ],
            "duplicate allow_block directive after invalid bounds must still emit DuplicateBlockRef; got {earlier_errors:?}"
        );

        let later_invalid_bounds = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    block_rule b1 2026-12-05T12:00:00Z {
        directive sec
        applies_to doc
        sub_blocks closed
        sub_block item 0 1
        sub_block item 5 1
    }
}
";
        let later_ast = parse_nom_base_str(later_invalid_bounds).expect("valid L1");
        let later_errors =
            check_ruleset(&later_ast, Some((RulesetOrigin::Core, "core"))).expect_err("must fail");
        let later_pairs: Vec<(CompileErrorCode, usize)> = later_errors
            .iter()
            .map(|error| (error.code, error.line))
            .collect();
        assert_eq!(
            later_pairs,
            vec![(CompileErrorCode::DuplicateBlockRef, 11)],
            "duplicate sub_block directive with invalid bounds must emit DuplicateBlockRef; got {later_errors:?}"
        );

        let invalid_max_token = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks closed
        allow_block sec 0 bogus
        allow_block sec 0 2
    }
}
";
        let invalid_max_ast = parse_nom_base_str(invalid_max_token).expect("valid L1");
        let invalid_max_errors =
            check_ruleset(&invalid_max_ast, Some((RulesetOrigin::Core, "core")))
                .expect_err("must fail");
        let invalid_max_triples: Vec<(CompileErrorCode, usize, usize)> = invalid_max_errors
            .iter()
            .map(|error| (error.code, error.line, error.column))
            .collect();
        assert_eq!(
            invalid_max_triples,
            vec![
                (CompileErrorCode::InvalidMetaArgument, 9, 27),
                (CompileErrorCode::DuplicateBlockRef, 10, 21),
            ],
            "invalid max_token must anchor at argument 2 column and still track directive for DuplicateBlockRef; got {invalid_max_errors:?}"
        );

        let invalid_min_and_limit = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks closed
        allow_block alpha bad 1
        allow_block alpha 0 1
        allow_block beta 0 9999
        allow_block beta 0 1
    }
}
";
        let min_limit_ast = parse_nom_base_str(invalid_min_and_limit).expect("valid L1");
        let min_limit_errors = check_ruleset(&min_limit_ast, Some((RulesetOrigin::Core, "core")))
            .expect_err("must fail");
        let min_limit_triples: Vec<(CompileErrorCode, usize, usize)> = min_limit_errors
            .iter()
            .map(|error| (error.code, error.line, error.column))
            .collect();
        assert_eq!(
            min_limit_triples,
            vec![
                (CompileErrorCode::InvalidMetaArgument, 9, 27),
                (CompileErrorCode::DuplicateBlockRef, 10, 21),
                (CompileErrorCode::LimitExceeded, 11, 28),
                (CompileErrorCode::DuplicateBlockRef, 12, 21),
            ],
            "invalid min_token and over-ceiling max_token must anchor accurately and still track DuplicateBlockRef; got {min_limit_errors:?}"
        );
    }

    #[test]
    fn encountered_caps_cannot_be_bypassed_by_invalid_entries() {
        // Case 1: MAX_SUB_BLOCK_REFS_PER_RULE on entity_rule allow_block with invalid entries.
        let mut allow_blocks_source = String::from(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks closed\n",
        );
        let _ = writeln!(allow_blocks_source, "        allow_block bad_bounds 5 1");
        for index in 1..=MAX_SUB_BLOCK_REFS_PER_RULE {
            let _ = writeln!(allow_blocks_source, "        allow_block b{index} 0 1");
        }
        allow_blocks_source.push_str("    }\n}\n");
        let allow_blocks_ast = parse_nom_base_str(&allow_blocks_source).expect("valid L1");
        let allow_errors = check_ruleset(&allow_blocks_ast, Some((RulesetOrigin::Core, "core")))
            .expect_err(
                "MAX_SUB_BLOCK_REFS_PER_RULE + 1 encountered allow_block entries must fail",
            );
        assert!(
            allow_errors
                .iter()
                .any(|error| error.code == CompileErrorCode::LimitExceeded),
            "invalid allow_block entries must count toward MAX_SUB_BLOCK_REFS_PER_RULE; got {allow_errors:?}"
        );

        // Case 2: MAX_SUB_BLOCK_REFS_PER_RULE on block_rule sub_block with invalid entries.
        let mut sub_blocks_source = String::from(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    block_rule b1 2026-12-05T12:00:00Z {\n        directive item\n        applies_to *\n        sub_blocks closed\n",
        );
        let _ = writeln!(sub_blocks_source, "        sub_block bad_bounds 5 1");
        for index in 1..=MAX_SUB_BLOCK_REFS_PER_RULE {
            let _ = writeln!(sub_blocks_source, "        sub_block s{index} 0 1");
        }
        sub_blocks_source.push_str("    }\n}\n");
        let sub_blocks_ast = parse_nom_base_str(&sub_blocks_source).expect("valid L1");
        let sub_errors = check_ruleset(&sub_blocks_ast, Some((RulesetOrigin::Core, "core")))
            .expect_err("MAX_SUB_BLOCK_REFS_PER_RULE + 1 encountered sub_block entries must fail");
        assert!(
            sub_errors
                .iter()
                .any(|error| error.code == CompileErrorCode::LimitExceeded),
            "invalid sub_block entries must count toward MAX_SUB_BLOCK_REFS_PER_RULE; got {sub_errors:?}"
        );

        // Case 3: MAX_FIELDS_PER_RULE with an invalid field sub-block among encountered entries.
        let mut fields_source = String::from(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n",
        );
        fields_source.push_str("        field f_bad {\n            name bad_field\n        }\n");
        for index in 1..=MAX_FIELDS_PER_RULE {
            let _ = write!(
                fields_source,
                "        field f{index} {{\n            name k{index}\n            cardinality 0 1\n            arg 1 {{\n                type int\n            }}\n        }}\n"
            );
        }
        fields_source.push_str("    }\n}\n");
        let fields_ast = parse_nom_base_str(&fields_source).expect("valid L1");
        let field_errors = check_ruleset(&fields_ast, Some((RulesetOrigin::Core, "core")))
            .expect_err("MAX_FIELDS_PER_RULE + 1 encountered field sub-blocks must fail");
        assert!(
            field_errors
                .iter()
                .any(|error| error.code == CompileErrorCode::LimitExceeded),
            "invalid field sub-blocks must count toward MAX_FIELDS_PER_RULE; got {field_errors:?}"
        );

        // Case 4: Parity check with MAX_RULES_PER_RULESET when an earlier rule is invalid.
        let mut rules_source = String::from(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n",
        );
        rules_source.push_str("    entity_rule r_bad 2026-12-05T12:00:00Z {\n    }\n");
        for index in 1..=MAX_RULES_PER_RULESET {
            let _ = write!(
                rules_source,
                "    entity_rule r{index} 2026-12-05T12:00:00Z {{\n        directive ent{index}\n        blocks open\n    }}\n"
            );
        }
        rules_source.push_str("}\n");
        let rules_ast = parse_nom_base_str(&rules_source).expect("valid L1");
        let rule_errors = check_ruleset(&rules_ast, Some((RulesetOrigin::Core, "core")))
            .expect_err("MAX_RULES_PER_RULESET + 1 encountered rules must fail");
        assert!(
            rule_errors
                .iter()
                .any(|error| error.code == CompileErrorCode::LimitExceeded),
            "invalid rules must count toward MAX_RULES_PER_RULESET; got {rule_errors:?}"
        );
    }

    #[test]
    fn exact_cap_boundaries_succeed_for_rules_fields_and_block_refs() {
        let mut exact_allow_blocks = String::from(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks closed\n",
        );
        for index in 0..MAX_SUB_BLOCK_REFS_PER_RULE {
            let _ = writeln!(exact_allow_blocks, "        allow_block b{index} 0 1");
        }
        exact_allow_blocks.push_str("    }\n}\n");
        let allow_ast = parse_nom_base_str(&exact_allow_blocks).expect("valid L1");
        assert!(check_ruleset(&allow_ast, Some((RulesetOrigin::Core, "core"))).is_ok());

        let mut exact_fields = String::from(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n",
        );
        for index in 0..MAX_FIELDS_PER_RULE {
            let _ = write!(
                exact_fields,
                "        field f{index} {{\n            name k{index}\n            cardinality 0 1\n            arg 1 {{\n                type int\n            }}\n        }}\n"
            );
        }
        exact_fields.push_str("    }\n}\n");
        let fields_ast = parse_nom_base_str(&exact_fields).expect("valid L1");
        assert!(check_ruleset(&fields_ast, Some((RulesetOrigin::Core, "core"))).is_ok());
    }

    #[test]
    fn enforces_double_colon_namespace_qualification_for_core_and_external_rules() {
        let valid_external = parse_nom_base_str(
            "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace acme-ext
    entity_rule e1 2026-12-05T12:00:00Z {
        directive acme-ext::board
        blocks closed
        allow_block acme-ext::card 0 10
    }
    block_rule b1 2026-12-05T12:00:00Z {
        directive acme-ext::card
        applies_to document acme-ext::board
        sub_blocks closed
        sub_block item 0 10
    }
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive item
        parent acme-ext::card
    }
}
",
        )
        .expect("valid L1");
        assert!(
            check_ruleset(&valid_external, Some((RulesetOrigin::External, "acme-ext"))).is_ok()
        );

        let legacy_underscore = parse_nom_base_str(
            "\
NOM 1.0.0
ruleset 2a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace acme-ext
    block_rule b1 2026-12-05T12:00:00Z {
        directive acme-ext_card
        applies_to *
    }
}
",
        )
        .expect("valid L1");
        let legacy_errors = check_ruleset(
            &legacy_underscore,
            Some((RulesetOrigin::External, "acme-ext")),
        )
        .expect_err("underscore prefix must fail");
        assert_eq!(
            legacy_errors[0].code,
            CompileErrorCode::InvalidDirectiveNamespace
        );

        let core_qualified = parse_nom_base_str(
            "\
NOM 1.0.0
ruleset 3a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    block_rule b1 2026-12-05T12:00:00Z {
        directive core::card
        applies_to *
    }
}
",
        )
        .expect("valid L1");
        let core_errors = check_ruleset(&core_qualified, Some((RulesetOrigin::Core, "core")))
            .expect_err("core directive with :: must fail");
        assert_eq!(
            core_errors[0].code,
            CompileErrorCode::InvalidDirectiveNamespace
        );

        let foreign_sub_block = parse_nom_base_str(
            "\
NOM 1.0.0
ruleset 4a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace acme-ext
    block_rule b1 2026-12-05T12:00:00Z {
        directive acme-ext::card
        applies_to *
        sub_blocks open
    }
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive other::item
        parent acme-ext::card
    }
}
",
        )
        .expect("valid L1");
        let foreign_errors = check_ruleset(
            &foreign_sub_block,
            Some((RulesetOrigin::External, "acme-ext")),
        )
        .expect_err("foreign-namespaced sub_block_rule must not be treated as private");
        assert_eq!(
            foreign_errors[0].code,
            CompileErrorCode::InvalidDirectiveNamespace
        );
    }
}
