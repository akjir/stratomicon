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
    use std::panic;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{mpsc, Arc, Barrier, Mutex};
    use std::thread;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use stratomicon_core::{
        encode_base64, CacheScope, CacheWriteParams, CoreError, CoreEvent, HostSecretStore,
        HostSecretStoreError, IndexHealthStatus, MutationSource, OsThumbnailBackend,
        OsThumbnailOutcome, OsThumbnailRequest, PluginError, PluginPermission, Revision,
        RuntimeMode, SecretString, SettingsBucket, SettingsScope, SettingsValue,
        SettingsWriteOptions, StorageRoots, LOCAL_SETTINGS_FILE_NAME, PLUGIN_SECRET_NAMESPACE,
        WEBDAV_SECRET_NAMESPACE,
    };
    use stratomicon_protocol::{
        ConditionalBinaryResponse, ConditionalThumbnailResponse, ConfigureWebDavSyncRequestDto,
        CoreBridge, CoreBridgeError, CreateEntityRequestDto, EntityFilterDto, NomArgTokenDto,
        NomBlockDto, NomBlockMemberDto, NomFieldDto, OpenedVaultFileDto, PluginCacheGetRequestDto,
        PluginCachePutRequestDto, PluginSecretScopeDto, ThumbnailResolutionDto, VaultFileFilterDto,
        WebDavSyncModeDto,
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
            attributes: std::collections::BTreeMap::new(),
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
                attributes: std::collections::BTreeMap::new(),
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
            loop {
                let (mut stream, _) = listener.accept().expect("accept WebDAV request");
                let mut request_buf = [0_u8; 4096];
                let read_len = stream.read(&mut request_buf).unwrap_or(0);
                let request_head = String::from_utf8_lossy(&request_buf[..read_len]);
                if request_head.starts_with("HEAD ")
                    || request_head.starts_with("PROPFIND /dav/.stratomicon/settings/plugins")
                {
                    let response =
                        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                    stream
                        .write_all(response.as_bytes())
                        .expect("write 404 response for absent shared settings");
                    continue;
                }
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
                break;
            }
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

    #[test]
    fn read_vault_file_conditional_keeps_etag_total_size_and_body_consistent_under_concurrent_writes(
    ) {
        let vault_directory = unique_temp_vault("conditional-toctou");
        fs::create_dir_all(&vault_directory).expect("create temp vault dir");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        bridge
            .open_vault(vault_directory.to_str().expect("utf8 path"), false)
            .expect("open vault");
        let created = bridge
            .create_raw_text_file("sample.txt", "AAAA")
            .expect("create sample file");

        let stop = Arc::new(AtomicBool::new(false));
        let stop_writer = Arc::clone(&stop);
        let writer_bridge = bridge.clone();
        let writer = thread::spawn(move || {
            let mut revision = created.revision;
            let mut use_long = true;
            while !stop_writer.load(Ordering::Relaxed) {
                let content = if use_long { "BBBBBBBB" } else { "AAAA" };
                let saved = writer_bridge
                    .save_raw_text_file("sample.txt", content, &revision)
                    .expect("atomic save must succeed");
                revision = saved.revision;
                use_long = !use_long;
            }
        });

        for iteration in 0..5_000 {
            let full = bridge
                .read_vault_file_conditional("sample.txt", None, None)
                .expect("conditional full read");
            if let ConditionalBinaryResponse::Full { body, etag, .. } = full {
                let expected_suffix = format!("-{:x}\"", body.len());
                assert!(
                    etag.ends_with(&expected_suffix),
                    "iteration {iteration}: ETag `{etag}` disagrees with body len {}",
                    body.len()
                );
                assert!(
                    body.as_slice() == b"AAAA" || body.as_slice() == b"BBBBBBBB",
                    "iteration {iteration}: torn body observed"
                );
            } else {
                assert!(
                    matches!(full, ConditionalBinaryResponse::Full { .. }),
                    "iteration {iteration}: expected Full response, got {full:?}"
                );
            }

            let ranged_tail = bridge
                .read_vault_file_conditional("sample.txt", None, Some("bytes=6-7"))
                .expect("conditional ranged tail read");
            match ranged_tail {
                ConditionalBinaryResponse::RangeNotSatisfiable { total_size } => {
                    assert!(
                        total_size <= 6,
                        "iteration {iteration}: contradictory 416 with Content-Range bytes */{total_size} for bytes=6-7"
                    );
                }
                ConditionalBinaryResponse::Partial {
                    body,
                    end,
                    etag,
                    start,
                    total_size,
                    ..
                } => {
                    assert_eq!(start, 6);
                    assert_eq!(end, 7);
                    assert_eq!(total_size, 8);
                    assert_eq!(body.as_slice(), b"BB");
                    assert!(
                        etag.ends_with("-8\""),
                        "iteration {iteration}: partial ETag `{etag}` disagrees with total_size 8"
                    );
                }
                other => {
                    assert!(
                        matches!(
                            other,
                            ConditionalBinaryResponse::Partial { .. }
                                | ConditionalBinaryResponse::RangeNotSatisfiable { .. }
                        ),
                        "iteration {iteration}: unexpected ranged response {other:?}"
                    );
                }
            }

            let ranged_prefix = bridge
                .read_vault_file_conditional("sample.txt", None, Some("bytes=0-7"))
                .expect("conditional ranged prefix read");
            match ranged_prefix {
                ConditionalBinaryResponse::Partial {
                    body,
                    end,
                    etag,
                    start,
                    total_size,
                    ..
                } => {
                    assert_eq!(start, 0);
                    let expected_len = usize::try_from(total_size).expect("small size fits usize");
                    assert_eq!(
                        body.len(),
                        expected_len,
                        "iteration {iteration}: partial body len {} disagrees with total_size {total_size}",
                        body.len()
                    );
                    assert_eq!(end, total_size - 1);
                    let expected_suffix = format!("-{total_size:x}\"");
                    assert!(
                        etag.ends_with(&expected_suffix),
                        "iteration {iteration}: partial ETag `{etag}` disagrees with total_size {total_size}"
                    );
                }
                other => {
                    assert!(
                        matches!(other, ConditionalBinaryResponse::Partial { .. }),
                        "iteration {iteration}: unexpected prefix response {other:?}"
                    );
                }
            }
        }

        stop.store(true, Ordering::Relaxed);
        writer.join().expect("join writer");
        let _ = bridge.close_vault();
        let _ = fs::remove_dir_all(&vault_directory);
    }

    #[test]
    fn trigger_sync_returns_state_unavailable_when_core_mutex_poisons_mid_sync() {
        let vault_directory = unique_temp_vault("sync-poison");
        fs::create_dir_all(&vault_directory).expect("create temp vault dir");

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let address = listener.local_addr().expect("local addr");
        let (arrived_sender, arrived_receiver) = mpsc::channel();
        let (release_sender, release_receiver) = mpsc::channel();

        let server = thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            let mut buffer = [0_u8; 2048];
            let _ = stream.read(&mut buffer);
            let _ = arrived_sender.send(());
            let _ = release_receiver.recv_timeout(Duration::from_secs(5));
            let body = r#"<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>"#;
            let response = format!(
                "HTTP/1.1 207 Multi-Status\r\nContent-Type: application/xml; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(response.as_bytes());
        });

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        bridge
            .open_vault(vault_directory.to_str().expect("utf8 path"), false)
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
                url: format!("http://{address}/dav"),
                username: String::new(),
            })
            .expect("configure webdav");

        let sync_bridge = bridge.clone();
        let sync_thread = thread::spawn(move || sync_bridge.trigger_sync());

        arrived_receiver
            .recv_timeout(Duration::from_secs(5))
            .expect("sync reached WebDAV remote");
        let shared = bridge.shared_core();
        let poisoner = thread::spawn(move || {
            let _guard = shared.lock().expect("acquire mutex");
            panic::resume_unwind(Box::new("intentional poison during off-lock WebDAV sync"));
        });
        assert!(poisoner.join().is_err());

        let _ = release_sender.send(());
        let outcome = sync_thread.join().expect("join sync thread");
        let _ = server.join();
        let _ = fs::remove_dir_all(&vault_directory);

        assert!(
            matches!(outcome, Err(CoreBridgeError::StateUnavailable)),
            "expected StateUnavailable on poisoned mutex, got {outcome:?}"
        );
    }

    #[test]
    fn stale_failed_rebuild_index_preserves_subsequent_in_flight_rebuild_and_repaired_index() {
        let vault_root = unique_temp_vault("stale-rebuild-token");
        fs::create_dir_all(&vault_root).expect("create vault dir");
        let vault_path_text = vault_root.to_string_lossy().into_owned();

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let _ = bridge
            .open_vault(&vault_path_text, false)
            .expect("open vault");
        let _ = bridge
            .create_entity(CreateEntityRequestDto {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "note".to_owned(),
                fields: Vec::new(),
                relative_path: None,
                title: "Alpha".to_owned(),
            })
            .expect("create Alpha");
        let db_dir = bridge
            .active_vault_db_dir()
            .expect("read active_vault_db_dir")
            .expect("open vault has db dir");
        let _ = bridge.close_vault().expect("close vault");

        // Reopen in Degraded mode (directory at index.sqlite3) so zero open SQLite handles exist.
        let database_path = db_dir.join("index.sqlite3");
        let _ = fs::remove_file(&database_path);
        let _ = fs::remove_file(database_path.with_extension("sqlite3-wal"));
        let _ = fs::remove_file(database_path.with_extension("sqlite3-shm"));
        fs::create_dir_all(&database_path).expect("obstruct index.sqlite3");
        let degraded_snapshot = bridge
            .open_vault(&vault_path_text, false)
            .expect("open degraded vault");
        assert_eq!(degraded_snapshot.index_health.status, "degraded");

        let (rebuilding_sender, rebuilding_receiver) = mpsc::channel::<()>();
        let (obstructed_sender, obstructed_receiver) = mpsc::channel::<()>();
        let obstructed_receiver = Arc::new(std::sync::Mutex::new(obstructed_receiver));
        let fired = Arc::new(AtomicBool::new(false));
        let _subscription = bridge
            .subscribe_events(Arc::new(move |envelope| {
                if matches!(
                    &envelope.event,
                    CoreEvent::IndexHealthChanged { health }
                        if health.status == IndexHealthStatus::Rebuilding
                ) && !fired.swap(true, Ordering::AcqRel)
                {
                    let _ = rebuilding_sender.send(());
                    let _ = obstructed_receiver
                        .lock()
                        .expect("receiver lock")
                        .recv_timeout(Duration::from_secs(5));
                    thread::sleep(Duration::from_millis(25));
                }
            }))
            .expect("subscribe");

        let worker_bridge = bridge.clone();
        let rebuild_handle = thread::spawn(move || worker_bridge.rebuild_index());

        // Thread 1 is at the end of begin_index_rebuild (holding CoreApi mutex).
        rebuilding_receiver
            .recv_timeout(Duration::from_secs(5))
            .expect("rebuilding event");
        fs::remove_dir_all(&db_dir).expect("remove db dir");
        fs::write(&db_dir, b"not-a-dir").expect("replace db dir with regular file");
        obstructed_sender.send(()).expect("resume thread 1");

        // Acquire CoreApi immediately after Thread 1 releases it for off-lock build_staging().
        let mut guard = bridge.lock_core().expect("lock core");
        thread::sleep(Duration::from_millis(50));

        // Recover to Current and start a newer in-flight rebuild before Thread 1 runs fail handler.
        fs::remove_file(&db_dir).expect("remove obstructing file");
        let repair_report = guard
            .repair_index(true)
            .expect("repair_index(true) must recover to Current");
        assert_eq!(repair_report.health.status, IndexHealthStatus::Current);
        assert_eq!(repair_report.stats.entity_count, 1);
        let next_prepared = guard
            .begin_index_rebuild()
            .expect("begin subsequent rebuild");
        drop(guard);

        let rebuild_outcome = rebuild_handle.join().expect("join rebuild thread");
        assert!(
            rebuild_outcome.is_err(),
            "obstructed rebuild must return Err"
        );

        let health_during_next = bridge.get_index_health().expect("get index health");
        assert_eq!(
            health_during_next.status, "rebuilding",
            "stale failed rebuild degraded subsequent in-flight rebuild: {health_during_next:?}"
        );

        let built_next = next_prepared.build_staging().expect("build next staging");
        let committed_stats = bridge
            .lock_core()
            .expect("lock core to commit next")
            .commit_index_rebuild(built_next)
            .expect("commit next rebuild");
        assert_eq!(committed_stats.entity_count, 1);
        assert_eq!(
            bridge.get_index_health().expect("final health").status,
            "current"
        );
        let entities = bridge
            .list_entities(EntityFilterDto::default())
            .expect("list_entities must succeed on Current index");
        assert_eq!(entities.len(), 1);
        assert!(!matches!(
            bridge.list_entities(EntityFilterDto::default()),
            Err(CoreBridgeError::Core(CoreError::IndexDegraded))
        ));

        let _ = bridge.close_vault();
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn concurrent_repair_index_waits_for_active_rebuild_index_without_duplicate_full_rebuild() {
        let vault_root = unique_temp_vault("serialize-rebuild-repair");
        fs::create_dir_all(&vault_root).expect("create vault dir");
        let vault_path_text = vault_root.to_string_lossy().into_owned();

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let _ = bridge
            .open_vault(&vault_path_text, false)
            .expect("open vault");
        for index in 0..20 {
            let _ = bridge
                .create_entity(CreateEntityRequestDto {
                    attributes: std::collections::BTreeMap::new(),
                    blocks: Vec::new(),
                    directive: "note".to_owned(),
                    fields: Vec::new(),
                    relative_path: Some(format!("Doc{index:02}.nom")),
                    title: format!("Doc {index}"),
                })
                .expect("create entity");
        }
        assert_eq!(
            bridge.get_index_health().expect("initial health").status,
            "current"
        );

        let (rebuilding_sender, rebuilding_receiver) = mpsc::channel::<()>();
        let (repair_started_sender, repair_started_receiver) = mpsc::channel::<()>();
        let repair_started_receiver = Arc::new(std::sync::Mutex::new(repair_started_receiver));
        let fired = Arc::new(AtomicBool::new(false));
        let _subscription = bridge
            .subscribe_events(Arc::new(move |envelope| {
                if matches!(
                    &envelope.event,
                    CoreEvent::IndexHealthChanged { health }
                        if health.status == IndexHealthStatus::Rebuilding
                ) && !fired.swap(true, Ordering::AcqRel)
                {
                    let _ = rebuilding_sender.send(());
                    let _ = repair_started_receiver
                        .lock()
                        .expect("repair_started_receiver lock")
                        .recv_timeout(Duration::from_secs(5));
                    thread::sleep(Duration::from_millis(30));
                }
            }))
            .expect("subscribe");

        let rebuild_bridge = bridge.clone();
        let rebuild_handle = thread::spawn(move || rebuild_bridge.rebuild_index());

        rebuilding_receiver
            .recv_timeout(Duration::from_secs(5))
            .expect("rebuild entered Rebuilding state");

        let repair_bridge = bridge.clone();
        let repair_handle = thread::spawn(move || {
            let _ = repair_started_sender.send(());
            repair_bridge.repair_index(false)
        });

        let rebuilt_stats = rebuild_handle
            .join()
            .expect("join rebuild thread")
            .expect("rebuild_index must succeed");
        let repair_report = repair_handle
            .join()
            .expect("join repair thread")
            .expect("repair_index(false) must succeed");

        assert_eq!(rebuilt_stats.entity_count, 20);
        assert_eq!(repair_report.health.status, "current");
        assert_eq!(
            repair_report.action, "none",
            "concurrent repair_index(false) must wait for active rebuild_index instead of running a duplicate full rebuild: {repair_report:?}"
        );

        let _ = bridge.close_vault();
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn repair_index_force_rebuild_and_degraded_escalation_run_staging_off_core_mutex() {
        let vault_root = unique_temp_vault("repair-off-lock");
        fs::create_dir_all(&vault_root).expect("create vault dir");
        let vault_path_text = vault_root.to_string_lossy().into_owned();

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        bridge
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("configure core plugins");
        bridge
            .open_vault(&vault_path_text, false)
            .expect("open vault");
        for index in 0..25usize {
            let _ = create_doc(
                &bridge,
                &format!("notes/Doc_{index:02}.nom"),
                &format!("Document {index} body for off-lock repair test."),
            );
        }
        let _ = bridge.reset_lock_telemetry();

        let (rebuilding_tx, rebuilding_rx) = mpsc::channel();
        let notified = Arc::new(AtomicBool::new(false));
        let _subscription = bridge
            .subscribe_events(Arc::new(move |envelope| {
                if matches!(
                    &envelope.event,
                    CoreEvent::IndexHealthChanged { health }
                        if health.status == IndexHealthStatus::Rebuilding
                ) && !notified.swap(true, Ordering::AcqRel)
                {
                    let _ = rebuilding_tx.send(());
                }
            }))
            .expect("subscribe");

        let repair_bridge = bridge.clone();
        let repair_handle = thread::spawn(move || repair_bridge.repair_index(true));

        rebuilding_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("repair_index(true) must emit Rebuilding via begin_index_rebuild");

        // Concurrent write executes cleanly while off-lock staging runs (or immediately around swap)
        // and must be preserved in the final committed index.
        let concurrent_id = create_doc(
            &bridge,
            "notes/ConcurrentDuringRepair.nom",
            "Created while repair_index(true) runs off-lock.",
        );
        let repair_report = repair_handle
            .join()
            .expect("join repair_index(true) thread")
            .expect("repair_index(true) must succeed");
        assert_eq!(repair_report.action, "full_rebuild");
        assert_eq!(repair_report.health.status, "current");

        let all_entities = bridge
            .list_entities(EntityFilterDto::default())
            .expect("list_entities after force repair");
        assert_eq!(all_entities.len(), 26);
        assert!(all_entities.iter().any(|entity| entity.id == concurrent_id));

        let force_telemetry = bridge.lock_telemetry_snapshot();
        assert!(
            force_telemetry
                .operations
                .iter()
                .any(|entry| entry.operation == "commit_index_rebuild"),
            "repair_index(true) must commit through off-lock staging: {:?}",
            force_telemetry.operations
        );

        // Verify repair_index(false) on a Degraded vault also escalates to off-lock staging.
        let db_dir = bridge
            .active_vault_db_dir()
            .expect("read active_vault_db_dir")
            .expect("open vault has db dir");
        let _ = bridge.close_vault().expect("close vault");
        let database_path = db_dir.join("index.sqlite3");
        let _ = fs::remove_file(&database_path);
        let _ = fs::remove_file(database_path.with_extension("sqlite3-wal"));
        let _ = fs::remove_file(database_path.with_extension("sqlite3-shm"));
        fs::create_dir_all(&database_path).expect("obstruct index.sqlite3");
        let degraded = bridge
            .open_vault(&vault_path_text, false)
            .expect("open degraded vault");
        assert_eq!(degraded.index_health.status, "degraded");
        fs::remove_dir_all(&database_path).expect("clear obstruction");
        let _ = bridge.reset_lock_telemetry();

        let recovered = bridge
            .repair_index(false)
            .expect("repair_index(false) must recover degraded vault off-lock");
        assert_eq!(recovered.action, "full_rebuild");
        assert_eq!(recovered.health.status, "current");
        assert_eq!(recovered.stats.entity_count, 26);

        let degraded_telemetry = bridge.lock_telemetry_snapshot();
        assert!(
            degraded_telemetry
                .operations
                .iter()
                .any(|entry| entry.operation == "commit_index_rebuild"),
            "degraded repair_index(false) must commit through off-lock staging: {:?}",
            degraded_telemetry.operations
        );

        let _ = bridge.close_vault();
        let _ = fs::remove_dir_all(&vault_root);
    }

    const VALID_1X1_PNG_BYTES: &[u8] = &[
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6,
        0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 248, 207, 192, 240,
        31, 0, 5, 0, 1, 255, 137, 153, 61, 29, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ];

    const VALID_2X1_PNG_BYTES: &[u8] = &[
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 2, 0, 0, 0, 1, 8, 6,
        0, 0, 0, 244, 34, 127, 138, 0, 0, 0, 12, 73, 68, 65, 84, 120, 156, 99, 96, 248, 15, 129, 0,
        15, 249, 3, 253, 216, 57, 113, 65, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
    ];

    struct CountingThumbnailBackend {
        calls: Arc<AtomicU64>,
    }

    impl OsThumbnailBackend for CountingThumbnailBackend {
        fn backend_name(&self) -> &'static str {
            "os:test:counting"
        }

        fn generate_thumbnail(
            &self,
            request: &OsThumbnailRequest,
        ) -> Result<OsThumbnailOutcome, CoreError> {
            if request.mime_type != "image/png" {
                return Ok(OsThumbnailOutcome::Unsupported);
            }
            self.calls.fetch_add(1, Ordering::SeqCst);
            fs::write(&request.output_path, VALID_1X1_PNG_BYTES).map_err(CoreError::Io)?;
            Ok(OsThumbnailOutcome::Generated {
                provider_id: "os:test:counting".to_owned(),
                source_height: Some(1),
                source_width: Some(1),
            })
        }
    }

    #[test]
    fn resolve_vault_thumbnail_conditional_short_circuits_304_before_cache_read_or_generation() {
        let vault_root = unique_temp_vault("thumb-304-fastpath");
        let cache_root = unique_temp_vault("thumb-304-cache");
        fs::create_dir_all(&vault_root).expect("create vault dir");
        fs::create_dir_all(&cache_root).expect("create cache dir");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let calls = Arc::new(AtomicU64::new(0));
        {
            let core = bridge.lock_core().expect("lock core");
            let runtime = core.thumbnail_runtime();
            runtime.set_cache_root(cache_root.clone());
            runtime.set_os_backend(Arc::new(CountingThumbnailBackend {
                calls: Arc::clone(&calls),
            }));
        }
        bridge
            .open_vault(vault_root.to_str().expect("utf8 path"), false)
            .expect("open vault");
        fs::write(vault_root.join("sample.png"), VALID_1X1_PNG_BYTES).expect("write sample.png");
        fs::write(vault_root.join("plain.txt"), b"not an image").expect("write plain.txt");

        let first = bridge
            .resolve_vault_thumbnail_conditional("sample.png", "sm", None)
            .expect("initial thumbnail generation");
        let etag = match first {
            ConditionalThumbnailResponse::Ready(artifact) => artifact.etag,
            other => {
                assert!(
                    matches!(other, ConditionalThumbnailResponse::Ready(_)),
                    "expected Ready thumbnail, got {other:?}"
                );
                String::new()
            }
        };
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            bridge
                .get_thumbnail_cache_stats()
                .expect("cache stats after generate")
                .total_entries,
            1
        );

        // Conditional request with matching ETag returns 304 without calling provider.
        let cached_hit = bridge
            .resolve_vault_thumbnail_conditional("sample.png", "sm", Some(&etag))
            .expect("conditional 304 with populated cache");
        assert_eq!(
            cached_hit,
            ConditionalThumbnailResponse::NotModified { etag: etag.clone() }
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Clearing disk cache proves 304 short-circuits BEFORE cache reads or provider generation.
        let cleared = bridge.clear_thumbnail_cache().expect("clear cache");
        assert_eq!(cleared.removed_entries, 1);
        assert_eq!(
            bridge
                .get_thumbnail_cache_stats()
                .expect("cache stats after clear")
                .total_entries,
            0
        );

        let cold_hit = bridge
            .resolve_vault_thumbnail_conditional("sample.png", "sm", Some(&etag))
            .expect("conditional 304 with empty disk cache");
        assert_eq!(
            cold_hit,
            ConditionalThumbnailResponse::NotModified { etag: etag.clone() }
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(
            bridge
                .get_thumbnail_cache_stats()
                .expect("cache must remain empty after 304 short-circuit")
                .total_entries,
            0
        );

        // Weak ETag variant also matches via RFC 9110 weak comparison without invoking provider.
        let weak_etag = format!("W/{etag}");
        let weak_hit = bridge
            .resolve_vault_thumbnail_conditional("sample.png", "sm", Some(&weak_etag))
            .expect("conditional 304 with weak ETag");
        assert_eq!(
            weak_hit,
            ConditionalThumbnailResponse::NotModified { etag: etag.clone() }
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);

        // Wildcard If-None-Match on an unsupported file must fall through and return Unsupported.
        let unsupported = bridge
            .resolve_vault_thumbnail_conditional("plain.txt", "sm", Some("*"))
            .expect("wildcard on unsupported file");
        assert!(
            matches!(
                unsupported,
                ConditionalThumbnailResponse::Unsupported { .. }
            ),
            "wildcard If-None-Match on unsupported file must not return NotModified: {unsupported:?}"
        );

        // Changing source bytes invalidates deterministic ETag and regenerates thumbnail.
        fs::write(vault_root.join("sample.png"), VALID_2X1_PNG_BYTES)
            .expect("overwrite sample.png with distinct size");
        let regenerated = bridge
            .resolve_vault_thumbnail_conditional("sample.png", "sm", Some(&etag))
            .expect("stale ETag after source mutation");
        match regenerated {
            ConditionalThumbnailResponse::Ready(artifact) => {
                assert_ne!(artifact.etag, etag);
            }
            other => {
                assert!(
                    matches!(other, ConditionalThumbnailResponse::Ready(_)),
                    "expected Ready after file change, got {other:?}"
                );
            }
        }
        assert_eq!(calls.load(Ordering::SeqCst), 2);

        let _ = bridge.close_vault();
        let _ = fs::remove_dir_all(&vault_root);
        let _ = fs::remove_dir_all(&cache_root);
    }

    struct BlockingHostSecretStore {
        plugin_entered_tx: Mutex<Option<mpsc::Sender<()>>>,
        plugin_release_rx: Mutex<mpsc::Receiver<()>>,
        webdav_entered_tx: Mutex<Option<mpsc::Sender<()>>>,
        webdav_release_rx: Mutex<mpsc::Receiver<()>>,
    }

    impl HostSecretStore for BlockingHostSecretStore {
        fn backend_name(&self) -> &'static str {
            "os:test:channel_blocked_keyring"
        }

        fn delete_secret(
            &self,
            _namespace: &str,
            _account_key: &str,
        ) -> Result<bool, HostSecretStoreError> {
            Ok(false)
        }

        fn get_secret(
            &self,
            namespace: &str,
            _account_key: &str,
        ) -> Result<Option<SecretString>, HostSecretStoreError> {
            if namespace == PLUGIN_SECRET_NAMESPACE {
                if let Ok(mut guard) = self.plugin_entered_tx.lock() {
                    if let Some(sender) = guard.take() {
                        let _ = sender.send(());
                    }
                }
                let rx = self.plugin_release_rx.lock().map_err(|_| {
                    HostSecretStoreError::Unavailable {
                        detail: "plugin release lock poisoned".to_owned(),
                    }
                })?;
                let _ = rx.recv_timeout(Duration::from_secs(5));
                return Ok(SecretString::new("keyring-plugin-secret"));
            }
            if namespace == WEBDAV_SECRET_NAMESPACE {
                if let Ok(mut guard) = self.webdav_entered_tx.lock() {
                    if let Some(sender) = guard.take() {
                        let _ = sender.send(());
                    }
                }
                let rx = self.webdav_release_rx.lock().map_err(|_| {
                    HostSecretStoreError::Unavailable {
                        detail: "webdav release lock poisoned".to_owned(),
                    }
                })?;
                let _ = rx.recv_timeout(Duration::from_secs(5));
                return Ok(SecretString::from_host_record(
                    r#"{"v":1,"t":"bearer","k":"keyring-webdav-token"}"#,
                ));
            }
            Ok(None)
        }

        fn set_secret(
            &self,
            _namespace: &str,
            _account_key: &str,
            _secret: &SecretString,
        ) -> Result<(), HostSecretStoreError> {
            Ok(())
        }
    }

    #[test]
    fn core_bridge_get_runtime_status_completes_while_keyring_io_blocks_off_lock() {
        let vault_root = unique_temp_vault("keyring-off-lock-vault");
        let plugins_root = unique_temp_vault("keyring-off-lock-plugins");
        let secret_plugin_dir = plugins_root.join("secret-core");
        fs::create_dir_all(&vault_root).expect("create temp vault dir");
        fs::create_dir_all(&secret_plugin_dir).expect("create temp plugin dir");
        fs::write(
            secret_plugin_dir.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 7sEcReT001 2026-12-30T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id secret-core\n",
                "    name \"Secret core\"\n",
                "    version 0.1.0\n",
                "    description \"Off-lock keyring concurrency fixture.\"\n",
                "    origin core\n",
                "    required true\n",
                "    permissions secrets:read secrets:write\n",
                "}\n",
            ),
        )
        .expect("write secret-core plugin.nom");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let loaded = bridge
            .configure_core_plugins_dir(&plugins_root)
            .expect("load secret-core plugin");
        assert_eq!(loaded, 1);
        let _ = bridge
            .open_vault(vault_root.to_str().expect("utf8 vault path"), false)
            .expect("open vault");
        let _ = bridge
            .configure_webdav_sync(ConfigureWebDavSyncRequestDto {
                allow_insecure_local_http: false,
                base_path: "vault".to_owned(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncModeDto::Manual,
                url: "https://cloud.example/dav".to_owned(),
                username: String::new(),
            })
            .expect("configure webdav url");

        let (plugin_entered_tx, plugin_entered_rx) = mpsc::channel();
        let (plugin_release_tx, plugin_release_rx) = mpsc::channel();
        let (webdav_entered_tx, webdav_entered_rx) = mpsc::channel();
        let (webdav_release_tx, webdav_release_rx) = mpsc::channel();
        let blocking_store = Arc::new(BlockingHostSecretStore {
            plugin_entered_tx: Mutex::new(Some(plugin_entered_tx)),
            plugin_release_rx: Mutex::new(plugin_release_rx),
            webdav_entered_tx: Mutex::new(Some(webdav_entered_tx)),
            webdav_release_rx: Mutex::new(webdav_release_rx),
        });
        bridge
            .set_host_secret_store(blocking_store)
            .expect("install blocking host secret store");

        let plugin_bridge = bridge.clone();
        let plugin_worker = thread::spawn(move || {
            plugin_bridge.plugin_get_secret("secret-core", "api_key", PluginSecretScopeDto::Vault)
        });
        let webdav_bridge = bridge.clone();
        let webdav_worker = thread::spawn(move || webdav_bridge.get_webdav_sync_config());

        plugin_entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("plugin_get_secret must enter HostSecretStore::get_secret");
        webdav_entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("get_webdav_sync_config must enter HostSecretStore::get_secret");

        // While BOTH keyring reads are blocked, get_runtime_status MUST acquire CoreApi immediately.
        let status_bridge = bridge.clone();
        let (status_tx, status_rx) = mpsc::channel();
        let status_worker = thread::spawn(move || {
            let _ = status_tx.send(status_bridge.get_runtime_status());
        });
        let status = status_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("get_runtime_status must not block on in-flight keyring I/O")
            .expect("get_runtime_status succeeds");
        assert_eq!(status.vault_state, "open");
        status_worker.join().expect("join status probe thread");

        let _ = plugin_release_tx.send(());
        let _ = webdav_release_tx.send(());

        let plugin_secret = plugin_worker
            .join()
            .expect("join plugin_get_secret thread")
            .expect("plugin_get_secret succeeds");
        assert_eq!(plugin_secret.as_deref(), Some("keyring-plugin-secret"));

        let webdav_config = webdav_worker
            .join()
            .expect("join get_webdav_sync_config thread")
            .expect("get_webdav_sync_config succeeds");
        assert!(webdav_config.configured);
        assert!(webdav_config.has_credentials);

        let _ = bridge.close_vault();
        let _ = fs::remove_dir_all(&vault_root);
        let _ = fs::remove_dir_all(&plugins_root);
    }

    struct CloseVaultDuringThumbnailBackend {
        bridge: CoreBridge,
    }

    impl OsThumbnailBackend for CloseVaultDuringThumbnailBackend {
        fn backend_name(&self) -> &'static str {
            "os:test:close_vault_mid_flight"
        }

        fn generate_thumbnail(
            &self,
            request: &OsThumbnailRequest,
        ) -> Result<OsThumbnailOutcome, CoreError> {
            let _ = self.bridge.close_vault();
            fs::write(&request.output_path, VALID_1X1_PNG_BYTES).map_err(CoreError::Io)?;
            Ok(OsThumbnailOutcome::Generated {
                provider_id: "os:test:close_vault_mid_flight".to_owned(),
                source_height: Some(1),
                source_width: Some(1),
            })
        }
    }

    #[test]
    fn thumbnail_resolution_verifies_epoch_lock_free_and_file_previews_run_parallel_off_lock() {
        let vault_root = unique_temp_vault("thumb-epoch-preview-vault");
        let cache_root = unique_temp_vault("thumb-epoch-preview-cache");
        let config_root = unique_temp_vault("thumb-epoch-preview-cfg");
        fs::create_dir_all(vault_root.join("notes")).expect("create notes dir");
        fs::create_dir_all(vault_root.join("private")).expect("create private dir");
        fs::create_dir_all(&cache_root).expect("create cache dir");
        fs::create_dir_all(&config_root).expect("create config dir");

        fs::write(vault_root.join("sample.png"), VALID_1X1_PNG_BYTES).expect("write sample.png");
        fs::write(vault_root.join("plain.txt"), "Alpha\nBeta\n").expect("write plain.txt");
        fs::write(vault_root.join("private/secret.png"), VALID_1X1_PNG_BYTES)
            .expect("write secret.png");
        fs::write(
            vault_root.join("notes/Design.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "document 1dEsIgN901 2026-12-30T00:00:00Z {\n",
                "    text blk-1 2026-12-30T00:00:00Z {\n",
                "        content \"Parallel preview summary line.\"\n",
                "    }\n",
                "    app-media::image blk-2 2026-12-30T00:00:00Z {\n",
                "        src \"sample.png\"\n",
                "    }\n",
                "}\n",
            ),
        )
        .expect("write Design.nom");
        fs::write(
            vault_root.join("notes/OnlyExcludedCover.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "document 1cOvExCl91 2026-12-30T00:00:00Z {\n",
                "    app-media::image blk-1 2026-12-30T00:00:00Z {\n",
                "        src \"private/secret.png\"\n",
                "    }\n",
                "}\n",
            ),
        )
        .expect("write OnlyExcludedCover.nom");
        fs::write(
            vault_root.join("notes/FallbackCover.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "document 1cOvFbCk92 2026-12-30T00:00:00Z {\n",
                "    app-media::image blk-1 2026-12-30T00:00:00Z {\n",
                "        src \"private/secret.png\"\n",
                "    }\n",
                "    app-media::image blk-2 2026-12-30T00:00:00Z {\n",
                "        src \"sample.png\"\n",
                "    }\n",
                "}\n",
            ),
        )
        .expect("write FallbackCover.nom");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        let calls = Arc::new(AtomicU64::new(0));
        {
            let mut core = bridge.lock_core().expect("lock core");
            core.configure_settings_path(&config_root.join(LOCAL_SETTINGS_FILE_NAME))
                .expect("configure settings path");
            let runtime = core.thumbnail_runtime();
            runtime.set_cache_root(cache_root.clone());
            runtime.set_os_backend(Arc::new(CountingThumbnailBackend {
                calls: Arc::clone(&calls),
            }));
        }
        bridge
            .open_vault(vault_root.to_str().expect("utf8 vault path"), false)
            .expect("open vault");
        {
            let mut core = bridge.lock_core().expect("lock core for exclusions");
            let scope = SettingsScope::global("core").expect("core scope");
            core.settings_set(
                &scope,
                "excluded_paths",
                SettingsValue::StringList(vec!["private/".to_owned()]),
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            )
            .expect("set excluded_paths");
        }

        // 1. Thumbnail GET, conditional 304, and HEAD acquire CoreApi ONLY ONCE each (zero
        // `verify_thumbnail_vault_epoch` mutex locks).
        let _ = bridge.reset_lock_telemetry();
        let initial = bridge
            .get_vault_thumbnail("sample.png", "sm")
            .expect("initial thumbnail");
        let etag = match initial {
            ThumbnailResolutionDto::Ready { etag, .. } => etag,
            other @ ThumbnailResolutionDto::Unsupported { .. } => {
                assert!(
                    matches!(other, ThumbnailResolutionDto::Ready { .. }),
                    "expected Ready thumbnail DTO, got {other:?}"
                );
                String::new()
            }
        };
        let conditional = bridge
            .resolve_vault_thumbnail_conditional("sample.png", "sm", Some(&etag))
            .expect("conditional 304");
        assert_eq!(
            conditional,
            ConditionalThumbnailResponse::NotModified { etag }
        );
        let head = bridge
            .head_vault_thumbnail_conditional("sample.png", "sm", None)
            .expect("head thumbnail");
        assert!(matches!(head, ConditionalThumbnailResponse::Head { .. }));

        let thumb_telemetry = bridge.lock_telemetry_snapshot();
        assert!(
            !thumb_telemetry
                .operations
                .iter()
                .any(|entry| entry.operation == "verify_thumbnail_vault_epoch"),
            "verify_thumbnail_vault_epoch must run lock-free via CoreReadHandle::current_vault_epoch: {:?}",
            thumb_telemetry.operations
        );
        assert_eq!(
            thumb_telemetry.writer_locked_reads.count, 3,
            "3 thumbnail operations must take exactly 3 prepare locks total (1 per call): {:?}",
            thumb_telemetry.operations
        );

        // 2. File and .nom previews run off the writer mutex (`parallel_read`, 0 writer locks)
        // and complete even while the CoreApi writer mutex is actively held.
        let _ = bridge.reset_lock_telemetry();
        let image_preview = bridge
            .inspect_vault_file_preview("sample.png")
            .expect("image preview");
        assert_eq!(image_preview.kind, "image");
        let text_preview = bridge
            .inspect_vault_file_preview("plain.txt")
            .expect("text preview");
        assert_eq!(text_preview.kind, "text");
        assert_eq!(text_preview.excerpt_lines, vec!["Alpha", "Beta"]);
        let nom_preview = bridge
            .inspect_vault_file_preview("notes/Design.nom")
            .expect("nom preview");
        assert_eq!(nom_preview.kind, "document");
        assert_eq!(
            nom_preview.cover_relative_path.as_deref(),
            Some("sample.png")
        );
        let excluded_err = bridge
            .inspect_vault_file_preview("private/secret.png")
            .expect_err("excluded file must fail");
        assert_eq!(excluded_err.code(), "path_excluded");

        let preview_telemetry = bridge.lock_telemetry_snapshot();
        assert_eq!(
            preview_telemetry.parallel_reads.count, 4,
            "regular file, .nom, and excluded file previews must record parallel reads: {:?}",
            preview_telemetry.operations
        );
        assert_eq!(
            preview_telemetry.writer_locked_reads.count, 0,
            "parallel file previews must acquire zero writer mutex locks: {:?}",
            preview_telemetry.operations
        );

        // Hold CoreApi writer mutex on this thread and confirm off-lock previews complete immediately.
        {
            let _held_writer = bridge.lock_core().expect("hold writer mutex");
            let preview_bridge = bridge.clone();
            let (tx, rx) = mpsc::channel();
            let worker = thread::spawn(move || {
                let text = preview_bridge.inspect_vault_file_preview("plain.txt");
                let nom = preview_bridge.inspect_vault_file_preview("notes/Design.nom");
                let _ = tx.send((text, nom));
            });
            let (text_res, nom_res) = rx
                .recv_timeout(Duration::from_secs(2))
                .expect("off-lock previews must not block while CoreApi writer mutex is held");
            assert_eq!(text_res.expect("off-lock text preview").kind, "text");
            assert_eq!(nom_res.expect("off-lock nom preview").kind, "document");
            worker.join().expect("join preview worker");
        }

        // 3. Exclusion parity for folders and .nom files with excluded first covers.
        let only_excluded = bridge
            .inspect_vault_file_preview("notes/OnlyExcludedCover.nom")
            .expect("OnlyExcludedCover preview");
        assert_eq!(only_excluded.cover_relative_path, None);
        let fallback_cover = bridge
            .inspect_vault_file_preview("notes/FallbackCover.nom")
            .expect("FallbackCover preview");
        assert_eq!(
            fallback_cover.cover_relative_path.as_deref(),
            Some("sample.png")
        );
        let notes_folder = bridge
            .inspect_vault_file_preview("notes")
            .expect("folder preview");
        assert_eq!(notes_folder.kind, "folder");
        assert_eq!(notes_folder.excerpt_lines.len(), 3);

        // 4. Mid-flight vault close during off-lock thumbnail execution triggers lock-free StaleVaultEpoch.
        {
            let core = bridge.lock_core().expect("lock core for epoch backend");
            core.thumbnail_runtime()
                .set_os_backend(Arc::new(CloseVaultDuringThumbnailBackend {
                    bridge: bridge.clone(),
                }));
        }
        let _ = bridge.clear_thumbnail_cache().expect("clear cache");
        let _ = bridge.reset_lock_telemetry();
        let stale_err = bridge
            .get_vault_thumbnail("sample.png", "sm")
            .expect_err("mid-flight vault close must fail with StaleVaultEpoch");
        assert!(
            matches!(stale_err, CoreBridgeError::Core(CoreError::StaleVaultEpoch)),
            "expected StaleVaultEpoch via lock-free current_vault_epoch(), got {stale_err:?}"
        );
        let stale_telemetry = bridge.lock_telemetry_snapshot();
        assert!(
            !stale_telemetry
                .operations
                .iter()
                .any(|entry| entry.operation == "verify_thumbnail_vault_epoch"),
            "stale-epoch check must not acquire CoreApi mutex: {:?}",
            stale_telemetry.operations
        );

        let _ = bridge.close_vault();
        let _ = fs::remove_dir_all(&vault_root);
        let _ = fs::remove_dir_all(&cache_root);
        let _ = fs::remove_dir_all(&config_root);
    }

    #[test]
    fn core_bridge_cache_access_guard_rejects_stale_epoch_or_disabled_plugin_and_cleans_temp_session(
    ) {
        let workspace = unique_temp_vault("bridge-cache-guard");
        let app_data = workspace.join("app-data");
        let cache_root = workspace.join("cache");
        let temp_root = workspace.join("temp");
        let thumb_root = workspace.join("thumbs");
        let vault_dir = workspace.join("vault");
        let plugin_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("bridge-cache-ext");
        fs::create_dir_all(&plugin_dir).expect("create external cache plugin dir");
        fs::write(
            plugin_dir.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 7bRgCaCh01 2026-12-31T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id bridge-cache-ext\n",
                "    name \"Bridge cache ext\"\n",
                "    version 0.1.0\n",
                "    origin external\n",
                "    permissions cache:read cache:write\n",
                "}\n",
            ),
        )
        .expect("write plugin.nom");

        let roots = StorageRoots::new(app_data.clone(), cache_root, temp_root.clone(), thumb_root)
            .expect("construct storage roots");
        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        bridge
            .configure_storage_roots(roots)
            .expect("configure storage roots");
        let _ = bridge
            .configure_settings_path(&app_data.join(LOCAL_SETTINGS_FILE_NAME))
            .expect("configure settings path");
        let _ = bridge
            .set_allow_external_plugins(true)
            .expect("allow external plugins");
        let vault_path_str = vault_dir.to_str().expect("utf8 vault path");
        let _ = bridge
            .open_vault(vault_path_str, false)
            .expect("open vault");
        let initial_epoch = bridge
            .get_runtime_status()
            .expect("runtime status")
            .vault_epoch;

        let _ = bridge
            .plugin_cache_put(&PluginCachePutRequestDto {
                content_type: Some("text/plain".to_owned()),
                data_base64: encode_base64(b"seed-value"),
                expected_vault_epoch: Some(initial_epoch),
                key: "seed:1".to_owned(),
                plugin_id: "bridge-cache-ext".to_owned(),
                scope: "persistent".to_owned(),
            })
            .expect("seed persistent cache entry");

        // 1. Disabling the plugin mid-flight invalidates prepared off-lock CacheAccessGuard.
        let prepared_before_disable = {
            let core = bridge.lock_core().expect("lock core");
            core.prepare_plugin_cache_access(
                "bridge-cache-ext",
                PluginPermission::CacheWrite,
                Some(initial_epoch),
                "test_disable",
            )
            .expect("prepare cache access")
        };
        let disable_guard = prepared_before_disable.access_guard();
        let _ = bridge
            .set_plugin_enabled("bridge-cache-ext", false)
            .expect("disable bridge-cache-ext");

        assert!(
            matches!(
                prepared_before_disable.runtime.put_checked(
                    &CacheWriteParams {
                        content_type: None,
                        data: b"blocked-write",
                        key: "after:disable",
                        max_entry_bytes: prepared_before_disable.max_entry_bytes,
                        namespace: &prepared_before_disable.namespace,
                        namespace_quota_bytes: prepared_before_disable.quota_bytes,
                        scope: CacheScope::Persistent,
                        updated_at_ms: prepared_before_disable.updated_at_ms,
                        vault_key: &prepared_before_disable.vault_key,
                    },
                    &disable_guard,
                ),
                Err(CoreError::Plugin(PluginError::PluginDisabled))
            ),
            "put_checked must reject off-lock write after plugin disable"
        );
        assert!(
            matches!(
                prepared_before_disable.runtime.delete_checked(
                    &prepared_before_disable.vault_key,
                    CacheScope::Persistent,
                    &prepared_before_disable.namespace,
                    "seed:1",
                    &disable_guard,
                ),
                Err(CoreError::Plugin(PluginError::PluginDisabled))
            ),
            "delete_checked must reject off-lock delete after plugin disable"
        );

        let _ = bridge
            .set_plugin_enabled("bridge-cache-ext", true)
            .expect("re-enable bridge-cache-ext");
        let preserved = bridge
            .plugin_cache_get(&PluginCacheGetRequestDto {
                key: "seed:1".to_owned(),
                plugin_id: "bridge-cache-ext".to_owned(),
                scope: "persistent".to_owned(),
            })
            .expect("get seed:1 after re-enable");
        assert!(
            preserved.entry.is_some(),
            "rejected delete_checked must leave existing entry intact"
        );

        // 2. Closing the vault advances vault_epoch and invalidates prepared off-lock CacheAccessGuard.
        let prepared_before_close = {
            let core = bridge.lock_core().expect("lock core");
            core.prepare_plugin_cache_access(
                "bridge-cache-ext",
                PluginPermission::CacheWrite,
                Some(initial_epoch),
                "test_vault_close",
            )
            .expect("prepare cache access before close")
        };
        let close_guard = prepared_before_close.access_guard();
        let _ = bridge.close_vault().expect("close vault");

        assert!(
            matches!(
                prepared_before_close.runtime.put_checked(
                    &CacheWriteParams {
                        content_type: None,
                        data: b"stale-write",
                        key: "after:close",
                        max_entry_bytes: prepared_before_close.max_entry_bytes,
                        namespace: &prepared_before_close.namespace,
                        namespace_quota_bytes: prepared_before_close.quota_bytes,
                        scope: CacheScope::Persistent,
                        updated_at_ms: prepared_before_close.updated_at_ms,
                        vault_key: &prepared_before_close.vault_key,
                    },
                    &close_guard,
                ),
                Err(CoreError::StaleVaultEpoch)
            ),
            "put_checked must reject off-lock write after vault epoch change"
        );
        assert!(
            matches!(
                prepared_before_close.runtime.delete_checked(
                    &prepared_before_close.vault_key,
                    CacheScope::Persistent,
                    &prepared_before_close.namespace,
                    "seed:1",
                    &close_guard,
                ),
                Err(CoreError::StaleVaultEpoch)
            ),
            "delete_checked must reject off-lock delete after vault epoch change"
        );

        // 3. CoreBridge::cleanup_temp_cache_session removes LOCAL_TEMP/<session> while preserving persistent.
        let _ = bridge
            .open_vault(vault_path_str, false)
            .expect("reopen vault");
        let reopened_epoch = bridge
            .get_runtime_status()
            .expect("runtime status after reopen")
            .vault_epoch;
        let _ = bridge
            .plugin_cache_put(&PluginCachePutRequestDto {
                content_type: Some("application/octet-stream".to_owned()),
                data_base64: encode_base64(b"temp-session-bytes"),
                expected_vault_epoch: Some(reopened_epoch),
                key: "scratch:1".to_owned(),
                plugin_id: "bridge-cache-ext".to_owned(),
                scope: "temp".to_owned(),
            })
            .expect("write temp cache entry");
        let session_id = {
            let core = bridge.lock_core().expect("lock core for session id");
            core.cache_runtime().session_id().to_owned()
        };
        let session_dir = temp_root.join(&session_id);
        assert!(
            session_dir.is_dir(),
            "LOCAL_TEMP/<session> directory must exist after temp cache put"
        );

        bridge.cleanup_temp_cache_session();
        assert!(
            !session_dir.exists(),
            "CoreBridge::cleanup_temp_cache_session must remove LOCAL_TEMP/<session>"
        );
        let persistent_after_cleanup = bridge
            .plugin_cache_get(&PluginCacheGetRequestDto {
                key: "seed:1".to_owned(),
                plugin_id: "bridge-cache-ext".to_owned(),
                scope: "persistent".to_owned(),
            })
            .expect("read persistent entry after temp cleanup");
        assert!(
            persistent_after_cleanup.entry.is_some(),
            "persistent cache entry must survive cleanup_temp_cache_session"
        );

        let _ = bridge.close_vault();
        let _ = fs::remove_dir_all(&workspace);
    }
}
