// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end conformance tests proving `stratomicon-core` is 100% entity-blind and gives
//! external plugins full architectural parity with `app-base` (`STRAT-DOC 0.1.0`, `STRAT-PLUGIN 0.3.0`,
//! `NOM Sync 1.0.0`, Decision 4A layered validation, and Layer 1 graceful degradation).

#![forbid(unsafe_code)]

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_core::{
    ArgSlotKind, ArgumentToken, BlockMember, BlockNode, BlockRule, CoreApi, CoreError,
    CreateEntityRequest, EntityFilter, EntityValidationStatus, FieldFilterOp, FieldNode,
    LengthRange, LinkKind, OpenedVaultFile, QueryFilter, QueryPagination, QueryTarget, QueryValue,
    RawNomSaveResult, RemoveEntityFieldRequest, RulesetOrigin, RuntimeMode, SetEntityFieldRequest,
    VaultQuery, LOCAL_SETTINGS_FILE_NAME,
};

const ACME_BOARD_MANIFEST: &str = r#"NOM 1.0.0

plugin 9aCmEbRd01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id acme-board
    name "Acme board"
    version 0.1.0
    origin external

    ruleset_file rs-board 2026-12-06T00:00:00Z {
        path "rulesets/board.nom"
    }
}
"#;

const ACME_BOARD_RULESET: &str = r"NOM 1.0.0

ruleset 9aCmErS001 2026-12-06T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace acme-board

    entity_rule ent-board 2026-12-06T00:00:00Z {
        directive acme-board::board
        blocks open
        field board_spec {
            name board_spec
            cardinality 1 1
            arg 1 {
                type enum
                values 1.0.0
                default 1.0.0
            }
        }
    }

    block_rule blk-card 2026-12-06T00:00:00Z {
        directive acme-board::card
        applies_to acme-board::board document
        sub_blocks open
        field status {
            name status
            cardinality 1 1
            arg 1 {
                type enum
                values open done
                default open
            }
        }
        field related {
            name related
            cardinality 0 4
            arg 1 {
                type node_address
            }
        }
        field summary {
            name summary
            cardinality 0 1
            arg 1 {
                type string
            }
        }
    }

    sub_block_rule sub-detail 2026-12-06T00:00:00Z {
        directive detail
        parent acme-board::card
        field note {
            name note
            cardinality 1 1
            arg 1 {
                type string
            }
        }
    }
}
";

fn install_acme_board_plugin(vault_dir: &std::path::Path) {
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("acme-board");
    assert!(fs::create_dir_all(plugin_dir.join("rulesets")).is_ok());
    assert!(fs::write(plugin_dir.join("plugin.nom"), ACME_BOARD_MANIFEST).is_ok());
    assert!(fs::write(
        plugin_dir.join("rulesets").join("board.nom"),
        ACME_BOARD_RULESET
    )
    .is_ok());
}

fn sample_acme_board_request() -> CreateEntityRequest {
    CreateEntityRequest {
        attributes: std::collections::BTreeMap::new(),
        blocks: vec![BlockNode {
            attributes: std::collections::BTreeMap::new(),
            children: vec![
                BlockMember::Field(FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("open".into())],
                    name: "status".into(),
                    span: None,
                }),
                BlockMember::Field(FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("4wElC0mE1a:b2hEd1".into())],
                    name: "related".into(),
                    span: None,
                }),
                BlockMember::Field(FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::QuotedString(
                        "Tracks [[5cOrEdEs1g|Architecture]]".into(),
                    )],
                    name: "summary".into(),
                    span: None,
                }),
                BlockMember::SubBlock(BlockNode {
                    attributes: std::collections::BTreeMap::new(),
                    children: vec![BlockMember::Field(FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::QuotedString(
                            "Nested sub-block detail".into(),
                        )],
                        name: "note".into(),
                        span: None,
                    })],
                    directive: "detail".into(),
                    id: "d1".into(),
                    modified: None,
                    span: None,
                }),
            ],
            directive: "acme-board::card".into(),
            id: "c1aBcD".into(),
            modified: None,
            span: None,
        }],
        directive: "acme-board::board".into(),
        fields: vec![FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord("1.0.0".into())],
            name: "board_spec".into(),
            span: None,
        }],
        relative_path: Some("boards/Sprint Q4.nom".into()),
        title: "Sprint Q4".into(),
    }
}

static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn unique_temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "stratomicon-entity-conf-{label}-{}-{nanos}-{sequence}",
        std::process::id()
    ))
}

fn core_plugins_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("core")
}

