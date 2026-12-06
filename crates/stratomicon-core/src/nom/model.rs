// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind universal `NOM Base 1.0.0` data contracts, link extraction, and `SQLite` summary types.

use std::collections::BTreeMap;

pub use stratomicon_library::nom_base::{
    ArgumentToken, BlockMember, BlockNode, DeletedBlockRecord, EntityNode, FieldNode, FileNode,
};
pub use stratomicon_library::NomUtcTimestamp;
use stratomicon_library::{is_valid_entity_id, parse_node_address};
use stratomicon_ruleset::{
    ArgSlotRule, BlockRule, BlocksMode, CompileError, CompiledRegistry, DiagnosticSeverity,
    EntityRule, FieldRule, PrimitiveType, SubBlockRule, ValidationReport, WildcardFieldRule,
};

use super::diagnostic::NomDiagnostic;
use super::inline::{extract_links, to_plain_text};

/// Incoming backlink pointing to a target entity from another entity's field or inline text.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BacklinkEntry {
    /// Optional explicit display label written in the source inline interlink.
    pub label: Option<String>,
    /// Distinguishes inline `[[...]]` links from ruleset-typed `entity_id`/`node_address` field references.
    pub link_kind: LinkKind,
    /// Optional colon-joined source block path where the link appeared (`None` for entity direct fields).
    pub source_block_path: Option<String>,
    /// Stable 10-character Base62 ID of the referencing entity.
    pub source_entity_id: String,
    /// Field name within the source entity or block.
    pub source_field: String,
    /// Relative `.nom` path of the referencing entity.
    pub source_relative_path: String,
    /// Display title derived from the referencing `.nom` filename stem.
    pub source_title_plain: String,
}

/// Parameters used to create a new Layer-1-valid `.nom` entity inside the open vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CreateEntityRequest {
    /// Optional initial Top-Level Blocks supplied by the caller or plugin.
    pub blocks: Vec<BlockNode>,
    /// Target root `<entity_directive>` (must satisfy `NOM-LEX-003` and not equal `"deleted"`).
    pub directive: String,
    /// Optional initial direct Entity Fields supplied by the caller or plugin.
    pub fields: Vec<FieldNode>,
    /// Optional explicit relative `.nom` path; defaults to `<sanitized_title>.nom` at vault root.
    pub relative_path: Option<String>,
    /// Requested display title used to derive the `.nom` filename stem when `relative_path` is omitted.
    pub title: String,
}

/// Complete loaded `.nom` entity paired with raw source, Layer 2 validation, links, and index stats.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EntityDetail {
    /// Incoming backlinks targeting this entity from across the vault.
    pub backlinks: Vec<BacklinkEntry>,
    /// Decoded canonical Layer 1 `NOM Base 1.0.0` AST.
    pub file: FileNode,
    /// Outgoing interlinks and field references emitted by this entity with live target resolution.
    pub outgoing_links: Vec<OutgoingLinkEntry>,
    /// Exact UTF-8 `.nom` source text on disk.
    pub raw_nom: String,
    /// Normalized relative `.nom` file path inside the active vault.
    pub relative_path: String,
    /// Isolated `check_ruleset` authoring errors when `file.entity.directive == "ruleset"`.
    pub ruleset_errors: Vec<CompileError>,
    /// Current aggregate `SQLite` index statistics for the open vault.
    pub stats: IndexStats,
    /// Display title derived from the `.nom` filename stem.
    pub title: String,
    /// Read-only Layer 2 `STRAT-RULESET 0.5.0` validation report against active plugin rulesets.
    pub validation: ValidationReport,
}

