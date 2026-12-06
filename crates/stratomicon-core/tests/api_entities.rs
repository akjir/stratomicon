// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! External integration tests verifying [`CoreApi`] entity lifecycle, invalid `.nom`
//! handling/reconciliation, and raw `.nom` editor formatting options.

#![forbid(unsafe_code)]

mod common;

use std::fs;

use stratomicon_core::{
    ArgumentToken, BlockMember, BlockNode, ConfigScope, ConfigValue, CreateEntityRequest,
    EntityFilter, ExternalFileReconcileOutcome, FieldNode, MutationSource, OpenedVaultFile,
    RawNomSaveResult, VaultFileChangeKind,
};

#[test]
fn core_api_executes_full_entity_move_and_rebuild_lifecycle() {
    let temp_vault = common::unique_temp_vault("lifecycle");
    let mut core = common::core_with_app_plugins();

    let snapshot = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), true)
        .expect("open_vault must seed starter entities from app-base");
    assert_eq!(snapshot.stats.entity_count, 6);
    assert!(snapshot.folders.contains(&"projects".to_owned()));

    let folders = core
        .create_folder("notes/empty-folder")
        .expect("create_folder must succeed via CoreApi");
    assert!(folders.contains(&"notes/empty-folder".to_owned()));
    assert_eq!(
        core.list_folders().expect("list_folders must succeed"),
        folders
    );

    let created = core
        .create_entity(&CreateEntityRequest {
            blocks: Vec::new(),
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
                    arguments: vec![ArgumentToken::BareWord("8tPlT4sK1b".into())],
                    name: "template".into(),
                    span: None,
                },
            ],
            relative_path: Some("notes/API lifecycle.nom".into()),
            title: String::new(),
        })
        .expect("create_entity must succeed");
    assert_eq!(created.relative_path, "notes/API lifecycle.nom");
    assert_eq!(created.title, "API lifecycle");

    let mut edited = created.file.clone();
    edited.entity.blocks.push(BlockNode {
        children: vec![BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(
                "Updated API **body** linking [[4wElC0mE1a]]".into(),
            )],
            name: "body".into(),
            span: None,
        })],
        directive: "text".into(),
        id: "bApILk".into(),
        modified: None,
        span: None,
    });
    let saved = core.save_entity(&edited).expect("save_entity must succeed");
    assert!(saved.raw_nom.contains("Updated API **body**"));
    assert!(!saved.raw_nom.contains("\n    title "));

    let moved = core
        .move_entity(&saved.file.entity.id, "archive/Renamed API lifecycle.nom")
        .expect("move_entity must preserve stable Base62 ID");
    assert_eq!(moved.file.entity.id, saved.file.entity.id);
    assert_eq!(moved.relative_path, "archive/Renamed API lifecycle.nom");
    assert_eq!(moved.title, "Renamed API lifecycle");

    let welcome = core
        .get_entity("4wElC0mE1a")
        .expect("welcome entity must resolve updated backlink path");
    assert!(welcome.backlinks.iter().any(|entry| {
        entry.source_entity_id == moved.file.entity.id
            && entry.source_relative_path == "archive/Renamed API lifecycle.nom"
            && entry.source_title_plain == "Renamed API lifecycle"
    }));

    let raw_saved = core
        .save_raw_nom(&moved.file.entity.id, &moved.raw_nom)
        .expect("save_raw_nom must succeed");
    assert_eq!(raw_saved.file.entity.id, moved.file.entity.id);

    let rebuilt = core.rebuild_index().expect("rebuild_index must succeed");
    assert_eq!(rebuilt.entity_count, snapshot.stats.entity_count + 1);

    let after_delete = core
        .delete_entity(&moved.file.entity.id)
        .expect("delete_entity must succeed");
    assert_eq!(after_delete.entity_count, snapshot.stats.entity_count);

    let _ = fs::remove_dir_all(&temp_vault);
}

