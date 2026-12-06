// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Pure, read-only Layer 2 `STRAT-RULESET 0.5.0` validator (`STRAT-RULESET-013` to `STRAT-RULESET-015`).

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::model::{
    BlockMember, BlockNode, EntityNode, FieldNode, FileNode, SourceSpan, MAX_NESTING_DEPTH,
};

use crate::ruleset::diagnostics::{
    DiagnosticCode, DiagnosticSeverity, EntityValidationStatus, ValidationDiagnostic,
    ValidationReport,
};
use crate::ruleset::model::{
    ArgSlotRule, BlockRefBound, BlocksMode, FieldRule, UnknownMemberPolicy, WildcardFieldRule,
    MAX_DIAGNOSTICS_PER_FILE,
};
use crate::ruleset::primitives::validate_slot_argument;
use crate::ruleset::registry::{BlockRule, CompiledRegistry, EntityRule, SubBlockRule};

/// Bounded diagnostic accumulator enforcing `MAX_DIAGNOSTICS_PER_FILE` (`256`) truncation semantics.
struct DiagnosticSink {
    diagnostics: Vec<ValidationDiagnostic>,
    truncated: bool,
}

impl DiagnosticSink {
    /// Creates an empty [`DiagnosticSink`].
    fn new() -> Self {
        Self {
            diagnostics: Vec::new(),
            truncated: false,
        }
    }

    /// Emits one diagnostic or marks `truncated = true` when a 257th diagnostic is attempted.
    fn emit(&mut self, diagnostic: ValidationDiagnostic) -> bool {
        if self.diagnostics.len() >= MAX_DIAGNOSTICS_PER_FILE {
            self.truncated = true;
            return false;
        }
        self.diagnostics.push(diagnostic);
        true
    }

    /// Returns true once evaluation must halt because the diagnostic cap was exceeded.
    const fn is_truncated(&self) -> bool {
        self.truncated
    }
}

/// Originating rule coordinates attached to every emitted [`ValidationDiagnostic`].
#[derive(Clone, Copy)]
struct RuleOriginMeta<'a> {
    rule_id: &'a str,
    ruleset_id: &'a str,
}

/// Canonical address, source span, and originating rule anchor for emitted diagnostics.
#[derive(Clone, Copy)]
struct DiagnosticAnchor<'a> {
    address: &'a str,
    meta: RuleOriginMeta<'a>,
    span: SourceSpan,
}

/// Optional field and 1-based argument coordinates for field/argument diagnostics.
#[derive(Clone)]
struct FieldSlotTarget {
    arg_index: Option<usize>,
    field_name: Option<String>,
}

impl FieldSlotTarget {
    /// Empty target for Entity and Block diagnostics without a specific Field or argument.
    const NONE: Self = Self {
        arg_index: None,
        field_name: None,
    };
}

/// Pair of cardinality diagnostic codes for `allow_block` or `sub_block` bounds.
#[derive(Clone, Copy)]
struct ChildBlockCodes {
    missing: DiagnosticCode,
    too_many: DiagnosticCode,
}

/// Unified read-only view of an Entity, Block, or Sub-Block rule's field validation rules.
#[derive(Clone, Copy)]
enum FieldRuleScope<'a> {
    Block(&'a BlockRule),
    Entity(&'a EntityRule),
    SubBlock(&'a SubBlockRule),
}

impl<'a> FieldRuleScope<'a> {
    /// Returns the optional `any_field` wildcard rule.
    const fn any_field(self) -> Option<&'a WildcardFieldRule> {
        match self {
            Self::Block(rule) => rule.any_field(),
            Self::Entity(rule) => rule.any_field(),
            Self::SubBlock(rule) => rule.any_field(),
        }
    }

    /// Returns the declaration-order index of the named `field` rule matching `name`.
    fn field_index_by_name(self, name: &str) -> Option<usize> {
        match self {
            Self::Block(rule) => rule.field_index_by_name(name),
            Self::Entity(rule) => rule.field_index_by_name(name),
            Self::SubBlock(rule) => rule.field_index_by_name(name),
        }
    }

    /// Returns all named [`FieldRule`]s in rule declaration order.
    fn fields(self) -> &'a [FieldRule] {
        match self {
            Self::Block(rule) => rule.fields(),
            Self::Entity(rule) => rule.fields(),
            Self::SubBlock(rule) => rule.fields(),
        }
    }

    /// Returns the originating `(ruleset_id, rule_id)` metadata.
    fn meta(self) -> RuleOriginMeta<'a> {
        match self {
            Self::Block(rule) => RuleOriginMeta {
                rule_id: rule.rule_id(),
                ruleset_id: rule.ruleset_id(),
            },
            Self::Entity(rule) => RuleOriginMeta {
                rule_id: rule.rule_id(),
                ruleset_id: rule.ruleset_id(),
            },
            Self::SubBlock(rule) => RuleOriginMeta {
                rule_id: rule.rule_id(),
                ruleset_id: rule.ruleset_id(),
            },
        }
    }

    /// Returns the unknown direct Field policy.
    const fn unknown_fields(self) -> UnknownMemberPolicy {
        match self {
            Self::Block(rule) => rule.unknown_fields(),
            Self::Entity(rule) => rule.unknown_fields(),
            Self::SubBlock(rule) => rule.unknown_fields(),
        }
    }
}

