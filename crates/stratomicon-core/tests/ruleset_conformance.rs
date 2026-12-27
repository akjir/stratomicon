// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Exhaustive `STRAT-RULESET 0.5.0` conformance tests covering Appendix B examples,
//! `STRAT-CONFIG 0.8.0` Appendix B.4 rulesets, all 22 compile error codes, all 21 validation
//! diagnostic codes, resource bounds, plugin-private isolation, and Schema Introspection.

#![forbid(unsafe_code)]

use std::fmt::Write as _;

use stratomicon_core::{
    ArgSlotKind, BlocksMode, CompileErrorCode, CoreApi, DefaultValue, DiagnosticCode,
    DiagnosticSeverity, EntityValidationStatus, FloatRange, IntRange, LengthRange, RulesetOrigin,
    RuntimeMode, TargetSelector, UnknownMemberPolicy, MAX_ACTIVE_RULESETS, MAX_DESCRIPTION_SCALARS,
    MAX_DIAGNOSTICS_PER_FILE, MAX_FIELDS_PER_RULE, MAX_RULES_PER_RULESET,
    MAX_SUB_BLOCK_REFS_PER_RULE, MAX_URL_BYTES,
};

const APPENDIX_B1_CORE_RULESET: &str = r#"NOM 1.0.0

ruleset 9kLmNpQrSt 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    description "Domain-neutral core ruleset demonstrating entity, field, and block patterns."

    entity_rule ent-record 2026-12-05T12:00:00Z {
        directive record
        description "Open container entity accepting registered top-level blocks."
        blocks open
        unknown_blocks preserve
        unknown_fields warn
        max_blocks 512
        field schema-ver {
            name version
            cardinality 0 1
            arg 1 {
                type semver
                default 1.0.0
            }
        }
        field category {
            name category
            cardinality 0 1
            arg 1 {
                type enum
                values primary archive
                default primary
            }
        }
        field source {
            name source
            cardinality 0 1
            arg 1 {
                type entity_id
            }
        }
        field labels {
            name labels
            cardinality 0 1
            arg rest {
                type string
                min_args 1
                max_args 64
                length 1 64
            }
        }
    }

    block_rule blk-section 2026-12-05T12:00:00Z {
        directive section
        applies_to record
        unknown_fields preserve
        field rank {
            name rank
            cardinality 1 1
            arg 1 {
                type int
                range 1 6
                default 1
            }
        }
        field title {
            name title
            cardinality 1 1
            arg 1 {
                type string
            }
        }
        field active {
            name active
            cardinality 0 1
            arg 1 {
                type bool
                default true
            }
        }
    }

    block_rule blk-attributes 2026-12-05T12:00:00Z {
        directive attributes
        applies_to record
        max_stmts 256
        any_field entry {
            cardinality 0 256
            unique_keys true
            arg 1 {
                type string
            }
        }
    }

    block_rule blk-entries 2026-12-05T12:00:00Z {
        directive entries
        applies_to record
        max_stmts 256
        unknown_fields preserve
        field item {
            name item
            cardinality 0 256
            arg 1 {
                type bool
                default false
            }
            arg 2 {
                type string
            }
        }
    }

    block_rule blk-reference 2026-12-05T12:00:00Z {
        directive reference
        applies_to record
        unknown_fields preserve
        field target {
            name target
            cardinality 1 1
            arg 1 {
                type node_address
            }
        }
        field link {
            name link
            cardinality 0 1
            arg 1 {
                type url
            }
        }
        field reviewed {
            name reviewed
            cardinality 0 1
            arg 1 {
                type date
            }
        }
        field weight {
            name weight
            cardinality 0 1
            arg 1 {
                type float
                range 0.0 1.0
                default 0.5
            }
        }
    }
}
"#;

const APPENDIX_B2_RECORD: &str = r#"NOM 1.0.0

record 8jKaCdOkD2 2026-12-05T12:05:00Z {
    version 1.0.0
    category primary
    source 7pQr9mK2Lx
    labels "alpha" "reference"

    attributes b-attr 2026-12-05T12:00:00Z {
        owner "Team A"
        region "eu-central"
    }

    section b-sec1 2026-12-05T12:01:00Z {
        rank 1
        title "Introduction"
        active true
    }

    entries b-list 2026-12-05T12:02:00Z {
        item true "Verify base framing"
        item false "Validate layer 2 constraints"
    }

    reference b-ref1 2026-12-05T12:03:00Z {
        target 7pQr9mK2Lx:b-sec1
        link "https://example.com/spec"
        reviewed 2026-12-05
        weight 0.75
    }
}
"#;

const APPENDIX_B3_EXTERNAL_RULESET: &str = r#"NOM 1.0.0

ruleset 3tTmPqR8Wz 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace acme
    description "Fictional external plugin ruleset extending record with nested sub-blocks."

    block_rule blk-card 2026-12-05T12:00:00Z {
        directive acme::card
        applies_to record
        sub_blocks closed
        sub_block detail 0 64
        unknown_fields preserve
        field state {
            name state
            cardinality 1 1
            arg 1 {
                type enum
                values open active closed
                default open
            }
        }
        field deadline {
            name deadline
            cardinality 0 1
            arg 1 {
                type date
            }
        }
        field related {
            name related
            cardinality 0 32
            arg 1 {
                type node_address
            }
        }
    }

    sub_block_rule sub-detail 2026-12-05T12:00:00Z {
        directive detail
        parent acme::card detail
        sub_blocks closed
        sub_block detail 0 32
        field complete {
            name complete
            cardinality 1 1
            arg 1 {
                type bool
                default false
            }
        }
        field label {
            name label
            cardinality 1 1
            arg 1 {
                type string
                length 1 256
            }
        }
    }
}
"#;

const CONFIG_B4_CORE_RULESET: &str = r#"NOM 1.0.0

