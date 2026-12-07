// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-ruleset `STRAT-RULESET 0.5.0` header and Top-Level Rule Block (`entity_rule`,
//! `block_rule`, `sub_block_rule`) meta-parser (`STRAT-RULESET-004`, `STRAT-RULESET-005`).

mod field_parsers;
mod types;

use stratomicon_library::nom_base::model::{
    ArgumentToken, BlockMember, BlockNode, EntityNode, FieldNode, FileNode, MAX_BLOCKS_PER_FILE,
};

use crate::arg_parser::{
    extract_single_bare_word, parse_description_field, push_constraint_error, push_duplicate_field,
    push_missing_field, push_unknown_field, single_arg_or_field_span, ErrorSink,
};
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::meta_parser::field_parsers::{
    parse_block_ref_field, parse_blocks_mode_field, parse_bounded_positive_int,
    parse_common_rule_field, parse_rule_child_sub_block, parse_sub_block_container_field,
    parse_target_selector_field, parse_unknown_policy_field,
};
use crate::meta_parser::types::{
    EntityBlockFields, ParsedHeader, ParsedRuleset, RuleCommonFields, RuleFieldContainer,
    RulesetContext, SubBlockContainerFields, SEEN_HEADER_DESCRIPTION, SEEN_HEADER_NAMESPACE,
    SEEN_HEADER_RULESET_SPEC, SEEN_HEADER_VERSION, SEEN_RULE_APPLIES_TO, SEEN_RULE_BLOCKS,
    SEEN_RULE_DIRECTIVE, SEEN_RULE_MAX_BLOCKS, SEEN_RULE_PARENT, SEEN_RULE_UNKNOWN_BLOCKS,
};
use crate::model::{
    BlocksMode, RulesetOrigin, TargetSelector, UnknownMemberPolicy, MAX_RULES_PER_RULESET,
    RULESET_SPEC_VERSION,
};
use crate::primitives::{is_valid_namespace, is_valid_semver};
use crate::registry::{
    BlockRule, BlockRuleParts, CompiledRulesetMeta, EntityRule, EntityRuleParts, SubBlockRuleParts,
};

pub(crate) use crate::meta_parser::types::{ParsedRuleEntry, ParsedRuleKind, PendingSubBlockRule};

/// Mutable accumulator populated while scanning direct members of a `block_rule`.
#[derive(Default)]
struct BlockRuleAccumulator<'a> {
    applies_to: Option<TargetSelector>,
    common: RuleCommonFields,
    container: RuleFieldContainer<'a>,
    sub_container: SubBlockContainerFields<'a>,
}

/// Mutable accumulator populated while scanning direct members of a `sub_block_rule`.
#[derive(Default)]
struct SubBlockRuleAccumulator<'a> {
    common: RuleCommonFields,
    container: RuleFieldContainer<'a>,
    parents: Option<TargetSelector>,
    sub_container: SubBlockContainerFields<'a>,
}

/// Validates and parses one `ruleset` [`FileNode`] in deterministic file traversal order.
pub(crate) fn parse_single_ruleset(
    file_node: &FileNode,
    expected: Option<(RulesetOrigin, &str)>,
    sink: &mut ErrorSink,
) -> Option<ParsedRuleset> {
    let entity = &file_node.entity;
    if entity.directive != "ruleset" {
        sink.push(CompileError::new(
            CompileErrorCode::InvalidRulesetEntity,
            entity.location(),
            Some(entity.id.clone()),
            None,
            "Root entity directive must be ruleset.",
        ));
        return None;
    }

    let header = parse_ruleset_header(entity, expected, sink);
    if sink.is_full() {
        return None;
    }

    let context = RulesetContext {
        entity_id: entity.id.as_str(),
        namespace: header.namespace.as_deref(),
        origin: header.origin,
    };
    let mut rules = Vec::with_capacity(entity.blocks.len().min(MAX_RULES_PER_RULESET));
    for (index, block) in entity.blocks.iter().enumerate() {
        if sink.is_full() {
            break;
        }
        if index >= MAX_RULES_PER_RULESET {
            sink.push(CompileError::new(
                CompileErrorCode::LimitExceeded,
                block.location(),
                Some(entity.id.clone()),
                Some(block.id.clone()),
                "Ruleset exceeds MAX_RULES_PER_RULESET (128).",
            ));
            break;
        }
        if let Some(entry) = parse_top_level_rule(block, &context, sink) {
            rules.push(entry);
        }
    }

    let effective_origin = header.origin;
    let effective_namespace = header.namespace.clone();
    let meta = match (header.origin, header.namespace, header.version) {
        (Some(origin), Some(namespace), Some(version)) => Some(CompiledRulesetMeta {
            description: header.description,
            entity_id: entity.id.clone(),
            namespace,
            origin,
            ruleset_spec: RULESET_SPEC_VERSION.to_owned(),
            version,
        }),
        _ => None,
    };

    Some(ParsedRuleset {
        effective_namespace,
        effective_origin,
        meta,
        rules,
    })
}