/// Extracted directed link emitted by an entity field or nested block field.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EntityLink {
    /// Optional explicit label from an inline `[[...|label]]` link.
    pub label: Option<String>,
    /// Link origin classification (`inline` or `field_ref`).
    pub link_kind: LinkKind,
    /// Optional colon-joined source block path (`None` for entity direct fields).
    pub source_block_path: Option<String>,
    /// Source `<field_name>` containing the link.
    pub source_field: String,
    /// Optional colon-joined target block path inside `target_entity_id`.
    pub target_block_path: Option<String>,
    /// Stable 10-character Base62 `<entity_id>` targeted by this link.
    pub target_entity_id: String,
}

/// Indexed entity metadata summary exposed across vault listings, search, and plugins.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EntitySummary {
    /// Number of Top-Level Blocks inside the entity.
    pub block_count: usize,
    /// Root `<entity_directive>` name (for example `document`, `template`, or `<plugin_id>_*`).
    pub directive: String,
    /// Direct Entity Fields stored on the root Entity node in declaration order.
    pub fields: Vec<FieldNode>,
    /// Immutable 10-character Base62 `<entity_id>`.
    pub id: String,
    /// Entity UTC revision timestamp (`NOM-TYPE-001`).
    pub modified: NomUtcTimestamp,
    /// Normalized relative `.nom` path inside the active vault.
    pub relative_path: String,
    /// Display title derived from the `.nom` filename stem.
    pub title_plain: String,
}

/// Aggregate rule-blind `SQLite` index statistics for the active vault.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct IndexStats {
    /// Total indexed block nodes (Top-Level Blocks and Nested Sub-Blocks) across the vault.
    pub block_count: usize,
    /// Total indexed links whose `target_entity_id` does not match any indexed entity.
    pub broken_link_count: usize,
    /// Total indexed Layer-1-valid `.nom` entities in the vault.
    pub entity_count: usize,
    /// Entity counts grouped deterministically by root `<entity_directive>`.
    pub entity_counts_by_directive: BTreeMap<String, usize>,
    /// Total indexed outgoing links (`Inline` and `FieldRef`) across the vault.
    pub link_count: usize,
}

/// Origin classification of an indexed link in `SQLite`.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum LinkKind {
    /// Bare-word field argument typed as `entity_id` or `node_address` in an active ruleset.
    FieldRef,
    /// Inline `[[<node_address>[|<label>]]]` interlink inside a `QuotedString` argument.
    Inline,
}

impl LinkKind {
    /// Returns the canonical lowercase `snake_case` wire and `SQLite` token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FieldRef => "field_ref",
            Self::Inline => "inline",
        }
    }

    /// Parses a stored `SQLite` `link_kind` column into [`LinkKind`].
    #[must_use]
    pub fn from_str_name(value: &str) -> Option<Self> {
        match value {
            "field_ref" => Some(Self::FieldRef),
            "inline" => Some(Self::Inline),
            _ => None,
        }
    }
}

/// Outgoing interlink or field reference emitted by an entity with live target resolution.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OutgoingLinkEntry {
    /// Optional explicit display label supplied in an inline interlink.
    pub label: Option<String>,
    /// Link origin classification (`inline` or `field_ref`).
    pub link_kind: LinkKind,
    /// Optional colon-joined source block path (`None` for entity direct fields).
    pub source_block_path: Option<String>,
    /// Source `<field_name>` containing the link.
    pub source_field: String,
    /// Optional colon-joined target block path inside `target_entity_id`.
    pub target_block_path: Option<String>,
    /// Target 10-character Base62 `<entity_id>`.
    pub target_entity_id: String,
    /// Resolved relative `.nom` path of the target entity when indexed.
    pub target_relative_path: Option<String>,
    /// Resolved filename-stem display title of the target entity when indexed.
    pub target_title_plain: Option<String>,
}

