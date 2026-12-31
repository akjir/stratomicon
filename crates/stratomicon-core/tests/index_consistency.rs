// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests verifying Step 04 commit-point semantics, `IndexHealthStatus` transitions,
//! durable recovery ledger persistence, targeted single-file/prefix repair, rebuild escalation,
//! startup crash recovery, and unrecoverable `Degraded` behavior.

#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use stratomicon_core::{
    ArgumentToken, BlockMember, BlockNode, CoreApi, CoreError, CoreEvent, CoreEventEnvelope,
    CreateEntityRequest, EntityDetail, EntityFilter, EventReplay, FieldNode, FileNode,
    IndexHealthStatus, IndexRepairAction, OpenedVaultFile, RawNomSaveResult, Revision, RuntimeMode,
    VaultFileTagFilter, VaultQuery, INDEX_RECOVERY_LEDGER_FILE_NAME, LOCAL_SETTINGS_FILE_NAME,
};

use crate::common;

type CapturedEvents = Arc<Mutex<Vec<CoreEventEnvelope>>>;

struct TestVaultPaths {
    db_dir: PathBuf,
    local_data_dir: PathBuf,
    vault_dir: PathBuf,
    workspace_root: PathBuf,
}

fn open_test_vault(
    label: &str,
) -> Result<(TestVaultPaths, CoreApi, CapturedEvents), Box<dyn std::error::Error>> {
    let workspace_root = common::unique_temp_vault(label);
    let local_data_dir = workspace_root.join("app-data");
    let vault_dir = workspace_root.join("vault");
    fs::create_dir_all(&vault_dir)?;
    let mut core = common::core_with_app_plugins();
    core.configure_local_data_dir(&local_data_dir)?;
    let captured = Arc::new(Mutex::new(Vec::new()));
    let captured_ref = Arc::clone(&captured);
    let _ = core.subscribe_events(Arc::new(move |envelope: &CoreEventEnvelope| {
        if let Ok(mut list) = captured_ref.lock() {
            list.push(envelope.clone());
        }
    }))?;
    let vault_str = vault_dir.to_str().ok_or("vault path must be valid utf8")?;
    let snapshot = core.open_vault(vault_str, true)?;
    let db_dir = core
        .active_vault_db_dir()
        .ok_or("open vault must expose active_vault_db_dir")?;
    assert_eq!(snapshot.index_health.status, IndexHealthStatus::Current);
    assert!(!snapshot.index_health.recovery_required);
    assert_eq!(snapshot.index_health.dirty_paths, Vec::<String>::new());
    assert!(snapshot.index_health.last_error.is_none());
    clear_events(&captured);
    Ok((
        TestVaultPaths {
            db_dir,
            local_data_dir,
            vault_dir,
            workspace_root,
        },
        core,
        captured,
    ))
}

fn clear_events(captured: &Arc<Mutex<Vec<CoreEventEnvelope>>>) {
    if let Ok(mut list) = captured.lock() {
        list.clear();
    }
}

fn take_events(captured: &Arc<Mutex<Vec<CoreEventEnvelope>>>) -> Vec<CoreEvent> {
    captured
        .lock()
        .map_or_default(|mut list| list.drain(..).map(|envelope| envelope.event).collect())
}

fn sqlite_path(db_dir: &Path) -> PathBuf {
    db_dir.join("index.sqlite3")
}

fn ledger_path(db_dir: &Path) -> PathBuf {
    db_dir.join(INDEX_RECOVERY_LEDGER_FILE_NAME)
}

fn exec_sqlite_batch(db_dir: &Path, sql: &str) -> Result<(), Box<dyn std::error::Error>> {
    exec_sqlite_batch_at(&sqlite_path(db_dir), sql)
}

fn exec_sqlite_batch_at(database_path: &Path, sql: &str) -> Result<(), Box<dyn std::error::Error>> {
    let connection = Connection::open(database_path)?;
    connection.execute_batch(sql)?;
    Ok(())
}

fn create_document(
    core: &mut CoreApi,
    relative_path: &str,
) -> Result<EntityDetail, Box<dyn std::error::Error>> {
    let detail = core.create_entity(&CreateEntityRequest {
        attributes: std::collections::BTreeMap::new(),
        blocks: Vec::new(),
        directive: "document".to_owned(),
        fields: vec![FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord("0.1.0".to_owned())],
            name: "doc_spec".to_owned(),
            span: None,
        }],
        relative_path: Some(relative_path.to_owned()),
        title: String::new(),
    })?;
    Ok(detail)
}

fn append_text_block(file: &mut FileNode, id: &str, body: &str) {
    file.entity.blocks.push(BlockNode {
        attributes: std::collections::BTreeMap::new(),
        children: vec![BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(body.to_owned())],
            name: "body".to_owned(),
            span: None,
        })],
        directive: "text".to_owned(),
        id: id.to_owned(),
        modified: None,
        span: None,
    });
}

#[test]
fn stage4_failure_on_save_and_create_preserves_disk_commit_and_repairs_single_file(
) -> Result<(), Box<dyn std::error::Error>> {
    let (paths, mut core, events) = open_test_vault("stage4-save-create-repair")?;

    let initial = create_document(&mut core, "Alpha.nom")?;
    assert_eq!(initial.index_status, IndexHealthStatus::Current);
    clear_events(&events);

    // Inject deterministic Stage 4 SQLite write failure after Stage 3 disk commit.
    exec_sqlite_batch(
        &paths.db_dir,
        "CREATE TRIGGER fail_stage4_insert BEFORE INSERT ON entities \
         BEGIN SELECT RAISE(ABORT, 'injected_stage4_insert_failure'); END; \
         CREATE TRIGGER fail_stage4_insert_upd BEFORE UPDATE ON entities \
         BEGIN SELECT RAISE(ABORT, 'injected_stage4_insert_failure'); END;",
    )?;

    let mut updated_file = initial.file.clone();
    append_text_block(
        &mut updated_file,
        "b1StG4",
        "Committed on disk despite Stage 4 error",
    );

    let saved = core.save_entity(&updated_file, &initial.revision)?;
    assert_ne!(saved.revision, initial.revision);
    assert_eq!(saved.index_status, IndexHealthStatus::Dirty);

    // Disk file MUST contain the committed change with matching SHA-256 revision.
    let disk_raw = fs::read_to_string(paths.vault_dir.join("Alpha.nom"))?;
    assert!(disk_raw.contains("Committed on disk despite Stage 4 error"));
    assert_eq!(
        Revision::from_bytes(disk_raw.as_bytes()).as_str(),
        saved.revision
    );

    // Stage 5 MUST emit both the regular EntityUpdated event (with new revision) and IndexHealthChanged(Dirty).
    let save_events = take_events(&events);
    assert!(save_events.iter().any(|event| matches!(
        event,
        CoreEvent::EntityUpdated {
            entity_id,
            relative_path,
            revision,
            ..
        } if entity_id == &initial.file.entity.id
            && relative_path == "Alpha.nom"
            && revision.as_deref() == Some(saved.revision.as_str())
    )));
    assert!(save_events.iter().any(|event| matches!(
        event,
        CoreEvent::IndexHealthChanged { health }
            if health.status == IndexHealthStatus::Dirty
                && health.dirty_paths == vec!["Alpha.nom".to_owned()]
                && health.recovery_required
                && health.last_error.is_some()
    )));

    // Durable recovery ledger outside SQLite MUST persist Alpha.nom.
    let ledger_raw = fs::read_to_string(ledger_path(&paths.db_dir))?;
    assert!(ledger_raw.contains("Alpha.nom"));

    // Create a second file while Stage 4 still fails -> commits to disk and appends to ledger.
    let created = create_document(&mut core, "Beta.nom")?;
    assert_eq!(created.index_status, IndexHealthStatus::Dirty);
    assert!(paths.vault_dir.join("Beta.nom").is_file());
    let create_events = take_events(&events);
    assert!(create_events.iter().any(|event| matches!(
        event,
        CoreEvent::EntityCreated {
            relative_path,
            revision,
            ..
        } if relative_path == "Beta.nom"
            && revision.as_deref() == Some(created.revision.as_str())
    )));

    let dirty_health = core.get_index_health()?;
    assert_eq!(dirty_health.status, IndexHealthStatus::Dirty);
    assert_eq!(
        dirty_health.dirty_paths,
        vec!["Alpha.nom".to_owned(), "Beta.nom".to_owned()]
    );
    assert!(dirty_health.last_error.is_some());

    // Remove injected fault and run targeted single-file repair (no full rebuild).
    exec_sqlite_batch(
        &paths.db_dir,
        "DROP TRIGGER fail_stage4_insert; DROP TRIGGER fail_stage4_insert_upd;",
    )?;
    let report = core.repair_index(false)?;
    assert_eq!(report.action, IndexRepairAction::SingleFileRepair);
    assert_eq!(report.health.status, IndexHealthStatus::Current);
    assert!(!report.health.recovery_required);
    assert_eq!(report.health.dirty_paths, Vec::<String>::new());
    assert!(report.health.last_error.is_none());
    assert_eq!(
        report.repaired_paths,
        vec!["Alpha.nom".to_owned(), "Beta.nom".to_owned()]
    );
    assert!(!ledger_path(&paths.db_dir).exists());

    // SQLite index MUST now contain the updated Alpha block and newly created Beta entity.
    let searched = core.list_entities(&EntityFilter {
        search_query: Some("Committed on disk despite Stage 4 error".to_owned()),
        ..EntityFilter::default()
    })?;
    assert_eq!(searched.len(), 1);
    assert_eq!(searched[0].relative_path, "Alpha.nom");
    let beta_from_index = core.get_entity(&created.file.entity.id)?;
    assert_eq!(beta_from_index.relative_path, "Beta.nom");
    assert_eq!(beta_from_index.index_status, IndexHealthStatus::Current);

    let repair_events = take_events(&events);
    assert!(repair_events.iter().any(|event| matches!(
        event,
        CoreEvent::IndexHealthChanged { health } if health.status == IndexHealthStatus::Current
    )));

    let _ = fs::remove_dir_all(&paths.workspace_root);
    Ok(())
}

