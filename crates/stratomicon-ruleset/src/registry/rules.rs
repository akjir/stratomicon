// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Compiled rule descriptors (`EntityRule`, `BlockRule`, `SubBlockRule`), ruleset metadata, and
//! internal builder payloads for [`crate::registry::CompiledRegistry`].

use std::collections::BTreeMap;

use crate::model::{
    BlockRefBound, BlocksMode, FieldRule, RulesetOrigin, TargetSelector, UnknownMemberPolicy,
    WildcardFieldRule,
};

/// Compiled read-only descriptor for a Top-Level `block_rule` (`STRAT-RULESET-005`).
#[derive(Clone, Debug, PartialEq)]
pub struct BlockRule {
    any_field: Option<WildcardFieldRule>,
    applies_to: TargetSelector,
    description: Option<String>,
    directive: String,
    field_index: BTreeMap<String, usize>,
    fields: Vec<FieldRule>,
    max_stmts: Option<usize>,
    namespace: String,
    origin: RulesetOrigin,
    rule_id: String,
    ruleset_id: String,
    sub_block_index: BTreeMap<String, usize>,
    sub_block_refs: Vec<BlockRefBound>,
    sub_blocks_mode: BlocksMode,
    unknown_fields: UnknownMemberPolicy,
    unknown_sub_blocks: UnknownMemberPolicy,
}

impl BlockRule {
    /// Returns true when `child_directive` is explicitly listed in `sub_block`.
    #[must_use]
    pub fn allows_sub_block(&self, child_directive: &str) -> bool {
        self.sub_block_index.contains_key(child_directive)
    }

    /// Returns the optional wildcard `any_field` rule.
    #[must_use]
    pub const fn any_field(&self) -> Option<&WildcardFieldRule> {
        self.any_field.as_ref()
    }

    /// Returns the Entity target selector (`*` or explicit Entity directives).
    #[must_use]
    pub const fn applies_to(&self) -> &TargetSelector {
        &self.applies_to
    }

    /// Returns the optional plain-text block description.
    #[must_use]
    pub fn description(&self) -> Option<&str> {
        self.description.as_deref()
    }

    /// Returns the target Top-Level Block directive name.
    #[must_use]
    pub fn directive(&self) -> &str {
        &self.directive
    }

    /// Looks up a named [`FieldRule`] by `<field_name>` in `O(log F)` time.
    #[must_use]
    pub fn field_by_name(&self, name: &str) -> Option<&FieldRule> {
        self.field_index
            .get(name)
            .and_then(|&field_index| self.fields.get(field_index))
    }

    /// Returns all named [`FieldRule`]s in rule declaration order.
    #[must_use]
    pub fn fields(&self) -> &[FieldRule] {
        &self.fields
    }

    /// Returns the optional tightened `max_stmts` bound.
    #[must_use]
    pub const fn max_stmts(&self) -> Option<usize> {
        self.max_stmts
    }

    /// Returns the owning ruleset namespace (`"core"` or `<plugin_id>`).
    #[must_use]
    pub fn namespace(&self) -> &str {
        &self.namespace
    }

    /// Returns the verified trust origin of the defining ruleset.
    #[must_use]
    pub const fn origin(&self) -> RulesetOrigin {
        self.origin
    }

    /// Returns the stable `NOM Base` `<block_id>` of this `block_rule`.
    #[must_use]
    pub fn rule_id(&self) -> &str {
        &self.rule_id
    }

    /// Returns the originating `ruleset` `<entity_id>`.
    #[must_use]
    pub fn ruleset_id(&self) -> &str {
        &self.ruleset_id
    }

    /// Returns explicit `sub_block` cardinality bounds in declaration order.
    #[must_use]
    pub fn sub_block_refs(&self) -> &[BlockRefBound] {
        &self.sub_block_refs
    }

    /// Returns whether Nested Sub-Blocks are `open` or `closed`.
    #[must_use]
    pub const fn sub_blocks_mode(&self) -> BlocksMode {
        self.sub_blocks_mode
    }

    /// Returns the unknown direct Field policy.
    #[must_use]
    pub const fn unknown_fields(&self) -> UnknownMemberPolicy {
        self.unknown_fields
    }

