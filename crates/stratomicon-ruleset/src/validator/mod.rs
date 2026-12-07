// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, read-only Layer 2 `STRAT-RULESET 0.5.0` validator (`STRAT-RULESET-013` to `STRAT-RULESET-015`).

mod context;
mod fields;

use stratomicon_library::nom_base::model::{
    BlockMember, BlockNode, EntityNode, FileNode, MAX_NESTING_DEPTH,
};

use crate::diagnostics::{
    DiagnosticCode, DiagnosticSeverity, EntityValidationStatus, ValidationReport,
};
use crate::model::{BlockRefBound, BlocksMode, UnknownMemberPolicy};
use crate::registry::{CompiledRegistry, EntityRule};
use crate::validator::context::{
    build_diagnostic, BlockNodeRuleRef, ChildBlockCodes, ChildBlockCounts, DiagnosticAnchor,
    DiagnosticSink, FieldRuleScope, FieldSlotTarget, FieldTracker, RuleOriginMeta,
};
use crate::validator::fields::{check_field_cardinalities, validate_one_field};

/// Initial tail buffer capacity reserved beyond `<entity_id>` for reusable canonical addresses.
const INITIAL_ADDRESS_TAIL_CAPACITY: usize = 64;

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
    let entity_address = entity.id.as_str();
    let entity_scope = FieldRuleScope::Entity(entity_rule);
    let entity_anchor = DiagnosticAnchor {
        address: entity_address,
        meta: entity_scope.meta(),
        span: entity.location(),
    };
    validate_entity_limits_and_fields(entity, entity_rule, entity_anchor, entity_scope, &mut sink);

    // Step 3: Top-Level Blocks in declared order, followed by allow_block cardinalities.
    let allow_blocks = entity_rule.allow_blocks();
    let mut top_block_counts = ChildBlockCounts::new(allow_blocks.len());
    if !entity.blocks.is_empty() && !sink.is_truncated() {
        validate_entity_top_blocks(
            entity,
            entity_rule,
            registry,
            &mut top_block_counts,
            &mut sink,
        );
    }
    if !sink.is_truncated() && !allow_blocks.is_empty() {
        check_child_block_cardinalities(
            entity_anchor,
            allow_blocks,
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
    counts: &ChildBlockCounts,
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

/// Evaluates one direct child Sub-Block once `address_buffer` holds its canonical child address.
fn evaluate_child_sub_block(
    parent: &BlockNode,
    parent_depth: usize,
    parent_rule: BlockNodeRuleRef<'_>,
    child: &BlockNode,
    registry: &CompiledRegistry,
    address_buffer: &mut String,
    sink: &mut DiagnosticSink,
) {
    let parent_meta = parent_rule.meta();
    match parent_rule.sub_blocks_mode() {
        BlocksMode::Closed => {
            if !parent_rule.allows_sub_block(&child.directive) {
                sink.emit(build_diagnostic(
                    DiagnosticSeverity::Error,
                    DiagnosticCode::DisallowedSubBlock,
                    DiagnosticAnchor {
                        address: address_buffer.as_str(),
                        meta: parent_meta,
                        span: child.location(),
                    },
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
                    parent_depth.saturating_add(1),
                    BlockNodeRuleRef::SubBlock(sub_rule),
                    registry,
                    address_buffer,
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
                    parent_depth.saturating_add(1),
                    BlockNodeRuleRef::SubBlock(sub_rule),
                    registry,
                    address_buffer,
                    sink,
                );
            } else if !parent_rule.allows_sub_block(&child.directive) {
                emit_unknown_block_policy(
                    parent_rule.unknown_sub_blocks(),
                    DiagnosticCode::UnknownSubBlock,
                    DiagnosticAnchor {
                        address: address_buffer.as_str(),
                        meta: parent_meta,
                        span: child.location(),
                    },
                    &child.directive,
                    sink,
                );
            }
        }
    }
}

/// Evaluates one Top-Level Block once `address_buffer` holds its canonical block address.
fn evaluate_top_level_block(
    entity_directive: &str,
    entity_rule: &EntityRule,
    block: &BlockNode,
    registry: &CompiledRegistry,
    address_buffer: &mut String,
    sink: &mut DiagnosticSink,
) {
    let entity_meta = RuleOriginMeta {
        rule_id: entity_rule.rule_id(),
        ruleset_id: entity_rule.ruleset_id(),
    };
    match entity_rule.blocks_mode() {
        BlocksMode::Closed => {
            if !entity_rule.allows_block(&block.directive) {
                sink.emit(build_diagnostic(
                    DiagnosticSeverity::Error,
                    DiagnosticCode::DisallowedBlock,
                    DiagnosticAnchor {
                        address: address_buffer.as_str(),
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
            if let Some(block_rule) =
                registry.resolve_block_rule(entity_directive, &block.directive, false)
            {
                validate_block_node(
                    block,
                    2,
                    BlockNodeRuleRef::Block(block_rule),
                    registry,
                    address_buffer,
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
                    2,
                    BlockNodeRuleRef::Block(block_rule),
                    registry,
                    address_buffer,
                    sink,
                );
            } else if !entity_rule.allows_block(&block.directive) {
                emit_unknown_block_policy(
                    entity_rule.unknown_blocks(),
                    DiagnosticCode::UnknownBlock,
                    DiagnosticAnchor {
                        address: address_buffer.as_str(),
                        meta: entity_meta,
                        span: block.location(),
                    },
                    &block.directive,
                    sink,
                );
            }
        }
    }
}

/// Appends direct child Sub-Block references of `block` onto `stack`.
fn push_child_sub_blocks<'a>(block: &'a BlockNode, stack: &mut Vec<&'a BlockNode>) {
    for member in &block.children {
        if let BlockMember::SubBlock(child) = member {
            stack.push(child);
        }
    }
}

/// Increments the explicit `sub_block` count for `child_directive` when `counts` is tracking bounds.
fn record_sub_block_count(
    rule: BlockNodeRuleRef<'_>,
    child_directive: &str,
    counts: &mut ChildBlockCounts,
) {
    if !counts.is_tracking() {
        return;
    }
    if let Some(bound_index) = rule.sub_block_index_by_directive(child_directive) {
        counts.increment(bound_index);
    }
}

/// Increments the explicit `allow_block` count for `block_directive` when `counts` is tracking bounds.
fn record_top_block_count(
    entity_rule: &EntityRule,
    block_directive: &str,
    counts: &mut ChildBlockCounts,
) {
    if !counts.is_tracking() {
        return;
    }
    if let Some(bound_index) = entity_rule.allow_block_index_by_directive(block_directive) {
        counts.increment(bound_index);
    }
}

/// Recursively validates a matched Top-Level Block or Nested Sub-Block (`depth 2..=8`).
fn validate_block_node(
    node: &BlockNode,
    depth: usize,
    rule: BlockNodeRuleRef<'_>,
    registry: &CompiledRegistry,
    address_buffer: &mut String,
    sink: &mut DiagnosticSink,
) {
    if depth > MAX_NESTING_DEPTH || sink.is_truncated() {
        return;
    }
    let node_span = node.location();
    let rule_meta = rule.meta();
    let field_scope = rule.field_scope();

    if let Some(max_stmts) = rule.max_stmts() {
        if node.children.len() > max_stmts {
            sink.emit(build_diagnostic(
                DiagnosticSeverity::Error,
                DiagnosticCode::MaxStatementsExceeded,
                DiagnosticAnchor {
                    address: address_buffer.as_str(),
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
    let mut field_tracker = FieldTracker::new(field_scope.fields().len());
    let mut sub_counts = ChildBlockCounts::new(sub_block_refs.len());
    for member in &node.children {
        if sink.is_truncated() {
            return;
        }
        match member {
            BlockMember::Field(field) => {
                validate_one_field(
                    field,
                    address_buffer.as_str(),
                    field_scope,
                    &mut field_tracker,
                    sink,
                );
            }
            BlockMember::SubBlock(child) => {
                record_sub_block_count(rule, &child.directive, &mut sub_counts);
                validate_child_sub_block(node, depth, rule, child, registry, address_buffer, sink);
            }
        }
    }

    if sink.is_truncated() {
        return;
    }
    let node_anchor = DiagnosticAnchor {
        address: address_buffer.as_str(),
        meta: rule_meta,
        span: node_span,
    };
    check_field_cardinalities(node_anchor, field_scope, &field_tracker, sink);
    if !sink.is_truncated() && !sub_block_refs.is_empty() {
        check_child_block_cardinalities(
            node_anchor,
            sub_block_refs,
            &sub_counts,
            ChildBlockCodes {
                missing: DiagnosticCode::MissingRequiredSubBlock,
                too_many: DiagnosticCode::TooManySubBlocks,
            },
            sink,
        );
    }
}

/// Evaluates one direct child Sub-Block under `parent`, reusing `address_buffer` across descent.
fn validate_child_sub_block(
    parent: &BlockNode,
    parent_depth: usize,
    parent_rule: BlockNodeRuleRef<'_>,
    child: &BlockNode,
    registry: &CompiledRegistry,
    address_buffer: &mut String,
    sink: &mut DiagnosticSink,
) {
    let previous_len = address_buffer.len();
    address_buffer.push(':');
    address_buffer.push_str(&child.id);
    evaluate_child_sub_block(
        parent,
        parent_depth,
        parent_rule,
        child,
        registry,
        address_buffer,
        sink,
    );
    address_buffer.truncate(previous_len);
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
        let statement_count = entity.fields.len().saturating_add(entity.blocks.len());
        if statement_count > max_stmts {
            sink.emit(build_diagnostic(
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
    if !sink.is_truncated() {
        check_entity_block_limit(entity, entity_rule, entity_anchor, sink);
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

/// Iterates Top-Level Blocks of `entity`, reusing one shared canonical address buffer.
fn validate_entity_top_blocks(
    entity: &EntityNode,
    entity_rule: &EntityRule,
    registry: &CompiledRegistry,
    top_block_counts: &mut ChildBlockCounts,
    sink: &mut DiagnosticSink,
) {
    let mut address_buffer = String::with_capacity(
        entity
            .id
            .len()
            .saturating_add(INITIAL_ADDRESS_TAIL_CAPACITY),
    );
    address_buffer.push_str(&entity.id);
    for block in &entity.blocks {
        if sink.is_truncated() {
            break;
        }
        record_top_block_count(entity_rule, &block.directive, top_block_counts);
        validate_top_level_block(
            &entity.directive,
            entity_rule,
            block,
            registry,
            &mut address_buffer,
            sink,
        );
    }
}

/// Evaluates one Top-Level Block under `entity_rule`, reusing `address_buffer` across descent.
fn validate_top_level_block(
    entity_directive: &str,
    entity_rule: &EntityRule,
    block: &BlockNode,
    registry: &CompiledRegistry,
    address_buffer: &mut String,
    sink: &mut DiagnosticSink,
) {
    let previous_len = address_buffer.len();
    address_buffer.push(':');
    address_buffer.push_str(&block.id);
    evaluate_top_level_block(
        entity_directive,
        entity_rule,
        block,
        registry,
        address_buffer,
        sink,
    );
    address_buffer.truncate(previous_len);
}