#[test]
fn subsequent_successful_save_opportunistically_self_heals_dirty_path(
) -> Result<(), Box<dyn std::error::Error>> {
    let (paths, mut core, events) = open_test_vault("opportunistic-self-heal")?;

    let initial = create_document(&mut core, "SelfHeal.nom")?;
    clear_events(&events);

    exec_sqlite_batch(
        &paths.db_dir,
        "CREATE TRIGGER fail_once_insert BEFORE INSERT ON entities \
         BEGIN SELECT RAISE(ABORT, 'transient_stage4_failure'); END; \
         CREATE TRIGGER fail_once_insert_upd BEFORE UPDATE ON entities \
         BEGIN SELECT RAISE(ABORT, 'transient_stage4_failure'); END;",
    )?;

    let mut first_edit = initial.file.clone();
    append_text_block(
        &mut first_edit,
        "b1Hea1",
        "First edit during transient fault",
    );
    let dirty_save = core.save_entity(&first_edit, &initial.revision)?;
    assert_eq!(dirty_save.index_status, IndexHealthStatus::Dirty);
    assert!(ledger_path(&paths.db_dir).exists());
    clear_events(&events);

    // Clear the transient SQLite fault; the next write to the same path must self-heal back to Current.
    exec_sqlite_batch(
        &paths.db_dir,
        "DROP TRIGGER fail_once_insert; DROP TRIGGER fail_once_insert_upd;",
    )?;
    let mut second_edit = dirty_save.file.clone();
    append_text_block(&mut second_edit, "b2Hea2", "Second edit heals dirty ledger");
    let healed_save = core.save_entity(&second_edit, &dirty_save.revision)?;
    assert_eq!(healed_save.index_status, IndexHealthStatus::Current);
    assert!(!ledger_path(&paths.db_dir).exists());
    assert_eq!(core.get_index_health()?.status, IndexHealthStatus::Current);

    let heal_events = take_events(&events);
    assert!(heal_events.iter().any(|event| matches!(
        event,
        CoreEvent::IndexHealthChanged { health }
            if health.status == IndexHealthStatus::Current
                && health.dirty_paths.is_empty()
                && health.last_error.is_none()
    )));

    let _ = fs::remove_dir_all(&paths.workspace_root);
    Ok(())
}

#[test]
fn stage4_failure_on_delete_preserves_disk_delete_and_single_file_repair_removes_orphan(
) -> Result<(), Box<dyn std::error::Error>> {
    let (paths, mut core, events) = open_test_vault("stage4-delete-repair")?;

    let first = create_document(&mut core, "DeleteByEntity.nom")?;
    let second = create_document(&mut core, "DeleteByFile.nom")?;
    clear_events(&events);

    exec_sqlite_batch(
        &paths.db_dir,
        "CREATE TRIGGER fail_stage4_delete BEFORE DELETE ON entities \
         BEGIN SELECT RAISE(ABORT, 'injected_stage4_delete_failure'); END;",
    )?;

    let delete_stats = core.delete_entity(&first.file.entity.id, Some(&first.revision))?;
    assert_eq!(delete_stats.index_status, IndexHealthStatus::Dirty);
    assert!(!paths.vault_dir.join("DeleteByEntity.nom").exists());

    core.delete_vault_file("DeleteByFile.nom", Some(&second.revision))?;
    assert!(!paths.vault_dir.join("DeleteByFile.nom").exists());

    let delete_events = take_events(&events);
    assert!(delete_events.iter().any(|event| matches!(
        event,
        CoreEvent::EntityDeleted { entity_id, relative_path, .. }
            if entity_id == &first.file.entity.id && relative_path == "DeleteByEntity.nom"
    )));
    assert!(delete_events.iter().any(|event| matches!(
        event,
        CoreEvent::IndexHealthChanged { health } if health.status == IndexHealthStatus::Dirty
    )));

    // Both orphaned rows still exist in SQLite until repair runs.
    let stale_list = core.list_entities(&EntityFilter::default())?;
    assert!(stale_list
        .iter()
        .any(|item| item.id == first.file.entity.id));
    assert!(stale_list
        .iter()
        .any(|item| item.id == second.file.entity.id));

    exec_sqlite_batch(&paths.db_dir, "DROP TRIGGER fail_stage4_delete;")?;
    let report = core.repair_index(false)?;
    assert_eq!(report.action, IndexRepairAction::SingleFileRepair);
    assert_eq!(report.health.status, IndexHealthStatus::Current);
    assert!(!ledger_path(&paths.db_dir).exists());

    let remaining = core.list_entities(&EntityFilter::default())?;
    assert!(!remaining.iter().any(|item| item.id == first.file.entity.id));
    assert!(!remaining
        .iter()
        .any(|item| item.id == second.file.entity.id));

    let _ = fs::remove_dir_all(&paths.workspace_root);
    Ok(())
}