/// Parses and validates a `block_rule` Top-Level Block (`STRAT-RULESET-005`).
fn parse_block_rule(
    block: &BlockNode,
    context: &RulesetContext<'_>,
    sink: &mut ErrorSink,
) -> Option<BlockRule> {
    let rule_id = block.id.as_str();
    let mut state = BlockRuleAccumulator::default();

    for member in &block.children {
        if sink.is_full() {
            break;
        }
        parse_block_rule_member(member, context, rule_id, &mut state, sink);
    }

    if !state.common.has_seen(SEEN_RULE_DIRECTIVE) {
        push_missing_field(
            sink,
            block.location(),
            context.entity_id,
            Some(rule_id),
            "directive",
        );
    }
    if !state.common.has_seen(SEEN_RULE_APPLIES_TO) {
        push_missing_field(
            sink,
            block.location(),
            context.entity_id,
            Some(rule_id),
            "applies_to",
        );
    }
    let (sub_blocks_mode, sub_block_refs, unknown_sub_blocks) =
        state.sub_container.finish(context.entity_id, rule_id, sink);

    let (Some(directive), Some(applies_to)) = (state.common.directive, state.applies_to) else {
        return None;
    };
    Some(BlockRule::from_parts(BlockRuleParts {
        any_field: state.container.any_field,
        applies_to,
        description: state.common.description,
        directive,
        fields: state.container.fields,
        max_stmts: state.common.max_stmts,
        namespace: context.namespace.unwrap_or_default().to_owned(),
        origin: context.origin.unwrap_or(RulesetOrigin::External),
        rule_id: rule_id.to_owned(),
        ruleset_id: context.entity_id.to_owned(),
        sub_block_refs,
        sub_blocks_mode,
        unknown_fields: state.common.unknown_fields,
        unknown_sub_blocks,
    }))
}

/// Dispatches one direct Field statement inside a `block_rule` block.
fn parse_block_rule_field<'a>(
    field: &'a FieldNode,
    context: &RulesetContext<'_>,
    rule_id: &str,
    state: &mut BlockRuleAccumulator<'a>,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "directive" | "description" | "unknown_fields" | "max_stmts" => {
            parse_common_rule_field(field, context, rule_id, true, &mut state.common, sink);
        }
        "applies_to" => {
            if !state.common.mark_seen(SEEN_RULE_APPLIES_TO) {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            state.applies_to = parse_target_selector_field(field, context.entity_id, rule_id, sink);
        }
        "sub_blocks" | "sub_block" | "unknown_sub_blocks" => {
            parse_sub_block_container_field(
                field,
                context.entity_id,
                rule_id,
                &mut state.common,
                &mut state.sub_container,
                sink,
            );
        }
        _ => push_unknown_field(sink, field, context.entity_id, Some(rule_id)),
    }
}

/// Dispatches one Field or Sub-Block member inside a `block_rule`.
fn parse_block_rule_member<'a>(
    member: &'a BlockMember,
    context: &RulesetContext<'_>,
    rule_id: &str,
    state: &mut BlockRuleAccumulator<'a>,
    sink: &mut ErrorSink,
) {
    match member {
        BlockMember::Field(field) => parse_block_rule_field(field, context, rule_id, state, sink),
        BlockMember::SubBlock(sub_block) => parse_rule_child_sub_block(
            sub_block,
            context.entity_id,
            rule_id,
            &mut state.container,
            sink,
        ),
    }
}

