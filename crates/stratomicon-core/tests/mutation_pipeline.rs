// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end integration tests verifying Step 02 internal service boundaries and unified
//! `MutationCoordinator` execution across all `CoreApi` write paths: structured `.nom` saves,
//! deliberate raw `.nom` and raw-text edits, file/folder path mutations, plugin-mediated writes,
//! external reconciliation, and strict validation-failure side-effect isolation.

#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_core::{
    ArgumentToken, BlockMember, BlockNode, CoreApi, CoreError, CoreEvent, CoreEventEnvelope,
    CreateEntityRequest, EntityFilter, EventReplay, ExternalFileReconcileOutcome, FieldNode,
    MutationSource, RawNomSaveResult, Revision, RuntimeMode, VaultFileChangeKind,
    LOCAL_SETTINGS_FILE_NAME,
};

const STRICT_BOARD_MANIFEST: &str = r#"NOM 1.0.0

plugin 9pIpElIn01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id pipe-board
    name "Pipeline board"
    version 0.1.0
    origin external
    permissions file:write

    ruleset_file rs-board 2026-12-06T00:00:00Z {
        path "rulesets/board.nom"
    }
}
"#;

const STRICT_BOARD_RULESET: &str = r"NOM 1.0.0

ruleset 9pIpErS001 2026-12-06T00:00:00Z {
    ruleset_spec 0.5.0
    version 0.1.0
    namespace pipe-board

    entity_rule ent-board 2026-12-06T00:00:00Z {
        directive pipe-board::board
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
}
";

static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn unique_temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "stratomicon-mutation-pipeline-{label}-{}-{nanos}-{sequence}",
        std::process::id()
    ))
}

fn install_pipe_board_plugin(vault_dir: &Path) {
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("pipe-board");
    assert!(fs::create_dir_all(plugin_dir.join("rulesets")).is_ok());
    assert!(fs::write(plugin_dir.join("plugin.nom"), STRICT_BOARD_MANIFEST).is_ok());
    assert!(fs::write(
        plugin_dir.join("rulesets").join("board.nom"),
        STRICT_BOARD_RULESET,
    )
    .is_ok());
}

fn valid_board_request(relative_path: &str) -> CreateEntityRequest {
    CreateEntityRequest {
        attributes: std::collections::BTreeMap::new(),
        blocks: Vec::new(),
        directive: "pipe-board::board".into(),
        fields: vec![FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord("1.0.0".into())],
            name: "board_spec".into(),
            span: None,
        }],
        relative_path: Some(relative_path.into()),
        title: "Board".into(),
    }
}

fn replay_events(core: &CoreApi, since_seq: u64) -> Result<Vec<CoreEventEnvelope>, &'static str> {
    match core.events_since(since_seq) {
        EventReplay::Events(events) => Ok(events),
        EventReplay::ResyncRequired { reason, .. } => Err(reason),
    }
}