#[test]
fn stage4_failure_on_folder_rename_preserves_disk_commit_and_repairs_prefixes(
) -> Result<(), Box<dyn std::error::Error>> {
    let (paths, mut core, events) = open_test_vault("stage4-folder-rename")?;

    let nested = create_document(&mut core, "projects/Plan.nom")?;
    clear_events(&events);

    exec_sqlite_batch(
        &paths.db_dir,
        "CREATE TRIGGER fail_stage4_update BEFORE UPDATE ON entities \
         BEGIN SELECT RAISE(ABORT, 'injected_stage4_folder_update_failure'); END;",
    )?;

    // Folder rename commits on disk without rolling back even though SQLite UPDATE fails.
    let renamed = core.rename_folder("projects", "initiatives")?;
    assert_eq!(renamed.old_relative_path, "projects");
    assert_eq!(renamed.new_relative_path, "initiatives");
    assert_eq!(renamed.index_status, IndexHealthStatus::Dirty);
    assert!(!paths.vault_dir.join("projects").exists());
    assert!(paths
        .vault_dir
        .join("initiatives")
        .join("Plan.nom")
        .is_file());

    let health = core.get_index_health()?;
    assert_eq!(health.status, IndexHealthStatus::Dirty);
    assert_eq!(
        health.dirty_prefixes,
        vec!["initiatives".to_owned(), "projects".to_owned()]
    );
    let rename_events = take_events(&events);
    assert!(rename_events.iter().any(|event| matches!(
        event,
        CoreEvent::FolderRenamed {
            old_relative_path,
            new_relative_path,
            ..
        } if old_relative_path == "projects" && new_relative_path == "initiatives"
    )));
    assert!(rename_events.iter().any(|event| matches!(
        event,
        CoreEvent::IndexHealthChanged { health } if health.status == IndexHealthStatus::Dirty
    )));

    // Dropping trigger and running targeted repair reconciles both prefixes cleanly.
    exec_sqlite_batch(&paths.db_dir, "DROP TRIGGER fail_stage4_update;")?;
    let report = core.repair_index(false)?;
    assert_eq!(report.action, IndexRepairAction::SingleFileRepair);
    assert_eq!(report.health.status, IndexHealthStatus::Current);
    assert!(!ledger_path(&paths.db_dir).exists());

    let resolved = core.get_entity(&nested.file.entity.id)?;
    assert_eq!(resolved.relative_path, "initiatives/Plan.nom");

    let _ = fs::remove_dir_all(&paths.workspace_root);
    Ok(())
}

#[test]
fn failed_single_file_repair_escalates_through_rebuilding_to_current(
) -> Result<(), Box<dyn std::error::Error>> {
    let (paths, mut core, events) = open_test_vault("repair-escalates-rebuild")?;

    let initial = create_document(&mut core, "Escalate.nom")?;
    clear_events(&events);

    exec_sqlite_batch(
        &paths.db_dir,
        "CREATE TRIGGER persistent_stage4_fail BEFORE INSERT ON entities \
         BEGIN SELECT RAISE(ABORT, 'persistent_sqlite_trigger'); END; \
         CREATE TRIGGER persistent_stage4_fail_upd BEFORE UPDATE ON entities \
         BEGIN SELECT RAISE(ABORT, 'persistent_sqlite_trigger'); END;",
    )?;

    let mut updated = initial.file.clone();
    append_text_block(
        &mut updated,
        "b1Esc1",
        "Recovered via escalated full rebuild",
    );
    let saved = core.save_entity(&updated, &initial.revision)?;
    assert_eq!(saved.index_status, IndexHealthStatus::Dirty);
    clear_events(&events);

    // Leave the broken trigger installed on index.sqlite3 so targeted single-file repair fails
    // and automatically escalates: Dirty -> Rebuilding -> atomic staging swap -> Current.
    let report = core.repair_index(false)?;
    assert_eq!(report.action, IndexRepairAction::FullRebuild);
    assert_eq!(report.health.status, IndexHealthStatus::Current);
    assert!(!ledger_path(&paths.db_dir).exists());

    let transition_statuses: Vec<IndexHealthStatus> = take_events(&events)
        .into_iter()
        .filter_map(|event| match event {
            CoreEvent::IndexHealthChanged { health } => Some(health.status),
            _ => None,
        })
        .collect();
    assert_eq!(
        transition_statuses,
        vec![IndexHealthStatus::Rebuilding, IndexHealthStatus::Current]
    );

    let searched = core.list_entities(&EntityFilter {
        search_query: Some("Recovered via escalated full rebuild".to_owned()),
        ..EntityFilter::default()
    })?;
    assert_eq!(searched.len(), 1);
    assert_eq!(searched[0].relative_path, "Escalate.nom");

    let _ = fs::remove_dir_all(&paths.workspace_root);
    Ok(())
}

#[test]
fn startup_crash_recovery_repairs_stage3_to_stage4_crash_and_interrupted_or_corrupt_rebuild(
) -> Result<(), Box<dyn std::error::Error>> {
    let (paths, mut core, _events) = open_test_vault("startup-crash-recovery")?;

    let created = create_document(&mut core, "CrashNote.nom")?;
    let entity_id = created.file.entity.id.clone();
    let _ = core.close_vault();

    // Case B: Simulate process crash after Stage 3 disk write and before Stage 4 SQLite update.
    let updated_raw = format!(
        "NOM 1.0.0\n\ndocument {entity_id} 2026-12-23T08:00:00Z {{\n    doc_spec 0.1.0\n\n    text b1CrSh 2026-12-23T08:00:00Z {{\n        body \"Recovered after Stage 3 crash\"\n    }}\n}}\n"
    );
    fs::write(paths.vault_dir.join("CrashNote.nom"), &updated_raw)?;
    fs::write(
        ledger_path(&paths.db_dir),
        "{\n  \"schema_version\": 1,\n  \"dirty_paths\": [\"CrashNote.nom\"],\n  \"dirty_prefixes\": [],\n  \"full_rebuild_required\": false,\n  \"rebuilding\": false\n}\n",
    )?;

    let vault_str = paths.vault_dir.to_str().ok_or("vault path utf8")?;
    let mut reopened = common::core_with_app_plugins();
    reopened.configure_local_data_dir(&paths.local_data_dir)?;
    let reopened_events = Arc::new(Mutex::new(Vec::new()));
    let reopened_events_ref = Arc::clone(&reopened_events);
    let _ = reopened.subscribe_events(Arc::new(move |envelope: &CoreEventEnvelope| {
        if let Ok(mut list) = reopened_events_ref.lock() {
            list.push(envelope.clone());
        }
    }))?;

    let snapshot_b = reopened.open_vault(vault_str, false)?;
    assert_eq!(snapshot_b.index_health.status, IndexHealthStatus::Current);
    assert!(!ledger_path(&paths.db_dir).exists());
    let hits = reopened.list_entities(&EntityFilter {
        search_query: Some("Recovered after Stage 3 crash".to_owned()),
        ..EntityFilter::default()
    })?;
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, entity_id);
    assert!(take_events(&reopened_events).iter().any(|event| matches!(
        event,
        CoreEvent::IndexHealthChanged { health } if health.status == IndexHealthStatus::Current
    )));
    let _ = reopened.close_vault();

    // Case C1: Simulate crash mid-rebuild (rebuilding: true marker in recovery ledger).
    fs::write(
        ledger_path(&paths.db_dir),
        "{\n  \"schema_version\": 1,\n  \"dirty_paths\": [],\n  \"dirty_prefixes\": [],\n  \"full_rebuild_required\": false,\n  \"rebuilding\": true\n}\n",
    )?;
    let snapshot_c1 = reopened.open_vault(vault_str, false)?;
    assert_eq!(snapshot_c1.index_health.status, IndexHealthStatus::Current);
    assert!(!ledger_path(&paths.db_dir).exists());
    assert_eq!(
        reopened.get_entity(&entity_id)?.relative_path,
        "CrashNote.nom"
    );
    let _ = reopened.close_vault();

    // Case C2: Corrupt SQLite database header on disk -> startup rebuilds automatically from .nom.
    fs::write(sqlite_path(&paths.db_dir), b"corrupt-sqlite-header-bytes")?;
    let snapshot_c2 = reopened.open_vault(vault_str, false)?;
    assert_eq!(snapshot_c2.index_health.status, IndexHealthStatus::Current);
    assert!(!ledger_path(&paths.db_dir).exists());
    assert_eq!(
        reopened.get_entity(&entity_id)?.relative_path,
        "CrashNote.nom"
    );

    let _ = fs::remove_dir_all(&paths.workspace_root);
    Ok(())
}

