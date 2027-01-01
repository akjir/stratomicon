// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Validation context types, rule scope projections, stack-backed [`InlineCounts`], bounded
//! [`DiagnosticSink`], and diagnostic builders shared across the Layer 2 validator.

use std::collections::BTreeSet;

use stratomicon_library::nom_base::model::{SourceSpan, MAX_NESTING_DEPTH};

use crate::diagnostics::{
    DiagnosticCode, DiagnosticSeverity, EntityValidationStatus, ValidationDiagnostic,
    ValidationReport,
};
use crate::model::{
    BlockRefBound, BlocksMode, FieldRule, UnknownMemberPolicy, WildcardFieldRule,
    MAX_DIAGNOSTICS_PER_FILE,
};
use crate::registry::{BlockRule, EntityRule, SubBlockRule};

/// Inline stack capacity for per-container child block and named field occurrence counts.
const INLINE_COUNT_CAPACITY: usize = 16;

/// Maximum canonical address segments tracked on the stack (`entity_id` plus up to `MAX_NESTING_DEPTH` blocks).
const MAX_ADDRESS_SEGMENTS: usize = MAX_NESTING_DEPTH + 1;

/// Stack-allocated canonical `NOM Base` address segments (`entity_id[:block_id]*`), deferring
/// string formatting and heap allocation until a diagnostic is actually emitted.
pub(super) struct AddressPath<'a> {
    len: usize,
    segments: [&'a str; MAX_ADDRESS_SEGMENTS],
}

impl<'a> AddressPath<'a> {
    /// Initializes an address path rooted at `entity_id` without heap allocation.
    #[must_use]
    pub(super) const fn from_entity_id(entity_id: &'a str) -> Self {
        let mut segments = [""; MAX_ADDRESS_SEGMENTS];
        segments[0] = entity_id;
        Self { len: 1, segments }
    }

    /// Appends one child block ID segment and returns the previous length for [`Self::truncate`].
    pub(super) fn push(&mut self, segment: &'a str) -> usize {
        let previous_len = self.len;
        if let Some(slot) = self.segments.get_mut(self.len) {
            *slot = segment;
            self.len += 1;
        }
        previous_len
    }

    /// Materializes the canonical `:`-delimited `NOM Base` address string on demand.
    #[must_use]
    pub(super) fn to_address_string(&self) -> String {
        let active = self.segments.get(..self.len).unwrap_or(&[]);
        let Some((&first, rest)) = active.split_first() else {
            return String::new();
        };
        if rest.is_empty() {
            return first.to_owned();
        }
        let mut total_bytes = first.len();
        for segment in rest {
            total_bytes = total_bytes.saturating_add(1).saturating_add(segment.len());
        }
        let mut output = String::with_capacity(total_bytes);
        output.push_str(first);
        for segment in rest {
            output.push(':');
            output.push_str(segment);
        }
        output
    }

    /// Restores the address path back to `previous_len` after descending into a child block.
    pub(super) fn truncate(&mut self, previous_len: usize) {
        self.len = self.len.min(previous_len);
    }
}

