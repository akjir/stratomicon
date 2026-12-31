// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end crash-recovery integration tests for `stratomicon-core`.
//!
//! Simulates real process crashes at every critical boundary on disk, recovery ledger, and `SQLite`
//! layers, executing a full close-and-reopen (`CoreApi::open_vault`) cycle for each scenario to
//! prove deterministic recovery back to `IndexHealthStatus::Current` (or honest `Degraded`
//! degradation and subsequent recovery via `repair_index`).

#![forbid(unsafe_code)]

use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use stratomicon_core::{
    ArgumentToken, BlockMember, BlockNode, CoreApi, CoreError, CreateEntityRequest, EntityDetail,
    EntityFilter, FieldNode, IndexHealthStatus, IndexRepairAction, OpenedVaultFile,
    RawNomSaveResult, Revision, RuntimeMode, INDEX_RECOVERY_LEDGER_FILE_NAME,
};

use crate::common;

fn sqlite_path(db_dir: &Path) -> PathBuf {
    db_dir.join("index.sqlite3")
}

fn ledger_path(db_dir: &Path) -> PathBuf {
    db_dir.join(INDEX_RECOVERY_LEDGER_FILE_NAME)
}

fn text_block(block_id: &str, body: &str) -> BlockNode {
    BlockNode {
        attributes: std::collections::BTreeMap::new(),
        children: vec![BlockMember::Field(FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(body.to_owned())],
            name: "body".to_owned(),
            span: None,
        })],
        directive: "text".to_owned(),
        id: block_id.to_owned(),
        modified: None,
        span: None,
    }
}