/// Outcome returned after saving raw `.nom` text directly to an existing vault `.nom` file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RawNomSaveResult {
    /// File was saved to disk with Layer 1 syntax or duplicate-ID errors and removed from `SQLite`.
    Invalid {
        /// Structured Layer 1 syntax or duplicate-ID diagnostic with UTF-16 highlight coordinates.
        diagnostic: Box<NomDiagnostic>,
        /// Exact raw `.nom` text written to disk.
        raw_nom: String,
        /// Normalized relative `.nom` file path inside the vault.
        relative_path: String,
        /// Aggregate `SQLite` index statistics reflecting the updated vault state.
        stats: Box<IndexStats>,
        /// Display title derived from the `.nom` filename stem.
        title: String,
    },
    /// File passed Layer 1 decoding and ID uniqueness, persisted to disk, and updated `SQLite`.
    Valid {
        /// Complete resolved `.nom` entity detail (including non-blocking Layer 2 diagnostics).
        detail: Box<EntityDetail>,
    },
}

/// Complete non-mutating validation snapshot for raw `.nom` source text.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RawNomValidation {
    /// Layer 1 syntax or duplicate-ID diagnostic when Layer 1 validation failed.
    pub diagnostic: Option<NomDiagnostic>,
    /// Isolated `check_ruleset` authoring errors when `entity.directive == "ruleset"`.
    pub ruleset_errors: Vec<CompileError>,
    /// True when Layer 1 decoding and vault entity-ID uniqueness succeeded.
    pub valid: bool,
    /// Read-only Layer 2 `STRAT-RULESET 0.5.0` validation report when Layer 1 succeeded.
    pub validation: Option<ValidationReport>,
}

/// Borrowed schema context active on a block node during tree traversal for `FieldRef` link extraction.
#[derive(Clone, Copy)]
enum ActiveRuleContext<'a> {
    Block(&'a BlockRule),
    Entity(&'a EntityRule),
    SubBlock(&'a SubBlockRule),
}

impl<'a> ActiveRuleContext<'a> {
    /// Resolves the active argument slot rule for `(field_name, arg_index)` if governed by a rule.
    fn arg_slot(self, field_name: &str, arg_index: usize) -> Option<&'a ArgSlotRule> {
        match self {
            Self::Entity(rule) => {
                resolve_slot(rule.field_by_name(field_name), rule.any_field(), arg_index)
            }
            Self::Block(rule) => {
                resolve_slot(rule.field_by_name(field_name), rule.any_field(), arg_index)
            }
            Self::SubBlock(rule) => {
                resolve_slot(rule.field_by_name(field_name), rule.any_field(), arg_index)
            }
        }
    }

    /// Resolves the active child [`SubBlockRule`] for `child_directive`, if governed by a rule.
    fn resolve_child_sub_block(
        self,
        registry: &'a CompiledRegistry,
        child_directive: &str,
    ) -> Option<&'a SubBlockRule> {
        match self {
            Self::Entity(_) => None,
            Self::Block(rule) => {
                let allow_wildcard = rule.sub_blocks_mode() == BlocksMode::Open;
                if !allow_wildcard && !rule.allows_sub_block(child_directive) {
                    return None;
                }
                registry.resolve_sub_block_rule(
                    rule.namespace(),
                    rule.directive(),
                    child_directive,
                    allow_wildcard,
                )
            }
            Self::SubBlock(rule) => {
                let allow_wildcard = rule.sub_blocks_mode() == BlocksMode::Open;
                if !allow_wildcard && !rule.allows_sub_block(child_directive) {
                    return None;
                }
                registry.resolve_sub_block_rule(
                    rule.namespace(),
                    rule.directive(),
                    child_directive,
                    allow_wildcard,
                )
            }
        }
    }
}

/// Projects direct fields of one [`BlockNode`] into searchable plain text without recursing into sub-blocks.
#[must_use]
pub(crate) fn extract_block_plain_text(block: &BlockNode) -> String {
    let mut parts: Vec<String> = Vec::new();
    for member in &block.children {
        if let BlockMember::Field(field) = member {
            collect_field_plain_text(field, &mut parts);
        }
    }
    parts.join(" ")
}