/// Unified read-only view of a [`BlockRule`] or [`SubBlockRule`] during recursive tree validation.
#[derive(Clone, Copy)]
enum BlockNodeRuleRef<'a> {
    Block(&'a BlockRule),
    SubBlock(&'a SubBlockRule),
}

impl<'a> BlockNodeRuleRef<'a> {
    /// Returns true when `child_directive` is explicitly listed in `sub_block`.
    fn allows_sub_block(self, child_directive: &str) -> bool {
        match self {
            Self::Block(rule) => rule.allows_sub_block(child_directive),
            Self::SubBlock(rule) => rule.allows_sub_block(child_directive),
        }
    }

    /// Returns the [`FieldRuleScope`] for validating direct Fields of this Block/Sub-Block.
    const fn field_scope(self) -> FieldRuleScope<'a> {
        match self {
            Self::Block(rule) => FieldRuleScope::Block(rule),
            Self::SubBlock(rule) => FieldRuleScope::SubBlock(rule),
        }
    }

    /// Returns the optional `max_stmts` bound.
    const fn max_stmts(self) -> Option<usize> {
        match self {
            Self::Block(rule) => rule.max_stmts(),
            Self::SubBlock(rule) => rule.max_stmts(),
        }
    }

    /// Returns the originating `(ruleset_id, rule_id)` metadata.
    fn meta(self) -> RuleOriginMeta<'a> {
        self.field_scope().meta()
    }

    /// Returns the owning namespace of this rule (`"core"` or `<plugin_id>`).
    fn namespace(self) -> &'a str {
        match self {
            Self::Block(rule) => rule.namespace(),
            Self::SubBlock(rule) => rule.namespace(),
        }
    }

    /// Returns explicit `sub_block` cardinality bounds in declaration order.
    fn sub_block_refs(self) -> &'a [BlockRefBound] {
        match self {
            Self::Block(rule) => rule.sub_block_refs(),
            Self::SubBlock(rule) => rule.sub_block_refs(),
        }
    }

    /// Returns whether Nested Sub-Blocks are `open` or `closed`.
    const fn sub_blocks_mode(self) -> BlocksMode {
        match self {
            Self::Block(rule) => rule.sub_blocks_mode(),
            Self::SubBlock(rule) => rule.sub_blocks_mode(),
        }
    }

    /// Returns the unknown Nested Sub-Block policy.
    const fn unknown_sub_blocks(self) -> UnknownMemberPolicy {
        match self {
            Self::Block(rule) => rule.unknown_sub_blocks(),
            Self::SubBlock(rule) => rule.unknown_sub_blocks(),
        }
    }
}

/// Per-container occurrence tracker for named `field` rules and `any_field` wildcard keys.
struct FieldTracker<'a> {
    named_counts: Vec<usize>,
    seen_wildcard_keys: BTreeSet<&'a str>,
    wildcard_count: usize,
}

impl FieldTracker<'_> {
    /// Creates an empty tracker sized to `named_field_count`.
    fn new(named_field_count: usize) -> Self {
        Self {
            named_counts: vec![0; named_field_count],
            seen_wildcard_keys: BTreeSet::new(),
            wildcard_count: 0,
        }
    }
}

