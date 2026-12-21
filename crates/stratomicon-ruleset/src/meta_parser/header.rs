// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! `ruleset` root Entity header meta-parser (`ruleset_spec`, `version`, `namespace`, and
//! `description`; `STRAT-RULESET-004`, `STRAT-RULESET-010`).

use stratomicon_library::nom_base::model::{ArgumentToken, EntityNode, FieldNode};
use stratomicon_library::semver;

use crate::arg_parser::{
    extract_single_bare_word, parse_description_field, push_duplicate_field, push_missing_field,
    push_unknown_field, single_arg_or_field_span, ErrorSink,
};
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::meta_parser::types::{
    ParsedHeader, SEEN_HEADER_DESCRIPTION, SEEN_HEADER_NAMESPACE, SEEN_HEADER_RULESET_SPEC,
    SEEN_HEADER_VERSION,
};
use crate::model::{RulesetOrigin, RULESET_SPEC_VERSION};
use crate::primitives::is_valid_namespace;

/// Parses and validates direct header fields of `ruleset { ... }` (`STRAT-RULESET-004`).
pub(super) fn parse_ruleset_header(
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

    if !header.has_seen(SEEN_HEADER_RULESET_SPEC) {
        sink.push(CompileError::new(
            CompileErrorCode::UnsupportedRulesetSpec,
            entity.location(),
            Some(entity.id.clone()),
            None,
            "Ruleset is missing required ruleset_spec field.",
        ));
    }
    if !header.has_seen(SEEN_HEADER_VERSION) {
        push_missing_field(sink, entity.location(), entity.id.as_str(), None, "version");
    }
    if !header.has_seen(SEEN_HEADER_NAMESPACE) {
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
            if !header.mark_seen(SEEN_HEADER_RULESET_SPEC) {
                push_duplicate_field(sink, field, entity_id, None);
                return;
            }
            let is_supported = matches!(
                field.arguments.as_slice(),
                [ArgumentToken::BareWord(token)] if token == RULESET_SPEC_VERSION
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
            if !header.mark_seen(SEEN_HEADER_VERSION) {
                push_duplicate_field(sink, field, entity_id, None);
                return;
            }
            match extract_single_bare_word(field) {
                Some(raw) if semver::is_valid_semver(raw) => header.version = Some(raw.to_owned()),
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
            if !header.mark_seen(SEEN_HEADER_NAMESPACE) {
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
            if !header.mark_seen(SEEN_HEADER_DESCRIPTION) {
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
