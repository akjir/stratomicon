// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Concurrency, non-blocking writer-hold, rebuild-drain, vault-switch, and OCC stress tests
//! verifying [`CoreBridge`]'s single-writer + parallel-reader model and lock telemetry.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{mpsc, Arc, Barrier};
    use std::thread;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use stratomicon_core::{MutationSource, Revision, RuntimeMode};
    use stratomicon_protocol::{
        ConfigureWebDavSyncRequestDto, CoreBridge, CoreBridgeError, CreateEntityRequestDto,
        EntityFilterDto, NomArgTokenDto, NomBlockDto, NomBlockMemberDto, NomFieldDto,
        OpenedVaultFileDto, VaultFileFilterDto, WebDavSyncModeDto,
    };

    static TEST_VAULT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_VAULT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-bridge-parallel-{label}-{}-{nanos}-{sequence}",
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

    fn doc_spec_field() -> NomFieldDto {
        NomFieldDto {
            arguments: vec![NomArgTokenDto::Bare("0.1.0".to_owned())],
            name: "doc_spec".to_owned(),
        }
    }

    fn text_block(block_id: &str, body: &str) -> NomBlockDto {
        NomBlockDto {
            children: vec![NomBlockMemberDto::Field(NomFieldDto {
                arguments: vec![NomArgTokenDto::Quoted(body.to_owned())],
                name: "body".to_owned(),
            })],
            directive: "text".to_owned(),
            id: block_id.to_owned(),
            modified: None,
        }
    }

    fn create_doc(bridge: &CoreBridge, relative_path: &str, body: &str) -> String {
        bridge
            .create_entity(CreateEntityRequestDto {
                blocks: vec![text_block("tX01", body)],
                directive: "document".to_owned(),
                fields: vec![doc_spec_field()],
                relative_path: Some(relative_path.to_owned()),
                title: String::new(),
            })
            .expect("create document")
            .file
            .entity
            .id
    }

    #[test]
    fn core_bridge_parallel_readers_do_not_block_when_writer_holds_core_mutex() {
        let vault_dir = unique_temp_vault("nonblocking-reads");
        fs::create_dir_all(&vault_dir).expect("create temp vault dir");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        bridge
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("configure core plugins");
        bridge
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");
        let entity_id = create_doc(&bridge, "notes/Target.nom", "Non-blocking WAL body needle.");
        fs::write(vault_dir.join("notes/readme.txt"), "plain text payload").expect("write txt");
        let _ = bridge.reset_lock_telemetry();

        // Hold the single-writer CoreApi mutex on the main thread to prove parallel reads bypass it.
        let held_writer_guard = bridge.lock_core().expect("acquire single-writer mutex");

        let (done_tx, done_rx) = mpsc::channel();
        let reader_bridge = bridge.with_source(MutationSource::Mcp);
        let id_clone = entity_id.clone();
        let worker = thread::spawn(move || {
            let list = reader_bridge
                .list_entities(EntityFilterDto::default())
                .expect("list_entities must bypass writer lock");
            assert_eq!(list.len(), 1);

            let page = reader_bridge
                .list_entities_page(EntityFilterDto {
                    limit: Some(10),
                    offset: Some(0),
                    search_query: Some("needle".to_owned()),
                    ..EntityFilterDto::default()
                })
                .expect("list_entities_page must bypass writer lock");
            assert_eq!(page.total_count, 1);

            let detail = reader_bridge
                .get_entity(&id_clone)
                .expect("get_entity must bypass writer lock");
            assert_eq!(detail.file.entity.id, id_clone);

            let opened = reader_bridge
                .open_vault_file("notes/Target.nom", None)
                .expect("open_vault_file(.nom) must bypass writer lock");
            assert!(matches!(opened, OpenedVaultFileDto::NomEntity { .. }));

            let files = reader_bridge
                .list_vault_files()
                .expect("list_vault_files must bypass writer lock");
            assert_eq!(files.len(), 2);

            let file_page = reader_bridge
                .list_vault_files_page(VaultFileFilterDto {
                    cursor: None,
                    folder_prefix: Some("notes".to_owned()),
                    limit: Some(10),
                    offset: Some(0),
                    recursive: Some(false),
                })
                .expect("list_vault_files_page must bypass writer lock");
            assert_eq!(file_page.total_count, 2);

            let folders = reader_bridge
                .list_folders()
                .expect("list_folders must bypass writer lock");
            assert_eq!(folders, vec!["notes".to_owned()]);

            let health = reader_bridge
                .get_index_health()
                .expect("get_index_health must bypass writer lock");
            assert_eq!(health.status, "current");

            let schema = reader_bridge
                .get_active_schema()
                .expect("get_active_schema must bypass writer lock");
            assert_ne!(schema.entity_rules, Vec::new());

            let validation = reader_bridge
                .validate_raw_nom(Some("notes/Target.nom"), &detail.raw_nom)
                .expect("validate_raw_nom must bypass writer lock");
            assert!(validation.valid);

            let (bytes, _) = reader_bridge
                .read_vault_file_bytes("notes/readme.txt")
                .expect("read_vault_file_bytes must bypass writer lock");
            assert_eq!(bytes, b"plain text payload");

            let resolved = reader_bridge
                .resolve_vault_file_path("notes/readme.txt")
                .expect("resolve_vault_file_path must bypass writer lock");
            assert!(resolved.is_file());

            let _ = done_tx.send(());
        });

        // All 12 parallel read calls must complete BEFORE we release the writer mutex!
        done_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("all decoupled read operations must complete while writer mutex is held");
        drop(held_writer_guard);
        worker.join().expect("reader thread must not panic");

        let telemetry = bridge.lock_telemetry_snapshot();
        assert_eq!(telemetry.parallel_reads.count, 12);
        assert_eq!(telemetry.writer_locked_reads.count, 0);
        assert_eq!(telemetry.reads.count, 12);
        assert_eq!(telemetry.writes.count, 0);
        assert!((telemetry.parallel_reads.max_hold_ms - 0.0).abs() < 1e-9);
        assert!(telemetry
            .operations
            .iter()
            .all(|op| op.access_kind == "parallel_read"));

        let _ = bridge.close_vault();
        fs::remove_dir_all(&vault_dir).expect("remove temp vault dir");
    }

    #[test]
    fn core_bridge_8_readers_against_writers_and_force_rebuild_preserves_occ_and_zero_errors() {
        let vault_dir = unique_temp_vault("8r-writers-rebuild");
        fs::create_dir_all(&vault_dir).expect("create temp vault dir");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        bridge
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("configure core plugins");
        bridge
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");

        let mut ids = Vec::with_capacity(30);
        for index in 0..30usize {
            let id = create_doc(
                &bridge,
                &format!("sec_{:02}/Doc_{index:03}.nom", index % 5),
                &format!("Initial body needle-{:02} index {index}.", index % 5),
            );
            ids.push(id);
        }
        let ids = Arc::new(ids);
        let _ = bridge.reset_lock_telemetry();

        let stop_flag = Arc::new(AtomicBool::new(false));
        let total_workers = 8 + 2 + 1;
        let barrier = Arc::new(Barrier::new(total_workers));
        let mut handles = Vec::with_capacity(total_workers);

        for reader_idx in 0..8usize {
            let reader = bridge.with_source(MutationSource::Mcp);
            let reader_ids = Arc::clone(&ids);
            let stop = Arc::clone(&stop_flag);
            let start_barrier = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                start_barrier.wait();
                let mut iteration = 0usize;
                while !stop.load(Ordering::Acquire) || iteration < 25 {
                    match (iteration + reader_idx) % 4 {
                        0 => {
                            let page = reader
                                .list_entities_page(EntityFilterDto {
                                    limit: Some(20),
                                    offset: Some(0),
                                    ..EntityFilterDto::default()
                                })
                                .expect("parallel list_entities_page");
                            assert!(page.total_count >= 30);
                        }
                        1 => {
                            let page = reader
                                .list_entities_page(EntityFilterDto {
                                    limit: Some(20),
                                    offset: Some(0),
                                    search_query: Some(format!("needle-{:02}", reader_idx % 5)),
                                    ..EntityFilterDto::default()
                                })
                                .expect("parallel FTS search");
                            assert!(page.total_count >= 1);
                        }
                        2 => {
                            let id = &reader_ids[(iteration + reader_idx) % reader_ids.len()];
                            let detail = reader.get_entity(id).expect("parallel get_entity");
                            assert_eq!(detail.file.entity.id, *id);
                            assert_eq!(
                                Revision::from_bytes(detail.raw_nom.as_bytes()).as_str(),
                                detail.revision
                            );
                        }
                        _ => {
                            let page = reader
                                .list_vault_files_page(VaultFileFilterDto {
                                    cursor: None,
                                    folder_prefix: Some(format!("sec_{:02}", reader_idx % 5)),
                                    limit: Some(20),
                                    offset: Some(0),
                                    recursive: Some(false),
                                })
                                .expect("parallel list_vault_files_page");
                            assert!(page.total_count >= 1);
                        }
                    }
                    iteration += 1;
                }
            }));
        }

        for writer_idx in 0..2usize {
            let writer = bridge.with_source(if writer_idx == 0 {
                MutationSource::Ui
            } else {
                MutationSource::Mcp
            });
            let target_id = ids[writer_idx].clone();
            let start_barrier = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                start_barrier.wait();
                let mut detail = writer.get_entity(&target_id).expect("writer initial read");
                for step in 0..15usize {
                    let prev_rev = detail.revision.clone();
                    let mut edited = detail.file.clone();
                    edited.entity.blocks = vec![text_block(
                        "tX01",
                        &format!("Writer {writer_idx} step {step} needle-00."),
                    )];
                    detail = writer
                        .save_entity(edited.clone(), &prev_rev)
                        .expect("save_entity with fresh revision");
                    assert_ne!(detail.revision, prev_rev);

                    // Stale revision must be rejected by OCC.
                    let conflict = writer
                        .save_entity(edited, &prev_rev)
                        .expect_err("stale save must fail");
                    assert_eq!(conflict.code(), "revision_conflict");
                }
            }));
        }

        let maint_bridge = bridge.with_source(MutationSource::Ui);
        let maint_stop = Arc::clone(&stop_flag);
        let maint_barrier = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            maint_barrier.wait();
            for _ in 0..2 {
                let report = maint_bridge
                    .repair_index(true)
                    .expect("concurrent repair_index(true)");
                assert_eq!(report.health.status, "current");
                let _ = maint_bridge.trim_memory().expect("concurrent trim_memory");
            }
            maint_stop.store(true, Ordering::Release);
        }));

        for handle in handles {
            handle.join().expect("worker must not panic");
        }

        let telemetry = bridge.lock_telemetry_snapshot();
        assert!(telemetry.parallel_reads.count >= 200);
        assert_eq!(telemetry.writer_locked_reads.count, 0);
        assert_eq!(
            telemetry.reads.count,
            telemetry.parallel_reads.count + telemetry.writer_locked_reads.count
        );
        assert!(telemetry.writes.count >= 34);

        let _ = bridge.close_vault();
        fs::remove_dir_all(&vault_dir).expect("remove temp vault dir");
    }

    #[test]
    fn core_bridge_concurrent_readers_during_close_vault_and_switch_never_deadlock() {
        let vault_a = unique_temp_vault("switch-a");
        let vault_b = unique_temp_vault("switch-b");
        fs::create_dir_all(&vault_a).expect("create vault a");
        fs::create_dir_all(&vault_b).expect("create vault b");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        bridge
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("configure core plugins");
        bridge
            .open_vault(vault_a.to_str().expect("utf8 a"), false)
            .expect("open vault a");
        let _ = create_doc(&bridge, "A.nom", "Vault A");
        bridge
            .open_vault(vault_b.to_str().expect("utf8 b"), false)
            .expect("open vault b");
        let _ = create_doc(&bridge, "B.nom", "Vault B");

        let stop_flag = Arc::new(AtomicBool::new(false));
        let barrier = Arc::new(Barrier::new(5));
        let mut readers = Vec::with_capacity(4);
        for _ in 0..4 {
            let reader = bridge.with_source(MutationSource::Mcp);
            let stop = Arc::clone(&stop_flag);
            let start_barrier = Arc::clone(&barrier);
            readers.push(thread::spawn(move || {
                start_barrier.wait();
                while !stop.load(Ordering::Acquire) {
                    match reader.list_entities_page(EntityFilterDto::default()) {
                        Ok(page) => assert_eq!(page.total_count, 1),
                        Err(other) => {
                            assert!(
                                matches!(
                                    other,
                                    CoreBridgeError::Core(
                                        stratomicon_core::CoreError::VaultNotOpen
                                    )
                                ),
                                "unexpected reader error during close/switch: {other:?}"
                            );
                        }
                    }
                }
            }));
        }

        barrier.wait();
        for step in 0..4 {
            let _ = bridge.close_vault().expect("close_vault");
            let target = if step % 2 == 0 { &vault_a } else { &vault_b };
            let _ = bridge
                .open_vault(target.to_str().expect("utf8"), false)
                .expect("open_vault");
        }
        let _ = bridge.close_vault().expect("final close_vault");
        stop_flag.store(true, Ordering::Release);
        for reader in readers {
            reader.join().expect("reader thread must not panic");
        }

        fs::remove_dir_all(&vault_a).expect("remove vault a cleanly");
        fs::remove_dir_all(&vault_b).expect("remove vault b cleanly");
    }

    #[test]
    fn core_bridge_trigger_sync_executes_webdav_http_off_core_mutex() {
        let vault_dir = unique_temp_vault("sync-off-lock");
        fs::create_dir_all(&vault_dir).expect("create temp vault dir");

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock webdav listener");
        let port = listener.local_addr().expect("listener addr").port();
        let (entered_http_tx, entered_http_rx) = mpsc::channel();
        let (release_http_tx, release_http_rx) = mpsc::channel();

        let server_thread = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept PROPFIND");
            let mut request_buf = [0_u8; 4096];
            let _ = stream.read(&mut request_buf);
            // Signal that trigger_sync is actively blocked inside WebDAV HTTP I/O.
            entered_http_tx.send(()).expect("signal entered HTTP");
            // Wait until the main thread proves it can lock & mutate CoreApi concurrently!
            release_http_rx
                .recv_timeout(Duration::from_secs(5))
                .expect("main thread must not deadlock waiting on CoreApi mutex");
            let body = r#"<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>"#;
            let response = format!(
                "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream
                .write_all(response.as_bytes())
                .expect("write 207 response");
        });

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        bridge
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("configure core plugins");
        bridge
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");
        bridge
            .configure_webdav_sync(ConfigureWebDavSyncRequestDto {
                allow_insecure_local_http: true,
                base_path: String::new(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncModeDto::Manual,
                url: format!("http://127.0.0.1:{port}/dav"),
                username: String::new(),
            })
            .expect("configure local mock webdav");

        let sync_bridge = bridge.with_source(MutationSource::Sync);
        let sync_thread = thread::spawn(move || sync_bridge.trigger_sync());

        entered_http_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("trigger_sync should enter PROPFIND HTTP request");

        // While trigger_sync is blocked inside WebDAV HTTP I/O, both reads AND writes on CoreBridge
        // MUST acquire CoreApi without blocking!
        let status = bridge
            .get_sync_status()
            .expect("get_sync_status must not block during active WebDAV HTTP I/O");
        assert!(status.sync_in_progress);
        let created_id = create_doc(&bridge, "ConcurrentUiEdit.nom", "Created during sync HTTP");
        assert_ne!(created_id, "");

        release_http_tx.send(()).expect("release mock webdav");
        let summary = sync_thread
            .join()
            .expect("sync thread join")
            .expect("trigger_sync succeeds");
        assert_eq!(summary.conflicts, Vec::new());
        server_thread.join().expect("server thread join");

        let _ = bridge.close_vault();
        fs::remove_dir_all(&vault_dir).expect("remove temp vault dir");
    }
}
