// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Compiled rule descriptors (`EntityRule`, `BlockRule`, `SubBlockRule`) and immutable
//! [`CompiledRegistry`] with zero-allocation lookup tables and Schema Introspection.

use std::collections::{BTreeMap, BTreeSet};

use crate::ruleset::model::{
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
    sub_block_refs: Vec<BlockRefBound>,
    sub_block_set: BTreeSet<String>,
    sub_blocks_mode: BlocksMode,
    unknown_fields: UnknownMemberPolicy,
    unknown_sub_blocks: UnknownMemberPolicy,
}

impl BlockRule {
    /// Constructs a validated [`BlockRule`] with precomputed lookup tables.
    #[must_use]
    pub(crate) fn from_parts(parts: BlockRuleParts) -> Self {
        let field_index = build_field_index(&parts.fields);
        let sub_block_set = build_block_ref_set(&parts.sub_block_refs);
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
            sub_block_refs: parts.sub_block_refs,
            sub_block_set,
            sub_blocks_mode: parts.sub_blocks_mode,
            unknown_fields: parts.unknown_fields,
            unknown_sub_blocks: parts.unknown_sub_blocks,
        }
    }

    /// Returns true when `sub_directive` is explicitly listed in `sub_block`.
    #[must_use]
    pub fn allows_sub_block(&self, sub_directive: &str) -> bool {
        self.sub_block_set.contains(sub_directive)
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
            .and_then(|&idx| self.fields.get(idx))
    }

    /// Returns the index of a named [`FieldRule`] in declaration order.
    #[must_use]
    pub(crate) fn field_index_by_name(&self, name: &str) -> Option<usize> {
        self.field_index.get(name).copied()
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
}

/// Immutable, thread-safe compiled `STRAT-RULESET 0.5.0` validation and introspection registry.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CompiledRegistry {
    block_explicit_index: BTreeMap<String, BTreeMap<String, usize>>,
    block_rules: Vec<BlockRule>,
    block_wildcard_index: BTreeMap<String, usize>,
    entity_index: BTreeMap<String, usize>,
    entity_rules: Vec<EntityRule>,
    rulesets: Vec<CompiledRulesetMeta>,
    sub_block_global_explicit: BTreeMap<String, BTreeMap<String, usize>>,
    sub_block_global_wildcard: BTreeMap<String, usize>,
    sub_block_private_explicit: BTreeMap<String, BTreeMap<String, BTreeMap<String, usize>>>,
    sub_block_rules: Vec<SubBlockRule>,
}

impl CompiledRegistry {
    /// Returns an empty [`CompiledRegistry`] containing zero rulesets.
    #[must_use]
    pub fn empty() -> Self {
        Self::default()
    }

    /// Constructs a [`CompiledRegistry`] from validated, conflict-free compiled tables.
    #[must_use]
    pub(crate) fn from_compiled(
        rulesets: Vec<CompiledRulesetMeta>,
        entity_rules: Vec<EntityRule>,
        block_rules: Vec<BlockRule>,
        sub_block_rules: Vec<SubBlockRule>,
    ) -> Self {
        let mut entity_index = BTreeMap::new();
        for (idx, rule) in entity_rules.iter().enumerate() {
            entity_index.insert(rule.directive.clone(), idx);
        }

        let mut block_explicit_index = BTreeMap::new();
        let mut block_wildcard_index = BTreeMap::new();
        for (idx, rule) in block_rules.iter().enumerate() {
            index_block_rule(
                idx,
                rule,
                &mut block_explicit_index,
                &mut block_wildcard_index,
            );
        }

        let mut sub_block_private_explicit = BTreeMap::new();
        let mut sub_block_global_explicit = BTreeMap::new();
        let mut sub_block_global_wildcard = BTreeMap::new();
        for (idx, rule) in sub_block_rules.iter().enumerate() {
            index_sub_block_rule(
                idx,
                rule,
                &mut sub_block_private_explicit,
                &mut sub_block_global_explicit,
                &mut sub_block_global_wildcard,
            );
        }

        Self {
            block_explicit_index,
            block_rules,
            block_wildcard_index,
            entity_index,
            entity_rules,
            rulesets,
            sub_block_global_explicit,
            sub_block_global_wildcard,
            sub_block_private_explicit,
            sub_block_rules,
        }
    }

    /// Returns all compiled Top-Level [`BlockRule`]s in deterministic sorted compilation order.
    #[must_use]
    pub fn all_block_rules(&self) -> &[BlockRule] {
        &self.block_rules
    }

    /// Returns all compiled [`SubBlockRule`]s in deterministic sorted compilation order.
    #[must_use]
    pub fn all_sub_block_rules(&self) -> &[SubBlockRule] {
        &self.sub_block_rules
    }

