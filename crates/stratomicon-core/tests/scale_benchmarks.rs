// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic vault scale and load-test benchmarks for `stratomicon-core`.
//!
//! - Fast CI smoke profile (`scale_ci_1k_documents_open_paginate_search_save`) runs by default.
//! - Heavy scale profiles (10k, 50k, 100k documents, 3,000-block single document, 5,000
//!   attachments) are marked `#[ignore]` to keep regular CI fast.
//!
//! Run scale profiles in release mode via:
//! `cargo test --release -p stratomicon-core --test scale_benchmarks -- --ignored --nocapture`

#![forbid(unsafe_code)]

mod common;

#[cfg(test)]
mod tests {
    use std::fmt::Write as _;
    use std::fs;
    use std::num::NonZeroUsize;
    use std::path::Path;
    use std::thread;
    use std::time::Instant;

    use stratomicon_core::{
        ArgumentToken, BlockMember, BlockNode, EntityFilter, FieldNode, VaultFileFilter,
    };

    use super::common;

    const BASE62_ALPHABET: &[u8; 62] =
        b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    const FOLDER_COUNT: usize = 50;
    const PAGE_LIMIT: usize = 50;

    /// Encodes a deterministic 10-character Base62 `<entity_id>` from a numeric seed.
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

    /// Encodes a deterministic 4-character Base62 `<block_id>` from a numeric seed.
    fn deterministic_block_id(index: usize) -> String {
        let mut value = (index as u64).wrapping_add(100_000);
        let mut chars = [b'a'; 4];
        for slot in &mut chars {
            let remainder = usize::try_from(value % 62).unwrap_or(0);
            *slot = BASE62_ALPHABET[remainder];
            value /= 62;
        }
        String::from_utf8(chars.to_vec()).unwrap_or_else(|_| "b000".to_owned())
    }

