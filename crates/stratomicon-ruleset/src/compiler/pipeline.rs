// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Multi-stage `STRAT-RULESET 0.5.0` compilation pipeline (`compile`) and isolated authoring
//! check entrypoint (`check_ruleset`; `STRAT-RULESET-011`, `STRAT-RULESET-012`).

use std::collections::BTreeSet;

use stratomicon_library::nom_base::model::FileNode;

use crate::arg_parser::ErrorSink;
use crate::compiler::conflicts::validate_conflicts_and_closed_parents;
use crate::compiler::rooting::finalize_sub_block_rooting;
use crate::diagnostics::{CompileError, CompileErrorCode};
use crate::meta_parser::parse_single_ruleset;
use crate::model::{
    RulesetOrigin, MAX_ACTIVE_RULESETS, MAX_DIAGNOSTICS_PER_FILE, MAX_RULES_PER_RULESET,
};
use crate::registry::CompiledRegistry;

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
    use std::fmt::Write as _;

    use stratomicon_library::nom_base::model::{
        ArgumentToken, BlockMember, BlockNode, EntityNode, FieldNode, NOM_BASE_VERSION,
    };
    use stratomicon_library::nom_base::parser::parse_nom_base_str;
    use stratomicon_library::NomUtcTimestamp;

    use crate::diagnostics::DiagnosticCode;
    use crate::model::{MAX_DESCRIPTION_SCALARS, MAX_ENUM_VALUES};
    use crate::validator::validate;

    use super::*;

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
            attributes: std::collections::BTreeMap::new(),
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
            attributes: std::collections::BTreeMap::new(),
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
                attributes: std::collections::BTreeMap::new(),
                blocks: vec![BlockNode {
                    attributes: std::collections::BTreeMap::new(),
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
                attributes: std::collections::BTreeMap::new(),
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

    #[test]
    fn ruleset_meta_parser_rejects_header_attributes_while_domain_validation_preserves_them() {
        let entity_attr_ruleset = parse_nom_base_str(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z fixed=all {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n}\n",
        )
        .expect("Layer 1 valid");
        let entity_errors =
            check_ruleset(&entity_attr_ruleset, Some((RulesetOrigin::Core, "core")))
                .expect_err("ruleset entity header attributes must be rejected");
        assert_eq!(entity_errors[0].code, CompileErrorCode::InvalidMetaArgument);

        let block_attr_ruleset = parse_nom_base_str(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule ent1 2026-12-05T12:00:00Z fixed=top {\n        directive document\n        blocks open\n    }\n}\n",
        )
        .expect("Layer 1 valid");
        let block_errors = check_ruleset(&block_attr_ruleset, Some((RulesetOrigin::Core, "core")))
            .expect_err("ruleset block header attributes must be rejected");
        assert_eq!(block_errors[0].code, CompileErrorCode::InvalidMetaArgument);

        let valid_ruleset = parse_nom_base_str(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule ent1 2026-12-05T12:00:00Z {\n        directive document\n        blocks open\n    }\n    block_rule blk1 2026-12-05T12:00:00Z {\n        directive text\n        applies_to document\n    }\n}\n",
        )
        .expect("valid ruleset");
        let registry = compile(&[RulesetInput {
            file_node: &valid_ruleset,
            origin: RulesetOrigin::Core,
            verified_namespace: "core",
        }])
        .expect("compile ruleset");
        let domain_doc = parse_nom_base_str(
            "NOM 1.0.0\ndocument 8jKaCdOkD2 2026-12-05T12:00:00Z fixed=all {\n    text b1 2026-12-05T12:00:00Z fixed=top acme::pin=1 {\n    }\n}\n",
        )
        .expect("valid domain doc with header attrs");
        let report = validate(&domain_doc, &registry);
        assert!(
            report.diagnostics.is_empty(),
            "domain Layer 2 validation must accept rule-blind header attributes losslessly: {:?}",
            report.diagnostics
        );
    }
}
