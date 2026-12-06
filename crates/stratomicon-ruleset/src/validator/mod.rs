// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, read-only Layer 2 `STRAT-RULESET 0.5.0` validator (`STRAT-RULESET-013` to `STRAT-RULESET-015`).

mod context;
mod fields;

use std::collections::BTreeMap;

use stratomicon_library::nom_base::model::{
    BlockMember, BlockNode, EntityNode, FileNode, MAX_NESTING_DEPTH,
};

use crate::diagnostics::{
    DiagnosticCode, DiagnosticSeverity, EntityValidationStatus, ValidationReport,
};
use crate::model::{BlockRefBound, BlocksMode, UnknownMemberPolicy};
use crate::registry::{CompiledRegistry, EntityRule};
use crate::validator::context::{
    build_diagnostic, BlockNodeRuleRef, ChildBlockCodes, DiagnosticAnchor, DiagnosticSink,
    FieldRuleScope, FieldSlotTarget, FieldTracker, RuleOriginMeta,
};
use crate::validator::fields::{check_field_cardinalities, validate_one_field};

/// Evaluates a Layer-1-valid [`FileNode`] read-only against `registry` (`STRAT-RULESET-013` to `015`).
#[must_use]
pub fn validate(file_node: &FileNode, registry: &CompiledRegistry) -> ValidationReport {
    let entity = &file_node.entity;
    if entity.directive == "ruleset" {
        return ValidationReport {
            diagnostics: Vec::new(),
            entity_status: EntityValidationStatus::MetaRuleset,
            truncated: false,
        };
    }

    let Some(entity_rule) = registry.entity_rule(&entity.directive) else {
        return ValidationReport {
            diagnostics: Vec::new(),
            entity_status: EntityValidationStatus::UnrecognizedEntity,
            truncated: false,
        };
    };

    let entity_status = EntityValidationStatus::Matched {
        rule_id: entity_rule.rule_id().to_owned(),
        ruleset_id: entity_rule.ruleset_id().to_owned(),
    };
    let mut sink = DiagnosticSink::new();
    let entity_addr = entity.id.as_str();
    let entity_span = entity.location();
    let entity_scope = FieldRuleScope::Entity(entity_rule);
    let entity_meta = entity_scope.meta();

    let entity_anchor = DiagnosticAnchor {
        address: entity_addr,
        meta: entity_meta,
        span: entity_span,
    };
    validate_entity_limits_and_fields(entity, entity_rule, entity_anchor, entity_scope, &mut sink);

    // Step 3: Top-Level Blocks in declared order, followed by allow_block cardinalities.
    let mut top_block_counts: BTreeMap<&str, usize> = BTreeMap::new();
    for block in &entity.blocks {
        if sink.is_truncated() {
            break;
        }
        *top_block_counts
            .entry(block.directive.as_str())
            .or_insert(0) += 1;
        validate_top_level_block(
            &entity.directive,
            entity_addr,
            entity_rule,
            block,
            registry,
            &mut sink,
        );
    }
    if !sink.is_truncated() {
        check_child_block_cardinalities(
            entity_anchor,
            entity_rule.allow_blocks(),
            &top_block_counts,
            ChildBlockCodes {
                missing: DiagnosticCode::MissingRequiredBlock,
                too_many: DiagnosticCode::TooManyBlocks,
            },
            &mut sink,
        );
    }

    sink.into_report(entity_status)
}

/// Evaluates `allow_block` or `sub_block` occurrence bounds in rule declaration order.
fn check_child_block_cardinalities(
    anchor: DiagnosticAnchor<'_>,
    bounds: &[BlockRefBound],
    counts: &BTreeMap<&str, usize>,
    codes: ChildBlockCodes,
    sink: &mut DiagnosticSink,
) {
    for bound in bounds {
        if sink.is_truncated() {
            return;
        }
        let count = counts.get(bound.directive.as_str()).copied().unwrap_or(0);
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
}

/// Counts total live blocks (Top-Level plus all Nested Sub-Blocks) iteratively without nested loops.
fn count_total_live_blocks(top_blocks: &[BlockNode]) -> usize {
    let mut stack: Vec<&BlockNode> = top_blocks.iter().collect();
    let mut total: usize = 0;
    while let Some(block) = stack.pop() {
        total = total.saturating_add(1);
        push_child_sub_blocks(block, &mut stack);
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
        UnknownMemberPolicy::Warn => DiagnosticSeverity::Warning,
        UnknownMemberPolicy::Reject => DiagnosticSeverity::Error,
    };
    sink.emit(build_diagnostic(
        severity,
        code,
        anchor,
        FieldSlotTarget::NONE,
        format!("Unknown block directive `{directive}`."),
    ));
}

/// Appends direct child Sub-Block references of `block` onto `stack`.
fn push_child_sub_blocks<'a>(block: &'a BlockNode, stack: &mut Vec<&'a BlockNode>) {
    for member in &block.children {
        if let BlockMember::SubBlock(child) = member {
            stack.push(child);
        }
    }
}