    /// Returns the unknown Nested Sub-Block policy (active when `sub_blocks_mode == Open`).
    #[must_use]
    pub const fn unknown_sub_blocks(&self) -> UnknownMemberPolicy {
        self.unknown_sub_blocks
    }

    /// Returns the index of a named [`FieldRule`] in declaration order.
    #[must_use]
    pub(crate) fn field_index_by_name(&self, name: &str) -> Option<usize> {
        self.field_index.get(name).copied()
    }

    /// Constructs a validated [`BlockRule`] with precomputed lookup tables.
    #[must_use]
    pub(crate) fn from_parts(parts: BlockRuleParts) -> Self {
        let field_index = build_field_index(&parts.fields);
        let sub_block_index = build_block_ref_index(&parts.sub_block_refs);
        Self {
            any_field: parts.any_field,
            applies_to: parts.applies_to,
            description: parts.description,
            directive: parts.directive,
            field_index,
            fields: parts.fields,
            max_stmts: parts.max_stmts,
            namespace: parts.namespace,
            origin: parts.origin,
            rule_id: parts.rule_id,
            ruleset_id: parts.ruleset_id,
            sub_block_index,
            sub_block_refs: parts.sub_block_refs,
            sub_blocks_mode: parts.sub_blocks_mode,
            unknown_fields: parts.unknown_fields,
            unknown_sub_blocks: parts.unknown_sub_blocks,
        }
    }

    /// Returns the declaration-order index of an explicit `sub_block` reference, if present.
    #[must_use]
    pub(crate) fn sub_block_index_by_directive(&self, child_directive: &str) -> Option<usize> {
        self.sub_block_index.get(child_directive).copied()
    }
}

/// Read-only metadata descriptor for one compiled `ruleset` file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CompiledRulesetMeta {
    /// Optional plain-text ruleset summary.
    pub description: Option<String>,
    /// Ruleset root Entity `<entity_id>`.
    pub entity_id: String,
    /// Verified ruleset namespace (`"core"` or `<plugin_id>`).
    pub namespace: String,
    /// Verified trust origin (`Core` or `External`).
    pub origin: RulesetOrigin,
    /// Exact `ruleset_spec` token (`"0.5.0"`).
    pub ruleset_spec: String,
    /// Declared strict `SemVer` 2.0.0 ruleset version.
    pub version: String,
}

/// Compiled read-only descriptor for an `entity_rule` (`STRAT-RULESET-005`).
#[derive(Clone, Debug, PartialEq)]
pub struct EntityRule {
    allow_block_index: BTreeMap<String, usize>,
    allow_blocks: Vec<BlockRefBound>,
    any_field: Option<WildcardFieldRule>,
    blocks_mode: BlocksMode,
    description: Option<String>,
    directive: String,
    field_index: BTreeMap<String, usize>,
    fields: Vec<FieldRule>,
    max_blocks: Option<usize>,
    max_stmts: Option<usize>,
    namespace: String,
    origin: RulesetOrigin,
    rule_id: String,
    ruleset_id: String,
    unknown_blocks: UnknownMemberPolicy,
    unknown_fields: UnknownMemberPolicy,
}

impl EntityRule {
    /// Returns explicit `allow_block` cardinality bounds in declaration order.
    #[must_use]
    pub fn allow_blocks(&self) -> &[BlockRefBound] {
        &self.allow_blocks
    }

    /// Returns true when `block_directive` is explicitly listed in `allow_block`.
    #[must_use]
    pub fn allows_block(&self, block_directive: &str) -> bool {
        self.allow_block_index.contains_key(block_directive)
    }

    /// Returns the optional wildcard `any_field` rule.
    #[must_use]
    pub const fn any_field(&self) -> Option<&WildcardFieldRule> {
        self.any_field.as_ref()
    }

    /// Returns whether Top-Level Blocks are `open` or `closed`.
    #[must_use]
    pub const fn blocks_mode(&self) -> BlocksMode {
        self.blocks_mode
    }

    /// Returns the optional plain-text Entity description.
    #[must_use]
    pub fn description(&self) -> Option<&str> {
        self.description.as_deref()
    }