/// Parses and validates an `entity_rule` Top-Level Block (`STRAT-RULESET-005`).
fn parse_entity_rule(
    block: &BlockNode,
    context: &RulesetContext<'_>,
    sink: &mut ErrorSink,
) -> Option<EntityRule> {
    let rule_id = block.id.as_str();
    let mut common = RuleCommonFields::default();
    let mut container = RuleFieldContainer::default();
    let mut entity_fields = EntityBlockFields::default();

    for member in &block.children {
        if sink.is_full() {
            break;
        }
        match member {
            BlockMember::Field(field) => parse_entity_rule_field(
                field,
                context,
                rule_id,
                &mut common,
                &mut entity_fields,
                sink,
            ),
            BlockMember::SubBlock(sub_block) => {
                parse_rule_child_sub_block(
                    sub_block,
                    context.entity_id,
                    rule_id,
                    &mut container,
                    sink,
                );
            }
        }
    }

    if !common.has_seen(SEEN_RULE_DIRECTIVE) {
        push_missing_field(
            sink,
            block.location(),
            context.entity_id,
            Some(rule_id),
            "directive",
        );
    }
    if !common.has_seen(SEEN_RULE_BLOCKS) {
        push_missing_field(
            sink,
            block.location(),
            context.entity_id,
            Some(rule_id),
            "blocks",
        );
    }
    if entity_fields.blocks_mode == Some(BlocksMode::Closed) {
        if let Some((_, policy_span)) = entity_fields.unknown_blocks {
            push_constraint_error(
                sink,
                policy_span,
                context.entity_id,
                rule_id,
                "Field unknown_blocks is forbidden when blocks is closed.",
            );
        }
    }

    let (Some(directive), Some(blocks_mode)) = (common.directive, entity_fields.blocks_mode) else {
        return None;
    };
    Some(EntityRule::from_parts(EntityRuleParts {
        allow_blocks: entity_fields.allow_blocks,
        any_field: container.any_field,
        blocks_mode,
        description: common.description,
        directive,
        fields: container.fields,
        max_blocks: entity_fields.max_blocks,
        max_stmts: common.max_stmts,
        namespace: context.namespace.unwrap_or_default().to_owned(),
        origin: context.origin.unwrap_or(RulesetOrigin::External),
        rule_id: rule_id.to_owned(),
        ruleset_id: context.entity_id.to_owned(),
        unknown_blocks: entity_fields
            .unknown_blocks
            .map_or(UnknownMemberPolicy::Preserve, |(policy, _)| policy),
        unknown_fields: common.unknown_fields,
    }))
}

/// Dispatches one direct Field statement inside an `entity_rule` block.
fn parse_entity_rule_field<'a>(
    field: &'a FieldNode,
    context: &RulesetContext<'_>,
    rule_id: &str,
    common: &mut RuleCommonFields,
    entity_fields: &mut EntityBlockFields<'a>,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "directive" | "description" | "unknown_fields" | "max_stmts" => {
            parse_common_rule_field(field, context, rule_id, true, common, sink);
        }
        "blocks" => {
            if !common.mark_seen(SEEN_RULE_BLOCKS) {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            entity_fields.blocks_mode =
                parse_blocks_mode_field(field, context.entity_id, rule_id, sink);
        }
        "allow_block" => parse_block_ref_field(
            field,
            context.entity_id,
            rule_id,
            &mut entity_fields.allow_blocks,
            &mut entity_fields.seen_allow_blocks,
            sink,
        ),
        "unknown_blocks" => {
            if !common.mark_seen(SEEN_RULE_UNKNOWN_BLOCKS) {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            if let Some(policy) =
                parse_unknown_policy_field(field, context.entity_id, rule_id, sink)
            {
                entity_fields.unknown_blocks = Some((policy, field.location()));
            }
        }
        "max_blocks" => {
            if !common.mark_seen(SEEN_RULE_MAX_BLOCKS) {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            entity_fields.max_blocks = parse_bounded_positive_int(
                field,
                MAX_BLOCKS_PER_FILE,
                "max_blocks",
                context.entity_id,
                rule_id,
                sink,
            );
        }
        _ => push_unknown_field(sink, field, context.entity_id, Some(rule_id)),
    }
}

/// Parses one direct header Field statement inside `ruleset { ... }`.
fn parse_one_header_field(
    field: &FieldNode,
    entity_id: &str,
    expected: Option<(RulesetOrigin, &str)>,
    header: &mut ParsedHeader,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "ruleset_spec" => {
            if !header.mark_seen(SEEN_HEADER_RULESET_SPEC) {
                push_duplicate_field(sink, field, entity_id, None);
                return;
            }
            let is_supported = matches!(
                field.arguments.as_slice(),
                [ArgumentToken::BareWord(token)] if token == RULESET_SPEC_VERSION
            );
            if !is_supported {
                sink.push(CompileError::new(
                    CompileErrorCode::UnsupportedRulesetSpec,
                    single_arg_or_field_span(field),
                    Some(entity_id.to_owned()),
                    None,
                    "Ruleset field ruleset_spec must be bare word 0.5.0.",
                ));
            }
        }
        "version" => {
            if !header.mark_seen(SEEN_HEADER_VERSION) {
                push_duplicate_field(sink, field, entity_id, None);
                return;
            }
            match extract_single_bare_word(field) {
                Some(raw) if is_valid_semver(raw) => header.version = Some(raw.to_owned()),
                _ => sink.push(CompileError::new(
                    CompileErrorCode::InvalidMetaArgument,
                    single_arg_or_field_span(field),
                    Some(entity_id.to_owned()),
                    None,
                    "Ruleset field version must be a valid bare SemVer 2.0.0 string.",
                )),
            }
        }
        "namespace" => {
            if !header.mark_seen(SEEN_HEADER_NAMESPACE) {
                push_duplicate_field(sink, field, entity_id, None);
                return;
            }
            if let Some((origin, namespace)) =
                validate_namespace_field(field, expected, entity_id, sink)
            {
                header.origin = Some(origin);
                header.namespace = Some(namespace);
            }
        }
        "description" => {
            if !header.mark_seen(SEEN_HEADER_DESCRIPTION) {
                push_duplicate_field(sink, field, entity_id, None);
                return;
            }
            header.description = parse_description_field(field, entity_id, None, sink);
        }
        _ => push_unknown_field(sink, field, entity_id, None),
    }
}

