// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Recursive Entity, Top-Level Block, and Nested Sub-Block tree traversal and occurrence bound
//! validation (`STRAT-RULESET-014`).

use stratomicon_library::nom_base::model::{BlockMember, BlockNode, EntityNode, MAX_NESTING_DEPTH};

use crate::diagnostics::{
    DiagnosticCode, DiagnosticSeverity, EntityValidationStatus, ValidationReport,
};
use crate::model::{BlockRefBound, BlocksMode, UnknownMemberPolicy};
use crate::registry::{
    CompiledRegistry, EntityBlockRuleLookup, EntityRule, ParentSubBlockRuleLookup,
};
use crate::validator::context::{
    build_diagnostic, AddressPath, BlockNodeRuleRef, ChildBlockCodes, DiagnosticAnchor,
    DiagnosticSink, FieldRuleScope, FieldSlotTarget, FieldTracker, InlineCounts, RuleOriginMeta,
};
use crate::validator::fields::{check_field_cardinalities, validate_one_field};

/// Immutable parent Sub-Block resolution context hoisted once per parent block with sub-blocks.
#[derive(Clone, Copy)]
struct ParentSubBlockContext<'a, 'r> {
    depth: usize,
    embed_depth: usize,
    enclosing_top_directive: &'a str,
    lookup: ParentSubBlockRuleLookup<'r>,
    rule: BlockNodeRuleRef<'r>,
}

/// Zero-allocation tree validation state shared across Entity, Block, and Sub-Block descent.
struct TreeValidator<'a, 'r> {
    address: AddressPath<'a>,
    block_lookup: EntityBlockRuleLookup<'r>,
    entity_rule: &'r EntityRule,
    registry: &'r CompiledRegistry,
    sink: DiagnosticSink,
}

impl<'a, 'r> TreeValidator<'a, 'r> {
    /// Creates a new validator rooted at `entity_id` without heap allocations.
    fn new(
        entity_id: &'a str,
        entity_directive: &'a str,
        entity_rule: &'r EntityRule,
        registry: &'r CompiledRegistry,
    ) -> Self {
        Self {
            address: AddressPath::from_entity_id(entity_id),
            block_lookup: registry.block_rule_lookup(entity_directive),
            entity_rule,
            registry,
            sink: DiagnosticSink::new(),
        }
    }

    /// Evaluates one direct child Sub-Block once `self.address` holds its canonical child path.
    fn evaluate_child_sub_block(
        &mut self,
        parent_directive: &str,
        child: &'a BlockNode,
        is_explicitly_allowed: bool,
        parent_context: ParentSubBlockContext<'a, 'r>,
    ) {
        let parent_rule = parent_context.rule;
        let parent_meta = parent_rule.meta();
        match parent_rule.sub_blocks_mode() {
            BlocksMode::Closed => {
                if !is_explicitly_allowed {
                    self.sink.emit(build_diagnostic(
                        DiagnosticSeverity::Error,
                        DiagnosticCode::DisallowedSubBlock,
                        DiagnosticAnchor {
                            address: &self.address,
                            meta: parent_meta,
                            span: child.location(),
                        },
                        FieldSlotTarget::NONE,
                        format!(
                            "Sub-block `{}` is not permitted by closed parent `{parent_directive}`.",
                            child.directive
                        ),
                    ));
                    return;
                }
                if let Some(sub_rule) = parent_context.lookup.resolve(&child.directive, false) {
                    self.validate_block_node(
                        child,
                        parent_context.depth.saturating_add(1),
                        BlockNodeRuleRef::SubBlock(sub_rule),
                        parent_context.embed_depth,
                        parent_context.enclosing_top_directive,
                    );
                }
            }
            BlocksMode::Open => {
                if let Some(sub_rule) = parent_context.lookup.resolve(&child.directive, true) {
                    self.validate_block_node(
                        child,
                        parent_context.depth.saturating_add(1),
                        BlockNodeRuleRef::SubBlock(sub_rule),
                        parent_context.embed_depth,
                        parent_context.enclosing_top_directive,
                    );
                    return;
                }
                if parent_rule.embed_blocks()
                    && self.try_evaluate_embedded_block(
                        parent_directive,
                        child,
                        parent_meta,
                        parent_context,
                    )
                {
                    return;
                }
                if !is_explicitly_allowed {
                    emit_unknown_block_policy(
                        parent_rule.unknown_sub_blocks(),
                        DiagnosticCode::UnknownSubBlock,
                        DiagnosticAnchor {
                            address: &self.address,
                            meta: parent_meta,
                            span: child.location(),
                        },
                        &child.directive,
                        &mut self.sink,
                    );
                }
            }
        }
    }

