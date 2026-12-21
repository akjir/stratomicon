// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Stage 5 External `sub_block_rule` namespace prefix and inductive plugin-private rooting
//! solver (`STRAT-RULESET-010`, `STRAT-RULESET-011`).

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use stratomicon_library::nom_base::model::SourceSpan;

use crate::arg_parser::ErrorSink;
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::meta_parser::{ParsedRuleEntry, ParsedRuleKind, PendingSubBlockRule};
use crate::model::{RulesetOrigin, TargetSelector};
use crate::primitives::is_validly_prefixed_directive;
use crate::registry::{BlockRule, EntityRule, SubBlockRule};

/// Finalized rule entry retaining source span and original declaration order for Stage 6 checks.
pub(super) struct FinalizedRuleEntry {
    /// Finalized Entity, Block, or Sub-Block rule payload.
    pub(super) rule: FinalizedRuleKind,
    /// One-based source span of the rule block header.
    pub(super) span: SourceSpan,
}

/// Variant of one finalized rule after Stage 5 rooting checks.
pub(super) enum FinalizedRuleKind {
    /// Finalized `block_rule`.
    Block(BlockRule),
    /// Finalized `entity_rule`.
    Entity(EntityRule),
    /// Finalized `sub_block_rule` with confirmed `is_plugin_private` scope.
    SubBlock(SubBlockRule),
}

/// Pending External `sub_block_rule` reference indexed for Stage 5 namespace-wide rooting BFS.
struct NamespaceSubBlockRef<'a> {
    directive: &'a str,
    global_index: usize,
    parents: &'a TargetSelector,
}

/// Single-pass classification of parent directives for an unprefixed External `sub_block_rule`.
#[derive(Clone, Copy)]
enum PrivateParentEligibility {
    /// All parents are unprefixed sibling `sub_block_rule`s in this namespace; await reverse-BFS.
    Deferred,
    /// At least one parent is validly prefixed and all parents are allowed; immediately rooted.
    DirectlyRooted,
    /// At least one parent is neither prefixed nor declared in this namespace; ineligible.
    Ineligible,
}

/// Runs Stage 5 inductive plugin-private rooting across all External `sub_block_rule`s grouped by namespace.
pub(super) fn finalize_sub_block_rooting(
    parsed_rules: Vec<ParsedRuleEntry>,
    enforce_external_rooting: bool,
    sink: &mut ErrorSink,
) -> Vec<FinalizedRuleEntry> {
    let rooted_set = if enforce_external_rooting {
        compute_rooted_external_sub_blocks(&parsed_rules)
    } else {
        BTreeSet::new()
    };

    let mut finalized = Vec::with_capacity(parsed_rules.len());
    for (global_index, entry) in parsed_rules.into_iter().enumerate() {
        if let Some(finalized_entry) = finalize_one_entry(
            entry,
            global_index,
            enforce_external_rooting,
            &rooted_set,
            sink,
        ) {
            finalized.push(finalized_entry);
        }
    }
    finalized
}

/// Evaluates `STRAT-RULESET-010` parent eligibility and direct rooting in a single pass.
fn classify_private_parents(
    parents: &[String],
    namespace: &str,
    declared_directives: &BTreeSet<&str>,
) -> PrivateParentEligibility {
    let mut has_prefixed_parent = false;
    for parent in parents {
        if is_validly_prefixed_directive(parent, namespace) {
            has_prefixed_parent = true;
        } else if !declared_directives.contains(parent.as_str()) {
            return PrivateParentEligibility::Ineligible;
        }
    }
    if has_prefixed_parent {
        PrivateParentEligibility::DirectlyRooted
    } else {
        PrivateParentEligibility::Deferred
    }
}

/// Computes the set of global rule indices of unprefixed External `sub_block_rule`s satisfying `STRAT-RULESET-010`.
fn compute_rooted_external_sub_blocks(parsed_rules: &[ParsedRuleEntry]) -> BTreeSet<usize> {
    let mut by_namespace: BTreeMap<&str, Vec<NamespaceSubBlockRef<'_>>> = BTreeMap::new();
    for (global_index, entry) in parsed_rules.iter().enumerate() {
        let ParsedRuleKind::SubBlock(pending) = &entry.rule else {
            continue;
        };
        if pending.parts.common.origin != RulesetOrigin::External {
            continue;
        }
        by_namespace
            .entry(pending.parts.common.namespace.as_str())
            .or_default()
            .push(NamespaceSubBlockRef {
                directive: pending.parts.common.directive.as_str(),
                global_index,
                parents: &pending.parts.parents,
            });
    }

    let mut rooted_global_indices = BTreeSet::new();
    for (namespace, refs) in by_namespace {
        solve_namespace_rooting(namespace, &refs, &mut rooted_global_indices);
    }
    rooted_global_indices
}

