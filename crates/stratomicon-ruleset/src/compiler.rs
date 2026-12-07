// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic `STRAT-RULESET 0.5.0` compiler (`compile`) and isolated single-file authoring
//! checker (`check_ruleset`) enforcing `STRAT-RULESET-010`, `STRAT-RULESET-011`, and `STRAT-RULESET-012`.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use stratomicon_library::nom_base::model::{FileNode, SourceSpan};

use crate::arg_parser::ErrorSink;
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::meta_parser::{
    parse_single_ruleset, ParsedRuleEntry, ParsedRuleKind, PendingSubBlockRule,
};
use crate::model::{
    BlocksMode, RulesetOrigin, TargetSelector, MAX_ACTIVE_RULESETS, MAX_DIAGNOSTICS_PER_FILE,
    MAX_RULES_PER_RULESET,
};
use crate::primitives::is_validly_prefixed_directive;
use crate::registry::{BlockRule, CompiledRegistry, EntityRule, SubBlockRule};

/// Host-supplied active plugin ruleset input tuple (`STRAT-RULESET-003`).
#[derive(Clone, Copy, Debug)]
pub struct RulesetInput<'a> {
    /// Decoded Layer-1-valid `NOM Base 1.0.0` AST.
    pub file_node: &'a FileNode,
    /// Host-verified plugin origin (`Core` or `External`).
    pub origin: RulesetOrigin,
    /// Host-verified plugin namespace (`"core"` for `Core`, `<plugin_id>` for `External`).
    pub verified_namespace: &'a str,
}

/// Coverage table detecting overlapping `applies_to` targets for one `block_rule` directive.
#[derive(Default)]
struct BlockTargetCoverage<'a> {
    explicit: BTreeSet<&'a str>,
    has_wildcard: bool,
}

/// Finalized rule entry retaining source span and original declaration order for Stage 6 checks.
struct FinalizedRuleEntry {
    rule: FinalizedRuleKind,
    span: SourceSpan,
}

/// Variant of one finalized rule after Stage 5 rooting checks.
enum FinalizedRuleKind {
    Block(BlockRule),
    Entity(EntityRule),
    SubBlock(SubBlockRule),
}

/// Pending External `sub_block_rule` reference indexed for Stage 5 namespace-wide rooting BFS.
struct NamespaceSubBlockRef<'a> {
    directive: &'a str,
    global_index: usize,
    parents: &'a TargetSelector,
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

/// Coverage table detecting overlapping `(parent_owner_ns, parent_directive)` for one `sub_block_rule` directive.
#[derive(Default)]
struct SubBlockTargetCoverage<'a> {
    any_private_parents: BTreeSet<&'a str>,
    global_explicit: BTreeSet<&'a str>,
    global_wildcard: bool,
    private_explicit: BTreeMap<&'a str, BTreeSet<&'a str>>,
}

/// Validates one `ruleset` [`FileNode`] in isolation without activating it (`STRAT-RULESET-011`).
///
/// # Errors
///
/// Returns up to `MAX_DIAGNOSTICS_PER_FILE` (`256`) Appendix A.1 [`CompileError`]s in deterministic order.
pub fn check_ruleset(
    file_node: &FileNode,
    expected: Option<(RulesetOrigin, &str)>,
) -> Result<(), Vec<CompileError>> {
    let mut sink = ErrorSink::new(MAX_DIAGNOSTICS_PER_FILE);
    let Some(parsed) = parse_single_ruleset(file_node, expected, &mut sink) else {
        return Err(sink.into_errors());
    };

    let has_effective_namespace =
        parsed.effective_origin.is_some() && parsed.effective_namespace.is_some();
    let finalized = finalize_sub_block_rooting(parsed.rules, has_effective_namespace, &mut sink);
    if !sink.is_full() {
        let _ = validate_conflicts_and_closed_parents(finalized, &mut sink);
    }

    if sink.has_errors() {
        Err(sink.into_errors())
    } else {
        Ok(())
    }
}

