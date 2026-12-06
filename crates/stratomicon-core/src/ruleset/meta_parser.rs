// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-ruleset `STRAT-RULESET 0.5.0` header and Top-Level Rule Block (`entity_rule`,
//! `block_rule`, `sub_block_rule`) meta-parser (`STRAT-RULESET-004`, `STRAT-RULESET-005`).

use std::collections::BTreeSet;

use stratomicon_library::nom_base::model::{
    ArgumentToken, BlockMember, BlockNode, EntityNode, FieldNode, FileNode, SourceSpan,
    MAX_ARGS_PER_STMT, MAX_BLOCKS_PER_FILE, MAX_STMTS_PER_BLOCK,
};

use crate::ruleset::arg_parser::{
    bare_arg, extract_single_bare_word, parse_description_field, parse_named_field_block,
    parse_wildcard_field_block, push_constraint_error, push_duplicate_field, push_meta_arg_error,
    push_missing_field, push_unknown_field, single_arg_or_field_span, ErrorSink,
};
use crate::ruleset::diagnostics::{CompileError, CompileErrorCode};
use crate::ruleset::model::{
    BlockRefBound, BlocksMode, FieldRule, RulesetOrigin, TargetSelector, UnknownMemberPolicy,
    WildcardFieldRule, MAX_FIELDS_PER_RULE, MAX_RULES_PER_RULESET, MAX_SUB_BLOCK_REFS_PER_RULE,
    RULESET_SPEC_VERSION,
};
use crate::ruleset::primitives::{
    is_reserved_directive, is_valid_lowercase_directive, is_valid_namespace, is_valid_semver,
    is_validly_prefixed_directive, parse_int,
};
use crate::ruleset::registry::{
    BlockRule, BlockRuleParts, CompiledRulesetMeta, EntityRule, EntityRuleParts, SubBlockRule,
    SubBlockRuleParts,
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

/// Shared context passed while scanning one `ruleset` file.
struct RulesetContext<'a> {
    entity_id: &'a str,
    namespace: Option<&'a str>,
    origin: Option<RulesetOrigin>,
}

/// Parsed direct header fields of a `ruleset` root Entity.
#[derive(Default)]
struct ParsedHeader {
    description: Option<String>,
    namespace: Option<String>,
    origin: Option<RulesetOrigin>,
    seen: BTreeSet<&'static str>,
    version: Option<String>,
}

/// Parsed common direct fields shared by `entity_rule`, `block_rule`, and `sub_block_rule`.
#[derive(Default)]
struct RuleCommonFields {
    description: Option<String>,
    directive: Option<String>,
    max_stmts: Option<usize>,
    seen: BTreeSet<&'static str>,
    unknown_fields: UnknownMemberPolicy,
}

/// Parsed child `field` / `any_field` container shared across all three rule kinds.
#[derive(Default)]
struct RuleFieldContainer {
    any_field: Option<WildcardFieldRule>,
    fields: Vec<FieldRule>,
    seen_any_field: bool,
    seen_field_names: BTreeSet<String>,
}

/// Shared sub-block containment fields (`sub_blocks`, `sub_block`, `unknown_sub_blocks`).
#[derive(Default)]
struct SubBlockContainerFields {
    seen_refs: BTreeSet<String>,
    sub_block_refs: Vec<BlockRefBound>,
    sub_blocks_mode: Option<BlocksMode>,
    unknown_sub_blocks: Option<(UnknownMemberPolicy, SourceSpan)>,
}

