// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Intermediate parsed ruleset and rule container types for `STRAT-RULESET 0.5.0` meta-parsing.

use std::collections::BTreeSet;

use stratomicon_library::nom_base::model::SourceSpan;

use crate::model::{
    BlockRefBound, BlocksMode, FieldRule, RulesetOrigin, UnknownMemberPolicy, WildcardFieldRule,
};
use crate::registry::{
    BlockRule, CompiledRulesetMeta, EntityRule, SubBlockContainerParts, SubBlockRule,
    SubBlockRuleParts,
};

/// Bitflag indicating `description` was encountered in a `ruleset` header.
pub(super) const SEEN_HEADER_DESCRIPTION: u16 = 1 << 0;

/// Bitflag indicating `namespace` was encountered in a `ruleset` header.
pub(super) const SEEN_HEADER_NAMESPACE: u16 = 1 << 1;

/// Bitflag indicating `ruleset_spec` was encountered in a `ruleset` header.
pub(super) const SEEN_HEADER_RULESET_SPEC: u16 = 1 << 2;

/// Bitflag indicating `version` was encountered in a `ruleset` header.
pub(super) const SEEN_HEADER_VERSION: u16 = 1 << 3;

/// Bitflag indicating `applies_to` was encountered on a `block_rule`.
pub(super) const SEEN_RULE_APPLIES_TO: u16 = 1 << 0;

/// Bitflag indicating `blocks` was encountered on an `entity_rule`.
pub(super) const SEEN_RULE_BLOCKS: u16 = 1 << 1;

/// Bitflag indicating `description` was encountered on a Top-Level Rule Block.
pub(super) const SEEN_RULE_DESCRIPTION: u16 = 1 << 2;

/// Bitflag indicating `directive` was encountered on a Top-Level Rule Block.
pub(super) const SEEN_RULE_DIRECTIVE: u16 = 1 << 3;

/// Bitflag indicating `embed_blocks` was encountered on a `block_rule` or `sub_block_rule`.
pub(super) const SEEN_RULE_EMBED_BLOCKS: u16 = 1 << 11;

/// Bitflag indicating `max_blocks` was encountered on an `entity_rule`.
pub(super) const SEEN_RULE_MAX_BLOCKS: u16 = 1 << 4;

/// Bitflag indicating `max_stmts` was encountered on a Top-Level Rule Block.
pub(super) const SEEN_RULE_MAX_STMTS: u16 = 1 << 5;

/// Bitflag indicating `parent` was encountered on a `sub_block_rule`.
pub(super) const SEEN_RULE_PARENT: u16 = 1 << 6;

/// Bitflag indicating `sub_blocks` was encountered on a `block_rule` or `sub_block_rule`.
pub(super) const SEEN_RULE_SUB_BLOCKS: u16 = 1 << 7;

/// Bitflag indicating `unknown_blocks` was encountered on an `entity_rule`.
pub(super) const SEEN_RULE_UNKNOWN_BLOCKS: u16 = 1 << 8;

/// Bitflag indicating `unknown_fields` was encountered on a Top-Level Rule Block.
pub(super) const SEEN_RULE_UNKNOWN_FIELDS: u16 = 1 << 9;

/// Bitflag indicating `unknown_sub_blocks` was encountered on a `block_rule` or `sub_block_rule`.
pub(super) const SEEN_RULE_UNKNOWN_SUB_BLOCKS: u16 = 1 << 10;

/// Total distinct singleton `SEEN_HEADER_*` bitflags tracked in `u16`.
const SEEN_HEADER_FLAG_COUNT: u32 = 4;

/// Total distinct singleton `SEEN_RULE_*` bitflags tracked in `u16`.
const SEEN_RULE_FLAG_COUNT: u32 = 12;

const _: () = assert!(SEEN_HEADER_FLAG_COUNT <= u16::BITS);
const _: () = assert!(SEEN_RULE_FLAG_COUNT <= u16::BITS);

/// Intermediate parsed rule entry retaining source spans for Stage 5 and Stage 6 diagnostics.
pub(crate) struct ParsedRuleEntry {
    /// Compiled rule payload.
    pub(crate) rule: ParsedRuleKind,
    /// One-based coordinate of the rule block header.
    pub(crate) span: SourceSpan,
}

/// Variant of a single parsed Top-Level Rule Block inside a `ruleset`.
pub(crate) enum ParsedRuleKind {
    /// Parsed `block_rule`.
    Block(BlockRule),
    /// Parsed `entity_rule`.
    Entity(EntityRule),
    /// Parsed `sub_block_rule` (prior to final `is_plugin_private` confirmation in Stage 5).
    SubBlock(PendingSubBlockRule),
}

