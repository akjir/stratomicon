// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Multi-threaded concurrency, rebuild-drain, vault-switch, and `Degraded` integration tests
//! verifying [`stratomicon_core::CoreReadHandle`] alongside the single-writer [`CoreApi`].

#![forbid(unsafe_code)]

use crate::common;

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Barrier, Mutex};
use std::thread;

use stratomicon_core::{
    ArgumentToken, BlockMember, BlockNode, CoreApi, CoreError, CreateEntityRequest, EntityFilter,
    FieldNode, IndexHealthStatus, OpenedVaultFile, Revision, RuntimeMode, VaultFileFilter,
};

fn doc_spec_field() -> FieldNode {
    FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![ArgumentToken::BareWord("0.1.0".to_owned())],
        name: "doc_spec".to_owned(),
        span: None,
    }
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

fn create_doc(
    core: &mut CoreApi,
    relative_path: &str,
    body: &str,
) -> Result<stratomicon_core::EntityDetail, CoreError> {
    core.create_entity(&CreateEntityRequest {
        attributes: std::collections::BTreeMap::new(),
        blocks: vec![text_block("tX01", body)],
        directive: "document".to_owned(),
        fields: vec![doc_spec_field()],
        relative_path: Some(relative_path.to_owned()),
        title: String::new(),
    })
}

type SeededCore = (PathBuf, Arc<Mutex<CoreApi>>, Vec<String>);

fn open_seeded_core(label: &str, count: usize) -> Result<SeededCore, Box<dyn std::error::Error>> {
    let vault_dir = common::unique_temp_vault(label);
    fs::create_dir_all(&vault_dir)?;
    let mut core = common::core_with_app_plugins();
    let vault_str = vault_dir.to_str().ok_or("utf8 vault path")?;
    core.open_vault(vault_str, false)?;
    let mut ids = Vec::with_capacity(count);
    for index in 0..count {
        let path = format!("folder_{:02}/Note_{index:03}.nom", index % 4);
        let body = format!("Parallel stress seed needle-{:02} doc {index}.", index % 5);
        let created = create_doc(&mut core, &path, &body)?;
        ids.push(created.file.entity.id);
    }
    Ok((vault_dir, Arc::new(Mutex::new(core)), ids))
}