/// Evaluates a Layer-1-valid [`FileNode`] read-only against `registry` (`STRAT-RULESET-013` to `015`).
#[must_use]
pub(crate) fn validate(file_node: &FileNode, registry: &CompiledRegistry) -> ValidationReport {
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

    ValidationReport {
        diagnostics: sink.diagnostics,
        entity_status,
        truncated: sink.truncated,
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
                    FieldSlotTarget {
                        arg_index: None,
                        field_name: None,
                    },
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
                FieldSlotTarget {
                    arg_index: None,
                    field_name: None,
                },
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
                    FieldSlotTarget {
                        arg_index: None,
                        field_name: None,
                    },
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

/// Executes Steps 1 to 4 of the Field Matching Algorithm (`STRAT-RULESET-014`).
fn validate_one_field<'a>(
    field: &'a FieldNode,
    addr: &str,
    scope: FieldRuleScope<'_>,
    tracker: &mut FieldTracker<'a>,
    sink: &mut DiagnosticSink,
) {
    let meta = scope.meta();
    // Step 1: Named match first.
    if let Some(index) = scope.field_index_by_name(&field.name) {
        tracker.named_counts[index] = tracker.named_counts[index].saturating_add(1);
        let rule = &scope.fields()[index];
        let (min_args, max_args) = rule.argument_arity_bounds();
        validate_field_arguments(
            field,
            addr,
            rule.fixed_args(),
            rule.rest_arg(),
            (min_args, max_args),
            meta,
            sink,
        );
        return;
    }

    // Step 2: Wildcard fallback.
    let field_anchor = DiagnosticAnchor {
        address: addr,
        meta,
        span: field.location(),
    };
    if let Some(wildcard) = scope.any_field() {
        tracker.wildcard_count = tracker.wildcard_count.saturating_add(1);
        if wildcard.unique_keys()
            && !tracker.seen_wildcard_keys.insert(field.name.as_str())
            && !sink.emit(build_diagnostic(
                DiagnosticSeverity::Error,
                DiagnosticCode::DuplicateFieldKey,
                field_anchor,
                FieldSlotTarget {
                    arg_index: None,
                    field_name: Some(field.name.clone()),
                },
                format!("Duplicate wildcard field key `{}`.", field.name),
            ))
        {
            return;
        }
        let (min_args, max_args) = wildcard.argument_arity_bounds();
        validate_field_arguments(
            field,
            addr,
            wildcard.fixed_args(),
            wildcard.rest_arg(),
            (min_args, max_args),
            meta,
            sink,
        );
        return;
    }

    // Step 3: Unknown field policy.
    let severity = match scope.unknown_fields() {
        UnknownMemberPolicy::Preserve => return,
        UnknownMemberPolicy::Warn => DiagnosticSeverity::Warning,
        UnknownMemberPolicy::Reject => DiagnosticSeverity::Error,
    };
    sink.emit(build_diagnostic(
        severity,
        DiagnosticCode::UnknownField,
        field_anchor,
        FieldSlotTarget {
            arg_index: None,
            field_name: Some(field.name.clone()),
        },
        format!("Unknown field `{}`.", field.name),
    ));
}

/// Validates arity and each present argument through the 3-stage gate (`STRAT-RULESET-014` Step 4).
fn validate_field_arguments(
    field: &FieldNode,
    addr: &str,
    fixed_args: &[ArgSlotRule],
    rest_arg: Option<&ArgSlotRule>,
    arity_bounds: (usize, usize),
    meta: RuleOriginMeta<'_>,
    sink: &mut DiagnosticSink,
) {
    let (min_allowed, max_allowed) = arity_bounds;
    let actual = field.arguments.len();
    let field_anchor = DiagnosticAnchor {
        address: addr,
        meta,
        span: field.location(),
    };
    if actual < min_allowed {
        if !sink.emit(build_diagnostic(
            DiagnosticSeverity::Error,
            DiagnosticCode::TooFewArguments,
            field_anchor,
            FieldSlotTarget {
                arg_index: None,
                field_name: Some(field.name.clone()),
            },
            format!(
                "Field `{}` has {actual} argument(s); minimum required is {min_allowed}.",
                field.name
            ),
        )) {
            return;
        }
    } else if actual > max_allowed
        && !sink.emit(build_diagnostic(
            DiagnosticSeverity::Error,
            DiagnosticCode::TooManyArguments,
            field_anchor,
            FieldSlotTarget {
                arg_index: None,
                field_name: Some(field.name.clone()),
            },
            format!(
                "Field `{}` has {actual} argument(s); maximum permitted is {max_allowed}.",
                field.name
            ),
        ))
    {
        return;
    }

    let check_count = actual.min(max_allowed);
    for zero_index in 0..check_count {
        if sink.is_truncated() {
            return;
        }
        let slot = if zero_index < fixed_args.len() {
            &fixed_args[zero_index]
        } else if let Some(rest) = rest_arg {
            rest
        } else {
            break;
        };
        if let Err((code, message)) = validate_slot_argument(&field.arguments[zero_index], slot) {
            sink.emit(build_diagnostic(
                DiagnosticSeverity::Error,
                code,
                DiagnosticAnchor {
                    address: addr,
                    meta,
                    span: field.argument_location(zero_index),
                },
                FieldSlotTarget {
                    arg_index: Some(zero_index + 1),
                    field_name: Some(field.name.clone()),
                },
                message.to_owned(),
            ));
        }
    }
}

/// Executes Step 5 of the Field Matching Algorithm (named `field` cardinalities then `any_field`).
fn check_field_cardinalities(
    anchor: DiagnosticAnchor<'_>,
    scope: FieldRuleScope<'_>,
    tracker: &FieldTracker<'_>,
    sink: &mut DiagnosticSink,
) {
    for (index, field_rule) in scope.fields().iter().enumerate() {
        if sink.is_truncated() {
            return;
        }
        let count = tracker.named_counts[index];
        if count < field_rule.min_occurrences() {
            sink.emit(build_diagnostic(
                DiagnosticSeverity::Error,
                DiagnosticCode::MissingRequiredField,
                anchor,
                FieldSlotTarget {
                    arg_index: None,
                    field_name: Some(field_rule.name().to_owned()),
                },
                format!(
                    "Field `{}` occurred {count} time(s); minimum required is {}.",
                    field_rule.name(),
                    field_rule.min_occurrences()
                ),
            ));
        } else if count > field_rule.max_occurrences() {
            sink.emit(build_diagnostic(
                DiagnosticSeverity::Error,
                DiagnosticCode::TooManyFields,
                anchor,
                FieldSlotTarget {
                    arg_index: None,
                    field_name: Some(field_rule.name().to_owned()),
                },
                format!(
                    "Field `{}` occurred {count} time(s); maximum permitted is {}.",
                    field_rule.name(),
                    field_rule.max_occurrences()
                ),
            ));
        }
    }

    if sink.is_truncated() {
        return;
    }
    if let Some(wildcard) = scope.any_field() {
        let count = tracker.wildcard_count;
        if count < wildcard.min_occurrences() {
            sink.emit(build_diagnostic(
                DiagnosticSeverity::Error,
                DiagnosticCode::MissingRequiredField,
                anchor,
                FieldSlotTarget {
                    arg_index: None,
                    field_name: None,
                },
                format!(
                    "Wildcard fields occurred {count} time(s); minimum required is {}.",
                    wildcard.min_occurrences()
                ),
            ));
        } else if count > wildcard.max_occurrences() {
            sink.emit(build_diagnostic(
                DiagnosticSeverity::Error,
                DiagnosticCode::TooManyFields,
                anchor,
                FieldSlotTarget {
                    arg_index: None,
                    field_name: None,
                },
                format!(
                    "Wildcard fields occurred {count} time(s); maximum permitted is {}.",
                    wildcard.max_occurrences()
                ),
            ));
        }
    }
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
                FieldSlotTarget {
                    arg_index: None,
                    field_name: None,
                },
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
                FieldSlotTarget {
                    arg_index: None,
                    field_name: None,
                },
                format!(
                    "Child block `{}` occurred {count} time(s); maximum permitted is {}.",
                    bound.directive, bound.max
                ),
            ));
        }
    }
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
        FieldSlotTarget {
            arg_index: None,
            field_name: None,
        },
        format!("Unknown block directive `{directive}`."),
    ));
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

/// Appends direct child Sub-Block references of `block` onto `stack`.
fn push_child_sub_blocks<'a>(block: &'a BlockNode, stack: &mut Vec<&'a BlockNode>) {
    for member in &block.children {
        if let BlockMember::SubBlock(child) = member {
            stack.push(child);
        }
    }
}

/// Constructs one [`ValidationDiagnostic`] from normalized coordinates and metadata.
fn build_diagnostic(
    severity: DiagnosticSeverity,
    code: DiagnosticCode,
    anchor: DiagnosticAnchor<'_>,
    target: FieldSlotTarget,
    message: String,
) -> ValidationDiagnostic {
    ValidationDiagnostic {
        address: anchor.address.to_owned(),
        arg_index: target.arg_index,
        code,
        column: anchor.span.column,
        field_name: target.field_name,
        line: anchor.span.line,
        message,
        rule_id: anchor.meta.rule_id.to_owned(),
        ruleset_id: anchor.meta.ruleset_id.to_owned(),
        severity,
    }
}