ruleset 2cFgHjKlMn 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    description "Core config entity and built-in module section schemas."

    entity_rule ent-config 2026-12-05T12:00:00Z {
        directive config
        description "Stratomicon tiered configuration entity."
        blocks open
        allow_block app 0 1
        allow_block core 0 1
        allow_block editor 0 1
        allow_block file-handling 0 1
        allow_block global 0 1
        allow_block logging 0 1
        allow_block plugins 0 1
        allow_block server 0 1
        allow_block sync 0 1
        allow_block vaults 0 1
        unknown_blocks preserve
        unknown_fields warn
        max_blocks 1024
        max_stmts 160
        field config_spec {
            name config_spec
            cardinality 1 1
            arg 1 {
                type enum
                values 0.8.0
            }
        }
        field tier {
            name tier
            cardinality 1 1
            arg 1 {
                type enum
                values device vault_shared vault_local
            }
        }
        field vault_id {
            name vault_id
            cardinality 0 1
            arg 1 {
                type entity_id
            }
        }
    }

    block_rule blk-editor 2026-12-05T12:00:00Z {
        directive editor
        applies_to config
        max_stmts 128
        unknown_fields warn
        field auto_format {
            name auto_format
            cardinality 0 1
            arg 1 {
                type bool
                default true
            }
        }
        field auto_indent {
            name auto_indent
            cardinality 0 1
            arg 1 {
                type bool
                default true
            }
        }
        field tab_width {
            name tab_width
            cardinality 0 1
            arg 1 {
                type int
                range 1 8
                default 4
            }
        }
    }

    block_rule blk-file-handling 2026-12-05T12:00:00Z {
        directive file-handling
        applies_to config
        sub_blocks closed
        sub_block handler 0 128
        max_stmts 128
        unknown_fields reject
    }

    sub_block_rule sub-handler 2026-12-05T12:00:00Z {
        directive handler
        parent file-handling
        unknown_fields reject
        field action {
            name action
            cardinality 1 1
            arg 1 {
                type enum
                values external none plugin
            }
        }
        field plugin_id {
            name plugin_id
            cardinality 0 1
            arg 1 {
                type ident
                length 1 32
            }
        }
    }

    block_rule blk-plugins 2026-12-05T12:00:00Z {
        directive plugins
        applies_to config
        sub_blocks closed
        sub_block plugin 0 128
        max_stmts 128
        unknown_fields warn
        field allow_external {
            name allow_external
            cardinality 0 1
            arg 1 {
                type bool
                default false
            }
        }
        field wasm_enabled {
            name wasm_enabled
            cardinality 0 1
            arg 1 {
                type bool
                default true
            }
        }
    }

    sub_block_rule sub-plugin 2026-12-05T12:00:00Z {
        directive plugin
        parent plugins
        unknown_fields warn
        field enabled {
            name enabled
            cardinality 0 1
            arg 1 {
                type bool
                default true
            }
        }
        field wasm_approved {
            name wasm_approved
            cardinality 0 1
            arg 1 {
                type bool
                default false
            }
        }
        field wasm_sha256 {
            name wasm_sha256
            cardinality 0 1
            arg 1 {
                type string
                length 64 64
            }
        }
        field wasm_approved_at {
            name wasm_approved_at
            cardinality 0 1
            arg 1 {
                type utc_timestamp
            }
        }
    }
}
"#;

const CONFIG_B4_SAMPLE_EXTERNAL_RULESET: &str = r#"NOM 1.0.0

ruleset 6xYzAbCdEf 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace sample
    description "Sample external plugin configuration schema."

    block_rule cfg-sample 2026-12-05T12:00:00Z {
        directive sample::config
        applies_to config
        sub_blocks closed
        sub_block preset 0 32
        max_stmts 64
        unknown_fields preserve
        field schema_version {
            name schema_version
            cardinality 0 1
            arg 1 {
                type semver
                default 1.0.0
            }
        }
        field default_mode {
            name default_mode
            cardinality 0 1
            arg 1 {
                type enum
                values compact detailed
                default compact
            }
        }
        field refresh_seconds {
            name refresh_seconds
            cardinality 0 1
            arg 1 {
                type int
                range 5 3600
                default 30
            }
        }
        field pinned_tags {
            name pinned_tags
            cardinality 0 1
            arg rest {
                type string
                min_args 1
                max_args 64
                length 1 64
            }
        }
    }

    sub_block_rule sub-preset 2026-12-05T12:00:00Z {
        directive preset
        parent sample::config
        unknown_fields preserve
        field label {
            name label
            cardinality 1 1
            arg 1 {
                type string
                length 1 64
            }
        }
        field max_items {
            name max_items
            cardinality 1 1
            arg 1 {
                type int
                range 1 500
                default 50
            }
        }
        field accent_color {
            name accent_color
            cardinality 0 1
            arg 1 {
                type string
                length 4 9
            }
        }
    }

    block_rule cfg-sample-ui 2026-12-05T12:00:00Z {
        directive sample::ui
        applies_to config
        max_stmts 32
        unknown_fields preserve
        field bottom_panel_open {
            name bottom_panel_open
            cardinality 0 1
            arg 1 {
                type bool
                default false
            }
        }
        field compact_layout {
            name compact_layout
            cardinality 0 1
            arg 1 {
                type bool
                default false
            }
        }
    }
}
"#;

fn compile_err(origin: RulesetOrigin, ns: &str, source: &str) -> Option<CompileErrorCode> {
    CoreApi::compile_ruleset_registry(&[(origin, ns, source)])
        .ok()?
        .err()
        .map(|error| error.code)
}

#[test]
fn compiles_appendix_b_examples_with_introspection_and_order_independence() {
    let reg_a = CoreApi::compile_ruleset_registry(&[
        (RulesetOrigin::Core, "core", APPENDIX_B1_CORE_RULESET),
        (
            RulesetOrigin::External,
            "acme",
            APPENDIX_B3_EXTERNAL_RULESET,
        ),
    ])
    .expect("layer 1 parse")
    .expect("appendix b compile");

    let reg_b = CoreApi::compile_ruleset_registry(&[
        (
            RulesetOrigin::External,
            "acme",
            APPENDIX_B3_EXTERNAL_RULESET,
        ),
        (RulesetOrigin::Core, "core", APPENDIX_B1_CORE_RULESET),
    ])
    .expect("layer 1 parse")
    .expect("reversed appendix b compile");

    assert_eq!(reg_a, reg_b, "compile must be input-order independent");
    assert_eq!(reg_a.rulesets().len(), 2);
    assert_eq!(reg_a.rulesets()[0].origin, RulesetOrigin::Core);
    assert_eq!(reg_a.rulesets()[1].origin, RulesetOrigin::External);
    assert_eq!(reg_a.rulesets()[1].namespace, "acme");

    let record_rule = reg_a.entity_rule("record").expect("record entity_rule");
    assert_eq!(record_rule.blocks_mode(), BlocksMode::Open);
    assert_eq!(record_rule.unknown_blocks(), UnknownMemberPolicy::Preserve);
    assert_eq!(record_rule.unknown_fields(), UnknownMemberPolicy::Warn);
    assert_eq!(record_rule.max_blocks(), Some(512));
    assert_eq!(
        record_rule
            .field_by_name("category")
            .expect("category field")
            .fixed_args()[0]
            .default_value(),
        Some(&DefaultValue::Enum("primary".to_owned()))
    );
    let labels_rest = record_rule
        .field_by_name("labels")
        .expect("labels field")
        .rest_arg()
        .expect("rest slot");
    assert_eq!(
        labels_rest.kind(),
        ArgSlotKind::Rest {
            max_args: 64,
            min_args: 1,
        }
    );
    assert_eq!(
        labels_rest.length_range(),
        Some(LengthRange { max: 64, min: 1 })
    );

    let reference_rule = reg_a
        .resolve_block_rule("record", "reference", true)
        .expect("reference block_rule");
    let weight_slot = &reference_rule
        .field_by_name("weight")
        .expect("weight")
        .fixed_args()[0];
    assert_eq!(
        weight_slot.float_range(),
        Some(FloatRange { max: 1.0, min: 0.0 })
    );
    assert_eq!(weight_slot.default_value(), Some(&DefaultValue::Float(0.5)));

    let detail_rule = reg_a
        .resolve_sub_block_rule("acme", "acme::card", "detail", false)
        .expect("plugin-private detail");
    assert!(detail_rule.is_plugin_private());
    assert_eq!(
        detail_rule.parents(),
        &TargetSelector::Explicit(vec!["acme::card".to_owned(), "detail".to_owned()])
    );
    assert!(
        reg_a
            .resolve_sub_block_rule("other", "acme::card", "detail", true)
            .is_none(),
        "plugin-private rule must not attach to a different owner namespace"
    );
}

