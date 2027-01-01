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
    parse_block_ref_field, parse_bounded_positive_int, parse_common_rule_field,
    parse_rule_child_sub_block, parse_sub_block_container_field, parse_target_selector_field,
    parse_unknown_policy_field, prescan_blocks_mode, validate_prescanned_blocks_mode,
};
use crate::meta_parser::types::{
    EntityBlockFields, ParsedRuleEntry, ParsedRuleKind, PendingSubBlockRule, PrescannedBlocksMode,
    RuleCommonFields, RuleFieldContainer, RulesetContext, SubBlockContainerFields,
    SEEN_RULE_APPLIES_TO, SEEN_RULE_BLOCKS, SEEN_RULE_DIRECTIVE, SEEN_RULE_MAX_BLOCKS,
    SEEN_RULE_PARENT, SEEN_RULE_UNKNOWN_BLOCKS,
};
use crate::model::{BlocksMode, RulesetOrigin, TargetSelector};
use crate::registry::{
    BlockRule, BlockRuleParts, EntityRule, EntityRuleParts, RuleCommonParts, SubBlockRuleParts,
};

/// Mutable accumulator populated while scanning direct members of a `block_rule`.
#[derive(Default)]
struct BlockRuleAccumulator<'a> {
    applies_to: Option<TargetSelector>,
    common: RuleCommonFields,
    container: RuleFieldContainer<'a>,
    sub_container: SubBlockContainerFields<'a>,
}

impl BlockRuleAccumulator<'_> {
    fn new(prescanned_mode: PrescannedBlocksMode) -> Self {
        Self {
            sub_container: SubBlockContainerFields::new(prescanned_mode),
            ..Self::default()
        }
    }
}

/// Mutable accumulator populated while scanning direct members of a `sub_block_rule`.
#[derive(Default)]
struct SubBlockRuleAccumulator<'a> {
    common: RuleCommonFields,
    container: RuleFieldContainer<'a>,
    parents: Option<TargetSelector>,
    sub_container: SubBlockContainerFields<'a>,
}