    /// Returns all active [`BlockRule`]s eligible inside `entity_directive` in deterministic directive order.
    ///
    /// Explicit rules targeting `entity_directive` shadow wildcard (`*`) rules for the same directive.
    /// When `entity_directive` resolves to a `blocks closed` [`EntityRule`], only explicitly listed
    /// `allow_block` directives are returned (`STRAT-RULESET-014`).
    #[must_use]
    pub fn block_rules_for_entity(&self, entity_directive: &str) -> Vec<&BlockRule> {
        let entity_rule = self.entity_rule(entity_directive);
        let closed = entity_rule.is_some_and(|rule| rule.blocks_mode() == BlocksMode::Closed);
        let mut by_directive: BTreeMap<&str, &BlockRule> = BTreeMap::new();

        if !closed {
            for (block_dir, &idx) in &self.block_wildcard_index {
                if let Some(rule) = self.block_rules.get(idx) {
                    by_directive.insert(block_dir.as_str(), rule);
                }
            }
        }
        if let Some(explicit_map) = self.block_explicit_index.get(entity_directive) {
            for (block_dir, &idx) in explicit_map {
                let allowed = !closed
                    || entity_rule.is_some_and(|entity| entity.allows_block(block_dir.as_str()));
                if allowed {
                    if let Some(rule) = self.block_rules.get(idx) {
                        by_directive.insert(block_dir.as_str(), rule);
                    }
                }
            }
        }
        by_directive.into_values().collect()
    }

    /// Looks up the active [`EntityRule`] for `directive`, if any.
    #[must_use]
    pub fn entity_rule(&self, directive: &str) -> Option<&EntityRule> {
        self.entity_index
            .get(directive)
            .and_then(|&idx| self.entity_rules.get(idx))
    }

    /// Returns all compiled [`EntityRule`]s in deterministic sorted compilation order.
    #[must_use]
    pub fn entity_rules(&self) -> &[EntityRule] {
        &self.entity_rules
    }