#[test]
fn unrecoverable_index_error_enters_degraded_without_panic_preserving_nom_files(
) -> Result<(), Box<dyn std::error::Error>> {
    let (paths, mut core, _events) = open_test_vault("unrecoverable-degraded")?;

    let created = create_document(&mut core, "Resilient.nom")?;
    let entity_id = created.file.entity.id.clone();
    let _ = core.close_vault();

    // Replace index.sqlite3 with a non-empty directory so SQLite open and atomic rename both fail
    // deterministically across Linux, Windows, and Android regardless of privilege level.
    let db_path = sqlite_path(&paths.db_dir);
    let _ = fs::remove_file(&db_path);
    let _ = fs::remove_file(db_path.with_extension("sqlite3-wal"));
    let _ = fs::remove_file(db_path.with_extension("sqlite3-shm"));
    fs::create_dir_all(db_path.join("blocker"))?;

    let vault_str = paths.vault_dir.to_str().ok_or("vault path utf8")?;
    let mut degraded_core = common::core_with_app_plugins();
    degraded_core.configure_local_data_dir(&paths.local_data_dir)?;
    let degraded_events = Arc::new(Mutex::new(Vec::new()));
    let degraded_events_ref = Arc::clone(&degraded_events);
    let _ = degraded_core.subscribe_events(Arc::new(move |envelope: &CoreEventEnvelope| {
        if let Ok(mut list) = degraded_events_ref.lock() {
            list.push(envelope.clone());
        }
    }))?;

    let snapshot = degraded_core.open_vault(vault_str, false)?;
    assert_eq!(snapshot.index_health.status, IndexHealthStatus::Degraded);
    assert!(snapshot.index_health.recovery_required);
    assert!(snapshot.index_health.last_error.is_some());
    assert!(take_events(&degraded_events).iter().any(|event| matches!(
        event,
        CoreEvent::IndexHealthChanged { health }
            if health.status == IndexHealthStatus::Degraded && health.last_error.is_some()
    )));

    // Index-dependent queries must return a clear typed IndexDegraded error.
    assert!(matches!(
        degraded_core.list_entities(&EntityFilter::default()),
        Err(CoreError::IndexDegraded)
    ));
    assert!(matches!(
        degraded_core.get_entity(&entity_id),
        Err(CoreError::IndexDegraded)
    ));

    // Direct .nom reads and writes remain safe and preserve Single Source of Truth without corruption.
    let opened = degraded_core.open_vault_file("Resilient.nom", None)?;
    let current_rev = match opened {
        OpenedVaultFile::NomEntity { detail, .. } => {
            assert_eq!(detail.index_status, IndexHealthStatus::Degraded);
            assert_eq!(detail.file.entity.id, entity_id);
            detail.revision
        }
        other => return Err(format!("expected NomEntity in degraded mode, got {other:?}").into()),
    };

    let updated_raw = format!(
        "NOM 1.0.0\n\ndocument {entity_id} 2026-12-23T09:00:00Z {{\n    doc_spec 0.1.0\n\n    text b1DeGr 2026-12-23T09:00:00Z {{\n        body \"Written safely while SQLite is degraded\"\n    }}\n}}\n"
    );
    let save_result =
        degraded_core.save_raw_nom_file("Resilient.nom", &updated_raw, &current_rev)?;
    match save_result {
        RawNomSaveResult::Valid { detail } => {
            assert_eq!(detail.index_status, IndexHealthStatus::Degraded);
            assert_ne!(detail.revision, current_rev);
        }
        other @ RawNomSaveResult::Invalid { .. } => {
            return Err(format!("expected Valid raw save in degraded mode, got {other:?}").into())
        }
    }
    assert!(fs::read_to_string(paths.vault_dir.join("Resilient.nom"))?
        .contains("Written safely while SQLite is degraded"));

    // Remove the blocking directory and run explicit repair -> full rebuild restores Current.
    fs::remove_dir_all(&db_path)?;
    let report = degraded_core.repair_index(false)?;
    assert_eq!(report.action, IndexRepairAction::FullRebuild);
    assert_eq!(report.health.status, IndexHealthStatus::Current);
    assert!(!report.health.recovery_required);
    assert!(report.health.last_error.is_none());
    assert!(!ledger_path(&paths.db_dir).exists());

    let indexed_after_recovery = degraded_core.list_entities(&EntityFilter {
        search_query: Some("Written safely while SQLite is degraded".to_owned()),
        ..EntityFilter::default()
    })?;
    assert_eq!(indexed_after_recovery.len(), 1);
    assert_eq!(indexed_after_recovery[0].id, entity_id);

    let _ = fs::remove_dir_all(&paths.workspace_root);
    Ok(())
}

#[test]
fn concurrent_mutation_during_off_lock_rebuild_preserves_rebuilding_status_and_query_barriers(
) -> Result<(), Box<dyn std::error::Error>> {
    let (paths, mut core, _events) = open_test_vault("rebuilding-clobber")?;
    let read_handle = core.read_handle();
    let query = VaultQuery::default();

    let prepared = core.begin_index_rebuild()?;
    assert_eq!(
        core.get_index_health()?.status,
        IndexHealthStatus::Rebuilding
    );
    assert!(matches!(
        core.query_vault(&query),
        Err(CoreError::IndexDegraded)
    ));
    assert!(matches!(
        read_handle.query_vault(&query),
        Err(CoreError::IndexDegraded)
    ));

    // Concurrent .nom mutation while prepared.build_staging() runs off-lock.
    let _ = create_document(&mut core, "Concurrent.nom")?;

    assert_eq!(
        core.get_index_health()?.status,
        IndexHealthStatus::Rebuilding,
        "concurrent commit during off-lock rebuild must not clobber Rebuilding into Dirty"
    );
    assert!(
        matches!(core.query_vault(&query), Err(CoreError::IndexDegraded)),
        "CoreApi::query_vault must remain blocked while Rebuilding"
    );
    assert!(
        matches!(
            read_handle.query_vault(&query),
            Err(CoreError::IndexDegraded)
        ),
        "CoreReadHandle::query_vault must remain blocked while Rebuilding"
    );

    let built = prepared.build_staging()?;
    let _ = core.commit_index_rebuild(built)?;
    assert_eq!(core.get_index_health()?.status, IndexHealthStatus::Current);
    assert!(core.query_vault(&query).is_ok());

    let _ = fs::remove_dir_all(&paths.workspace_root);
    Ok(())
}

#[test]
fn aborted_rebuild_does_not_downgrade_degraded_index_to_dirty_or_unblock_queries(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault_dir = common::unique_temp_vault("degraded-downgrade");
    fs::create_dir_all(&vault_dir)?;
    fs::write(
        vault_dir.join("Alpha.nom"),
        "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
    )?;
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core.open_vault(vault_dir.to_str().ok_or("utf8 path")?, false)?;

    let first_prepared = core.begin_index_rebuild()?;
    core.fail_index_rebuild(first_prepared.vault_epoch(), &CoreError::IndexDegraded);
    assert_eq!(core.get_index_health()?.status, IndexHealthStatus::Degraded);
    assert!(matches!(
        core.list_entities(&EntityFilter::default()),
        Err(CoreError::IndexDegraded)
    ));

    // Start a second rebuild and remove its staging file so commit_index_rebuild fails during swap.
    let second_prepared = core.begin_index_rebuild()?;
    let built = second_prepared.build_staging()?;
    let db_dir = core
        .active_vault_db_dir()
        .ok_or("open vault must expose active_vault_db_dir")?;
    for entry in fs::read_dir(&db_dir)? {
        let path = entry?.path();
        if path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("rebuild-staging-"))
        {
            fs::remove_file(path)?;
        }
    }
    assert!(core.commit_index_rebuild(built).is_err());

    assert_eq!(
        core.get_index_health()?.status,
        IndexHealthStatus::Degraded,
        "aborted rebuild must never downgrade Degraded to Dirty"
    );
    assert!(matches!(
        core.list_entities(&EntityFilter::default()),
        Err(CoreError::IndexDegraded)
    ));

    let _ = fs::remove_dir_all(&vault_dir);
    Ok(())
}