#[test]
fn app_base_ruleset_compiles_and_all_six_core_vault_seeds_pass_layer2_validation() {
    let vault_dir = unique_temp_dir("app-base-seeds");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_core_plugins_dir(&core_plugins_dir())
        .expect("core plugins must load");

    // Verify Schema Introspection exposes app-docs's 7 STRAT-DOC blocks plus optional Core
    // app-media's external-namespaced app-media::audio, app-media::image, and app-media::video blocks.
    let registry = core.ruleset_registry();
    assert!(registry.entity_rule("document").is_some());
    assert!(registry.entity_rule("template").is_some());
    let doc_blocks: Vec<&str> = registry
        .block_rules_for_entity("document")
        .into_iter()
        .map(BlockRule::directive)
        .collect();
    assert_eq!(
        doc_blocks,
        vec![
            "app-infobox::infobox",
            "app-media::audio",
            "app-media::image",
            "app-media::video",
            "app-table::query",
            "app-table::table",
            "callout",
            "code",
            "divider",
            "heading",
            "list",
            "properties",
            "text"
        ]
    );
    let infobox_rule = registry
        .block_rules_for_entity("document")
        .into_iter()
        .find(|rule| rule.directive() == "app-infobox::infobox")
        .expect("app-infobox::infobox block rule must exist when app-infobox is active");
    assert_eq!(infobox_rule.namespace(), "app-infobox");
    assert_eq!(infobox_rule.origin(), RulesetOrigin::External);
    let audio_rule = registry
        .block_rules_for_entity("document")
        .into_iter()
        .find(|rule| rule.directive() == "app-media::audio")
        .expect("app-media::audio block rule must exist when app-media is active");
    assert_eq!(audio_rule.namespace(), "app-media");
    assert_eq!(audio_rule.origin(), RulesetOrigin::External);
    let image_rule = registry
        .block_rules_for_entity("document")
        .into_iter()
        .find(|rule| rule.directive() == "app-media::image")
        .expect("app-media::image block rule must exist when app-media is active");
    assert_eq!(image_rule.namespace(), "app-media");
    assert_eq!(image_rule.origin(), RulesetOrigin::External);
    let video_rule = registry
        .block_rules_for_entity("document")
        .into_iter()
        .find(|rule| rule.directive() == "app-media::video")
        .expect("app-media::video block rule must exist when app-media is active");
    assert_eq!(video_rule.namespace(), "app-media");
    assert_eq!(video_rule.origin(), RulesetOrigin::External);
    for table_directive in ["app-table::table", "app-table::query"] {
        let table_rule = registry
            .block_rules_for_entity("document")
            .into_iter()
            .find(|rule| rule.directive() == table_directive)
            .expect("app-table block rule must exist when app-table is active");
        assert_eq!(table_rule.namespace(), "app-table");
        assert_eq!(table_rule.origin(), RulesetOrigin::External);
    }
    let tpl_blocks: Vec<&str> = registry
        .block_rules_for_entity("template")
        .into_iter()
        .map(BlockRule::directive)
        .collect();
    assert_eq!(doc_blocks, tpl_blocks);

    // Excluding optional Core plugins proves mandatory Core owns strictly the 7 STRAT-DOC blocks.
    let mut base_only_core = CoreApi::new(RuntimeMode::LocalVault);
    base_only_core
        .configure_core_plugins_dir_excluding(
            &core_plugins_dir(),
            &[
                "app-gallery",
                "app-graph",
                "app-infobox",
                "app-media",
                "app-pdf",
                "app-screenshot",
                "app-table",
            ],
        )
        .expect("core plugins excluding optional plugins must load");
    let base_doc_blocks: Vec<&str> = base_only_core
        .ruleset_registry()
        .block_rules_for_entity("document")
        .into_iter()
        .map(BlockRule::directive)
        .collect();
    assert_eq!(
        base_doc_blocks,
        vec![
            "callout",
            "code",
            "divider",
            "heading",
            "list",
            "properties",
            "text"
        ]
    );

    let snapshot = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("empty vault must seed 6 app-base starter files");
    assert_eq!(snapshot.stats.entity_count, 6);
    assert_eq!(
        snapshot.stats.entity_counts_by_directive.get("document"),
        Some(&4)
    );
    assert_eq!(
        snapshot.stats.entity_counts_by_directive.get("template"),
        Some(&2)
    );
    assert_eq!(snapshot.stats.broken_link_count, 0);

    for summary in &snapshot.entities {
        let detail = core
            .get_entity(&summary.id)
            .expect("every seeded entity must load cleanly");
        assert!(
            detail.validation.is_conformant(),
            "seeded entity `{}` must pass STRAT-DOC 0.1.0 with 0 errors: {:?}",
            detail.relative_path,
            detail.validation.diagnostics
        );
    }

    // Verify template FieldRef backlinks are automatically indexed on Standard note and Task templates!
    let task_template = core
        .get_entity("8tPlT4sK1b")
        .expect("Task template must load");
    assert!(task_template
        .backlinks
        .iter()
        .any(|link| link.link_kind == LinkKind::FieldRef && link.source_field == "template"));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn external_ruleset_only_plugin_achieves_full_entity_block_link_validation_and_degradation_parity()
{
    let workspace = unique_temp_dir("external-parity");
    let settings_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    install_acme_board_plugin(&vault_dir);

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_settings_path(&settings_file)
        .expect("settings");
    core.configure_core_plugins_dir(&core_plugins_dir())
        .expect("core plugins");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8"), true)
        .expect("open vault");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");

    assert!(core
        .ruleset_registry()
        .entity_rule("acme-board::board")
        .is_some());

    // 1. Decision 4A: structured write missing required `board_spec` MUST fail with SchemaValidationFailed.
    let invalid_create = core.create_entity(&CreateEntityRequest {
        attributes: std::collections::BTreeMap::new(),
        blocks: Vec::new(),
        directive: "acme-board::board".into(),
        fields: Vec::new(),
        relative_path: Some("boards/Bad.nom".into()),
        title: "Bad".into(),
    });
    assert!(matches!(
        invalid_create,
        Err(CoreError::SchemaValidationFailed { .. })
    ));

    // 2. Valid structured create with custom block, nested plugin-private sub-block, and FieldRef + Inline links.
    let created = core
        .create_entity(&sample_acme_board_request())
        .expect("valid external entity must create");
    assert!(created.validation.is_conformant());
    assert_eq!(created.file.entity.directive, "acme-board::board");

    // 3. Universal SQLite query matches external block_fields & FieldRef backlinks automatically.
    let filtered = core
        .list_entities(&EntityFilter {
            block_directive: Some("acme-board::card".into()),
            block_field_name: Some("status".into()),
            block_field_value: Some("open".into()),
            directive: Some("acme-board::board".into()),
            ..EntityFilter::default()
        })
        .expect("query external entity");
    assert_eq!(filtered.len(), 1);
    assert_eq!(filtered[0].id, created.file.entity.id);

    let welcome = core.get_entity("4wElC0mE1a").expect("welcome");
    assert!(welcome.backlinks.iter().any(|entry| {
        entry.source_entity_id == created.file.entity.id
            && entry.link_kind == LinkKind::FieldRef
            && entry.source_block_path.as_deref() == Some("c1aBcD")
    }));

    // 4. Raw save stays non-blocking on Layer 2 errors while reporting ValidationReport diagnostics.
    let bad_status_raw = created
        .raw_nom
        .replace("status open", "status invalid_enum");
    let raw_save = core
        .save_raw_nom_file("boards/Sprint Q4.nom", &bad_status_raw, &created.revision)
        .expect("raw save must not block on Layer 2 error");
    assert!(matches!(
        raw_save,
        RawNomSaveResult::Valid { ref detail } if detail.validation.has_errors()
    ));

    // 5. Move preserves Base62 ID and rebuild reproduces identical stats.
    let moved = core
        .move_entity(&created.file.entity.id, "archive/Sprint Q4 Moved.nom", None)
        .expect("move external entity");
    assert_eq!(moved.file.entity.id, created.file.entity.id);
    let rebuilt = core.rebuild_index().expect("rebuild sqlite");
    assert_eq!(
        rebuilt.entity_counts_by_directive.get("acme-board::board"),
        Some(&1)
    );

    // 6. Disabling acme-board triggers graceful degradation (NOM-EXT-001): file stays readable and
    //    editable as UnrecognizedEntity without losing unknown fields or blocks.
    let _ = core
        .set_plugin_enabled("acme-board", false)
        .expect("disable acme-board");
    let degraded = core
        .open_vault_file("archive/Sprint Q4 Moved.nom", None)
        .expect("disabled-plugin entity must still open");
    assert!(matches!(
        degraded,
        OpenedVaultFile::NomEntity { ref detail, .. }
            if detail.validation.entity_status == EntityValidationStatus::UnrecognizedEntity
                && detail.file.entity.blocks.len() == 1
    ));

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn core_without_app_plugins_seeds_zero_files_and_checks_vault_rulesets_in_isolation() {
    let vault_dir = unique_temp_dir("no-app-plugins");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    // Deliberately do NOT configure core plugins (simulates STRATOMICON_DISABLE_APP_PLUGINS=1).
    let snapshot = core
        .open_vault(vault_dir.to_str().expect("utf8"), true)
        .expect("vault opens cleanly without core plugins");
    assert_eq!(
        snapshot.stats.entity_count, 0,
        "core must never hardcode starter vault files when no Core plugin provides vault_seed"
    );

    // Authoring a vault `ruleset` file validates in isolation without activating globally.
    let bad_ruleset = r"NOM 1.0.0

ruleset 8uSeRrS001 2026-12-06T12:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace user-draft
    unknown_meta_key bad
}
";
    fs::write(vault_dir.join("Draft ruleset.nom"), bad_ruleset).expect("write vault ruleset");
    let opened = core
        .open_vault_file("Draft ruleset.nom", None)
        .expect("vault ruleset must open as NomEntity");
    assert!(matches!(
        opened,
        OpenedVaultFile::NomEntity { ref detail, .. }
            if detail.validation.entity_status == EntityValidationStatus::MetaRuleset
                && !detail.ruleset_errors.is_empty()
    ));
    assert!(
        core.ruleset_registry().is_empty(),
        "vault ruleset file must never activate globally"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

fn sample_simon_document_request() -> CreateEntityRequest {
    CreateEntityRequest {
        attributes: std::collections::BTreeMap::new(),
        blocks: vec![BlockNode {
            attributes: std::collections::BTreeMap::new(),
            children: vec![BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::QuotedString("Was".into())],
                name: "body".into(),
                span: None,
            })],
            directive: "text".into(),
            id: "b1tXt1".into(),
            modified: None,
            span: None,
        }],
        directive: "document".into(),
        fields: vec![FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord("0.1.0".into())],
            name: "doc_spec".into(),
            span: None,
        }],
        relative_path: Some("Simon.nom".into()),
        title: "Simon".into(),
    }
}

