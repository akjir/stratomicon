// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Validation context types, rule scope projections, stack-backed occurrence counters, bounded
//! [`DiagnosticSink`], and diagnostic builders shared across the Layer 2 validator.

use std::collections::BTreeSet;

use stratomicon_library::nom_base::model::SourceSpan;

use crate::diagnostics::{
    DiagnosticCode, DiagnosticSeverity, EntityValidationStatus, ValidationDiagnostic,
    ValidationReport,
};
use crate::model::{
    BlockRefBound, BlocksMode, FieldRule, UnknownMemberPolicy, WildcardFieldRule,
    MAX_DIAGNOSTICS_PER_FILE,
};
use crate::registry::{BlockRule, EntityRule, SubBlockRule};

/// Inline stack capacity for per-container `allow_block` / `sub_block` occurrence counts.
const INLINE_CHILD_BLOCK_CAPACITY: usize = 16;

/// Inline stack capacity for per-container named `field` occurrence counts.
const INLINE_NAMED_FIELD_CAPACITY: usize = 16;

/// Unified read-only view of a [`BlockRule`] or [`SubBlockRule`] during recursive tree validation.
#[derive(Clone, Copy)]
pub(super) enum BlockNodeRuleRef<'a> {
    /// Matched Top-Level `block_rule`.
    Block(&'a BlockRule),
    /// Matched Nested `sub_block_rule`.
    SubBlock(&'a SubBlockRule),
}

impl<'a> BlockNodeRuleRef<'a> {
    /// Returns true when `child_directive` is explicitly listed in `sub_block`.
    pub(super) fn allows_sub_block(self, child_directive: &str) -> bool {
        match self {
            Self::Block(rule) => rule.allows_sub_block(child_directive),
            Self::SubBlock(rule) => rule.allows_sub_block(child_directive),
        }
    }

    /// Returns the [`FieldRuleScope`] for validating direct Fields of this Block/Sub-Block.
    pub(super) const fn field_scope(self) -> FieldRuleScope<'a> {
        match self {
            Self::Block(rule) => FieldRuleScope::Block(rule),
            Self::SubBlock(rule) => FieldRuleScope::SubBlock(rule),
        }
    }

    /// Returns the optional `max_stmts` bound.
    pub(super) const fn max_stmts(self) -> Option<usize> {
        match self {
            Self::Block(rule) => rule.max_stmts(),
            Self::SubBlock(rule) => rule.max_stmts(),
        }
    }

    /// Returns the originating `(ruleset_id, rule_id)` metadata.
    pub(super) fn meta(self) -> RuleOriginMeta<'a> {
        self.field_scope().meta()
    }

    /// Returns the owning namespace of this rule (`"core"` or `<plugin_id>`).
    pub(super) fn namespace(self) -> &'a str {
        match self {
            Self::Block(rule) => rule.namespace(),
            Self::SubBlock(rule) => rule.namespace(),
        }
    }

    /// Returns the declaration-order index of an explicit `sub_block` bound, if listed.
    pub(super) fn sub_block_index_by_directive(self, child_directive: &str) -> Option<usize> {
        match self {
            Self::Block(rule) => rule.sub_block_index_by_directive(child_directive),
            Self::SubBlock(rule) => rule.sub_block_index_by_directive(child_directive),
        }
    }

    /// Returns explicit `sub_block` cardinality bounds in declaration order.
    pub(super) fn sub_block_refs(self) -> &'a [BlockRefBound] {
        match self {
            Self::Block(rule) => rule.sub_block_refs(),
            Self::SubBlock(rule) => rule.sub_block_refs(),
        }
    }

    /// Returns whether Nested Sub-Blocks are `open` or `closed`.
    pub(super) const fn sub_blocks_mode(self) -> BlocksMode {
        match self {
            Self::Block(rule) => rule.sub_blocks_mode(),
            Self::SubBlock(rule) => rule.sub_blocks_mode(),
        }
    }

    /// Returns the unknown Nested Sub-Block policy.
    pub(super) const fn unknown_sub_blocks(self) -> UnknownMemberPolicy {
        match self {
            Self::Block(rule) => rule.unknown_sub_blocks(),
            Self::SubBlock(rule) => rule.unknown_sub_blocks(),
        }
    }
}

/// Pair of cardinality diagnostic codes for `allow_block` or `sub_block` bounds.
#[derive(Clone, Copy)]
pub(super) struct ChildBlockCodes {
    /// Diagnostic emitted when fewer than `min` matching child blocks appear.
    pub(super) missing: DiagnosticCode,
    /// Diagnostic emitted when more than `max` matching child blocks appear.
    pub(super) too_many: DiagnosticCode,
}