/// Extracts all bounded [`EntityLink`]s (`Inline` in every `QuotedString`, plus `FieldRef` in active
/// ruleset-typed `entity_id` / `node_address` `BareWord` slots) from `file`.
#[must_use]
pub(crate) fn extract_file_links(
    file: &FileNode,
    registry: &CompiledRegistry,
    max_links: usize,
) -> Vec<EntityLink> {
    let mut links = Vec::new();
    let entity_rule = registry.entity_rule(&file.entity.directive);
    let entity_context = entity_rule.map(ActiveRuleContext::Entity);

    for field in &file.entity.fields {
        extract_field_links(field, None, entity_context, max_links, &mut links);
        if links.len() >= max_links {
            return links;
        }
    }

    let allow_wildcard_blocks =
        entity_rule.is_none_or(|rule| rule.blocks_mode() == BlocksMode::Open);
    let mut stack: Vec<(String, &BlockNode, Option<ActiveRuleContext<'_>>)> = Vec::new();
    for top_block in file.entity.blocks.iter().rev() {
        let block_rule = resolve_top_block_rule(
            registry,
            entity_rule,
            &file.entity.directive,
            &top_block.directive,
            allow_wildcard_blocks,
        );
        stack.push((
            top_block.id.clone(),
            top_block,
            block_rule.map(ActiveRuleContext::Block),
        ));
    }

    while let Some((block_path, block, context)) = stack.pop() {
        if links.len() >= max_links {
            break;
        }
        process_block_member_links(
            &block_path,
            block,
            context,
            registry,
            max_links,
            &mut links,
            &mut stack,
        );
    }

    links
}

/// Formats a sanitized summary of the first blocking Layer 2 `Error` diagnostic for [`crate::CoreError::SchemaValidationFailed`].
#[must_use]
pub(crate) fn format_blocking_validation_detail(report: &ValidationReport) -> String {
    if let Some(first) = report
        .diagnostics
        .iter()
        .find(|diagnostic| diagnostic.severity == DiagnosticSeverity::Error)
    {
        if let Some(field) = &first.field_name {
            return format!(
                "{} at {} field `{}` (line {}): {}",
                first.code.as_str(),
                first.address,
                field,
                first.line,
                first.message
            );
        }
        return format!(
            "{} at {} (line {}): {}",
            first.code.as_str(),
            first.address,
            first.line,
            first.message
        );
    }
    "Validation report exceeded maximum diagnostics limit.".to_owned()
}

/// Appends plain-text fragments from one [`FieldNode`] into `parts`.
fn collect_field_plain_text(field: &FieldNode, parts: &mut Vec<String>) {
    for token in &field.arguments {
        let plain = match token {
            ArgumentToken::QuotedString(text) => to_plain_text(text),
            ArgumentToken::BareWord(raw) => raw.clone(),
        };
        let trimmed = plain.trim();
        if !trimmed.is_empty() {
            parts.push(trimmed.to_owned());
        }
    }
}

/// Extracts `Inline` and `FieldRef` links from a single [`FieldNode`] up to `max_links`.
fn extract_field_links(
    field: &FieldNode,
    source_block_path: Option<&str>,
    context: Option<ActiveRuleContext<'_>>,
    max_links: usize,
    output: &mut Vec<EntityLink>,
) {
    for (arg_index, token) in field.arguments.iter().enumerate() {
        if output.len() >= max_links {
            return;
        }
        match token {
            ArgumentToken::QuotedString(text) => {
                push_inline_links(text, source_block_path, &field.name, max_links, output);
            }
            ArgumentToken::BareWord(raw) => {
                let Some(slot) = context.and_then(|ctx| ctx.arg_slot(&field.name, arg_index))
                else {
                    continue;
                };
                push_field_ref_link(
                    raw,
                    slot.primitive_type(),
                    source_block_path,
                    &field.name,
                    output,
                );
            }
        }
    }
}

/// Processes fields and pushes child sub-blocks onto `stack` in reverse declaration order.
fn process_block_member_links<'a>(
    block_path: &str,
    block: &'a BlockNode,
    context: Option<ActiveRuleContext<'a>>,
    registry: &'a CompiledRegistry,
    max_links: usize,
    output: &mut Vec<EntityLink>,
    stack: &mut Vec<(String, &'a BlockNode, Option<ActiveRuleContext<'a>>)>,
) {
    let mut pending_children: Vec<(String, &'a BlockNode, Option<ActiveRuleContext<'a>>)> =
        Vec::new();
    for member in &block.children {
        match member {
            BlockMember::Field(field) => {
                extract_field_links(field, Some(block_path), context, max_links, output);
            }
            BlockMember::SubBlock(sub_block) => {
                let child_path = format!("{block_path}:{}", sub_block.id);
                let child_ctx = context
                    .and_then(|ctx| ctx.resolve_child_sub_block(registry, &sub_block.directive))
                    .map(ActiveRuleContext::SubBlock);
                pending_children.push((child_path, sub_block, child_ctx));
            }
        }
        if output.len() >= max_links {
            return;
        }
    }
    for entry in pending_children.into_iter().rev() {
        stack.push(entry);
    }
}