#[test]
fn parallel_read_handle_runs_8_readers_against_continuous_writers_with_occ_integrity() {
    let (vault_dir, shared_core, initial_ids) =
        open_seeded_core("parallel-8r-rw", 24).expect("seed core");
    let read_handle = shared_core.lock().expect("lock core").read_handle();
    let stable_ids = Arc::new(initial_ids);
    let stop_flag = Arc::new(AtomicBool::new(false));
    let barrier = Arc::new(Barrier::new(9));
    let mut handles = Vec::with_capacity(9);

    for reader_idx in 0..8usize {
        let reader = read_handle.clone();
        let ids = Arc::clone(&stable_ids);
        let stop = Arc::clone(&stop_flag);
        let start_barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            start_barrier.wait();
            let mut iterations = 0usize;
            while !stop.load(Ordering::Acquire) || iterations < 25 {
                match (iterations + reader_idx) % 6 {
                    0 => {
                        let page = reader
                            .list_entities_page(&EntityFilter {
                                limit: Some(20),
                                offset: Some(0),
                                ..EntityFilter::default()
                            })
                            .expect("parallel list_entities_page");
                        assert!(page.total_count >= 20);
                    }
                    1 => {
                        let results = reader
                            .list_entities(&EntityFilter {
                                search_query: Some(format!("needle-{:02}", reader_idx % 5)),
                                ..EntityFilter::default()
                            })
                            .expect("parallel FTS5 search");
                        assert_ne!(results, Vec::new());
                    }
                    2 => {
                        let id = &ids[(iterations + reader_idx) % 20];
                        let detail = reader.get_entity(id).expect("parallel get_entity");
                        assert_eq!(detail.file.entity.id, *id);
                        assert_eq!(
                            Revision::from_bytes(detail.raw_nom.as_bytes()).as_str(),
                            detail.revision,
                            "parallel get_entity must always observe complete atomic .nom bytes"
                        );
                    }
                    3 => {
                        let files = reader
                            .list_vault_files_page(&VaultFileFilter {
                                cursor: None,
                                folder_prefix: Some(format!("folder_{:02}", reader_idx % 4)),
                                limit: Some(25),
                                offset: Some(0),
                                recursive: Some(false),
                            })
                            .expect("parallel list_vault_files_page");
                        assert!(files.total_count >= 1);
                    }
                    4 => {
                        let folders = reader.list_folders().expect("parallel list_folders");
                        assert!(folders.len() >= 4);
                        let health = reader
                            .get_index_health()
                            .expect("parallel get_index_health");
                        assert_eq!(health.status, IndexHealthStatus::Current);
                    }
                    _ => {
                        let validation = reader
                            .validate_raw_nom(
                                None,
                                "NOM 1.0.0\n\ndocument 8vAlId0001 2026-12-23T00:00:00Z {\n    doc_spec 0.1.0\n}\n",
                            )
                            .expect("parallel validate_raw_nom");
                        assert!(validation.valid);
                    }
                }
                iterations += 1;
            }
        }));
    }

    // Continuous single-writer thread: saves, creates, deletes, and checks OCC + read-your-own-writes.
    let writer_core = Arc::clone(&shared_core);
    let writer_ids = Arc::clone(&stable_ids);
    let writer_read = read_handle.clone();
    let writer_stop = Arc::clone(&stop_flag);
    let writer_barrier = Arc::clone(&barrier);
    handles.push(thread::spawn(move || {
        writer_barrier.wait();
        let target_id = &writer_ids[0];
        let mut current = writer_read
            .get_entity(target_id)
            .expect("initial read of writer target");

        for step in 0..20usize {
            let stale_revision = current.revision.clone();
            let mut edited = current.file.clone();
            edited.entity.blocks = vec![text_block(
                "tX01",
                &format!("Parallel writer revision #{step} needle-00."),
            )];
            let saved = {
                let mut core = writer_core.lock().expect("writer lock");
                core.save_entity(&edited, &stale_revision)
                    .expect("save_entity with current revision must succeed")
            };
            assert_ne!(saved.revision, stale_revision);

            // Read-your-own-writes immediately via WAL CoreReadHandle.
            let observed = writer_read
                .get_entity(target_id)
                .expect("read-your-own-writes get_entity");
            assert_eq!(observed.revision, saved.revision);
            assert!(observed.raw_nom.contains(&format!("revision #{step}")));

            // Stale OCC write must still be rejected cleanly.
            let stale_err = {
                let mut core = writer_core.lock().expect("writer lock for stale OCC");
                core.save_entity(&edited, &stale_revision)
                    .expect_err("stale revision must fail with RevisionConflict")
            };
            assert!(matches!(stale_err, CoreError::RevisionConflict { .. }));

            // Create and immediately delete a transient entity while readers run concurrently.
            let temp_path = format!("transient/Temp_{step:03}.nom");
            let created = {
                let mut core = writer_core.lock().expect("writer lock for create");
                create_doc(&mut core, &temp_path, &format!("Transient body {step}"))
                    .expect("create transient entity")
            };
            let seen = writer_read
                .get_entity(&created.file.entity.id)
                .expect("read-your-own-writes created entity");
            assert_eq!(seen.revision, created.revision);

            {
                let mut core = writer_core.lock().expect("writer lock for delete");
                core.delete_entity(&created.file.entity.id, Some(&created.revision))
                    .expect("delete transient entity");
            }
            assert!(matches!(
                writer_read.get_entity(&created.file.entity.id),
                Err(CoreError::EntityNotFound)
            ));

            current = saved;
        }
        writer_stop.store(true, Ordering::Release);
    }));

    for handle in handles {
        handle.join().expect("worker thread must not panic");
    }

    shared_core.lock().expect("lock core").close_vault();
    fs::remove_dir_all(&vault_dir).expect("remove temp vault dir cleanly");
}