/// Stack-backed child block occurrence counter aligned with `allow_blocks()` / `sub_block_refs()`.
pub(super) enum ChildBlockCounts {
    /// Rule declares zero explicit child block cardinality bounds; counting is skipped.
    Empty,
    /// Inline stack counter array avoiding heap allocation for `1..=16` bounds.
    Inline([usize; INLINE_CHILD_BLOCK_CAPACITY]),
    /// Heap spill counter buffer for `17..=64` bounds.
    Spilled(Vec<usize>),
}

impl ChildBlockCounts {
    /// Creates an occurrence counter sized to `bound_count` explicit child block references.
    #[must_use]
    pub(super) fn new(bound_count: usize) -> Self {
        if bound_count == 0 {
            Self::Empty
        } else if bound_count <= INLINE_CHILD_BLOCK_CAPACITY {
            Self::Inline([0; INLINE_CHILD_BLOCK_CAPACITY])
        } else {
            Self::Spilled(vec![0; bound_count])
        }
    }

    /// Returns the recorded count for the bound at `index`, or `0` if empty or out of bounds.
    #[must_use]
    pub(super) fn get(&self, index: usize) -> usize {
        match self {
            Self::Empty => 0,
            Self::Inline(inline) => inline.get(index).copied().unwrap_or(0),
            Self::Spilled(spilled) => spilled.get(index).copied().unwrap_or(0),
        }
    }

    /// Increments the recorded count for the bound at `index` using saturating arithmetic.
    pub(super) fn increment(&mut self, index: usize) {
        let slice = match self {
            Self::Empty => return,
            Self::Inline(inline) => inline.as_mut_slice(),
            Self::Spilled(spilled) => spilled.as_mut_slice(),
        };
        if let Some(slot) = slice.get_mut(index) {
            *slot = slot.saturating_add(1);
        }
    }

    /// Returns true when at least one explicit child block bound is being tracked.
    #[must_use]
    pub(super) const fn is_tracking(&self) -> bool {
        !matches!(self, Self::Empty)
    }
}

/// Canonical address, source span, and originating rule anchor for emitted diagnostics.
#[derive(Clone, Copy)]
pub(super) struct DiagnosticAnchor<'a> {
    /// Canonical `NOM Base` Entity or Block address string.
    pub(super) address: &'a str,
    /// Originating `(ruleset_id, rule_id)` metadata.
    pub(super) meta: RuleOriginMeta<'a>,
    /// One-based source span of the offending AST node.
    pub(super) span: SourceSpan,
}

/// Bounded diagnostic accumulator enforcing `MAX_DIAGNOSTICS_PER_FILE` (`256`) truncation semantics.
pub(super) struct DiagnosticSink {
    diagnostics: Vec<ValidationDiagnostic>,
    truncated: bool,
}

impl DiagnosticSink {
    /// Creates an empty [`DiagnosticSink`].
    pub(super) fn new() -> Self {
        Self {
            diagnostics: Vec::new(),
            truncated: false,
        }
    }

    /// Emits one diagnostic or marks `truncated = true` when a 257th diagnostic is attempted.
    pub(super) fn emit(&mut self, diagnostic: ValidationDiagnostic) -> bool {
        if self.diagnostics.len() >= MAX_DIAGNOSTICS_PER_FILE {
            self.truncated = true;
            return false;
        }
        self.diagnostics.push(diagnostic);
        true
    }

    /// Consumes this sink into a finalized [`ValidationReport`].
    pub(super) fn into_report(self, entity_status: EntityValidationStatus) -> ValidationReport {
        ValidationReport {
            diagnostics: self.diagnostics,
            entity_status,
            truncated: self.truncated,
        }
    }

    /// Returns true once evaluation must halt because the diagnostic cap was exceeded.
    pub(super) const fn is_truncated(&self) -> bool {
        self.truncated
    }
}

/// Unified read-only view of an Entity, Block, or Sub-Block rule's field validation rules.
#[derive(Clone, Copy)]
pub(super) enum FieldRuleScope<'a> {
    /// Direct fields of a Top-Level `block_rule`.
    Block(&'a BlockRule),
    /// Direct fields of a root `entity_rule`.
    Entity(&'a EntityRule),
    /// Direct fields of a Nested `sub_block_rule`.
    SubBlock(&'a SubBlockRule),
}

impl<'a> FieldRuleScope<'a> {
    /// Returns the optional `any_field` wildcard rule.
    pub(super) const fn any_field(self) -> Option<&'a WildcardFieldRule> {
        match self {
            Self::Block(rule) => rule.any_field(),
            Self::Entity(rule) => rule.any_field(),
            Self::SubBlock(rule) => rule.any_field(),
        }
    }

    /// Returns the declaration-order index of the named `field` rule matching `name`.
    pub(super) fn field_index_by_name(self, name: &str) -> Option<usize> {
        match self {
            Self::Block(rule) => rule.field_index_by_name(name),
            Self::Entity(rule) => rule.field_index_by_name(name),
            Self::SubBlock(rule) => rule.field_index_by_name(name),
        }
    }

    /// Returns all named [`FieldRule`]s in rule declaration order.
    pub(super) fn fields(self) -> &'a [FieldRule] {
        match self {
            Self::Block(rule) => rule.fields(),
            Self::Entity(rule) => rule.fields(),
            Self::SubBlock(rule) => rule.fields(),
        }
    }

    /// Returns the originating `(ruleset_id, rule_id)` metadata.
    pub(super) fn meta(self) -> RuleOriginMeta<'a> {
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
    pub(super) const fn unknown_fields(self) -> UnknownMemberPolicy {
        match self {
            Self::Block(rule) => rule.unknown_fields(),
            Self::Entity(rule) => rule.unknown_fields(),
            Self::SubBlock(rule) => rule.unknown_fields(),
        }
    }
}