/// Intermediate parsed `ruleset` ready for cross-ruleset Stage 5 and Stage 6 checks.
pub(crate) struct ParsedRuleset {
    /// Effective resolved namespace when `namespace` header validation succeeded.
    pub(crate) effective_namespace: Option<String>,
    /// Effective resolved trust origin when `namespace` header validation succeeded.
    pub(crate) effective_origin: Option<RulesetOrigin>,
    /// Validated ruleset header metadata (present when all required header fields succeeded).
    pub(crate) meta: Option<CompiledRulesetMeta>,
    /// Parsed rules in exact file declaration order.
    pub(crate) rules: Vec<ParsedRuleEntry>,
}

/// Intermediate parsed `sub_block_rule` awaiting namespace-wide Stage 5 rooting validation.
pub(crate) struct PendingSubBlockRule {
    /// Builder parts whose `is_plugin_private` flag is finalized in Stage 5.
    pub(crate) parts: SubBlockRuleParts,
}

impl PendingSubBlockRule {
    /// Finalizes this pending rule into an immutable [`SubBlockRule`].
    #[must_use]
    pub(crate) fn into_sub_block_rule(mut self, is_plugin_private: bool) -> SubBlockRule {
        self.parts.is_plugin_private = is_plugin_private;
        SubBlockRule::from_parts(self.parts)
    }
}

/// Entity-specific direct fields (`blocks`, `allow_block`, `unknown_blocks`, `max_blocks`).
#[derive(Default)]
pub(super) struct EntityBlockFields<'a> {
    /// Explicit `allow_block` references in declaration order.
    pub(super) allow_blocks: Vec<BlockRefBound>,
    /// Total encountered `allow_block` fields (valid or invalid) for `MAX_SUB_BLOCK_REFS_PER_RULE`.
    pub(super) encountered_allow_blocks: usize,
    /// Optional tightened live block count limit.
    pub(super) max_blocks: Option<usize>,
    /// Pre-scanned outcome of the rule's first `blocks` field for inline `unknown_blocks` checks.
    pub(super) prescanned_mode: PrescannedBlocksMode,
    /// Borrowed deduplication set for `allow_block` directives.
    pub(super) seen_allow_blocks: BTreeSet<&'a str>,
    /// Effective unknown Top-Level Block policy (defaults to `Preserve`).
    pub(super) unknown_blocks: UnknownMemberPolicy,
}

impl EntityBlockFields<'_> {
    /// Creates entity block fields initialized with the pre-scanned `blocks` mode.
    #[must_use]
    pub(super) fn new(prescanned_mode: PrescannedBlocksMode) -> Self {
        Self {
            prescanned_mode,
            ..Self::default()
        }
    }

    /// Finalizes accumulated fields, returning `None` when `blocks` was omitted or invalid.
    #[must_use]
    pub(super) fn into_parts(self) -> Option<SubBlockContainerParts> {
        let PrescannedBlocksMode::Valid(mode) = self.prescanned_mode else {
            return None;
        };
        Some(SubBlockContainerParts {
            embed_blocks: false,
            mode,
            refs: self.allow_blocks,
            unknown_policy: self.unknown_blocks,
        })
    }
}

/// Parsed direct header fields of a `ruleset` root Entity.
#[derive(Default)]
pub(super) struct ParsedHeader {
    /// Optional plain-text ruleset description.
    pub(super) description: Option<String>,
    /// Verified ruleset namespace (`"core"` or `<plugin_id>`).
    pub(super) namespace: Option<String>,
    /// Verified trust origin (`Core` or `External`).
    pub(super) origin: Option<RulesetOrigin>,
    /// Declared strict `SemVer` 2.0.0 ruleset version.
    pub(super) version: Option<String>,
    seen_flags: u16,
}

impl ParsedHeader {
    /// Returns true when the given `SEEN_HEADER_*` bitflag was already encountered.
    #[must_use]
    pub(super) const fn has_seen(&self, flag: u16) -> bool {
        (self.seen_flags & flag) != 0
    }

    /// Marks `flag` as seen and returns `true` when it was not previously set.
    pub(super) fn mark_seen(&mut self, flag: u16) -> bool {
        if (self.seen_flags & flag) != 0 {
            return false;
        }
        self.seen_flags |= flag;
        true
    }
}