impl SubBlockRuleAccumulator<'_> {
    fn new(prescanned_mode: PrescannedBlocksMode) -> Self {
        Self {
            sub_container: SubBlockContainerFields::new(prescanned_mode),
            ..Self::default()
        }
    }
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
    let mut state = BlockRuleAccumulator::new(prescan_blocks_mode(&block.children, "sub_blocks"));

    for member in &block.children {
        if sink.is_full() {
            break;
        }
        parse_block_rule_member(member, context, rule_id, &mut state, sink);
    }

    if sink.is_full() {
        return None;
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

    let (Some(directive), Some(applies_to), Some(sub_blocks)) = (
        state.common.directive.take(),
        state.applies_to,
        state.sub_container.into_parts(),
    ) else {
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
        "embed_blocks" | "sub_blocks" | "sub_block" | "unknown_sub_blocks" => {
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
    let mut entity_fields = EntityBlockFields::new(prescan_blocks_mode(&block.children, "blocks"));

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

    if sink.is_full() {
        return None;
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

    let max_blocks = entity_fields.max_blocks;
    let (Some(directive), Some(blocks)) = (common.directive.take(), entity_fields.into_parts())
    else {
        return None;
    };
    Some(EntityRule::from_parts(EntityRuleParts {
        blocks,
        common: build_rule_common_parts(common, container, context, rule_id, directive),
        max_blocks,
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
            validate_prescanned_blocks_mode(
                field,
                entity_fields.prescanned_mode,
                context.entity_id,
                rule_id,
                sink,
            );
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
            if entity_fields.prescanned_mode == PrescannedBlocksMode::Valid(BlocksMode::Closed) {
                push_constraint_error(
                    sink,
                    field.location(),
                    context.entity_id,
                    rule_id,
                    "Field unknown_blocks is forbidden when blocks is closed.",
                );
                return;
            }
            if let Some(policy) =
                parse_unknown_policy_field(field, context.entity_id, rule_id, sink)
            {
                entity_fields.unknown_blocks = policy;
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
    let mut state =
        SubBlockRuleAccumulator::new(prescan_blocks_mode(&block.children, "sub_blocks"));

    for member in &block.children {
        if sink.is_full() {
            break;
        }
        parse_sub_block_rule_member(member, context, rule_id, &mut state, sink);
    }

    if sink.is_full() {
        return None;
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

    let (Some(directive), Some(parents), Some(sub_blocks)) = (
        state.common.directive.take(),
        state.parents,
        state.sub_container.into_parts(),
    ) else {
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
        "embed_blocks" | "sub_blocks" | "sub_block" | "unknown_sub_blocks" => {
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

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;

    use stratomicon_library::nom_base::parser::parse_nom_base_str;

    use crate::compiler::{check_ruleset, compile, RulesetInput};
    use crate::diagnostics::{CompileError, CompileErrorCode};
    use crate::model::{BlocksMode, RulesetOrigin, UnknownMemberPolicy, MAX_DIAGNOSTICS_PER_FILE};
    use crate::registry::CompiledRegistry;

    fn check_core(source: &str) -> Result<(), Vec<CompileError>> {
        let file_node = parse_nom_base_str(source).expect("valid L1");
        check_ruleset(&file_node, Some((RulesetOrigin::Core, "core")))
    }

    fn compile_core(source: &str) -> Result<CompiledRegistry, CompileError> {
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
    fn closed_unknown_block_policy_reports_earliest_error_in_file_traversal_order() {
        let entity_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks closed
        unknown_blocks warn
        bogus 1
    }
}
";
        let entity_compile_error = compile_core(entity_source).expect_err("must fail");
        assert_eq!(
            (entity_compile_error.code, entity_compile_error.line),
            (CompileErrorCode::InvalidRuleConstraint, 9),
            "compile must report earliest closed unknown_blocks error on line 9"
        );
        let entity_check_errors = check_core(entity_source).expect_err("must fail");
        assert_eq!(
            error_pairs(&entity_check_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 9),
                (CompileErrorCode::UnknownMetaDirective, 10),
            ],
            "check_ruleset must emit entity_rule errors in file traversal order"
        );

        let entity_forward_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        unknown_blocks bogus
        blocks closed
        bogus 1
    }
}
";
        let forward_compile_error = compile_core(entity_forward_source).expect_err("must fail");
        assert_eq!(
            (forward_compile_error.code, forward_compile_error.line),
            (CompileErrorCode::InvalidRuleConstraint, 8),
            "forbidden unknown_blocks on closed entity_rule must emit InvalidRuleConstraint even with invalid policy token"
        );
        let forward_check_errors = check_core(entity_forward_source).expect_err("must fail");
        assert_eq!(
            error_pairs(&forward_check_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 8),
                (CompileErrorCode::UnknownMetaDirective, 10),
            ]
        );

        let block_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    block_rule b1 2026-12-05T12:00:00Z {
        directive sec
        applies_to doc
        unknown_sub_blocks warn
        bogus 1
    }
}
";
        let block_compile_error = compile_core(block_source).expect_err("must fail");
        assert_eq!(
            (block_compile_error.code, block_compile_error.line),
            (CompileErrorCode::InvalidRuleConstraint, 9),
            "compile must report earliest default-closed unknown_sub_blocks error on line 9"
        );
        let block_check_errors = check_core(block_source).expect_err("must fail");
        assert_eq!(
            error_pairs(&block_check_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 9),
                (CompileErrorCode::UnknownMetaDirective, 10),
            ]
        );

        let sub_block_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive item
        parent sec
        unknown_sub_blocks invalid_policy
        sub_blocks closed
        bogus 1
    }
}
";
        let sub_compile_error = compile_core(sub_block_source).expect_err("must fail");
        assert_eq!(
            (sub_compile_error.code, sub_compile_error.line),
            (CompileErrorCode::InvalidRuleConstraint, 9),
            "forbidden unknown_sub_blocks on closed sub_block_rule must emit InvalidRuleConstraint in traversal order"
        );
        let sub_check_errors = check_core(sub_block_source).expect_err("must fail");
        assert_eq!(
            error_pairs(&sub_check_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 9),
                (CompileErrorCode::UnknownMetaDirective, 11),
            ]
        );

        let mut capped_source = String::from(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    block_rule b1 2026-12-05T12:00:00Z {\n        directive sec\n        applies_to doc\n        unknown_sub_blocks warn\n",
        );
        for index in 0..MAX_DIAGNOSTICS_PER_FILE {
            let _ = writeln!(capped_source, "        bogus_{index} 1");
        }
        capped_source.push_str("    }\n}\n");
        let capped_errors = check_core(&capped_source).expect_err("must fail");
        assert_eq!(capped_errors.len(), MAX_DIAGNOSTICS_PER_FILE);
        assert_eq!(
            (capped_errors[0].code, capped_errors[0].line),
            (CompileErrorCode::InvalidRuleConstraint, 9),
            "earlier closed unknown_sub_blocks error must not be dropped at MAX_DIAGNOSTICS_PER_FILE"
        );
    }

    #[test]
    fn forward_open_mode_and_duplicate_closed_unknown_policy_behave_deterministically() {
        let forward_open_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        unknown_blocks warn
        blocks open
    }
    block_rule b1 2026-12-05T12:00:00Z {
        directive sec
        applies_to doc
        unknown_sub_blocks reject
        sub_blocks open
    }
}
";
        let registry =
            compile_core(forward_open_source).expect("forward-declared open mode must compile");
        let entity_rule = registry.entity_rule("doc").expect("entity rule");
        assert_eq!(entity_rule.blocks_mode(), BlocksMode::Open);
        assert_eq!(entity_rule.unknown_blocks(), UnknownMemberPolicy::Warn);
        let block_rule = registry
            .resolve_block_rule("doc", "sec", true)
            .expect("block rule");
        assert_eq!(block_rule.sub_blocks_mode(), BlocksMode::Open);
        assert_eq!(block_rule.unknown_sub_blocks(), UnknownMemberPolicy::Reject);

        let duplicate_closed_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks closed
        unknown_blocks warn
        unknown_blocks reject
    }
}
";
        let duplicate_errors = check_core(duplicate_closed_source).expect_err("must fail");
        assert_eq!(
            error_pairs(&duplicate_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 9),
                (CompileErrorCode::DuplicateMetaField, 10),
            ],
            "closed duplicate unknown_blocks must report constraint error then duplicate field"
        );

        let omitted_entity_blocks = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        unknown_blocks warn
    }
}
";
        let omitted_errors = check_core(omitted_entity_blocks).expect_err("must fail");
        assert_eq!(
            error_pairs(&omitted_errors),
            vec![(CompileErrorCode::MissingMetaField, 6)],
            "omitted entity_rule blocks must not fabricate closed unknown_blocks constraint error"
        );
    }

    #[test]
    fn invalid_sub_blocks_mode_does_not_emit_spurious_closed_constraint_or_closed_parent_errors() {
        let block_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    block_rule b1 2026-12-05T12:00:00Z {
        directive section
        applies_to doc
        sub_blocks bogus
        unknown_sub_blocks warn
    }
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive item
        parent section
    }
}
";
        let block_errors = check_core(block_source).expect_err("must fail");
        assert_eq!(
            error_pairs(&block_errors),
            vec![(CompileErrorCode::InvalidMetaArgument, 9)],
            "invalid block_rule sub_blocks must not fabricate closed errors; got {block_errors:?}"
        );

        let sub_block_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    sub_block_rule s0 2026-12-05T12:00:00Z {
        directive group
        parent outer
        sub_blocks bogus
        sub_blocks closed
        unknown_sub_blocks warn
    }
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive item
        parent group
    }
}
";
        let sub_errors = check_core(sub_block_source).expect_err("must fail");
        assert_eq!(
            error_pairs(&sub_errors),
            vec![
                (CompileErrorCode::InvalidMetaArgument, 9),
                (CompileErrorCode::DuplicateMetaField, 10),
            ],
            "invalid first sub_blocks followed by duplicate closed must not fabricate closed errors; got {sub_errors:?}"
        );

        let missing_required_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    block_rule b1 2026-12-05T12:00:00Z {
        directive section
        sub_blocks bogus
    }
}
";
        let missing_errors = check_core(missing_required_source).expect_err("must fail");
        assert_eq!(
            error_pairs(&missing_errors),
            vec![
                (CompileErrorCode::InvalidMetaArgument, 8),
                (CompileErrorCode::MissingMetaField, 6),
            ],
            "invalid sub_blocks must still report missing required applies_to"
        );
    }

    #[test]
    fn embed_blocks_requires_open_sub_blocks_and_parses_booleans_deterministically() {
        let valid_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    block_rule b1 2026-12-05T12:00:00Z {
        directive container
        applies_to doc
        embed_blocks true
        sub_blocks open
        unknown_sub_blocks preserve
    }
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive slot
        parent container
        sub_blocks open
        embed_blocks true
    }
    sub_block_rule s2 2026-12-05T12:00:00Z {
        directive plain
        parent container
        sub_blocks open
        embed_blocks false
    }
}
";
        let registry = compile_core(valid_source).expect("embed_blocks with open sub_blocks");
        assert!(registry
            .resolve_block_rule("doc", "container", true)
            .expect("block rule")
            .embed_blocks());
        assert!(registry
            .resolve_sub_block_rule("core", "container", "slot", true)
            .expect("slot rule")
            .embed_blocks());
        assert!(!registry
            .resolve_sub_block_rule("core", "container", "plain", true)
            .expect("plain rule")
            .embed_blocks());

        let closed_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    block_rule b1 2026-12-05T12:00:00Z {
        directive container
        applies_to doc
        sub_block slot 0 1
        embed_blocks true
    }
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive slot
        parent container
        sub_blocks closed
        embed_blocks false
    }
}
";
        let closed_errors = check_core(closed_source).expect_err("must reject closed embed_blocks");
        assert_eq!(
            error_pairs(&closed_errors),
            vec![
                (CompileErrorCode::InvalidRuleConstraint, 10),
                (CompileErrorCode::InvalidRuleConstraint, 16),
            ]
        );

        let invalid_and_dup_source = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule e1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
        embed_blocks true
    }
    block_rule b1 2026-12-05T12:00:00Z {
        directive container
        applies_to doc
        sub_blocks open
        embed_blocks bogus
        embed_blocks true
    }
}
";
        let invalid_errors = check_core(invalid_and_dup_source).expect_err("must fail");
        assert_eq!(
            error_pairs(&invalid_errors),
            vec![
                (CompileErrorCode::UnknownMetaDirective, 9),
                (CompileErrorCode::InvalidMetaArgument, 15),
                (CompileErrorCode::DuplicateMetaField, 16),
            ]
        );
    }
}