/// Optional field and 1-based argument coordinates for field/argument diagnostics.
#[derive(Clone)]
pub(super) struct FieldSlotTarget {
    /// Optional 1-based positional argument index.
    pub(super) arg_index: Option<usize>,
    /// Optional direct Field directive name.
    pub(super) field_name: Option<String>,
}

impl FieldSlotTarget {
    /// Empty target for Entity and Block diagnostics without a specific Field or argument.
    pub(super) const NONE: Self = Self {
        arg_index: None,
        field_name: None,
    };
}

/// Per-container occurrence tracker for named `field` rules and `any_field` wildcard keys.
pub(super) struct FieldTracker<'a> {
    /// Previously matched wildcard field names when `unique_keys` is enforced.
    pub(super) seen_wildcard_keys: BTreeSet<&'a str>,
    /// Total occurrences matched by `any_field`.
    pub(super) wildcard_count: usize,
    named_counts: NamedFieldCounts,
}

impl FieldTracker<'_> {
    /// Creates an empty tracker sized to `named_field_count` without heap allocation up to 16 fields.
    #[must_use]
    pub(super) fn new(named_field_count: usize) -> Self {
        Self {
            named_counts: NamedFieldCounts::new(named_field_count),
            seen_wildcard_keys: BTreeSet::new(),
            wildcard_count: 0,
        }
    }

    /// Increments the recorded count for the named field rule at `index`.
    pub(super) fn increment_named(&mut self, index: usize) {
        self.named_counts.increment(index);
    }

    /// Returns the recorded occurrence count for the named field rule at `index`.
    #[must_use]
    pub(super) fn named_count(&self, index: usize) -> usize {
        self.named_counts.get(index)
    }
}

/// Originating rule coordinates attached to every emitted [`ValidationDiagnostic`].
#[derive(Clone, Copy)]
pub(super) struct RuleOriginMeta<'a> {
    /// Originating rule `<block_id>`.
    pub(super) rule_id: &'a str,
    /// Originating `ruleset` `<entity_id>`.
    pub(super) ruleset_id: &'a str,
}

/// Inline-first named field occurrence counter avoiding heap allocation for `<= 16` named fields.
enum NamedFieldCounts {
    /// Stack-backed counter array for rules with up to [`INLINE_NAMED_FIELD_CAPACITY`] fields.
    Inline([usize; INLINE_NAMED_FIELD_CAPACITY]),
    /// Heap-backed counter buffer for rules exceeding [`INLINE_NAMED_FIELD_CAPACITY`] fields.
    Spilled(Vec<usize>),
}

impl NamedFieldCounts {
    /// Creates a zero-initialized counter buffer for `named_field_count` fields.
    fn new(named_field_count: usize) -> Self {
        if named_field_count <= INLINE_NAMED_FIELD_CAPACITY {
            Self::Inline([0; INLINE_NAMED_FIELD_CAPACITY])
        } else {
            Self::Spilled(vec![0; named_field_count])
        }
    }

    /// Returns the recorded count at `index`, or `0` if out of bounds.
    fn get(&self, index: usize) -> usize {
        let slice = match self {
            Self::Inline(inline) => inline.as_slice(),
            Self::Spilled(spilled) => spilled.as_slice(),
        };
        slice.get(index).copied().unwrap_or(0)
    }

    /// Increments the recorded count at `index` using saturating arithmetic.
    fn increment(&mut self, index: usize) {
        let slice = match self {
            Self::Inline(inline) => inline.as_mut_slice(),
            Self::Spilled(spilled) => spilled.as_mut_slice(),
        };
        if let Some(slot) = slice.get_mut(index) {
            *slot = slot.saturating_add(1);
        }
    }
}

/// Constructs one [`ValidationDiagnostic`] from normalized coordinates and metadata.
pub(super) fn build_diagnostic(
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