    /// Reads current process resident memory (`VmRSS`) in MiB on Linux (`None` on other platforms).
    fn current_rss_mib() -> Option<f64> {
        let status = fs::read_to_string("/proc/self/status").ok()?;
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("VmRSS:") {
                let kib_str = rest.split_whitespace().next()?;
                let kib = kib_str.parse::<u32>().ok()?;
                return Some(f64::from(kib) / 1024.0);
            }
        }
        None
    }

    /// Converts a `Duration` into milliseconds without lossy integer casts.
    fn duration_ms(elapsed: std::time::Duration) -> f64 {
        elapsed.as_secs_f64() * 1000.0
    }

    /// Generates `doc_count` valid `NOM 1.0.0` `STRAT-DOC 0.1.0` files distributed across folders.
    fn generate_deterministic_vault(vault_dir: &Path, doc_count: usize) -> Vec<String> {
        fs::create_dir_all(vault_dir).expect("create temp vault dir");
        for folder_index in 0..FOLDER_COUNT {
            let folder = vault_dir.join(format!("folder_{folder_index:02}"));
            fs::create_dir_all(&folder).expect("create vault subfolder");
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
                        let _ = writeln!(content, "    heading hD01 2026-12-23T00:00:00Z {{");
                        let _ = writeln!(content, "        level 2");
                        let _ = writeln!(content, "        text \"Section {index} overview\"");
                        let _ = writeln!(content, "    }}");
                        let _ = writeln!(content, "    text tX01 2026-12-23T00:00:00Z {{");
                        let _ = writeln!(
                            content,
                            "        body \"Deterministic telemetry-needle-{bucket:02} record {index} referencing [[{linked_id}]] in vault benchmark.\""
                        );
                        let _ = writeln!(content, "    }}");
                        let _ = writeln!(content, "}}");

                        fs::write(&file_path, content.as_bytes())
                            .expect("write generated .nom file");
                    }
                });
            }
        });
        ids
    }

    /// Runs the end-to-end scale profile for `doc_count` documents and prints structured metrics.
    fn run_vault_scale_profile(doc_count: usize, label: &str) {
        let temp_vault = common::unique_temp_vault(label);
        let vault_str = temp_vault.to_str().expect("utf8 path").to_owned();

        let generate_start = Instant::now();
        let entity_ids = generate_deterministic_vault(&temp_vault, doc_count);
        let generate_ms = duration_ms(generate_start.elapsed());

        let mut core = common::core_with_app_plugins();
        let open_start = Instant::now();
        let snapshot = core
            .open_vault(&vault_str, false)
            .expect("open_vault must index generated scale vault");
        let open_cold_ms = duration_ms(open_start.elapsed());
        assert_eq!(snapshot.stats.entity_count, doc_count);
        let rss_after_open_mib = current_rss_mib();

        // Warm reopen against existing SQLite index.
        let _ = core.close_vault();
        let warm_start = Instant::now();
        let warm_snapshot = core
            .open_vault(&vault_str, false)
            .expect("warm open_vault must succeed");
        let open_warm_ms = duration_ms(warm_start.elapsed());
        assert_eq!(warm_snapshot.stats.entity_count, doc_count);

        // Paginated list_entities (first page and deep mid-vault page).
        let page1_start = Instant::now();
        let page1 = core
            .list_entities_page(&EntityFilter {
                limit: Some(PAGE_LIMIT),
                offset: Some(0),
                ..EntityFilter::default()
            })
            .expect("list_entities_page page 1");
        let page1_ms = duration_ms(page1_start.elapsed());
        assert_eq!(page1.total_count, doc_count);
        assert_eq!(page1.items.len(), PAGE_LIMIT.min(doc_count));
        assert_eq!(page1.has_more, doc_count > PAGE_LIMIT);

        let mid_offset = doc_count / 2;
        let deep_start = Instant::now();
        let deep_page = core
            .list_entities_page(&EntityFilter {
                limit: Some(PAGE_LIMIT),
                offset: Some(mid_offset),
                ..EntityFilter::default()
            })
            .expect("list_entities_page deep page");
        let deep_page_ms = duration_ms(deep_start.elapsed());
        assert_eq!(deep_page.total_count, doc_count);
        assert_eq!(
            deep_page.items.len(),
            PAGE_LIMIT.min(doc_count - mid_offset)
        );

        // Unpaginated list_entities baseline.
        let full_list_start = Instant::now();
        let full_list = core
            .list_entities(&EntityFilter::default())
            .expect("list_entities baseline");
        let full_list_ms = duration_ms(full_list_start.elapsed());
        assert_ne!(full_list, Vec::new());

        // Scoped non-recursive list_vault_files_page vs full list_vault_files.
        let files_page_start = Instant::now();
        let files_page = core
            .list_vault_files_page(&VaultFileFilter {
                cursor: None,
                folder_prefix: Some("folder_00".into()),
                limit: Some(PAGE_LIMIT),
                offset: Some(0),
                recursive: Some(false),
            })
            .expect("list_vault_files_page folder_00");
        let files_page_ms = duration_ms(files_page_start.elapsed());
        assert!(files_page.total_count >= 1);

        let files_full_start = Instant::now();
        let files_full = core.list_vault_files().expect("list_vault_files full");
        let files_full_ms = duration_ms(files_full_start.elapsed());
        assert_eq!(files_full.len(), doc_count);

        // FTS5 search query paginated.
        let search_start = Instant::now();
        let search_page = core
            .list_entities_page(&EntityFilter {
                limit: Some(PAGE_LIMIT),
                offset: Some(0),
                search_query: Some("telemetry-needle-07".into()),
                ..EntityFilter::default()
            })
            .expect("FTS search page");
        let search_ms = duration_ms(search_start.elapsed());
        assert_eq!(search_page.total_count, doc_count / 20);
        assert_eq!(search_page.items.len(), PAGE_LIMIT.min(doc_count / 20));

        // Single get_entity and save_entity latency.
        let target_id = &entity_ids[doc_count / 3];
        let read_entity_start = Instant::now();
        let detail = core.get_entity(target_id).expect("get_entity");
        let read_entity_ms = duration_ms(read_entity_start.elapsed());

        let mut updated = detail.file.clone();
        updated.entity.blocks.push(BlockNode {
            attributes: std::collections::BTreeMap::new(),
            children: vec![BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::QuotedString(
                    "Scale benchmark appended mutation payload.".into(),
                )],
                name: "body".into(),
                span: None,
            })],
            directive: "text".into(),
            id: "bMk1".into(),
            modified: None,
            span: None,
        });
        let save_start = Instant::now();
        let saved = core
            .save_entity(&updated, &detail.revision)
            .expect("save_entity");
        let save_ms = duration_ms(save_start.elapsed());
        assert_ne!(saved.revision, detail.revision);

        let rss_final_mib = current_rss_mib();
        println!(
        "[SCALE_BENCH] profile={label} docs={doc_count} gen_ms={generate_ms:.2} open_cold_ms={open_cold_ms:.2} open_warm_ms={open_warm_ms:.2} page1_ms={page1_ms:.2} page_mid_ms={deep_page_ms:.2} list_default_ms={full_list_ms:.2} files_folder_page_ms={files_page_ms:.2} files_full_ms={files_full_ms:.2} search_fts_ms={search_ms:.2} get_entity_ms={read_entity_ms:.2} save_entity_ms={save_ms:.2} rss_open_mib={} rss_final_mib={}",
        rss_after_open_mib.map_or_else(|| "n/a".to_owned(), |value| format!("{value:.1}")),
        rss_final_mib.map_or_else(|| "n/a".to_owned(), |value| format!("{value:.1}")),
    );

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[test]
    fn scale_ci_1k_documents_open_paginate_search_save() {
        run_vault_scale_profile(1_000, "ci-1k");
    }

    #[test]
    #[ignore = "Heavy scale benchmark: run with `cargo test --release -p stratomicon-core --test scale_benchmarks -- --ignored --nocapture`"]
    fn scale_10k_documents() {
        run_vault_scale_profile(10_000, "scale-10k");
    }

    #[test]
    #[ignore = "Heavy scale benchmark: run with `cargo test --release -p stratomicon-core --test scale_benchmarks -- --ignored --nocapture`"]
    fn scale_50k_documents() {
        run_vault_scale_profile(50_000, "scale-50k");
    }

    #[test]
    #[ignore = "Heavy scale benchmark: run with `cargo test --release -p stratomicon-core --test scale_benchmarks -- --ignored --nocapture`"]
    fn scale_100k_documents() {
        run_vault_scale_profile(100_000, "scale-100k");
    }

    #[test]
    #[ignore = "Heavy scale benchmark: run with `cargo test --release -p stratomicon-core --test scale_benchmarks -- --ignored --nocapture`"]
    fn scale_large_single_document_3000_blocks() {
        let temp_vault = common::unique_temp_vault("large-single-doc");
        fs::create_dir_all(&temp_vault).expect("create temp vault dir");

        // 1,000 top-level section blocks x (1 top-level + 2 nested item sub-blocks) = 3,000 blocks
        // using an unmatched custom entity directive (`record`) to stay within NOM Base 1.0.0 bounds
        // (MAX_STMTS_PER_BLOCK = 2,048, MAX_BLOCKS_PER_FILE = 4,096) without hitting STRAT-DOC's
        // 512-block `document` ruleset cap.
        let entity_id = deterministic_entity_id(42);
        let mut source = String::with_capacity(512 * 1024);
        let _ = writeln!(source, "NOM 1.0.0\n");
        let _ = writeln!(source, "record {entity_id} 2026-12-23T00:00:00Z {{");
        let _ = writeln!(source, "    tags \"large-doc\"");

        let mut block_seq = 0usize;
        for group in 0..1_000usize {
            let section_id = deterministic_block_id(block_seq);
            block_seq += 1;
            let item_a = deterministic_block_id(block_seq);
            block_seq += 1;
            let item_b = deterministic_block_id(block_seq);
            block_seq += 1;
            let _ = writeln!(source, "    section {section_id} 2026-12-23T00:00:00Z {{");
            let _ = writeln!(source, "        heading \"Section {group}\"");
            let _ = writeln!(source, "        item {item_a} {{");
            let _ = writeln!(
                source,
                "            body \"Large record section {group} entry A payload.\""
            );
            let _ = writeln!(source, "        }}");
            let _ = writeln!(source, "        item {item_b} {{");
            let _ = writeln!(
                source,
                "            body \"Large record section {group} entry B payload.\""
            );
            let _ = writeln!(source, "        }}");
            let _ = writeln!(source, "    }}");
        }
        let _ = writeln!(source, "}}");

        let raw_bytes = source.len();
        fs::write(temp_vault.join("Large Document.nom"), source.as_bytes())
            .expect("write large document");

        let mut core = common::core_with_app_plugins();
        let open_start = Instant::now();
        let snapshot = core
            .open_vault(temp_vault.to_str().expect("utf8 path"), false)
            .expect("open large single-doc vault");
        let open_ms = duration_ms(open_start.elapsed());
        assert_eq!(snapshot.stats.entity_count, 1);
        assert_eq!(snapshot.stats.block_count, 3_000);

        let get_start = Instant::now();
        let detail = core.get_entity(&entity_id).expect("get large entity");
        let get_ms = duration_ms(get_start.elapsed());
        assert!(!detail.validation.has_errors());
        assert_eq!(detail.file.entity.blocks.len(), 1_000);

        let mut edited = detail.file.clone();
        edited.entity.blocks.push(BlockNode {
            attributes: std::collections::BTreeMap::new(),
            children: vec![BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::QuotedString(
                    "Appended text block in 3000-block entity.".into(),
                )],
                name: "body".into(),
                span: None,
            })],
            directive: "text".into(),
            id: "tNd1".into(),
            modified: None,
            span: None,
        });
        let save_start = Instant::now();
        let saved = core
            .save_entity(&edited, &detail.revision)
            .expect("save large entity");
        let save_ms = duration_ms(save_start.elapsed());
        assert_eq!(saved.stats.block_count, 3_001);

        println!(
            "[SCALE_BENCH] profile=large-single-doc blocks=3000 raw_bytes={raw_bytes} open_ms={open_ms:.2} get_entity_ms={get_ms:.2} save_entity_ms={save_ms:.2} rss_mib={}",
            current_rss_mib().map_or_else(|| "n/a".to_owned(), |value| format!("{value:.1}")),
        );

        let _ = fs::remove_dir_all(&temp_vault);
    }

    #[test]
    #[ignore = "Heavy scale benchmark: run with `cargo test --release -p stratomicon-core --test scale_benchmarks -- --ignored --nocapture`"]
    fn scale_many_attachments_5000_files() {
        let temp_vault = common::unique_temp_vault("many-attachments");
        let _ids = generate_deterministic_vault(&temp_vault, 500);

        let attach_start = Instant::now();
        for index in 0..5_000usize {
            let folder = temp_vault.join(format!("attachments_{:02}", index % 25));
            if index < 25 {
                fs::create_dir_all(&folder).expect("create attachment folder");
            }
            let path = folder.join(format!("asset_{index:05}.txt"));
            fs::write(&path, format!("Attachment payload #{index}\n")).expect("write attachment");
        }
        let attach_gen_ms = duration_ms(attach_start.elapsed());

        let mut core = common::core_with_app_plugins();
        let open_start = Instant::now();
        let snapshot = core
            .open_vault(temp_vault.to_str().expect("utf8 path"), false)
            .expect("open attachment-heavy vault");
        let open_ms = duration_ms(open_start.elapsed());
        assert_eq!(snapshot.stats.entity_count, 500);
        assert_eq!(snapshot.files.len(), 5_500);

        let files_full_start = Instant::now();
        let full = core.list_vault_files().expect("list_vault_files full");
        let files_full_ms = duration_ms(files_full_start.elapsed());
        assert_eq!(full.len(), 5_500);

        let files_folder_start = Instant::now();
        let folder_page = core
            .list_vault_files_page(&VaultFileFilter {
                cursor: None,
                folder_prefix: Some("attachments_00".into()),
                limit: Some(PAGE_LIMIT),
                offset: Some(0),
                recursive: Some(false),
            })
            .expect("list_vault_files_page attachments_00");
        let files_folder_ms = duration_ms(files_folder_start.elapsed());
        assert_eq!(folder_page.total_count, 200);
        assert_eq!(folder_page.items.len(), PAGE_LIMIT);
        assert!(folder_page.has_more);

        println!(
        "[SCALE_BENCH] profile=many-attachments docs=500 attachments=5000 attach_gen_ms={attach_gen_ms:.2} open_ms={open_ms:.2} files_full_ms={files_full_ms:.2} files_folder_page_ms={files_folder_ms:.2} rss_mib={}",
        current_rss_mib().map_or_else(|| "n/a".to_owned(), |value| format!("{value:.1}")),
    );

        let _ = fs::remove_dir_all(&temp_vault);
    }
}