    /// Evaluates one Top-Level Block once `self.address` holds its canonical block path.
    fn evaluate_top_level_block(
        &mut self,
        entity_rule: &'r EntityRule,
        block: &'a BlockNode,
        is_explicitly_allowed: bool,
        block_lookup: EntityBlockRuleLookup<'r>,
    ) {
        let entity_meta = RuleOriginMeta {
            rule_id: entity_rule.rule_id(),
            ruleset_id: entity_rule.ruleset_id(),
        };
        match entity_rule.blocks_mode() {
            BlocksMode::Closed => {
                if !is_explicitly_allowed {
                    self.sink.emit(build_diagnostic(
                        DiagnosticSeverity::Error,
                        DiagnosticCode::DisallowedBlock,
                        DiagnosticAnchor {
                            address: &self.address,
                            meta: entity_meta,
                            span: block.location(),
                        },
                        FieldSlotTarget::NONE,
                        format!(
                            "Block `{}` is not permitted by closed entity.",
                            block.directive
                        ),
                    ));
                    return;
                }
                if let Some(block_rule) = block_lookup.resolve(&block.directive, false) {
                    self.validate_block_node(
                        block,
                        2,
                        BlockNodeRuleRef::Block(block_rule),
                        0,
                        &block.directive,
                    );
                }
            }
            BlocksMode::Open => {
                if let Some(block_rule) = block_lookup.resolve(&block.directive, true) {
                    self.validate_block_node(
                        block,
                        2,
                        BlockNodeRuleRef::Block(block_rule),
                        0,
                        &block.directive,
                    );
                } else if !is_explicitly_allowed {
                    emit_unknown_block_policy(
                        entity_rule.unknown_blocks(),
                        DiagnosticCode::UnknownBlock,
                        DiagnosticAnchor {
                            address: &self.address,
                            meta: entity_meta,
                            span: block.location(),
                        },
                        &block.directive,
                        &mut self.sink,
                    );
                }
            }
        }
    }

    /// Evaluates one direct child against active Top-Level `block_rule`s inside an `embed_blocks`
    /// container, rejecting self-embedding and nested embedding beyond depth 1.
    fn try_evaluate_embedded_block(
        &mut self,
        parent_directive: &str,
        child: &'a BlockNode,
        parent_meta: RuleOriginMeta<'r>,
        parent_context: ParentSubBlockContext<'a, 'r>,
    ) -> bool {
        if child.directive == parent_directive
            || child.directive == parent_context.enclosing_top_directive
        {
            self.sink.emit(build_diagnostic(
                DiagnosticSeverity::Error,
                DiagnosticCode::DisallowedSubBlock,
                DiagnosticAnchor {
                    address: &self.address,
                    meta: parent_meta,
                    span: child.location(),
                },
                FieldSlotTarget::NONE,
                format!(
                    "Embedded block `{}` cannot embed itself recursively.",
                    child.directive
                ),
            ));
            return true;
        }
        let allow_wildcard = self.entity_rule.blocks_mode() == BlocksMode::Open;
        let resolved_embedded = if allow_wildcard || self.entity_rule.allows_block(&child.directive)
        {
            self.block_lookup.resolve(&child.directive, allow_wildcard)
        } else {
            None
        };
        let Some(embedded_block_rule) = resolved_embedded else {
            return false;
        };
        if parent_context.embed_depth > 0 {
            self.sink.emit(build_diagnostic(
                DiagnosticSeverity::Error,
                DiagnosticCode::DisallowedSubBlock,
                DiagnosticAnchor {
                    address: &self.address,
                    meta: parent_meta,
                    span: child.location(),
                },
                FieldSlotTarget::NONE,
                format!(
                    "Embedded block `{}` exceeds maximum nested embed depth (1).",
                    child.directive
                ),
            ));
            return true;
        }
        self.validate_block_node(
            child,
            parent_context.depth.saturating_add(1),
            BlockNodeRuleRef::Block(embedded_block_rule),
            parent_context.embed_depth.saturating_add(1),
            parent_context.enclosing_top_directive,
        );
        true
    }

