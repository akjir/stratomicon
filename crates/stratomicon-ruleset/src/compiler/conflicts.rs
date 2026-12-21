// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Stage 6 conflict rejection (`STRAT-RULESET-011` Invariant 3) and closed-parent protection
//! (`STRAT-RULESET-011` Invariant 4).

use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::model::SourceSpan;

use crate::arg_parser::ErrorSink;
use crate::compiler::rooting::{FinalizedRuleEntry, FinalizedRuleKind};
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::model::{BlocksMode, TargetSelector};
use crate::registry::{BlockRule, EntityRule, SubBlockRule};

/// Coverage table detecting overlapping `applies_to` targets for one `block_rule` directive.
#[derive(Default)]
struct BlockTargetCoverage<'a> {
    explicit: BTreeSet<&'a str>,
    has_wildcard: bool,
}

/// Borrowed reference to either a [`BlockRule`] or [`SubBlockRule`] for `allows_sub_block`.
enum ParentAllowedRef<'a> {
    Block(&'a BlockRule),
    SubBlock(&'a SubBlockRule),
}

impl ParentAllowedRef<'_> {
    /// Returns true when the referenced parent rule explicitly lists `child_directive` in `sub_block`.
    fn allows_sub_block(&self, child_directive: &str) -> bool {
        match self {
            Self::Block(rule) => rule.allows_sub_block(child_directive),
            Self::SubBlock(rule) => rule.allows_sub_block(child_directive),
        }
    }
}

/// Parent rule summary used by Invariant 4 closed-parent protection checks.
struct ParentRuleSummary<'a> {
    allowed: ParentAllowedRef<'a>,
    is_closed: bool,
    namespace: &'a str,
}

/// Coverage table detecting overlapping `(parent_owner_ns, parent_directive)` for one `sub_block_rule` directive.
#[derive(Default)]
struct SubBlockTargetCoverage<'a> {
    any_private_parents: BTreeSet<&'a str>,
    global_explicit: BTreeSet<&'a str>,
    global_wildcard: bool,
    private_explicit: BTreeMap<&'a str, BTreeSet<&'a str>>,
}

/// Enforces `STRAT-RULESET-011` Invariant 3 (conflict rejection) and Invariant 4 (closed-parent protection).
pub(super) fn validate_conflicts_and_closed_parents(
    finalized: Vec<FinalizedRuleEntry>,
    sink: &mut ErrorSink,
) -> (Vec<EntityRule>, Vec<BlockRule>, Vec<SubBlockRule>) {
    // Invariant 3: zero silent directive shadowing in sorted ruleset + rule declaration order.
    let mut seen_entities: BTreeSet<&str> = BTreeSet::new();
    let mut block_coverage: BTreeMap<&str, BlockTargetCoverage<'_>> = BTreeMap::new();
    let mut sub_coverage: BTreeMap<&str, SubBlockTargetCoverage<'_>> = BTreeMap::new();
    let mut conflict_free: Vec<bool> = vec![true; finalized.len()];

    for (entry, valid_slot) in finalized.iter().zip(conflict_free.iter_mut()) {
        if sink.is_full() {
            break;
        }
        let is_valid = match &entry.rule {
            FinalizedRuleKind::Block(rule) => {
                check_block_conflict(rule, entry.span, &mut block_coverage, sink)
            }
            FinalizedRuleKind::Entity(rule) => {
                check_entity_conflict(rule, entry.span, &mut seen_entities, sink)
            }
            FinalizedRuleKind::SubBlock(rule) => {
                check_sub_block_conflict(rule, entry.span, &mut sub_coverage, sink)
            }
        };
        *valid_slot = is_valid;
    }

    // Invariant 4: closed-parent protection across accepted rules in declaration order.
    if !sink.is_full() {
        check_closed_parents(&finalized, &conflict_free, sink);
    }

    let mut entity_rules = Vec::new();
    let mut block_rules = Vec::new();
    let mut sub_block_rules = Vec::new();
    for (entry, is_valid) in finalized.into_iter().zip(conflict_free) {
        if !is_valid {
            continue;
        }
        match entry.rule {
            FinalizedRuleKind::Block(rule) => block_rules.push(rule),
            FinalizedRuleKind::Entity(rule) => entity_rules.push(rule),
            FinalizedRuleKind::SubBlock(rule) => sub_block_rules.push(rule),
        }
    }
    (entity_rules, block_rules, sub_block_rules)
}