/// Enqueues unvisited eligible dependents whose parent directive just became rooted.
fn enqueue_dependents(
    rooted_directive: &str,
    reverse_edges: &BTreeMap<&str, Vec<usize>>,
    visited_local: &mut [bool],
    queue: &mut VecDeque<usize>,
) {
    let Some(dependents) = reverse_edges.get(rooted_directive) else {
        return;
    };
    for &dependent_index in dependents {
        if let Some(visited @ false) = visited_local.get_mut(dependent_index) {
            *visited = true;
            queue.push_back(dependent_index);
        }
    }
}

/// Finalizes one parsed rule entry into a [`FinalizedRuleEntry`], resolving External sub-block rooting.
fn finalize_one_entry(
    entry: ParsedRuleEntry,
    global_index: usize,
    enforce_external_rooting: bool,
    rooted_set: &BTreeSet<usize>,
    sink: &mut ErrorSink,
) -> Option<FinalizedRuleEntry> {
    let span = entry.span;
    let rule = match entry.rule {
        ParsedRuleKind::Block(rule) => FinalizedRuleKind::Block(rule),
        ParsedRuleKind::Entity(rule) => FinalizedRuleKind::Entity(rule),
        ParsedRuleKind::SubBlock(pending) => FinalizedRuleKind::SubBlock(finalize_one_sub_block(
            pending,
            global_index,
            span,
            enforce_external_rooting,
            rooted_set,
            sink,
        )?),
    };
    Some(FinalizedRuleEntry { rule, span })
}

/// Finalizes one [`PendingSubBlockRule`], recording `InvalidDirectiveNamespace` when unrooted.
fn finalize_one_sub_block(
    pending: PendingSubBlockRule,
    global_index: usize,
    span: SourceSpan,
    enforce_external_rooting: bool,
    rooted_set: &BTreeSet<usize>,
    sink: &mut ErrorSink,
) -> Option<SubBlockRule> {
    if !enforce_external_rooting || pending.parts.common.origin == RulesetOrigin::Core {
        return Some(pending.into_sub_block_rule(false));
    }
    if is_validly_prefixed_directive(
        &pending.parts.common.directive,
        &pending.parts.common.namespace,
    ) {
        return Some(pending.into_sub_block_rule(false));
    }
    if rooted_set.contains(&global_index) {
        return Some(pending.into_sub_block_rule(true));
    }
    sink.push(CompileError::new(
        CompileErrorCode::InvalidDirectiveNamespace,
        span,
        Some(pending.parts.common.ruleset_id),
        Some(pending.parts.common.rule_id),
        format!(
            "External sub_block_rule `{}` must be prefixed `{}_` or inductively rooted under a prefixed parent.",
            pending.parts.common.directive, pending.parts.common.namespace
        ),
    ));
    None
}

/// Seeds BFS queue or records reverse parent edges for an eligible plugin-private `sub_block_rule`.
fn register_private_candidate<'a>(
    local_index: usize,
    parents: &'a [String],
    eligibility: PrivateParentEligibility,
    reverse_edges: &mut BTreeMap<&'a str, Vec<usize>>,
    visited_local: &mut [bool],
    queue: &mut VecDeque<usize>,
) {
    match eligibility {
        PrivateParentEligibility::Deferred => {
            for parent in parents {
                reverse_edges
                    .entry(parent.as_str())
                    .or_default()
                    .push(local_index);
            }
        }
        PrivateParentEligibility::DirectlyRooted => {
            if let Some(visited) = visited_local.get_mut(local_index) {
                *visited = true;
            }
            queue.push_back(local_index);
        }
        PrivateParentEligibility::Ineligible => {}
    }
}

/// Solves inductive plugin-private rooting inside one External namespace via reverse-BFS.
fn solve_namespace_rooting(
    namespace: &str,
    refs: &[NamespaceSubBlockRef<'_>],
    rooted_global_indices: &mut BTreeSet<usize>,
) {
    let mut declared_directives: BTreeSet<&str> = BTreeSet::new();
    for item in refs {
        declared_directives.insert(item.directive);
    }

    let mut reverse_edges: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    let mut queue: VecDeque<usize> = VecDeque::new();
    let mut visited_local: Vec<bool> = vec![false; refs.len()];

    for (local_index, item) in refs.iter().enumerate() {
        if is_validly_prefixed_directive(item.directive, namespace) {
            continue;
        }
        let TargetSelector::Explicit(parents) = item.parents else {
            continue;
        };
        let eligibility = classify_private_parents(parents, namespace, &declared_directives);
        register_private_candidate(
            local_index,
            parents,
            eligibility,
            &mut reverse_edges,
            &mut visited_local,
            &mut queue,
        );
    }

    let mut rooted_directives: BTreeSet<&str> = BTreeSet::new();
    while let Some(local_index) = queue.pop_front() {
        let Some(item) = refs.get(local_index) else {
            continue;
        };
        rooted_global_indices.insert(item.global_index);
        if rooted_directives.insert(item.directive) {
            enqueue_dependents(
                item.directive,
                &reverse_edges,
                &mut visited_local,
                &mut queue,
            );
        }
    }
}