#[test]
fn validates_appendix_b2_record_depth_8_recursion_and_concurrent_reentrancy() {
    let registry = CoreApi::compile_ruleset_registry(&[
        (RulesetOrigin::Core, "core", APPENDIX_B1_CORE_RULESET),
        (
            RulesetOrigin::External,
            "acme",
            APPENDIX_B3_EXTERNAL_RULESET,
        ),
    ])
    .expect("layer 1 parse")
    .expect("appendix b compile");

    let report =
        CoreApi::validate_nom_with_registry(APPENDIX_B2_RECORD, &registry).expect("layer 1 parse");
    assert!(report.is_conformant());
    assert_eq!(report.diagnostics, Vec::new());
    assert!(!report.truncated);
    assert_eq!(
        report.entity_status,
        EntityValidationStatus::Matched {
            rule_id: "ent-record".to_owned(),
            ruleset_id: "9kLmNpQrSt".to_owned(),
        }
    );

    let deep_record = r#"NOM 1.0.0

record 8jKaCdOkD2 2026-12-05T12:05:00Z {
    acme::card c1 2026-12-05T12:00:00Z {
        state active
        deadline 2026-12-31
        related 8jKaCdOkD2:c1:d1
        detail d1 {
            complete false
            label "Level 3"
            detail d2 {
                complete true
                label "Level 4"
                detail d3 {
                    complete false
                    label "Level 5"
                    detail d4 {
                        complete true
                        label "Level 6"
                        detail d5 {
                            complete false
                            label "Level 7"
                            detail d6 {
                                complete true
                                label "Level 8"
                            }
                        }
                    }
                }
            }
        }
    }
}
"#;
    let deep_report =
        CoreApi::validate_nom_with_registry(deep_record, &registry).expect("depth 8 valid");
    assert!(deep_report.is_conformant(), "{:?}", deep_report.diagnostics);

    std::thread::scope(|scope| {
        let handles: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    CoreApi::validate_nom_with_registry(APPENDIX_B2_RECORD, &registry)
                        .expect("concurrent validate")
                })
            })
            .collect();
        for handle in handles {
            assert_eq!(handle.join().expect("thread join"), report);
        }
    });
}

#[test]
fn compiles_and_validates_strat_config_0_8_0_appendix_b4_rulesets() {
    let registry = CoreApi::compile_ruleset_registry(&[
        (RulesetOrigin::Core, "core", CONFIG_B4_CORE_RULESET),
        (
            RulesetOrigin::External,
            "sample",
            CONFIG_B4_SAMPLE_EXTERNAL_RULESET,
        ),
    ])
    .expect("layer 1 parse")
    .expect("config b4 compile");

    let editor_rule = registry
        .resolve_block_rule("config", "editor", true)
        .expect("editor rule");
    let tab_slot = &editor_rule
        .field_by_name("tab_width")
        .expect("tab_width")
        .fixed_args()[0];
    assert_eq!(tab_slot.int_range(), Some(IntRange { max: 8, min: 1 }));
    assert_eq!(tab_slot.default_value(), Some(&DefaultValue::Int(4)));

    let sample_cfg = r##"NOM 1.0.0

config 4kM9pQr2Tx 2026-12-05T12:00:00Z {
    config_spec 0.8.0
    tier device

    editor b-ed 2026-12-05T12:00:00Z {
        auto_format true
        tab_width 4
    }

    file-handling b-fh 2026-12-05T12:00:00Z {
        handler pdf {
            action plugin
            plugin_id pdf
        }
    }

    plugins b-pl 2026-12-05T12:00:00Z {
        allow_external true
        plugin sample {
            enabled true
            wasm_approved true
            wasm_sha256 "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
            wasm_approved_at 2026-12-05T12:00:00Z
        }
    }

    sample::config b-sc 2026-12-05T12:00:00Z {
        schema_version 1.0.0
        default_mode detailed
        refresh_seconds 30
        pinned_tags "work" "urgent"
        preset p1 {
            label "Default"
            max_items 50
            accent_color "#336699"
        }
    }

    sample::ui b-su 2026-12-05T12:00:00Z {
        bottom_panel_open false
        compact_layout true
    }
}
"##;
    let report = CoreApi::validate_nom_with_registry(sample_cfg, &registry).expect("layer 1 parse");
    assert!(report.is_conformant(), "{:?}", report.diagnostics);
    assert_eq!(report.diagnostics, Vec::new());
}