#[test]
fn commit_index_rebuild_recovers_from_degraded_when_concurrent_write_occurs_during_staging(
) -> Result<(), Box<dyn std::error::Error>> {
    let (paths, mut core, _events) = open_test_vault("degraded-concurrent-write-rebuild")?;
    let created = create_document(&mut core, "Resilient.nom")?;
    let entity_id = created.file.entity.id.clone();
    let _ = core.close_vault();

    // Force Degraded with self.index = None by obstructing index.sqlite3 with a directory.
    let db_path = sqlite_path(&paths.db_dir);
    let _ = fs::remove_file(&db_path);
    let _ = fs::remove_file(db_path.with_extension("sqlite3-wal"));
    let _ = fs::remove_file(db_path.with_extension("sqlite3-shm"));
    fs::create_dir_all(db_path.join("blocker"))?;

    let vault_str = paths.vault_dir.to_str().ok_or("utf8 path")?;
    let mut degraded_core = common::core_with_app_plugins();
    degraded_core.configure_local_data_dir(&paths.local_data_dir)?;
    let snapshot = degraded_core.open_vault(vault_str, false)?;
    assert_eq!(snapshot.index_health.status, IndexHealthStatus::Degraded);

    // Clear the blocker and start an off-lock rebuild.
    fs::remove_dir_all(&db_path)?;
    let prepared = degraded_core.begin_index_rebuild()?;
    let built = prepared.build_staging()?;

    // Commit a raw .nom edit on disk while staging ran off-lock -> Stage 4 returns IndexDegraded
    // and content_revision increments.
    let current_rev = match degraded_core.open_vault_file("Resilient.nom", None)? {
        OpenedVaultFile::NomEntity { detail, .. } => detail.revision,
        other => return Err(format!("expected NomEntity, got {other:?}").into()),
    };
    let updated_raw = format!(
        "NOM 1.0.0\n\ndocument {entity_id} 2026-12-23T09:30:00Z {{\n    doc_spec 0.1.0\n\n    text b1CoNc 2026-12-23T09:30:00Z {{\n        body \"Concurrent raw edit during degraded staging\"\n    }}\n}}\n"
    );
    let _ = degraded_core.save_raw_nom_file("Resilient.nom", &updated_raw, &current_rev)?;

    let stats = degraded_core.commit_index_rebuild(built);
    assert!(
        stats.is_ok(),
        "commit_index_rebuild must catch up and mark Current: {stats:?}"
    );
    assert_eq!(
        degraded_core.get_index_health()?.status,
        IndexHealthStatus::Current
    );
    let hits = degraded_core.list_entities(&EntityFilter {
        search_query: Some("Concurrent raw edit during degraded staging".to_owned()),
        ..EntityFilter::default()
    })?;
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, entity_id);

    let _ = fs::remove_dir_all(&paths.workspace_root);
    Ok(())
}

#[test]
fn degraded_index_blocks_queries_across_writer_and_readers_when_rebuild_begins(
) -> Result<(), Box<dyn std::error::Error>> {
    let vault_dir = common::unique_temp_vault("degraded-rebuild-escape");
    fs::create_dir_all(&vault_dir)?;
    fs::write(
        vault_dir.join("Alpha.nom"),
        "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
    )?;
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core.open_vault(vault_dir.to_str().ok_or("utf8 path")?, false)?;
    let read_handle = core.read_handle();
    let epoch = core.vault_epoch();

    core.fail_index_rebuild(epoch, &CoreError::IndexDegraded);
    assert_eq!(core.get_index_health()?.status, IndexHealthStatus::Degraded);
    assert!(matches!(
        core.list_entities(&EntityFilter::default()),
        Err(CoreError::IndexDegraded)
    ));
    assert!(matches!(
        read_handle.list_entities(&EntityFilter::default()),
        Err(CoreError::IndexDegraded)
    ));

    let _prepared = core.begin_index_rebuild()?;
    assert_eq!(
        core.get_index_health()?.status,
        IndexHealthStatus::Rebuilding
    );
    assert!(
        matches!(
            core.list_entities(&EntityFilter::default()),
            Err(CoreError::IndexDegraded)
        ),
        "CoreApi must continue returning IndexDegraded while rebuilding a degraded index"
    );
    assert!(
        matches!(
            read_handle.list_entities(&EntityFilter::default()),
            Err(CoreError::IndexDegraded)
        ),
        "CoreReadHandle must continue returning IndexDegraded while rebuilding a degraded index"
    );

    let _ = fs::remove_dir_all(&vault_dir);
    Ok(())
}

#[test]
fn relocate_folder_while_dirty_reconciles_subtrees_without_dropping_or_orphaning_entities(
) -> Result<(), Box<dyn std::error::Error>> {
    // Case 1: Dirty source prefix (`projects -> initiatives` fails Stage 4, then `initiatives -> shipped`).
    let (source_paths, mut source_core, _source_events) = open_test_vault("relocate-dirty-source")?;
    let plan_document = create_document(&mut source_core, "projects/Plan.nom")?;
    let plan_entity_id = plan_document.file.entity.id.clone();

    exec_sqlite_batch(
        &source_paths.db_dir,
        "CREATE TRIGGER fail_upd BEFORE UPDATE ON entities \
         BEGIN SELECT RAISE(ABORT, 'fail'); END;",
    )?;
    let first_rename = source_core.rename_folder("projects", "initiatives")?;
    assert_eq!(first_rename.index_status, IndexHealthStatus::Dirty);

    exec_sqlite_batch(&source_paths.db_dir, "DROP TRIGGER fail_upd;")?;
    let _second_rename = source_core.rename_folder("initiatives", "shipped")?;
    assert!(source_paths.vault_dir.join("shipped/Plan.nom").is_file());

    let source_repair = source_core.repair_index(false)?;
    assert_eq!(source_repair.health.status, IndexHealthStatus::Current);
    let resolved_plan = source_core
        .get_entity(&plan_entity_id)
        .expect("moved entity must survive targeted repair after dirty source rename");
    assert_eq!(resolved_plan.relative_path, "shipped/Plan.nom");
    let _ = fs::remove_dir_all(&source_paths.workspace_root);

    // Case 2: Dirty target prefix (`delete_folder("archive")` fails Stage 4, then `rename_folder("drafts", "archive")`).
    let (paths_2, mut core_2, _events_2) = open_test_vault("relocate-dirty-target")?;
    let ghost_doc = create_document(&mut core_2, "archive/Ghost.nom")?;
    let keep_doc = create_document(&mut core_2, "drafts/Keep.nom")?;
    exec_sqlite_batch(
        &paths_2.db_dir,
        "CREATE TRIGGER fail_del BEFORE DELETE ON entities \
         BEGIN SELECT RAISE(ABORT, 'fail'); END;",
    )?;
    let deleted_archive = core_2.delete_folder("archive", true)?;
    assert_eq!(deleted_archive.index_status, IndexHealthStatus::Dirty);

    exec_sqlite_batch(&paths_2.db_dir, "DROP TRIGGER fail_del;")?;
    let renamed_into_archive = core_2.rename_folder("drafts", "archive")?;
    if renamed_into_archive.index_status != IndexHealthStatus::Current {
        let _ = core_2.repair_index(false)?;
    }
    assert_eq!(
        core_2.get_index_health()?.status,
        IndexHealthStatus::Current
    );
    assert!(
        matches!(
            core_2.get_entity(&ghost_doc.file.entity.id),
            Err(CoreError::EntityNotFound)
        ),
        "deleted ghost entity in dirty target prefix must not survive under Current status"
    );
    assert_eq!(
        core_2.get_entity(&keep_doc.file.entity.id)?.relative_path,
        "archive/Keep.nom"
    );
    let _ = fs::remove_dir_all(&paths_2.workspace_root);

    // Case 3: Dirty descendant dirty_paths (`projects/Alpha.nom` stale + `projects/Beta.nom` unindexed)
    // before `rename_folder("projects", "archive")`.
    let (paths_3, mut core_3, _events_3) = open_test_vault("relocate-dirty-descendants")?;
    let alpha = create_document(&mut core_3, "projects/Alpha.nom")?;
    exec_sqlite_batch(
        &paths_3.db_dir,
        "CREATE TRIGGER fail_ins BEFORE INSERT ON entities \
         BEGIN SELECT RAISE(ABORT, 'fail'); END; \
         CREATE TRIGGER fail_ins_upd BEFORE UPDATE ON entities \
         BEGIN SELECT RAISE(ABORT, 'fail'); END;",
    )?;
    let mut alpha_v2 = alpha.file.clone();
    append_text_block(&mut alpha_v2, "b1AlPh", "UpdatedAlphaTokenV2");
    let saved_alpha = core_3.save_entity(&alpha_v2, &alpha.revision)?;
    assert_eq!(saved_alpha.index_status, IndexHealthStatus::Dirty);
    let beta = create_document(&mut core_3, "projects/Beta.nom")?;
    assert_eq!(beta.index_status, IndexHealthStatus::Dirty);

    exec_sqlite_batch(
        &paths_3.db_dir,
        "DROP TRIGGER fail_ins; DROP TRIGGER fail_ins_upd;",
    )?;
    let renamed_3 = core_3.rename_folder("projects", "archive")?;
    if renamed_3.index_status != IndexHealthStatus::Current {
        let _ = core_3.repair_index(false)?;
    }
    assert_eq!(
        core_3.get_index_health()?.status,
        IndexHealthStatus::Current
    );
    let alpha_hits = core_3.list_entities(&EntityFilter {
        search_query: Some("UpdatedAlphaTokenV2".to_owned()),
        ..EntityFilter::default()
    })?;
    assert_eq!(
        alpha_hits.len(),
        1,
        "renamed dirty descendant Alpha.nom must have refreshed FTS content"
    );
    assert_eq!(alpha_hits[0].relative_path, "archive/Alpha.nom");
    assert_eq!(
        core_3.get_entity(&beta.file.entity.id)?.relative_path,
        "archive/Beta.nom",
        "renamed unindexed dirty descendant Beta.nom must be indexed"
    );

    let _ = fs::remove_dir_all(&paths_3.workspace_root);
    Ok(())
}

