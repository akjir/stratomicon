// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests verifying Step 04 commit-point semantics, `IndexHealthStatus` transitions,
//! durable recovery ledger persistence, targeted single-file/prefix repair, rebuild escalation,
//! startup crash recovery, and unrecoverable `Degraded` behavior.

#![forbid(unsafe_code)]

use crate::common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use stratomicon_core::{
    ArgumentToken, BlockMember, BlockNode, CoreApi, CoreError, CoreEvent, CoreEventEnvelope,
    CreateEntityRequest, EntityDetail, EntityFilter, FieldNode, FileNode, IndexHealthStatus,
    IndexRepairAction, OpenedVaultFile, RawNomSaveResult, Revision,
    INDEX_RECOVERY_LEDGER_FILE_NAME,
};

type CapturedEvents = Arc<Mutex<Vec<CoreEventEnvelope>>>;

fn open_test_vault(
    label: &str,
) -> Result<(PathBuf, CoreApi, CapturedEvents), Box<dyn std::error::Error>> {
    let vault_dir = common::unique_temp_vault(label);
    fs::create_dir_all(&vault_dir)?;
    let mut core = common::core_with_app_plugins();
    let captured = Arc::new(Mutex::new(Vec::new()));
    let captured_ref = Arc::clone(&captured);
    let _ = core.subscribe_events(Arc::new(move |envelope: &CoreEventEnvelope| {
        if let Ok(mut list) = captured_ref.lock() {
            list.push(envelope.clone());
        }
    }))?;
    let vault_str = vault_dir.to_str().ok_or("vault path must be valid utf8")?;
    let snapshot = core.open_vault(vault_str, true)?;
    assert_eq!(snapshot.index_health.status, IndexHealthStatus::Current);
    assert!(!snapshot.index_health.recovery_required);
    assert_eq!(snapshot.index_health.dirty_paths, Vec::<String>::new());
    assert!(snapshot.index_health.last_error.is_none());
    clear_events(&captured);
    Ok((vault_dir, core, captured))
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

fn sqlite_path(vault_dir: &Path) -> PathBuf {
    vault_dir.join(".stratomicon").join("index.sqlite3")
}

fn ledger_path(vault_dir: &Path) -> PathBuf {
    vault_dir
        .join(".stratomicon")
        .join(INDEX_RECOVERY_LEDGER_FILE_NAME)
}

fn exec_sqlite_batch(vault_dir: &Path, sql: &str) -> Result<(), Box<dyn std::error::Error>> {
    let connection = Connection::open(sqlite_path(vault_dir))?;
    connection.execute_batch(sql)?;
    Ok(())
}

fn create_document(
    core: &mut CoreApi,
    relative_path: &str,
) -> Result<EntityDetail, Box<dyn std::error::Error>> {
    let detail = core.create_entity(&CreateEntityRequest {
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
    let (vault_dir, mut core, events) = open_test_vault("stage4-save-create-repair")?;

    let initial = create_document(&mut core, "Alpha.nom")?;
    assert_eq!(initial.index_status, IndexHealthStatus::Current);
    clear_events(&events);

    // Inject deterministic Stage 4 SQLite write failure after Stage 3 disk commit.
    exec_sqlite_batch(
        &vault_dir,
        "CREATE TRIGGER fail_stage4_insert BEFORE INSERT ON entities \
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
    let disk_raw = fs::read_to_string(vault_dir.join("Alpha.nom"))?;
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
    let ledger_raw = fs::read_to_string(ledger_path(&vault_dir))?;
    assert!(ledger_raw.contains("Alpha.nom"));

    // Create a second file while Stage 4 still fails -> commits to disk and appends to ledger.
    let created = create_document(&mut core, "Beta.nom")?;
    assert_eq!(created.index_status, IndexHealthStatus::Dirty);
    assert!(vault_dir.join("Beta.nom").is_file());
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
    exec_sqlite_batch(&vault_dir, "DROP TRIGGER fail_stage4_insert;")?;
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
    assert!(!ledger_path(&vault_dir).exists());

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

    let _ = fs::remove_dir_all(&vault_dir);
    Ok(())
}

#[test]
fn subsequent_successful_save_opportunistically_self_heals_dirty_path(
) -> Result<(), Box<dyn std::error::Error>> {
    let (vault_dir, mut core, events) = open_test_vault("opportunistic-self-heal")?;

    let initial = create_document(&mut core, "SelfHeal.nom")?;
    clear_events(&events);

    exec_sqlite_batch(
        &vault_dir,
        "CREATE TRIGGER fail_once_insert BEFORE INSERT ON entities \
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
    assert!(ledger_path(&vault_dir).exists());
    clear_events(&events);

    // Clear the transient SQLite fault; the next write to the same path must self-heal back to Current.
    exec_sqlite_batch(&vault_dir, "DROP TRIGGER fail_once_insert;")?;
    let mut second_edit = dirty_save.file.clone();
    append_text_block(&mut second_edit, "b2Hea2", "Second edit heals dirty ledger");
    let healed_save = core.save_entity(&second_edit, &dirty_save.revision)?;
    assert_eq!(healed_save.index_status, IndexHealthStatus::Current);
    assert!(!ledger_path(&vault_dir).exists());
    assert_eq!(core.get_index_health()?.status, IndexHealthStatus::Current);

    let heal_events = take_events(&events);
    assert!(heal_events.iter().any(|event| matches!(
        event,
        CoreEvent::IndexHealthChanged { health }
            if health.status == IndexHealthStatus::Current
                && health.dirty_paths.is_empty()
                && health.last_error.is_none()
    )));

    let _ = fs::remove_dir_all(&vault_dir);
    Ok(())
}

#[test]
fn stage4_failure_on_delete_preserves_disk_delete_and_single_file_repair_removes_orphan(
) -> Result<(), Box<dyn std::error::Error>> {
    let (vault_dir, mut core, events) = open_test_vault("stage4-delete-repair")?;

    let first = create_document(&mut core, "DeleteByEntity.nom")?;
    let second = create_document(&mut core, "DeleteByFile.nom")?;
    clear_events(&events);

    exec_sqlite_batch(
        &vault_dir,
        "CREATE TRIGGER fail_stage4_delete BEFORE DELETE ON entities \
         BEGIN SELECT RAISE(ABORT, 'injected_stage4_delete_failure'); END;",
    )?;

    let delete_stats = core.delete_entity(&first.file.entity.id, Some(&first.revision))?;
    assert_eq!(delete_stats.index_status, IndexHealthStatus::Dirty);
    assert!(!vault_dir.join("DeleteByEntity.nom").exists());

    core.delete_vault_file("DeleteByFile.nom", Some(&second.revision))?;
    assert!(!vault_dir.join("DeleteByFile.nom").exists());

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

    exec_sqlite_batch(&vault_dir, "DROP TRIGGER fail_stage4_delete;")?;
    let report = core.repair_index(false)?;
    assert_eq!(report.action, IndexRepairAction::SingleFileRepair);
    assert_eq!(report.health.status, IndexHealthStatus::Current);
    assert!(!ledger_path(&vault_dir).exists());

    let remaining = core.list_entities(&EntityFilter::default())?;
    assert!(!remaining.iter().any(|item| item.id == first.file.entity.id));
    assert!(!remaining
        .iter()
        .any(|item| item.id == second.file.entity.id));

    let _ = fs::remove_dir_all(&vault_dir);
    Ok(())
}

#[test]
fn stage4_failure_on_folder_rename_preserves_disk_commit_and_repairs_prefixes(
) -> Result<(), Box<dyn std::error::Error>> {
    let (vault_dir, mut core, events) = open_test_vault("stage4-folder-rename")?;

    let nested = create_document(&mut core, "projects/Plan.nom")?;
    clear_events(&events);

    exec_sqlite_batch(
        &vault_dir,
        "CREATE TRIGGER fail_stage4_update BEFORE UPDATE ON entities \
         BEGIN SELECT RAISE(ABORT, 'injected_stage4_folder_update_failure'); END;",
    )?;

    // Folder rename commits on disk without rolling back even though SQLite UPDATE fails.
    let renamed = core.rename_folder("projects", "initiatives")?;
    assert_eq!(renamed.old_relative_path, "projects");
    assert_eq!(renamed.new_relative_path, "initiatives");
    assert_eq!(renamed.index_status, IndexHealthStatus::Dirty);
    assert!(!vault_dir.join("projects").exists());
    assert!(vault_dir.join("initiatives").join("Plan.nom").is_file());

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
    exec_sqlite_batch(&vault_dir, "DROP TRIGGER fail_stage4_update;")?;
    let report = core.repair_index(false)?;
    assert_eq!(report.action, IndexRepairAction::SingleFileRepair);
    assert_eq!(report.health.status, IndexHealthStatus::Current);
    assert!(!ledger_path(&vault_dir).exists());

    let resolved = core.get_entity(&nested.file.entity.id)?;
    assert_eq!(resolved.relative_path, "initiatives/Plan.nom");

    let _ = fs::remove_dir_all(&vault_dir);
    Ok(())
}

#[test]
fn failed_single_file_repair_escalates_through_rebuilding_to_current(
) -> Result<(), Box<dyn std::error::Error>> {
    let (vault_dir, mut core, events) = open_test_vault("repair-escalates-rebuild")?;

    let initial = create_document(&mut core, "Escalate.nom")?;
    clear_events(&events);

    exec_sqlite_batch(
        &vault_dir,
        "CREATE TRIGGER persistent_stage4_fail BEFORE INSERT ON entities \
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
    assert!(!ledger_path(&vault_dir).exists());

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

    let _ = fs::remove_dir_all(&vault_dir);
    Ok(())
}

#[test]
fn startup_crash_recovery_repairs_stage3_to_stage4_crash_and_interrupted_or_corrupt_rebuild(
) -> Result<(), Box<dyn std::error::Error>> {
    let (vault_dir, mut core, _events) = open_test_vault("startup-crash-recovery")?;

    let created = create_document(&mut core, "CrashNote.nom")?;
    let entity_id = created.file.entity.id.clone();
    let _ = core.close_vault();

    // Case B: Simulate process crash after Stage 3 disk write and before Stage 4 SQLite update.
    let updated_raw = format!(
        "NOM 1.0.0\n\ndocument {entity_id} 2026-12-23T08:00:00Z {{\n    doc_spec 0.1.0\n\n    text b1CrSh 2026-12-23T08:00:00Z {{\n        body \"Recovered after Stage 3 crash\"\n    }}\n}}\n"
    );
    fs::write(vault_dir.join("CrashNote.nom"), &updated_raw)?;
    fs::write(
        ledger_path(&vault_dir),
        "{\n  \"schema_version\": 1,\n  \"dirty_paths\": [\"CrashNote.nom\"],\n  \"dirty_prefixes\": [],\n  \"full_rebuild_required\": false,\n  \"rebuilding\": false\n}\n",
    )?;

    let vault_str = vault_dir.to_str().ok_or("vault path utf8")?;
    let mut reopened = common::core_with_app_plugins();
    let reopened_events = Arc::new(Mutex::new(Vec::new()));
    let reopened_events_ref = Arc::clone(&reopened_events);
    let _ = reopened.subscribe_events(Arc::new(move |envelope: &CoreEventEnvelope| {
        if let Ok(mut list) = reopened_events_ref.lock() {
            list.push(envelope.clone());
        }
    }))?;

    let snapshot_b = reopened.open_vault(vault_str, false)?;
    assert_eq!(snapshot_b.index_health.status, IndexHealthStatus::Current);
    assert!(!ledger_path(&vault_dir).exists());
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
        ledger_path(&vault_dir),
        "{\n  \"schema_version\": 1,\n  \"dirty_paths\": [],\n  \"dirty_prefixes\": [],\n  \"full_rebuild_required\": false,\n  \"rebuilding\": true\n}\n",
    )?;
    let snapshot_c1 = reopened.open_vault(vault_str, false)?;
    assert_eq!(snapshot_c1.index_health.status, IndexHealthStatus::Current);
    assert!(!ledger_path(&vault_dir).exists());
    assert_eq!(
        reopened.get_entity(&entity_id)?.relative_path,
        "CrashNote.nom"
    );
    let _ = reopened.close_vault();

    // Case C2: Corrupt SQLite database header on disk -> startup rebuilds automatically from .nom.
    fs::write(sqlite_path(&vault_dir), b"corrupt-sqlite-header-bytes")?;
    let snapshot_c2 = reopened.open_vault(vault_str, false)?;
    assert_eq!(snapshot_c2.index_health.status, IndexHealthStatus::Current);
    assert!(!ledger_path(&vault_dir).exists());
    assert_eq!(
        reopened.get_entity(&entity_id)?.relative_path,
        "CrashNote.nom"
    );

    let _ = fs::remove_dir_all(&vault_dir);
    Ok(())
}

#[test]
fn unrecoverable_index_error_enters_degraded_without_panic_preserving_nom_files(
) -> Result<(), Box<dyn std::error::Error>> {
    let (vault_dir, mut core, _events) = open_test_vault("unrecoverable-degraded")?;

    let created = create_document(&mut core, "Resilient.nom")?;
    let entity_id = created.file.entity.id.clone();
    let _ = core.close_vault();

    // Replace index.sqlite3 with a non-empty directory so SQLite open and atomic rename both fail
    // deterministically across Linux, Windows, and Android regardless of privilege level.
    let db_path = sqlite_path(&vault_dir);
    let _ = fs::remove_file(&db_path);
    let _ = fs::remove_file(db_path.with_extension("sqlite3-wal"));
    let _ = fs::remove_file(db_path.with_extension("sqlite3-shm"));
    fs::create_dir_all(db_path.join("blocker"))?;

    let vault_str = vault_dir.to_str().ok_or("vault path utf8")?;
    let mut degraded_core = common::core_with_app_plugins();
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
    assert!(fs::read_to_string(vault_dir.join("Resilient.nom"))?
        .contains("Written safely while SQLite is degraded"));

    // Remove the blocking directory and run explicit repair -> full rebuild restores Current.
    fs::remove_dir_all(&db_path)?;
    let report = degraded_core.repair_index(false)?;
    assert_eq!(report.action, IndexRepairAction::FullRebuild);
    assert_eq!(report.health.status, IndexHealthStatus::Current);
    assert!(!report.health.recovery_required);
    assert!(report.health.last_error.is_none());
    assert!(!ledger_path(&vault_dir).exists());

    let indexed_after_recovery = degraded_core.list_entities(&EntityFilter {
        search_query: Some("Written safely while SQLite is degraded".to_owned()),
        ..EntityFilter::default()
    })?;
    assert_eq!(indexed_after_recovery.len(), 1);
    assert_eq!(indexed_after_recovery[0].id, entity_id);

    let _ = fs::remove_dir_all(&vault_dir);
    Ok(())
}