impl SubBlockContainerFields {
    /// Validates `unknown_sub_blocks` compatibility with effective `sub_blocks` mode.
    fn finish(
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

/// Entity-specific direct fields (`blocks`, `allow_block`, `unknown_blocks`, `max_blocks`).
#[derive(Default)]
struct EntityBlockFields {
    allow_blocks: Vec<BlockRefBound>,
    blocks_mode: Option<BlocksMode>,
    max_blocks: Option<usize>,
    seen_allow_blocks: BTreeSet<String>,
    unknown_blocks: Option<(UnknownMemberPolicy, SourceSpan)>,
}

/// Validates and parses one `ruleset` [`FileNode`] in deterministic file traversal order.
pub(crate) fn parse_single_ruleset(
    file_node: &FileNode,
    expected: Option<(RulesetOrigin, &str)>,
    sink: &mut ErrorSink,
) -> Option<ParsedRuleset> {
    let entity = &file_node.entity;
    if entity.directive != "ruleset" {
        sink.push(CompileError::new(
            CompileErrorCode::InvalidRulesetEntity,
            entity.location(),
            Some(entity.id.clone()),
            None,
            "Root entity directive must be ruleset.",
        ));
        return None;
    }

    let header = parse_ruleset_header(entity, expected, sink);
    if sink.is_full() {
        return None;
    }

    let context = RulesetContext {
        entity_id: entity.id.as_str(),
        namespace: header.namespace.as_deref(),
        origin: header.origin,
    };
    let mut rules = Vec::new();
    for (index, block) in entity.blocks.iter().enumerate() {
        if sink.is_full() {
            break;
        }
        if index >= MAX_RULES_PER_RULESET {
            sink.push(CompileError::new(
                CompileErrorCode::LimitExceeded,
                block.location(),
                Some(entity.id.clone()),
                Some(block.id.clone()),
                "Ruleset exceeds MAX_RULES_PER_RULESET (128).",
            ));
            break;
        }
        if let Some(entry) = parse_top_level_rule(block, &context, sink) {
            rules.push(entry);
        }
    }

    let effective_origin = header.origin;
    let effective_namespace = header.namespace.clone();
    let meta = match (header.origin, header.namespace, header.version) {
        (Some(origin), Some(namespace), Some(version)) => Some(CompiledRulesetMeta {
            description: header.description,
            entity_id: entity.id.clone(),
            namespace,
            origin,
            ruleset_spec: RULESET_SPEC_VERSION.to_owned(),
            version,
        }),
        _ => None,
    };

    Some(ParsedRuleset {
        effective_namespace,
        effective_origin,
        meta,
        rules,
    })
}

/// Parses and validates direct header fields of `ruleset { ... }` (`STRAT-RULESET-004`).
fn parse_ruleset_header(
    entity: &EntityNode,
    expected: Option<(RulesetOrigin, &str)>,
    sink: &mut ErrorSink,
) -> ParsedHeader {
    let mut header = ParsedHeader::default();
    for field in &entity.fields {
        if sink.is_full() {
            break;
        }
        parse_one_header_field(field, entity.id.as_str(), expected, &mut header, sink);
    }

    if !header.seen.contains("ruleset_spec") {
        sink.push(CompileError::new(
            CompileErrorCode::UnsupportedRulesetSpec,
            entity.location(),
            Some(entity.id.clone()),
            None,
            "Ruleset is missing required ruleset_spec field.",
        ));
    }
    if !header.seen.contains("version") {
        push_missing_field(sink, entity.location(), entity.id.as_str(), None, "version");
    }
    if !header.seen.contains("namespace") {
        sink.push(CompileError::new(
            CompileErrorCode::NamespaceMismatch,
            entity.location(),
            Some(entity.id.clone()),
            None,
            "Ruleset is missing required namespace field.",
        ));
    }
    header
}

/// Parses one direct header Field statement inside `ruleset { ... }`.
fn parse_one_header_field(
    field: &FieldNode,
    entity_id: &str,
    expected: Option<(RulesetOrigin, &str)>,
    header: &mut ParsedHeader,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "ruleset_spec" => {
            if !header.seen.insert("ruleset_spec") {
                push_duplicate_field(sink, field, entity_id, None);
                return;
            }
            let is_supported = field.arguments.len() == 1
                && matches!(
                    &field.arguments[0],
                    ArgumentToken::BareWord(token) if token == RULESET_SPEC_VERSION
                );
            if !is_supported {
                sink.push(CompileError::new(
                    CompileErrorCode::UnsupportedRulesetSpec,
                    single_arg_or_field_span(field),
                    Some(entity_id.to_owned()),
                    None,
                    "Ruleset field ruleset_spec must be bare word 0.5.0.",
                ));
            }
        }
        "version" => {
            if !header.seen.insert("version") {
                push_duplicate_field(sink, field, entity_id, None);
                return;
            }
            match extract_single_bare_word(field) {
                Some(raw) if is_valid_semver(raw) => header.version = Some(raw.to_owned()),
                _ => sink.push(CompileError::new(
                    CompileErrorCode::InvalidMetaArgument,
                    single_arg_or_field_span(field),
                    Some(entity_id.to_owned()),
                    None,
                    "Ruleset field version must be a valid bare SemVer 2.0.0 string.",
                )),
            }
        }
        "namespace" => {
            if !header.seen.insert("namespace") {
                push_duplicate_field(sink, field, entity_id, None);
                return;
            }
            if let Some((origin, namespace)) =
                validate_namespace_field(field, expected, entity_id, sink)
            {
                header.origin = Some(origin);
                header.namespace = Some(namespace);
            }
        }
        "description" => {
            if !header.seen.insert("description") {
                push_duplicate_field(sink, field, entity_id, None);
                return;
            }
            header.description = parse_description_field(field, entity_id, None, sink);
        }
        _ => push_unknown_field(sink, field, entity_id, None),
    }
}

/// Validates `namespace` field syntax, host `verified_namespace`, and `Core`/`External` binding.
fn validate_namespace_field(
    field: &FieldNode,
    expected: Option<(RulesetOrigin, &str)>,
    entity_id: &str,
    sink: &mut ErrorSink,
) -> Option<(RulesetOrigin, String)> {
    let Some(declared) = extract_single_bare_word(field) else {
        sink.push(CompileError::new(
            CompileErrorCode::NamespaceMismatch,
            single_arg_or_field_span(field),
            Some(entity_id.to_owned()),
            None,
            "Ruleset field namespace must be a single bare word.",
        ));
        return None;
    };
    if !is_valid_namespace(declared) {
        sink.push(CompileError::new(
            CompileErrorCode::NamespaceMismatch,
            field.argument_location(0),
            Some(entity_id.to_owned()),
            None,
            "Ruleset namespace must match [a-z][a-z0-9-]{0,31}.",
        ));
        return None;
    }

    if let Some((expected_origin, verified_namespace)) = expected {
        let valid_host = is_valid_namespace(verified_namespace)
            && ((expected_origin == RulesetOrigin::Core) == (verified_namespace == "core"));
        if !valid_host || declared != verified_namespace {
            sink.push(CompileError::new(
                CompileErrorCode::NamespaceMismatch,
                field.argument_location(0),
                Some(entity_id.to_owned()),
                None,
                "Ruleset namespace does not match host-verified origin and namespace.",
            ));
            return None;
        }
        Some((expected_origin, declared.to_owned()))
    } else {
        let inferred_origin = if declared == "core" {
            RulesetOrigin::Core
        } else {
            RulesetOrigin::External
        };
        Some((inferred_origin, declared.to_owned()))
    }
}

/// Dispatches one Top-Level Rule Block (`entity_rule`, `block_rule`, or `sub_block_rule`).
fn parse_top_level_rule(
    block: &BlockNode,
    context: &RulesetContext<'_>,
    sink: &mut ErrorSink,
) -> Option<ParsedRuleEntry> {
    let span = block.location();
    match block.directive.as_str() {
        "entity_rule" => parse_entity_rule(block, context, sink).map(|rule| ParsedRuleEntry {
            rule: ParsedRuleKind::Entity(rule),
            span,
        }),
        "block_rule" => parse_block_rule(block, context, sink).map(|rule| ParsedRuleEntry {
            rule: ParsedRuleKind::Block(rule),
            span,
        }),
        "sub_block_rule" => {
            parse_sub_block_rule(block, context, sink).map(|rule| ParsedRuleEntry {
                rule: ParsedRuleKind::SubBlock(rule),
                span,
            })
        }
        _ => {
            sink.push(CompileError::new(
                CompileErrorCode::UnknownMetaDirective,
                span,
                Some(context.entity_id.to_owned()),
                Some(block.id.clone()),
                format!("Unknown top-level rule directive `{}`.", block.directive),
            ));
            None
        }
    }
}

/// Parses and validates an `entity_rule` Top-Level Block (`STRAT-RULESET-005`).
fn parse_entity_rule(
    block: &BlockNode,
    context: &RulesetContext<'_>,
    sink: &mut ErrorSink,
) -> Option<EntityRule> {
    let rule_id = block.id.as_str();
    let mut common = RuleCommonFields::default();
    let mut container = RuleFieldContainer::default();
    let mut entity_fields = EntityBlockFields::default();

    for member in &block.children {
        if sink.is_full() {
            break;
        }
        match member {
            BlockMember::Field(field) => parse_entity_rule_field(
                field,
                context,
                rule_id,
                &mut common,
                &mut entity_fields,
                sink,
            ),
            BlockMember::SubBlock(sub) => {
                parse_rule_child_sub_block(sub, context.entity_id, rule_id, &mut container, sink);
            }
        }
    }

    if !common.seen.contains("directive") {
        push_missing_field(
            sink,
            block.location(),
            context.entity_id,
            Some(rule_id),
            "directive",
        );
    }
    if !common.seen.contains("blocks") {
        push_missing_field(
            sink,
            block.location(),
            context.entity_id,
            Some(rule_id),
            "blocks",
        );
    }
    if entity_fields.blocks_mode == Some(BlocksMode::Closed) {
        if let Some((_, policy_span)) = entity_fields.unknown_blocks {
            push_constraint_error(
                sink,
                policy_span,
                context.entity_id,
                rule_id,
                "Field unknown_blocks is forbidden when blocks is closed.",
            );
        }
    }

    let (Some(directive), Some(blocks_mode)) = (common.directive, entity_fields.blocks_mode) else {
        return None;
    };
    Some(EntityRule::from_parts(EntityRuleParts {
        allow_blocks: entity_fields.allow_blocks,
        any_field: container.any_field,
        blocks_mode,
        description: common.description,
        directive,
        fields: container.fields,
        max_blocks: entity_fields.max_blocks,
        max_stmts: common.max_stmts,
        namespace: context.namespace.unwrap_or_default().to_owned(),
        origin: context.origin.unwrap_or(RulesetOrigin::External),
        rule_id: rule_id.to_owned(),
        ruleset_id: context.entity_id.to_owned(),
        unknown_blocks: entity_fields
            .unknown_blocks
            .map_or(UnknownMemberPolicy::Preserve, |(policy, _)| policy),
        unknown_fields: common.unknown_fields,
    }))
}

/// Dispatches one direct Field statement inside an `entity_rule` block.
fn parse_entity_rule_field(
    field: &FieldNode,
    context: &RulesetContext<'_>,
    rule_id: &str,
    common: &mut RuleCommonFields,
    entity_fields: &mut EntityBlockFields,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "directive" | "description" | "unknown_fields" | "max_stmts" => {
            parse_common_rule_field(field, context, rule_id, true, common, sink);
        }
        "blocks" => {
            if !common.seen.insert("blocks") {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            entity_fields.blocks_mode =
                parse_blocks_mode_field(field, context.entity_id, rule_id, sink);
        }
        "allow_block" => parse_block_ref_field(
            field,
            context.entity_id,
            rule_id,
            &mut entity_fields.allow_blocks,
            &mut entity_fields.seen_allow_blocks,
            sink,
        ),
        "unknown_blocks" => {
            if !common.seen.insert("unknown_blocks") {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            if let Some(policy) =
                parse_unknown_policy_field(field, context.entity_id, rule_id, sink)
            {
                entity_fields.unknown_blocks = Some((policy, field.location()));
            }
        }
        "max_blocks" => {
            if !common.seen.insert("max_blocks") {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            entity_fields.max_blocks = parse_bounded_positive_int(
                field,
                MAX_BLOCKS_PER_FILE,
                "max_blocks",
                context.entity_id,
                rule_id,
                sink,
            );
        }
        _ => push_unknown_field(sink, field, context.entity_id, Some(rule_id)),
    }
}

/// Parses and validates a `block_rule` Top-Level Block (`STRAT-RULESET-005`).
fn parse_block_rule(
    block: &BlockNode,
    context: &RulesetContext<'_>,
    sink: &mut ErrorSink,
) -> Option<BlockRule> {
    let rule_id = block.id.as_str();
    let mut common = RuleCommonFields::default();
    let mut container = RuleFieldContainer::default();
    let mut sub_container = SubBlockContainerFields::default();
    let mut applies_to: Option<TargetSelector> = None;

    for member in &block.children {
        if sink.is_full() {
            break;
        }
        match member {
            BlockMember::Field(field) => match field.name.as_str() {
                "directive" | "description" | "unknown_fields" | "max_stmts" => {
                    parse_common_rule_field(field, context, rule_id, true, &mut common, sink);
                }
                "applies_to" => {
                    if !common.seen.insert("applies_to") {
                        push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                        continue;
                    }
                    applies_to =
                        parse_target_selector_field(field, context.entity_id, rule_id, sink);
                }
                "sub_blocks" | "sub_block" | "unknown_sub_blocks" => {
                    parse_sub_block_container_field(
                        field,
                        context.entity_id,
                        rule_id,
                        &mut common.seen,
                        &mut sub_container,
                        sink,
                    );
                }
                _ => push_unknown_field(sink, field, context.entity_id, Some(rule_id)),
            },
            BlockMember::SubBlock(sub) => {
                parse_rule_child_sub_block(sub, context.entity_id, rule_id, &mut container, sink);
            }
        }
    }

    if !common.seen.contains("directive") {
        push_missing_field(
            sink,
            block.location(),
            context.entity_id,
            Some(rule_id),
            "directive",
        );
    }
    if !common.seen.contains("applies_to") {
        push_missing_field(
            sink,
            block.location(),
            context.entity_id,
            Some(rule_id),
            "applies_to",
        );
    }
    let (sub_blocks_mode, sub_block_refs, unknown_sub_blocks) =
        sub_container.finish(context.entity_id, rule_id, sink);

    let (Some(directive), Some(applies_to)) = (common.directive, applies_to) else {
        return None;
    };
    Some(BlockRule::from_parts(BlockRuleParts {
        any_field: container.any_field,
        applies_to,
        description: common.description,
        directive,
        fields: container.fields,
        max_stmts: common.max_stmts,
        namespace: context.namespace.unwrap_or_default().to_owned(),
        origin: context.origin.unwrap_or(RulesetOrigin::External),
        rule_id: rule_id.to_owned(),
        ruleset_id: context.entity_id.to_owned(),
        sub_block_refs,
        sub_blocks_mode,
        unknown_fields: common.unknown_fields,
        unknown_sub_blocks,
    }))
}

/// Parses and validates a `sub_block_rule` Top-Level Block (`STRAT-RULESET-005`).
fn parse_sub_block_rule(
    block: &BlockNode,
    context: &RulesetContext<'_>,
    sink: &mut ErrorSink,
) -> Option<PendingSubBlockRule> {
    let rule_id = block.id.as_str();
    let mut common = RuleCommonFields::default();
    let mut container = RuleFieldContainer::default();
    let mut sub_container = SubBlockContainerFields::default();
    let mut parents: Option<TargetSelector> = None;

    for member in &block.children {
        if sink.is_full() {
            break;
        }
        match member {
            BlockMember::Field(field) => match field.name.as_str() {
                "directive" | "description" | "unknown_fields" | "max_stmts" => {
                    parse_common_rule_field(field, context, rule_id, false, &mut common, sink);
                }
                "parent" => {
                    if !common.seen.insert("parent") {
                        push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                        continue;
                    }
                    parents = parse_target_selector_field(field, context.entity_id, rule_id, sink);
                }
                "sub_blocks" | "sub_block" | "unknown_sub_blocks" => {
                    parse_sub_block_container_field(
                        field,
                        context.entity_id,
                        rule_id,
                        &mut common.seen,
                        &mut sub_container,
                        sink,
                    );
                }
                _ => push_unknown_field(sink, field, context.entity_id, Some(rule_id)),
            },
            BlockMember::SubBlock(sub) => {
                parse_rule_child_sub_block(sub, context.entity_id, rule_id, &mut container, sink);
            }
        }
    }

    if !common.seen.contains("directive") {
        push_missing_field(
            sink,
            block.location(),
            context.entity_id,
            Some(rule_id),
            "directive",
        );
    }
    if !common.seen.contains("parent") {
        push_missing_field(
            sink,
            block.location(),
            context.entity_id,
            Some(rule_id),
            "parent",
        );
    }
    let (sub_blocks_mode, sub_block_refs, unknown_sub_blocks) =
        sub_container.finish(context.entity_id, rule_id, sink);

    let (Some(directive), Some(parents)) = (common.directive, parents) else {
        return None;
    };
    Some(PendingSubBlockRule {
        parts: SubBlockRuleParts {
            any_field: container.any_field,
            description: common.description,
            directive,
            fields: container.fields,
            is_plugin_private: false,
            max_stmts: common.max_stmts,
            namespace: context.namespace.unwrap_or_default().to_owned(),
            origin: context.origin.unwrap_or(RulesetOrigin::External),
            parents,
            rule_id: rule_id.to_owned(),
            ruleset_id: context.entity_id.to_owned(),
            sub_block_refs,
            sub_blocks_mode,
            unknown_fields: common.unknown_fields,
            unknown_sub_blocks,
        },
    })
}

/// Parses one `sub_blocks`, `sub_block`, or `unknown_sub_blocks` field on a block or sub-block rule.
fn parse_sub_block_container_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    seen: &mut BTreeSet<&'static str>,
    sub_container: &mut SubBlockContainerFields,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "sub_blocks" => {
            if !seen.insert("sub_blocks") {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            sub_container.sub_blocks_mode =
                parse_blocks_mode_field(field, entity_id, rule_id, sink);
        }
        "sub_block" => parse_block_ref_field(
            field,
            entity_id,
            rule_id,
            &mut sub_container.sub_block_refs,
            &mut sub_container.seen_refs,
            sink,
        ),
        "unknown_sub_blocks" => {
            if !seen.insert("unknown_sub_blocks") {
                push_duplicate_field(sink, field, entity_id, Some(rule_id));
                return;
            }
            if let Some(policy) = parse_unknown_policy_field(field, entity_id, rule_id, sink) {
                sub_container.unknown_sub_blocks = Some((policy, field.location()));
            }
        }
        _ => {}
    }
}

/// Parses one common direct field (`directive`, `description`, `unknown_fields`, or `max_stmts`).
fn parse_common_rule_field(
    field: &FieldNode,
    context: &RulesetContext<'_>,
    rule_id: &str,
    enforce_external_prefix: bool,
    common: &mut RuleCommonFields,
    sink: &mut ErrorSink,
) {
    match field.name.as_str() {
        "directive" => {
            if !common.seen.insert("directive") {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            let Some(raw) = extract_single_bare_word(field) else {
                push_meta_arg_error(
                    sink,
                    single_arg_or_field_span(field),
                    context.entity_id,
                    rule_id,
                    "Rule field directive must be a single bare word.",
                );
                return;
            };
            if is_reserved_directive(raw) {
                sink.push(CompileError::new(
                    CompileErrorCode::ReservedDirective,
                    field.argument_location(0),
                    Some(context.entity_id.to_owned()),
                    Some(rule_id.to_owned()),
                    format!("Directive `{raw}` is reserved."),
                ));
                return;
            }
            if !is_valid_lowercase_directive(raw) {
                push_meta_arg_error(
                    sink,
                    field.argument_location(0),
                    context.entity_id,
                    rule_id,
                    "Target directive must match [a-z][a-z0-9_-]{0,63}.",
                );
                return;
            }
            if enforce_external_prefix && context.origin == Some(RulesetOrigin::External) {
                if let Some(namespace) = context.namespace {
                    if !is_validly_prefixed_directive(raw, namespace) {
                        sink.push(CompileError::new(
                            CompileErrorCode::InvalidDirectiveNamespace,
                            field.argument_location(0),
                            Some(context.entity_id.to_owned()),
                            Some(rule_id.to_owned()),
                            format!("External directive `{raw}` must start with `{namespace}_`."),
                        ));
                        return;
                    }
                }
            }
            common.directive = Some(raw.to_owned());
        }
        "description" => {
            if !common.seen.insert("description") {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            common.description =
                parse_description_field(field, context.entity_id, Some(rule_id), sink);
        }
        "unknown_fields" => {
            if !common.seen.insert("unknown_fields") {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            if let Some(policy) =
                parse_unknown_policy_field(field, context.entity_id, rule_id, sink)
            {
                common.unknown_fields = policy;
            }
        }
        "max_stmts" => {
            if !common.seen.insert("max_stmts") {
                push_duplicate_field(sink, field, context.entity_id, Some(rule_id));
                return;
            }
            common.max_stmts = parse_bounded_positive_int(
                field,
                MAX_STMTS_PER_BLOCK,
                "max_stmts",
                context.entity_id,
                rule_id,
                sink,
            );
        }
        _ => {}
    }
}

/// Parses one child Sub-Block (`field` or `any_field`) inside a Top-Level Rule Block.
fn parse_rule_child_sub_block(
    sub: &BlockNode,
    entity_id: &str,
    rule_id: &str,
    container: &mut RuleFieldContainer,
    sink: &mut ErrorSink,
) {
    match sub.directive.as_str() {
        "field" => {
            if container.fields.len() >= MAX_FIELDS_PER_RULE {
                sink.push(CompileError::new(
                    CompileErrorCode::LimitExceeded,
                    sub.location(),
                    Some(entity_id.to_owned()),
                    Some(rule_id.to_owned()),
                    "Rule exceeds MAX_FIELDS_PER_RULE (128).",
                ));
                return;
            }
            if let Some(field_rule) = parse_named_field_block(
                sub,
                entity_id,
                rule_id,
                &mut container.seen_field_names,
                sink,
            ) {
                container.fields.push(field_rule);
            }
        }
        "any_field" => {
            if container.seen_any_field {
                sink.push(CompileError::new(
                    CompileErrorCode::DuplicateWildcardField,
                    sub.location(),
                    Some(entity_id.to_owned()),
                    Some(rule_id.to_owned()),
                    "Rule may declare at most one any_field block.",
                ));
                return;
            }
            container.seen_any_field = true;
            container.any_field = parse_wildcard_field_block(sub, entity_id, rule_id, sink);
        }
        _ => sink.push(CompileError::new(
            CompileErrorCode::UnknownMetaDirective,
            sub.location(),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Unknown rule sub-block directive `{}`.", sub.directive),
        )),
    }
}

/// Parses `allow_block <dir> <min> <max>` or `sub_block <dir> <min> <max>`.
fn parse_block_ref_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    refs: &mut Vec<BlockRefBound>,
    seen: &mut BTreeSet<String>,
    sink: &mut ErrorSink,
) {
    if refs.len() >= MAX_SUB_BLOCK_REFS_PER_RULE {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.location(),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            "Rule exceeds MAX_SUB_BLOCK_REFS_PER_RULE (64).",
        ));
        return;
    }
    if field.arguments.len() != 3 {
        push_meta_arg_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Block reference requires <directive> <min> <max>.",
        );
        return;
    }
    let Some(directive) =
        bare_arg(&field.arguments[0]).filter(|raw| is_valid_lowercase_directive(raw))
    else {
        push_meta_arg_error(
            sink,
            field.argument_location(0),
            entity_id,
            rule_id,
            "Block reference directive must match [a-z][a-z0-9_-]{0,63}.",
        );
        return;
    };
    let (Some(min_val), Some(max_val)) = (
        bare_arg(&field.arguments[1]).and_then(parse_int),
        bare_arg(&field.arguments[2]).and_then(parse_int),
    ) else {
        push_meta_arg_error(
            sink,
            field.argument_location(1),
            entity_id,
            rule_id,
            "Block reference cardinality bounds must be valid bare integers.",
        );
        return;
    };
    if max_val > i64::try_from(MAX_STMTS_PER_BLOCK).unwrap_or(2_048) {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.argument_location(2),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            "Block reference maximum exceeds MAX_STMTS_PER_BLOCK (2048).",
        ));
        return;
    }
    if min_val < 0 || max_val < 1 || min_val > max_val {
        push_constraint_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Block reference bounds must satisfy 0 <= min <= max and max >= 1.",
        );
        return;
    }
    if !seen.insert(directive.to_owned()) {
        sink.push(CompileError::new(
            CompileErrorCode::DuplicateBlockRef,
            field.argument_location(0),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Duplicate block reference `{directive}`."),
        ));
        return;
    }
    if let (Ok(min), Ok(max)) = (usize::try_from(min_val), usize::try_from(max_val)) {
        refs.push(BlockRefBound {
            directive: directive.to_owned(),
            max,
            min,
        });
    }
}