#[test]
fn enforces_header_namespace_and_meta_compile_errors() {
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\n\nrecord 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    bogus 1\n}\n",
        ),
        Some(CompileErrorCode::InvalidRulesetEntity)
    );

    for src in [
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    version 1.0.0\n    namespace core\n}\n",
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec \"0.5.0\"\n    version 1.0.0\n    namespace core\n}\n",
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.4.0\n    version 1.0.0\n    namespace core\n}\n",
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0 extra\n    version 1.0.0\n    namespace core\n}\n",
    ] {
        assert_eq!(
            compile_err(RulesetOrigin::Core, "core", src),
            Some(CompileErrorCode::UnsupportedRulesetSpec)
        );
    }

    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n}\n",
        ),
        Some(CompileErrorCode::NamespaceMismatch)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::External,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n}\n",
        ),
        Some(CompileErrorCode::NamespaceMismatch)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::External,
            "bad_ns",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace bad_ns\n}\n",
        ),
        Some(CompileErrorCode::NamespaceMismatch)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::External,
            "acme",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace beta\n}\n",
        ),
        Some(CompileErrorCode::NamespaceMismatch)
    );

    for reserved in ["NOM", "deleted", "ruleset"] {
        let src = format!(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {{\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace acme\n    entity_rule r1 2026-12-05T12:00:00Z {{\n        directive {reserved}\n        blocks open\n    }}\n}}\n"
        );
        assert_eq!(
            compile_err(RulesetOrigin::External, "acme", &src),
            Some(CompileErrorCode::ReservedDirective)
        );
    }

    assert_eq!(
        compile_err(
            RulesetOrigin::External,
            "acme",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace acme\n    block_rule r1 2026-12-05T12:00:00Z {\n        directive card\n        applies_to record\n    }\n}\n",
        ),
        Some(CompileErrorCode::InvalidDirectiveNamespace)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::External,
            "acme",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace acme\n    sub_block_rule s1 2026-12-05T12:00:00Z {\n        directive loop_a\n        parent loop_b\n    }\n    sub_block_rule s2 2026-12-05T12:00:00Z {\n        directive loop_b\n        parent loop_a\n    }\n}\n",
        ),
        Some(CompileErrorCode::InvalidDirectiveNamespace)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    mystery 1\n}\n",
        ),
        Some(CompileErrorCode::UnknownMetaDirective)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    version 2.0.0\n    namespace core\n}\n",
        ),
        Some(CompileErrorCode::DuplicateMetaField)
    );
}

#[test]
fn enforces_field_slot_and_constraint_compile_errors() {
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    namespace core\n}\n",
        ),
        Some(CompileErrorCode::MissingMetaField)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        field f1 {\n            name status\n            cardinality 1 1\n            arg 1 {\n                type enum\n            }\n        }\n    }\n}\n",
        ),
        Some(CompileErrorCode::MissingMetaField)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    description \"\"\n}\n",
        ),
        Some(CompileErrorCode::InvalidMetaArgument)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        field f1 {\n            name x\n            cardinality 0 1\n            arg 1 {\n                type int\n                default 1 2\n            }\n        }\n    }\n}\n",
        ),
        Some(CompileErrorCode::InvalidMetaArgument)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        field f1 {\n            name x\n            cardinality 0 1\n            arg 1 {\n                type int\n            }\n        }\n        field f2 {\n            name x\n            cardinality 0 1\n            arg 1 {\n                type int\n            }\n        }\n    }\n}\n",
        ),
        Some(CompileErrorCode::DuplicateFieldRule)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        any_field w1 {\n            cardinality 0 5\n            arg 1 {\n                type string\n            }\n        }\n        any_field w2 {\n            cardinality 0 5\n            arg 1 {\n                type string\n            }\n        }\n    }\n}\n",
        ),
        Some(CompileErrorCode::DuplicateWildcardField)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks closed\n        allow_block sec 0 1\n        allow_block sec 0 2\n    }\n}\n",
        ),
        Some(CompileErrorCode::DuplicateBlockRef)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        field f1 {\n            name x\n            cardinality 0 1\n        }\n    }\n}\n",
        ),
        Some(CompileErrorCode::MissingArgRule)
    );
    for bad_slot in ["0", "01", "65", "foo"] {
        let src = format!(
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {{\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {{\n        directive doc\n        blocks open\n        field f1 {{\n            name x\n            cardinality 0 1\n            arg {bad_slot} {{\n                type int\n            }}\n        }}\n    }}\n}}\n"
        );
        assert_eq!(
            compile_err(RulesetOrigin::Core, "core", &src),
            Some(CompileErrorCode::InvalidArgSlot)
        );
    }
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        field f1 {\n            name x\n            cardinality 0 1\n            arg 1 {\n                type int\n            }\n            arg 3 {\n                type int\n            }\n        }\n    }\n}\n",
        ),
        Some(CompileErrorCode::NonContiguousArgSlots)
    );
    let out_of_order_valid = "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        field f1 {\n            name x\n            cardinality 0 1\n            arg 2 {\n                type string\n                optional true\n            }\n            arg 1 {\n                type int\n            }\n        }\n    }\n}\n";
    assert!(CoreApi::compile_ruleset_registry(&[(
        RulesetOrigin::Core,
        "core",
        out_of_order_valid
    )])
    .expect("l1")
    .is_ok());
}

#[test]
fn enforces_rule_constraint_conflict_and_closed_parent_errors() {
    let overlong_url = format!("https://example.com/{}", "a".repeat(MAX_URL_BYTES));
    let constraint_cases = [
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    block_rule b1 2026-12-05T12:00:00Z {\n        directive sec\n        applies_to *\n        unknown_sub_blocks warn\n    }\n}\n".to_owned(),
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks closed\n        unknown_blocks warn\n    }\n}\n".to_owned(),
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    block_rule b1 2026-12-05T12:00:00Z {\n        directive sec\n        applies_to * doc\n    }\n}\n".to_owned(),
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        field f1 {\n            name x\n            cardinality 0 1\n            arg 1 {\n                type int\n                optional true\n            }\n        }\n    }\n}\n".to_owned(),
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        field f1 {\n            name x\n            cardinality 0 1\n            arg 1 {\n                type int\n            }\n            arg 2 {\n                type int\n                optional true\n            }\n            arg 3 {\n                type int\n            }\n        }\n    }\n}\n".to_owned(),
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        field f1 {\n            name x\n            cardinality 0 1\n            arg rest {\n                type string\n                min_args 0\n                max_args 4\n            }\n        }\n    }\n}\n".to_owned(),
        format!("NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {{\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {{\n        directive doc\n        blocks open\n        field f1 {{\n            name link\n            cardinality 0 1\n            arg 1 {{\n                type url\n                default \"{overlong_url}\"\n            }}\n        }}\n    }}\n}}\n"),
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        field f1 {\n            name ref_id\n            cardinality 0 1\n            arg 1 {\n                type entity_id\n                default 1a2b3c4d5e\n            }\n        }\n    }\n}\n".to_owned(),
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        field f1 {\n            name k\n            cardinality 0 1\n            arg 1 {\n                type ident\n                length 0 10\n            }\n        }\n    }\n}\n".to_owned(),
    ];
    for case in constraint_cases {
        assert_eq!(
            compile_err(RulesetOrigin::Core, "core", &case),
            Some(CompileErrorCode::InvalidRuleConstraint),
            "expected InvalidRuleConstraint for:\n{case}"
        );
    }

    let ext_same_id = "NOM 1.0.0\nruleset 9kLmNpQrSt 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace acme\n}\n";
    let dup_id_err = CoreApi::compile_ruleset_registry(&[
        (RulesetOrigin::Core, "core", APPENDIX_B1_CORE_RULESET),
        (RulesetOrigin::External, "acme", ext_same_id),
    ])
    .expect("l1")
    .expect_err("duplicate ruleset id");
    assert_eq!(dup_id_err.code, CompileErrorCode::DuplicateRulesetId);
    assert_eq!((dup_id_err.line, dup_id_err.column), (1, 1));
    assert_eq!(dup_id_err.ruleset_entity_id.as_deref(), Some("9kLmNpQrSt"));

    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n    }\n    entity_rule r2 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n    }\n}\n",
        ),
        Some(CompileErrorCode::DuplicateEntityRule)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    block_rule b1 2026-12-05T12:00:00Z {\n        directive sec\n        applies_to *\n    }\n    block_rule b2 2026-12-05T12:00:00Z {\n        directive sec\n        applies_to doc\n    }\n}\n",
        ),
        Some(CompileErrorCode::DuplicateBlockRule)
    );
    let core_wild_detail = "NOM 1.0.0\nruleset 7zYxWvUtSr 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    sub_block_rule s-wild 2026-12-05T12:00:00Z {\n        directive detail\n        parent *\n    }\n}\n";
    let dup_sub_err = CoreApi::compile_ruleset_registry(&[
        (RulesetOrigin::Core, "core", core_wild_detail),
        (
            RulesetOrigin::External,
            "acme",
            APPENDIX_B3_EXTERNAL_RULESET,
        ),
    ])
    .expect("l1")
    .expect_err("overlapping sub_block_rule");
    assert_eq!(dup_sub_err.code, CompileErrorCode::DuplicateSubBlockRule);

    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive sealed\n        blocks closed\n    }\n    block_rule b1 2026-12-05T12:00:00Z {\n        directive extra\n        applies_to sealed\n    }\n}\n",
        ),
        Some(CompileErrorCode::ClosedParentExtensionForbidden)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    block_rule b1 2026-12-05T12:00:00Z {\n        directive parent_blk\n        applies_to *\n        sub_blocks closed\n    }\n    sub_block_rule s1 2026-12-05T12:00:00Z {\n        directive child_blk\n        parent parent_blk\n    }\n}\n",
        ),
        Some(CompileErrorCode::ClosedParentExtensionForbidden)
    );
}