#[test]
fn parallel_readers_survive_concurrent_repair_index_force_rebuild_and_swap() {
    let (vault_dir, shared_core, initial_ids) =
        open_seeded_core("parallel-rebuild-swap", 40).expect("seed core");
    let read_handle = shared_core.lock().expect("lock core").read_handle();
    let ids = Arc::new(initial_ids);
    let stop_flag = Arc::new(AtomicBool::new(false));
    let barrier = Arc::new(Barrier::new(7));
    let mut handles = Vec::with_capacity(7);

    for reader_idx in 0..6usize {
        let reader = read_handle.clone();
        let reader_ids = Arc::clone(&ids);
        let stop = Arc::clone(&stop_flag);
        let start_barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            start_barrier.wait();
            let mut iteration = 0usize;
            while !stop.load(Ordering::Acquire) || iteration < 30 {
                match (iteration + reader_idx) % 3 {
                    0 => {
                        let page = reader
                            .list_entities_page(&EntityFilter {
                                limit: Some(25),
                                offset: Some(0),
                                ..EntityFilter::default()
                            })
                            .expect("list_entities_page across rebuild swap must succeed");
                        assert_eq!(page.total_count, 40);
                    }
                    1 => {
                        let id = &reader_ids[(iteration + reader_idx) % reader_ids.len()];
                        let detail = reader
                            .get_entity(id)
                            .expect("get_entity across rebuild swap must succeed");
                        assert_eq!(detail.file.entity.id, *id);
                    }
                    _ => {
                        let files = reader
                            .list_vault_files_page(&VaultFileFilter {
                                cursor: None,
                                folder_prefix: Some(format!("folder_{:02}", reader_idx % 4)),
                                limit: Some(25),
                                offset: Some(0),
                                recursive: Some(false),
                            })
                            .expect("list_vault_files_page across rebuild swap must succeed");
                        assert_eq!(files.total_count, 10);
                    }
                }
                iteration += 1;
            }
        }));
    }

    let rebuild_core = Arc::clone(&shared_core);
    let rebuild_stop = Arc::clone(&stop_flag);
    let rebuild_barrier = Arc::clone(&barrier);
    handles.push(thread::spawn(move || {
        rebuild_barrier.wait();
        for _ in 0..3 {
            let report = rebuild_core
                .lock()
                .expect("writer lock for repair_index")
                .repair_index(true)
                .expect("force repair_index swap must succeed with active readers");
            assert_eq!(report.health.status, IndexHealthStatus::Current);
            assert_eq!(report.stats.entity_count, 40);
        }
        let stats = rebuild_core
            .lock()
            .expect("writer lock for rebuild_index")
            .rebuild_index()
            .expect("rebuild_index must succeed with active readers");
        assert_eq!(stats.entity_count, 40);
        rebuild_stop.store(true, Ordering::Release);
    }));

    for handle in handles {
        handle.join().expect("thread must not panic or deadlock");
    }

    let final_health = read_handle.get_index_health().expect("final health");
    assert_eq!(final_health.status, IndexHealthStatus::Current);
    shared_core.lock().expect("lock core").close_vault();
    fs::remove_dir_all(&vault_dir).expect("remove temp vault dir cleanly");
}