    /// Returns true when zero rulesets are loaded in this registry.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.rulesets.is_empty()
    }

    /// Resolves the active [`BlockRule`] for `(entity_directive, block_directive)` with zero allocations.
    ///
    /// Pass `allow_wildcard = false` for `blocks closed` Entities (`STRAT-RULESET-014`).
    #[must_use]
    pub fn resolve_block_rule(
        &self,
        entity_directive: &str,
        block_directive: &str,
        allow_wildcard: bool,
    ) -> Option<&BlockRule> {
        if let Some(&idx) = self
            .block_explicit_index
            .get(entity_directive)
            .and_then(|by_block| by_block.get(block_directive))
        {
            return self.block_rules.get(idx);
        }
        if allow_wildcard {
            if let Some(&idx) = self.block_wildcard_index.get(block_directive) {
                return self.block_rules.get(idx);
            }
        }
        None
    }

    /// Resolves the active [`SubBlockRule`] for `(parent_owner_ns, parent_directive, child_directive)` with zero allocations.
    ///
    /// Pass `allow_wildcard = false` for `sub_blocks closed` parents (`STRAT-RULESET-014`).
    #[must_use]
    pub fn resolve_sub_block_rule(
        &self,
        parent_owner_namespace: &str,
        parent_directive: &str,
        child_directive: &str,
        allow_wildcard: bool,
    ) -> Option<&SubBlockRule> {
        if let Some(&idx) = self
            .sub_block_private_explicit
            .get(parent_owner_namespace)
            .and_then(|by_parent| by_parent.get(parent_directive))
            .and_then(|by_child| by_child.get(child_directive))
        {
            return self.sub_block_rules.get(idx);
        }
        if let Some(&idx) = self
            .sub_block_global_explicit
            .get(parent_directive)
            .and_then(|by_child| by_child.get(child_directive))
        {
            return self.sub_block_rules.get(idx);
        }
        if allow_wildcard {
            if let Some(&idx) = self.sub_block_global_wildcard.get(child_directive) {
                return self.sub_block_rules.get(idx);
            }
        }
        None
    }

    /// Returns all active [`SubBlockRule`]s eligible inside `(parent_owner_namespace, parent_directive)`
    /// in deterministic directive order, applying priority private > global explicit > wildcard (`*`).
    #[must_use]
    pub fn sub_block_rules_for_parent(
        &self,
        parent_owner_namespace: &str,
        parent_directive: &str,
        allow_wildcard: bool,
    ) -> Vec<&SubBlockRule> {
        let mut by_directive: BTreeMap<&str, &SubBlockRule> = BTreeMap::new();
        if allow_wildcard {
            for (child_dir, &idx) in &self.sub_block_global_wildcard {
                if let Some(rule) = self.sub_block_rules.get(idx) {
                    by_directive.insert(child_dir.as_str(), rule);
                }
            }
        }
        if let Some(explicit_map) = self.sub_block_global_explicit.get(parent_directive) {
            for (child_dir, &idx) in explicit_map {
                if let Some(rule) = self.sub_block_rules.get(idx) {
                    by_directive.insert(child_dir.as_str(), rule);
                }
            }
        }
        if let Some(private_map) = self
            .sub_block_private_explicit
            .get(parent_owner_namespace)
            .and_then(|by_parent| by_parent.get(parent_directive))
        {
            for (child_dir, &idx) in private_map {
                if let Some(rule) = self.sub_block_rules.get(idx) {
                    by_directive.insert(child_dir.as_str(), rule);
                }
            }
        }
        by_directive.into_values().collect()
    }

    /// Returns metadata for every active ruleset compiled into this registry.
    #[must_use]
    pub fn rulesets(&self) -> &[CompiledRulesetMeta] {
        &self.rulesets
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
    allow_block_set: BTreeSet<String>,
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
    /// Constructs a validated [`EntityRule`] with precomputed lookup tables.
    #[must_use]
    pub(crate) fn from_parts(parts: EntityRuleParts) -> Self {
        let field_index = build_field_index(&parts.fields);
        let allow_block_set = build_block_ref_set(&parts.allow_blocks);
        Self {
            allow_block_set,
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

    /// Returns explicit `allow_block` cardinality bounds in declaration order.
    #[must_use]
    pub fn allow_blocks(&self) -> &[BlockRefBound] {
        &self.allow_blocks
    }

    /// Returns true when `block_directive` is explicitly listed in `allow_block`.
    #[must_use]
    pub fn allows_block(&self, block_directive: &str) -> bool {
        self.allow_block_set.contains(block_directive)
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
            .and_then(|&idx| self.fields.get(idx))
    }

    /// Returns the index of a named [`FieldRule`] in declaration order.
    #[must_use]
    pub(crate) fn field_index_by_name(&self, name: &str) -> Option<usize> {
        self.field_index.get(name).copied()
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
    sub_block_refs: Vec<BlockRefBound>,
    sub_block_set: BTreeSet<String>,
    sub_blocks_mode: BlocksMode,
    unknown_fields: UnknownMemberPolicy,
    unknown_sub_blocks: UnknownMemberPolicy,
}

impl SubBlockRule {
    /// Constructs a validated [`SubBlockRule`] with precomputed lookup tables.
    #[must_use]
    pub(crate) fn from_parts(parts: SubBlockRuleParts) -> Self {
        let field_index = build_field_index(&parts.fields);
        let sub_block_set = build_block_ref_set(&parts.sub_block_refs);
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
            sub_block_refs: parts.sub_block_refs,
            sub_block_set,
            sub_blocks_mode: parts.sub_blocks_mode,
            unknown_fields: parts.unknown_fields,
            unknown_sub_blocks: parts.unknown_sub_blocks,
        }
    }

    /// Returns true when `sub_directive` is explicitly listed in `sub_block`.
    #[must_use]
    pub fn allows_sub_block(&self, sub_directive: &str) -> bool {
        self.sub_block_set.contains(sub_directive)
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
            .and_then(|&idx| self.fields.get(idx))
    }

    /// Returns the index of a named [`FieldRule`] in declaration order.
    #[must_use]
    pub(crate) fn field_index_by_name(&self, name: &str) -> Option<usize> {
        self.field_index.get(name).copied()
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

/// Builds a `BTreeSet` of explicitly listed block reference directives.
fn build_block_ref_set(refs: &[BlockRefBound]) -> BTreeSet<String> {
    let mut allowed = BTreeSet::new();
    for entry in refs {
        allowed.insert(entry.directive.clone());
    }
    allowed
}

/// Builds a `<field_name> -> declaration index` lookup table for named [`FieldRule`]s.
fn build_field_index(fields: &[FieldRule]) -> BTreeMap<String, usize> {
    let mut index = BTreeMap::new();
    for (position, field) in fields.iter().enumerate() {
        index.insert(field.name().to_owned(), position);
    }
    index
}

/// Inserts one [`BlockRule`] into explicit or wildcard lookup tables.
fn index_block_rule(
    rule_index: usize,
    rule: &BlockRule,
    explicit_index: &mut BTreeMap<String, BTreeMap<String, usize>>,
    wildcard_index: &mut BTreeMap<String, usize>,
) {
    match &rule.applies_to {
        TargetSelector::Wildcard => {
            wildcard_index.insert(rule.directive.clone(), rule_index);
        }
        TargetSelector::Explicit(targets) => {
            for target in targets {
                explicit_index
                    .entry(target.clone())
                    .or_default()
                    .insert(rule.directive.clone(), rule_index);
            }
        }
    }
}

/// Inserts one [`SubBlockRule`] into plugin-private, global explicit, or global wildcard lookup tables.
fn index_sub_block_rule(
    rule_index: usize,
    rule: &SubBlockRule,
    private_explicit: &mut BTreeMap<String, BTreeMap<String, BTreeMap<String, usize>>>,
    global_explicit: &mut BTreeMap<String, BTreeMap<String, usize>>,
    global_wildcard: &mut BTreeMap<String, usize>,
) {
    match &rule.parents {
        TargetSelector::Wildcard => {
            global_wildcard.insert(rule.directive.clone(), rule_index);
        }
        TargetSelector::Explicit(parents) => {
            for parent in parents {
                if rule.is_plugin_private {
                    private_explicit
                        .entry(rule.namespace.clone())
                        .or_default()
                        .entry(parent.clone())
                        .or_default()
                        .insert(rule.directive.clone(), rule_index);
                } else {
                    global_explicit
                        .entry(parent.clone())
                        .or_default()
                        .insert(rule.directive.clone(), rule_index);
                }
            }
        }
    }
}