#[test]
fn document_and_template_tags_persist_to_nom_and_survive_index_rebuild() {
    let vault_dir = unique_temp_dir("document-tags-persistence");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_core_plugins_dir(&core_plugins_dir())
        .expect("core plugins must load");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("empty vault must open without seeds");

    // 1. Create a blank document (no tags initially).
    let created = core
        .create_entity(&sample_simon_document_request())
        .expect("blank document must create");
    assert!(created.validation.is_conformant());
    assert!(!created.raw_nom.contains("tags "));

    // 2. Add two tags and persist via CoreApi::save_entity.
    let mut with_tags = created.file.clone();
    with_tags.entity.fields.push(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![
            ArgumentToken::QuotedString("alpha".into()),
            ArgumentToken::QuotedString("beta".into()),
        ],
        name: "tags".into(),
        span: None,
    });
    let saved_two = core
        .save_entity(&with_tags, &created.revision)
        .expect("document with two tags must save");
    assert!(saved_two.validation.is_conformant());
    assert!(
        saved_two.raw_nom.contains("    tags \"alpha\" \"beta\"\n"),
        "canonical .nom source must contain tags directive:\n{}",
        saved_two.raw_nom
    );
    let disk_content = fs::read_to_string(vault_dir.join("Simon.nom")).expect("read Simon.nom");
    assert_eq!(disk_content, saved_two.raw_nom);

    // 3. Verify SQLite index queries and full rebuild preserve both tags losslessly.
    let by_tag = core
        .list_entities(&EntityFilter {
            directive: Some("document".into()),
            entity_field_name: Some("tags".into()),
            entity_field_value: Some("beta".into()),
            ..EntityFilter::default()
        })
        .expect("filter by tag");
    assert_eq!(by_tag.len(), 1);
    assert_eq!(by_tag[0].id, created.file.entity.id);
    let tags_field = by_tag[0]
        .fields
        .iter()
        .find(|field| field.name == "tags")
        .expect("summary must reconstruct tags field");
    assert_eq!(
        tags_field.arguments,
        vec![
            ArgumentToken::QuotedString("alpha".into()),
            ArgumentToken::QuotedString("beta".into()),
        ]
    );

    let _ = core.rebuild_index().expect("rebuild sqlite index");
    let reloaded = core
        .get_entity(&created.file.entity.id)
        .expect("get entity after rebuild");
    assert!(reloaded.raw_nom.contains("    tags \"alpha\" \"beta\"\n"));

    // 4. Empty tag string is rejected by STRAT-DOC 0.1.0 length 1..=64 rule.
    let mut invalid_empty_tag = reloaded.file.clone();
    if let Some(field) = invalid_empty_tag
        .entity
        .fields
        .iter_mut()
        .find(|field| field.name == "tags")
    {
        field.arguments = vec![ArgumentToken::QuotedString(String::new())];
    }
    assert!(matches!(
        core.save_entity(&invalid_empty_tag, &reloaded.revision),
        Err(CoreError::SchemaValidationFailed { .. })
    ));

    // 5. Removing all tags omits the `tags` field cleanly per STRAT-DOC-003.
    let mut without_tags = reloaded.file;
    without_tags
        .entity
        .fields
        .retain(|field| field.name != "tags");
    let cleared = core
        .save_entity(&without_tags, &reloaded.revision)
        .expect("clearing tags must save cleanly");
    assert!(cleared.validation.is_conformant());
    assert!(!cleared.raw_nom.contains("tags "));

    let _ = fs::remove_dir_all(&vault_dir);
}

fn sample_code_blocks_request(multiline_snippet: &str) -> CreateEntityRequest {
    CreateEntityRequest {
        attributes: std::collections::BTreeMap::new(),
        blocks: vec![
            BlockNode {
                attributes: std::collections::BTreeMap::new(),
                children: vec![
                    BlockMember::Field(FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::QuotedString("C++".into())],
                        name: "language".into(),
                        span: None,
                    }),
                    BlockMember::Field(FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::QuotedString(multiline_snippet.into())],
                        name: "body".into(),
                        span: None,
                    }),
                ],
                directive: "code".into(),
                id: "cOd1".into(),
                modified: None,
                span: None,
            },
            BlockNode {
                attributes: std::collections::BTreeMap::new(),
                children: vec![BlockMember::Field(FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::QuotedString("echo ok".into())],
                    name: "body".into(),
                    span: None,
                })],
                directive: "code".into(),
                id: "cOd2".into(),
                modified: None,
                span: None,
            },
        ],
        directive: "document".into(),
        fields: vec![FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord("0.1.0".into())],
            name: "doc_spec".into(),
            span: None,
        }],
        relative_path: Some("Code snippets.nom".into()),
        title: "Code snippets".into(),
    }
}

