// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! External integration tests verifying [`CoreApi`] entity lifecycle, invalid `.nom`
//! handling/reconciliation, and raw `.nom` editor formatting options.

#![forbid(unsafe_code)]

use std::fs;

use stratomicon_core::{
    ArgumentToken, BlockMember, BlockNode, CoreApi, CoreError, CreateEntityRequest, EntityFilter,
    ExternalFileReconcileOutcome, FieldNode, MutationSource, OpenedVaultFile, RawNomSaveResult,
    RuntimeMode, SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions,
    VaultFileChangeKind, VAULT_SHARED_SETTINGS_FILE_NAME,
};

use crate::common;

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
            attributes: std::collections::BTreeMap::new(),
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
        attributes: std::collections::BTreeMap::new(),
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
    let saved = core
        .save_entity(&edited, &created.revision)
        .expect("save_entity must succeed");
    assert!(saved.raw_nom.contains("Updated API **body**"));
    assert!(!saved.raw_nom.contains("\n    title "));

    let moved = core
        .move_entity(
            &saved.file.entity.id,
            "archive/Renamed API lifecycle.nom",
            Some(&saved.revision),
        )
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
        .save_raw_nom(&moved.file.entity.id, &moved.raw_nom, &moved.revision)
        .expect("save_raw_nom must succeed");
    assert_eq!(raw_saved.file.entity.id, moved.file.entity.id);

    let rebuilt = core.rebuild_index().expect("rebuild_index must succeed");
    assert_eq!(rebuilt.entity_count, snapshot.stats.entity_count + 1);

    let after_delete = core
        .delete_entity(&moved.file.entity.id, Some(&raw_saved.revision))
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

    let welcome_rev = core
        .get_entity("4wElC0mE1a")
        .expect("welcome must load")
        .revision;
    let invalid_save = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", broken_source, &welcome_rev)
        .expect("faulty .nom save must succeed");
    assert!(matches!(
        invalid_save,
        RawNomSaveResult::Invalid {
            ref diagnostic,
            ref raw_nom,
            ref relative_path,
            ref revision,
            ref stats,
            ref title,
        } if relative_path == "Welcome to Stratomicon.nom"
            && title == "Welcome to Stratomicon"
            && raw_nom == broken_source
            && revision.starts_with("sha256:")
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

    let welcome_rev = core
        .get_entity("4wElC0mE1a")
        .expect("welcome must load")
        .revision;
    let broken_save = core
        .save_raw_nom_file(
            "Welcome to Stratomicon.nom",
            "BROKEN_SYNTAX\n",
            &welcome_rev,
        )
        .expect("faulty .nom save must succeed");
    let broken_rev = match broken_save {
        RawNomSaveResult::Invalid { revision, .. } => Some(revision),
        RawNomSaveResult::Valid { .. } => None,
    }
    .expect("expected invalid save");
    let moved_invalid = core
        .move_vault_file("Welcome to Stratomicon.nom", "Broken Welcome.nom", None)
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
        .save_raw_nom_file("Broken Welcome.nom", &dup_source, &broken_rev)
        .expect("duplicate ID raw save must persist and return Invalid");
    let dup_rev = match &dup_save {
        RawNomSaveResult::Invalid {
            diagnostic,
            revision,
            ..
        } => {
            assert_eq!(diagnostic.code, "duplicate_entity_id");
            assert_eq!(diagnostic.start_line, 3);
            Some(revision.clone())
        }
        RawNomSaveResult::Valid { .. } => None,
    }
    .expect("expected invalid duplicate ID save");

    let fixed_source = "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n    doc_spec 0.1.0\n\n    heading b1hEd1 2026-12-06T12:00:00Z {\n        level 2\n        text \"Fixed\"\n    }\n}\n";
    let fixed_validation = core
        .validate_raw_nom(Some("Broken Welcome.nom"), fixed_source)
        .expect("validate fixed .nom");
    assert!(fixed_validation.valid, "valid .nom must pass Layer 1");
    assert!(fixed_validation.diagnostic.is_none());
    let valid_save = core
        .save_raw_nom_file("Broken Welcome.nom", fixed_source, &dup_rev)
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

    let editor_scope = SettingsScope::global("editor").expect("editor scope");
    let settings_snapshot = core.settings_snapshot();
    assert_eq!(
        settings_snapshot
            .effective
            .get_global_bool("editor", "auto_format"),
        Some(true),
        "editor.auto_format must default to true"
    );
    assert_eq!(
        settings_snapshot
            .effective
            .get_global_bool("editor", "auto_indent"),
        Some(true),
        "editor.auto_indent must default to true"
    );
    assert_eq!(
        settings_snapshot.effective.get(&editor_scope, "tab_width"),
        Some(&SettingsValue::Int(4)),
        "editor.tab_width must default to 4"
    );

    let welcome_rev = core
        .get_entity("4wElC0mE1a")
        .expect("welcome must load")
        .revision;
    let messy_source = "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\ndoc_spec 0.1.0\ntext b1tXt1 2026-12-06T12:00:00Z {\nbody \"Hello {world} # not comment\"\n}\n}\n";
    let saved_default = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", messy_source, &welcome_rev)
        .expect("raw save with default auto_format must succeed");
    let default_rev = match &saved_default {
        RawNomSaveResult::Valid { detail } => {
            assert_eq!(
                detail.raw_nom,
                "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n    doc_spec 0.1.0\n\n    text b1tXt1 2026-12-06T12:00:00Z {\n        body \"Hello {world} # not comment\"\n    }\n}\n"
            );
            Some(detail.revision.clone())
        }
        RawNomSaveResult::Invalid { .. } => None,
    }
    .expect("expected valid save");

    let _ = core
        .settings_set(
            &editor_scope,
            "tab_width",
            SettingsValue::Int(2),
            SettingsWriteOptions::new(SettingsBucket::VaultShared),
        )
        .expect("setting editor.tab_width must succeed");
    let saved_two_spaces = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", messy_source, &default_rev)
        .expect("raw save with 2-space indent must succeed");
    let two_space_rev = match &saved_two_spaces {
        RawNomSaveResult::Valid { detail } => {
            assert_eq!(
                detail.raw_nom,
                "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n  doc_spec 0.1.0\n  text b1tXt1 2026-12-06T12:00:00Z {\n    body \"Hello {world} # not comment\"\n  }\n}\n"
            );
            Some(detail.revision.clone())
        }
        RawNomSaveResult::Invalid { .. } => None,
    }
    .expect("expected valid save");

    let commented_messy = "NOM 1.0.0\n\n# Header note\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\ndoc_spec 0.1.0 # spec\n# Block note\ntext b1tXt1 2026-12-06T12:00:00Z {\nbody \"Keep comments\"\n}\n}\n";
    let saved_commented = core
        .save_raw_nom_file(
            "Welcome to Stratomicon.nom",
            commented_messy,
            &two_space_rev,
        )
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

    let editor_scope = SettingsScope::global("editor").expect("editor scope");
    let _ = core
        .settings_set(
            &editor_scope,
            "auto_format",
            SettingsValue::Bool(false),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("disabling editor.auto_format must succeed");
    let welcome_rev = core
        .get_entity("4wElC0mE1a")
        .expect("welcome must load")
        .revision;
    let custom_unformatted = "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n  doc_spec   0.1.0\n\ttext b1tXt1 2026-12-06T12:00:00Z {\n\t\tbody \"Exact raw preserved\"\n\t}\n}\n";
    let saved_unformatted = core
        .save_raw_nom_file(
            "Welcome to Stratomicon.nom",
            custom_unformatted,
            &welcome_rev,
        )
        .expect("raw save with auto_format disabled must succeed");
    let unformatted_rev = match &saved_unformatted {
        RawNomSaveResult::Valid { detail } => {
            assert_eq!(detail.raw_nom, custom_unformatted);
            Some(detail.revision.clone())
        }
        RawNomSaveResult::Invalid { .. } => None,
    }
    .expect("expected valid unformatted save");
    assert_eq!(
        fs::read_to_string(vault_dir.join("Welcome to Stratomicon.nom")).expect("read disk file"),
        custom_unformatted
    );

    let _ = core
        .settings_set(
            &editor_scope,
            "auto_format",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("re-enabling auto_format");
    assert!(
        matches!(
            core.settings_set(
                &editor_scope,
                "tab_width",
                SettingsValue::Int(99),
                SettingsWriteOptions::new(SettingsBucket::Device),
            ),
            Err(CoreError::ConfigInvalidValue { .. })
        ),
        "writing out-of-range editor.tab_width must be rejected"
    );

    // An out-of-range hand-edited vault_shared editor.tab_width falls back to default 4.
    let hand_edited_config = vault_dir
        .join(".stratomicon")
        .join(VAULT_SHARED_SETTINGS_FILE_NAME);
    fs::write(
        &hand_edited_config,
        concat!(
            "NOM 1.0.0\n\n",
            "settings VaultCfg01 2026-12-06T12:00:00Z {\n",
            "    settings_spec 1.0.0\n",
            "    tier vault_shared\n\n",
            "    editor g-editor 2026-12-06T12:00:00Z {\n",
            "        auto_format true\n",
            "        tab_width 99\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write hand-edited vault_shared config with out-of-range tab_width");
    let _ = core
        .reload_vault_shared_settings()
        .expect("reloading hand-edited vault_shared config must succeed");
    let messy_source =
        "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\ndoc_spec 0.1.0\n}\n";
    let saved_clamped = core
        .save_raw_nom_file("Welcome to Stratomicon.nom", messy_source, &unformatted_rev)
        .expect("raw save with fallback default tab_width must succeed");
    assert!(matches!(
        saved_clamped,
        RawNomSaveResult::Valid { ref detail }
            if detail.raw_nom == "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n    doc_spec 0.1.0\n}\n"
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

fn sample_record_request(
    block_id: &str,
    body_text: &str,
    state: &str,
    relative_path: &str,
    title: &str,
) -> CreateEntityRequest {
    CreateEntityRequest {
        attributes: std::collections::BTreeMap::new(),
        blocks: vec![BlockNode {
            attributes: std::collections::BTreeMap::new(),
            children: vec![BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::QuotedString(body_text.to_owned())],
                name: "body".to_owned(),
                span: None,
            })],
            directive: "text".to_owned(),
            id: block_id.to_owned(),
            modified: None,
            span: None,
        }],
        directive: "record".to_owned(),
        fields: vec![FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord(state.to_owned())],
            name: "state".to_owned(),
            span: None,
        }],
        relative_path: Some(relative_path.to_owned()),
        title: title.to_owned(),
    }
}

#[test]
fn move_entity_preserves_blocks_fields_links_and_atomic_rebuild_parity() {
    let vault_dir = common::unique_temp_vault("move-entity-parity");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_str, false)
        .expect("empty vault must open");

    let target = core
        .create_entity(&sample_record_request(
            "b1tRgT",
            "Target body",
            "active",
            "inbox/Target Note.nom",
            "Target Note",
        ))
        .expect("create target entity");

    let link_body = format!("See [[{}:b1tRgT|Target]]", target.file.entity.id);
    let source = core
        .create_entity(&sample_record_request(
            "b1sRc1",
            &link_body,
            "review",
            "inbox/Source Note.nom",
            "Source Note",
        ))
        .expect("create source entity");

    let moved_target = core
        .move_entity(
            &target.file.entity.id,
            "archive/Relocated Target.nom",
            Some(&target.revision),
        )
        .expect("move target entity");
    assert_eq!(moved_target.relative_path, "archive/Relocated Target.nom");
    assert_eq!(moved_target.title, "Relocated Target");
    assert_eq!(moved_target.file.entity.blocks.len(), 1);
    assert_eq!(moved_target.file.entity.fields.len(), 1);
    assert_eq!(moved_target.backlinks.len(), 1);
    assert_eq!(
        moved_target.backlinks[0].source_entity_id,
        source.file.entity.id
    );

    let moved_source = core
        .move_entity(
            &source.file.entity.id,
            "archive/Relocated Source.nom",
            Some(&source.revision),
        )
        .expect("move source entity");
    assert_eq!(moved_source.outgoing_links.len(), 1);
    assert_eq!(
        moved_source.outgoing_links[0]
            .target_relative_path
            .as_deref(),
        Some("archive/Relocated Target.nom")
    );
    assert_eq!(
        moved_source.outgoing_links[0].target_title_plain.as_deref(),
        Some("Relocated Target")
    );

    let refreshed_target = core
        .get_entity(&target.file.entity.id)
        .expect("reload target after source move");
    assert_eq!(
        refreshed_target.backlinks[0].source_relative_path,
        "archive/Relocated Source.nom"
    );
    assert_eq!(
        refreshed_target.backlinks[0].source_title_plain,
        "Relocated Source"
    );

    let before_rebuild_stats = refreshed_target.stats.clone();
    let rebuilt_stats = core.rebuild_index().expect("atomic rebuild must succeed");
    assert_eq!(rebuilt_stats, before_rebuild_stats);
    assert_eq!(rebuilt_stats.entity_count, 2);
    assert_eq!(rebuilt_stats.block_count, 2);
    assert_eq!(rebuilt_stats.link_count, 1);
    assert_eq!(rebuilt_stats.broken_link_count, 0);

    let _ = fs::remove_dir_all(&vault_dir);
}

#[cfg(unix)]
#[test]
fn create_folder_and_reconcile_reject_symlink_escapes() {
    use stratomicon_core::{CoreApi, CoreError, RuntimeMode};

    let workspace = common::unique_temp_vault("symlink-guard");
    let vault_dir = workspace.join("vault");
    let outside_dir = workspace.join("outside");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::create_dir_all(&outside_dir).expect("create outside dir");
    let outside_nom = outside_dir.join("Secret.nom");
    fs::write(
        &outside_nom,
        "NOM 1.0.0\n\nrecord 9sEcReT001 2026-12-06T12:00:00Z {\n}\n",
    )
    .expect("write outside nom");

    std::os::unix::fs::symlink(&outside_dir, vault_dir.join("escape"))
        .expect("create symlinked folder");
    std::os::unix::fs::symlink(&outside_nom, vault_dir.join("Linked.nom"))
        .expect("create symlinked nom");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    assert!(matches!(
        core.create_folder("escape/nested"),
        Err(CoreError::InvalidRelativeFolderPath)
    ));
    assert!(
        !outside_dir.join("nested").exists(),
        "create_folder must never create directories across a symlinked ancestor"
    );

    let outcome = core
        .reconcile_external_file_change("Linked.nom", MutationSource::FileWatcher)
        .expect("reconcile symlinked nom must return unchanged cleanly");
    assert_eq!(outcome, ExternalFileReconcileOutcome::Unchanged);
    assert!(
        core.get_entity("9sEcReT001").is_err(),
        "reconcile_external_file_change must never index a symlinked .nom file"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn off_lock_index_rebuild_catches_up_concurrent_edits_and_rejects_stale_vault_epoch() {
    let vault_dir = common::unique_temp_vault("off-lock-rebuild");
    let mut core = common::core_with_app_plugins();
    let initial_snapshot = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("open vault");
    let initial_count = initial_snapshot.stats.entity_count;

    // 1. Prepare rebuild, build staging off-lock, and concurrently create a new entity before commit.
    let prepared = core
        .prepare_index_rebuild()
        .expect("prepare index rebuild must succeed");
    let built = prepared
        .build_staging()
        .expect("off-lock staging build must succeed");
    assert_eq!(built.stats().entity_count, initial_count);

    let created = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".to_owned(),
            fields: vec![FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord("0.1.0".to_owned())],
                name: "doc_spec".to_owned(),
                span: None,
            }],
            relative_path: Some("Concurrent Note.nom".to_owned()),
            title: "Concurrent Note".to_owned(),
        })
        .expect("concurrent entity creation must succeed");

    let committed_stats = core
        .commit_index_rebuild(built)
        .expect("commit must succeed and reconcile concurrent entity");
    assert_eq!(committed_stats.entity_count, initial_count + 1);
    assert!(
        core.get_entity(&created.file.entity.id).is_ok(),
        "concurrently created entity must remain indexed after off-lock rebuild commit"
    );

    // 2. Prepare rebuild, close vault mid-flight, verify commit rejects StaleVaultEpoch and cleans staging files.
    let stale_prepared = core
        .prepare_index_rebuild()
        .expect("prepare second rebuild");
    let stale_built = stale_prepared.build_staging().expect("build stale staging");
    assert!(core.close_vault());

    assert!(matches!(
        core.commit_index_rebuild(stale_built),
        Err(CoreError::StaleVaultEpoch)
    ));
    let metadata_dir = vault_dir.join(".stratomicon");
    let leftover_staging = fs::read_dir(&metadata_dir)
        .expect("read .stratomicon dir")
        .filter_map(Result::ok)
        .any(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.starts_with("rebuild-staging-"))
        });
    assert!(
        !leftover_staging,
        "stale staging sqlite files must be deleted automatically on rejection"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn save_raw_nom_rejects_entity_directive_mutation() {
    let vault_dir = common::unique_temp_vault("raw-nom-directive-immutable");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("starter vault must open");

    let existing = core
        .get_entity("4wElC0mE1a")
        .expect("welcome document must exist");
    let mutated_directive = existing.raw_nom.replacen("document ", "record ", 1);
    assert!(matches!(
        core.save_raw_nom("4wElC0mE1a", &mutated_directive, &existing.revision),
        Err(CoreError::EntityDirectiveMismatch)
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn save_entity_with_invalid_clock_preserves_active_tombstones_and_disk_state() {
    use std::sync::Arc;
    use stratomicon_core::{NomUtcTimestamp, SyncClock};
    use stratomicon_library::NomBaseErrorCode;

    struct FixedClock(NomUtcTimestamp);
    impl SyncClock for FixedClock {
        fn now_utc(&self) -> NomUtcTimestamp {
            self.0
        }
    }

    let vault_dir = common::unique_temp_vault("invalid-clock-tombstone-safety");
    let mut core = common::core_with_app_plugins();
    core.set_clock(Arc::new(FixedClock(
        NomUtcTimestamp::parse_strict("2026-12-01T10:00:00Z").expect("valid timestamp"),
    )));
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("open starter vault");

    let initial = core
        .get_entity("4wElC0mE1a")
        .expect("welcome document exists");
    assert!(initial.file.entity.blocks.len() >= 2);
    let mut with_deleted_block = initial.file.clone();
    let removed_block = with_deleted_block.entity.blocks.pop().expect("pop block");
    core.set_clock(Arc::new(FixedClock(
        NomUtcTimestamp::parse_strict("2026-12-01T10:05:00Z").expect("valid timestamp"),
    )));
    let after_delete = core
        .save_entity(&with_deleted_block, &initial.revision)
        .expect("delete block must record tombstone");
    assert_eq!(after_delete.file.deleted.len(), 1);
    assert_eq!(after_delete.file.deleted[0].block_id, removed_block.id);

    let disk_before = fs::read_to_string(vault_dir.join(&after_delete.relative_path))
        .expect("read file before invalid clock save");

    // Invalid future clock (year 10000) must fail with InvalidTimestamp without pruning tombstone.
    core.set_clock(Arc::new(FixedClock(NomUtcTimestamp {
        day: 1,
        hour: 0,
        minute: 0,
        month: 1,
        second: 0,
        year: 10_000,
    })));
    assert!(matches!(
        core.save_entity(&after_delete.file, &after_delete.revision),
        Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::InvalidTimestamp
    ));

    let disk_after = fs::read_to_string(vault_dir.join(&after_delete.relative_path))
        .expect("read file after rejected invalid clock save");
    assert_eq!(
        disk_after, disk_before,
        "disk file and active tombstones must remain completely untouched"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn save_entity_rejects_expired_malformed_deleted_records() {
    use std::sync::Arc;
    use stratomicon_core::{DeletedBlockRecord, NomUtcTimestamp, SyncClock};
    use stratomicon_library::NomBaseErrorCode;

    struct FixedClock(NomUtcTimestamp);
    impl SyncClock for FixedClock {
        fn now_utc(&self) -> NomUtcTimestamp {
            self.0
        }
    }

    let vault_dir = common::unique_temp_vault("expired-bad-tombstones");
    let mut core = common::core_with_app_plugins();
    core.set_clock(Arc::new(FixedClock(
        NomUtcTimestamp::parse_strict("2026-12-06T12:00:00Z").expect("valid timestamp"),
    )));
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("open starter vault");

    let existing = core
        .get_entity("4wElC0mE1a")
        .expect("welcome document exists");
    let expired = NomUtcTimestamp::parse_strict("2020-01-01T00:00:00Z").expect("valid timestamp");

    let mut bad_id = existing.file.clone();
    bad_id.deleted.push(DeletedBlockRecord {
        block_id: "bad id!\0\n".to_owned(),
        deleted_at: expired,
    });
    assert!(matches!(
        core.save_entity(&bad_id, &existing.revision),
        Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::InvalidIdentifier
    ));

    let mut oversized_id = existing.file.clone();
    oversized_id.deleted.push(DeletedBlockRecord {
        block_id: "a".repeat(65),
        deleted_at: expired,
    });
    assert!(matches!(
        core.save_entity(&oversized_id, &existing.revision),
        Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::LimitExceeded
    ));

    let mut bad_timestamp = existing.file.clone();
    bad_timestamp.deleted.push(DeletedBlockRecord {
        block_id: "oldDel".to_owned(),
        deleted_at: NomUtcTimestamp {
            day: 0,
            hour: 0,
            minute: 0,
            month: 0,
            second: 0,
            year: 0,
        },
    });
    assert!(matches!(
        core.save_entity(&bad_timestamp, &existing.revision),
        Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::InvalidTimestamp
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn validate_raw_nom_duplicate_entity_id_highlights_id_not_directive() {
    let vault_dir = common::unique_temp_vault("dup-id-directive-span");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("open starter vault");

    let source = "NOM 1.0.0\n\nmy_4wElC0mE1a_doc 4wElC0mE1a 2026-12-06T12:00:00Z {\n}\n";
    let validation = core
        .validate_raw_nom(Some("Dup.nom"), source)
        .expect("validate_raw_nom must succeed");
    assert!(!validation.valid);
    let diagnostic = validation
        .diagnostic
        .expect("duplicate entity ID diagnostic must be present");
    assert_eq!(diagnostic.code, "duplicate_entity_id");
    assert_eq!(diagnostic.start_line, 3);
    assert_eq!(diagnostic.start_column, 19);
    assert_eq!(diagnostic.end_column, 29);

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn get_entity_rejects_mismatched_entity_id_on_disk_for_core_and_read_handle() {
    let vault_dir = common::unique_temp_vault("get-entity-id-mismatch");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let created = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "record".to_owned(),
            fields: Vec::new(),
            relative_path: Some("Alpha.nom".to_owned()),
            title: "Alpha".to_owned(),
        })
        .expect("create Alpha.nom");
    let id_a = created.file.entity.id.clone();

    let id_b = "9oThErId02";
    fs::write(
        vault_dir.join("Alpha.nom"),
        format!("NOM 1.0.0\n\nrecord {id_b} 2026-12-23T00:00:00Z {{\n}}\n"),
    )
    .expect("replace Alpha.nom with another entity ID");

    let via_core = core.get_entity(&id_a);
    assert!(
        matches!(via_core, Err(CoreError::EntityIdMismatch)),
        "CoreApi::get_entity({id_a}) must reject mismatched on-disk entity {id_b}, got {via_core:?}"
    );
    let via_read_handle = core.read_handle().get_entity(&id_a);
    assert!(
        matches!(via_read_handle, Err(CoreError::EntityIdMismatch)),
        "CoreReadHandle::get_entity({id_a}) must reject mismatched on-disk entity {id_b}, got {via_read_handle:?}"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}