#[test]
fn enforces_all_compile_time_resource_bounds() {
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        field f1 {\n            name x\n            cardinality 0 1\n            arg 1 {\n                type int\n                nested too_deep {\n                    a 1\n                }\n            }\n        }\n    }\n}\n",
        ),
        Some(CompileErrorCode::LimitExceeded)
    );
    let desc_513 = "a".repeat(MAX_DESCRIPTION_SCALARS + 1);
    let long_desc = format!(
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {{\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    description \"{desc_513}\"\n}}\n"
    );
    assert_eq!(
        compile_err(RulesetOrigin::Core, "core", &long_desc),
        Some(CompileErrorCode::LimitExceeded)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        field f1 {\n            name x\n            cardinality 0 1\n            arg 1 {\n                type url\n                length 1 2049\n            }\n        }\n    }\n}\n",
        ),
        Some(CompileErrorCode::LimitExceeded)
    );
    assert_eq!(
        compile_err(
            RulesetOrigin::Core,
            "core",
            "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n        field f1 {\n            name x\n            cardinality 0 1\n            arg 1 {\n                type int\n            }\n            arg rest {\n                type int\n                min_args 0\n                max_args 64\n            }\n        }\n    }\n}\n",
        ),
        Some(CompileErrorCode::LimitExceeded)
    );

    let mut too_many_rules = String::from(
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n",
    );
    for idx in 0..=MAX_RULES_PER_RULESET {
        let _ = writeln!(
            too_many_rules,
            "    entity_rule r{idx} 2026-12-05T12:00:00Z {{\n        directive ent{idx}\n        blocks open\n    }}"
        );
    }
    too_many_rules.push_str("}\n");
    assert_eq!(
        compile_err(RulesetOrigin::Core, "core", &too_many_rules),
        Some(CompileErrorCode::LimitExceeded)
    );

    let mut too_many_fields = String::from(
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks open\n",
    );
    for idx in 0..=MAX_FIELDS_PER_RULE {
        let _ = writeln!(
            too_many_fields,
            "        field f{idx} {{\n            name k{idx}\n            cardinality 0 1\n            arg 1 {{\n                type int\n            }}\n        }}"
        );
    }
    too_many_fields.push_str("    }\n}\n");
    assert_eq!(
        compile_err(RulesetOrigin::Core, "core", &too_many_fields),
        Some(CompileErrorCode::LimitExceeded)
    );

    let mut too_many_refs = String::from(
        "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n    entity_rule r1 2026-12-05T12:00:00Z {\n        directive doc\n        blocks closed\n",
    );
    for idx in 0..=MAX_SUB_BLOCK_REFS_PER_RULE {
        let _ = writeln!(too_many_refs, "        allow_block b{idx} 0 1");
    }
    too_many_refs.push_str("    }\n}\n");
    assert_eq!(
        compile_err(RulesetOrigin::Core, "core", &too_many_refs),
        Some(CompileErrorCode::LimitExceeded)
    );

    let minimal = "NOM 1.0.0\nruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n}\n";
    let inputs: Vec<(RulesetOrigin, &str, &str)> =
        vec![(RulesetOrigin::Core, "core", minimal); MAX_ACTIVE_RULESETS + 1];
    let limit_err = CoreApi::compile_ruleset_registry(&inputs)
        .expect("l1 skipped before limit")
        .expect_err("257 active rulesets must fail");
    assert_eq!(limit_err.code, CompileErrorCode::LimitExceeded);
    assert_eq!((limit_err.line, limit_err.column), (1, 1));
}

const PLUGIN_PRIVATE_CORE_HOST: &str = r"NOM 1.0.0
ruleset 1a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule ent-doc 2026-12-05T12:00:00Z {
        directive doc
        blocks open
    }
}
";

const PLUGIN_PRIVATE_ACME_1: &str = r"NOM 1.0.0
ruleset 2a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace acme
    block_rule b1 2026-12-05T12:00:00Z {
        directive acme::box
        applies_to doc
        sub_blocks closed
        sub_block item 0 10
    }
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive item
        parent acme::box
        sub_blocks closed
        sub_block leaf 0 10
        field value {
            name value
            cardinality 1 1
            arg 1 {
                type int
            }
        }
    }
}
";

const PLUGIN_PRIVATE_ACME_2: &str = r"NOM 1.0.0
ruleset 3a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace acme
    sub_block_rule s2 2026-12-05T12:00:00Z {
        directive leaf
        parent item
        field tag {
            name tag
            cardinality 1 1
            arg 1 {
                type ident
            }
        }
    }
}
";