/// Appends one `FieldRef` link when `primitive_type` is `EntityId` or `NodeAddress` and `raw` is valid.
fn push_field_ref_link(
    raw: &str,
    primitive_type: PrimitiveType,
    source_block_path: Option<&str>,
    source_field: &str,
    output: &mut Vec<EntityLink>,
) {
    match primitive_type {
        PrimitiveType::EntityId if is_valid_entity_id(raw) => {
            output.push(EntityLink {
                label: None,
                link_kind: LinkKind::FieldRef,
                source_block_path: source_block_path.map(str::to_owned),
                source_field: source_field.to_owned(),
                target_block_path: None,
                target_entity_id: raw.to_owned(),
            });
        }
        PrimitiveType::NodeAddress => {
            if let Ok(segments) = parse_node_address(raw) {
                if let Some(&entity_id) = segments.first() {
                    let target_block_path = (segments.len() > 1).then(|| segments[1..].join(":"));
                    output.push(EntityLink {
                        label: None,
                        link_kind: LinkKind::FieldRef,
                        source_block_path: source_block_path.map(str::to_owned),
                        source_field: source_field.to_owned(),
                        target_block_path,
                        target_entity_id: entity_id.to_owned(),
                    });
                }
            }
        }
        _ => {}
    }
}

/// Appends `Inline` `[[<node_address>[|<label>]]]` links extracted from `text` up to `max_links`.
fn push_inline_links(
    text: &str,
    source_block_path: Option<&str>,
    source_field: &str,
    max_links: usize,
    output: &mut Vec<EntityLink>,
) {
    for link in extract_links(text) {
        if output.len() >= max_links {
            return;
        }
        output.push(EntityLink {
            label: link.label,
            link_kind: LinkKind::Inline,
            source_block_path: source_block_path.map(str::to_owned),
            source_field: source_field.to_owned(),
            target_block_path: link.target_block_path,
            target_entity_id: link.target_entity_id,
        });
    }
}

/// Resolves the positional or variadic [`ArgSlotRule`] from a named [`FieldRule`] or fallback [`WildcardFieldRule`].
fn resolve_slot<'a>(
    named: Option<&'a FieldRule>,
    wildcard: Option<&'a WildcardFieldRule>,
    arg_index: usize,
) -> Option<&'a ArgSlotRule> {
    if let Some(rule) = named {
        return rule.fixed_args().get(arg_index).or_else(|| rule.rest_arg());
    }
    let any = wildcard?;
    any.fixed_args().get(arg_index).or_else(|| any.rest_arg())
}