/// Compiles active verified plugin rulesets into an immutable [`CompiledRegistry`] (`STRAT-RULESET-011`).
///
/// # Errors
///
/// Returns the earliest deterministic [`CompileError`] and withholds registry publication on failure.
pub fn compile(inputs: &[RulesetInput<'_>]) -> Result<CompiledRegistry, CompileError> {
    // Stage 1: enforce MAX_ACTIVE_RULESETS before allocating element N + 1.
    if inputs.len() > MAX_ACTIVE_RULESETS {
        return Err(CompileError::at_origin(
            CompileErrorCode::LimitExceeded,
            None,
            None,
            "Active ruleset count exceeds MAX_ACTIVE_RULESETS (256).",
        ));
    }

    // Stage 2: sort inputs deterministically by (origin_rank, verified_namespace, entity.id).
    let mut sorted: Vec<RulesetInput<'_>> = inputs.to_vec();
    sorted.sort_unstable_by(|left, right| {
        left.origin
            .sort_rank()
            .cmp(&right.origin.sort_rank())
            .then_with(|| {
                left.verified_namespace
                    .as_bytes()
                    .cmp(right.verified_namespace.as_bytes())
            })
            .then_with(|| {
                left.file_node
                    .entity
                    .id
                    .as_bytes()
                    .cmp(right.file_node.entity.id.as_bytes())
            })
    });

    // Stage 3: reject duplicate active ruleset entity IDs.
    let mut seen_ruleset_ids: BTreeSet<&str> = BTreeSet::new();
    for input in &sorted {
        let entity_id = input.file_node.entity.id.as_str();
        if !seen_ruleset_ids.insert(entity_id) {
            return Err(CompileError::at_origin(
                CompileErrorCode::DuplicateRulesetId,
                Some(entity_id.to_owned()),
                None,
                format!("Duplicate active ruleset entity ID `{entity_id}`."),
            ));
        }
    }

    // Stage 4: single-ruleset meta-schema validation in sorted order.
    let mut sink = ErrorSink::new(1);
    let mut metas = Vec::with_capacity(sorted.len());
    let estimated_rules: usize = sorted
        .iter()
        .map(|input| {
            input
                .file_node
                .entity
                .blocks
                .len()
                .min(MAX_RULES_PER_RULESET)
        })
        .sum();
    let mut all_parsed_rules = Vec::with_capacity(estimated_rules);
    for input in &sorted {
        let parsed = parse_single_ruleset(
            input.file_node,
            Some((input.origin, input.verified_namespace)),
            &mut sink,
        );
        if sink.has_errors() {
            return Err(first_error(sink));
        }
        if let Some(ruleset) = parsed {
            if let Some(meta) = ruleset.meta {
                metas.push(meta);
            }
            all_parsed_rules.extend(ruleset.rules);
        }
    }

    // Stage 5: External sub_block_rule prefix and inductive plugin-private rooting.
    let finalized = finalize_sub_block_rooting(all_parsed_rules, true, &mut sink);
    if sink.has_errors() {
        return Err(first_error(sink));
    }

    // Stage 6: intra-ruleset and cross-ruleset conflict rejection + closed-parent protection.
    let (entity_rules, block_rules, sub_block_rules) =
        validate_conflicts_and_closed_parents(finalized, &mut sink);
    if sink.has_errors() {
        return Err(first_error(sink));
    }

    Ok(CompiledRegistry::from_compiled(
        metas,
        entity_rules,
        block_rules,
        sub_block_rules,
    ))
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
        if pending.parts.origin != RulesetOrigin::External {
            continue;
        }
        by_namespace
            .entry(pending.parts.namespace.as_str())
            .or_default()
            .push(NamespaceSubBlockRef {
                directive: pending.parts.directive.as_str(),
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
    if !enforce_external_rooting || pending.parts.origin == RulesetOrigin::Core {
        return Some(pending.into_sub_block_rule(false));
    }
    if is_validly_prefixed_directive(&pending.parts.directive, &pending.parts.namespace) {
        return Some(pending.into_sub_block_rule(false));
    }
    if rooted_set.contains(&global_index) {
        return Some(pending.into_sub_block_rule(true));
    }
    sink.push(CompileError::new(
        CompileErrorCode::InvalidDirectiveNamespace,
        span,
        Some(pending.parts.ruleset_id),
        Some(pending.parts.rule_id),
        format!(
            "External sub_block_rule `{}` must be prefixed `{}_` or inductively rooted under a prefixed parent.",
            pending.parts.directive, pending.parts.namespace
        ),
    ));
    None
}

/// Runs Stage 5 inductive plugin-private rooting across all External `sub_block_rule`s grouped by namespace.
fn finalize_sub_block_rooting(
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

/// Extracts the single recorded error from a fail-fast `compile` [`ErrorSink`].
fn first_error(sink: ErrorSink) -> CompileError {
    sink.into_errors().into_iter().next().unwrap_or_else(|| {
        CompileError::at_origin(
            CompileErrorCode::InvalidRuleConstraint,
            None,
            None,
            "Ruleset compilation failed.",
        )
    })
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

/// Enforces `STRAT-RULESET-011` Invariant 3 (conflict rejection) and Invariant 4 (closed-parent protection).
fn validate_conflicts_and_closed_parents(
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

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;

    use stratomicon_library::nom_base::model::{
        ArgumentToken, BlockMember, BlockNode, EntityNode, FieldNode, NOM_BASE_VERSION,
    };
    use stratomicon_library::nom_base::parser::parse_nom_base_str;
    use stratomicon_library::NomUtcTimestamp;

    use super::*;
    use crate::diagnostics::DiagnosticCode;
    use crate::model::{MAX_DESCRIPTION_SCALARS, MAX_ENUM_VALUES};
    use crate::validator::validate;

    fn spanless_field(name: &str, arguments: Vec<ArgumentToken>) -> FieldNode {
        FieldNode {
            argument_spans: Vec::new(),
            arguments,
            name: name.to_owned(),
            span: None,
        }
    }

    #[test]
    fn spanless_in_memory_models_report_origin_coordinates_and_enforce_enum_limit() {
        let timestamp = NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid ts");
        let enum_args: Vec<ArgumentToken> = (0..=MAX_ENUM_VALUES)
            .map(|index| ArgumentToken::BareWord(format!("v{index}")))
            .collect();
        let arg_block = BlockNode {
            children: vec![
                BlockMember::Field(spanless_field(
                    "type",
                    vec![ArgumentToken::BareWord("enum".to_owned())],
                )),
                BlockMember::Field(spanless_field("values", enum_args)),
            ],
            directive: "arg".to_owned(),
            id: "1".to_owned(),
            modified: None,
            span: None,
        };
        let field_block = BlockNode {
            children: vec![
                BlockMember::Field(spanless_field(
                    "name",
                    vec![ArgumentToken::BareWord("kind".to_owned())],
                )),
                BlockMember::Field(spanless_field(
                    "cardinality",
                    vec![
                        ArgumentToken::BareWord("1".to_owned()),
                        ArgumentToken::BareWord("1".to_owned()),
                    ],
                )),
                BlockMember::SubBlock(arg_block),
            ],
            directive: "field".to_owned(),
            id: "f1".to_owned(),
            modified: None,
            span: None,
        };
        let ruleset_file = FileNode {
            deleted: Vec::new(),
            entity: EntityNode {
                blocks: vec![BlockNode {
                    children: vec![
                        BlockMember::Field(spanless_field(
                            "directive",
                            vec![ArgumentToken::BareWord("doc".to_owned())],
                        )),
                        BlockMember::Field(spanless_field(
                            "blocks",
                            vec![ArgumentToken::BareWord("open".to_owned())],
                        )),
                        BlockMember::SubBlock(field_block),
                    ],
                    directive: "entity_rule".to_owned(),
                    id: "r1".to_owned(),
                    modified: Some(timestamp),
                    span: None,
                }],
                directive: "ruleset".to_owned(),
                fields: vec![
                    spanless_field(
                        "ruleset_spec",
                        vec![ArgumentToken::BareWord("0.5.0".to_owned())],
                    ),
                    spanless_field("version", vec![ArgumentToken::BareWord("1.0.0".to_owned())]),
                    spanless_field(
                        "namespace",
                        vec![ArgumentToken::BareWord("core".to_owned())],
                    ),
                ],
                id: "1a2b3c4d5e".to_owned(),
                modified: timestamp,
                span: None,
            },
            nom_version: NOM_BASE_VERSION.to_owned(),
        };

        let err = compile(&[RulesetInput {
            file_node: &ruleset_file,
            origin: RulesetOrigin::Core,
            verified_namespace: "core",
        }])
        .expect_err("65 enum values must exceed MAX_ENUM_VALUES");
        assert_eq!(err.code, CompileErrorCode::LimitExceeded);
        assert_eq!((err.line, err.column), (1, 1));
    }

    #[test]
    fn spanless_validation_falls_back_to_origin_without_mutating_file_node() {
        let timestamp = NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid ts");
        let valid_ruleset = parse_nom_base_str(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive note\n        blocks open\n        field count {\n            name count\n            cardinality 0 1\n            arg 1 {\n                type int\n                default 7\n            }\n        }\n    }\n}\n",
        )
        .expect("l1");
        let registry = compile(&[RulesetInput {
            file_node: &valid_ruleset,
            origin: RulesetOrigin::Core,
            verified_namespace: "core",
        }])
        .expect("compile");

        let target = FileNode {
            deleted: Vec::new(),
            entity: EntityNode {
                blocks: Vec::new(),
                directive: "note".to_owned(),
                fields: vec![spanless_field(
                    "count",
                    vec![ArgumentToken::BareWord("bad".to_owned())],
                )],
                id: "9z8y7x6w5v".to_owned(),
                modified: timestamp,
                span: None,
            },
            nom_version: NOM_BASE_VERSION.to_owned(),
        };
        let snapshot = target.clone();
        let report = validate(&target, &registry);
        assert_eq!(target, snapshot, "validate must never mutate FileNode");
        assert_eq!(report.diagnostics.len(), 1);
        assert_eq!(
            report.diagnostics[0].code,
            DiagnosticCode::InvalidFieldValue
        );
        assert_eq!(
            (report.diagnostics[0].line, report.diagnostics[0].column),
            (1, 1)
        );
    }

    #[test]
    fn preserves_interleaved_field_and_sub_block_order_and_dormant_or_wildcard_targets() {
        let ruleset = parse_nom_base_str(
            r"NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive doc
        blocks open
    }
    entity_rule r2 2026-12-05T12:00:00Z {
        directive sealed
        blocks closed
    }
    block_rule b1 2026-12-05T12:00:00Z {
        directive mixed
        applies_to *
        sub_blocks open
        unknown_fields reject
        unknown_sub_blocks reject
    }
    block_rule b-dormant 2026-12-05T12:00:00Z {
        directive orphan
        applies_to unloaded_entity
    }
    sub_block_rule s-wild 2026-12-05T12:00:00Z {
        directive note_sub
        parent *
        field x {
            name x
            cardinality 1 1
            arg 1 {
                type int
            }
        }
    }
}
",
        )
        .expect("l1");
        let registry = compile(&[RulesetInput {
            file_node: &ruleset,
            origin: RulesetOrigin::Core,
            verified_namespace: "core",
        }])
        .expect("wildcard and dormant rules must compile cleanly alongside closed entity");

        let target = parse_nom_base_str(
            r"NOM 1.0.0
doc 9z8y7x6w5v 2026-12-05T12:00:00Z {
    mixed m1 2026-12-05T12:00:00Z {
        first_bad 1
        note_sub n1 {
            x bad_int
        }
        second_bad 2
    }
}
",
        )
        .expect("l1");
        let report = validate(&target, &registry);
        let sequence: Vec<(DiagnosticCode, usize)> = report
            .diagnostics
            .iter()
            .map(|diagnostic| (diagnostic.code, diagnostic.line))
            .collect();
        assert_eq!(
            sequence,
            vec![
                (DiagnosticCode::UnknownField, 4),
                (DiagnosticCode::InvalidFieldValue, 6),
                (DiagnosticCode::UnknownField, 8),
            ],
            "interleaved fields and sub-blocks must report diagnostics in exact declared order"
        );
    }

    #[test]
    fn deep_block_tree_validation_formats_and_truncates_addresses_accurately() {
        let ruleset = parse_nom_base_str(
            r"NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule e1 2026-12-05T12:00:00Z {
        directive doc
        blocks closed
        allow_block outer 1 1
    }
    block_rule b1 2026-12-05T12:00:00Z {
        directive outer
        applies_to doc
        sub_blocks closed
        sub_block mid 1 2
        field req_outer {
            name req_outer
            cardinality 1 1
            arg 1 {
                type int
            }
        }
    }
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive mid
        parent outer
        sub_blocks closed
        sub_block leaf 1 2
    }
    sub_block_rule s2 2026-12-05T12:00:00Z {
        directive leaf
        parent mid
        field val {
            name val
            cardinality 1 1
            arg 1 {
                type int
            }
        }
    }
}
",
        )
        .expect("ruleset parse");
        let registry = compile(&[RulesetInput {
            file_node: &ruleset,
            origin: RulesetOrigin::Core,
            verified_namespace: "core",
        }])
        .expect("compile");

        let target = parse_nom_base_str(
            r"NOM 1.0.0
doc 9z8y7x6w5v 2026-12-05T12:00:00Z {
    outer b1 2026-12-05T12:00:00Z {
        mid s1 {
            leaf s2 {
                val nope
            }
            forbidden_sub bad1 {
            }
            leaf s3 {
                val also_nope
            }
        }
    }
    outer b2 2026-12-05T12:00:00Z {
        req_outer 1
        mid s4 {
            leaf s5 {
                val 42
            }
        }
    }
}
",
        )
        .expect("target parse");

        let report = validate(&target, &registry);
        let observed: Vec<(&str, DiagnosticCode)> = report
            .diagnostics
            .iter()
            .map(|diagnostic| (diagnostic.address.as_str(), diagnostic.code))
            .collect();
        assert_eq!(
            observed,
            vec![
                ("9z8y7x6w5v:b1:s1:s2", DiagnosticCode::InvalidFieldValue),
                ("9z8y7x6w5v:b1:s1:bad1", DiagnosticCode::DisallowedSubBlock),
                ("9z8y7x6w5v:b1:s1:s3", DiagnosticCode::InvalidFieldValue),
                ("9z8y7x6w5v:b1", DiagnosticCode::MissingRequiredField),
                ("9z8y7x6w5v", DiagnosticCode::TooManyBlocks),
            ],
            "reusable address buffer must format deep paths and truncate cleanly across siblings and early exits"
        );
    }

    #[test]
    fn tracker_and_block_count_spills_beyond_inline_capacity_and_arity_bounds() {
        let mut field_defs = String::new();
        let mut allow_defs = String::new();
        let mut block_rules = String::new();
        let mut doc_fields = String::new();
        let mut doc_blocks = String::new();
        for index in 0..18 {
            let _ = write!(
                field_defs,
                "        field f{index} {{\n            name field_{index}\n            cardinality 1 1\n            arg 1 {{\n                type int\n            }}\n            arg 2 {{\n                type int\n                optional true\n            }}\n        }}\n"
            );
            let _ = writeln!(allow_defs, "        allow_block blk_{index} 1 1");
            let _ = write!(
                block_rules,
                "    block_rule br{index} 2026-12-05T12:00:00Z {{\n        directive blk_{index}\n        applies_to bigdoc\n    }}\n"
            );
            if index != 17 {
                let _ = writeln!(doc_fields, "    field_{index} {index}");
                let _ = write!(
                    doc_blocks,
                    "    blk_{index} id{index} 2026-12-05T12:00:00Z {{\n    }}\n"
                );
            }
        }
        let ruleset_source = format!(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {{\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule e1 2026-12-05T12:00:00Z {{\n        directive bigdoc\n        blocks closed\n{allow_defs}{field_defs}    }}\n{block_rules}}}\n"
        );
        let ruleset_ast = parse_nom_base_str(&ruleset_source).expect("large ruleset parse");
        let registry = compile(&[RulesetInput {
            file_node: &ruleset_ast,
            origin: RulesetOrigin::Core,
            verified_namespace: "core",
        }])
        .expect("large ruleset compile");

        let entity_rule = registry.entity_rule("bigdoc").expect("entity rule");
        let first_field = entity_rule.field_by_name("field_0").expect("field_0");
        assert_eq!(first_field.argument_arity_bounds(), (1, 2));

        let doc_source = format!(
            "NOM 1.0.0\nbigdoc 9z8y7x6w5v 2026-12-05T12:00:00Z {{\n{doc_fields}{doc_blocks}}}\n"
        );
        let doc_ast = parse_nom_base_str(&doc_source).expect("large doc parse");
        let report = validate(&doc_ast, &registry);
        let observed: Vec<(DiagnosticCode, Option<&str>)> = report
            .diagnostics
            .iter()
            .map(|diagnostic| (diagnostic.code, diagnostic.field_name.as_deref()))
            .collect();
        assert_eq!(
            observed,
            vec![
                (DiagnosticCode::MissingRequiredField, Some("field_17")),
                (DiagnosticCode::MissingRequiredBlock, None),
            ],
            "spilled field tracker and spilled child block counts must track indices >= 16"
        );
    }

    #[test]
    fn description_scalar_limit_checks_multibyte_utf8_at_exact_512_boundary() {
        let exact_multibyte = "\u{00E9}".repeat(MAX_DESCRIPTION_SCALARS);
        assert!(exact_multibyte.len() > MAX_DESCRIPTION_SCALARS);
        let valid_source = format!(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {{\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    description \"{exact_multibyte}\"\n}}\n"
        );
        let valid_ast = parse_nom_base_str(&valid_source).expect("valid description ast");
        assert!(check_ruleset(&valid_ast, Some((RulesetOrigin::Core, "core"))).is_ok());

        let over_multibyte = "\u{00E9}".repeat(MAX_DESCRIPTION_SCALARS + 1);
        let over_source = format!(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {{\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    description \"{over_multibyte}\"\n}}\n"
        );
        let over_ast = parse_nom_base_str(&over_source).expect("overlong description ast");
        let errors = check_ruleset(&over_ast, Some((RulesetOrigin::Core, "core")))
            .expect_err("513 scalars must exceed MAX_DESCRIPTION_SCALARS");
        assert_eq!(errors[0].code, CompileErrorCode::LimitExceeded);
    }
}
