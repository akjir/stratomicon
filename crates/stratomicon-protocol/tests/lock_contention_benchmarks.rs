// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Concurrent MCP + UI load tests exercising [`CoreBridge`] lock telemetry under real
//! multi-threaded reader/writer contention.
//!
//! - Fast CI profile (`concurrent_bridge_contention_1k_vault_reports_lock_telemetry`) runs by default.
//! - Heavy 10k profiles (`#[ignore]`) run in release mode via:
//!   `cargo test --release -p stratomicon-protocol --test lock_contention_benchmarks -- --ignored --nocapture`

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;
    use std::fs;
    use std::num::NonZeroUsize;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Barrier};
    use std::thread;
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    use stratomicon_core::{MutationSource, RuntimeMode};
    use stratomicon_protocol::{
        CoreBridge, EntityFilterDto, LockTelemetrySnapshotDto, NomArgTokenDto, NomBlockDto,
        NomBlockMemberDto, NomFieldDto, VaultFileFilterDto,
    };

    const BASE62_ALPHABET: &[u8; 62] =
        b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    const FOLDER_COUNT: usize = 50;

    static TEST_VAULT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_VAULT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-protocol-bench-{label}-{}-{nanos}-{sequence}",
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

    fn deterministic_entity_id(index: usize) -> String {
        let mut value = (index as u64)
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        let mut chars = [b'0'; 10];
        for slot in &mut chars {
            let remainder = usize::try_from(value % 62).unwrap_or(0);
            *slot = BASE62_ALPHABET[remainder];
            value /= 62;
        }
        String::from_utf8(chars.to_vec()).unwrap_or_else(|_| "0000000000".to_owned())
    }

    fn generate_vault(vault_dir: &Path, doc_count: usize) -> Vec<String> {
        fs::create_dir_all(vault_dir).expect("create temp vault dir");
        for folder_index in 0..FOLDER_COUNT {
            fs::create_dir_all(vault_dir.join(format!("folder_{folder_index:02}")))
                .expect("create folder");
        }
        let ids: Vec<String> = (0..doc_count).map(deterministic_entity_id).collect();
        let worker_count = thread::available_parallelism()
            .map_or(4, NonZeroUsize::get)
            .clamp(1, 8)
            .min(doc_count.max(1));
        let chunk_size = doc_count.div_ceil(worker_count);
        thread::scope(|scope| {
            for worker_index in 0..worker_count {
                let start = worker_index * chunk_size;
                let end = (start + chunk_size).min(doc_count);
                if start >= end {
                    continue;
                }
                let ids_ref = &ids;
                scope.spawn(move || {
                    let mut content = String::with_capacity(512);
                    for index in start..end {
                        let entity_id = &ids_ref[index];
                        let linked_id = &ids_ref[(index + 1) % doc_count];
                        let folder_index = index % FOLDER_COUNT;
                        let bucket = index % 20;
                        let file_path = vault_dir
                            .join(format!("folder_{folder_index:02}"))
                            .join(format!("Doc {index:06}.nom"));
                        content.clear();
                        let _ = writeln!(content, "NOM 1.0.0\n");
                        let _ = writeln!(content, "document {entity_id} 2026-12-23T00:00:00Z {{");
                        let _ = writeln!(content, "    doc_spec 0.1.0");
                        let _ = writeln!(content, "    tags \"bench\" \"bucket-{bucket:02}\"");
                        let _ = writeln!(content, "    text tX01 2026-12-23T00:00:00Z {{");
                        let _ = writeln!(
                            content,
                            "        body \"Contention needle-{bucket:02} doc {index} linking [[{linked_id}]].\""
                        );
                        let _ = writeln!(content, "    }}");
                        let _ = writeln!(content, "}}");
                        fs::write(&file_path, content.as_bytes()).expect("write .nom file");
                    }
                });
            }
        });
        ids
    }

    fn print_telemetry_report(label: &str, wall_ms: f64, snapshot: &LockTelemetrySnapshotDto) {
        println!(
        "[LOCK_BENCH] profile={label} wall_ms={wall_ms:.2} total_ops={} read_ops={} (parallel={} writer_locked={}) write_ops={}",
        snapshot.overall.count,
        snapshot.reads.count,
        snapshot.parallel_reads.count,
        snapshot.writer_locked_reads.count,
        snapshot.writes.count
    );
        println!(
        "  overall: wait(p50={:.3}ms p95={:.3}ms p99={:.3}ms max={:.3}ms >5ms={:.1}% >20ms={:.1}%) hold(p50={:.3}ms p95={:.3}ms p99={:.3}ms max={:.3}ms)",
        snapshot.overall.p50_wait_ms,
        snapshot.overall.p95_wait_ms,
        snapshot.overall.p99_wait_ms,
        snapshot.overall.max_wait_ms,
        snapshot.overall.wait_over_5ms_ratio * 100.0,
        snapshot.overall.wait_over_20ms_ratio * 100.0,
        snapshot.overall.p50_hold_ms,
        snapshot.overall.p95_hold_ms,
        snapshot.overall.p99_hold_ms,
        snapshot.overall.max_hold_ms,
    );
        println!(
        "  reads:   wait(p50={:.3}ms p95={:.3}ms p99={:.3}ms max={:.3}ms >5ms={:.1}% >20ms={:.1}%) hold(p50={:.3}ms p95={:.3}ms p99={:.3}ms max={:.3}ms)",
        snapshot.reads.p50_wait_ms,
        snapshot.reads.p95_wait_ms,
        snapshot.reads.p99_wait_ms,
        snapshot.reads.max_wait_ms,
        snapshot.reads.wait_over_5ms_ratio * 100.0,
        snapshot.reads.wait_over_20ms_ratio * 100.0,
        snapshot.reads.p50_hold_ms,
        snapshot.reads.p95_hold_ms,
        snapshot.reads.p99_hold_ms,
        snapshot.reads.max_hold_ms,
    );
        println!(
        "  writes:  wait(p50={:.3}ms p95={:.3}ms p99={:.3}ms max={:.3}ms >5ms={:.1}% >20ms={:.1}%) hold(p50={:.3}ms p95={:.3}ms p99={:.3}ms max={:.3}ms)",
        snapshot.writes.p50_wait_ms,
        snapshot.writes.p95_wait_ms,
        snapshot.writes.p99_wait_ms,
        snapshot.writes.max_wait_ms,
        snapshot.writes.wait_over_5ms_ratio * 100.0,
        snapshot.writes.wait_over_20ms_ratio * 100.0,
        snapshot.writes.p50_hold_ms,
        snapshot.writes.p95_hold_ms,
        snapshot.writes.p99_hold_ms,
        snapshot.writes.max_hold_ms,
    );
        for op in snapshot.operations.iter().take(10) {
            println!(
            "  op={:<26} kind={:<13} count={:<5} total_hold_ms={:>8.2} p95_hold_ms={:>7.3} max_hold_ms={:>8.3} p95_wait_ms={:>7.3} max_wait_ms={:>8.3}",
            op.operation,
            op.access_kind,
            op.stats.count,
            op.stats.total_hold_ms,
            op.stats.p95_hold_ms,
            op.stats.max_hold_ms,
            op.stats.p95_wait_ms,
            op.stats.max_wait_ms,
        );
        }
    }

    fn run_contention_profile(
        label: &str,
        doc_count: usize,
        reader_threads: usize,
        reader_iterations: usize,
        writer_threads: usize,
        writer_iterations: usize,
        trigger_rebuild: bool,
    ) -> LockTelemetrySnapshotDto {
        let vault_dir = unique_temp_vault(label);
        let ids = Arc::new(generate_vault(&vault_dir, doc_count));

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        bridge
            .configure_core_plugins_dir(&core_plugins_dir())
            .expect("configure core plugins");
        bridge
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open_vault must succeed");

        // Reset setup telemetry so the report reflects strictly the concurrent workload.
        let _ = bridge.reset_lock_telemetry();

        let total_workers = reader_threads + writer_threads + usize::from(trigger_rebuild);
        let barrier = Arc::new(Barrier::new(total_workers));
        let mut handles = Vec::with_capacity(total_workers);

        let start = Instant::now();

        for reader_idx in 0..reader_threads {
            let reader_bridge = bridge.with_source(MutationSource::Mcp);
            let reader_ids = Arc::clone(&ids);
            let reader_barrier = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                reader_barrier.wait();
                for step in 0..reader_iterations {
                    match (step + reader_idx) % 4 {
                        0 => {
                            let page = reader_bridge
                                .list_entities_page(EntityFilterDto {
                                    limit: Some(50),
                                    offset: Some((step * 50) % doc_count),
                                    ..EntityFilterDto::default()
                                })
                                .expect("concurrent list_entities_page");
                            assert_eq!(page.total_count, doc_count);
                        }
                        1 => {
                            let bucket = (step + reader_idx) % 20;
                            let page = reader_bridge
                                .list_entities_page(EntityFilterDto {
                                    limit: Some(50),
                                    offset: Some(0),
                                    search_query: Some(format!("needle-{bucket:02}")),
                                    ..EntityFilterDto::default()
                                })
                                .expect("concurrent FTS search");
                            assert!(page.total_count >= 1);
                        }
                        2 => {
                            let id = &reader_ids[(step * 17 + reader_idx) % doc_count];
                            let detail =
                                reader_bridge.get_entity(id).expect("concurrent get_entity");
                            assert_eq!(detail.file.entity.id, *id);
                        }
                        _ => {
                            let folder =
                                format!("folder_{:02}", (step + reader_idx) % FOLDER_COUNT);
                            let page = reader_bridge
                                .list_vault_files_page(VaultFileFilterDto {
                                    cursor: None,
                                    folder_prefix: Some(folder),
                                    limit: Some(50),
                                    offset: Some(0),
                                    recursive: Some(false),
                                })
                                .expect("concurrent list_vault_files_page");
                            assert!(page.total_count >= 1);
                        }
                    }
                }
            }));
        }

        for writer_idx in 0..writer_threads {
            let source = if writer_idx % 2 == 0 {
                MutationSource::Ui
            } else {
                MutationSource::Mcp
            };
            let writer_bridge = bridge.with_source(source);
            let target_id = ids[doc_count - 1 - writer_idx].clone();
            let writer_barrier = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                writer_barrier.wait();
                let mut detail = writer_bridge
                    .get_entity(&target_id)
                    .expect("writer initial get_entity");
                for step in 0..writer_iterations {
                    let mut edited = detail.file.clone();
                    if let Some(first_block) = edited.entity.blocks.first_mut() {
                        *first_block = NomBlockDto {
                            attributes: std::collections::BTreeMap::new(),
                            children: vec![NomBlockMemberDto::Field(NomFieldDto {
                                arguments: vec![NomArgTokenDto::Quoted(format!(
                                    "Concurrent write #{step} by writer {writer_idx} needle-01."
                                ))],
                                name: "body".into(),
                            })],
                            directive: "text".into(),
                            id: "tX01".into(),
                            modified: None,
                        };
                    }
                    detail = writer_bridge
                        .save_entity(edited, &detail.revision)
                        .expect("concurrent save_entity");
                }
            }));
        }

        if trigger_rebuild {
            let rebuild_bridge = bridge.with_source(MutationSource::Ui);
            let rebuild_barrier = Arc::clone(&barrier);
            handles.push(thread::spawn(move || {
                rebuild_barrier.wait();
                let stats = rebuild_bridge
                    .rebuild_index()
                    .expect("concurrent rebuild_index");
                assert_eq!(stats.entity_count, doc_count);
            }));
        }

        for handle in handles {
            handle.join().expect("worker thread must not panic");
        }
        let wall_ms = start.elapsed().as_secs_f64() * 1000.0;
        let snapshot = bridge.lock_telemetry_snapshot();
        print_telemetry_report(label, wall_ms, &snapshot);

        let _ = fs::remove_dir_all(&vault_dir);
        snapshot
    }

    #[test]
    fn concurrent_bridge_contention_1k_vault_reports_lock_telemetry() {
        let snapshot = run_contention_profile("ci-1k-contention", 1_000, 4, 20, 2, 10, false);
        assert!(snapshot.reads.count >= 80);
        assert_eq!(snapshot.parallel_reads.count, snapshot.reads.count);
        assert_eq!(snapshot.writer_locked_reads.count, 0);
        assert!(snapshot.writes.count >= 20);
        assert_eq!(
            snapshot.overall.count,
            snapshot.reads.count + snapshot.writes.count
        );
        assert!(snapshot.overall.sample_count <= snapshot.window_capacity);
    }

    #[test]
    #[ignore = "Heavy contention benchmark: run with `cargo test --release -p stratomicon-protocol --test lock_contention_benchmarks -- --ignored --nocapture`"]
    fn concurrent_bridge_contention_10k_vault_mcp_and_ui() {
        let snapshot = run_contention_profile("10k-mcp-ui-contention", 10_000, 4, 80, 2, 30, false);
        assert!(snapshot.reads.count >= 320);
        assert!(snapshot.writes.count >= 60);
    }

    #[test]
    #[ignore = "Heavy contention benchmark: run with `cargo test --release -p stratomicon-protocol --test lock_contention_benchmarks -- --ignored --nocapture`"]
    fn concurrent_bridge_contention_10k_with_index_rebuild() {
        let snapshot =
            run_contention_profile("10k-mcp-ui-with-rebuild", 10_000, 4, 80, 2, 20, true);
        assert!(snapshot.reads.count >= 320);
        assert!(snapshot.writes.count >= 40);
    }
}