#[test]
fn code_block_validates_optional_language_verbatim_multiline_roundtrip_and_sqlite_rebuild_parity() {
    let vault_dir = unique_temp_dir("code-block-parity");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_core_plugins_dir(&core_plugins_dir())
        .expect("core plugins must load");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("empty vault must open");

    let multiline_snippet =
        "int main() {\n\tconst char *msg = \"**bold** \\\\ <script>\";\n\treturn 0;\n}";
    let created = core
        .create_entity(&sample_code_blocks_request(multiline_snippet))
        .expect("document with valid code blocks must create");
    assert!(
        created.validation.is_conformant(),
        "valid code blocks must pass Layer 2 validation: {:?}",
        created.validation.diagnostics
    );

    // Rebuild SQLite index and verify exact lossless round-trip and FTS search parity.
    let _ = core.rebuild_index().expect("rebuild sqlite index");
    let reloaded = core
        .get_entity(&created.file.entity.id)
        .expect("entity with code blocks must reload after rebuild");
    assert_eq!(reloaded.file.entity.blocks.len(), 2);
    assert_eq!(reloaded.file.entity.blocks[0].directive, "code");
    let first_fields: Vec<&FieldNode> = reloaded.file.entity.blocks[0]
        .children
        .iter()
        .filter_map(|member| match member {
            BlockMember::Field(field) => Some(field),
            BlockMember::SubBlock(_) => None,
        })
        .collect();
    assert_eq!(
        first_fields[0].arguments,
        vec![ArgumentToken::QuotedString("C++".into())]
    );
    assert_eq!(
        first_fields[1].arguments,
        vec![ArgumentToken::QuotedString(multiline_snippet.into())]
    );
    assert_eq!(reloaded.file.entity.blocks[1].children.len(), 1);

    let search_hits = core
        .list_entities(&EntityFilter {
            search_query: Some("main()".into()),
            ..EntityFilter::default()
        })
        .expect("FTS search across code body");
    assert_eq!(search_hits.len(), 1);
    assert_eq!(search_hits[0].id, created.file.entity.id);

    // Structured write-gate must reject language longer than 64 Unicode scalars.
    let mut too_long_language = reloaded.file.clone();
    too_long_language.entity.blocks[0].children[0] = BlockMember::Field(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![ArgumentToken::QuotedString("x".repeat(65))],
        name: "language".into(),
        span: None,
    });
    assert!(matches!(
        core.save_entity(&too_long_language, &reloaded.revision),
        Err(CoreError::SchemaValidationFailed { .. })
    ));

    // Structured write-gate must reject a code block missing required `body`.
    let mut missing_body = reloaded.file;
    missing_body.entity.blocks[1].children.clear();
    assert!(matches!(
        core.save_entity(&missing_body, &reloaded.revision),
        Err(CoreError::SchemaValidationFailed { .. })
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn code_block_enforces_unicode_scalar_bounds_crlf_and_layer1_forbidden_scalars() {
    let vault_dir = unique_temp_dir("code-block-bounds");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_core_plugins_dir(&core_plugins_dir())
        .expect("core plugins must load");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("empty vault must open");

    let created = core
        .create_entity(&sample_code_blocks_request("fn main() {}"))
        .expect("create initial code block entity");

    // Exact 64 multi-byte UTF-8 scalars (128 bytes) and CRLF code body round-trip cleanly.
    let mut exact_unicode_language = created.file;
    let max_scalars_language = "é".repeat(64);
    let crlf_snippet = "line1\r\n\tline2\r\n";
    exact_unicode_language.entity.blocks[0].children[0] = BlockMember::Field(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![ArgumentToken::QuotedString(max_scalars_language.clone())],
        name: "language".into(),
        span: None,
    });
    exact_unicode_language.entity.blocks[0].children[1] = BlockMember::Field(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![ArgumentToken::QuotedString(crlf_snippet.into())],
        name: "body".into(),
        span: None,
    });
    let saved_unicode = core
        .save_entity(&exact_unicode_language, &created.revision)
        .expect("64 multi-byte UTF-8 scalars and CRLF body must save");
    assert!(saved_unicode.validation.is_conformant());
    let reloaded_unicode = core
        .get_entity(&saved_unicode.file.entity.id)
        .expect("reload CRLF code block");
    let reloaded_fields: Vec<&FieldNode> = reloaded_unicode.file.entity.blocks[0]
        .children
        .iter()
        .filter_map(|member| match member {
            BlockMember::Field(field) => Some(field),
            BlockMember::SubBlock(_) => None,
        })
        .collect();
    assert_eq!(
        reloaded_fields[0].arguments,
        vec![ArgumentToken::QuotedString(max_scalars_language)]
    );
    assert_eq!(
        reloaded_fields[1].arguments,
        vec![ArgumentToken::QuotedString(crlf_snippet.into())]
    );

    // Layer 1 serializer rejects forbidden control/BOM scalars in code.body.
    for forbidden in ["bad\0nul", "ansi\x1b[31m", "\u{FEFF}bom"] {
        let mut forbidden_body = reloaded_unicode.file.clone();
        forbidden_body.entity.blocks[1].children[0] = BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(forbidden.into())],
            name: "body".into(),
            span: None,
        });
        assert!(
            matches!(
                core.save_entity(&forbidden_body, &reloaded_unicode.revision),
                Err(CoreError::NomBase(_))
            ),
            "forbidden NOM scalar must be rejected in code.body"
        );
    }

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn image_block_validates_fields_preserves_unknown_fields_and_rebuilds_cleanly() {
    let vault_dir = unique_temp_dir("image-block-conformance");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_core_plugins_dir(&core_plugins_dir())
        .expect("core plugins must load");
    core.open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open empty vault");

    let created = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: vec![BlockNode {
                attributes: std::collections::BTreeMap::new(),
                children: vec![
                    BlockMember::Field(FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::QuotedString("assets/diagram.png".into())],
                        name: "src".into(),
                        span: None,
                    }),
                    BlockMember::Field(FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::QuotedString("Architecture diagram".into())],
                        name: "alt".into(),
                        span: None,
                    }),
                    BlockMember::Field(FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::QuotedString("System layout".into())],
                        name: "caption".into(),
                        span: None,
                    }),
                    BlockMember::Field(FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::BareWord("left".into())],
                        name: "align".into(),
                        span: None,
                    }),
                    BlockMember::Field(FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::BareWord("medium".into())],
                        name: "width".into(),
                        span: None,
                    }),
                    BlockMember::Field(FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::BareWord("checkerboard".into())],
                        name: "backdrop".into(),
                        span: None,
                    }),
                    BlockMember::Field(FieldNode {
                        argument_spans: Vec::new(),
                        arguments: vec![ArgumentToken::QuotedString("custom-tag".into())],
                        name: "x_custom".into(),
                        span: None,
                    }),
                ],
                directive: "app-media::image".into(),
                id: "imgBlk0001".into(),
                modified: None,
                span: None,
            }],
            directive: "document".into(),
            fields: vec![FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord("0.1.0".into())],
                name: "doc_spec".into(),
                span: None,
            }],
            relative_path: Some("Gallery Notes.nom".into()),
            title: "Gallery Notes".into(),
        })
        .expect("valid image block with unknown NOM-EXT-001 field must save");
    assert!(created.validation.is_conformant());

    let mut invalid_width = created.file.clone();
    invalid_width.entity.blocks[0].children[4] = BlockMember::Field(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![ArgumentToken::BareWord("gigantic".into())],
        name: "width".into(),
        span: None,
    });
    assert!(
        matches!(
            core.save_entity(&invalid_width, &created.revision),
            Err(CoreError::SchemaValidationFailed { .. })
        ),
        "invalid width enum value must be rejected by rulesets/media.nom"
    );

    core.rebuild_index().expect("rebuild index");
    let reloaded = core
        .get_entity(&created.file.entity.id)
        .expect("reload image document after rebuild");
    let field_names: Vec<&str> = reloaded.file.entity.blocks[0]
        .children
        .iter()
        .filter_map(|member| match member {
            BlockMember::Field(field) => Some(field.name.as_str()),
            BlockMember::SubBlock(_) => None,
        })
        .collect();
    assert_eq!(
        field_names,
        vec!["src", "alt", "caption", "align", "width", "backdrop", "x_custom"]
    );

    // Disabling optional Core app-media removes app-media::audio, app-media::image, and
    // app-media::video from CompiledRegistry, deactivates app-gallery, and preserves blocks losslessly.
    let settings_file = vault_dir
        .join(".stratomicon")
        .join(LOCAL_SETTINGS_FILE_NAME);
    core.configure_settings_path(&settings_file)
        .expect("configure settings path");
    let disabled_media = core
        .set_plugin_enabled("app-media", false)
        .expect("disabling optional app-media must succeed");
    assert!(!disabled_media.active);
    assert!(
        !core
            .ruleset_registry()
            .block_rules_for_entity("document")
            .into_iter()
            .any(|rule| rule.directive() == "app-media::audio"
                || rule.directive() == "app-media::image"
                || rule.directive() == "app-media::video"),
        "disabling app-media must unload app-media::audio, app-media::image, and app-media::video rulesets"
    );
    let gallery_after = core
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "app-gallery")
        .expect("app-gallery descriptor");
    assert_eq!(
        gallery_after.status,
        stratomicon_core::PluginStatus::DisabledByDependency
    );
    let reloaded_without_media = core.get_entity(&created.file.entity.id).expect(
        "existing document with app-media::image must stay readable when app-media is disabled",
    );
    assert_eq!(
        reloaded_without_media.file.entity.blocks[0].directive,
        "app-media::image"
    );
    assert!(reloaded_without_media.validation.is_conformant());

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn strat_doc_0_3_0_list_and_divider_blocks_validate_index_round_trip_and_preserve_unknown_fields() {
    let vault_dir = unique_temp_dir("list-divider");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_core_plugins_dir(&core_plugins_dir())
        .expect("core plugins must load");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("seeded vault must open");

    let list_block = BlockNode {
        attributes: std::collections::BTreeMap::new(),
        children: vec![
            BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![
                    ArgumentToken::BareWord("0".into()),
                    ArgumentToken::BareWord("unchecked".into()),
                    ArgumentToken::QuotedString("Review [[4wElC0mE1a|Welcome]]".into()),
                ],
                name: "item".into(),
                span: None,
            }),
            BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![
                    ArgumentToken::BareWord("1".into()),
                    ArgumentToken::BareWord("ordered".into()),
                    ArgumentToken::QuotedString("Nested **detail**".into()),
                ],
                name: "item".into(),
                span: None,
            }),
            BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![
                    ArgumentToken::BareWord("1".into()),
                    ArgumentToken::BareWord("checked".into()),
                    ArgumentToken::QuotedString("Verified step".into()),
                ],
                name: "item".into(),
                span: None,
            }),
            BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![
                    ArgumentToken::BareWord("6".into()),
                    ArgumentToken::BareWord("bullet".into()),
                    ArgumentToken::QuotedString("Max depth item".into()),
                ],
                name: "item".into(),
                span: None,
            }),
            BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::QuotedString("keep-list-ext".into())],
                name: "x_custom".into(),
                span: None,
            }),
        ],
        directive: "list".into(),
        id: "lSt001".into(),
        modified: None,
        span: None,
    };
    let divider_block = BlockNode {
        attributes: std::collections::BTreeMap::new(),
        children: Vec::new(),
        directive: "divider".into(),
        id: "dIv001".into(),
        modified: None,
        span: None,
    };
    let divider_with_ext = BlockNode {
        attributes: std::collections::BTreeMap::new(),
        children: vec![BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString("keep-div-ext".into())],
            name: "x_hint".into(),
            span: None,
        })],
        directive: "divider".into(),
        id: "dIv002".into(),
        modified: None,
        span: None,
    };

    let created = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: vec![list_block, divider_block, divider_with_ext],
            directive: "document".into(),
            fields: vec![FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord("0.1.0".into())],
                name: "doc_spec".into(),
                span: None,
            }],
            relative_path: Some("notes/List and divider.nom".into()),
            title: "List and divider".into(),
        })
        .expect("document with list and divider blocks must create cleanly");
    assert!(
        created.validation.is_conformant(),
        "list and divider document must be Layer-2-conformant: {:?}",
        created.validation.diagnostics
    );
    assert!(
        created.raw_nom.contains("    divider dIv001 "),
        "canonical raw .nom must serialize empty divider block"
    );
    assert!(
        created.outgoing_links.iter().any(|link| {
            link.link_kind == LinkKind::Inline
                && link.source_block_path.as_deref() == Some("lSt001")
                && link.source_field == "item"
                && link.target_entity_id == "4wElC0mE1a"
        }),
        "inline link inside list item must be indexed in SQLite"
    );

    // SQLite rebuild parity preserves list items, links, empty divider, and unknown fields.
    core.rebuild_index().expect("rebuild index must succeed");
    let reloaded = core
        .get_entity(&created.file.entity.id)
        .expect("reloaded entity must match after SQLite rebuild");
    assert_eq!(reloaded.file.entity.blocks.len(), 3);
    assert_eq!(reloaded.file.entity.blocks[0].directive, "list");
    assert_eq!(reloaded.file.entity.blocks[1].directive, "divider");
    assert_eq!(
        reloaded.file.entity.blocks[1].children,
        Vec::new(),
        "empty divider block must retain zero child members after SQLite rebuild"
    );
    assert_eq!(reloaded.file.entity.blocks[2].children.len(), 1);
    assert!(
        reloaded
            .outgoing_links
            .iter()
            .any(|link| link.target_entity_id == "4wElC0mE1a"),
        "list item inline link must survive full SQLite rebuild"
    );

    // Layer 2 write-gate rejects invalid item kind, out-of-range depth (< 0 or > 6),
    // wrong arity, wrong token form, excessive items, and disallowed sub-blocks on divider.
    let mut invalid_kind = reloaded.file.clone();
    invalid_kind.entity.blocks[0].children[0] = BlockMember::Field(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![
            ArgumentToken::BareWord("0".into()),
            ArgumentToken::BareWord("roman".into()),
            ArgumentToken::QuotedString("Invalid kind".into()),
        ],
        name: "item".into(),
        span: None,
    });
    assert!(
        matches!(
            core.save_entity(&invalid_kind, &reloaded.revision),
            Err(CoreError::SchemaValidationFailed { .. })
        ),
        "invalid list item kind enum must fail Layer 2 write-gate"
    );

    let mut invalid_depth_high = reloaded.file.clone();
    invalid_depth_high.entity.blocks[0].children[0] = BlockMember::Field(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![
            ArgumentToken::BareWord("7".into()),
            ArgumentToken::BareWord("bullet".into()),
            ArgumentToken::QuotedString("Too deep".into()),
        ],
        name: "item".into(),
        span: None,
    });
    assert!(
        matches!(
            core.save_entity(&invalid_depth_high, &reloaded.revision),
            Err(CoreError::SchemaValidationFailed { .. })
        ),
        "list item depth > 6 must fail Layer 2 write-gate"
    );

    let mut invalid_depth_negative = reloaded.file.clone();
    invalid_depth_negative.entity.blocks[0].children[0] = BlockMember::Field(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![
            ArgumentToken::BareWord("-1".into()),
            ArgumentToken::BareWord("bullet".into()),
            ArgumentToken::QuotedString("Negative depth".into()),
        ],
        name: "item".into(),
        span: None,
    });
    assert!(
        matches!(
            core.save_entity(&invalid_depth_negative, &reloaded.revision),
            Err(CoreError::SchemaValidationFailed { .. })
        ),
        "negative list item depth must fail Layer 2 write-gate"
    );

    let mut missing_kind_arg = reloaded.file.clone();
    missing_kind_arg.entity.blocks[0].children[0] = BlockMember::Field(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![
            ArgumentToken::BareWord("0".into()),
            ArgumentToken::QuotedString("Missing kind slot".into()),
        ],
        name: "item".into(),
        span: None,
    });
    assert!(
        matches!(
            core.save_entity(&missing_kind_arg, &reloaded.revision),
            Err(CoreError::SchemaValidationFailed { .. })
        ),
        "legacy 2-arg list item missing kind slot must fail Layer 2 write-gate"
    );

    let mut invalid_depth_token_form = reloaded.file.clone();
    invalid_depth_token_form.entity.blocks[0].children[0] = BlockMember::Field(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![
            ArgumentToken::QuotedString("0".into()),
            ArgumentToken::BareWord("bullet".into()),
            ArgumentToken::QuotedString("Quoted depth rejected".into()),
        ],
        name: "item".into(),
        span: None,
    });
    assert!(
        matches!(
            core.save_entity(&invalid_depth_token_form, &reloaded.revision),
            Err(CoreError::SchemaValidationFailed { .. })
        ),
        "quoted list depth token must fail Layer 2 write-gate (requires BareWord int)"
    );

    let mut invalid_kind_token_form = reloaded.file.clone();
    invalid_kind_token_form.entity.blocks[0].children[0] = BlockMember::Field(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![
            ArgumentToken::BareWord("0".into()),
            ArgumentToken::QuotedString("unchecked".into()),
            ArgumentToken::QuotedString("Quoted kind rejected".into()),
        ],
        name: "item".into(),
        span: None,
    });
    assert!(
        matches!(
            core.save_entity(&invalid_kind_token_form, &reloaded.revision),
            Err(CoreError::SchemaValidationFailed { .. })
        ),
        "quoted list item kind token must fail Layer 2 write-gate (requires BareWord enum)"
    );

    let mut excessive_items = reloaded.file.clone();
    excessive_items.entity.blocks[0].children = (0..257)
        .map(|index| {
            BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![
                    ArgumentToken::BareWord("0".into()),
                    ArgumentToken::BareWord("bullet".into()),
                    ArgumentToken::QuotedString(format!("Item {index}")),
                ],
                name: "item".into(),
                span: None,
            })
        })
        .collect();
    assert!(
        matches!(
            core.save_entity(&excessive_items, &reloaded.revision),
            Err(CoreError::SchemaValidationFailed { .. })
        ),
        "list block exceeding 256 items must fail Layer 2 write-gate"
    );

    let mut invalid_divider_sub = reloaded.file.clone();
    invalid_divider_sub.entity.blocks[1]
        .children
        .push(BlockMember::SubBlock(BlockNode {
            attributes: std::collections::BTreeMap::new(),
            children: Vec::new(),
            directive: "nested".into(),
            id: "sUb001".into(),
            modified: None,
            span: None,
        }));
    assert!(
        matches!(
            core.save_entity(&invalid_divider_sub, &reloaded.revision),
            Err(CoreError::SchemaValidationFailed { .. })
        ),
        "divider must reject nested sub-blocks (sub_blocks closed)"
    );

    // Template entity containing both mixed list and divider blocks creates and validates cleanly.
    let created_template = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: vec![
                BlockNode {
                    attributes: std::collections::BTreeMap::new(),
                    children: vec![
                        BlockMember::Field(FieldNode {
                            argument_spans: Vec::new(),
                            arguments: vec![
                                ArgumentToken::BareWord("0".into()),
                                ArgumentToken::BareWord("unchecked".into()),
                                ArgumentToken::QuotedString("Template task".into()),
                            ],
                            name: "item".into(),
                            span: None,
                        }),
                        BlockMember::Field(FieldNode {
                            argument_spans: Vec::new(),
                            arguments: vec![
                                ArgumentToken::BareWord("1".into()),
                                ArgumentToken::BareWord("ordered".into()),
                                ArgumentToken::QuotedString("Template ordered substep".into()),
                            ],
                            name: "item".into(),
                            span: None,
                        }),
                    ],
                    directive: "list".into(),
                    id: "tLst01".into(),
                    modified: None,
                    span: None,
                },
                BlockNode {
                    attributes: std::collections::BTreeMap::new(),
                    children: Vec::new(),
                    directive: "divider".into(),
                    id: "tDiv01".into(),
                    modified: None,
                    span: None,
                },
            ],
            directive: "template".into(),
            fields: vec![
                FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("0.1.0".into())],
                    name: "template_spec".into(),
                    span: None,
                },
                FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("document".into())],
                    name: "target_entity".into(),
                    span: None,
                },
            ],
            relative_path: Some("templates/Outline template.nom".into()),
            title: "Outline template".into(),
        })
        .expect("template with list and divider blocks must create cleanly");
    assert!(
        created_template.validation.is_conformant(),
        "template containing list and divider must be Layer-2-conformant: {:?}",
        created_template.validation.diagnostics
    );

    // Deleting divider records a NOM Sync tombstone cleanly.
    let mut after_delete = reloaded.file.clone();
    after_delete.entity.blocks.remove(1);
    let saved_after_delete = core
        .save_entity(&after_delete, &reloaded.revision)
        .expect("removing divider block must succeed");
    assert!(
        saved_after_delete
            .file
            .deleted
            .iter()
            .any(|record| record.block_id == "dIv001"),
        "removing divider block must emit a NOM Sync tombstone"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn strat_doc_0_3_0_document_aliases_validate_index_patch_and_rebuild() {
    let vault_dir = unique_temp_dir("doc-aliases");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_core_plugins_dir(&core_plugins_dir())
        .expect("core plugins must load");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("seeded vault must open");

    // 1. Active schema declares optional `aliases` on `document` only (not `template`).
    let schema = core.ruleset_registry();
    let doc_rule = schema
        .entity_rule("document")
        .expect("document entity_rule must exist");
    let aliases_rule = doc_rule
        .field_by_name("aliases")
        .expect("document entity_rule must declare optional `aliases` field");
    assert_eq!(aliases_rule.min_occurrences(), 0);
    assert_eq!(aliases_rule.max_occurrences(), 1);
    let rest_arg = aliases_rule
        .rest_arg()
        .expect("aliases field must use variadic `arg rest`");
    assert_eq!(
        rest_arg.kind(),
        ArgSlotKind::Rest {
            max_args: 64,
            min_args: 1,
        }
    );
    assert_eq!(
        rest_arg.length_range(),
        Some(LengthRange { max: 128, min: 1 })
    );
    let template_rule = schema
        .entity_rule("template")
        .expect("template entity_rule must exist");
    assert!(
        template_rule.field_by_name("aliases").is_none(),
        "template entity_rule must not declare `aliases` (documents only)"
    );

    // 2. Create document with multi-word and colon-containing aliases, verify canonical .nom + SQLite + VaultQuery.
    let created = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: vec![BlockNode {
                attributes: std::collections::BTreeMap::new(),
                children: vec![BlockMember::Field(FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::QuotedString(
                        "Defense council overview.".into(),
                    )],
                    name: "body".into(),
                    span: None,
                })],
                directive: "text".into(),
                id: "tXt001".into(),
                modified: None,
                span: None,
            }],
            directive: "document".into(),
            fields: vec![
                FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("0.1.0".into())],
                    name: "doc_spec".into(),
                    span: None,
                },
                FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![
                        ArgumentToken::QuotedString("Rat von Alkara".into()),
                        ArgumentToken::QuotedString("English Original: Space Marines".into()),
                    ],
                    name: "aliases".into(),
                    span: None,
                },
            ],
            relative_path: Some("factions/Alkara Verteidigungsrat.nom".into()),
            title: "Alkara Verteidigungsrat".into(),
        })
        .expect("document with valid aliases must create cleanly");
    assert!(
        created.validation.is_conformant(),
        "document with valid aliases must be Layer-2-conformant: {:?}",
        created.validation.diagnostics
    );
    assert!(
        created
            .raw_nom
            .contains("    aliases \"Rat von Alkara\" \"English Original: Space Marines\""),
        "canonical .nom must serialize aliases direct field"
    );
    let entity_id = created.file.entity.id.clone();
    let initial_block_modified = created.file.entity.blocks[0].modified;

    // SQLite FTS search and EntitySummary.fields expose aliases automatically.
    let fts_matches = core
        .list_entities(&EntityFilter {
            search_query: Some("Rat von Alkara".into()),
            ..EntityFilter::default()
        })
        .expect("FTS alias search must succeed");
    assert_eq!(fts_matches.len(), 1);
    assert_eq!(fts_matches[0].id, entity_id);
    assert!(
        fts_matches[0].fields.iter().any(|field| {
            field.name == "aliases"
                && field.arguments
                    == vec![
                        ArgumentToken::QuotedString("Rat von Alkara".into()),
                        ArgumentToken::QuotedString("English Original: Space Marines".into()),
                    ]
        }),
        "EntitySummary.fields must carry indexed aliases arguments"
    );

    let query_result = core
        .query_vault(&VaultQuery {
            filter: Some(QueryFilter::Field {
                arg_index: None,
                block_directive: None,
                case_sensitive: Some(false),
                field: "aliases".into(),
                op: FieldFilterOp::Eq,
                value: Some(QueryValue::String("rat von alkara".into())),
                values: None,
            }),
            pagination: QueryPagination::default(),
            select_block_fields: None,
            select_fields: None,
            sort: Vec::new(),
            target: QueryTarget::Entities,
        })
        .expect("VaultQuery on aliases field must succeed");
    assert_eq!(query_result.total_count, 1);

    // 3. Granular OCC set_entity_field and remove_entity_field preserve untouched blocks and NOM Sync stamps.
    let patched = core
        .set_entity_field(&SetEntityFieldRequest {
            change_group_id: None,
            dry_run: false,
            entity_id: entity_id.clone(),
            expected_revision: created.revision.clone(),
            field: "aliases".into(),
            value: vec![
                ArgumentToken::QuotedString("Rat von Alkara".into()),
                ArgumentToken::QuotedString("Space Marines".into()),
            ],
        })
        .expect("set_entity_field on aliases must succeed");
    let after_patch = core.get_entity(&entity_id).expect("reload patched entity");
    assert_eq!(
        after_patch.file.entity.blocks[0].modified, initial_block_modified,
        "updating direct entity aliases must not advance unchanged block modified timestamp"
    );
    assert!(after_patch.validation.is_conformant());

    let removed = core
        .remove_entity_field(&RemoveEntityFieldRequest {
            change_group_id: None,
            dry_run: false,
            entity_id: entity_id.clone(),
            expected_revision: patched.revision.clone(),
            field: "aliases".into(),
        })
        .expect("remove_entity_field on aliases must succeed");
    let after_remove = core.get_entity(&entity_id).expect("reload after remove");
    assert!(
        after_remove
            .file
            .entity
            .fields
            .iter()
            .all(|field| field.name != "aliases"),
        "removing aliases must omit the field completely"
    );

    // 4. Exact 128-scalar multi-byte Unicode alias succeeds and survives SQLite rebuild.
    let max_unicode_alias: String = "ä".repeat(128);
    let restored = core
        .set_entity_field(&SetEntityFieldRequest {
            change_group_id: None,
            dry_run: false,
            entity_id: entity_id.clone(),
            expected_revision: removed.revision.clone(),
            field: "aliases".into(),
            value: vec![
                ArgumentToken::QuotedString("Rat von Alkara".into()),
                ArgumentToken::QuotedString(max_unicode_alias.clone()),
            ],
        })
        .expect("128-scalar multi-byte alias must satisfy bounds");

    core.rebuild_index().expect("rebuild index must succeed");
    let rebuilt_matches = core
        .list_entities(&EntityFilter {
            search_query: Some("Rat von Alkara".into()),
            ..EntityFilter::default()
        })
        .expect("search after rebuild must succeed");
    assert_eq!(rebuilt_matches.len(), 1);
    assert_eq!(rebuilt_matches[0].id, entity_id);
    let rebuilt_entity = core.get_entity(&entity_id).expect("rebuilt entity");

    // 5. Negative Layer 2 write-gate bounds (empty, > 128 scalars, > 64 args, bare word, duplicate statement).
    let empty_err = core.set_entity_field(&SetEntityFieldRequest {
        change_group_id: None,
        dry_run: false,
        entity_id: entity_id.clone(),
        expected_revision: restored.revision.clone(),
        field: "aliases".into(),
        value: vec![ArgumentToken::QuotedString(String::new())],
    });
    assert!(
        matches!(empty_err, Err(CoreError::SchemaValidationFailed { .. })),
        "empty alias string must fail Layer 2 write-gate: {empty_err:?}"
    );

    let too_long_err = core.set_entity_field(&SetEntityFieldRequest {
        change_group_id: None,
        dry_run: false,
        entity_id: entity_id.clone(),
        expected_revision: restored.revision.clone(),
        field: "aliases".into(),
        value: vec![ArgumentToken::QuotedString("ä".repeat(129))],
    });
    assert!(
        matches!(too_long_err, Err(CoreError::SchemaValidationFailed { .. })),
        "129-scalar alias must fail Layer 2 write-gate: {too_long_err:?}"
    );

    let too_many_err = core.set_entity_field(&SetEntityFieldRequest {
        change_group_id: None,
        dry_run: false,
        entity_id: entity_id.clone(),
        expected_revision: restored.revision.clone(),
        field: "aliases".into(),
        value: (0..65)
            .map(|index| ArgumentToken::QuotedString(format!("Alias {index}")))
            .collect(),
    });
    assert!(
        too_many_err.is_err(),
        "65 aliases must be rejected by statement/ruleset bounds: {too_many_err:?}"
    );

    let bare_word_err = core.set_entity_field(&SetEntityFieldRequest {
        change_group_id: None,
        dry_run: false,
        entity_id: entity_id.clone(),
        expected_revision: restored.revision.clone(),
        field: "aliases".into(),
        value: vec![ArgumentToken::BareWord("SpaceMarines".into())],
    });
    assert!(
        matches!(bare_word_err, Err(CoreError::SchemaValidationFailed { .. })),
        "bare-word alias token must fail Layer 2 write-gate: {bare_word_err:?}"
    );

    let mut duplicate_aliases_file = rebuilt_entity.file.clone();
    duplicate_aliases_file.entity.fields.push(FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![ArgumentToken::QuotedString("Duplicate stmt".into())],
        name: "aliases".into(),
        span: None,
    });
    let dup_err = core.save_entity(&duplicate_aliases_file, &rebuilt_entity.revision);
    assert!(
        matches!(dup_err, Err(CoreError::SchemaValidationFailed { .. })),
        "duplicate aliases statements must fail Layer 2 cardinality 0..=1: {dup_err:?}"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn optional_core_app_table_validates_indexes_links_and_degrades_when_disabled() {
    let vault_dir = unique_temp_dir("app-table-e2e");
    fs::create_dir_all(&vault_dir).expect("create temp vault");
    fs::write(
        vault_dir.join("Alkara Prime.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "document 4pLnAlK001 2026-12-27T00:00:00Z {\n",
            "    doc_spec 0.1.0\n",
            "    properties prop01 2026-12-27T00:00:00Z {\n",
            "        typ \"Planet\"\n",
            "        sektor \"Alkara\"\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write target planet");
    fs::write(
        vault_dir.join("Alkara Sektor.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "document 4sEkAlK001 2026-12-27T00:00:00Z {\n",
            "    doc_spec 0.1.0\n",
            "    app-table::table tbl001 2026-12-27T00:00:00Z {\n",
            "        caption \"Sector overview\"\n",
            "        header \"World\" \"Type\" \"Population\"\n",
            "        align left center right\n",
            "        row \"[[4pLnAlK001|Alkara Prime]]\" \"**Capital**\" \"4200000\"\n",
            "    }\n",
            "    app-table::table inf001 2026-12-27T00:00:00Z {\n",
            "        align left right\n",
            "        row \"Capital\" \"[[4pLnAlK001|Alkara Prime]]\"\n",
            "    }\n",
            "    app-table::query qry001 2026-12-27T00:00:00Z {\n",
            "        caption \"Indexed sector worlds\"\n",
            "        target entities\n",
            "        entity_type document\n",
            "        links_to self\n",
            "        where properties.sektor eq \"Alkara\"\n",
            "        where properties.typ exists\n",
            "        column title \"World\" left link\n",
            "        column properties.typ \"Type\" center badge\n",
            "        sort properties.typ asc\n",
            "        limit 25\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write sector document");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_core_plugins_dir(&core_plugins_dir())
        .expect("load core plugins including app-table");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let sector = core.get_entity("4sEkAlK001").expect("load sector entity");
    assert!(
        sector.validation.is_conformant() && sector.validation.diagnostics.is_empty(),
        "headered table, header-less infobox, and query table must pass Layer 2 validation: {:?}",
        sector.validation.diagnostics
    );
    assert!(
        sector
            .outgoing_links
            .iter()
            .any(|link| link.target_entity_id == "4pLnAlK001"),
        "inline [[entityId|label]] links inside app-table::table cells must index into links table"
    );

    let fts_hits = core
        .list_entities(&EntityFilter {
            search_query: Some("Capital".into()),
            ..EntityFilter::default()
        })
        .expect("FTS search inside table cell");
    assert!(
        fts_hits.iter().any(|summary| summary.id == "4sEkAlK001"),
        "table cell text must be searchable via SQLite FTS5"
    );

    // Disabling optional Core app-table removes its ruleset while keeping existing files readable.
    let disabled = core
        .set_plugin_enabled("app-table", false)
        .expect("optional app-table must disable cleanly");
    assert!(!disabled.active);
    assert!(
        core.ruleset_registry()
            .block_rules_for_entity("document")
            .into_iter()
            .all(|rule| rule.namespace() != "app-table"),
        "disabling app-table must remove its block rules from CompiledRegistry"
    );
    let still_readable = core
        .get_entity("4sEkAlK001")
        .expect("disabled app-table blocks must remain losslessly readable");
    assert_eq!(still_readable.file.entity.blocks.len(), 3);

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn optional_core_app_infobox_validates_embeds_queries_and_degrades_when_disabled() {
    use stratomicon_core::{
        BlockFieldProjection, FieldFilterOp, QueryFilter, QueryResultItem, QueryValue, VaultQuery,
    };
    use stratomicon_ruleset::DiagnosticCode;

    let vault_dir = unique_temp_dir("app-infobox-e2e");
    fs::create_dir_all(&vault_dir).expect("create temp vault");
    fs::write(
        vault_dir.join("Alkara Capital.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "document 5cApAlK001 2027-01-01T00:00:00Z {\n",
            "    doc_spec 0.1.0\n",
            "    text t1 2027-01-01T00:00:00Z {\n",
            "        body \"Capital city of Alkara.\"\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write target document");
    fs::write(
        vault_dir.join("Alkara Realm.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "document 5rLmAlK001 2027-01-01T00:00:00Z {\n",
            "    doc_spec 0.1.0\n",
            "    app-infobox::infobox ib0001 2027-01-01T00:00:00Z fixed=top {\n",
            "        header hdr {\n",
            "            title \"Kingdom of Alkara\"\n",
            "            subtitle \"Western Marches\"\n",
            "            badge \"Active\"\n",
            "            badge_tone success\n",
            "            layout split-right\n",
            "            accent accent\n",
            "        }\n",
            "        slot sl1 {\n",
            "            caption \"Coat of arms\"\n",
            "            app-media::image img1 {\n",
            "                src \"assets/alkara-crest.png\"\n",
            "            }\n",
            "        }\n",
            "        slot sl2 {\n",
            "            placement body\n",
            "            mermaid::diagram m1 {\n",
            "                code \"graph TD; Crown-->Council;\"\n",
            "            }\n",
            "        }\n",
            "        section sec1 {\n",
            "            title \"Politics\"\n",
            "        }\n",
            "        region \"Alkara\"\n",
            "        capital \"[[5cApAlK001|Alkara Capital]]\"\n",
            "        languages \"Common\" \"High Alkaran\"\n",
            "        labels lbl {\n",
            "            region \"Region / Territory\"\n",
            "        }\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write infobox document");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_core_plugins_dir(&core_plugins_dir())
        .expect("load core plugins including app-infobox");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let realm = core.get_entity("5rLmAlK001").expect("load realm entity");
    assert!(
        realm.validation.is_conformant() && realm.validation.diagnostics.is_empty(),
        "app-infobox with embedded app-media::image and inactive external mermaid::diagram must validate cleanly: {:?}",
        realm.validation.diagnostics
    );
    assert_eq!(
        realm.file.entity.blocks[0]
            .attributes
            .get("fixed")
            .map(String::as_str),
        Some("top"),
        "fixed=top header attribute must survive lossless parse"
    );
    assert!(
        realm
            .outgoing_links
            .iter()
            .any(|link| link.target_entity_id == "5cApAlK001" && link.source_field == "capital"),
        "inline [[entityId|label]] inside app-infobox row must index into links table"
    );

    // Direct top-level rows on app-infobox::infobox must be natively queryable and projectable via VaultQuery.
    let query_result = core
        .query_vault(&VaultQuery {
            filter: Some(QueryFilter::Field {
                arg_index: None,
                block_directive: Some("app-infobox::infobox".to_owned()),
                case_sensitive: None,
                field: "region".to_owned(),
                op: FieldFilterOp::Eq,
                value: Some(QueryValue::String("Alkara".to_owned())),
                values: None,
            }),
            select_block_fields: Some(vec![BlockFieldProjection {
                block_directive: "app-infobox::infobox".to_owned(),
                fields: Some(vec!["region".to_owned(), "languages".to_owned()]),
            }]),
            ..VaultQuery::default()
        })
        .expect("VaultQuery over app-infobox::infobox fields must succeed");
    assert_eq!(query_result.items.len(), 1);
    let entity_hit = match &query_result.items[0] {
        QueryResultItem::Entity(hit) => Some(hit),
        QueryResultItem::Block(_) => None,
    }
    .expect("expected entity query hit");
    assert_eq!(entity_hit.id, "5rLmAlK001");
    let projected = entity_hit
        .block_fields
        .first()
        .expect("projected app-infobox::infobox block fields");
    assert_eq!(projected.block_directive, "app-infobox::infobox");
    assert!(
        projected.fields.iter().any(|field| field.name == "region"),
        "projected block fields must contain region"
    );
    assert!(
        projected
            .fields
            .iter()
            .any(|field| field.name == "languages" && field.arguments.len() == 2),
        "projected block fields must preserve multi-value arg rest rows"
    );

    // Invalid embedded app-media::image missing required `src` must emit a diagnostic anchored at the nested child path.
    let bad_embed_nom = concat!(
        "NOM 1.0.0\n\n",
        "document 5bAdIbX001 2027-01-01T00:00:00Z {\n",
        "    doc_spec 0.1.0\n",
        "    app-infobox::infobox ib1 2027-01-01T00:00:00Z {\n",
        "        slot sl1 {\n",
        "            app-media::image img_bad {\n",
        "            }\n",
        "        }\n",
        "    }\n",
        "}\n",
    );
    let bad_report = CoreApi::validate_nom_with_registry(bad_embed_nom, core.ruleset_registry())
        .expect("valid L1");
    assert!(
        bad_report.diagnostics.iter().any(|diag| {
            diag.code == DiagnosticCode::MissingRequiredField
                && diag.address == "5bAdIbX001:ib1:sl1:img_bad"
        }),
        "embedded app-media::image missing src must emit MissingRequiredField at nested address; got {:?}",
        bad_report.diagnostics
    );

    // Disabling optional Core app-infobox removes its ruleset while keeping existing files readable.
    let disabled = core
        .set_plugin_enabled("app-infobox", false)
        .expect("optional app-infobox must disable cleanly");
    assert!(!disabled.active);
    assert!(
        core.ruleset_registry()
            .block_rules_for_entity("document")
            .into_iter()
            .all(|rule| rule.namespace() != "app-infobox"),
        "disabling app-infobox must remove its block rules from CompiledRegistry"
    );
    let still_readable = core
        .get_entity("5rLmAlK001")
        .expect("disabled app-infobox blocks must remain losslessly readable");
    assert_eq!(still_readable.file.entity.blocks.len(), 1);

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn strat_doc_template_default_folder_and_stub_hydration_preserve_id_and_backlinks() {
    let bare_field = |name: &str, value: &str| FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![ArgumentToken::BareWord(value.to_string())],
        name: name.to_string(),
        span: None,
    };
    let quoted_field = |name: &str, value: &str| FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![ArgumentToken::QuotedString(value.to_string())],
        name: name.to_string(),
        span: None,
    };
    let make_block = |directive: &str, id: &str, children: Vec<BlockMember>| BlockNode {
        attributes: std::collections::BTreeMap::new(),
        children,
        directive: directive.to_string(),
        id: id.to_string(),
        modified: None,
        span: None,
    };

    let vault_dir = unique_temp_dir("strat_doc_stub_template_hydration");
    fs::create_dir_all(vault_dir.join("templates")).expect("create templates dir");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_core_plugins_dir(&core_plugins_dir())
        .expect("load core plugins including app-docs");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    // 1. Template entity with default_folder + title_pattern validates cleanly and indexes onto EntitySummary.
    let template_detail = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            directive: "template".to_string(),
            title: "Planet".to_string(),
            relative_path: Some("templates/Planet.nom".to_string()),
            fields: vec![
                bare_field("template_spec", "0.1.0"),
                bare_field("target_entity", "document"),
                quoted_field("default_folder", "planets"),
                quoted_field("title_pattern", "{{title}}"),
            ],
            blocks: vec![
                make_block(
                    "properties",
                    "prp001",
                    vec![BlockMember::Field(quoted_field("type", "Planet"))],
                ),
                make_block(
                    "code",
                    "cod001",
                    vec![
                        BlockMember::Field(quoted_field("language", "sql")),
                        BlockMember::Field(quoted_field("body", "SELECT '{{title}}';")),
                    ],
                ),
            ],
        })
        .expect("create Planet template");
    assert!(
        template_detail.validation.is_conformant()
            && template_detail.validation.diagnostics.is_empty(),
        "Planet template with default_folder must pass Layer 2 validation: {:?}",
        template_detail.validation.diagnostics
    );

    let listed_templates = core
        .list_entities(&EntityFilter {
            directive: Some("template".to_string()),
            ..EntityFilter::default()
        })
        .expect("list templates");
    let template_summary = listed_templates
        .iter()
        .find(|summary| summary.id == template_detail.file.entity.id)
        .expect("Planet template summary indexed");
    assert!(
        template_summary.fields.iter().any(|field| {
            field.name == "default_folder"
                && field.arguments.first().map(ArgumentToken::as_str) == Some("planets")
        }),
        "default_folder must be projected onto EntitySummary.fields"
    );

    // 2. Empty and oversized (>256 chars) default_folder fail Layer 2 validation.
    let invalid_empty_folder = core.create_entity(&CreateEntityRequest {
        attributes: std::collections::BTreeMap::new(),
        directive: "template".to_string(),
        title: "InvalidEmptyFolder".to_string(),
        relative_path: Some("templates/InvalidEmptyFolder.nom".to_string()),
        fields: vec![
            bare_field("template_spec", "0.1.0"),
            bare_field("target_entity", "document"),
            quoted_field("default_folder", ""),
        ],
        blocks: vec![],
    });
    assert!(
        invalid_empty_folder.is_err(),
        "empty default_folder must be rejected by Layer 2 length 1..=256 rule"
    );

    let long_folder = "a".repeat(257);
    let invalid_long_folder = core.create_entity(&CreateEntityRequest {
        attributes: std::collections::BTreeMap::new(),
        directive: "template".to_string(),
        title: "InvalidLongFolder".to_string(),
        relative_path: Some("templates/InvalidLongFolder.nom".to_string()),
        fields: vec![
            bare_field("template_spec", "0.1.0"),
            bare_field("target_entity", "document"),
            quoted_field("default_folder", &long_folder),
        ],
        blocks: vec![],
    });
    assert!(
        invalid_long_folder.is_err(),
        "default_folder exceeding 256 scalars must be rejected by Layer 2 rule"
    );

    // 3. Create canonical forward-link stub (block_count == 0) and referencing document.
    let stub = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            directive: "document".to_string(),
            title: "Alkara Prime".to_string(),
            relative_path: Some("Alkara Prime.nom".to_string()),
            fields: vec![bare_field("doc_spec", "0.1.0")],
            blocks: vec![],
        })
        .expect("create forward-link stub");
    let stub_id = stub.file.entity.id.clone();
    assert_eq!(stub.file.entity.blocks.len(), 0);

    let link_body = format!("Capital world: [[{stub_id}]]");
    let sector_doc = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            directive: "document".to_string(),
            title: "Sector Overview".to_string(),
            relative_path: Some("Sector Overview.nom".to_string()),
            fields: vec![bare_field("doc_spec", "0.1.0")],
            blocks: vec![make_block(
                "text",
                "txt001",
                vec![BlockMember::Field(quoted_field("body", &link_body))],
            )],
        })
        .expect("create referencing sector document");
    let sector_id = sector_doc.file.entity.id.clone();

    // 4. Hydrate stub with template blocks + template provenance, then move into default_folder.
    let mut hydrated_file = stub.file.clone();
    hydrated_file
        .entity
        .fields
        .push(bare_field("template", &template_detail.file.entity.id));
    hydrated_file.entity.blocks.push(make_block(
        "properties",
        "b1pRp1",
        vec![
            BlockMember::Field(quoted_field("type", "Planet")),
            BlockMember::Field(quoted_field("name", "Alkara Prime")),
        ],
    ));
    let saved_stub = core
        .save_entity(&hydrated_file, &stub.revision)
        .expect("save hydrated stub blocks");
    let moved_stub = core
        .move_entity(
            &stub_id,
            "planets/Alkara Prime.nom",
            Some(&saved_stub.revision),
        )
        .expect("move hydrated stub into default_folder");

    assert_eq!(moved_stub.file.entity.id, stub_id);
    assert_eq!(moved_stub.relative_path, "planets/Alkara Prime.nom");
    assert_eq!(moved_stub.file.entity.blocks.len(), 1);
    assert!(
        moved_stub
            .backlinks
            .iter()
            .any(|link| link.source_entity_id == sector_id),
        "incoming backlink from Sector Overview must survive stub hydration and move"
    );

    // 5. Full SQLite rebuild parity preserves ID, path, template provenance, and backlinks.
    let _ = core.rebuild_index().expect("rebuild SQLite index");
    let reloaded_stub = core
        .get_entity(&stub_id)
        .expect("reload stub after rebuild");
    assert_eq!(reloaded_stub.relative_path, "planets/Alkara Prime.nom");
    assert_eq!(reloaded_stub.file.entity.blocks.len(), 1);
    assert!(
        reloaded_stub
            .backlinks
            .iter()
            .any(|link| link.source_entity_id == sector_id),
        "backlinks must match after full SQLite index rebuild"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}