/// Parses and validates direct header fields of `ruleset { ... }` (`STRAT-RULESET-004`).
fn parse_ruleset_header(
    entity: &EntityNode,
    expected: Option<(RulesetOrigin, &str)>,
    sink: &mut ErrorSink,
) -> ParsedHeader {
    let mut header = ParsedHeader::default();
    for field in &entity.fields {
        if sink.is_full() {
            break;
        }
        parse_one_header_field(field, entity.id.as_str(), expected, &mut header, sink);
    }

    if !header.has_seen(SEEN_HEADER_RULESET_SPEC) {
        sink.push(CompileError::new(
            CompileErrorCode::UnsupportedRulesetSpec,
            entity.location(),
            Some(entity.id.clone()),
            None,
            "Ruleset is missing required ruleset_spec field.",
        ));
    }
    if !header.has_seen(SEEN_HEADER_VERSION) {
        push_missing_field(sink, entity.location(), entity.id.as_str(), None, "version");
    }
    if !header.has_seen(SEEN_HEADER_NAMESPACE) {
        sink.push(CompileError::new(
            CompileErrorCode::NamespaceMismatch,
            entity.location(),
            Some(entity.id.clone()),
            None,
            "Ruleset is missing required namespace field.",
        ));
    }
    header
}

/// Parses and validates a `sub_block_rule` Top-Level Block (`STRAT-RULESET-005`).
fn parse_sub_block_rule(
    block: &BlockNode,
    context: &RulesetContext<'_>,
    sink: &mut ErrorSink,
) -> Option<PendingSubBlockRule> {
    let rule_id = block.id.as_str();
    let mut state = SubBlockRuleAccumulator::default();

    for member in &block.children {
        if sink.is_full() {
            break;
        }
        parse_sub_block_rule_member(member, context, rule_id, &mut state, sink);
    }

    if !state.common.has_seen(SEEN_RULE_DIRECTIVE) {
        push_missing_field(
            sink,
            block.location(),
            context.entity_id,
            Some(rule_id),
            "directive",
        );
    }
    if !state.common.has_seen(SEEN_RULE_PARENT) {
        push_missing_field(
            sink,
            block.location(),
            context.entity_id,
            Some(rule_id),
            "parent",
        );
    }
    let (sub_blocks_mode, sub_block_refs, unknown_sub_blocks) =
        state.sub_container.finish(context.entity_id, rule_id, sink);

    let (Some(directive), Some(parents)) = (state.common.directive, state.parents) else {
        return None;
    };
    Some(PendingSubBlockRule {
        parts: SubBlockRuleParts {
            any_field: state.container.any_field,
            description: state.common.description,
            directive,
            fields: state.container.fields,
            is_plugin_private: false,
            max_stmts: state.common.max_stmts,
            namespace: context.namespace.unwrap_or_default().to_owned(),
            origin: context.origin.unwrap_or(RulesetOrigin::External),
            parents,
            rule_id: rule_id.to_owned(),
            ruleset_id: context.entity_id.to_owned(),
            sub_block_refs,
            sub_blocks_mode,
            unknown_fields: state.common.unknown_fields,
            unknown_sub_blocks,
        },
    })
}

