// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic `STRAT-RULESET 0.5.0` compiler (`compile`) and isolated single-file authoring
//! checker (`check_ruleset`) enforcing `STRAT-RULESET-010`, `STRAT-RULESET-011`, and `STRAT-RULESET-012`.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use stratomicon_library::nom_base::model::{FileNode, SourceSpan};

use crate::ruleset::arg_parser::ErrorSink;
use crate::ruleset::diagnostics::{CompileError, CompileErrorCode};
use crate::ruleset::meta_parser::{
    parse_single_ruleset, ParsedRuleEntry, ParsedRuleKind, PendingSubBlockRule,
};
use crate::ruleset::model::{
    BlocksMode, RulesetOrigin, TargetSelector, MAX_ACTIVE_RULESETS, MAX_DIAGNOSTICS_PER_FILE,
};
use crate::ruleset::primitives::is_validly_prefixed_directive;
use crate::ruleset::registry::{BlockRule, CompiledRegistry, EntityRule, SubBlockRule};

/// Host-supplied active plugin ruleset input tuple (`STRAT-RULESET-003`).
#[derive(Clone, Copy, Debug)]
pub(crate) struct RulesetInput<'a> {
    /// Decoded Layer-1-valid `NOM Base 1.0.0` AST.
    pub(crate) file_node: &'a FileNode,
    /// Host-verified plugin origin (`Core` or `External`).
    pub(crate) origin: RulesetOrigin,
    /// Host-verified plugin namespace (`"core"` for `Core`, `<plugin_id>` for `External`).
    pub(crate) verified_namespace: &'a str,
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

/// Coverage table detecting overlapping `applies_to` targets for one `block_rule` directive.
#[derive(Default)]
struct BlockTargetCoverage<'a> {
    explicit: BTreeSet<&'a str>,
    has_wildcard: bool,
}

/// Coverage table detecting overlapping `(parent_owner_ns, parent_directive)` for one `sub_block_rule` directive.
#[derive(Default)]
struct SubBlockTargetCoverage<'a> {
    any_private_parents: BTreeSet<&'a str>,
    global_explicit: BTreeSet<&'a str>,
    global_wildcard: bool,
    private_explicit: BTreeMap<&'a str, BTreeSet<&'a str>>,
}

/// Parent rule summary used by Invariant 4 closed-parent protection checks.
struct ParentRuleSummary<'a> {
    allowed: ParentAllowedRef<'a>,
    is_closed: bool,
    namespace: &'a str,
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

/// Pending External `sub_block_rule` reference indexed for Stage 5 namespace-wide rooting BFS.
struct NamespaceSubBlockRef<'a> {
    directive: &'a str,
    global_index: usize,
    parents: &'a TargetSelector,
}