/// Parses `blocks` or `sub_blocks` (`open` | `closed`).
fn parse_blocks_mode_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<BlocksMode> {
    match extract_single_bare_word(field) {
        Some("open") => Some(BlocksMode::Open),
        Some("closed") => Some(BlocksMode::Closed),
        _ => {
            push_meta_arg_error(
                sink,
                single_arg_or_field_span(field),
                entity_id,
                rule_id,
                "Expected bare word open or closed.",
            );
            None
        }
    }
}

/// Parses a single positive integer bound (`max_stmts` or `max_blocks`).
fn parse_bounded_positive_int(
    field: &FieldNode,
    ceiling: usize,
    label: &str,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<usize> {
    let Some(value) = extract_single_bare_word(field).and_then(parse_int) else {
        push_meta_arg_error(
            sink,
            single_arg_or_field_span(field),
            entity_id,
            rule_id,
            &format!("Field {label} must be a single bare integer."),
        );
        return None;
    };
    if value > i64::try_from(ceiling).unwrap_or(i64::MAX) {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.argument_location(0),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            format!("Field {label} exceeds base ceiling ({ceiling})."),
        ));
        return None;
    }
    if value < 1 {
        push_constraint_error(
            sink,
            field.argument_location(0),
            entity_id,
            rule_id,
            &format!("Field {label} must be >= 1."),
        );
        return None;
    }
    usize::try_from(value).ok()
}