    /// Recursively validates a matched Top-Level Block or Nested Sub-Block (`depth 2..=8`).
    fn validate_block_node(
        &mut self,
        node: &'a BlockNode,
        depth: usize,
        rule: BlockNodeRuleRef<'r>,
        embed_depth: usize,
        enclosing_top_directive: &'a str,
    ) {
        if depth > MAX_NESTING_DEPTH || self.sink.is_truncated() {
            return;
        }
        let node_span = node.location();
        let rule_meta = rule.meta();
        let field_scope = rule.field_scope();

        if let Some(max_stmts) = rule.max_stmts() {
            if node.children.len() > max_stmts {
                self.sink.emit(build_diagnostic(
                    DiagnosticSeverity::Error,
                    DiagnosticCode::MaxStatementsExceeded,
                    DiagnosticAnchor {
                        address: &self.address,
                        meta: rule_meta,
                        span: node_span,
                    },
                    FieldSlotTarget::NONE,
                    format!(
                        "Block statement count {} exceeds max_stmts ({max_stmts}).",
                        node.children.len()
                    ),
                ));
            }
        }

        let sub_block_refs = rule.sub_block_refs();
        let registry = self.registry;
        let mut field_tracker = FieldTracker::new(field_scope.fields().len());
        let mut sub_counts = InlineCounts::new(sub_block_refs.len());
        let mut sub_lookup: Option<ParentSubBlockRuleLookup<'r>> = None;

        for member in &node.children {
            if self.sink.is_truncated() {
                return;
            }
            match member {
                BlockMember::Field(field) => {
                    validate_one_field(
                        field,
                        &self.address,
                        field_scope,
                        &mut field_tracker,
                        &mut self.sink,
                    );
                }
                BlockMember::SubBlock(child) => {
                    let explicit_sub_index = if sub_counts.is_tracking() {
                        rule.sub_block_index_by_directive(&child.directive)
                    } else {
                        None
                    };
                    if let Some(bound_index) = explicit_sub_index {
                        sub_counts.increment(bound_index);
                    }
                    let lookup = *sub_lookup.get_or_insert_with(|| {
                        registry.sub_block_rule_lookup(rule.namespace(), &node.directive)
                    });
                    let previous_len = self.address.push(&child.id);
                    self.evaluate_child_sub_block(
                        &node.directive,
                        child,
                        explicit_sub_index.is_some(),
                        ParentSubBlockContext {
                            depth,
                            embed_depth,
                            enclosing_top_directive,
                            lookup,
                            rule,
                        },
                    );
                    self.address.truncate(previous_len);
                }
            }
        }

        if self.sink.is_truncated() {
            return;
        }
        let node_anchor = DiagnosticAnchor {
            address: &self.address,
            meta: rule_meta,
            span: node_span,
        };
        check_field_cardinalities(node_anchor, field_scope, &field_tracker, &mut self.sink);
        if !self.sink.is_truncated() && !sub_block_refs.is_empty() {
            check_child_block_cardinalities(
                node_anchor,
                sub_block_refs,
                &sub_counts,
                ChildBlockCodes {
                    missing: DiagnosticCode::MissingRequiredSubBlock,
                    too_many: DiagnosticCode::TooManySubBlocks,
                },
                &mut self.sink,
            );
        }
    }