#[test]
fn move_vault_file_on_dirty_unindexed_nom_reconciles_sqlite_and_clears_target_ghost(
) -> Result<(), Box<dyn std::error::Error>> {
    let (paths, mut core, _events) = open_test_vault("move-dirty-unindexed-nom")?;

    // Inject transient Stage 4 failure during create_entity so notes/Alpha.nom is on disk,
    // missing from SQLite, and tracked in dirty_paths.
    exec_sqlite_batch(
        &paths.db_dir,
        "CREATE TRIGGER fail_ins BEFORE INSERT ON entities \
         BEGIN SELECT RAISE(ABORT, 'fail'); END;",
    )?;
    let created = create_document(&mut core, "notes/Alpha.nom")?;
    let entity_id = created.file.entity.id.clone();
    assert_eq!(created.index_status, IndexHealthStatus::Dirty);
    assert_eq!(
        core.get_index_health()?.dirty_paths,
        vec!["notes/Alpha.nom".to_owned()]
    );

    // Transient fault clears; move notes/Alpha.nom -> notes/Beta.nom via move_vault_file.
    exec_sqlite_batch(&paths.db_dir, "DROP TRIGGER fail_ins;")?;
    let moved = core.move_vault_file("notes/Alpha.nom", "notes/Beta.nom", None)?;
    assert!(paths.vault_dir.join("notes/Beta.nom").is_file());
    if moved.index_status != IndexHealthStatus::Current {
        let report = core.repair_index(false)?;
        assert_eq!(report.health.status, IndexHealthStatus::Current);
    }
    let fetched = core
        .get_entity(&entity_id)
        .expect("moved dirty unindexed .nom entity must be indexed in SQLite");
    assert_eq!(fetched.relative_path, "notes/Beta.nom");

    // Symmetric case: target holds a dirty ghost row from a failed delete; moving an invalid .nom
    // file onto that target must delete the stale ghost row instead of leaving it under Current.
    let ghost = create_document(&mut core, "notes/Ghost.nom")?;
    let ghost_id = ghost.file.entity.id.clone();
    fs::write(paths.vault_dir.join("notes/broken.nom"), "BROKEN SYNTAX\n")?;
    exec_sqlite_batch(
        &paths.db_dir,
        "CREATE TRIGGER fail_del BEFORE DELETE ON entities \
         BEGIN SELECT RAISE(ABORT, 'fail'); END;",
    )?;
    let deleted_ghost = core.delete_entity(&ghost_id, None)?;
    assert_eq!(deleted_ghost.index_status, IndexHealthStatus::Dirty);

    exec_sqlite_batch(&paths.db_dir, "DROP TRIGGER fail_del;")?;
    let moved_broken = core.move_vault_file("notes/broken.nom", "notes/Ghost.nom", None)?;
    assert_eq!(moved_broken.index_status, IndexHealthStatus::Current);
    assert!(
        matches!(core.get_entity(&ghost_id), Err(CoreError::EntityNotFound)),
        "stale ghost row at destination must be removed when moving invalid .nom onto it"
    );

    let _ = fs::remove_dir_all(&paths.workspace_root);
    Ok(())
}

#[cfg(unix)]
#[test]
fn folder_delete_and_create_do_not_fail_or_poison_index_on_unrelated_unreadable_dir(
) -> Result<(), Box<dyn std::error::Error>> {
    use std::os::unix::fs::PermissionsExt;

    let (paths, mut core, _events) = open_test_vault("stage4-discover-folders")?;
    let doc = create_document(&mut core, "target/Doc.nom")?;
    let locked_dir = paths.vault_dir.join("unrelated_locked");
    fs::create_dir_all(&locked_dir)?;
    fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o000))?;

    let delete_result = core.delete_folder("target", true);
    fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o755))?;
    assert!(!paths.vault_dir.join("target").exists());
    assert!(
        delete_result.is_ok(),
        "committed Stage 3 folder delete must not return Err: {delete_result:?}"
    );
    assert!(
        core.get_entity(&doc.file.entity.id).is_err(),
        "deleted entity must be removed from SQLite"
    );
    assert_eq!(core.get_index_health()?.status, IndexHealthStatus::Current);

    fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o000))?;
    let create_result = core.create_folder("created_dir");
    fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o755))?;
    assert!(paths.vault_dir.join("created_dir").is_dir());
    assert_eq!(
        core.get_index_health()?.status,
        IndexHealthStatus::Current,
        "create_folder must not poison healthy index health to Dirty"
    );
    let created_folders = create_result
        .expect("committed Stage 3 folder create must not return Err on unrelated unreadable dir");
    assert!(created_folders.contains(&"created_dir".to_owned()));

    let _ = fs::remove_dir_all(&paths.workspace_root);
    Ok(())
}