/// Compiles active verified plugin rulesets into an immutable [`CompiledRegistry`] (`STRAT-RULESET-011`).
///
/// # Errors
///
/// Returns the earliest deterministic [`CompileError`] and withholds registry publication on failure.
pub(crate) fn compile(inputs: &[RulesetInput<'_>]) -> Result<CompiledRegistry, CompileError> {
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
    sorted.sort_by(|left, right| {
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
    let mut all_parsed_rules = Vec::new();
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

/// Validates one `ruleset` [`FileNode`] in isolation without activating it (`STRAT-RULESET-011`).
///
/// # Errors
///
/// Returns up to `MAX_DIAGNOSTICS_PER_FILE` (`256`) Appendix A.1 [`CompileError`]s in deterministic order.
pub(crate) fn check_ruleset(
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
        let span = entry.span;
        match entry.rule {
            ParsedRuleKind::Entity(rule) => finalized.push(FinalizedRuleEntry {
                rule: FinalizedRuleKind::Entity(rule),
                span,
            }),
            ParsedRuleKind::Block(rule) => finalized.push(FinalizedRuleEntry {
                rule: FinalizedRuleKind::Block(rule),
                span,
            }),
            ParsedRuleKind::SubBlock(pending) => {
                if let Some(sub_rule) = finalize_one_sub_block(
                    pending,
                    global_index,
                    span,
                    enforce_external_rooting,
                    &rooted_set,
                    sink,
                ) {
                    finalized.push(FinalizedRuleEntry {
                        rule: FinalizedRuleKind::SubBlock(sub_rule),
                        span,
                    });
                }
            }
        }
    }
    finalized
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
        if !all_parents_allowed_for_private(parents, namespace, &declared_directives) {
            continue;
        }
        register_private_candidate(
            local_index,
            parents,
            namespace,
            &mut reverse_edges,
            &mut visited_local,
            &mut queue,
        );
    }

    let mut rooted_directives: BTreeSet<&str> = BTreeSet::new();
    while let Some(local_index) = queue.pop_front() {
        let item = &refs[local_index];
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

/// Verifies `STRAT-RULESET-010` condition 2: every parent is validly prefixed or a `sub_block_rule` in this namespace.
fn all_parents_allowed_for_private(
    parents: &[String],
    namespace: &str,
    declared_directives: &BTreeSet<&str>,
) -> bool {
    parents.iter().all(|parent| {
        is_validly_prefixed_directive(parent, namespace)
            || declared_directives.contains(parent.as_str())
    })
}

/// Seeds BFS queue or records reverse parent edges for an eligible plugin-private `sub_block_rule`.
fn register_private_candidate<'a>(
    local_index: usize,
    parents: &'a [String],
    namespace: &str,
    reverse_edges: &mut BTreeMap<&'a str, Vec<usize>>,
    visited_local: &mut [bool],
    queue: &mut VecDeque<usize>,
) {
    let has_prefixed_parent = parents
        .iter()
        .any(|parent| is_validly_prefixed_directive(parent, namespace));
    if has_prefixed_parent {
        visited_local[local_index] = true;
        queue.push_back(local_index);
        return;
    }
    for parent in parents {
        reverse_edges
            .entry(parent.as_str())
            .or_default()
            .push(local_index);
    }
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
        if !visited_local[dependent_index] {
            visited_local[dependent_index] = true;
            queue.push_back(dependent_index);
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

    for (index, entry) in finalized.iter().enumerate() {
        if sink.is_full() {
            break;
        }
        let ok = match &entry.rule {
            FinalizedRuleKind::Entity(rule) => {
                check_entity_conflict(rule, entry.span, &mut seen_entities, sink)
            }
            FinalizedRuleKind::Block(rule) => {
                check_block_conflict(rule, entry.span, &mut block_coverage, sink)
            }
            FinalizedRuleKind::SubBlock(rule) => {
                check_sub_block_conflict(rule, entry.span, &mut sub_coverage, sink)
            }
        };
        conflict_free[index] = ok;
    }

    // Invariant 4: closed-parent protection across accepted rules in declaration order.
    if !sink.is_full() {
        check_closed_parents(&finalized, &conflict_free, sink);
    }

    let mut entity_rules = Vec::new();
    let mut block_rules = Vec::new();
    let mut sub_block_rules = Vec::new();
    for (index, entry) in finalized.into_iter().enumerate() {
        if !conflict_free[index] {
            continue;
        }
        match entry.rule {
            FinalizedRuleKind::Entity(rule) => entity_rules.push(rule),
            FinalizedRuleKind::Block(rule) => block_rules.push(rule),
            FinalizedRuleKind::SubBlock(rule) => sub_block_rules.push(rule),
        }
    }
    (entity_rules, block_rules, sub_block_rules)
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

/// Checks overlapping `block_rule` `(directive, applies_to)` targets (`DuplicateBlockRule`).
fn check_block_conflict<'a>(
    rule: &'a BlockRule,
    span: SourceSpan,
    coverage_map: &mut BTreeMap<&'a str, BlockTargetCoverage<'a>>,
    sink: &mut ErrorSink,
) -> bool {
    let coverage = coverage_map.entry(rule.directive()).or_default();
    let overlaps = match rule.applies_to() {
        TargetSelector::Wildcard => coverage.has_wildcard || !coverage.explicit.is_empty(),
        TargetSelector::Explicit(targets) => {
            coverage.has_wildcard
                || targets
                    .iter()
                    .any(|target| coverage.explicit.contains(target.as_str()))
        }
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
        TargetSelector::Wildcard => coverage.has_wildcard = true,
        TargetSelector::Explicit(targets) => {
            for target in targets {
                coverage.explicit.insert(target.as_str());
            }
        }
    }
    true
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
        (false, TargetSelector::Wildcard) => {
            coverage.global_wildcard
                || !coverage.global_explicit.is_empty()
                || !coverage.any_private_parents.is_empty()
        }
        (false, TargetSelector::Explicit(parents)) => {
            coverage.global_wildcard
                || parents.iter().any(|parent| {
                    coverage.global_explicit.contains(parent.as_str())
                        || coverage.any_private_parents.contains(parent.as_str())
                })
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
        (false, TargetSelector::Wildcard) => coverage.global_wildcard = true,
        (false, TargetSelector::Explicit(parents)) => {
            for parent in parents {
                coverage.global_explicit.insert(parent.as_str());
            }
        }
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

/// Checks `STRAT-RULESET-011` Invariant 4 (closed-parent protection) across all accepted rules.
fn check_closed_parents(
    finalized: &[FinalizedRuleEntry],
    conflict_free: &[bool],
    sink: &mut ErrorSink,
) {
    let mut entity_map: BTreeMap<&str, &EntityRule> = BTreeMap::new();
    let mut parent_map: BTreeMap<&str, Vec<ParentRuleSummary<'_>>> = BTreeMap::new();
    for (index, entry) in finalized.iter().enumerate() {
        if !conflict_free[index] {
            continue;
        }
        match &entry.rule {
            FinalizedRuleKind::Entity(rule) => {
                entity_map.insert(rule.directive(), rule);
            }
            FinalizedRuleKind::Block(rule) => {
                parent_map
                    .entry(rule.directive())
                    .or_default()
                    .push(ParentRuleSummary {
                        allowed: ParentAllowedRef::Block(rule),
                        is_closed: rule.sub_blocks_mode() == BlocksMode::Closed,
                        namespace: rule.namespace(),
                    });
            }
            FinalizedRuleKind::SubBlock(rule) => {
                parent_map
                    .entry(rule.directive())
                    .or_default()
                    .push(ParentRuleSummary {
                        allowed: ParentAllowedRef::SubBlock(rule),
                        is_closed: rule.sub_blocks_mode() == BlocksMode::Closed,
                        namespace: rule.namespace(),
                    });
            }
        }
    }

    for (index, entry) in finalized.iter().enumerate() {
        if sink.is_full() {
            break;
        }
        if !conflict_free[index] {
            continue;
        }
        match &entry.rule {
            FinalizedRuleKind::Entity(_) => {}
            FinalizedRuleKind::Block(rule) => {
                check_closed_entity_targets(rule, entry.span, &entity_map, sink);
            }
            FinalizedRuleKind::SubBlock(rule) => {
                check_closed_sub_block_parents(rule, entry.span, &parent_map, sink);
            }
        }
    }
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

/// Returns true when any matching-scope closed parent rejects `rule.directive()`.
fn has_forbidden_closed_parent(rule: &SubBlockRule, summaries: &[ParentRuleSummary<'_>]) -> bool {
    summaries.iter().any(|parent| {
        let in_scope = !rule.is_plugin_private() || parent.namespace == rule.namespace();
        in_scope && parent.is_closed && !parent.allowed.allows_sub_block(rule.directive())
    })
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

#[cfg(test)]
mod tests {
    use stratomicon_library::nom_base::model::{
        ArgumentToken, BlockMember, BlockNode, EntityNode, FieldNode, NOM_BASE_VERSION,
    };
    use stratomicon_library::nom_base::parser::parse_nom_base_str;
    use stratomicon_library::NomUtcTimestamp;

    use super::*;
    use crate::ruleset::diagnostics::DiagnosticCode;
    use crate::ruleset::model::MAX_ENUM_VALUES;
    use crate::ruleset::validator::validate;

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
            .map(|idx| ArgumentToken::BareWord(format!("v{idx}")))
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
            .map(|diag| (diag.code, diag.line))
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
}