    /// Validates Entity `max_stmts`/`max_blocks` limits and direct Fields (`STRAT-RULESET-014` Step 2).
    fn validate_entity_limits_and_fields(
        &mut self,
        entity: &'a EntityNode,
        entity_rule: &'r EntityRule,
        entity_scope: FieldRuleScope<'r>,
    ) {
        let entity_anchor = DiagnosticAnchor {
            address: &self.address,
            meta: entity_scope.meta(),
            span: entity.location(),
        };
        if let Some(max_stmts) = entity_rule.max_stmts() {
            let statement_count = entity.fields.len().saturating_add(entity.blocks.len());
            if statement_count > max_stmts {
                self.sink.emit(build_diagnostic(
                    DiagnosticSeverity::Error,
                    DiagnosticCode::MaxStatementsExceeded,
                    entity_anchor,
                    FieldSlotTarget::NONE,
                    format!(
                        "Entity statement count {statement_count} exceeds max_stmts ({max_stmts})."
                    ),
                ));
            }
        }
        if !self.sink.is_truncated() {
            check_entity_block_limit(entity, entity_rule, entity_anchor, &mut self.sink);
        }

        let mut entity_fields = FieldTracker::new(entity_rule.fields().len());
        for field in &entity.fields {
            if self.sink.is_truncated() {
                break;
            }
            validate_one_field(
                field,
                &self.address,
                entity_scope,
                &mut entity_fields,
                &mut self.sink,
            );
        }
        if !self.sink.is_truncated() {
            let post_fields_anchor = DiagnosticAnchor {
                address: &self.address,
                meta: entity_scope.meta(),
                span: entity.location(),
            };
            check_field_cardinalities(
                post_fields_anchor,
                entity_scope,
                &entity_fields,
                &mut self.sink,
            );
        }
    }

    /// Iterates Top-Level Blocks of `entity`, hoisting the outer Entity block-rule lookup once.
    fn validate_entity_top_blocks(
        &mut self,
        entity: &'a EntityNode,
        entity_rule: &'r EntityRule,
        top_block_counts: &mut InlineCounts,
    ) {
        let block_lookup = self.block_lookup;
        for block in &entity.blocks {
            if self.sink.is_truncated() {
                break;
            }
            let explicit_block_index = if top_block_counts.is_tracking() {
                entity_rule.allow_block_index_by_directive(&block.directive)
            } else {
                None
            };
            if let Some(bound_index) = explicit_block_index {
                top_block_counts.increment(bound_index);
            }
            let previous_len = self.address.push(&block.id);
            self.evaluate_top_level_block(
                entity_rule,
                block,
                explicit_block_index.is_some(),
                block_lookup,
            );
            self.address.truncate(previous_len);
        }
    }
}

/// Validates an [`EntityNode`] that matched `entity_rule`, traversing all fields and child blocks.
#[must_use]
pub(super) fn validate_matched_entity(
    entity: &EntityNode,
    entity_rule: &EntityRule,
    registry: &CompiledRegistry,
) -> ValidationReport {
    let entity_status = EntityValidationStatus::Matched {
        rule_id: entity_rule.rule_id().to_owned(),
        ruleset_id: entity_rule.ruleset_id().to_owned(),
    };
    let entity_scope = FieldRuleScope::Entity(entity_rule);
    let mut validator = TreeValidator::new(&entity.id, &entity.directive, entity_rule, registry);
    validator.validate_entity_limits_and_fields(entity, entity_rule, entity_scope);

    // Step 3: Top-Level Blocks in declared order, followed by allow_block cardinalities.
    let allow_blocks = entity_rule.allow_blocks();
    let mut top_block_counts = InlineCounts::new(allow_blocks.len());
    if !entity.blocks.is_empty() && !validator.sink.is_truncated() {
        validator.validate_entity_top_blocks(entity, entity_rule, &mut top_block_counts);
    }
    if !validator.sink.is_truncated() && !allow_blocks.is_empty() {
        let entity_anchor = DiagnosticAnchor {
            address: &validator.address,
            meta: entity_scope.meta(),
            span: entity.location(),
        };
        check_child_block_cardinalities(
            entity_anchor,
            allow_blocks,
            &top_block_counts,
            ChildBlockCodes {
                missing: DiagnosticCode::MissingRequiredBlock,
                too_many: DiagnosticCode::TooManyBlocks,
            },
            &mut validator.sink,
        );
    }

    validator.sink.into_report(entity_status)
}