#[test]
fn core_api_routes_all_vault_mutations_consistently_across_disk_index_and_events() {
    let workspace = unique_temp_dir("all-paths");
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    install_pipe_board_plugin(&vault_dir);

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_settings_path(&settings_path)
        .expect("settings");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8"), false)
        .expect("open vault");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");
    let mut last_seq = core.current_event_seq();

    // 1. Structured create -> disk, SQLite, EntityCreated.
    let created = core
        .with_mutation_source(MutationSource::Mcp, |api| {
            api.create_entity(&valid_board_request("work/Alpha.nom"))
        })
        .expect("structured create");
    assert!(vault_dir.join("work/Alpha.nom").is_file());
    assert_eq!(
        core.get_entity(&created.file.entity.id)
            .expect("indexed")
            .relative_path,
        "work/Alpha.nom"
    );
    let create_events = replay_events(&core, last_seq).expect("replay events");
    assert_eq!(create_events.len(), 1);
    assert_eq!(create_events[0].source, MutationSource::Mcp);
    assert!(matches!(
        &create_events[0].event,
        CoreEvent::EntityCreated { entity_id, relative_path, .. }
            if entity_id == &created.file.entity.id && relative_path == "work/Alpha.nom"
    ));
    last_seq = core.current_event_seq();

    // 2. Structured save -> disk, SQLite, EntityUpdated.
    let mut updated_file = created.file.clone();
    updated_file.entity.blocks.push(BlockNode {
        attributes: std::collections::BTreeMap::new(),
        children: vec![BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString("Structured edit".into())],
            name: "content".into(),
            span: None,
        })],
        directive: "text".into(),
        id: "b1sAvE".into(),
        modified: Some(updated_file.entity.modified),
        span: None,
    });
    let saved = core
        .save_entity(&updated_file, &created.revision)
        .expect("structured save");
    assert_eq!(saved.file.entity.blocks.len(), 1);
    assert_eq!(
        core.list_entities(&EntityFilter::default())
            .expect("list")
            .len(),
        1
    );
    let save_events = replay_events(&core, last_seq).expect("replay events");
    assert_eq!(save_events.len(), 1);
    assert!(matches!(
        &save_events[0].event,
        CoreEvent::EntityUpdated { entity_id, revision, .. }
            if entity_id == &created.file.entity.id
                && revision.as_deref() == Some(saved.revision.as_str())
    ));
    last_seq = core.current_event_seq();

    // 3. Move entity -> disk renamed, SQLite path updated, EntityMoved.
    let moved = core
        .move_entity(
            &created.file.entity.id,
            "work/AlphaMoved.nom",
            Some(&saved.revision),
        )
        .expect("move entity");
    assert!(!vault_dir.join("work/Alpha.nom").exists());
    assert!(vault_dir.join("work/AlphaMoved.nom").is_file());
    assert_eq!(moved.relative_path, "work/AlphaMoved.nom");
    let move_events = replay_events(&core, last_seq).expect("replay events");
    assert_eq!(move_events.len(), 1);
    assert!(matches!(
        &move_events[0].event,
        CoreEvent::EntityMoved { old_relative_path, new_relative_path, .. }
            if old_relative_path == "work/Alpha.nom" && new_relative_path == "work/AlphaMoved.nom"
    ));
    last_seq = core.current_event_seq();

    // 4. Copy .nom file -> disk copied with fresh ID, SQLite indexed, EntityCreated.
    let copied = core
        .copy_vault_file("work/AlphaMoved.nom", "work/AlphaCopy.nom")
        .expect("copy .nom file");
    assert_eq!(copied.relative_path, "work/AlphaCopy.nom");
    assert_eq!(
        core.list_entities(&EntityFilter::default())
            .expect("two entities")
            .len(),
        2
    );
    let copy_events = replay_events(&core, last_seq).expect("replay events");
    assert_eq!(copy_events.len(), 1);
    assert!(matches!(
        &copy_events[0].event,
        CoreEvent::EntityCreated { relative_path, .. } if relative_path == "work/AlphaCopy.nom"
    ));
    last_seq = core.current_event_seq();

    // 5. Raw text file save + move.
    fs::write(vault_dir.join("work/readme.txt"), "seed\n").expect("seed txt");
    let seed_rev = Revision::from_bytes(b"seed\n");
    let raw_saved = core
        .save_raw_text_file(
            "work/readme.txt",
            "  exact   text\tline  ",
            seed_rev.as_str(),
        )
        .expect("save raw text");
    assert_eq!(raw_saved.content, "  exact   text\tline  ");
    assert_eq!(
        fs::read_to_string(vault_dir.join("work/readme.txt")).expect("read txt"),
        "  exact   text\tline  "
    );
    let txt_events = replay_events(&core, last_seq).expect("replay events");
    assert!(matches!(
        &txt_events[0].event,
        CoreEvent::VaultFileChanged {
            change_kind: VaultFileChangeKind::Modified,
            relative_path,
            revision,
        } if relative_path == "work/readme.txt"
            && revision.as_deref() == Some(raw_saved.revision.as_str())
    ));
    last_seq = core.current_event_seq();

    let moved_txt = core
        .move_vault_file(
            "work/readme.txt",
            "work/notes.txt",
            Some(&raw_saved.revision),
        )
        .expect("move txt");
    assert_eq!(moved_txt.new_relative_path, "work/notes.txt");
    assert!(!vault_dir.join("work/readme.txt").exists());
    assert!(vault_dir.join("work/notes.txt").is_file());
    let move_txt_events = replay_events(&core, last_seq).expect("replay events");
    assert!(matches!(
        &move_txt_events[0].event,
        CoreEvent::VaultFileMoved { old_relative_path, new_relative_path }
            if old_relative_path == "work/readme.txt" && new_relative_path == "work/notes.txt"
    ));
    last_seq = core.current_event_seq();

    // 6. Folder lifecycle (create, rename, move, delete) + SQLite prefix update.
    let _ = core.create_folder("archive").expect("create folder");
    assert!(vault_dir.join("archive").is_dir());
    let _ = core
        .rename_folder("work", "projects")
        .expect("rename folder");
    assert!(!vault_dir.join("work").exists());
    assert!(vault_dir.join("projects/AlphaMoved.nom").is_file());
    assert_eq!(
        core.get_entity(&created.file.entity.id)
            .expect("indexed after folder rename")
            .relative_path,
        "projects/AlphaMoved.nom"
    );
    let _ = core
        .move_folder("projects", "archive/projects")
        .expect("move folder");
    assert_eq!(
        core.get_entity(&created.file.entity.id)
            .expect("indexed after folder move")
            .relative_path,
        "archive/projects/AlphaMoved.nom"
    );
    let folder_events = replay_events(&core, last_seq).expect("replay events");
    assert!(folder_events.iter().any(|env| matches!(
        &env.event,
        CoreEvent::FolderCreated { relative_path } if relative_path == "archive"
    )));
    assert!(folder_events.iter().any(|env| matches!(
        &env.event,
        CoreEvent::FolderRenamed { old_relative_path, new_relative_path }
            if old_relative_path == "work" && new_relative_path == "projects"
    )));
    assert!(folder_events.iter().any(|env| matches!(
        &env.event,
        CoreEvent::FolderRenamed { old_relative_path, new_relative_path }
            if old_relative_path == "projects" && new_relative_path == "archive/projects"
    )));
    // 7. Plugin-scoped mutations also route through MutationCoordinator and emit events.
    let _ = core.create_folder("plugin-dir").expect("seed plugin dir");
    last_seq = core.current_event_seq();
    let _ = core
        .plugin_rename_folder("pipe-board", "plugin-dir", "plugin-dir-renamed")
        .expect("plugin rename folder");
    let _ = core
        .plugin_delete_folder("pipe-board", "plugin-dir-renamed", false)
        .expect("plugin delete folder");
    assert!(!vault_dir.join("plugin-dir-renamed").exists());
    let plugin_events = replay_events(&core, last_seq).expect("replay events");
    assert_eq!(plugin_events.len(), 2);
    last_seq = core.current_event_seq();

    // 8. Delete entity + delete non-.nom vault file + recursive folder delete.
    let _ = core
        .delete_entity(&created.file.entity.id, Some(&moved.revision))
        .expect("delete entity");
    assert!(!vault_dir.join("archive/projects/AlphaMoved.nom").exists());
    let _ = core
        .delete_vault_file("archive/projects/notes.txt", None)
        .expect("delete txt");
    let _ = core
        .delete_folder("archive", true)
        .expect("delete folder recursively");
    assert!(!vault_dir.join("archive").exists());
    assert_eq!(
        core.list_entities(&EntityFilter::default())
            .expect("empty")
            .len(),
        0
    );
    let delete_events = replay_events(&core, last_seq).expect("replay events");
    assert!(delete_events.iter().any(|env| matches!(
        &env.event,
        CoreEvent::EntityDeleted { entity_id, .. } if entity_id == &created.file.entity.id
    )));
    assert!(delete_events.iter().any(|env| matches!(
        &env.event,
        CoreEvent::VaultFileChanged {
            change_kind: VaultFileChangeKind::Deleted,
            relative_path,
            revision: None,
        } if relative_path == "archive/projects/notes.txt"
    )));
    assert!(delete_events.iter().any(|env| matches!(
        &env.event,
        CoreEvent::FolderDeleted { relative_path } if relative_path == "archive"
    )));
    last_seq = core.current_event_seq();

    // 9. External reconciliation -> indexes external file without rewriting disk and emits event.
    let ext_raw = "NOM 1.0.0\n\ndocument 7eXtPiPe01 2026-12-06T00:00:00Z {\n}\n";
    fs::write(vault_dir.join("incoming.nom"), ext_raw).expect("write external nom");
    let ext_outcome = core
        .reconcile_external_file_change("incoming.nom", MutationSource::FileWatcher)
        .expect("reconcile external");
    assert_eq!(
        ext_outcome,
        ExternalFileReconcileOutcome::EntityCreated {
            entity_directive: "document".into(),
            entity_id: "7eXtPiPe01".into(),
            relative_path: "incoming.nom".into(),
        }
    );
    assert_eq!(
        fs::read_to_string(vault_dir.join("incoming.nom")).expect("read external"),
        ext_raw
    );
    assert_eq!(
        core.get_entity("7eXtPiPe01")
            .expect("indexed")
            .relative_path,
        "incoming.nom"
    );
    let ext_events = replay_events(&core, last_seq).expect("replay events");
    assert_eq!(ext_events.len(), 1);
    assert_eq!(ext_events[0].source, MutationSource::FileWatcher);
    assert!(matches!(
        &ext_events[0].event,
        CoreEvent::EntityCreated { entity_id, .. } if entity_id == "7eXtPiPe01"
    ));

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn validation_failures_before_persistence_never_mutate_disk_index_or_events() {
    let workspace = unique_temp_dir("validation-isolation");
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    install_pipe_board_plugin(&vault_dir);

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_settings_path(&settings_path)
        .expect("settings");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8"), false)
        .expect("open vault");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");

    let valid = core
        .create_entity(&valid_board_request("boards/Valid.nom"))
        .expect("seed valid board");
    let initial_disk = fs::read_to_string(vault_dir.join("boards/Valid.nom")).expect("read valid");
    let seq_before = core.current_event_seq();

    // 1. Failing structured create into a non-existent folder must leave no stray folder, index row, or event.
    let bad_create = core.create_entity(&CreateEntityRequest {
        attributes: std::collections::BTreeMap::new(),
        blocks: Vec::new(),
        directive: "pipe-board::board".into(),
        fields: Vec::new(),
        relative_path: Some("ghost-folder/Invalid.nom".into()),
        title: "Invalid".into(),
    });
    assert!(matches!(
        bad_create,
        Err(CoreError::SchemaValidationFailed { .. })
    ));
    assert!(!vault_dir.join("ghost-folder").exists());
    assert_eq!(
        core.list_entities(&EntityFilter::default())
            .expect("list")
            .len(),
        1
    );
    assert_eq!(core.current_event_seq(), seq_before);

    // 2. Failing structured save must leave file bytes, SQLite index, and EventBus untouched.
    let mut bad_save_node = valid.file.clone();
    bad_save_node.entity.fields.clear();
    let bad_save = core.save_entity(&bad_save_node, &valid.revision);
    assert!(matches!(
        bad_save,
        Err(CoreError::SchemaValidationFailed { .. })
    ));
    assert_eq!(
        fs::read_to_string(vault_dir.join("boards/Valid.nom")).expect("read after bad save"),
        initial_disk
    );
    assert_eq!(
        core.get_entity(&valid.file.entity.id)
            .expect("valid still indexed")
            .file
            .entity
            .fields
            .len(),
        1
    );
    assert_eq!(core.current_event_seq(), seq_before);

    // 3. Failing raw .nom save (directive mismatch) leaves disk, index, and events untouched.
    let wrong_directive_raw = format!(
        "NOM 1.0.0\n\ndocument {} 2026-12-06T00:00:00Z {{\n}}\n",
        valid.file.entity.id
    );
    let bad_raw = core.save_raw_nom(&valid.file.entity.id, &wrong_directive_raw, &valid.revision);
    assert!(matches!(bad_raw, Err(CoreError::EntityDirectiveMismatch)));
    assert_eq!(
        fs::read_to_string(vault_dir.join("boards/Valid.nom")).expect("read after bad raw"),
        initial_disk
    );
    assert_eq!(core.current_event_seq(), seq_before);

    // 4. Failing raw-text save against a .nom path leaves disk, index, and events untouched.
    let bad_raw_text =
        core.save_raw_text_file("boards/Valid.nom", "raw overwrite", &valid.revision);
    assert!(matches!(bad_raw_text, Err(CoreError::InvalidRawTextPath)));
    assert_eq!(
        fs::read_to_string(vault_dir.join("boards/Valid.nom")).expect("read after bad raw text"),
        initial_disk
    );
    assert_eq!(core.current_event_seq(), seq_before);

    // 5. Failing move onto occupied target leaves source, target, index, and events untouched.
    let second = core
        .create_entity(&valid_board_request("boards/Second.nom"))
        .expect("seed second board");
    let seq_after_second = core.current_event_seq();
    let colliding_move = core.move_entity(
        &valid.file.entity.id,
        "boards/Second.nom",
        Some(&valid.revision),
    );
    assert!(matches!(colliding_move, Err(CoreError::TargetPathExists)));
    assert!(vault_dir.join("boards/Valid.nom").is_file());
    assert!(vault_dir.join("boards/Second.nom").is_file());
    assert_eq!(
        core.get_entity(&second.file.entity.id)
            .expect("second intact")
            .relative_path,
        "boards/Second.nom"
    );
    assert_eq!(core.current_event_seq(), seq_after_second);

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn structured_raw_and_external_mutations_preserve_separate_semantic_rules() {
    let workspace = unique_temp_dir("mode-rules");
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    install_pipe_board_plugin(&vault_dir);

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_settings_path(&settings_path)
        .expect("settings");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8"), false)
        .expect("open vault");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");

    let created = core
        .create_entity(&valid_board_request("Board.nom"))
        .expect("create valid board");

    // Structured write blocks Layer 2 violation.
    let mut invalid_structured = created.file.clone();
    invalid_structured.entity.fields.clear();
    assert!(matches!(
        core.save_entity(&invalid_structured, &created.revision),
        Err(CoreError::SchemaValidationFailed { .. })
    ));

    // Deliberate raw `.nom` file edit allows Layer 2 violation (non-blocking) and surfaces diagnostics.
    let raw_without_required_field = format!(
        "NOM 1.0.0\n\npipe-board::board {} 2026-12-06T00:00:00Z {{\n}}\n",
        created.file.entity.id
    );
    let raw_result = core
        .save_raw_nom_file("Board.nom", &raw_without_required_field, &created.revision)
        .expect("raw nom file save succeeds despite Layer 2 error");
    assert!(matches!(
        raw_result,
        RawNomSaveResult::Valid { ref detail } if !detail.validation.is_conformant()
    ));

    // External reconciliation of a Layer-1-invalid file never rewrites disk, drops stale index entry,
    // and emits VaultFileChanged(Modified).
    let corrupt_disk = "NOM 1.0.0\n\npipe-board::board broken {\n";
    fs::write(vault_dir.join("Board.nom"), corrupt_disk).expect("simulate external corruption");
    let seq_before_reconcile = core.current_event_seq();
    let reconcile = core
        .reconcile_external_file_change("Board.nom", MutationSource::Sync)
        .expect("reconcile corrupt external file");
    assert_eq!(
        reconcile,
        ExternalFileReconcileOutcome::FileChanged {
            change_kind: VaultFileChangeKind::Modified,
            relative_path: "Board.nom".into(),
        }
    );
    assert_eq!(
        fs::read_to_string(vault_dir.join("Board.nom")).expect("corrupt file untouched"),
        corrupt_disk
    );
    assert!(matches!(
        core.get_entity(&created.file.entity.id),
        Err(CoreError::EntityNotFound)
    ));
    let reconcile_events = replay_events(&core, seq_before_reconcile).expect("replay reconcile");
    assert_eq!(reconcile_events.len(), 1);
    assert_eq!(reconcile_events[0].source, MutationSource::Sync);
    assert!(matches!(
        &reconcile_events[0].event,
        CoreEvent::VaultFileChanged {
            change_kind: VaultFileChangeKind::Modified,
            relative_path,
            revision: Some(_),
        } if relative_path == "Board.nom"
    ));

    let _ = fs::remove_dir_all(&workspace);
}
