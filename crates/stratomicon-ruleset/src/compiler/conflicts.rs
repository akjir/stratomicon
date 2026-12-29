// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Stage 6 conflict rejection (`STRAT-RULESET-011` Invariant 3) and closed-parent protection
//! (`STRAT-RULESET-011` Invariant 4).

use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet};

use stratomicon_library::nom_base::model::SourceSpan;

use crate::arg_parser::ErrorSink;
use crate::compiler::rooting::{FinalizedRuleEntry, FinalizedRuleKind};
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::model::{BlockRefBound, BlocksMode, TargetSelector};
use crate::registry::{BlockRule, EntityRule, SubBlockRule};

/// Coverage table detecting overlapping `applies_to` targets for one `block_rule` directive.
#[derive(Default)]
struct BlockTargetCoverage<'a> {
    explicit: BTreeSet<&'a str>,
    has_wildcard: bool,
}

/// Allowed-child intersection tables for `O(N log N)` Stage 6 closed-parent protection checks.
#[derive(Default)]
struct ClosedParentIndex<'a> {
    global_allowed: BTreeMap<&'a str, BTreeSet<&'a str>>,
    private_allowed: BTreeMap<(&'a str, &'a str), BTreeSet<&'a str>>,
}

impl<'a> ClosedParentIndex<'a> {
    /// Indexes one closed parent rule into global and namespace-scoped allowed-child intersections.
    fn index_closed_parent(
        &mut self,
        namespace: &'a str,
        directive: &'a str,
        refs: &'a [BlockRefBound],
        allows: impl Fn(&str) -> bool,
    ) {
        intersect_closed_parent_allowed(&mut self.global_allowed, directive, refs, &allows);
        intersect_closed_parent_allowed(
            &mut self.private_allowed,
            (namespace, directive),
            refs,
            &allows,
        );
    }

    /// Returns true when any in-scope closed parent for `parent_directive` forbids `rule.directive()`.
    fn is_forbidden(&self, rule: &SubBlockRule, parent_directive: &str) -> bool {
        let allowed = if rule.is_plugin_private() {
            self.private_allowed
                .get(&(rule.namespace(), parent_directive))
        } else {
            self.global_allowed.get(parent_directive)
        };
        allowed.is_some_and(|set| !set.contains(rule.directive()))
    }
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
    let mut closed_parents = ClosedParentIndex::default();
    for (entry, &is_valid) in finalized.iter().zip(conflict_free.iter()) {
        if is_valid {
            index_accepted_parent_rule(&entry.rule, &mut entity_map, &mut closed_parents);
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
                check_closed_sub_block_parents(rule, entry.span, &closed_parents, sink);
            }
        }
    }
}