/// Checks overlapping `block_rule` `(directive, applies_to)` targets (`DuplicateBlockRule`).
fn check_block_conflict<'a>(
    rule: &'a BlockRule,
    span: SourceSpan,
    coverage_map: &mut BTreeMap<&'a str, BlockTargetCoverage<'a>>,
    sink: &mut ErrorSink,
) -> bool {
    let coverage = coverage_map.entry(rule.directive()).or_default();
    let overlaps = match rule.applies_to() {
        TargetSelector::Explicit(targets) => {
            coverage.has_wildcard
                || targets
                    .iter()
                    .any(|target| coverage.explicit.contains(target.as_str()))
        }
        TargetSelector::Wildcard => coverage.has_wildcard || !coverage.explicit.is_empty(),
    };
    if overlaps {
        sink.push(CompileError::new(
            CompileErrorCode::DuplicateBlockRule,
            span,
            Some(rule.ruleset_id().to_owned()),
            Some(rule.rule_id().to_owned()),
            format!(
                "Overlapping block_rule target for directive `{}`.",
                rule.directive()
            ),
        ));
        return false;
    }
    match rule.applies_to() {
        TargetSelector::Explicit(targets) => {
            for target in targets {
                coverage.explicit.insert(target.as_str());
            }
        }
        TargetSelector::Wildcard => coverage.has_wildcard = true,
    }
    true
}

/// Rejects explicit `block_rule` targets referencing a `blocks closed` Entity without `allow_block`.
fn check_closed_entity_targets(
    rule: &BlockRule,
    span: SourceSpan,
    entity_map: &BTreeMap<&str, &EntityRule>,
    sink: &mut ErrorSink,
) {
    let TargetSelector::Explicit(targets) = rule.applies_to() else {
        return;
    };
    for target in targets {
        let Some(&entity_rule) = entity_map.get(target.as_str()) else {
            continue;
        };
        if entity_rule.blocks_mode() == BlocksMode::Closed
            && !entity_rule.allows_block(rule.directive())
        {
            sink.push(CompileError::new(
                CompileErrorCode::ClosedParentExtensionForbidden,
                span,
                Some(rule.ruleset_id().to_owned()),
                Some(rule.rule_id().to_owned()),
                format!(
                    "Block rule `{}` cannot extend closed entity `{target}` without allow_block.",
                    rule.directive()
                ),
            ));
            return;
        }
    }
}

/// Checks `STRAT-RULESET-011` Invariant 4 (closed-parent protection) across all accepted rules.
fn check_closed_parents(
    finalized: &[FinalizedRuleEntry],
    conflict_free: &[bool],
    sink: &mut ErrorSink,
) {
    let mut entity_map: BTreeMap<&str, &EntityRule> = BTreeMap::new();
    let mut parent_map: BTreeMap<&str, Vec<ParentRuleSummary<'_>>> = BTreeMap::new();
    for (entry, &is_valid) in finalized.iter().zip(conflict_free.iter()) {
        if is_valid {
            index_accepted_parent_rule(&entry.rule, &mut entity_map, &mut parent_map);
        }
    }

    for (entry, &is_valid) in finalized.iter().zip(conflict_free.iter()) {
        if sink.is_full() {
            break;
        }
        if !is_valid {
            continue;
        }
        match &entry.rule {
            FinalizedRuleKind::Block(rule) => {
                check_closed_entity_targets(rule, entry.span, &entity_map, sink);
            }
            FinalizedRuleKind::Entity(_) => {}
            FinalizedRuleKind::SubBlock(rule) => {
                check_closed_sub_block_parents(rule, entry.span, &parent_map, sink);
            }
        }
    }
}

/// Rejects explicit `sub_block_rule` targets referencing a `sub_blocks closed` parent without `sub_block`.
fn check_closed_sub_block_parents(
    rule: &SubBlockRule,
    span: SourceSpan,
    parent_map: &BTreeMap<&str, Vec<ParentRuleSummary<'_>>>,
    sink: &mut ErrorSink,
) {
    let TargetSelector::Explicit(parents) = rule.parents() else {
        return;
    };
    for parent_directive in parents {
        let Some(summaries) = parent_map.get(parent_directive.as_str()) else {
            continue;
        };
        if has_forbidden_closed_parent(rule, summaries) {
            sink.push(CompileError::new(
                CompileErrorCode::ClosedParentExtensionForbidden,
                span,
                Some(rule.ruleset_id().to_owned()),
                Some(rule.rule_id().to_owned()),
                format!(
                    "Sub-block rule `{}` cannot extend closed parent `{parent_directive}` without sub_block.",
                    rule.directive()
                ),
            ));
            return;
        }
    }
}