const PLUGIN_PRIVATE_BETA: &str = r"NOM 1.0.0
ruleset 4a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace beta
    block_rule b1 2026-12-05T12:00:00Z {
        directive beta::box
        applies_to doc
        sub_blocks closed
        sub_block item 0 10
    }
    sub_block_rule s1 2026-12-05T12:00:00Z {
        directive item
        parent beta::box
        sub_blocks closed
        sub_block leaf 0 10
        field value {
            name value
            cardinality 1 1
            arg 1 {
                type bool
            }
        }
    }
    sub_block_rule s2 2026-12-05T12:00:00Z {
        directive leaf
        parent item
        field tag {
            name tag
            cardinality 1 1
            arg 1 {
                type int
            }
        }
    }
}
";

#[test]
fn isolates_plugin_private_sub_blocks_across_namespaces_and_supports_cross_ruleset_rooting() {
    let registry = CoreApi::compile_ruleset_registry(&[
        (RulesetOrigin::External, "beta", PLUGIN_PRIVATE_BETA),
        (RulesetOrigin::External, "acme", PLUGIN_PRIVATE_ACME_2),
        (RulesetOrigin::Core, "core", PLUGIN_PRIVATE_CORE_HOST),
        (RulesetOrigin::External, "acme", PLUGIN_PRIVATE_ACME_1),
    ])
    .expect("l1")
    .expect("disjoint plugin-private trees must compile");

    let doc = r"NOM 1.0.0
doc 9z8y7x6w5v 2026-12-05T12:00:00Z {
    acme::box b1 2026-12-05T12:00:00Z {
        item i1 {
            value 42
            leaf l1 {
                tag alpha
            }
        }
    }
    beta::box b2 2026-12-05T12:00:00Z {
        item i1 {
            value true
            leaf l1 {
                tag 99
            }
        }
    }
}
";
    let report = CoreApi::validate_nom_with_registry(doc, &registry).expect("l1");
    assert!(report.is_conformant(), "{:?}", report.diagnostics);
}

const VALIDATION_MATRIX_RULESET: &str = r"NOM 1.0.0

ruleset 5a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core

    entity_rule ent-open 2026-12-05T12:00:00Z {
        directive open_doc
        blocks open
        allow_block req_blk 1 1
        allow_block preserved_blk 0 1
        unknown_blocks warn
        unknown_fields warn
        max_blocks 4
        max_stmts 6
        field req_f {
            name req_f
            cardinality 1 1
            arg 1 {
                type int
                range 1 10
            }
            arg 2 {
                type string
                length 1 3
                optional true
            }
        }
        field enum_f {
            name enum_f
            cardinality 0 1
            arg 1 {
                type enum
                values red blue
            }
        }
    }

    entity_rule ent-closed 2026-12-05T12:00:00Z {
        directive closed_doc
        blocks closed
        allow_block allowed_blk 0 1
        unknown_fields reject
        any_field wc {
            cardinality 1 2
            unique_keys true
            arg 1 {
                type bool
            }
        }
    }

    block_rule blk-req 2026-12-05T12:00:00Z {
        directive req_blk
        applies_to open_doc
        sub_blocks open
        sub_block child_a 1 1
        unknown_sub_blocks reject
        max_stmts 2
    }

    block_rule blk-closed-sub 2026-12-05T12:00:00Z {
        directive allowed_blk
        applies_to closed_doc
        sub_blocks closed
        sub_block sub_ok 1 1
    }

    block_rule blk-wild 2026-12-05T12:00:00Z {
        directive wild_blk
        applies_to *
    }

    sub_block_rule sub-child-a 2026-12-05T12:00:00Z {
        directive child_a
        parent req_blk
    }
}
";

#[test]
fn enforces_open_entity_diagnostics_coordinates_and_warning_conformance() {
    let registry = CoreApi::compile_ruleset_registry(&[(
        RulesetOrigin::Core,
        "core",
        VALIDATION_MATRIX_RULESET,
    )])
    .expect("l1")
    .expect("compile");

    let meta_report =
        CoreApi::validate_nom_with_registry(VALIDATION_MATRIX_RULESET, &registry).expect("l1");
    assert_eq!(
        meta_report.entity_status,
        EntityValidationStatus::MetaRuleset
    );
    assert_eq!(meta_report.diagnostics, Vec::new());
    assert!(!meta_report.is_conformant());

    let unknown_ent = "NOM 1.0.0\nunknown_type 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    x 1\n}\n";
    let unknown_report = CoreApi::validate_nom_with_registry(unknown_ent, &registry).expect("l1");
    assert_eq!(
        unknown_report.entity_status,
        EntityValidationStatus::UnrecognizedEntity
    );
    assert_eq!(unknown_report.diagnostics, Vec::new());

    let open_doc = r#"NOM 1.0.0
open_doc 1a2b3c4d5e 2026-12-05T12:00:00Z {
    extra_warn 1
    req_f "1" "toolong" extra
    req_f 99 "ok"
    enum_f green
    req_blk b1 2026-12-05T12:00:00Z {
        child_a c1 {
        }
        child_a c2 {
        }
        rogue_sub r1 {
        }
    }
    req_blk b2 2026-12-05T12:00:00Z {
    }
    preserved_blk b3 2026-12-05T12:00:00Z {
    }
    mystery_blk b4 2026-12-05T12:00:00Z {
    }
}
"#;
    let open_report = CoreApi::validate_nom_with_registry(open_doc, &registry).expect("l1");
    let codes: Vec<DiagnosticCode> = open_report.diagnostics.iter().map(|d| d.code).collect();
    for expected in [
        DiagnosticCode::MaxStatementsExceeded,
        DiagnosticCode::MaxBlocksExceeded,
        DiagnosticCode::UnknownField,
        DiagnosticCode::TooManyArguments,
        DiagnosticCode::InvalidTokenForm,
        DiagnosticCode::ValueLengthOutOfBounds,
        DiagnosticCode::ValueOutOfRange,
        DiagnosticCode::InvalidEnumValue,
        DiagnosticCode::TooManyFields,
        DiagnosticCode::UnknownSubBlock,
        DiagnosticCode::TooManySubBlocks,
        DiagnosticCode::MissingRequiredSubBlock,
        DiagnosticCode::UnknownBlock,
        DiagnosticCode::TooManyBlocks,
    ] {
        assert!(
            codes.contains(&expected),
            "missing expected diagnostic {expected:?} in {codes:?}"
        );
    }

    let token_form_diag = open_report
        .diagnostics
        .iter()
        .find(|d| d.code == DiagnosticCode::InvalidTokenForm)
        .expect("InvalidTokenForm");
    assert_eq!(token_form_diag.line, 4);
    assert_eq!(token_form_diag.column, 11);
    assert_eq!(token_form_diag.field_name.as_deref(), Some("req_f"));
    assert_eq!(token_form_diag.arg_index, Some(1));
    assert!(open_report
        .diagnostics
        .iter()
        .all(|d| !(d.code == DiagnosticCode::UnknownBlock && d.address.ends_with(":b3"))));

    let warn_only_doc = r"NOM 1.0.0
open_doc 1a2b3c4d5e 2026-12-05T12:00:00Z {
    extra_warn 1
    req_f 5
    req_blk b1 2026-12-05T12:00:00Z {
        child_a c1 {
        }
    }
}
";
    let warn_report = CoreApi::validate_nom_with_registry(warn_only_doc, &registry).expect("l1");
    assert_eq!(warn_report.diagnostics.len(), 1);
    assert_eq!(
        warn_report.diagnostics[0].severity,
        DiagnosticSeverity::Warning
    );
    assert!(warn_report.is_conformant());
}