/// Rejects explicit `sub_block_rule` targets referencing a `sub_blocks closed` parent without `sub_block`.
fn check_closed_sub_block_parents(
    rule: &SubBlockRule,
    span: SourceSpan,
    closed_parents: &ClosedParentIndex<'_>,
    sink: &mut ErrorSink,
) {
    let TargetSelector::Explicit(parents) = rule.parents() else {
        return;
    };
    for parent_directive in parents {
        if closed_parents.is_forbidden(rule, parent_directive.as_str()) {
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

/// Indexes one conflict-free rule into Entity or closed-parent lookup tables for Invariant 4.
fn index_accepted_parent_rule<'a>(
    rule: &'a FinalizedRuleKind,
    entity_map: &mut BTreeMap<&'a str, &'a EntityRule>,
    closed_parents: &mut ClosedParentIndex<'a>,
) {
    match rule {
        FinalizedRuleKind::Block(block_rule) => {
            if block_rule.sub_blocks_mode() == BlocksMode::Closed {
                closed_parents.index_closed_parent(
                    block_rule.namespace(),
                    block_rule.directive(),
                    block_rule.sub_block_refs(),
                    |child| block_rule.allows_sub_block(child),
                );
            }
        }
        FinalizedRuleKind::Entity(entity_rule) => {
            entity_map.insert(entity_rule.directive(), entity_rule);
        }
        FinalizedRuleKind::SubBlock(sub_block_rule) => {
            if sub_block_rule.sub_blocks_mode() == BlocksMode::Closed {
                closed_parents.index_closed_parent(
                    sub_block_rule.namespace(),
                    sub_block_rule.directive(),
                    sub_block_rule.sub_block_refs(),
                    |child| sub_block_rule.allows_sub_block(child),
                );
            }
        }
    }
}

/// Inserts or intersects the allowed `sub_block` directive set for one closed parent key.
fn intersect_closed_parent_allowed<'a, K: Ord>(
    table: &mut BTreeMap<K, BTreeSet<&'a str>>,
    key: K,
    refs: &'a [BlockRefBound],
    allows: impl Fn(&str) -> bool,
) {
    match table.entry(key) {
        Entry::Vacant(slot) => {
            let allowed: BTreeSet<&'a str> =
                refs.iter().map(|entry| entry.directive.as_str()).collect();
            slot.insert(allowed);
        }
        Entry::Occupied(mut slot) => {
            slot.get_mut().retain(|directive| allows(directive));
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use stratomicon_library::nom_base::model::{
        ArgumentToken, BlockMember, BlockNode, EntityNode, FieldNode, FileNode, NOM_BASE_VERSION,
    };
    use stratomicon_library::nom_base::parser::parse_nom_base_str;
    use stratomicon_library::NomUtcTimestamp;

    use crate::compiler::{compile, RulesetInput};
    use crate::diagnostics::CompileErrorCode;
    use crate::model::{RulesetOrigin, MAX_ACTIVE_RULESETS, MAX_RULES_PER_RULESET};

    fn bare_field(name: &str, values: &[&str]) -> FieldNode {
        FieldNode {
            argument_spans: Vec::new(),
            arguments: values
                .iter()
                .map(|value| ArgumentToken::BareWord((*value).to_owned()))
                .collect(),
            name: name.to_owned(),
            span: None,
        }
    }

    fn build_shared_directive_inputs(half_rulesets: usize) -> Vec<(String, FileNode)> {
        let timestamp =
            NomUtcTimestamp::parse_strict("2026-12-05T12:00:00Z").expect("valid timestamp");
        let prefix = "a".repeat(26);
        let mut built = Vec::with_capacity(half_rulesets * 2);
        for ruleset_index in 0..half_rulesets {
            let namespace = format!("{prefix}-a{ruleset_index:03}");
            let mut blocks = Vec::with_capacity(MAX_RULES_PER_RULESET);
            for rule_index in 0..MAX_RULES_PER_RULESET {
                let parent_name = format!("{namespace}::r{rule_index}");
                blocks.push(BlockNode {
                    attributes: std::collections::BTreeMap::new(),
                    children: vec![
                        BlockMember::Field(bare_field("directive", &["shared"])),
                        BlockMember::Field(bare_field("parent", &[&parent_name])),
                    ],
                    directive: "sub_block_rule".to_owned(),
                    id: format!("r{rule_index}"),
                    modified: Some(timestamp),
                    span: None,
                });
            }
            built.push((
                namespace.clone(),
                FileNode {
                    deleted: Vec::new(),
                    entity: EntityNode {
                        attributes: std::collections::BTreeMap::new(),
                        blocks,
                        directive: "ruleset".to_owned(),
                        fields: vec![
                            bare_field("ruleset_spec", &["0.5.0"]),
                            bare_field("version", &["1.0.0"]),
                            bare_field("namespace", &[&namespace]),
                        ],
                        id: format!("A{ruleset_index:09}"),
                        modified: timestamp,
                        span: None,
                    },
                    nom_version: NOM_BASE_VERSION.to_owned(),
                },
            ));
        }
        for ruleset_index in 0..half_rulesets {
            let namespace = format!("{prefix}-b{ruleset_index:03}");
            let mut blocks = Vec::with_capacity(MAX_RULES_PER_RULESET);
            let root_parent = format!("{namespace}::root");
            blocks.push(BlockNode {
                attributes: std::collections::BTreeMap::new(),
                children: vec![
                    BlockMember::Field(bare_field("directive", &["shared"])),
                    BlockMember::Field(bare_field("parent", &[&root_parent])),
                    BlockMember::Field(bare_field("sub_blocks", &["open"])),
                ],
                directive: "sub_block_rule".to_owned(),
                id: "r0".to_owned(),
                modified: Some(timestamp),
                span: None,
            });
            for rule_index in 1..MAX_RULES_PER_RULESET {
                let child_name = format!("child_{rule_index}");
                blocks.push(BlockNode {
                    attributes: std::collections::BTreeMap::new(),
                    children: vec![
                        BlockMember::Field(bare_field("directive", &[&child_name])),
                        BlockMember::Field(bare_field("parent", &["shared"])),
                    ],
                    directive: "sub_block_rule".to_owned(),
                    id: format!("r{rule_index}"),
                    modified: Some(timestamp),
                    span: None,
                });
            }
            built.push((
                namespace.clone(),
                FileNode {
                    deleted: Vec::new(),
                    entity: EntityNode {
                        attributes: std::collections::BTreeMap::new(),
                        blocks,
                        directive: "ruleset".to_owned(),
                        fields: vec![
                            bare_field("ruleset_spec", &["0.5.0"]),
                            bare_field("version", &["1.0.0"]),
                            bare_field("namespace", &[&namespace]),
                        ],
                        id: format!("B{ruleset_index:09}"),
                        modified: timestamp,
                        span: None,
                    },
                    nom_version: NOM_BASE_VERSION.to_owned(),
                },
            ));
        }
        built
    }

    #[test]
    fn closed_parent_check_avoids_quadratic_blowup_across_shared_sub_block_directives() {
        let small_owned = build_shared_directive_inputs(MAX_ACTIVE_RULESETS / 8);
        let small_inputs: Vec<RulesetInput<'_>> = small_owned
            .iter()
            .map(|(namespace, file_node)| RulesetInput {
                file_node,
                origin: RulesetOrigin::External,
                verified_namespace: namespace.as_str(),
            })
            .collect();
        let small_start = Instant::now();
        let small_registry = compile(&small_inputs).expect("valid small input must compile");
        let small_elapsed = small_start.elapsed();
        assert_eq!(small_registry.rulesets().len(), MAX_ACTIVE_RULESETS / 4);

        let full_owned = build_shared_directive_inputs(MAX_ACTIVE_RULESETS / 2);
        let full_inputs: Vec<RulesetInput<'_>> = full_owned
            .iter()
            .map(|(namespace, file_node)| RulesetInput {
                file_node,
                origin: RulesetOrigin::External,
                verified_namespace: namespace.as_str(),
            })
            .collect();
        let full_start = Instant::now();
        let full_registry = compile(&full_inputs).expect("valid max-bounded input must compile");
        let full_elapsed = full_start.elapsed();
        assert_eq!(full_registry.rulesets().len(), MAX_ACTIVE_RULESETS);
        assert!(
            full_elapsed < small_elapsed.saturating_mul(8),
            "expected near-linear scaling for 4x ruleset input; small={small_elapsed:?}, full={full_elapsed:?}"
        );
    }

    #[test]
    fn closed_parent_intersection_enforces_all_in_scope_closed_parents_and_respects_open_or_other_ns(
    ) {
        let intersection_allowed = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    block_rule b1 2026-12-05T12:00:00Z {
        directive box
        applies_to doc_one
        sub_blocks closed
        sub_block alpha 0 1
        sub_block shared_child 0 1
    }
    block_rule b2 2026-12-05T12:00:00Z {
        directive box
        applies_to doc_two
        sub_blocks closed
        sub_block shared_child 0 1
        sub_block beta 0 1
    }
    block_rule b3 2026-12-05T12:00:00Z {
        directive box
        applies_to doc_three
        sub_blocks open
    }
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive shared_child
        parent box
    }
}
";
        let allowed_file = parse_nom_base_str(intersection_allowed).expect("valid L1");
        assert!(compile(&[RulesetInput {
            file_node: &allowed_file,
            origin: RulesetOrigin::Core,
            verified_namespace: "core",
        }])
        .is_ok());

        for forbidden_child in ["alpha", "beta", "unlisted"] {
            let rejected_source = format!(
                "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {{
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    block_rule b1 2026-12-05T12:00:00Z {{
        directive box
        applies_to doc_one
        sub_blocks closed
        sub_block alpha 0 1
        sub_block shared_child 0 1
    }}
    block_rule b2 2026-12-05T12:00:00Z {{
        directive box
        applies_to doc_two
        sub_blocks closed
        sub_block shared_child 0 1
        sub_block beta 0 1
    }}
    sub_block_rule s1 2026-12-05T12:00:00Z {{
        directive {forbidden_child}
        parent box
    }}
}}
"
            );
            let rejected_file = parse_nom_base_str(&rejected_source).expect("valid L1");
            let error = compile(&[RulesetInput {
                file_node: &rejected_file,
                origin: RulesetOrigin::Core,
                verified_namespace: "core",
            }])
            .expect_err("child outside closed-parent intersection must fail");
            assert_eq!(
                error.code,
                CompileErrorCode::ClosedParentExtensionForbidden,
                "expected ClosedParentExtensionForbidden for `{forbidden_child}`"
            );
        }

        let empty_closed_plus_non_empty = "\
NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    block_rule b1 2026-12-05T12:00:00Z {
        directive box
        applies_to doc_one
        sub_blocks closed
        sub_block alpha 0 1
    }
    block_rule b2 2026-12-05T12:00:00Z {
        directive box
        applies_to doc_two
        sub_blocks closed
    }
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive alpha
        parent box
    }
}
";
        let empty_closed_file = parse_nom_base_str(empty_closed_plus_non_empty).expect("valid L1");
        let empty_error = compile(&[RulesetInput {
            file_node: &empty_closed_file,
            origin: RulesetOrigin::Core,
            verified_namespace: "core",
        }])
        .expect_err("empty closed parent must forbid every child");
        assert_eq!(
            empty_error.code,
            CompileErrorCode::ClosedParentExtensionForbidden
        );

        let acme_closed = parse_nom_base_str(
            "\
NOM 1.0.0
ruleset 2a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace acme
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive shared
        parent acme::root
        sub_blocks closed
    }
}
",
        )
        .expect("valid L1");
        let beta_private_child = parse_nom_base_str(
            "\
NOM 1.0.0
ruleset 3a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace beta
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive shared
        parent beta::root
        sub_blocks open
    }
    sub_block_rule s2 2026-12-05T12:00:00Z {
        directive item
        parent shared
    }
}
",
        )
        .expect("valid L1");
        assert!(
            compile(&[
                RulesetInput {
                    file_node: &acme_closed,
                    origin: RulesetOrigin::External,
                    verified_namespace: "acme",
                },
                RulesetInput {
                    file_node: &beta_private_child,
                    origin: RulesetOrigin::External,
                    verified_namespace: "beta",
                },
            ])
            .is_ok(),
            "plugin-private sub_block_rule must ignore closed parents in other namespaces"
        );

        let beta_prefixed_child = parse_nom_base_str(
            "\
NOM 1.0.0
ruleset 4a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace beta
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive beta::item
        parent shared
    }
}
",
        )
        .expect("valid L1");
        let global_error = compile(&[
            RulesetInput {
                file_node: &acme_closed,
                origin: RulesetOrigin::External,
                verified_namespace: "acme",
            },
            RulesetInput {
                file_node: &beta_prefixed_child,
                origin: RulesetOrigin::External,
                verified_namespace: "beta",
            },
        ])
        .expect_err(
            "non-private prefixed sub_block_rule must fail against closed parent in any namespace",
        );
        assert_eq!(
            global_error.code,
            CompileErrorCode::ClosedParentExtensionForbidden
        );
    }
}