/// Evaluates `allow_block` or `sub_block` occurrence bounds in rule declaration order.
fn check_child_block_cardinalities(
    anchor: DiagnosticAnchor<'_>,
    bounds: &[BlockRefBound],
    counts: &InlineCounts,
    codes: ChildBlockCodes,
    sink: &mut DiagnosticSink,
) {
    for (index, bound) in bounds.iter().enumerate() {
        if sink.is_truncated() {
            return;
        }
        check_one_child_block_bound(anchor, bound, counts.get(index), codes, sink);
    }
}

/// Checks `entity_rule.max_blocks` against total live blocks inside `entity`.
fn check_entity_block_limit(
    entity: &EntityNode,
    entity_rule: &EntityRule,
    entity_anchor: DiagnosticAnchor<'_>,
    sink: &mut DiagnosticSink,
) {
    let Some(max_blocks) = entity_rule.max_blocks() else {
        return;
    };
    let live_blocks = count_total_live_blocks(&entity.blocks);
    if live_blocks > max_blocks {
        sink.emit(build_diagnostic(
            DiagnosticSeverity::Error,
            DiagnosticCode::MaxBlocksExceeded,
            entity_anchor,
            FieldSlotTarget::NONE,
            format!("Entity live block count {live_blocks} exceeds max_blocks ({max_blocks})."),
        ));
    }
}

/// Evaluates one `allow_block` or `sub_block` cardinality bound against its observed count.
fn check_one_child_block_bound(
    anchor: DiagnosticAnchor<'_>,
    bound: &BlockRefBound,
    count: usize,
    codes: ChildBlockCodes,
    sink: &mut DiagnosticSink,
) {
    if count < bound.min {
        sink.emit(build_diagnostic(
            DiagnosticSeverity::Error,
            codes.missing,
            anchor,
            FieldSlotTarget::NONE,
            format!(
                "Child block `{}` occurred {count} time(s); minimum required is {}.",
                bound.directive, bound.min
            ),
        ));
    } else if count > bound.max {
        sink.emit(build_diagnostic(
            DiagnosticSeverity::Error,
            codes.too_many,
            anchor,
            FieldSlotTarget::NONE,
            format!(
                "Child block `{}` occurred {count} time(s); maximum permitted is {}.",
                bound.directive, bound.max
            ),
        ));
    }
}

/// Counts one block subtree with zero heap allocation within [`MAX_NESTING_DEPTH`], falling back
/// to an iterative stack only if an unparsed in-memory AST exceeds [`MAX_NESTING_DEPTH`].
fn count_block_subtree(block: &BlockNode, remaining_depth: usize) -> usize {
    if remaining_depth == 0 {
        return count_block_subtree_iterative(block);
    }
    let mut total: usize = 1;
    for member in &block.children {
        if let BlockMember::SubBlock(child) = member {
            total = total.saturating_add(count_block_subtree(child, remaining_depth - 1));
        }
    }
    total
}

/// Stack-safe iterative fallback for hand-constructed ASTs deeper than [`MAX_NESTING_DEPTH`].
fn count_block_subtree_iterative(root: &BlockNode) -> usize {
    let mut stack = vec![root];
    let mut total: usize = 0;
    while let Some(block) = stack.pop() {
        total = total.saturating_add(1);
        for member in &block.children {
            if let BlockMember::SubBlock(child) = member {
                stack.push(child);
            }
        }
    }
    total
}

/// Counts total live blocks (Top-Level plus all Nested Sub-Blocks) without heap allocation for
/// all Layer-1-compliant trees (`depth <= MAX_NESTING_DEPTH`).
fn count_total_live_blocks(top_blocks: &[BlockNode]) -> usize {
    let mut total: usize = 0;
    for block in top_blocks {
        total = total.saturating_add(count_block_subtree(block, MAX_NESTING_DEPTH));
    }
    total
}