#[test]
fn enforces_closed_entity_and_missing_field_diagnostics() {
    let registry = CoreApi::compile_ruleset_registry(&[(
        RulesetOrigin::Core,
        "core",
        VALIDATION_MATRIX_RULESET,
    )])
    .expect("l1")
    .expect("compile");

    let closed_doc = r"NOM 1.0.0
closed_doc 1a2b3c4d5e 2026-12-05T12:00:00Z {
    k1 true
    k1 not_a_bool
    k2 false
    wild_blk w1 2026-12-05T12:00:00Z {
    }
    allowed_blk a1 2026-12-05T12:00:00Z {
        bad_sub s1 {
        }
    }
}
";
    let closed_report = CoreApi::validate_nom_with_registry(closed_doc, &registry).expect("l1");
    let closed_codes: Vec<DiagnosticCode> =
        closed_report.diagnostics.iter().map(|d| d.code).collect();
    for expected in [
        DiagnosticCode::DuplicateFieldKey,
        DiagnosticCode::InvalidFieldValue,
        DiagnosticCode::TooManyFields,
        DiagnosticCode::DisallowedBlock,
        DiagnosticCode::DisallowedSubBlock,
        DiagnosticCode::MissingRequiredSubBlock,
    ] {
        assert!(
            closed_codes.contains(&expected),
            "missing expected closed diagnostic {expected:?} in {closed_codes:?}"
        );
    }
    let wildcard_too_many = closed_report
        .diagnostics
        .iter()
        .find(|d| d.code == DiagnosticCode::TooManyFields)
        .expect("any_field TooManyFields");
    assert_eq!(wildcard_too_many.field_name, None);

    let sparse_open = "NOM 1.0.0\nopen_doc 1a2b3c4d5e 2026-12-05T12:00:00Z {\n}\n";
    let sparse_report = CoreApi::validate_nom_with_registry(sparse_open, &registry).expect("l1");
    let missing_named = sparse_report
        .diagnostics
        .iter()
        .find(|d| d.code == DiagnosticCode::MissingRequiredField)
        .expect("named MissingRequiredField");
    assert_eq!(missing_named.field_name.as_deref(), Some("req_f"));
    assert!(sparse_report
        .diagnostics
        .iter()
        .any(|d| d.code == DiagnosticCode::MissingRequiredBlock));

    let empty_closed = "NOM 1.0.0\nclosed_doc 1a2b3c4d5e 2026-12-05T12:00:00Z {\n}\n";
    let empty_closed_report =
        CoreApi::validate_nom_with_registry(empty_closed, &registry).expect("l1");
    assert_eq!(empty_closed_report.diagnostics.len(), 1);
    assert_eq!(
        empty_closed_report.diagnostics[0].code,
        DiagnosticCode::MissingRequiredField
    );
    assert_eq!(empty_closed_report.diagnostics[0].field_name, None);
}

#[test]
fn enforces_too_few_arguments_and_validates_present_slots() {
    let too_few_rules = r"NOM 1.0.0
ruleset 6a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive pair_doc
        blocks open
        field pair {
            name pair
            cardinality 1 1
            arg 1 {
                type int
            }
            arg 2 {
                type string
            }
        }
    }
}
";
    let pair_reg =
        CoreApi::compile_ruleset_registry(&[(RulesetOrigin::Core, "core", too_few_rules)])
            .expect("l1")
            .expect("pair compile");
    let pair_doc = "NOM 1.0.0\npair_doc 1a2b3c4d5e 2026-12-05T12:00:00Z {\n    pair bad_int\n}\n";
    let pair_report = CoreApi::validate_nom_with_registry(pair_doc, &pair_reg).expect("l1");
    assert_eq!(pair_report.diagnostics.len(), 2);
    assert_eq!(
        pair_report.diagnostics[0].code,
        DiagnosticCode::TooFewArguments
    );
    assert_eq!(pair_report.diagnostics[0].arg_index, None);
    assert_eq!(
        pair_report.diagnostics[1].code,
        DiagnosticCode::InvalidFieldValue
    );
    assert_eq!(pair_report.diagnostics[1].arg_index, Some(1));
}

#[test]
fn enforces_exact_256_diagnostic_truncation_boundary() {
    let cap_rules = r"NOM 1.0.0
ruleset 7a2b3c4d5e 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r1 2026-12-05T12:00:00Z {
        directive cap_doc
        blocks open
        unknown_fields reject
    }
}
";
    let cap_reg = CoreApi::compile_ruleset_registry(&[(RulesetOrigin::Core, "core", cap_rules)])
        .expect("l1")
        .expect("cap compile");

    let mut exact_256 = String::from("NOM 1.0.0\ncap_doc 1a2b3c4d5e 2026-12-05T12:00:00Z {\n");
    for idx in 0..MAX_DIAGNOSTICS_PER_FILE {
        let _ = writeln!(exact_256, "    u{idx} 1");
    }
    exact_256.push_str("}\n");
    let exact_report = CoreApi::validate_nom_with_registry(&exact_256, &cap_reg).expect("l1");
    assert_eq!(exact_report.diagnostics.len(), MAX_DIAGNOSTICS_PER_FILE);
    assert!(!exact_report.truncated);

    let mut over_257 = String::from("NOM 1.0.0\ncap_doc 1a2b3c4d5e 2026-12-05T12:00:00Z {\n");
    for idx in 0..=MAX_DIAGNOSTICS_PER_FILE {
        let _ = writeln!(over_257, "    u{idx} 1");
    }
    over_257.push_str("}\n");
    let over_report = CoreApi::validate_nom_with_registry(&over_257, &cap_reg).expect("l1");
    assert_eq!(over_report.diagnostics.len(), MAX_DIAGNOSTICS_PER_FILE);
    assert!(over_report.truncated);
}