/// Recursively validates a matched Top-Level Block or Nested Sub-Block (`depth 2..=8`).
fn validate_block_node(
    node: &BlockNode,
    addr: &str,
    depth: usize,
    rule: BlockNodeRuleRef<'_>,
    registry: &CompiledRegistry,
    sink: &mut DiagnosticSink,
) {
    if depth > MAX_NESTING_DEPTH || sink.is_truncated() {
        return;
    }
    let node_span = node.location();
    let rule_meta = rule.meta();
    let field_scope = rule.field_scope();

    let node_anchor = DiagnosticAnchor {
        address: addr,
        meta: rule_meta,
        span: node_span,
    };
    if let Some(max_stmts) = rule.max_stmts() {
        if node.children.len() > max_stmts {
            sink.emit(build_diagnostic(
                DiagnosticSeverity::Error,
                DiagnosticCode::MaxStatementsExceeded,
                node_anchor,
                FieldSlotTarget::NONE,
                format!(
                    "Block statement count {} exceeds max_stmts ({max_stmts}).",
                    node.children.len()
                ),
            ));
        }
    }

    let mut field_tracker = FieldTracker::new(field_scope.fields().len());
    let mut sub_counts: BTreeMap<&str, usize> = BTreeMap::new();
    for member in &node.children {
        if sink.is_truncated() {
            return;
        }
        match member {
            BlockMember::Field(field) => {
                validate_one_field(field, addr, field_scope, &mut field_tracker, sink);
            }
            BlockMember::SubBlock(child) => {
                *sub_counts.entry(child.directive.as_str()).or_insert(0) += 1;
                validate_child_sub_block(node, addr, depth, rule, child, registry, sink);
            }
        }
    }

    if sink.is_truncated() {
        return;
    }
    check_field_cardinalities(node_anchor, field_scope, &field_tracker, sink);
    if !sink.is_truncated() {
        check_child_block_cardinalities(
            node_anchor,
            rule.sub_block_refs(),
            &sub_counts,
            ChildBlockCodes {
                missing: DiagnosticCode::MissingRequiredSubBlock,
                too_many: DiagnosticCode::TooManySubBlocks,
            },
            sink,
        );
    }
}

/// Evaluates one direct child Sub-Block under `parent` per `STRAT-RULESET-014` Step 4.
fn validate_child_sub_block(
    parent: &BlockNode,
    parent_addr: &str,
    parent_depth: usize,
    parent_rule: BlockNodeRuleRef<'_>,
    child: &BlockNode,
    registry: &CompiledRegistry,
    sink: &mut DiagnosticSink,
) {
    let child_addr = format!("{parent_addr}:{}", child.id);
    let parent_meta = parent_rule.meta();
    let child_anchor = DiagnosticAnchor {
        address: &child_addr,
        meta: parent_meta,
        span: child.location(),
    };
    match parent_rule.sub_blocks_mode() {
        BlocksMode::Closed => {
            if !parent_rule.allows_sub_block(&child.directive) {
                sink.emit(build_diagnostic(
                    DiagnosticSeverity::Error,
                    DiagnosticCode::DisallowedSubBlock,
                    child_anchor,
                    FieldSlotTarget::NONE,
                    format!(
                        "Sub-block `{}` is not permitted by closed parent `{}`.",
                        child.directive, parent.directive
                    ),
                ));
                return;
            }
            if let Some(sub_rule) = registry.resolve_sub_block_rule(
                parent_rule.namespace(),
                &parent.directive,
                &child.directive,
                false,
            ) {
                validate_block_node(
                    child,
                    &child_addr,
                    parent_depth + 1,
                    BlockNodeRuleRef::SubBlock(sub_rule),
                    registry,
                    sink,
                );
            }
        }
        BlocksMode::Open => {
            if let Some(sub_rule) = registry.resolve_sub_block_rule(
                parent_rule.namespace(),
                &parent.directive,
                &child.directive,
                true,
            ) {
                validate_block_node(
                    child,
                    &child_addr,
                    parent_depth + 1,
                    BlockNodeRuleRef::SubBlock(sub_rule),
                    registry,
                    sink,
                );
            } else if !parent_rule.allows_sub_block(&child.directive) {
                emit_unknown_block_policy(
                    parent_rule.unknown_sub_blocks(),
                    DiagnosticCode::UnknownSubBlock,
                    child_anchor,
                    &child.directive,
                    sink,
                );
            }
        }
    }
}