/// Emits an `UnknownBlock` or `UnknownSubBlock` diagnostic under `warn` or `reject` policy.
fn emit_unknown_block_policy(
    policy: UnknownMemberPolicy,
    code: DiagnosticCode,
    anchor: DiagnosticAnchor<'_>,
    directive: &str,
    sink: &mut DiagnosticSink,
) {
    let severity = match policy {
        UnknownMemberPolicy::Preserve => return,
        UnknownMemberPolicy::Reject => DiagnosticSeverity::Error,
        UnknownMemberPolicy::Warn => DiagnosticSeverity::Warning,
    };
    sink.emit(build_diagnostic(
        severity,
        code,
        anchor,
        FieldSlotTarget::NONE,
        format!("Unknown block directive `{directive}`."),
    ));
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use stratomicon_library::nom_base::parser::parse_nom_base_str;

    use crate::compiler::{compile, RulesetInput};
    use crate::model::RulesetOrigin;
    use crate::validator::validate;

    use super::*;

    fn empty_block(id: &str, children: Vec<BlockMember>) -> BlockNode {
        BlockNode {
            attributes: BTreeMap::new(),
            children,
            directive: "item".to_owned(),
            id: id.to_owned(),
            modified: None,
            span: None,
        }
    }

    #[test]
    fn count_total_live_blocks_counts_nested_and_deep_synthetic_trees_accurately() {
        assert_eq!(count_total_live_blocks(&[]), 0);

        let shallow = vec![
            empty_block(
                "b1",
                vec![
                    BlockMember::SubBlock(empty_block("s1", Vec::new())),
                    BlockMember::SubBlock(empty_block(
                        "s2",
                        vec![BlockMember::SubBlock(empty_block("s3", Vec::new()))],
                    )),
                ],
            ),
            empty_block("b2", Vec::new()),
        ];
        assert_eq!(count_total_live_blocks(&shallow), 5);

        // Synthetic 12-level chain exceeds MAX_NESTING_DEPTH and exercises the iterative fallback.
        let mut deep_leaf = empty_block("d12", Vec::new());
        for level in (1..=11_usize).rev() {
            deep_leaf = empty_block(&format!("d{level}"), vec![BlockMember::SubBlock(deep_leaf)]);
        }
        assert_eq!(count_total_live_blocks(&[deep_leaf]), 12);
    }

    #[test]
    fn validate_matched_entity_preserves_addresses_bounds_and_closed_diagnostics() {
        let ruleset_src = concat!(
            "NOM 1.0.0\n",
            "ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n",
            "    ruleset_spec 0.5.0\n",
            "    version 1.0.0\n",
            "    namespace core\n",
            "    entity_rule e1 2026-12-05T12:00:00Z {\n",
            "        directive doc\n",
            "        blocks closed\n",
            "        max_blocks 2\n",
            "        allow_block section 1 2\n",
            "    }\n",
            "    block_rule b1 2026-12-05T12:00:00Z {\n",
            "        directive section\n",
            "        applies_to doc\n",
            "        sub_blocks closed\n",
            "        sub_block item 0 1\n",
            "    }\n",
            "    sub_block_rule s1 2026-12-05T12:00:00Z {\n",
            "        directive item\n",
            "        parent section\n",
            "        sub_blocks closed\n",
            "    }\n",
            "}\n",
        );
        let ruleset_ast = parse_nom_base_str(ruleset_src).expect("valid ruleset");
        let registry = compile(&[RulesetInput {
            file_node: &ruleset_ast,
            origin: RulesetOrigin::Core,
            verified_namespace: "core",
        }])
        .expect("compile ruleset");

        let valid_doc = parse_nom_base_str(concat!(
            "NOM 1.0.0\n",
            "doc 8jKaCdOkD2 2026-12-05T12:00:00Z {\n",
            "    section sec1 2026-12-05T12:00:00Z {\n",
            "        item i1 {\n",
            "        }\n",
            "    }\n",
            "}\n",
        ))
        .expect("valid doc");
        let ok_report = validate(&valid_doc, &registry);
        assert_eq!(ok_report.diagnostics, Vec::new());

        let invalid_doc = parse_nom_base_str(concat!(
            "NOM 1.0.0\n",
            "doc 8jKaCdOkD2 2026-12-05T12:00:00Z {\n",
            "    section sec1 2026-12-05T12:00:00Z {\n",
            "        item i1 {\n",
            "            rogue r1 {\n",
            "            }\n",
            "        }\n",
            "    }\n",
            "    extra x1 2026-12-05T12:00:00Z {\n",
            "    }\n",
            "}\n",
        ))
        .expect("invalid doc parses L1");
        let report = validate(&invalid_doc, &registry);
        let codes_and_addrs: Vec<(DiagnosticCode, &str)> = report
            .diagnostics
            .iter()
            .map(|diag| (diag.code, diag.address.as_str()))
            .collect();
        assert_eq!(
            codes_and_addrs,
            vec![
                (DiagnosticCode::MaxBlocksExceeded, "8jKaCdOkD2"),
                (DiagnosticCode::DisallowedSubBlock, "8jKaCdOkD2:sec1:i1:r1"),
                (DiagnosticCode::DisallowedBlock, "8jKaCdOkD2:x1"),
            ]
        );
    }

    #[test]
    fn embed_blocks_validates_active_embedded_block_rules_and_guards_recursion_and_degradation() {
        let core_rs = parse_nom_base_str(concat!(
            "NOM 1.0.0\n",
            "ruleset 1cOrErS001 2026-12-05T12:00:00Z {\n",
            "    ruleset_spec 0.5.0\n",
            "    version 1.0.0\n",
            "    namespace core\n",
            "    entity_rule ent-doc 2026-12-05T12:00:00Z {\n",
            "        directive document\n",
            "        blocks open\n",
            "    }\n",
            "}\n",
        ))
        .expect("core ruleset parses");
        let infobox_rs = parse_nom_base_str(concat!(
            "NOM 1.0.0\n",
            "ruleset 2iNfOrS001 2026-12-05T12:00:00Z {\n",
            "    ruleset_spec 0.5.0\n",
            "    version 0.1.0\n",
            "    namespace app-infobox\n",
            "    block_rule blk-infobox 2026-12-05T12:00:00Z {\n",
            "        directive app-infobox::infobox\n",
            "        applies_to *\n",
            "        sub_blocks closed\n",
            "        sub_block slot 0 8\n",
            "    }\n",
            "    sub_block_rule sub-slot 2026-12-05T12:00:00Z {\n",
            "        directive slot\n",
            "        parent app-infobox::infobox\n",
            "        sub_blocks open\n",
            "        embed_blocks true\n",
            "        unknown_sub_blocks preserve\n",
            "    }\n",
            "}\n",
        ))
        .expect("infobox ruleset parses");
        let media_rs = parse_nom_base_str(concat!(
            "NOM 1.0.0\n",
            "ruleset 3mEdIaR001 2026-12-05T12:00:00Z {\n",
            "    ruleset_spec 0.5.0\n",
            "    version 0.1.0\n",
            "    namespace app-media\n",
            "    block_rule blk-image 2026-12-05T12:00:00Z {\n",
            "        directive app-media::image\n",
            "        applies_to *\n",
            "        sub_blocks closed\n",
            "        field src {\n",
            "            name src\n",
            "            cardinality 1 1\n",
            "            arg 1 {\n",
            "                type string\n",
            "                length 1 512\n",
            "            }\n",
            "        }\n",
            "    }\n",
            "}\n",
        ))
        .expect("media ruleset parses");
        let nested_rs = parse_nom_base_str(concat!(
            "NOM 1.0.0\n",
            "ruleset 4mErMdR001 2026-12-05T12:00:00Z {\n",
            "    ruleset_spec 0.5.0\n",
            "    version 0.1.0\n",
            "    namespace mermaid\n",
            "    block_rule blk-diagram 2026-12-05T12:00:00Z {\n",
            "        directive mermaid::diagram\n",
            "        applies_to *\n",
            "        sub_blocks open\n",
            "        embed_blocks true\n",
            "        unknown_sub_blocks preserve\n",
            "        field code {\n",
            "            name code\n",
            "            cardinality 1 1\n",
            "            arg 1 {\n",
            "                type string\n",
            "            }\n",
            "        }\n",
            "    }\n",
            "    sub_block_rule sub-note 2026-12-05T12:00:00Z {\n",
            "        directive note\n",
            "        parent mermaid::diagram\n",
            "        field text {\n",
            "            name text\n",
            "            cardinality 1 1\n",
            "            arg 1 {\n",
            "                type string\n",
            "            }\n",
            "        }\n",
            "    }\n",
            "}\n",
        ))
        .expect("mermaid ruleset parses");

        let registry = compile(&[
            RulesetInput {
                file_node: &core_rs,
                origin: RulesetOrigin::Core,
                verified_namespace: "core",
            },
            RulesetInput {
                file_node: &infobox_rs,
                origin: RulesetOrigin::External,
                verified_namespace: "app-infobox",
            },
            RulesetInput {
                file_node: &media_rs,
                origin: RulesetOrigin::External,
                verified_namespace: "app-media",
            },
            RulesetInput {
                file_node: &nested_rs,
                origin: RulesetOrigin::External,
                verified_namespace: "mermaid",
            },
        ])
        .expect("compile rulesets");

        // 1. Valid embedded app-media::image, valid embedded mermaid::diagram with its own
        //    native sub-block `note`, and an inactive/unknown plugin block preserved silently.
        let valid_doc = parse_nom_base_str(concat!(
            "NOM 1.0.0\n",
            "document 8jKaCdOkD2 2026-12-05T12:00:00Z {\n",
            "    app-infobox::infobox ib1 2026-12-05T12:00:00Z {\n",
            "        slot hero {\n",
            "            app-media::image img1 {\n",
            "                src \"assets/portrait.png\"\n",
            "            }\n",
            "        }\n",
            "        slot diag {\n",
            "            mermaid::diagram m1 {\n",
            "                code \"graph TD; A-->B;\"\n",
            "                note n1 {\n",
            "                    text \"Native sub-block stays valid at embed_depth 1\"\n",
            "                }\n",
            "            }\n",
            "        }\n",
            "        slot disabled {\n",
            "            offline::widget w1 {\n",
            "                payload \"preserved\"\n",
            "            }\n",
            "        }\n",
            "    }\n",
            "}\n",
        ))
        .expect("valid doc parses");
        let valid_report = validate(&valid_doc, &registry);
        assert_eq!(
            valid_report.diagnostics,
            Vec::new(),
            "valid embedded blocks, native child sub-blocks, and disabled plugins must validate cleanly"
        );

        // 2. Invalid field inside embedded block, self-embedding, and nested embed_depth > 1.
        let invalid_doc = parse_nom_base_str(concat!(
            "NOM 1.0.0\n",
            "document 8jKaCdOkD2 2026-12-05T12:00:00Z {\n",
            "    app-infobox::infobox ib1 2026-12-05T12:00:00Z {\n",
            "        slot bad_img {\n",
            "            app-media::image img1 {\n",
            "            }\n",
            "        }\n",
            "        slot self_emb {\n",
            "            app-infobox::infobox ib2 {\n",
            "            }\n",
            "        }\n",
            "        slot deep_emb {\n",
            "            mermaid::diagram m1 {\n",
            "                code \"graph LR; A-->B;\"\n",
            "                app-media::image img2 {\n",
            "                    src \"assets/nested.png\"\n",
            "                }\n",
            "            }\n",
            "        }\n",
            "    }\n",
            "}\n",
        ))
        .expect("invalid doc parses");
        let invalid_report = validate(&invalid_doc, &registry);
        let pairs: Vec<(DiagnosticCode, &str)> = invalid_report
            .diagnostics
            .iter()
            .map(|diag| (diag.code, diag.address.as_str()))
            .collect();
        assert_eq!(
            pairs,
            vec![
                (
                    DiagnosticCode::MissingRequiredField,
                    "8jKaCdOkD2:ib1:bad_img:img1"
                ),
                (
                    DiagnosticCode::DisallowedSubBlock,
                    "8jKaCdOkD2:ib1:self_emb:ib2"
                ),
                (
                    DiagnosticCode::DisallowedSubBlock,
                    "8jKaCdOkD2:ib1:deep_emb:m1:img2"
                ),
            ]
        );
    }
}