#[test]
fn parallel_readers_handle_close_vault_switch_and_degraded_index_cleanly() {
    let vault_a = common::unique_temp_vault("parallel-switch-a");
    let vault_b = common::unique_temp_vault("parallel-switch-b");
    fs::create_dir_all(&vault_a).expect("create vault a");
    fs::create_dir_all(&vault_b).expect("create vault b");

    let shared_core = Arc::new(Mutex::new(common::core_with_app_plugins()));
    let read_handle = shared_core.lock().expect("lock core").read_handle();
    let (id_a, id_b, vault_a_db_dir) = {
        let mut core = shared_core.lock().expect("lock core");
        core.open_vault(vault_a.to_str().expect("utf8 a"), false)
            .expect("open vault a");
        let a = create_doc(&mut core, "Alpha.nom", "Vault A body").expect("seed a");
        core.open_vault(vault_b.to_str().expect("utf8 b"), false)
            .expect("open vault b");
        let b = create_doc(&mut core, "Beta.nom", "Vault B body").expect("seed b");
        core.open_vault(vault_a.to_str().expect("utf8 a"), false)
            .expect("reopen vault a");
        let db_dir = core
            .active_vault_db_dir()
            .expect("vault a db dir must exist");
        (a.file.entity.id, b.file.entity.id, db_dir)
    };

    let stop_flag = Arc::new(AtomicBool::new(false));
    let barrier = Arc::new(Barrier::new(5));
    let mut readers = Vec::with_capacity(4);
    for _ in 0..4 {
        let reader = read_handle.clone();
        let stop = Arc::clone(&stop_flag);
        let start_barrier = Arc::clone(&barrier);
        readers.push(thread::spawn(move || {
            start_barrier.wait();
            while !stop.load(Ordering::Acquire) {
                match reader.list_entities(&EntityFilter::default()) {
                    Ok(items) => assert_eq!(items.len(), 1),
                    Err(other) => {
                        assert!(
                            matches!(other, CoreError::VaultNotOpen),
                            "unexpected error during vault switch/close: {other:?}"
                        );
                    }
                }
            }
        }));
    }

    barrier.wait();
    for cycle in 0..4 {
        let target = if cycle % 2 == 0 { &vault_b } else { &vault_a };
        let expected_id = if cycle % 2 == 0 { &id_b } else { &id_a };
        {
            let mut core = shared_core.lock().expect("lock core for close");
            assert!(core.close_vault());
        }
        assert!(matches!(
            read_handle.list_entities(&EntityFilter::default()),
            Err(CoreError::VaultNotOpen)
        ));
        let epoch_after_open = {
            let mut core = shared_core.lock().expect("lock core for reopen");
            core.open_vault(target.to_str().expect("utf8"), false)
                .expect("reopen target vault");
            core.vault_epoch()
        };
        assert_eq!(read_handle.vault_epoch(), Some(epoch_after_open));
        let detail = read_handle
            .get_entity(expected_id)
            .expect("reader must immediately observe newly opened vault");
        assert_eq!(detail.file.entity.id, *expected_id);
    }
    stop_flag.store(true, Ordering::Release);
    for reader in readers {
        reader.join().expect("reader thread must not panic");
    }

    // Verify Degraded behavior on CoreReadHandle: index queries return IndexDegraded while direct
    // FileStore reads (.nom open, files, folders) keep working safely.
    {
        let mut core = shared_core.lock().expect("lock core for degraded test");
        assert!(core.close_vault());
        let db_path = vault_a_db_dir.join("index.sqlite3");
        let _ = fs::remove_file(&db_path);
        let _ = fs::remove_file(db_path.with_extension("sqlite3-wal"));
        let _ = fs::remove_file(db_path.with_extension("sqlite3-shm"));
        fs::create_dir_all(&db_path).expect("obstruct index.sqlite3 with directory");
        let snapshot = core
            .open_vault(vault_a.to_str().expect("utf8 a"), false)
            .expect("vault must still open cleanly in Degraded mode");
        assert_eq!(snapshot.index_health.status, IndexHealthStatus::Degraded);
    }

    assert_eq!(
        read_handle
            .get_index_health()
            .expect("degraded health")
            .status,
        IndexHealthStatus::Degraded
    );
    assert!(matches!(
        read_handle.list_entities(&EntityFilter::default()),
        Err(CoreError::IndexDegraded)
    ));
    assert!(matches!(
        read_handle.list_entities_page(&EntityFilter::default()),
        Err(CoreError::IndexDegraded)
    ));
    assert!(matches!(
        read_handle.get_entity(&id_a),
        Err(CoreError::IndexDegraded)
    ));

    // Direct FileStore reads and degraded snapshots remain operational in Degraded mode.
    let degraded_snapshot = read_handle
        .get_vault_snapshot()
        .expect("get_vault_snapshot must degrade gracefully without writer lock");
    assert!(
        degraded_snapshot.entities.is_empty(),
        "degraded snapshot must return empty entities"
    );
    assert_eq!(degraded_snapshot.files.len(), 1);
    assert_eq!(degraded_snapshot.files[0].relative_path, "Alpha.nom");
    assert_eq!(
        degraded_snapshot.index_health.status,
        IndexHealthStatus::Degraded
    );
    assert_eq!(
        degraded_snapshot.stats.index_status,
        IndexHealthStatus::Degraded
    );

    let files = read_handle
        .list_vault_files()
        .expect("list_vault_files must work in Degraded mode");
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].relative_path, "Alpha.nom");
    let opened = read_handle
        .open_native_nom_file("Alpha.nom")
        .expect("open_native_nom_file must work in Degraded mode");
    assert!(matches!(
        opened,
        OpenedVaultFile::NomEntity { ref detail, .. }
            if detail.index_status == IndexHealthStatus::Degraded
                && detail.file.entity.id == id_a
    ));

    // Remove obstruction and recover via repair_index(true) -> CoreReadHandle immediately resumes.
    let db_path = vault_a_db_dir.join("index.sqlite3");
    fs::remove_dir(&db_path).expect("remove obstructing directory");
    {
        let mut core = shared_core.lock().expect("lock core for recovery");
        let report = core
            .repair_index(true)
            .expect("repair_index(true) must recover from Degraded");
        assert_eq!(report.health.status, IndexHealthStatus::Current);
    }
    assert_eq!(
        read_handle
            .get_index_health()
            .expect("recovered health")
            .status,
        IndexHealthStatus::Current
    );
    let recovered = read_handle
        .get_entity(&id_a)
        .expect("parallel get_entity must succeed after recovery");
    assert_eq!(recovered.index_status, IndexHealthStatus::Current);

    shared_core.lock().expect("lock core").close_vault();
    fs::remove_dir_all(&vault_a).expect("remove vault a cleanly");
    fs::remove_dir_all(&vault_b).expect("remove vault b cleanly");
}