#[test]
fn invalid_nom_save_open_validate_and_rebuild_parity() {
    let vault_dir = common::unique_temp_vault("invalid-nom-lifecycle");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let mut core = common::core_with_app_plugins();
    let initial = core
        .open_vault(vault_str, true)
        .expect("starter vault must open");
    let initial_count = initial.stats.entity_count;

    let broken_source =
        "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n    broken_no_arg\n}\n";
    let pre_validation = core
        .validate_raw_nom(Some("Welcome to Stratomicon.nom"), broken_source)
        .expect("validate_raw_nom must succeed");
    assert!(!pre_validation.valid);
    let pre_diag = pre_validation
        .diagnostic
        .expect("Layer 1 syntax error must produce diagnostic");
    assert_eq!(pre_diag.code, "nom_missing_directive_argument");
    assert_eq!(pre_diag.start_line, 4);
    assert_eq!(pre_diag.end_line, 4);

    let invalid_save = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", broken_source)
        .expect("faulty .nom save must succeed");
    assert!(matches!(
        invalid_save,
        RawNomSaveResult::Invalid {
            ref diagnostic,
            ref raw_nom,
            ref relative_path,
            ref stats,
            ref title,
        } if relative_path == "Welcome to Stratomicon.nom"
            && title == "Welcome to Stratomicon"
            && raw_nom == broken_source
            && diagnostic.code == "nom_missing_directive_argument"
            && diagnostic.start_line == 4
            && stats.entity_count == initial_count - 1
    ));
    assert_eq!(
        fs::read_to_string(vault_dir.join("Welcome to Stratomicon.nom")).expect("read disk file"),
        broken_source,
        "faulty .nom bytes must be persisted unmodified on disk"
    );

    let listed = core.list_vault_files().expect("list_vault_files must work");
    let broken_entry = listed
        .iter()
        .find(|entry| entry.relative_path == "Welcome to Stratomicon.nom")
        .expect("invalid .nom file must appear in vault files");
    assert!(broken_entry.is_nom);
    assert!(broken_entry.entity_id.is_none());

    let opened_invalid = core
        .open_vault_file("Welcome to Stratomicon.nom", None)
        .expect("opening invalid .nom must return InvalidNom");
    assert!(matches!(
        opened_invalid,
        OpenedVaultFile::InvalidNom { ref diagnostic, ref raw_nom, .. }
            if diagnostic.code == "nom_missing_directive_argument" && raw_nom == broken_source
    ));

    let rebuilt_stats = core
        .rebuild_index()
        .expect("rebuild_index must skip invalid .nom");
    assert_eq!(rebuilt_stats.entity_count, initial_count - 1);
    let reopened = core
        .open_vault(vault_str, false)
        .expect("vault with invalid .nom must reopen cleanly");
    assert_eq!(reopened.stats, rebuilt_stats);

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn invalid_nom_move_duplicate_id_fix_and_external_corruption_reconcile() {
    let vault_dir = common::unique_temp_vault("invalid-nom-repair");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let mut core = common::core_with_app_plugins();
    let initial = core
        .open_vault(vault_str, true)
        .expect("starter vault must open");
    let initial_count = initial.stats.entity_count;

    let _ = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", "BROKEN_SYNTAX\n")
        .expect("faulty .nom save must succeed");
    let moved_invalid = core
        .move_vault_file("Welcome to Stratomicon.nom", "Broken Welcome.nom")
        .expect("invalid .nom file must move cleanly");
    assert!(moved_invalid.is_nom);
    assert!(moved_invalid.entity_id.is_none());
    assert!(vault_dir.join("Broken Welcome.nom").is_file());

    let remaining_entities = core
        .list_entities(&EntityFilter::default())
        .expect("list valid entities");
    let other_entity_id = remaining_entities
        .first()
        .expect("at least one valid entity remains")
        .id
        .clone();
    let dup_source = format!(
        "NOM 1.0.0\n\ndocument {other_entity_id} 2026-12-06T12:00:00Z {{\n    doc_spec 0.1.0\n}}\n"
    );
    let dup_save = core
        .save_raw_nom_file("Broken Welcome.nom", &dup_source)
        .expect("duplicate ID raw save must persist and return Invalid");
    assert!(matches!(
        dup_save,
        RawNomSaveResult::Invalid { ref diagnostic, .. }
            if diagnostic.code == "duplicate_entity_id" && diagnostic.start_line == 3
    ));

    let fixed_source = "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n    doc_spec 0.1.0\n\n    heading b1hEd1 2026-12-06T12:00:00Z {\n        level 2\n        text \"Fixed\"\n    }\n}\n";
    let fixed_validation = core
        .validate_raw_nom(Some("Broken Welcome.nom"), fixed_source)
        .expect("validate fixed .nom");
    assert!(fixed_validation.valid, "valid .nom must pass Layer 1");
    assert!(fixed_validation.diagnostic.is_none());
    let valid_save = core
        .save_raw_nom_file("Broken Welcome.nom", fixed_source)
        .expect("fixed raw save must succeed");
    assert!(matches!(
        valid_save,
        RawNomSaveResult::Valid { ref detail }
            if detail.file.entity.id == "4wElC0mE1a" && detail.stats.entity_count == initial_count
    ));

    fs::write(vault_dir.join("Broken Welcome.nom"), "BROKEN_EXTERNAL")
        .expect("write external corruption");
    let reconcile = core
        .reconcile_external_file_change("Broken Welcome.nom", MutationSource::FileWatcher)
        .expect("reconcile corrupted .nom must not fail");
    assert!(matches!(
        reconcile,
        ExternalFileReconcileOutcome::FileChanged {
            change_kind: VaultFileChangeKind::Modified,
            ..
        }
    ));
    let reopened_after_external = core
        .open_vault_file("Broken Welcome.nom", None)
        .expect("corrupted file must open as InvalidNom");
    assert!(matches!(
        reopened_after_external,
        OpenedVaultFile::InvalidNom { .. }
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn editor_config_controls_raw_nom_auto_formatting_and_tab_width() {
    let vault_dir = common::unique_temp_vault("editor-format-options");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_str, true)
        .expect("starter vault must open");

    let editor_scope = ConfigScope::module("editor").expect("editor scope");
    let config_snapshot = core.get_config();
    assert_eq!(
        config_snapshot
            .document
            .get_bool(&editor_scope, "auto_format"),
        Some(true),
        "editor.auto_format must default to true"
    );
    assert_eq!(
        config_snapshot
            .document
            .get_bool(&editor_scope, "auto_indent"),
        Some(true),
        "editor.auto_indent must default to true"
    );
    assert_eq!(
        config_snapshot.document.get(&editor_scope, "tab_width"),
        Some(&ConfigValue::Integer(4)),
        "editor.tab_width must default to 4"
    );

    let messy_source = "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\ndoc_spec 0.1.0\ntext b1tXt1 2026-12-06T12:00:00Z {\nbody \"Hello {world} # not comment\"\n}\n}\n";
    let saved_default = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", messy_source)
        .expect("raw save with default auto_format must succeed");
    assert!(matches!(
        saved_default,
        RawNomSaveResult::Valid { ref detail }
            if detail.raw_nom == "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n    doc_spec 0.1.0\n\n    text b1tXt1 2026-12-06T12:00:00Z {\n        body \"Hello {world} # not comment\"\n    }\n}\n"
    ));

    let _ = core
        .set_config_option(editor_scope.clone(), "tab_width", ConfigValue::Integer(2))
        .expect("setting editor.tab_width must succeed");
    let saved_two_spaces = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", messy_source)
        .expect("raw save with 2-space indent must succeed");
    assert!(matches!(
        saved_two_spaces,
        RawNomSaveResult::Valid { ref detail }
            if detail.raw_nom == "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n  doc_spec 0.1.0\n  text b1tXt1 2026-12-06T12:00:00Z {\n    body \"Hello {world} # not comment\"\n  }\n}\n"
    ));

    let commented_messy = "NOM 1.0.0\n\n# Header note\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\ndoc_spec 0.1.0 # spec\n# Block note\ntext b1tXt1 2026-12-06T12:00:00Z {\nbody \"Keep comments\"\n}\n}\n";
    let saved_commented = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", commented_messy)
        .expect("commented raw save must succeed");
    assert!(matches!(
        saved_commented,
        RawNomSaveResult::Valid { ref detail }
            if detail.raw_nom == "NOM 1.0.0\n\n# Header note\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n  doc_spec 0.1.0 # spec\n  # Block note\n  text b1tXt1 2026-12-06T12:00:00Z {\n    body \"Keep comments\"\n  }\n}\n"
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn editor_config_disabling_auto_format_preserves_raw_source_and_clamps_tab_width() {
    let vault_dir = common::unique_temp_vault("editor-autoformat-off");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_str, true)
        .expect("starter vault must open");

    let editor_scope = ConfigScope::module("editor").expect("editor scope");
    let _ = core
        .set_config_option(
            editor_scope.clone(),
            "auto_format",
            ConfigValue::Bool(false),
        )
        .expect("disabling editor.auto_format must succeed");
    let custom_unformatted = "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n  doc_spec   0.1.0\n\ttext b1tXt1 2026-12-06T12:00:00Z {\n\t\tbody \"Exact raw preserved\"\n\t}\n}\n";
    let saved_unformatted = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", custom_unformatted)
        .expect("raw save with auto_format disabled must succeed");
    assert!(matches!(
        saved_unformatted,
        RawNomSaveResult::Valid { ref detail } if detail.raw_nom == custom_unformatted
    ));
    assert_eq!(
        fs::read_to_string(vault_dir.join("Welcome to Stratomicon.nom")).expect("read disk file"),
        custom_unformatted
    );

    let _ = core
        .set_config_option(editor_scope.clone(), "auto_format", ConfigValue::Bool(true))
        .expect("re-enabling auto_format");
    let _ = core
        .set_config_option(editor_scope, "tab_width", ConfigValue::Integer(99))
        .expect("setting out-of-range tab_width");
    let messy_source =
        "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\ndoc_spec 0.1.0\n}\n";
    let saved_clamped = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", messy_source)
        .expect("raw save with clamped tab_width must succeed");
    assert!(matches!(
        saved_clamped,
        RawNomSaveResult::Valid { ref detail }
            if detail.raw_nom == "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n        doc_spec 0.1.0\n}\n"
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}