/// Unified read-only view of a [`BlockRule`] or [`SubBlockRule`] during recursive tree validation.
#[derive(Clone, Copy)]
pub(super) enum BlockNodeRuleRef<'a> {
    /// Matched Top-Level `block_rule`.
    Block(&'a BlockRule),
    /// Matched Nested `sub_block_rule`.
    SubBlock(&'a SubBlockRule),
}

impl<'a> BlockNodeRuleRef<'a> {
    /// Returns true when active Top-Level `block_rule`s for the enclosing Entity may embed as direct children.
    pub(super) const fn embed_blocks(self) -> bool {
        match self {
            Self::Block(rule) => rule.embed_blocks(),
            Self::SubBlock(rule) => rule.embed_blocks(),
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

/// Canonical address path, source span, and originating rule anchor for emitted diagnostics.
#[derive(Clone, Copy)]
pub(super) struct DiagnosticAnchor<'a> {
    /// Canonical `NOM Base` Entity or Block address segments.
    pub(super) address: &'a AddressPath<'a>,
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
    named_counts: InlineCounts,
}

impl FieldTracker<'_> {
    /// Creates an empty tracker sized to `named_field_count` without heap allocation up to 16 fields.
    #[must_use]
    pub(super) fn new(named_field_count: usize) -> Self {
        Self {
            named_counts: InlineCounts::new(named_field_count),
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

/// Stack-backed occurrence counter shared by child block bounds and named field rules.
pub(super) enum InlineCounts {
    /// Zero tracked entries; counting is skipped without zeroing an inline buffer.
    Empty,
    /// Inline stack counter array avoiding heap allocation for `1..=INLINE_COUNT_CAPACITY` items.
    Inline([usize; INLINE_COUNT_CAPACITY]),
    /// Heap spill counter buffer for rules exceeding [`INLINE_COUNT_CAPACITY`] entries.
    Spilled(Vec<usize>),
}

impl InlineCounts {
    /// Creates an occurrence counter sized to `slot_count` tracked entries.
    #[must_use]
    pub(super) fn new(slot_count: usize) -> Self {
        if slot_count == 0 {
            Self::Empty
        } else if slot_count <= INLINE_COUNT_CAPACITY {
            Self::Inline([0; INLINE_COUNT_CAPACITY])
        } else {
            Self::Spilled(vec![0; slot_count])
        }
    }

    /// Returns the recorded count at `index`, or `0` when empty or out of bounds.
    #[must_use]
    pub(super) fn get(&self, index: usize) -> usize {
        match self {
            Self::Empty => 0,
            Self::Inline(inline) => inline.get(index).copied().unwrap_or(0),
            Self::Spilled(spilled) => spilled.get(index).copied().unwrap_or(0),
        }
    }

    /// Increments the recorded count at `index` using saturating arithmetic.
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

    /// Returns true when at least one slot is being tracked.
    #[must_use]
    pub(super) const fn is_tracking(&self) -> bool {
        !matches!(self, Self::Empty)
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

/// Constructs one [`ValidationDiagnostic`] from normalized coordinates and metadata.
pub(super) fn build_diagnostic(
    severity: DiagnosticSeverity,
    code: DiagnosticCode,
    anchor: DiagnosticAnchor<'_>,
    target: FieldSlotTarget,
    message: String,
) -> ValidationDiagnostic {
    ValidationDiagnostic {
        address: anchor.address.to_address_string(),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_counts_covers_empty_inline_and_spilled_boundaries() {
        let mut empty = InlineCounts::new(0);
        assert!(!empty.is_tracking());
        empty.increment(0);
        assert_eq!(empty.get(0), 0);

        let mut inline = InlineCounts::new(INLINE_COUNT_CAPACITY);
        assert!(inline.is_tracking());
        assert!(matches!(inline, InlineCounts::Inline(_)));
        inline.increment(0);
        inline.increment(INLINE_COUNT_CAPACITY - 1);
        inline.increment(INLINE_COUNT_CAPACITY);
        assert_eq!(inline.get(0), 1);
        assert_eq!(inline.get(INLINE_COUNT_CAPACITY - 1), 1);
        assert_eq!(inline.get(INLINE_COUNT_CAPACITY), 0);

        let spilled_len = INLINE_COUNT_CAPACITY + 2;
        let mut spilled = InlineCounts::new(spilled_len);
        assert!(spilled.is_tracking());
        assert!(matches!(spilled, InlineCounts::Spilled(_)));
        spilled.increment(spilled_len - 1);
        spilled.increment(spilled_len - 1);
        spilled.increment(spilled_len);
        assert_eq!(spilled.get(spilled_len - 1), 2);
        assert_eq!(spilled.get(spilled_len), 0);
    }

    #[test]
    fn address_path_formats_single_nested_and_truncated_addresses_without_extra_allocs() {
        let mut path = AddressPath::from_entity_id("8jKaCdOkD2");
        assert_eq!(path.to_address_string(), "8jKaCdOkD2");

        let depth_1 = path.push("intro");
        assert_eq!(path.to_address_string(), "8jKaCdOkD2:intro");

        let depth_2 = path.push("c1");
        assert_eq!(path.to_address_string(), "8jKaCdOkD2:intro:c1");

        path.truncate(depth_2);
        assert_eq!(path.to_address_string(), "8jKaCdOkD2:intro");

        path.truncate(depth_1);
        assert_eq!(path.to_address_string(), "8jKaCdOkD2");
    }
}