/// Resolves the active [`BlockRule`] for one Top-Level Block respecting closed entity allow-lists.
fn resolve_top_block_rule<'a>(
    registry: &'a CompiledRegistry,
    entity_rule: Option<&'a EntityRule>,
    entity_directive: &str,
    block_directive: &str,
    allow_wildcard: bool,
) -> Option<&'a BlockRule> {
    if !allow_wildcard && entity_rule.is_some_and(|rule| !rule.allows_block(block_directive)) {
        return None;
    }
    registry.resolve_block_rule(entity_directive, block_directive, allow_wildcard)
}

#[cfg(test)]
mod tests {
    use stratomicon_library::nom_base::parse_nom_base_str;
    use stratomicon_ruleset::{compile, RulesetInput, RulesetOrigin};

    use super::*;

    const ACME_LINK_RULESET: &str = r"NOM 1.0.0

ruleset 9aCmErS001 2026-12-06T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace acme

    entity_rule ent-board 2026-12-06T00:00:00Z {
        directive acme_board
        blocks open
        field owner_ref {
            name owner_ref
            cardinality 0 1
            arg 1 {
                type entity_id
            }
        }
    }

    block_rule blk-card 2026-12-06T00:00:00Z {
        directive acme_card
        applies_to acme_board
        sub_blocks open
        field related {
            name related
            cardinality 0 4
            arg 1 {
                type node_address
            }
        }
        field note {
            name note
            cardinality 0 1
            arg 1 {
                type string
            }
        }
    }

    sub_block_rule sub-detail 2026-12-06T00:00:00Z {
        directive detail
        parent acme_card
        field target {
            name target
            cardinality 0 1
            arg 1 {
                type node_address
            }
        }
    }
}
";

    #[test]
    fn extracts_inline_and_ruleset_typed_field_ref_links_across_entity_blocks_and_sub_blocks() {
        let ruleset_ast = parse_nom_base_str(ACME_LINK_RULESET).expect("ruleset must parse");
        let registry = compile(&[RulesetInput {
            file_node: &ruleset_ast,
            origin: RulesetOrigin::External,
            verified_namespace: "acme",
        }])
        .expect("ruleset must compile");

        let board_src = r#"NOM 1.0.0

acme_board 4bOaRd0001 2026-12-06T12:00:00Z {
    owner_ref 5cOrEdEs1g

    acme_card c1 2026-12-06T12:00:00Z {
        related 6tSkMv01aB:b2sTp1
        note "See [[4wElC0mE1a|Home]] for context."
        detail d1 {
            target 7tPlN0tE1a:tpl-body
        }
    }
}
"#;
        let board_ast = parse_nom_base_str(board_src).expect("board must parse");
        let links = extract_file_links(&board_ast, &registry, 64);

        assert_eq!(
            links,
            vec![
                EntityLink {
                    label: None,
                    link_kind: LinkKind::FieldRef,
                    source_block_path: None,
                    source_field: "owner_ref".to_owned(),
                    target_block_path: None,
                    target_entity_id: "5cOrEdEs1g".to_owned(),
                },
                EntityLink {
                    label: None,
                    link_kind: LinkKind::FieldRef,
                    source_block_path: Some("c1".to_owned()),
                    source_field: "related".to_owned(),
                    target_block_path: Some("b2sTp1".to_owned()),
                    target_entity_id: "6tSkMv01aB".to_owned(),
                },
                EntityLink {
                    label: Some("Home".to_owned()),
                    link_kind: LinkKind::Inline,
                    source_block_path: Some("c1".to_owned()),
                    source_field: "note".to_owned(),
                    target_block_path: None,
                    target_entity_id: "4wElC0mE1a".to_owned(),
                },
                EntityLink {
                    label: None,
                    link_kind: LinkKind::FieldRef,
                    source_block_path: Some("c1:d1".to_owned()),
                    source_field: "target".to_owned(),
                    target_block_path: Some("tpl-body".to_owned()),
                    target_entity_id: "7tPlN0tE1a".to_owned(),
                },
            ]
        );
    }
}