/// Pre-scanned outcome of a rule block's first `blocks` or `sub_blocks` direct field.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(super) enum PrescannedBlocksMode {
    /// First field was present on the rule block, but its argument failed validation.
    Invalid,
    /// Field did not appear among the rule block's direct fields.
    #[default]
    Omitted,
    /// First field parsed cleanly to `open` or `closed`.
    Valid(BlocksMode),
}

/// Parsed common direct fields shared by `entity_rule`, `block_rule`, and `sub_block_rule`.
#[derive(Default)]
pub(super) struct RuleCommonFields {
    /// Optional plain-text rule description.
    pub(super) description: Option<String>,
    /// Target directive declared by `directive <name>`.
    pub(super) directive: Option<String>,
    /// Optional tightened statement count bound.
    pub(super) max_stmts: Option<usize>,
    /// Effective policy for unmatched direct Fields.
    pub(super) unknown_fields: UnknownMemberPolicy,
    seen_flags: u16,
}

impl RuleCommonFields {
    /// Returns true when the given `SEEN_RULE_*` bitflag was already encountered.
    #[must_use]
    pub(super) const fn has_seen(&self, flag: u16) -> bool {
        (self.seen_flags & flag) != 0
    }

    /// Marks `flag` as seen and returns `true` when it was not previously set.
    pub(super) fn mark_seen(&mut self, flag: u16) -> bool {
        if (self.seen_flags & flag) != 0 {
            return false;
        }
        self.seen_flags |= flag;
        true
    }
}

/// Parsed child `field` / `any_field` container shared across all three rule kinds.
#[derive(Default)]
pub(super) struct RuleFieldContainer<'a> {
    /// Optional wildcard `any_field` rule.
    pub(super) any_field: Option<WildcardFieldRule>,
    /// Total encountered `field` Sub-Blocks (valid or invalid) for `MAX_FIELDS_PER_RULE`.
    pub(super) encountered_fields: usize,
    /// Named `field` rules in declaration order.
    pub(super) fields: Vec<FieldRule>,
    /// True once an `any_field` sub-block has been seen.
    pub(super) seen_any_field: bool,
    /// Borrowed deduplication set for sibling named `field` names.
    pub(super) seen_field_names: BTreeSet<&'a str>,
}

/// Shared context passed while scanning one `ruleset` file.
pub(super) struct RulesetContext<'a> {
    /// Root `ruleset` Entity `<entity_id>`.
    pub(super) entity_id: &'a str,
    /// Resolved ruleset namespace when header validation succeeded.
    pub(super) namespace: Option<&'a str>,
    /// Resolved ruleset origin when header validation succeeded.
    pub(super) origin: Option<RulesetOrigin>,
}

/// Shared sub-block containment fields (`sub_blocks`, `sub_block`, `unknown_sub_blocks`, `embed_blocks`).
#[derive(Default)]
pub(super) struct SubBlockContainerFields<'a> {
    /// True when active Top-Level `block_rule`s for the enclosing Entity may embed as direct children.
    pub(super) embed_blocks: bool,
    /// Total encountered `sub_block` fields (valid or invalid) for `MAX_SUB_BLOCK_REFS_PER_RULE`.
    pub(super) encountered_refs: usize,
    /// Pre-scanned outcome of the rule's first `sub_blocks` field.
    pub(super) prescanned_mode: PrescannedBlocksMode,
    /// Borrowed deduplication set for `sub_block` directives.
    pub(super) seen_refs: BTreeSet<&'a str>,
    /// Explicit `sub_block` references in declaration order.
    pub(super) sub_block_refs: Vec<BlockRefBound>,
    /// Effective unknown nested sub-block policy (defaults to `Preserve`).
    pub(super) unknown_sub_blocks: UnknownMemberPolicy,
}

impl SubBlockContainerFields<'_> {
    /// Creates a container initialized with the pre-scanned `sub_blocks` mode.
    #[must_use]
    pub(super) fn new(prescanned_mode: PrescannedBlocksMode) -> Self {
        Self {
            prescanned_mode,
            ..Self::default()
        }
    }

    /// Finalizes accumulated fields, returning `None` when an explicit `sub_blocks` field was invalid.
    #[must_use]
    pub(super) fn into_parts(self) -> Option<SubBlockContainerParts> {
        let mode = match self.prescanned_mode {
            PrescannedBlocksMode::Invalid => return None,
            PrescannedBlocksMode::Omitted => BlocksMode::Closed,
            PrescannedBlocksMode::Valid(mode) => mode,
        };
        Some(SubBlockContainerParts {
            embed_blocks: self.embed_blocks,
            mode,
            refs: self.sub_block_refs,
            unknown_policy: self.unknown_sub_blocks,
        })
    }
}