#[test]
fn check_ruleset_supports_unconstrained_authoring_and_caps_errors_at_256() {
    let core = CoreApi::new(RuntimeMode::LocalVault);
    assert!(core.ruleset_registry().is_empty());

    // Authoring check infers Core for `namespace core` and External for `namespace acme`.
    assert!(CoreApi::check_ruleset_nom(APPENDIX_B1_CORE_RULESET, None)
        .expect("l1")
        .is_ok());
    assert!(
        CoreApi::check_ruleset_nom(APPENDIX_B3_EXTERNAL_RULESET, None)
            .expect("l1")
            .is_ok()
    );

    // Deleted tombstones inside a ruleset file must be accepted and ignored (STRAT-RULESET-004).
    let with_deleted = format!(
        "{APPENDIX_B1_CORE_RULESET}\ndeleted {{\n    block old-rule 2026-12-05T11:00:00Z\n}}\n"
    );
    assert!(
        CoreApi::check_ruleset_nom(&with_deleted, Some((RulesetOrigin::Core, "core")))
            .expect("l1")
            .is_ok()
    );

    // Cap check_ruleset errors at MAX_DIAGNOSTICS_PER_FILE (256).
    let mut noisy_ruleset = String::from(
        "NOM 1.0.0\nruleset 8a2b3c4d5e 2026-12-05T12:00:00Z {\n    ruleset_spec 0.5.0\n    version 1.0.0\n    namespace core\n",
    );
    for idx in 0..(MAX_DIAGNOSTICS_PER_FILE + 20) {
        let _ = writeln!(noisy_ruleset, "    bad_header_{idx} 1");
    }
    noisy_ruleset.push_str("}\n");
    let errors = CoreApi::check_ruleset_nom(&noisy_ruleset, None)
        .expect("l1")
        .expect_err("noisy ruleset must return errors");
    assert_eq!(errors.len(), MAX_DIAGNOSTICS_PER_FILE);

    // Active registry remains empty and vault documents degrade gracefully.
    let active_report = core
        .validate_nom_against_active_rulesets(APPENDIX_B2_RECORD)
        .expect("l1");
    assert_eq!(
        active_report.entity_status,
        EntityValidationStatus::UnrecognizedEntity
    );
}

const ALL_PRIMITIVES_RULESET: &str = r"NOM 1.0.0
ruleset 9pQrStUvWx 2026-12-05T12:00:00Z {
    ruleset_spec 0.5.0
    version 1.0.0
    namespace core
    entity_rule r-all 2026-12-05T12:00:00Z {
        directive prim_doc
        blocks open
        field f_bool {
            name f_bool
            cardinality 0 1
            arg 1 {
                type bool
            }
        }
        field f_int {
            name f_int
            cardinality 0 1
            arg 1 {
                type int
                range -5 5
            }
        }
        field f_float {
            name f_float
            cardinality 0 1
            arg 1 {
                type float
                range -1.5 1.5
            }
        }
        field f_string {
            name f_string
            cardinality 0 1
            arg 1 {
                type string
                length 1 3
            }
        }
        field f_ident {
            name f_ident
            cardinality 0 1
            arg 1 {
                type ident
                length 2 4
            }
        }
        field f_utc {
            name f_utc
            cardinality 0 1
            arg 1 {
                type utc_timestamp
            }
        }
        field f_date {
            name f_date
            cardinality 0 1
            arg 1 {
                type date
            }
        }
        field f_semver {
            name f_semver
            cardinality 0 1
            arg 1 {
                type semver
            }
        }
        field f_eid {
            name f_eid
            cardinality 0 1
            arg 1 {
                type entity_id
            }
        }
        field f_addr {
            name f_addr
            cardinality 0 1
            arg 1 {
                type node_address
            }
        }
        field f_url {
            name f_url
            cardinality 0 1
            arg 1 {
                type url
                length 15 40
            }
        }
        field f_any {
            name f_any
            cardinality 0 2
            arg 1 {
                type any_scalar
            }
        }
    }
}
";

#[test]
fn validates_all_13_primitive_types_and_unicode_scalar_vs_byte_lengths() {
    let registry =
        CoreApi::compile_ruleset_registry(&[(RulesetOrigin::Core, "core", ALL_PRIMITIVES_RULESET)])
            .expect("l1")
            .expect("compile all primitives");

    let valid = r#"NOM 1.0.0
prim_doc 1a2b3c4d5e 2026-12-05T12:00:00Z {
    f_bool false
    f_int -5
    f_float -1.5
    f_string "äöü"
    f_ident ab_1
    f_utc 2026-12-05T12:00:00Z
    f_date 2024-02-29
    f_semver 1.2.3-rc.1+build.9
    f_eid 1a2b3c4d5e
    f_addr 1a2b3c4d5e:blk-1:sub-2
    f_url "https://example.com/ok"
    f_any bare_val
    f_any "quoted val"
}
"#;
    let valid_report = CoreApi::validate_nom_with_registry(valid, &registry).expect("l1");
    assert!(
        valid_report.is_conformant(),
        "{:?}",
        valid_report.diagnostics
    );

    let invalid = r#"NOM 1.0.0
prim_doc 1a2b3c4d5e 2026-12-05T12:00:00Z {
    f_bool TRUE
    f_int 01
    f_float 2.0
    f_string "abcd"
    f_ident a
    f_utc 2026-02-29T12:00:00Z
    f_date 2026-02-29
    f_semver 01.0.0
    f_eid short
    f_addr 1a2b3c4d5e:
    f_url "https://example.com/this-path-exceeds-forty-bytes"
}
"#;
    let invalid_report = CoreApi::validate_nom_with_registry(invalid, &registry).expect("l1");
    let expected: Vec<(&str, DiagnosticCode)> = vec![
        ("f_bool", DiagnosticCode::InvalidFieldValue),
        ("f_int", DiagnosticCode::InvalidFieldValue),
        ("f_float", DiagnosticCode::ValueOutOfRange),
        ("f_string", DiagnosticCode::ValueLengthOutOfBounds),
        ("f_ident", DiagnosticCode::ValueLengthOutOfBounds),
        ("f_utc", DiagnosticCode::InvalidFieldValue),
        ("f_date", DiagnosticCode::InvalidFieldValue),
        ("f_semver", DiagnosticCode::InvalidFieldValue),
        ("f_eid", DiagnosticCode::InvalidFieldValue),
        ("f_addr", DiagnosticCode::InvalidFieldValue),
        ("f_url", DiagnosticCode::ValueLengthOutOfBounds),
    ];
    let actual: Vec<(&str, DiagnosticCode)> = invalid_report
        .diagnostics
        .iter()
        .map(|d| (d.field_name.as_deref().unwrap_or(""), d.code))
        .collect();
    assert_eq!(actual, expected);
}