/// Validates Entity `max_stmts`/`max_blocks` limits and direct Fields (`STRAT-RULESET-014` Step 2).
fn validate_entity_limits_and_fields(
    entity: &EntityNode,
    entity_rule: &EntityRule,
    entity_anchor: DiagnosticAnchor<'_>,
    entity_scope: FieldRuleScope<'_>,
    sink: &mut DiagnosticSink,
) {
    if let Some(max_stmts) = entity_rule.max_stmts() {
        let stmt_count = entity.fields.len().saturating_add(entity.blocks.len());
        if stmt_count > max_stmts {
            sink.emit(build_diagnostic(
                DiagnosticSeverity::Error,
                DiagnosticCode::MaxStatementsExceeded,
                entity_anchor,
                FieldSlotTarget::NONE,
                format!("Entity statement count {stmt_count} exceeds max_stmts ({max_stmts})."),
            ));
        }
    }
    if !sink.is_truncated() {
        if let Some(max_blocks) = entity_rule.max_blocks() {
            let live_blocks = count_total_live_blocks(&entity.blocks);
            if live_blocks > max_blocks {
                sink.emit(build_diagnostic(
                    DiagnosticSeverity::Error,
                    DiagnosticCode::MaxBlocksExceeded,
                    entity_anchor,
                    FieldSlotTarget::NONE,
                    format!(
                        "Entity live block count {live_blocks} exceeds max_blocks ({max_blocks})."
                    ),
                ));
            }
        }
    }

    let mut entity_fields = FieldTracker::new(entity_rule.fields().len());
    for field in &entity.fields {
        if sink.is_truncated() {
            break;
        }
        validate_one_field(
            field,
            entity_anchor.address,
            entity_scope,
            &mut entity_fields,
            sink,
        );
    }
    if !sink.is_truncated() {
        check_field_cardinalities(entity_anchor, entity_scope, &entity_fields, sink);
    }
}

/// Evaluates one Top-Level Block under `entity_rule` per `STRAT-RULESET-014` Step 3.
fn validate_top_level_block(
    entity_directive: &str,
    entity_addr: &str,
    entity_rule: &EntityRule,
    block: &BlockNode,
    registry: &CompiledRegistry,
    sink: &mut DiagnosticSink,
) {
    let block_addr = format!("{entity_addr}:{}", block.id);
    let entity_meta = RuleOriginMeta {
        rule_id: entity_rule.rule_id(),
        ruleset_id: entity_rule.ruleset_id(),
    };
    let block_anchor = DiagnosticAnchor {
        address: &block_addr,
        meta: entity_meta,
        span: block.location(),
    };
    match entity_rule.blocks_mode() {
        BlocksMode::Closed => {
            if !entity_rule.allows_block(&block.directive) {
                sink.emit(build_diagnostic(
                    DiagnosticSeverity::Error,
                    DiagnosticCode::DisallowedBlock,
                    block_anchor,
                    FieldSlotTarget::NONE,
                    format!(
                        "Block `{}` is not permitted by closed entity.",
                        block.directive
                    ),
                ));
                return;
            }
            if let Some(block_rule) =
                registry.resolve_block_rule(entity_directive, &block.directive, false)
            {
                validate_block_node(
                    block,
                    &block_addr,
                    2,
                    BlockNodeRuleRef::Block(block_rule),
                    registry,
                    sink,
                );
            }
        }
        BlocksMode::Open => {
            if let Some(block_rule) =
                registry.resolve_block_rule(entity_directive, &block.directive, true)
            {
                validate_block_node(
                    block,
                    &block_addr,
                    2,
                    BlockNodeRuleRef::Block(block_rule),
                    registry,
                    sink,
                );
            } else if !entity_rule.allows_block(&block.directive) {
                emit_unknown_block_policy(
                    entity_rule.unknown_blocks(),
                    DiagnosticCode::UnknownBlock,
                    block_anchor,
                    &block.directive,
                    sink,
                );
            }
        }
    }
}