    /// Returns the target root Entity directive name.
    #[must_use]
    pub fn directive(&self) -> &str {
        &self.directive
    }

    /// Looks up a named [`FieldRule`] by `<field_name>` in `O(log F)` time.
    #[must_use]
    pub fn field_by_name(&self, name: &str) -> Option<&FieldRule> {
        self.field_index
            .get(name)
            .and_then(|&field_index| self.fields.get(field_index))
    }

    /// Returns all named [`FieldRule`]s in rule declaration order.
    #[must_use]
    pub fn fields(&self) -> &[FieldRule] {
        &self.fields
    }

    /// Returns the optional tightened `max_blocks` bound.
    #[must_use]
    pub const fn max_blocks(&self) -> Option<usize> {
        self.max_blocks
    }

    /// Returns the optional tightened `max_stmts` bound.
    #[must_use]
    pub const fn max_stmts(&self) -> Option<usize> {
        self.max_stmts
    }

    /// Returns the owning ruleset namespace (`"core"` or `<plugin_id>`).
    #[must_use]
    pub fn namespace(&self) -> &str {
        &self.namespace
    }

    /// Returns the verified trust origin of the defining ruleset.
    #[must_use]
    pub const fn origin(&self) -> RulesetOrigin {
        self.origin
    }

    /// Returns the stable `NOM Base` `<block_id>` of this `entity_rule`.
    #[must_use]
    pub fn rule_id(&self) -> &str {
        &self.rule_id
    }

    /// Returns the originating `ruleset` `<entity_id>`.
    #[must_use]
    pub fn ruleset_id(&self) -> &str {
        &self.ruleset_id
    }

    /// Returns the unknown Top-Level Block policy (active when `blocks_mode == Open`).
    #[must_use]
    pub const fn unknown_blocks(&self) -> UnknownMemberPolicy {
        self.unknown_blocks
    }

    /// Returns the unknown direct Field policy.
    #[must_use]
    pub const fn unknown_fields(&self) -> UnknownMemberPolicy {
        self.unknown_fields
    }

    /// Returns the declaration-order index of an explicit `allow_block` reference, if present.
    #[must_use]
    pub(crate) fn allow_block_index_by_directive(&self, block_directive: &str) -> Option<usize> {
        self.allow_block_index.get(block_directive).copied()
    }

    /// Returns the index of a named [`FieldRule`] in declaration order.
    #[must_use]
    pub(crate) fn field_index_by_name(&self, name: &str) -> Option<usize> {
        self.field_index.get(name).copied()
    }

    /// Constructs a validated [`EntityRule`] with precomputed lookup tables.
    #[must_use]
    pub(crate) fn from_parts(parts: EntityRuleParts) -> Self {
        let field_index = build_field_index(&parts.fields);
        let allow_block_index = build_block_ref_index(&parts.allow_blocks);
        Self {
            allow_block_index,
            allow_blocks: parts.allow_blocks,
            any_field: parts.any_field,
            blocks_mode: parts.blocks_mode,
            description: parts.description,
            directive: parts.directive,
            field_index,
            fields: parts.fields,
            max_blocks: parts.max_blocks,
            max_stmts: parts.max_stmts,
            namespace: parts.namespace,
            origin: parts.origin,
            rule_id: parts.rule_id,
            ruleset_id: parts.ruleset_id,
            unknown_blocks: parts.unknown_blocks,
            unknown_fields: parts.unknown_fields,
        }
    }
}

/// Compiled read-only descriptor for a `sub_block_rule` (`STRAT-RULESET-005`).
#[derive(Clone, Debug, PartialEq)]
pub struct SubBlockRule {
    any_field: Option<WildcardFieldRule>,
    description: Option<String>,
    directive: String,
    field_index: BTreeMap<String, usize>,
    fields: Vec<FieldRule>,
    is_plugin_private: bool,
    max_stmts: Option<usize>,
    namespace: String,
    origin: RulesetOrigin,
    parents: TargetSelector,
    rule_id: String,
    ruleset_id: String,
    sub_block_index: BTreeMap<String, usize>,
    sub_block_refs: Vec<BlockRefBound>,
    sub_blocks_mode: BlocksMode,
    unknown_fields: UnknownMemberPolicy,
    unknown_sub_blocks: UnknownMemberPolicy,
}