/// Parses `applies_to` or `parent` (`*` or `1..=64` unique lowercase directives).
fn parse_target_selector_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<TargetSelector> {
    if field.arguments.len() > MAX_ARGS_PER_STMT {
        sink.push(CompileError::new(
            CompileErrorCode::LimitExceeded,
            field.location(),
            Some(entity_id.to_owned()),
            Some(rule_id.to_owned()),
            "Target list exceeds MAX_ARGS_PER_STMT (64).",
        ));
        return None;
    }
    if field.arguments.is_empty() {
        push_meta_arg_error(
            sink,
            field.location(),
            entity_id,
            rule_id,
            "Target selector requires at least one bare directive or *.",
        );
        return None;
    }

    let mut seen = BTreeSet::new();
    let mut has_wildcard = false;
    let mut targets = Vec::with_capacity(field.arguments.len());
    for (index, token) in field.arguments.iter().enumerate() {
        let Some(raw) = bare_arg(token) else {
            push_meta_arg_error(
                sink,
                field.argument_location(index),
                entity_id,
                rule_id,
                "Target selector entries must be unquoted bare words.",
            );
            return None;
        };
        if raw == "*" {
            has_wildcard = true;
            continue;
        }
        if !is_valid_lowercase_directive(raw) {
            push_meta_arg_error(
                sink,
                field.argument_location(index),
                entity_id,
                rule_id,
                "Target directive must be * or match [a-z][a-z0-9_-]{0,63}.",
            );
            return None;
        }
        if !seen.insert(raw) {
            push_constraint_error(
                sink,
                field.argument_location(index),
                entity_id,
                rule_id,
                &format!("Duplicate target directive `{raw}`."),
            );
            return None;
        }
        targets.push(raw.to_owned());
    }

    if has_wildcard {
        if field.arguments.len() > 1 {
            push_constraint_error(
                sink,
                field.location(),
                entity_id,
                rule_id,
                "Wildcard * must not be combined or duplicated in target lists.",
            );
            return None;
        }
        return Some(TargetSelector::Wildcard);
    }
    Some(TargetSelector::Explicit(targets))
}

/// Parses `unknown_fields`, `unknown_blocks`, or `unknown_sub_blocks` (`preserve` | `warn` | `reject`).
fn parse_unknown_policy_field(
    field: &FieldNode,
    entity_id: &str,
    rule_id: &str,
    sink: &mut ErrorSink,
) -> Option<UnknownMemberPolicy> {
    match extract_single_bare_word(field) {
        Some("preserve") => Some(UnknownMemberPolicy::Preserve),
        Some("warn") => Some(UnknownMemberPolicy::Warn),
        Some("reject") => Some(UnknownMemberPolicy::Reject),
        _ => {
            push_meta_arg_error(
                sink,
                single_arg_or_field_span(field),
                entity_id,
                rule_id,
                "Unknown-member policy must be preserve, warn, or reject.",
            );
            None
        }
    }
}
