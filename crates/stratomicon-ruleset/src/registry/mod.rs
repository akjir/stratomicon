// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Immutable [`CompiledRegistry`] with zero-allocation lookup tables and Schema Introspection
//! over compiled [`EntityRule`], [`BlockRule`], and [`SubBlockRule`] descriptors.

mod rules;

use std::collections::BTreeMap;

use crate::model::{BlocksMode, TargetSelector};

pub use crate::registry::rules::{BlockRule, CompiledRulesetMeta, EntityRule, SubBlockRule};
pub(crate) use crate::registry::rules::{
    BlockRuleParts, EntityRuleParts, RuleCommonParts, SubBlockContainerParts, SubBlockRuleParts,
};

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
            for (block_directive, &rule_index) in &self.block_wildcard_index {
                if let Some(rule) = self.block_rules.get(rule_index) {
                    by_directive.insert(block_directive.as_str(), rule);
                }
            }
        }
        if let Some(explicit_map) = self.block_explicit_index.get(entity_directive) {
            for (block_directive, &rule_index) in explicit_map {
                let allowed = !closed
                    || entity_rule
                        .is_some_and(|entity| entity.allows_block(block_directive.as_str()));
                if !allowed {
                    continue;
                }
                if let Some(rule) = self.block_rules.get(rule_index) {
                    by_directive.insert(block_directive.as_str(), rule);
                }
            }
        }
        by_directive.into_values().collect()
    }

    /// Returns an empty [`CompiledRegistry`] containing zero rulesets.
    #[must_use]
    pub fn empty() -> Self {
        Self::default()
    }

    /// Looks up the active [`EntityRule`] for `directive`, if any.
    #[must_use]
    pub fn entity_rule(&self, directive: &str) -> Option<&EntityRule> {
        self.entity_index
            .get(directive)
            .and_then(|&rule_index| self.entity_rules.get(rule_index))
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
        self.block_rule_lookup(entity_directive)
            .resolve(block_directive, allow_wildcard)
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
        self.sub_block_rule_lookup(parent_owner_namespace, parent_directive)
            .resolve(child_directive, allow_wildcard)
    }

    /// Returns metadata for every active ruleset compiled into this registry.
    #[must_use]
    pub fn rulesets(&self) -> &[CompiledRulesetMeta] {
        &self.rulesets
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
            for (child_directive, &rule_index) in &self.sub_block_global_wildcard {
                if let Some(rule) = self.sub_block_rules.get(rule_index) {
                    by_directive.insert(child_directive.as_str(), rule);
                }
            }
        }
        if let Some(explicit_map) = self.sub_block_global_explicit.get(parent_directive) {
            for (child_directive, &rule_index) in explicit_map {
                if let Some(rule) = self.sub_block_rules.get(rule_index) {
                    by_directive.insert(child_directive.as_str(), rule);
                }
            }
        }
        if let Some(private_map) = self
            .sub_block_private_explicit
            .get(parent_owner_namespace)
            .and_then(|by_parent| by_parent.get(parent_directive))
        {
            for (child_directive, &rule_index) in private_map {
                if let Some(rule) = self.sub_block_rules.get(rule_index) {
                    by_directive.insert(child_directive.as_str(), rule);
                }
            }
        }
        by_directive.into_values().collect()
    }

    /// Returns a reusable per-Entity block-rule lookup handle hoisting outer table lookups out of
    /// Top-Level Block validation loops.
    #[must_use]
    pub(crate) fn block_rule_lookup(&self, entity_directive: &str) -> EntityBlockRuleLookup<'_> {
        EntityBlockRuleLookup {
            explicit: self.block_explicit_index.get(entity_directive),
            registry: self,
        }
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
        for (rule_index, rule) in entity_rules.iter().enumerate() {
            entity_index.insert(rule.directive().to_owned(), rule_index);
        }

        let mut block_explicit_index = BTreeMap::new();
        let mut block_wildcard_index = BTreeMap::new();
        for (rule_index, rule) in block_rules.iter().enumerate() {
            index_block_rule(
                rule_index,
                rule,
                &mut block_explicit_index,
                &mut block_wildcard_index,
            );
        }

        let mut sub_block_private_explicit = BTreeMap::new();
        let mut sub_block_global_explicit = BTreeMap::new();
        let mut sub_block_global_wildcard = BTreeMap::new();
        for (rule_index, rule) in sub_block_rules.iter().enumerate() {
            index_sub_block_rule(
                rule_index,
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

    /// Returns a reusable per-parent Sub-Block lookup handle hoisting outer namespace and parent
    /// table lookups out of child Sub-Block validation loops.
    #[must_use]
    pub(crate) fn sub_block_rule_lookup(
        &self,
        parent_owner_namespace: &str,
        parent_directive: &str,
    ) -> ParentSubBlockRuleLookup<'_> {
        ParentSubBlockRuleLookup {
            global_explicit: self.sub_block_global_explicit.get(parent_directive),
            private_explicit: self
                .sub_block_private_explicit
                .get(parent_owner_namespace)
                .and_then(|by_parent| by_parent.get(parent_directive)),
            registry: self,
        }
    }
}