impl SubBlockRule {
    /// Returns true when `child_directive` is explicitly listed in `sub_block`.
    #[must_use]
    pub fn allows_sub_block(&self, child_directive: &str) -> bool {
        self.sub_block_index.contains_key(child_directive)
    }

    /// Returns the optional wildcard `any_field` rule.
    #[must_use]
    pub const fn any_field(&self) -> Option<&WildcardFieldRule> {
        self.any_field.as_ref()
    }

    /// Returns the optional plain-text Sub-Block description.
    #[must_use]
    pub fn description(&self) -> Option<&str> {
        self.description.as_deref()
    }

    /// Returns the target Nested Sub-Block directive name.
    #[must_use]
    pub fn directive(&self) -> &str {
        &self.directive
    }

    /// Looks up a named [`FieldRule`] by `<field_name>` in `O(log F)` time.
    #[must_use]
    pub fn field_by_name(&self, name: &str) -> Option<&FieldRule> {
        self.field_index
            .get(name)
            .and_then(|&field_index| self.fields.get(field_index))
    }

    /// Returns all named [`FieldRule`]s in rule declaration order.
    #[must_use]
    pub fn fields(&self) -> &[FieldRule] {
        &self.fields
    }

    /// Returns true when this unprefixed External rule binds strictly to parents of the same namespace.
    #[must_use]
    pub const fn is_plugin_private(&self) -> bool {
        self.is_plugin_private
    }

    /// Returns the optional tightened `max_stmts` bound.
    #[must_use]
    pub const fn max_stmts(&self) -> Option<usize> {
        self.max_stmts
    }

    /// Returns the owning ruleset namespace (`"core"` or `<plugin_id>`).
    #[must_use]
    pub fn namespace(&self) -> &str {
        &self.namespace
    }

    /// Returns the verified trust origin of the defining ruleset.
    #[must_use]
    pub const fn origin(&self) -> RulesetOrigin {
        self.origin
    }

    /// Returns the enclosing parent target selector (`*` or explicit directives).
    #[must_use]
    pub const fn parents(&self) -> &TargetSelector {
        &self.parents
    }

    /// Returns the stable `NOM Base` `<block_id>` of this `sub_block_rule`.
    #[must_use]
    pub fn rule_id(&self) -> &str {
        &self.rule_id
    }

    /// Returns the originating `ruleset` `<entity_id>`.
    #[must_use]
    pub fn ruleset_id(&self) -> &str {
        &self.ruleset_id
    }

    /// Returns explicit `sub_block` cardinality bounds in declaration order.
    #[must_use]
    pub fn sub_block_refs(&self) -> &[BlockRefBound] {
        &self.sub_block_refs
    }

    /// Returns whether nested child Sub-Blocks are `open` or `closed`.
    #[must_use]
    pub const fn sub_blocks_mode(&self) -> BlocksMode {
        self.sub_blocks_mode
    }

    /// Returns the unknown direct Field policy.
    #[must_use]
    pub const fn unknown_fields(&self) -> UnknownMemberPolicy {
        self.unknown_fields
    }

    /// Returns the unknown Nested Sub-Block policy (active when `sub_blocks_mode == Open`).
    #[must_use]
    pub const fn unknown_sub_blocks(&self) -> UnknownMemberPolicy {
        self.unknown_sub_blocks
    }

    /// Returns the index of a named [`FieldRule`] in declaration order.
    #[must_use]
    pub(crate) fn field_index_by_name(&self, name: &str) -> Option<usize> {
        self.field_index.get(name).copied()
    }