#[cfg(windows)]
#[test]
fn case_mismatched_delete_move_and_sync_write_keep_sqlite_synced_on_windows(
) -> Result<(), Box<dyn std::error::Error>> {
    let (paths, mut core, _events) = open_test_vault("case-mismatch-file-ops")?;
    let created = create_document(&mut core, "Notes/Alpha.nom")?;
    let entity_id = created.file.entity.id.clone();

    let _ = core.delete_vault_file("notes/alpha.nom", None)?;
    assert!(!paths.vault_dir.join("Notes/Alpha.nom").exists());
    assert_eq!(core.get_index_health()?.status, IndexHealthStatus::Current);
    assert!(
        matches!(core.get_entity(&entity_id), Err(CoreError::EntityNotFound)),
        "deleted entity must not remain orphaned in SQLite after case-mismatched delete_vault_file"
    );

    let created_move = create_document(&mut core, "Notes/Beta.nom")?;
    let move_id = created_move.file.entity.id.clone();
    let _ = core.move_vault_file("notes/beta.nom", "notes/gamma.nom", None)?;
    assert_eq!(core.get_index_health()?.status, IndexHealthStatus::Current);
    assert_eq!(core.get_entity(&move_id)?.relative_path, "Notes/gamma.nom");

    let _ = fs::remove_dir_all(&paths.workspace_root);
    Ok(())
}

#[test]
fn delete_folder_heals_dirty_descendant_entries_to_current(
) -> Result<(), Box<dyn std::error::Error>> {
    let (paths, mut core, _events) = open_test_vault("delete-folder-heals-dirty-descendants")?;
    let mut created = create_document(&mut core, "notes/sub/Alpha.nom")?;
    append_text_block(&mut created.file, "b1", "Updated before Stage 4 failure");

    exec_sqlite_batch(
        &paths.db_dir,
        "CREATE TRIGGER fail_upsert_notes BEFORE INSERT ON entities BEGIN SELECT RAISE(FAIL, 'simulated busy'); END; \
         CREATE TRIGGER fail_upsert_notes_upd BEFORE UPDATE ON entities BEGIN SELECT RAISE(FAIL, 'simulated busy'); END;",
    )?;
    let saved = core.save_entity(&created.file, &created.revision)?;
    assert_eq!(saved.index_status, IndexHealthStatus::Dirty);
    let dirty_health = core.get_index_health()?;
    assert_eq!(dirty_health.status, IndexHealthStatus::Dirty);
    assert_eq!(
        dirty_health.dirty_paths,
        vec!["notes/sub/Alpha.nom".to_owned()]
    );
    assert!(ledger_path(&paths.db_dir).is_file());

    exec_sqlite_batch(
        &paths.db_dir,
        "DROP TRIGGER fail_upsert_notes; DROP TRIGGER fail_upsert_notes_upd;",
    )?;
    let deleted = core.delete_folder("notes", true)?;
    assert_eq!(
        deleted.index_status,
        IndexHealthStatus::Current,
        "deleting parent folder cleanly must heal descendant dirty entries to Current"
    );
    let healed_health = core.get_index_health()?;
    assert_eq!(healed_health.status, IndexHealthStatus::Current);
    assert_eq!(healed_health.dirty_paths, Vec::<String>::new());
    assert_eq!(healed_health.dirty_prefixes, Vec::<String>::new());
    assert!(!ledger_path(&paths.db_dir).exists());

    let _ = fs::remove_dir_all(&paths.workspace_root);
    Ok(())
}

#[test]
fn ruleset_change_during_in_flight_rebuild_must_not_clobber_rebuilding_state_or_crash_marker() {
    let workspace = common::unique_temp_vault("ruleset-during-rebuild");
    let settings_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let ext_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("ext-rules");
    fs::create_dir_all(ext_dir.join("rulesets")).expect("create ext ruleset dir");
    fs::write(
        vault_dir.join("Alpha.nom"),
        "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
    )
    .expect("write Alpha.nom");
    fs::write(
        ext_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7eXtRuLe01 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id ext-rules\n",
            "    name \"External rules\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    ruleset_file rs-main 2026-12-06T00:00:00Z {\n",
            "        path \"rulesets/schema.nom\"\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write plugin.nom");
    fs::write(
        ext_dir.join("rulesets").join("schema.nom"),
        "NOM 1.0.0\n\nruleset 7rUlEeXt01 2026-12-06T00:00:00Z {\n    ruleset_spec 0.5.0\n    namespace ext-rules\n    version 0.1.0\n}\n",
    )
    .expect("write schema.nom");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("init settings");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8"), false)
        .expect("open vault");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");

    let vault_id = core.list_vaults().active_vault_id.expect("active vault id");
    let prepared = core.begin_index_rebuild().expect("begin off-lock rebuild");
    let recovery_ledger = workspace
        .join("vaults")
        .join(&vault_id)
        .join("db")
        .join(INDEX_RECOVERY_LEDGER_FILE_NAME);
    assert_eq!(
        core.get_index_health().expect("health").status,
        IndexHealthStatus::Rebuilding
    );
    assert!(
        recovery_ledger.is_file(),
        "rebuilding crash marker must exist on disk"
    );
    assert!(
        !vault_dir
            .join(".stratomicon")
            .join(INDEX_RECOVERY_LEDGER_FILE_NAME)
            .exists(),
        "rebuilding crash marker must not be written inside <vault_root>/.stratomicon/"
    );
    assert!(
        !workspace
            .join("vaults")
            .join(&vault_id)
            .join(INDEX_RECOVERY_LEDGER_FILE_NAME)
            .exists(),
        "rebuilding crash marker must live under vaults/<id>/db/ rather than vaults/<id>/"
    );
    let cursor = core.current_event_seq();

    // Concurrent plugin ruleset change while prepared.build_staging() runs off-lock.
    let _ = core
        .set_allow_external_plugins(false)
        .expect("disable external plugins");

    let mid_health = core.get_index_health().expect("mid-rebuild health");
    assert_eq!(
        mid_health.status,
        IndexHealthStatus::Rebuilding,
        "ruleset refresh must not clobber an active off-lock Rebuilding session"
    );
    assert!(
        mid_health.full_rebuild_required,
        "ruleset change during rebuild must record full_rebuild_required in the recovery ledger"
    );
    assert!(
        recovery_ledger.is_file(),
        "rebuilding crash-recovery marker must remain on disk until the off-lock rebuild finishes"
    );
    let ledger_json = fs::read_to_string(&recovery_ledger).expect("read recovery ledger");
    let compact_ledger = ledger_json.replace([' ', '\n', '\r', '\t'], "");
    assert!(
        compact_ledger.contains("\"rebuilding\":true")
            && compact_ledger.contains("\"full_rebuild_required\":true"),
        "recovery ledger must preserve rebuilding=true and full_rebuild_required=true: {ledger_json}"
    );
    if let EventReplay::Events(events) = core.events_since(cursor) {
        assert!(
            !events.iter().any(|envelope| matches!(
                envelope.event,
                CoreEvent::IndexHealthChanged { ref health } if health.status == IndexHealthStatus::Current
            )),
            "must not silently flip to Current mid-rebuild"
        );
    }

    // Committing the off-lock build must catch up via post-swap sync and return to Current cleanly.
    let built = prepared.build_staging().expect("build staging off-lock");
    let commit_cursor = core.current_event_seq();
    let _ = core
        .commit_index_rebuild(built)
        .expect("commit off-lock rebuild");
    assert_eq!(
        core.get_index_health().expect("post-commit health").status,
        IndexHealthStatus::Current
    );
    assert!(
        !recovery_ledger.exists(),
        "clean commit must remove the recovery ledger"
    );
    if let EventReplay::Events(events) = core.events_since(commit_cursor) {
        assert!(
            events.iter().any(|envelope| matches!(
                envelope.event,
                CoreEvent::IndexHealthChanged { ref health } if health.status == IndexHealthStatus::Current
            )),
            "commit must emit IndexHealthChanged(Current)"
        );
    }

    // Verify Degraded root-cause error preservation on ruleset toggle.
    let prepared_fail = core
        .begin_index_rebuild()
        .expect("begin second off-lock rebuild");
    core.fail_index_rebuild_for_token(
        prepared_fail.vault_epoch(),
        prepared_fail.rebuild_id(),
        &CoreError::Io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "denied",
        )),
    );
    let degraded_before = core.get_index_health().expect("degraded health");
    assert_eq!(degraded_before.status, IndexHealthStatus::Degraded);
    let degraded_cursor = core.current_event_seq();
    let _ = core
        .set_allow_external_plugins(true)
        .expect("re-enable external plugins while degraded");
    let degraded_after = core.get_index_health().expect("still degraded health");
    assert_eq!(degraded_after.status, IndexHealthStatus::Degraded);
    assert_eq!(
        degraded_after.last_error, degraded_before.last_error,
        "ruleset toggle must not overwrite the root-cause Degraded diagnostic with generic IndexDegraded"
    );
    if let EventReplay::Events(events) = core.events_since(degraded_cursor) {
        assert!(
            !events
                .iter()
                .any(|envelope| matches!(envelope.event, CoreEvent::IndexHealthChanged { .. })),
            "ruleset toggle while Degraded must not emit a spurious IndexHealthChanged event"
        );
    }

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn ruleset_change_when_dirty_emits_index_health_changed_to_current(
) -> Result<(), Box<dyn std::error::Error>> {
    let workspace = common::unique_temp_vault("ruleset-dirty-transition");
    let settings_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let ext_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("ext-rules");
    fs::create_dir_all(ext_dir.join("rulesets"))?;
    fs::write(
        ext_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7eXtRuLe02 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id ext-rules\n",
            "    name \"External rules\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    ruleset_file rs-main 2026-12-06T00:00:00Z {\n",
            "        path \"rulesets/schema.nom\"\n",
            "    }\n",
            "}\n",
        ),
    )?;
    fs::write(
        ext_dir.join("rulesets").join("schema.nom"),
        "NOM 1.0.0\n\nruleset 7rUlEeXt02 2026-12-06T00:00:00Z {\n    ruleset_spec 0.5.0\n    namespace ext-rules\n    version 0.1.0\n}\n",
    )?;

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core.configure_settings_path(&settings_file)?;
    let _ = core.open_vault(vault_dir.to_str().ok_or("utf8 vault")?, false)?;
    let vault_id = core
        .list_vaults()
        .active_vault_id
        .ok_or("active vault id")?;
    let state_sqlite = workspace
        .join("vaults")
        .join(&vault_id)
        .join("db")
        .join("index.sqlite3");
    let created = core.create_entity(&CreateEntityRequest {
        attributes: std::collections::BTreeMap::new(),
        blocks: Vec::new(),
        directive: "record".into(),
        fields: Vec::new(),
        relative_path: Some("Alpha.nom".into()),
        title: "Alpha".into(),
    })?;

    exec_sqlite_batch_at(
        &state_sqlite,
        "CREATE TRIGGER fail_upsert_dirty BEFORE INSERT ON entities BEGIN SELECT RAISE(ABORT, 'injected'); END; \
         CREATE TRIGGER fail_upsert_dirty_upd BEFORE UPDATE ON entities BEGIN SELECT RAISE(ABORT, 'injected'); END;",
    )?;
    let saved = core.save_entity(&created.file, &created.revision)?;
    assert_eq!(saved.index_status, IndexHealthStatus::Dirty);
    assert_eq!(core.get_index_health()?.status, IndexHealthStatus::Dirty);

    exec_sqlite_batch_at(
        &state_sqlite,
        "DROP TRIGGER fail_upsert_dirty; DROP TRIGGER fail_upsert_dirty_upd;",
    )?;
    let cursor = core.current_event_seq();
    let _ = core.set_allow_external_plugins(true)?;
    assert_eq!(core.get_index_health()?.status, IndexHealthStatus::Current);
    let EventReplay::Events(events) = core.events_since(cursor) else {
        return Err("expected retained events".into());
    };
    assert!(
        events.iter().any(|envelope| matches!(
            envelope.event,
            CoreEvent::IndexHealthChanged { ref health } if health.status == IndexHealthStatus::Current
        )),
        "in-place ruleset rebuild transitioning Dirty -> Current must emit IndexHealthChanged(Current)"
    );

    let _ = fs::remove_dir_all(&workspace);
    Ok(())
}