/// Pre-resolved Entity-scoped Top-Level Block lookup handle avoiding repeated outer map lookups.
#[derive(Clone, Copy)]
pub(crate) struct EntityBlockRuleLookup<'a> {
    explicit: Option<&'a BTreeMap<String, usize>>,
    registry: &'a CompiledRegistry,
}

impl<'a> EntityBlockRuleLookup<'a> {
    /// Resolves the active [`BlockRule`] for `block_directive` with a single inner map probe.
    #[must_use]
    pub(crate) fn resolve(
        self,
        block_directive: &str,
        allow_wildcard: bool,
    ) -> Option<&'a BlockRule> {
        if let Some(&rule_index) = self
            .explicit
            .and_then(|by_block| by_block.get(block_directive))
        {
            return self.registry.block_rules.get(rule_index);
        }
        if allow_wildcard {
            if let Some(&rule_index) = self.registry.block_wildcard_index.get(block_directive) {
                return self.registry.block_rules.get(rule_index);
            }
        }
        None
    }
}

/// Pre-resolved parent-scoped Sub-Block lookup handle avoiding repeated namespace and parent probes.
#[derive(Clone, Copy)]
pub(crate) struct ParentSubBlockRuleLookup<'a> {
    global_explicit: Option<&'a BTreeMap<String, usize>>,
    private_explicit: Option<&'a BTreeMap<String, usize>>,
    registry: &'a CompiledRegistry,
}

impl<'a> ParentSubBlockRuleLookup<'a> {
    /// Resolves the active [`SubBlockRule`] for `child_directive` honoring priority precedence.
    #[must_use]
    pub(crate) fn resolve(
        self,
        child_directive: &str,
        allow_wildcard: bool,
    ) -> Option<&'a SubBlockRule> {
        if let Some(&rule_index) = self
            .private_explicit
            .and_then(|by_child| by_child.get(child_directive))
        {
            return self.registry.sub_block_rules.get(rule_index);
        }
        if let Some(&rule_index) = self
            .global_explicit
            .and_then(|by_child| by_child.get(child_directive))
        {
            return self.registry.sub_block_rules.get(rule_index);
        }
        if allow_wildcard {
            if let Some(&rule_index) = self.registry.sub_block_global_wildcard.get(child_directive)
            {
                return self.registry.sub_block_rules.get(rule_index);
            }
        }
        None
    }
}

/// Inserts one [`BlockRule`] into explicit or wildcard lookup tables.
fn index_block_rule(
    rule_index: usize,
    rule: &BlockRule,
    explicit_index: &mut BTreeMap<String, BTreeMap<String, usize>>,
    wildcard_index: &mut BTreeMap<String, usize>,
) {
    match rule.applies_to() {
        TargetSelector::Wildcard => {
            wildcard_index.insert(rule.directive().to_owned(), rule_index);
        }
        TargetSelector::Explicit(targets) => {
            for target in targets {
                explicit_index
                    .entry(target.clone())
                    .or_default()
                    .insert(rule.directive().to_owned(), rule_index);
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
    match rule.parents() {
        TargetSelector::Wildcard => {
            global_wildcard.insert(rule.directive().to_owned(), rule_index);
        }
        TargetSelector::Explicit(parents) => {
            for parent in parents {
                if rule.is_plugin_private() {
                    private_explicit
                        .entry(rule.namespace().to_owned())
                        .or_default()
                        .entry(parent.clone())
                        .or_default()
                        .insert(rule.directive().to_owned(), rule_index);
                } else {
                    global_explicit
                        .entry(parent.clone())
                        .or_default()
                        .insert(rule.directive().to_owned(), rule_index);
                }
            }
        }
    }
}
