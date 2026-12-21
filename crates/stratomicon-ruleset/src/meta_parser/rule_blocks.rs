// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Top-Level Rule Block meta-parsers (`entity_rule`, `block_rule`, and `sub_block_rule`;
//! `STRAT-RULESET-005`).

use stratomicon_library::nom_base::model::{
    BlockMember, BlockNode, FieldNode, MAX_BLOCKS_PER_FILE,
};

use crate::arg_parser::{
    push_constraint_error, push_duplicate_field, push_missing_field, push_unknown_field, ErrorSink,
};
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::meta_parser::field_parsers::{
    parse_block_ref_field, parse_blocks_mode_field, parse_bounded_positive_int,
    parse_common_rule_field, parse_rule_child_sub_block, parse_sub_block_container_field,
    parse_target_selector_field, parse_unknown_policy_field,
};
use crate::meta_parser::types::{
    EntityBlockFields, ParsedRuleEntry, ParsedRuleKind, PendingSubBlockRule, RuleCommonFields,
    RuleFieldContainer, RulesetContext, SubBlockContainerFields, SEEN_RULE_APPLIES_TO,
    SEEN_RULE_BLOCKS, SEEN_RULE_DIRECTIVE, SEEN_RULE_MAX_BLOCKS, SEEN_RULE_PARENT,
    SEEN_RULE_UNKNOWN_BLOCKS,
};
use crate::model::{BlocksMode, RulesetOrigin, TargetSelector, UnknownMemberPolicy};
use crate::registry::{
    BlockRule, BlockRuleParts, EntityRule, EntityRuleParts, RuleCommonParts,
    SubBlockContainerParts, SubBlockRuleParts,
};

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

/// Dispatches one Top-Level Rule Block (`entity_rule`, `block_rule`, or `sub_block_rule`).
pub(super) fn parse_top_level_rule(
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

/// Assembles [`RuleCommonParts`] shared by `entity_rule`, `block_rule`, and `sub_block_rule`.
fn build_rule_common_parts(
    common: RuleCommonFields,
    container: RuleFieldContainer<'_>,
    context: &RulesetContext<'_>,
    rule_id: &str,
    directive: String,
) -> RuleCommonParts {
    RuleCommonParts {
        any_field: container.any_field,
        description: common.description,
        directive,
        fields: container.fields,
        max_stmts: common.max_stmts,
        namespace: context.namespace.unwrap_or_default().to_owned(),
        origin: context.origin.unwrap_or(RulesetOrigin::External),
        rule_id: rule_id.to_owned(),
        ruleset_id: context.entity_id.to_owned(),
        unknown_fields: common.unknown_fields,
    }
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
    let sub_blocks = state.sub_container.finish(context.entity_id, rule_id, sink);

    let (Some(directive), Some(applies_to)) = (state.common.directive.take(), state.applies_to)
    else {
        return None;
    };
    Some(BlockRule::from_parts(BlockRuleParts {
        applies_to,
        common: build_rule_common_parts(state.common, state.container, context, rule_id, directive),
        sub_blocks,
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

    let (Some(directive), Some(blocks_mode)) = (common.directive.take(), entity_fields.blocks_mode)
    else {
        return None;
    };
    let unknown_policy = entity_fields
        .unknown_blocks
        .map_or(UnknownMemberPolicy::Preserve, |(policy, _)| policy);
    Some(EntityRule::from_parts(EntityRuleParts {
        blocks: SubBlockContainerParts {
            mode: blocks_mode,
            refs: entity_fields.allow_blocks,
            unknown_policy,
        },
        common: build_rule_common_parts(common, container, context, rule_id, directive),
        max_blocks: entity_fields.max_blocks,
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
            &mut entity_fields.encountered_allow_blocks,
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
    let sub_blocks = state.sub_container.finish(context.entity_id, rule_id, sink);

    let (Some(directive), Some(parents)) = (state.common.directive.take(), state.parents) else {
        return None;
    };
    Some(PendingSubBlockRule {
        parts: SubBlockRuleParts {
            common: build_rule_common_parts(
                state.common,
                state.container,
                context,
                rule_id,
                directive,
            ),
            is_plugin_private: false,
            parents,
            sub_blocks,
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