#[test]
fn dirty_folder_rename_atomically_reconciles_entities_and_media_tags(
) -> Result<(), Box<dyn std::error::Error>> {
    let (paths, mut core, _events) = open_test_vault("dirty-folder-rename-media-tags")?;
    let _ = core.create_folder("album")?;
    let note = create_document(&mut core, "album/Note.nom")?;

    let xmp_sidecar = concat!(
        "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>",
        "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">",
        "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">",
        "<rdf:Description xmlns:lr=\"http://ns.adobe.com/lightroom/1.0/\">",
        "<lr:hierarchicalSubject><rdf:Bag><rdf:li>Travel|Alps</rdf:li></rdf:Bag></lr:hierarchicalSubject>",
        "</rdf:Description></rdf:RDF></x:xmpmeta>",
        "<?xpacket end=\"w\"?>",
    );
    fs::write(paths.vault_dir.join("album/old.jpg"), b"\xFF\xD8\xFF\xD9")?;
    fs::write(paths.vault_dir.join("album/old.jpg.xmp"), xmp_sidecar)?;
    let _ = core.rebuild_index()?;

    // Dirty album/Note.nom via injected Stage 4 failure so renaming album -> trips takes the
    // atomic `reconcile_folder_relocation` path in `folder_ops.rs`.
    exec_sqlite_batch(
        &paths.db_dir,
        "CREATE TRIGGER fail_album_upsert BEFORE INSERT ON entities \
         BEGIN SELECT RAISE(ABORT, 'injected_album_dirty'); END; \
         CREATE TRIGGER fail_album_upsert_upd BEFORE UPDATE ON entities \
         BEGIN SELECT RAISE(ABORT, 'injected_album_dirty'); END;",
    )?;
    let mut edited = note.file.clone();
    append_text_block(&mut edited, "b1DiRt", "Dirty edit before folder rename");
    let dirty_save = core.save_entity(&edited, &note.revision)?;
    assert_eq!(dirty_save.index_status, IndexHealthStatus::Dirty);
    exec_sqlite_batch(
        &paths.db_dir,
        "DROP TRIGGER fail_album_upsert; DROP TRIGGER fail_album_upsert_upd;",
    )?;

    // Plant an unindexed media + sidecar pair inside album/ prior to rename.
    fs::write(
        paths.vault_dir.join("album/unindexed.jpg"),
        b"\xFF\xD8\xFF\xD9",
    )?;
    fs::write(paths.vault_dir.join("album/unindexed.jpg.xmp"), xmp_sidecar)?;

    let renamed = core.rename_folder("album", "trips")?;
    assert_eq!(renamed.index_status, IndexHealthStatus::Current);
    assert_eq!(renamed.moved_entity_count, 1);
    assert_eq!(core.get_index_health()?.status, IndexHealthStatus::Current);

    let reloaded = core.get_entity(&note.file.entity.id)?;
    assert_eq!(reloaded.relative_path, "trips/Note.nom");

    let old_listing = core.list_vault_file_tags(&VaultFileTagFilter {
        folder_prefix: Some("album".to_owned()),
        include_untagged: true,
        tag_prefix: None,
    })?;
    assert!(
        old_listing.files.is_empty(),
        "stale source_folder media rows must be purged atomically"
    );

    let new_listing = core.list_vault_file_tags(&VaultFileTagFilter {
        folder_prefix: Some("trips".to_owned()),
        include_untagged: true,
        tag_prefix: None,
    })?;
    let paths_listed: Vec<&str> = new_listing
        .files
        .iter()
        .map(|item| item.relative_path.as_str())
        .collect();
    assert_eq!(paths_listed, vec!["trips/old.jpg", "trips/unindexed.jpg"]);
    for item in &new_listing.files {
        assert_eq!(item.tags, vec!["Travel/Alps".to_owned()]);
    }

    let _ = fs::remove_dir_all(&paths.workspace_root);
    Ok(())
}