#[test]
fn open_native_nom_file_and_validate_raw_nom_ignore_stale_sqlite_path_after_move() {
    let vault_dir = common::unique_temp_vault("stale-sqlite-false-duplicate");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");

    let created = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".to_owned(),
            fields: vec![doc_spec_field()],
            relative_path: Some("notes/Alpha.nom".to_owned()),
            title: "Alpha".to_owned(),
        })
        .expect("create Alpha.nom");

    // Simulate external move so only moved/Alpha.nom exists on disk while SQLite still holds notes/Alpha.nom.
    fs::create_dir_all(vault_dir.join("moved")).expect("create moved dir");
    fs::rename(
        vault_dir.join("notes").join("Alpha.nom"),
        vault_dir.join("moved").join("Alpha.nom"),
    )
    .expect("move Alpha.nom on disk");

    let opened_writer = core
        .open_vault_file("moved/Alpha.nom", None)
        .expect("writer open_vault_file");
    assert!(
        matches!(
            opened_writer,
            OpenedVaultFile::NomEntity { ref detail, .. }
                if detail.file.entity.id == created.file.entity.id
        ),
        "CoreApi::open_vault_file falsely flagged sole live .nom file as duplicate: {opened_writer:?}"
    );

    let opened_reader = core
        .read_handle()
        .open_native_nom_file("moved/Alpha.nom")
        .expect("reader open_native_nom_file");
    assert!(
        matches!(
            opened_reader,
            OpenedVaultFile::NomEntity { ref detail, .. }
                if detail.file.entity.id == created.file.entity.id
        ),
        "CoreReadHandle::open_native_nom_file falsely flagged sole live .nom file as duplicate: {opened_reader:?}"
    );

    let validation = core
        .read_handle()
        .validate_raw_nom(Some("moved/Alpha.nom"), &created.raw_nom)
        .expect("reader validate_raw_nom");
    assert!(
        validation.valid,
        "CoreReadHandle::validate_raw_nom falsely flagged sole live .nom file as duplicate: {validation:?}"
    );
    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn read_handle_open_native_nom_file_reports_rebuilding_status_matching_core_api() {
    let vault_dir = common::unique_temp_vault("read-handle-rebuilding-status");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::write(
        vault_dir.join("Alpha.nom"),
        "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
    )
    .expect("write Alpha.nom");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let epoch = core.vault_epoch();
    core.fail_index_rebuild(epoch, &CoreError::IndexDegraded);
    let _prepared = core
        .begin_index_rebuild()
        .expect("begin rebuild from degraded");

    let writer_opened = core
        .open_vault_file("Alpha.nom", None)
        .expect("CoreApi open_vault_file");
    let reader_opened = core
        .read_handle()
        .open_native_nom_file("Alpha.nom")
        .expect("CoreReadHandle open_native_nom_file");

    assert!(
        matches!(
            writer_opened,
            OpenedVaultFile::NomEntity { ref detail, .. }
                if detail.index_status == IndexHealthStatus::Rebuilding
                    && detail.stats.index_status == IndexHealthStatus::Rebuilding
        ),
        "CoreApi::open_vault_file must report Rebuilding, got {writer_opened:?}"
    );
    assert!(
        matches!(
            reader_opened,
            OpenedVaultFile::NomEntity { ref detail, .. }
                if detail.index_status == IndexHealthStatus::Rebuilding
                    && detail.stats.index_status == IndexHealthStatus::Rebuilding
        ),
        "CoreReadHandle::open_native_nom_file must report Rebuilding instead of hardcoded Degraded, got {reader_opened:?}"
    );
    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn read_handle_current_vault_epoch_tracks_core_api_lock_free_across_lifecycle() {
    let vault_dir = common::unique_temp_vault("read-handle-atomic-epoch");
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let read_handle = core.read_handle();
    assert_eq!(read_handle.current_vault_epoch(), core.vault_epoch());
    assert_eq!(read_handle.current_vault_epoch(), 0);
    assert_eq!(read_handle.vault_epoch(), None);

    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault first time");
    let open_epoch = core.vault_epoch();
    assert!(open_epoch >= 1);
    assert_eq!(read_handle.current_vault_epoch(), open_epoch);
    assert_eq!(read_handle.vault_epoch(), Some(open_epoch));

    assert!(core.close_vault());
    let closed_epoch = core.vault_epoch();
    assert!(closed_epoch > open_epoch);
    assert_eq!(read_handle.current_vault_epoch(), closed_epoch);
    assert_eq!(read_handle.vault_epoch(), None);

    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("reopen vault");
    let reopened_epoch = core.vault_epoch();
    assert!(reopened_epoch > closed_epoch);
    assert_eq!(read_handle.current_vault_epoch(), reopened_epoch);
    assert_eq!(read_handle.vault_epoch(), Some(reopened_epoch));

    let _ = fs::remove_dir_all(&vault_dir);
}