/// Dispatches one direct Field statement inside a `sub_block_rule` block.
fn parse_sub_block_rule_field<'a>(
    field: &'a FieldNode,
    context: &RulesetContext<'_>,
    rule_id: &str,
    state: &mut SubBlockRuleAccumulator<'a>,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "directive" | "description" | "unknown_fields" | "max_stmts" => {
            parse_common_rule_field(field, context, rule_id, false, &mut state.common, sink);
        }
        "parent" => {
            if !state.common.mark_seen(SEEN_RULE_PARENT) {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            state.parents = parse_target_selector_field(field, context.entity_id, rule_id, sink);
        }
        "sub_blocks" | "sub_block" | "unknown_sub_blocks" => {
            parse_sub_block_container_field(
                field,
                context.entity_id,
                rule_id,
                &mut state.common,
                &mut state.sub_container,
                sink,
            );
        }
        _ => push_unknown_field(sink, field, context.entity_id, Some(rule_id)),
    }
}

/// Dispatches one Field or Sub-Block member inside a `sub_block_rule`.
fn parse_sub_block_rule_member<'a>(
    member: &'a BlockMember,
    context: &RulesetContext<'_>,
    rule_id: &str,
    state: &mut SubBlockRuleAccumulator<'a>,
    sink: &mut ErrorSink,
) {
    match member {
        BlockMember::Field(field) => {
            parse_sub_block_rule_field(field, context, rule_id, state, sink);
        }
        BlockMember::SubBlock(sub_block) => parse_rule_child_sub_block(
            sub_block,
            context.entity_id,
            rule_id,
            &mut state.container,
            sink,
        ),
    }
}

/// Dispatches one Top-Level Rule Block (`entity_rule`, `block_rule`, or `sub_block_rule`).
fn parse_top_level_rule(
    block: &BlockNode,
    context: &RulesetContext<'_>,
    sink: &mut ErrorSink,
) -> Option<ParsedRuleEntry> {
    let span = block.location();
    match block.directive.as_str() {
        "entity_rule" => parse_entity_rule(block, context, sink).map(|rule| ParsedRuleEntry {
            rule: ParsedRuleKind::Entity(rule),
            span,
        }),
        "block_rule" => parse_block_rule(block, context, sink).map(|rule| ParsedRuleEntry {
            rule: ParsedRuleKind::Block(rule),
            span,
        }),
        "sub_block_rule" => {
            parse_sub_block_rule(block, context, sink).map(|rule| ParsedRuleEntry {
                rule: ParsedRuleKind::SubBlock(rule),
                span,
            })
        }
        _ => {
            sink.push(CompileError::new(
                CompileErrorCode::UnknownMetaDirective,
                span,
                Some(context.entity_id.to_owned()),
                Some(block.id.clone()),
                format!("Unknown top-level rule directive `{}`.", block.directive),
            ));
            None
        }
    }
}

/// Validates `namespace` field syntax, host `verified_namespace`, and `Core`/`External` binding.
fn validate_namespace_field(
    field: &FieldNode,
    expected: Option<(RulesetOrigin, &str)>,
    entity_id: &str,
    sink: &mut ErrorSink,
) -> Option<(RulesetOrigin, String)> {
    let Some(declared) = extract_single_bare_word(field) else {
        sink.push(CompileError::new(
            CompileErrorCode::NamespaceMismatch,
            single_arg_or_field_span(field),
            Some(entity_id.to_owned()),
            None,
            "Ruleset field namespace must be a single bare word.",
        ));
        return None;
    };
    if !is_valid_namespace(declared) {
        sink.push(CompileError::new(
            CompileErrorCode::NamespaceMismatch,
            field.argument_location(0),
            Some(entity_id.to_owned()),
            None,
            "Ruleset namespace must match [a-z][a-z0-9-]{0,31}.",
        ));
        return None;
    }

    if let Some((expected_origin, verified_namespace)) = expected {
        let valid_host = is_valid_namespace(verified_namespace)
            && ((expected_origin == RulesetOrigin::Core) == (verified_namespace == "core"));
        if !valid_host || declared != verified_namespace {
            sink.push(CompileError::new(
                CompileErrorCode::NamespaceMismatch,
                field.argument_location(0),
                Some(entity_id.to_owned()),
                None,
                "Ruleset namespace does not match host-verified origin and namespace.",
            ));
            return None;
        }
        Some((expected_origin, declared.to_owned()))
    } else {
        let inferred_origin = if declared == "core" {
            RulesetOrigin::Core
        } else {
            RulesetOrigin::External
        };
        Some((inferred_origin, declared.to_owned()))
    }
}