    /// Constructs a validated [`SubBlockRule`] with precomputed lookup tables.
    #[must_use]
    pub(crate) fn from_parts(parts: SubBlockRuleParts) -> Self {
        let field_index = build_field_index(&parts.fields);
        let sub_block_index = build_block_ref_index(&parts.sub_block_refs);
        Self {
            any_field: parts.any_field,
            description: parts.description,
            directive: parts.directive,
            field_index,
            fields: parts.fields,
            is_plugin_private: parts.is_plugin_private,
            max_stmts: parts.max_stmts,
            namespace: parts.namespace,
            origin: parts.origin,
            parents: parts.parents,
            rule_id: parts.rule_id,
            ruleset_id: parts.ruleset_id,
            sub_block_index,
            sub_block_refs: parts.sub_block_refs,
            sub_blocks_mode: parts.sub_blocks_mode,
            unknown_fields: parts.unknown_fields,
            unknown_sub_blocks: parts.unknown_sub_blocks,
        }
    }

    /// Returns the declaration-order index of an explicit `sub_block` reference, if present.
    #[must_use]
    pub(crate) fn sub_block_index_by_directive(&self, child_directive: &str) -> Option<usize> {
        self.sub_block_index.get(child_directive).copied()
    }
}

/// Internal builder payload for [`BlockRule`].
pub(crate) struct BlockRuleParts {
    pub(crate) any_field: Option<WildcardFieldRule>,
    pub(crate) applies_to: TargetSelector,
    pub(crate) description: Option<String>,
    pub(crate) directive: String,
    pub(crate) fields: Vec<FieldRule>,
    pub(crate) max_stmts: Option<usize>,
    pub(crate) namespace: String,
    pub(crate) origin: RulesetOrigin,
    pub(crate) rule_id: String,
    pub(crate) ruleset_id: String,
    pub(crate) sub_block_refs: Vec<BlockRefBound>,
    pub(crate) sub_blocks_mode: BlocksMode,
    pub(crate) unknown_fields: UnknownMemberPolicy,
    pub(crate) unknown_sub_blocks: UnknownMemberPolicy,
}

/// Internal builder payload for [`EntityRule`].
pub(crate) struct EntityRuleParts {
    pub(crate) allow_blocks: Vec<BlockRefBound>,
    pub(crate) any_field: Option<WildcardFieldRule>,
    pub(crate) blocks_mode: BlocksMode,
    pub(crate) description: Option<String>,
    pub(crate) directive: String,
    pub(crate) fields: Vec<FieldRule>,
    pub(crate) max_blocks: Option<usize>,
    pub(crate) max_stmts: Option<usize>,
    pub(crate) namespace: String,
    pub(crate) origin: RulesetOrigin,
    pub(crate) rule_id: String,
    pub(crate) ruleset_id: String,
    pub(crate) unknown_blocks: UnknownMemberPolicy,
    pub(crate) unknown_fields: UnknownMemberPolicy,
}

/// Internal builder payload for [`SubBlockRule`].
pub(crate) struct SubBlockRuleParts {
    pub(crate) any_field: Option<WildcardFieldRule>,
    pub(crate) description: Option<String>,
    pub(crate) directive: String,
    pub(crate) fields: Vec<FieldRule>,
    pub(crate) is_plugin_private: bool,
    pub(crate) max_stmts: Option<usize>,
    pub(crate) namespace: String,
    pub(crate) origin: RulesetOrigin,
    pub(crate) parents: TargetSelector,
    pub(crate) rule_id: String,
    pub(crate) ruleset_id: String,
    pub(crate) sub_block_refs: Vec<BlockRefBound>,
    pub(crate) sub_blocks_mode: BlocksMode,
    pub(crate) unknown_fields: UnknownMemberPolicy,
    pub(crate) unknown_sub_blocks: UnknownMemberPolicy,
}

/// Builds a `<directive> -> declaration index` lookup table for explicit block references.
fn build_block_ref_index(refs: &[BlockRefBound]) -> BTreeMap<String, usize> {
    let mut index = BTreeMap::new();
    for (position, entry) in refs.iter().enumerate() {
        index.insert(entry.directive.clone(), position);
    }
    index
}

/// Builds a `<field_name> -> declaration index` lookup table for named [`FieldRule`]s.
fn build_field_index(fields: &[FieldRule]) -> BTreeMap<String, usize> {
    let mut index = BTreeMap::new();
    for (position, field) in fields.iter().enumerate() {
        index.insert(field.name().to_owned(), position);
    }
    index
}
