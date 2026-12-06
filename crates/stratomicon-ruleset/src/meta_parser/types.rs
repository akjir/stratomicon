// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Intermediate parsed ruleset and rule container types for `STRAT-RULESET 0.5.0` meta-parsing.

use std::collections::BTreeSet;

use stratomicon_library::nom_base::model::SourceSpan;

use crate::arg_parser::{push_constraint_error, ErrorSink};
use crate::model::{
    BlockRefBound, BlocksMode, FieldRule, RulesetOrigin, UnknownMemberPolicy, WildcardFieldRule,
};
use crate::registry::{
    BlockRule, CompiledRulesetMeta, EntityRule, SubBlockRule, SubBlockRuleParts,
};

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
pub(super) struct EntityBlockFields {
    /// Explicit `allow_block` references in declaration order.
    pub(super) allow_blocks: Vec<BlockRefBound>,
    /// Declared Top-Level Block openness mode (`open` or `closed`).
    pub(super) blocks_mode: Option<BlocksMode>,
    /// Optional tightened live block count limit.
    pub(super) max_blocks: Option<usize>,
    /// Deduplication set for `allow_block` directives.
    pub(super) seen_allow_blocks: BTreeSet<String>,
    /// Optional unknown Top-Level Block policy with declaration span.
    pub(super) unknown_blocks: Option<(UnknownMemberPolicy, SourceSpan)>,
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
    /// Singleton header field names already encountered.
    pub(super) seen: BTreeSet<&'static str>,
    /// Declared strict `SemVer` 2.0.0 ruleset version.
    pub(super) version: Option<String>,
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
    /// Singleton field names already encountered on this rule block.
    pub(super) seen: BTreeSet<&'static str>,
    /// Effective policy for unmatched direct Fields.
    pub(super) unknown_fields: UnknownMemberPolicy,
}

/// Parsed child `field` / `any_field` container shared across all three rule kinds.
#[derive(Default)]
pub(super) struct RuleFieldContainer {
    /// Optional wildcard `any_field` rule.
    pub(super) any_field: Option<WildcardFieldRule>,
    /// Named `field` rules in declaration order.
    pub(super) fields: Vec<FieldRule>,
    /// True once an `any_field` sub-block has been seen.
    pub(super) seen_any_field: bool,
    /// Deduplication set for sibling named `field` names.
    pub(super) seen_field_names: BTreeSet<String>,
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

/// Shared sub-block containment fields (`sub_blocks`, `sub_block`, `unknown_sub_blocks`).
#[derive(Default)]
pub(super) struct SubBlockContainerFields {
    /// Deduplication set for `sub_block` directives.
    pub(super) seen_refs: BTreeSet<String>,
    /// Explicit `sub_block` references in declaration order.
    pub(super) sub_block_refs: Vec<BlockRefBound>,
    /// Declared nested sub-block openness mode (`open` or `closed`).
    pub(super) sub_blocks_mode: Option<BlocksMode>,
    /// Optional unknown nested sub-block policy with declaration span.
    pub(super) unknown_sub_blocks: Option<(UnknownMemberPolicy, SourceSpan)>,
}

impl SubBlockContainerFields {
    /// Validates `unknown_sub_blocks` compatibility with effective `sub_blocks` mode.
    pub(super) fn finish(
        self,
        entity_id: &str,
        rule_id: &str,
        sink: &mut ErrorSink,
    ) -> (BlocksMode, Vec<BlockRefBound>, UnknownMemberPolicy) {
        let effective_mode = self.sub_blocks_mode.unwrap_or(BlocksMode::Closed);
        if effective_mode == BlocksMode::Closed {
            if let Some((_, policy_span)) = self.unknown_sub_blocks {
                push_constraint_error(
                    sink,
                    policy_span,
                    entity_id,
                    rule_id,
                    "Field unknown_sub_blocks is forbidden when sub_blocks is closed.",
                );
            }
        }
        let policy = self
            .unknown_sub_blocks
            .map_or(UnknownMemberPolicy::Preserve, |(value, _)| value);
        (effective_mode, self.sub_block_refs, policy)
    }
}