fn create_document(
    core: &mut CoreApi,
    relative_path: &str,
    blocks: Vec<BlockNode>,
) -> Result<EntityDetail, Box<dyn Error>> {
    let detail = core.create_entity(&CreateEntityRequest {
        attributes: std::collections::BTreeMap::new(),
        blocks,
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

fn open_core_with_local_data(
    local_data_dir: &Path,
    vault_dir: &Path,
) -> Result<(CoreApi, IndexHealthStatus, PathBuf), Box<dyn Error>> {
    let mut core = common::core_with_app_plugins();
    core.configure_local_data_dir(local_data_dir)?;
    let vault_str = vault_dir.to_str().ok_or("utf8 vault path")?;
    let snapshot = core.open_vault(vault_str, false)?;
    let db_dir = core
        .active_vault_db_dir()
        .ok_or("open vault must expose active_vault_db_dir")?;
    Ok((core, snapshot.index_health.status, db_dir))
}

fn reopen_fresh_core(
    local_data_dir: &Path,
    vault_dir: &Path,
) -> Result<(CoreApi, IndexHealthStatus), Box<dyn Error>> {
    let mut core = common::core_with_app_plugins();
    core.configure_local_data_dir(local_data_dir)?;
    let vault_str = vault_dir.to_str().ok_or("utf8 vault path")?;
    let snapshot = core.open_vault(vault_str, false)?;
    Ok((core, snapshot.index_health.status))
}

fn write_recovery_ledger(
    db_dir: &Path,
    dirty_paths: &[&str],
    dirty_prefixes: &[&str],
    full_rebuild_required: bool,
    rebuilding: bool,
) -> Result<(), Box<dyn Error>> {
    fs::create_dir_all(db_dir)?;
    let payload = serde_json::json!({
        "schema_version": 1,
        "dirty_paths": dirty_paths,
        "dirty_prefixes": dirty_prefixes,
        "full_rebuild_required": full_rebuild_required,
        "rebuilding": rebuilding,
    });
    let encoded = format!("{}\n", serde_json::to_string_pretty(&payload)?);
    fs::write(ledger_path(db_dir), encoded)?;
    Ok(())
}

#[test]
fn crash_before_stage3_premarked_ledger_with_unchanged_disk_recovers_idempotently() {
    let workspace = common::unique_temp_vault("crash-before-stage3");
    let local_data_dir = workspace.join("app-data");
    let vault_dir = workspace.join("vault");
    let (mut core, _, db_dir) =
        open_core_with_local_data(&local_data_dir, &vault_dir).expect("open vault");

    let target = create_document(
        &mut core,
        "notes/Target.nom",
        vec![text_block("b1TgT0", "Unchanged target content")],
    )
    .expect("create target");
    let source = create_document(
        &mut core,
        "notes/Source.nom",
        vec![text_block(
            "b1SrC0",
            &format!("Reference to [[{}|Target]]", target.file.entity.id),
        )],
    )
    .expect("create source");
    let target_disk_before = fs::read(vault_dir.join("notes/Target.nom")).expect("read target");
    let _ = core.close_vault();

    // Simulate process abort after pre-Stage-3 ledger write and before Stage 3 disk rename.
    write_recovery_ledger(&db_dir, &["notes/Target.nom"], &[], false, false).expect("write ledger");

    let (reopened, status) = reopen_fresh_core(&local_data_dir, &vault_dir).expect("reopen vault");
    assert_eq!(status, IndexHealthStatus::Current);
    assert!(
        !ledger_path(&db_dir).exists(),
        "idempotent startup repair must clear pre-Stage-3 ledger"
    );
    let health = reopened.get_index_health().expect("health");
    assert_eq!(health.status, IndexHealthStatus::Current);
    assert!(!health.recovery_required);
    assert_eq!(health.dirty_paths, Vec::<String>::new());

    // Disk, entity, FTS search, and links remain 100% intact.
    assert_eq!(
        fs::read(vault_dir.join("notes/Target.nom")).expect("read target after reopen"),
        target_disk_before
    );
    let fetched = reopened
        .get_entity(&target.file.entity.id)
        .expect("target still indexed");
    assert_eq!(fetched.revision, target.revision);
    assert_eq!(fetched.backlinks.len(), 1);
    assert_eq!(fetched.backlinks[0].source_entity_id, source.file.entity.id);

    let hits = reopened
        .list_entities(&EntityFilter {
            search_query: Some("Unchanged target content".to_owned()),
            ..EntityFilter::default()
        })
        .expect("search target");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, target.file.entity.id);

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn crash_between_stage3_and_stage4_repairs_create_update_delete_move_and_folder_ops() {
    let workspace = common::unique_temp_vault("crash-stage3-to-stage4");
    let local_data_dir = workspace.join("app-data");
    let vault_dir = workspace.join("vault");
    let (mut core, _, db_dir) =
        open_core_with_local_data(&local_data_dir, &vault_dir).expect("open vault");

    let anchor = create_document(
        &mut core,
        "notes/Anchor.nom",
        vec![text_block("b1AnCh", "Anchor body")],
    )
    .expect("create anchor");
    let anchor_id = anchor.file.entity.id.clone();

    let to_update = create_document(
        &mut core,
        "notes/UpdateMe.nom",
        vec![text_block("b1UpD0", "Stale pre-crash body")],
    )
    .expect("create update doc");
    let update_id = to_update.file.entity.id.clone();

    let to_delete = create_document(
        &mut core,
        "notes/DeleteMe.nom",
        vec![text_block(
            "b1DeL0",
            &format!("Old link to [[{anchor_id}|Anchor]]"),
        )],
    )
    .expect("create delete doc");
    let delete_id = to_delete.file.entity.id.clone();

    let move_asc = create_document(
        &mut core,
        "notes/a_MoveAsc.nom",
        vec![text_block("b1MvA0", "Moved ascending filename")],
    )
    .expect("create move asc");
    let move_asc_id = move_asc.file.entity.id.clone();

    let move_desc = create_document(
        &mut core,
        "notes/z_MoveDesc.nom",
        vec![text_block("b1MvD0", "Moved descending filename")],
    )
    .expect("create move desc");
    let move_desc_id = move_desc.file.entity.id.clone();

    let folder_doc = create_document(
        &mut core,
        "projects/sub/Roadmap.nom",
        vec![text_block("b1RdMp", "Nested folder roadmap")],
    )
    .expect("create folder doc");
    let folder_doc_id = folder_doc.file.entity.id.clone();

    let doomed_folder_doc = create_document(
        &mut core,
        "obsolete/Draft.nom",
        vec![text_block("b1ObS0", "Obsolete folder draft")],
    )
    .expect("create doomed folder doc");
    let doomed_folder_doc_id = doomed_folder_doc.file.entity.id.clone();
    let _ = core.close_vault();

    // 1. Create committed on disk (unindexed in SQLite) with a link to Anchor.
    let created_id = "9cReAtEd01";
    let created_raw = format!(
        "NOM 1.0.0\n\ndocument {created_id} 2026-12-23T10:00:00Z {{\n    doc_spec 0.1.0\n\n    text b1CrE1 2026-12-23T10:00:00Z {{\n        body \"Created before Stage 4 linking [[{anchor_id}|Anchor]]\"\n    }}\n}}\n"
    );
    fs::write(vault_dir.join("notes/CreatedOnDisk.nom"), &created_raw).expect("write created file");

    // 2. Update committed on disk (SQLite still has stale body).
    let updated_raw = format!(
        "NOM 1.0.0\n\ndocument {update_id} 2026-12-23T10:01:00Z {{\n    doc_spec 0.1.0\n\n    text b1UpD0 2026-12-23T10:01:00Z {{\n        body \"Fresh post-crash updated body\"\n    }}\n}}\n"
    );
    fs::write(vault_dir.join("notes/UpdateMe.nom"), &updated_raw).expect("write updated file");

    // 3. Delete committed on disk (SQLite still has DeleteMe row & backlink).
    fs::remove_file(vault_dir.join("notes/DeleteMe.nom")).expect("delete on disk");

    // 4. Two single-file moves (both a->z and z->a alphabetical ordering) committed on disk.
    fs::rename(
        vault_dir.join("notes/a_MoveAsc.nom"),
        vault_dir.join("notes/z_MovedAsc.nom"),
    )
    .expect("rename asc");
    fs::rename(
        vault_dir.join("notes/z_MoveDesc.nom"),
        vault_dir.join("notes/a_MovedDesc.nom"),
    )
    .expect("rename desc");

    // 5. Folder rename/move committed on disk (`projects` -> `archive/projects`).
    fs::create_dir_all(vault_dir.join("archive")).expect("create archive dir");
    fs::rename(
        vault_dir.join("projects"),
        vault_dir.join("archive/projects"),
    )
    .expect("move projects folder");

    // 6. Folder delete committed on disk (`obsolete` removed).
    fs::remove_dir_all(vault_dir.join("obsolete")).expect("remove obsolete folder");

    // Persist exact recovery ledger entries that pre-Stage-3 bracketing would have written.
    write_recovery_ledger(
        &db_dir,
        &[
            "notes/CreatedOnDisk.nom",
            "notes/UpdateMe.nom",
            "notes/DeleteMe.nom",
            "notes/a_MoveAsc.nom",
            "notes/z_MovedAsc.nom",
            "notes/z_MoveDesc.nom",
            "notes/a_MovedDesc.nom",
        ],
        &["projects", "archive/projects", "obsolete"],
        false,
        false,
    )
    .expect("write ledger");

    // Reopen vault -> automatic startup targeted recovery synchronizes SQLite 100% with disk.
    let (reopened, status) = reopen_fresh_core(&local_data_dir, &vault_dir).expect("reopen vault");
    assert_eq!(status, IndexHealthStatus::Current);
    assert!(!ledger_path(&db_dir).exists());

    let health = reopened.get_index_health().expect("health");
    assert_eq!(health.status, IndexHealthStatus::Current);
    assert_eq!(health.dirty_paths, Vec::<String>::new());
    assert_eq!(health.dirty_prefixes, Vec::<String>::new());

    // Verify Create.
    let created_detail = reopened.get_entity(created_id).expect("created indexed");
    assert_eq!(created_detail.relative_path, "notes/CreatedOnDisk.nom");
    let created_hits = reopened
        .list_entities(&EntityFilter {
            search_query: Some("Created before Stage 4".to_owned()),
            ..EntityFilter::default()
        })
        .expect("search created");
    assert_eq!(created_hits.len(), 1);
    assert_eq!(created_hits[0].id, created_id);

    // Verify Update (new text searchable, stale text gone).
    let stale_hits = reopened
        .list_entities(&EntityFilter {
            search_query: Some("Stale pre-crash body".to_owned()),
            ..EntityFilter::default()
        })
        .expect("search stale");
    assert_eq!(stale_hits, Vec::new());
    let fresh_hits = reopened
        .list_entities(&EntityFilter {
            search_query: Some("Fresh post-crash updated body".to_owned()),
            ..EntityFilter::default()
        })
        .expect("search fresh");
    assert_eq!(fresh_hits.len(), 1);
    assert_eq!(fresh_hits[0].id, update_id);

    // Verify Delete (entity & its old backlink removed, new backlink from CreatedOnDisk present).
    assert!(matches!(
        reopened.get_entity(&delete_id),
        Err(CoreError::EntityNotFound)
    ));
    let anchor_after = reopened.get_entity(&anchor_id).expect("anchor intact");
    assert_eq!(anchor_after.backlinks.len(), 1);
    assert_eq!(anchor_after.backlinks[0].source_entity_id, created_id);

    // Verify both Move directions preserved stable entity IDs and updated paths.
    assert_eq!(
        reopened
            .get_entity(&move_asc_id)
            .expect("move asc")
            .relative_path,
        "notes/z_MovedAsc.nom"
    );
    assert_eq!(
        reopened
            .get_entity(&move_desc_id)
            .expect("move desc")
            .relative_path,
        "notes/a_MovedDesc.nom"
    );

    // Verify Folder move and Folder delete.
    assert_eq!(
        reopened
            .get_entity(&folder_doc_id)
            .expect("folder moved doc")
            .relative_path,
        "archive/projects/sub/Roadmap.nom"
    );
    assert!(matches!(
        reopened.get_entity(&doomed_folder_doc_id),
        Err(CoreError::EntityNotFound)
    ));

    // Total indexed entities must equal exact surviving `.nom` count (6).
    let all_entities = reopened
        .list_entities(&EntityFilter::default())
        .expect("list all");
    assert_eq!(all_entities.len(), 6);

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn crash_during_index_rebuild_rebuilds_atomically_and_cleans_orphaned_staging_files() {
    let workspace = common::unique_temp_vault("crash-during-rebuild");
    let local_data_dir = workspace.join("app-data");
    let vault_dir = workspace.join("vault");
    let (mut core, _, db_dir) =
        open_core_with_local_data(&local_data_dir, &vault_dir).expect("open vault");

    let doc_a = create_document(
        &mut core,
        "Alpha.nom",
        vec![text_block("b1AlPh", "Alpha rebuild content")],
    )
    .expect("create alpha");
    let doc_b = create_document(
        &mut core,
        "Beta.nom",
        vec![text_block(
            "b1BeTa",
            &format!("Beta links to [[{}|Alpha]]", doc_a.file.entity.id),
        )],
    )
    .expect("create beta");
    let _ = core.close_vault();

    // Plant rebuilding=true marker AND orphaned staging/backup SQLite files in `db/`.
    let orphaned_files = [
        db_dir.join("rebuild-staging-99999-1.sqlite3"),
        db_dir.join("rebuild-staging-99999-1.sqlite3-wal"),
        db_dir.join("rebuild-staging-99999-1.sqlite3-shm"),
        db_dir.join(".index-swap-backup-99999-2.sqlite3"),
        db_dir.join(".index-swap-backup-99999-2.sqlite3-wal"),
    ];
    for orphan in &orphaned_files {
        fs::write(orphan, b"half-written-staging-db").expect("plant orphan staging file");
    }
    write_recovery_ledger(&db_dir, &[], &[], false, true).expect("write rebuilding ledger");

    let (mut reopened, status) =
        reopen_fresh_core(&local_data_dir, &vault_dir).expect("reopen after rebuild crash");
    assert_eq!(status, IndexHealthStatus::Current);
    assert!(!ledger_path(&db_dir).exists());

    for orphan in &orphaned_files {
        assert!(
            !orphan.exists(),
            "orphaned staging/backup file must be cleaned up on restart: {}",
            orphan.display()
        );
    }

    let fetched_a = reopened
        .get_entity(&doc_a.file.entity.id)
        .expect("Alpha indexed");
    assert_eq!(fetched_a.backlinks.len(), 1);
    assert_eq!(
        fetched_a.backlinks[0].source_entity_id,
        doc_b.file.entity.id
    );
    let _ = reopened.close_vault();

    // Also verify orphaned staging file cleanup when no ledger file is present (clean Case A open).
    let stray_staging = db_dir.join("rebuild-staging-88888-7.sqlite3");
    fs::write(&stray_staging, b"stray-staging").expect("plant stray staging file");
    let (_reopened_clean, clean_status) =
        reopen_fresh_core(&local_data_dir, &vault_dir).expect("reopen clean");
    assert_eq!(clean_status, IndexHealthStatus::Current);
    assert!(
        !stray_staging.exists(),
        "stray staging file must be cleaned up even during clean vault open"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn corrupt_or_deleted_sqlite_database_rebuilds_completely_from_nom_files() {
    let workspace = common::unique_temp_vault("crash-corrupt-or-deleted-db");
    let local_data_dir = workspace.join("app-data");
    let vault_dir = workspace.join("vault");
    let (mut core, _, db_dir) =
        open_core_with_local_data(&local_data_dir, &vault_dir).expect("open vault");

    let target = create_document(
        &mut core,
        "knowledge/Core.nom",
        vec![text_block("b1CoRe", "Canonical single source of truth")],
    )
    .expect("create core");
    let note = create_document(
        &mut core,
        "knowledge/Note.nom",
        vec![text_block(
            "b1NoTe",
            &format!("Refers to [[{}|Core]]", target.file.entity.id),
        )],
    )
    .expect("create note");
    let _ = core.close_vault();

    // Case 1: Overwrite index.sqlite3 and its WAL with arbitrary corrupt bytes.
    let db_path = sqlite_path(&db_dir);
    fs::write(
        &db_path,
        b"NOT-A-SQLITE-DATABASE-RANDOM-GARBAGE-BYTES-0123456789",
    )
    .expect("corrupt sqlite db");
    fs::write(db_dir.join("index.sqlite3-wal"), b"corrupt-wal-frames").expect("corrupt wal");

    let (mut after_corrupt, corrupt_status) =
        reopen_fresh_core(&local_data_dir, &vault_dir).expect("reopen after corrupt db");
    assert_eq!(corrupt_status, IndexHealthStatus::Current);
    assert!(!ledger_path(&db_dir).exists());
    assert_eq!(
        after_corrupt
            .list_entities(&EntityFilter::default())
            .expect("list after corrupt")
            .len(),
        2
    );
    assert_eq!(
        after_corrupt
            .get_entity(&target.file.entity.id)
            .expect("target restored")
            .backlinks
            .len(),
        1
    );
    assert_eq!(
        after_corrupt
            .list_entities(&EntityFilter {
                search_query: Some("Canonical single source of truth".to_owned()),
                ..EntityFilter::default()
            })
            .expect("fts restored")
            .len(),
        1
    );
    let _ = after_corrupt.close_vault();

    // Case 2: Completely delete index.sqlite3 and sidecar files while `.nom` files stay intact.
    let _ = fs::remove_file(&db_path);
    let _ = fs::remove_file(db_dir.join("index.sqlite3-wal"));
    let _ = fs::remove_file(db_dir.join("index.sqlite3-shm"));

    let (mut after_delete, delete_status) =
        reopen_fresh_core(&local_data_dir, &vault_dir).expect("reopen after deleted db");
    assert_eq!(delete_status, IndexHealthStatus::Current);
    assert!(!ledger_path(&db_dir).exists());
    let restored_target = after_delete
        .get_entity(&target.file.entity.id)
        .expect("target rebuilt from nom");
    assert_eq!(restored_target.backlinks.len(), 1);
    assert_eq!(
        restored_target.backlinks[0].source_entity_id,
        note.file.entity.id
    );
    assert_eq!(
        after_delete
            .list_entities(&EntityFilter {
                search_query: Some("Canonical single source of truth".to_owned()),
                ..EntityFilter::default()
            })
            .expect("fts rebuilt")
            .len(),
        1
    );
    let _ = after_delete.close_vault();

    // Case 3: Corrupt recovery ledger JSON escalates cleanly to full rebuild and deletes ledger.
    fs::write(ledger_path(&db_dir), "{broken-recovery-json").expect("corrupt ledger");
    let (after_corrupt_ledger, ledger_status) =
        reopen_fresh_core(&local_data_dir, &vault_dir).expect("reopen after corrupt ledger");
    assert_eq!(ledger_status, IndexHealthStatus::Current);
    assert!(!ledger_path(&db_dir).exists());
    assert_eq!(
        after_corrupt_ledger
            .list_entities(&EntityFilter::default())
            .expect("list after corrupt ledger")
            .len(),
        2
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn orphaned_tmp_files_in_vault_do_not_disrupt_parser_rebuild_or_entity_listing() {
    let workspace = common::unique_temp_vault("crash-orphaned-tmp-files");
    let local_data_dir = workspace.join("app-data");
    let vault_dir = workspace.join("vault");
    let (mut core, _, _db_dir) =
        open_core_with_local_data(&local_data_dir, &vault_dir).expect("open vault");

    let doc = create_document(
        &mut core,
        "notes/Clean.nom",
        vec![text_block("b1ClEa", "Clean indexed document")],
    )
    .expect("create clean doc");
    let _ = core.close_vault();

    // Plant realistic atomic-write orphan `.tmp` files (both dot-prefixed and non-dot) containing
    // broken/truncated NOM syntax.
    fs::write(
        vault_dir.join(".stratomicon-nom.12345.999999.0.nom.tmp"),
        "NOM 1.0.0\n\ndocument broken {{{ TRUNCATED",
    )
    .expect("plant root hidden nom tmp");
    fs::write(
        vault_dir.join("notes/.stratomicon-nom.12345.999999.1.nom.tmp"),
        "BROKEN PARTIAL WRITE",
    )
    .expect("plant nested hidden nom tmp");
    fs::write(
        vault_dir.join("notes/PartialBackup.nom.tmp"),
        "NOM 1.0.0\n\ndocument 1bAdTmP001 {\nTRUNCATED",
    )
    .expect("plant visible nom.tmp");

    let (mut reopened, status) =
        reopen_fresh_core(&local_data_dir, &vault_dir).expect("reopen with orphan tmps");
    assert_eq!(status, IndexHealthStatus::Current);

    let entities = reopened
        .list_entities(&EntityFilter::default())
        .expect("list entities");
    assert_eq!(entities.len(), 1);
    assert_eq!(entities[0].id, doc.file.entity.id);

    let rebuild_stats = reopened.rebuild_index().expect("rebuild with orphan tmps");
    assert_eq!(rebuild_stats.entity_count, 1);
    assert_eq!(rebuild_stats.index_status, IndexHealthStatus::Current);

    let listed_files = reopened.list_vault_files().expect("list vault files");
    assert!(
        !listed_files
            .iter()
            .any(|entry| entry.relative_path.contains(".stratomicon-nom")),
        "dot-prefixed atomic staging temp files must remain hidden from vault listings"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn repeated_unrecoverable_index_fault_stays_degraded_preserves_nom_and_recovers_after_fix() {
    let workspace = common::unique_temp_vault("crash-degraded-recovery");
    let local_data_dir = workspace.join("app-data");
    let vault_dir = workspace.join("vault");
    let (mut core, _, db_dir) =
        open_core_with_local_data(&local_data_dir, &vault_dir).expect("open vault");

    let doc = create_document(
        &mut core,
        "Durable.nom",
        vec![text_block("b1DuR0", "Before degradation")],
    )
    .expect("create durable doc");
    let entity_id = doc.file.entity.id.clone();
    fs::write(vault_dir.join("attachment.txt"), "plain text attachment\n").expect("seed txt");
    let _ = core.close_vault();

    // Block index.sqlite3 with a non-empty directory to trigger deterministic unrecoverable failure.
    let db_path = sqlite_path(&db_dir);
    let _ = fs::remove_file(&db_path);
    let _ = fs::remove_file(db_dir.join("index.sqlite3-wal"));
    let _ = fs::remove_file(db_dir.join("index.sqlite3-shm"));
    fs::create_dir_all(db_path.join("lock-dir")).expect("plant blocking dir");

    let (mut degraded, status) =
        reopen_fresh_core(&local_data_dir, &vault_dir).expect("reopen degraded vault");
    assert_eq!(status, IndexHealthStatus::Degraded);
    let initial_health = degraded.get_index_health().expect("degraded health");
    assert_eq!(initial_health.status, IndexHealthStatus::Degraded);
    assert!(initial_health.recovery_required);
    assert!(initial_health.last_error.is_some());

    // Repeated repair attempts while fault persists fail cleanly without panicking.
    for force_rebuild in [false, true] {
        assert!(
            degraded.repair_index(force_rebuild).is_err(),
            "repair while blocker persists must fail cleanly"
        );
        let still_degraded = degraded
            .get_index_health()
            .expect("health after failed repair");
        assert_eq!(still_degraded.status, IndexHealthStatus::Degraded);
        assert!(still_degraded.last_error.is_some());
    }

    // Index-backed queries return typed IndexDegraded.
    assert!(matches!(
        degraded.list_entities(&EntityFilter::default()),
        Err(CoreError::IndexDegraded)
    ));

    // Direct `.nom` reads and OCC-protected writes still work safely; non-`.nom` files never enter dirty_paths.
    let txt_rev = Revision::from_bytes(b"plain text attachment\n").into_string();
    let _ = degraded
        .save_raw_text_file("attachment.txt", "updated attachment\n", &txt_rev)
        .expect("raw text save works while degraded");
    if let Ok(ledger_raw) = fs::read_to_string(ledger_path(&db_dir)) {
        assert!(
            !ledger_raw.contains("attachment.txt"),
            "non-.nom files must not be recorded in SQLite recovery ledger dirty_paths"
        );
    }

    let current_rev = match degraded
        .open_vault_file("Durable.nom", None)
        .expect("open .nom while degraded")
    {
        OpenedVaultFile::NomEntity { detail, .. } => {
            assert_eq!(detail.index_status, IndexHealthStatus::Degraded);
            Some(detail.revision)
        }
        _ => None,
    }
    .expect("expected NomEntity in degraded mode");
    let stale_rev = Revision::from_bytes(b"stale").into_string();
    assert!(matches!(
        degraded.save_raw_nom_file("Durable.nom", "NOM 1.0.0\n", &stale_rev),
        Err(CoreError::RevisionConflict { .. })
    ));

    let edited_raw = format!(
        "NOM 1.0.0\n\ndocument {entity_id} 2026-12-23T10:30:00Z {{\n    doc_spec 0.1.0\n\n    text b1DuR0 2026-12-23T10:30:00Z {{\n        body \"Edited safely while index was degraded\"\n    }}\n}}\n"
    );
    let saved = degraded
        .save_raw_nom_file("Durable.nom", &edited_raw, &current_rev)
        .expect("valid raw nom save while degraded");
    assert!(matches!(saved, RawNomSaveResult::Valid { .. }));

    // Clear the blocker and invoke explicit repair_index -> full recovery back to Current.
    fs::remove_dir_all(&db_path).expect("remove blocker");
    let report = degraded.repair_index(false).expect("repair after fix");
    assert_eq!(report.action, IndexRepairAction::FullRebuild);
    assert_eq!(report.health.status, IndexHealthStatus::Current);
    assert!(!report.health.recovery_required);
    assert!(report.health.last_error.is_none());
    assert!(!ledger_path(&db_dir).exists());

    let hits = degraded
        .list_entities(&EntityFilter {
            search_query: Some("Edited safely while index was degraded".to_owned()),
            ..EntityFilter::default()
        })
        .expect("search after recovery");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, entity_id);

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn startup_case_b_dirty_ledger_also_syncs_offline_external_disk_edits() {
    let workspace = common::unique_temp_vault("case-b-offline-sync");
    let local_data_dir = workspace.join("app-data");
    let vault_dir = workspace.join("vault");
    let (mut core, _, db_dir) =
        open_core_with_local_data(&local_data_dir, &vault_dir).expect("open vault");

    let doc_dirty = create_document(
        &mut core,
        "DirtyDoc.nom",
        vec![text_block("d1", "Before crash")],
    )
    .expect("create dirty doc");
    let _ = core.close_vault();

    // Mutate DirtyDoc.nom on disk and record it in the Case B dirty ledger.
    let updated_dirty = doc_dirty
        .raw_nom
        .replace("Before crash", "Repaired from dirty ledger");
    fs::write(vault_dir.join("DirtyDoc.nom"), updated_dirty).expect("update dirty doc on disk");
    write_recovery_ledger(&db_dir, &["DirtyDoc.nom"], &[], false, false)
        .expect("write case B ledger");

    // Simultaneously create an UNLISTED offline .nom file on disk while closed.
    let offline_raw = "NOM 1.0.0\n\ndocument 8oFfLiNe01 2026-12-24T12:00:00Z {\n    doc_spec 0.1.0\n\n    text t1 2026-12-24T12:00:00Z {\n        body \"Created completely offline\"\n    }\n}\n";
    fs::write(vault_dir.join("OfflineNew.nom"), offline_raw).expect("write offline doc");

    // Reopening must repair DirtyDoc.nom AND sync OfflineNew.nom from disk!
    let (reopened, status) = reopen_fresh_core(&local_data_dir, &vault_dir).expect("reopen case B");
    assert_eq!(status, IndexHealthStatus::Current);
    assert!(!ledger_path(&db_dir).exists());

    let dirty_hits = reopened
        .list_entities(&EntityFilter {
            search_query: Some("Repaired from dirty ledger".to_owned()),
            ..EntityFilter::default()
        })
        .expect("search dirty doc");
    assert_eq!(dirty_hits.len(), 1);
    assert_eq!(dirty_hits[0].id, doc_dirty.file.entity.id);

    let offline_entity = reopened
        .get_entity("8oFfLiNe01")
        .expect("offline disk file must be indexed during Case B dirty-ledger recovery");
    assert_eq!(offline_entity.relative_path, "OfflineNew.nom");

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn stale_rollback_journal_does_not_wipe_freshly_rebuilt_staging_index() {
    let base = common::unique_temp_vault("hot-journal-case-c");
    let local_data_dir = base.join("app-data");
    let donor_local_data_dir = base.join("donor-app-data");
    let vault_root = base.join("vault");
    let donor_vault = base.join("donor_empty_vault");
    fs::create_dir_all(vault_root.join(".stratomicon")).expect("create vault metadata dir");
    fs::create_dir_all(&donor_vault).expect("create donor vault");

    fs::write(
        vault_root.join("Alpha.nom"),
        "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
    )
    .expect("write Alpha.nom");
    fs::write(
        vault_root.join("Beta.nom"),
        "NOM 1.0.0\n\nrecord 5bEtA00002 2026-12-23T09:00:00Z {\n}\n",
    )
    .expect("write Beta.nom");

    // Resolve the deterministic local db/ directory for vault_root, then clear the DB files so
    // only the planted rollback journal and rebuilding ledger exist prior to Case C startup.
    let mut bootstrap_core = CoreApi::new(RuntimeMode::LocalVault);
    bootstrap_core
        .configure_local_data_dir(&local_data_dir)
        .expect("configure local data dir");
    bootstrap_core
        .open_vault(vault_root.to_str().expect("utf8 vault path"), false)
        .expect("bootstrap vault db dir");
    let vault_db_dir = bootstrap_core
        .active_vault_db_dir()
        .expect("open vault must expose active_vault_db_dir");
    bootstrap_core.close_vault();
    let _ = fs::remove_file(sqlite_path(&vault_db_dir));
    let _ = fs::remove_file(vault_db_dir.join("index.sqlite3-wal"));
    let _ = fs::remove_file(vault_db_dir.join("index.sqlite3-shm"));

    // Build an empty schema-v6 donor DB and spill a genuine hot rollback journal covering its pages.
    let mut donor_core = CoreApi::new(RuntimeMode::LocalVault);
    donor_core
        .configure_local_data_dir(&donor_local_data_dir)
        .expect("configure donor local data dir");
    donor_core
        .open_vault(donor_vault.to_str().expect("utf8 donor path"), false)
        .expect("open empty donor vault");
    let donor_db_dir = donor_core
        .active_vault_db_dir()
        .expect("donor vault must expose active_vault_db_dir");
    donor_core.close_vault();
    let donor_database = sqlite_path(&donor_db_dir);
    let donor_connection = Connection::open(&donor_database).expect("open donor sqlite");
    donor_connection
        .execute_batch(
            "PRAGMA wal_checkpoint(TRUNCATE);
             PRAGMA journal_mode = DELETE;
             PRAGMA synchronous = FULL;
             PRAGMA cache_size = 1;
             BEGIN IMMEDIATE;
             DROP TRIGGER IF EXISTS trg_entities_after_delete;
             DROP TABLE entity_diagnostics;
             DROP TABLE links;
             DROP TABLE block_fields;
             DROP TABLE blocks;
             DROP TABLE entity_fields;
             DROP TABLE entities;
             DROP TABLE entity_search_fts;
             DROP TABLE index_meta;
             CREATE TABLE spill(payload BLOB);
             INSERT INTO spill VALUES (zeroblob(500000));",
        )
        .expect("spill empty-v6 hot rollback journal");
    let donor_journal = donor_db_dir.join("index.sqlite3-journal");
    assert!(
        donor_journal.is_file(),
        "hot rollback journal must exist before commit"
    );

    fs::copy(&donor_journal, vault_db_dir.join("index.sqlite3-journal"))
        .expect("plant stale hot rollback journal");
    drop(donor_connection);

    write_recovery_ledger(&vault_db_dir, &[], &[], false, true).expect("write rebuilding ledger");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_local_data_dir(&local_data_dir)
        .expect("configure local data dir");
    let snapshot = core
        .open_vault(vault_root.to_str().expect("utf8 vault path"), false)
        .expect("Case C startup recovery must succeed");
    assert_eq!(snapshot.index_health.status, IndexHealthStatus::Current);

    let entities = core
        .list_entities(&EntityFilter::default())
        .expect("list entities");
    let _ = fs::remove_dir_all(&base);
    assert_eq!(
        entities.len(),
        2,
        "rebuilt index must contain both Alpha.nom and Beta.nom instead of replaying stale empty journal"
    );
}
