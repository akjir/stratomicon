// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Single-ruleset `STRAT-RULESET 0.5.0` header and Top-Level Rule Block (`entity_rule`,
//! `block_rule`, `sub_block_rule`) meta-parser (`STRAT-RULESET-004`, `STRAT-RULESET-005`).

mod field_parsers;
mod header;
mod rule_blocks;
mod types;

use stratomicon_library::nom_base::model::FileNode;

use crate::arg_parser::ErrorSink;
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::meta_parser::header::parse_ruleset_header;
use crate::meta_parser::rule_blocks::parse_top_level_rule;
use crate::meta_parser::types::{ParsedRuleset, RulesetContext};
use crate::model::{RulesetOrigin, MAX_RULES_PER_RULESET, RULESET_SPEC_VERSION};
use crate::registry::CompiledRulesetMeta;

pub(crate) use crate::meta_parser::types::{ParsedRuleEntry, ParsedRuleKind, PendingSubBlockRule};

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
    if !entity.attributes.is_empty() {
        sink.push(CompileError::new(
            CompileErrorCode::InvalidMetaArgument,
            entity.location(),
            Some(entity.id.clone()),
            None,
            "Ruleset entity header attributes are not permitted.",
        ));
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
    let mut rules = Vec::with_capacity(entity.blocks.len().min(MAX_RULES_PER_RULESET));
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
        if !block.attributes.is_empty() {
            sink.push(CompileError::new(
                CompileErrorCode::InvalidMetaArgument,
                block.location(),
                Some(entity.id.clone()),
                Some(block.id.clone()),
                "Ruleset rule block header attributes are not permitted.",
            ));
            continue;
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