/// Checks duplicate `entity_rule` target directives (`DuplicateEntityRule`).
fn check_entity_conflict<'a>(
    rule: &'a EntityRule,
    span: SourceSpan,
    seen_entities: &mut BTreeSet<&'a str>,
    sink: &mut ErrorSink,
) -> bool {
    if seen_entities.insert(rule.directive()) {
        return true;
    }
    sink.push(CompileError::new(
        CompileErrorCode::DuplicateEntityRule,
        span,
        Some(rule.ruleset_id().to_owned()),
        Some(rule.rule_id().to_owned()),
        format!(
            "Duplicate entity_rule for directive `{}`.",
            rule.directive()
        ),
    ));
    false
}

/// Checks overlapping `sub_block_rule` `(parent_owner_ns, parent_directive, directive)` targets.
fn check_sub_block_conflict<'a>(
    rule: &'a SubBlockRule,
    span: SourceSpan,
    coverage_map: &mut BTreeMap<&'a str, SubBlockTargetCoverage<'a>>,
    sink: &mut ErrorSink,
) -> bool {
    let coverage = coverage_map.entry(rule.directive()).or_default();
    let overlaps = match (rule.is_plugin_private(), rule.parents()) {
        (false, TargetSelector::Explicit(parents)) => {
            coverage.global_wildcard
                || parents.iter().any(|parent| {
                    coverage.global_explicit.contains(parent.as_str())
                        || coverage.any_private_parents.contains(parent.as_str())
                })
        }
        (false, TargetSelector::Wildcard) => {
            coverage.global_wildcard
                || !coverage.global_explicit.is_empty()
                || !coverage.any_private_parents.is_empty()
        }
        (true, TargetSelector::Explicit(parents)) => {
            let own_set = coverage.private_explicit.get(rule.namespace());
            coverage.global_wildcard
                || parents.iter().any(|parent| {
                    coverage.global_explicit.contains(parent.as_str())
                        || own_set.is_some_and(|set| set.contains(parent.as_str()))
                })
        }
        (true, TargetSelector::Wildcard) => true,
    };

    if overlaps {
        sink.push(CompileError::new(
            CompileErrorCode::DuplicateSubBlockRule,
            span,
            Some(rule.ruleset_id().to_owned()),
            Some(rule.rule_id().to_owned()),
            format!(
                "Overlapping sub_block_rule target for directive `{}`.",
                rule.directive()
            ),
        ));
        return false;
    }

    match (rule.is_plugin_private(), rule.parents()) {
        (false, TargetSelector::Explicit(parents)) => {
            for parent in parents {
                coverage.global_explicit.insert(parent.as_str());
            }
        }
        (false, TargetSelector::Wildcard) => coverage.global_wildcard = true,
        (true, TargetSelector::Explicit(parents)) => {
            let own_set = coverage
                .private_explicit
                .entry(rule.namespace())
                .or_default();
            for parent in parents {
                own_set.insert(parent.as_str());
                coverage.any_private_parents.insert(parent.as_str());
            }
        }
        (true, TargetSelector::Wildcard) => {}
    }
    true
}

/// Returns true when any matching-scope closed parent rejects `rule.directive()`.
fn has_forbidden_closed_parent(rule: &SubBlockRule, summaries: &[ParentRuleSummary<'_>]) -> bool {
    summaries.iter().any(|parent| {
        let in_scope = !rule.is_plugin_private() || parent.namespace == rule.namespace();
        in_scope && parent.is_closed && !parent.allowed.allows_sub_block(rule.directive())
    })
}

/// Indexes one conflict-free rule into Entity or Block/Sub-Block parent lookup maps for Invariant 4.
fn index_accepted_parent_rule<'a>(
    rule: &'a FinalizedRuleKind,
    entity_map: &mut BTreeMap<&'a str, &'a EntityRule>,
    parent_map: &mut BTreeMap<&'a str, Vec<ParentRuleSummary<'a>>>,
) {
    match rule {
        FinalizedRuleKind::Block(block_rule) => {
            parent_map
                .entry(block_rule.directive())
                .or_default()
                .push(ParentRuleSummary {
                    allowed: ParentAllowedRef::Block(block_rule),
                    is_closed: block_rule.sub_blocks_mode() == BlocksMode::Closed,
                    namespace: block_rule.namespace(),
                });
        }
        FinalizedRuleKind::Entity(entity_rule) => {
            entity_map.insert(entity_rule.directive(), entity_rule);
        }
        FinalizedRuleKind::SubBlock(sub_block_rule) => {
            parent_map
                .entry(sub_block_rule.directive())
                .or_default()
                .push(ParentRuleSummary {
                    allowed: ParentAllowedRef::SubBlock(sub_block_rule),
                    is_closed: sub_block_rule.sub_blocks_mode() == BlocksMode::Closed,
                    namespace: sub_block_rule.namespace(),
                });
        }
    }
}
