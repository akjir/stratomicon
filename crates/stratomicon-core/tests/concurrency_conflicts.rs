// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic multi-actor and multi-thread concurrency conflict integration tests for
//! `stratomicon-core`.
//!
//! Verifies optimistic concurrency control (OCC) invariants across concurrent editor/MCP actors,
//! barrier-synchronized writer threads, mixed structured/raw/external mutations, and structural
//! move/delete contention without relying on timing-sensitive sleeps.

#![forbid(unsafe_code)]

use crate::common;

use std::collections::BTreeSet;
use std::error::Error;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Barrier, Mutex};
use std::thread;

use stratomicon_core::{
    ArgumentToken, BlockMember, BlockNode, CoreApi, CoreError, CreateEntityRequest, EntityDetail,
    EntityFilter, FieldNode, IndexHealthStatus, IndexRepairAction, MutationSource, OpenedVaultFile,
    Revision,
};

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

fn sample_document_request(relative_path: &str, blocks: Vec<BlockNode>) -> CreateEntityRequest {
    CreateEntityRequest {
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
    }
}

fn assert_revision_conflict<T: std::fmt::Debug>(
    result: Result<T, CoreError>,
    expected_target: &str,
    expected_rev: &str,
    current_rev: Option<&str>,
) {
    assert!(
        matches!(result, Err(CoreError::RevisionConflict { .. })),
        "expected CoreError::RevisionConflict, got {result:?}"
    );
    if let Err(CoreError::RevisionConflict {
        current_revision,
        expected_revision,
        target,
    }) = result
    {
        assert_eq!(target, expected_target, "conflict target must match");
        assert_eq!(
            expected_revision, expected_rev,
            "conflict expected_revision must match"
        );
        assert_eq!(
            current_revision.as_deref(),
            current_rev,
            "conflict current_revision must match"
        );
    }
}

fn collect_tmp_files(vault_root: &Path) -> Vec<PathBuf> {
    let mut pending = vec![vault_root.to_path_buf()];
    let mut found = Vec::new();
    while let Some(dir) = pending.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry_result in entries {
            let Ok(entry) = entry_result else {
                continue;
            };
            let path = entry.path();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_dir() {
                pending.push(path);
            } else if let Some(name) = entry.file_name().to_str() {
                let is_tmp_ext = Path::new(name)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("tmp"));
                if is_tmp_ext || name.contains(".tmp.") {
                    found.push(path);
                }
            }
        }
    }
    found
}

fn assert_no_orphaned_tmp_files(vault_root: &Path) {
    let leftover = collect_tmp_files(vault_root);
    assert!(
        leftover.is_empty(),
        "no orphaned .tmp files may remain in vault, found: {leftover:?}"
    );
}

fn assert_conflict_invariants_for_file(
    core: &CoreApi,
    vault_root: &Path,
    relative_path: &str,
    expected_bytes: Option<&[u8]>,
    expected_revision: Option<&str>,
    event_seq_before: u64,
) -> Result<(), Box<dyn Error>> {
    let absolute_path = vault_root.join(relative_path);
    match (expected_bytes, expected_revision) {
        (Some(bytes), Some(revision)) => {
            let on_disk = fs::read(&absolute_path)?;
            assert_eq!(
                on_disk.as_slice(),
                bytes,
                "rejected write must not alter disk bytes at {relative_path}"
            );
            assert_eq!(
                Revision::from_bytes(&on_disk).as_str(),
                revision,
                "on-disk SHA-256 revision must remain unchanged at {relative_path}"
            );
        }
        (None, None) => {
            assert!(
                !absolute_path.exists(),
                "rejected write must not resurrect deleted file {relative_path}"
            );
        }
        _ => {
            return Err(
                "expected_bytes and expected_revision must both be Some or both be None".into(),
            );
        }
    }

    let health = core.get_index_health()?;
    assert_eq!(
        health.status,
        IndexHealthStatus::Current,
        "index health must remain Current after rejected write"
    );
    assert!(!health.recovery_required);
    assert_eq!(health.dirty_paths, Vec::<String>::new());
    assert_eq!(health.dirty_prefixes, Vec::<String>::new());
    assert_no_orphaned_tmp_files(vault_root);
    assert_eq!(
        core.current_event_seq(),
        event_seq_before,
        "rejected write must not emit domain or file-change events"
    );
    Ok(())
}

fn assert_index_matches_entity_on_disk(
    core: &CoreApi,
    vault_root: &Path,
    entity_id: &str,
) -> Result<(), Box<dyn Error>> {
    let detail = core.get_entity(entity_id)?;
    let disk_bytes = fs::read(vault_root.join(&detail.relative_path))?;
    assert_eq!(
        Revision::from_bytes(&disk_bytes).as_str(),
        detail.revision,
        "entity detail revision must match on-disk SHA-256"
    );
    assert_eq!(
        String::from_utf8(disk_bytes)?,
        detail.raw_nom,
        "entity detail raw_nom must match disk contents"
    );
    let listed = core.list_entities(&EntityFilter::default())?;
    let summary = listed
        .iter()
        .find(|item| item.id == entity_id)
        .ok_or("entity must be present in SQLite index")?;
    assert_eq!(summary.relative_path, detail.relative_path);
    assert_eq!(summary.block_count, detail.file.entity.blocks.len());
    Ok(())
}

#[test]
fn editor_vs_mcp_multi_block_conflict_preserves_blocks_and_converges_after_reread() {
    let vault_dir = common::unique_temp_vault("conflict-editor-mcp-multiblock");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let created = core
        .create_entity(&sample_document_request(
            "notes/Collaborative.nom",
            vec![
                text_block("b1InIt", "Initial block one"),
                text_block("b2InIt", "Initial block two"),
            ],
        ))
        .expect("create collaborative document");
    let entity_id = created.file.entity.id.clone();

    // Actor A (editor) reads rev1.
    let editor_v1 = core.get_entity(&entity_id).expect("editor reads rev1");
    let rev1 = editor_v1.revision.clone();

    // Actor B (MCP) updates block 2 and appends blocks 3 and 4 -> rev2.
    let mcp_saved = core
        .with_mutation_source(MutationSource::Mcp, |api| {
            let mut mcp_file = editor_v1.file.clone();
            mcp_file.entity.blocks[1] = text_block("b2InIt", "Updated block two by MCP");
            mcp_file
                .entity
                .blocks
                .push(text_block("b3McP1", "MCP appended block three"));
            mcp_file
                .entity
                .blocks
                .push(text_block("b4McP2", "MCP appended block four"));
            api.save_entity(&mcp_file, &rev1)
        })
        .expect("MCP save against rev1 must succeed");
    let rev2 = mcp_saved.revision.clone();
    let disk_after_mcp = fs::read(vault_dir.join("notes/Collaborative.nom")).expect("read disk");
    let seq_after_mcp = core.current_event_seq();

    // Actor A (editor) tries to save stale rev1 edits -> rejected with RevisionConflict.
    let mut stale_editor_file = editor_v1.file.clone();
    stale_editor_file.entity.blocks[0] = text_block("b1InIt", "Editor stale update");
    stale_editor_file
        .entity
        .blocks
        .push(text_block("b5EdIt", "Editor local block five"));
    let conflict = core.with_mutation_source(MutationSource::Ui, |api| {
        api.save_entity(&stale_editor_file, &rev1)
    });
    assert_revision_conflict(conflict, "notes/Collaborative.nom", &rev1, Some(&rev2));
    assert_conflict_invariants_for_file(
        &core,
        &vault_dir,
        "notes/Collaborative.nom",
        Some(&disk_after_mcp),
        Some(&rev2),
        seq_after_mcp,
    )
    .expect("invariants must hold");
    assert_index_matches_entity_on_disk(&core, &vault_dir, &entity_id)
        .expect("index must match disk");

    // Zero lost blocks and zero spurious tombstones.
    let refreshed = core.get_entity(&entity_id).expect("reread after conflict");
    assert_eq!(refreshed.revision, rev2);
    assert_eq!(refreshed.file.entity.blocks.len(), 4);
    assert!(
        refreshed.file.deleted.is_empty(),
        "rejected stale save must never create block tombstones"
    );

    // Actor A merges its changes onto rev2 and saves cleanly -> rev3.
    let mut merged = refreshed.file.clone();
    merged.entity.blocks[0] = text_block("b1InIt", "Editor merged update");
    merged
        .entity
        .blocks
        .push(text_block("b5EdIt", "Editor local block five"));
    let final_saved = core
        .with_mutation_source(MutationSource::Ui, |api| api.save_entity(&merged, &rev2))
        .expect("merged save against rev2 must succeed");
    assert_ne!(final_saved.revision, rev2);
    assert_eq!(final_saved.file.entity.blocks.len(), 5);
    assert_eq!(final_saved.file.deleted, Vec::new());
    assert_index_matches_entity_on_disk(&core, &vault_dir, &entity_id)
        .expect("index must match disk");
    assert_no_orphaned_tmp_files(&vault_dir);

    for query in [
        "Editor merged update",
        "Updated block two by MCP",
        "MCP appended block three",
        "MCP appended block four",
        "Editor local block five",
    ] {
        let hits = core
            .list_entities(&EntityFilter {
                search_query: Some(query.to_owned()),
                ..EntityFilter::default()
            })
            .expect("search merged text");
        assert_eq!(hits.len(), 1, "merged text `{query}` must be searchable");
    }

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn barrier_synchronized_multi_thread_writers_elect_single_winner_and_converge() {
    const WORKER_COUNT: usize = 8;

    let vault_dir = common::unique_temp_vault("conflict-barrier-threads");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let created = core
        .create_entity(&sample_document_request(
            "notes/Contended.nom",
            vec![text_block("b0Base", "Seed block")],
        ))
        .expect("create contended document");
    let entity_id = created.file.entity.id.clone();
    let rev1 = created.revision.clone();
    let seq_before_race = core.current_event_seq();

    let shared_core = Arc::new(Mutex::new(core));
    let barrier = Arc::new(Barrier::new(WORKER_COUNT));
    let mut handles = Vec::with_capacity(WORKER_COUNT);

    for worker_index in 0..WORKER_COUNT {
        let core_ref = Arc::clone(&shared_core);
        let barrier_ref = Arc::clone(&barrier);
        let entity_id_clone = entity_id.clone();
        handles.push(thread::spawn(move || {
            let snapshot = {
                let guard = core_ref.lock().expect("lock core for read");
                guard
                    .get_entity(&entity_id_clone)
                    .expect("worker reads initial snapshot")
            };
            let mut candidate = snapshot.file;
            candidate.entity.blocks.push(text_block(
                &format!("b{worker_index}WrKr"),
                &format!("Worker {worker_index} payload"),
            ));

            // Synchronize all workers right before acquiring the write path.
            barrier_ref.wait();

            let outcome = {
                let mut guard = core_ref.lock().expect("lock core for write");
                let source = if worker_index % 2 == 0 {
                    MutationSource::Ui
                } else {
                    MutationSource::Mcp
                };
                guard.with_mutation_source(source, |api| {
                    api.save_entity(&candidate, &snapshot.revision)
                })
            };
            (worker_index, outcome)
        }));
    }

    let mut winners: Vec<(usize, EntityDetail)> = Vec::new();
    let mut losers: Vec<(usize, String, Option<String>)> = Vec::new();
    for handle in handles {
        let (worker_index, outcome) = handle.join().expect("worker thread must not panic");
        match outcome {
            Ok(detail) => winners.push((worker_index, detail)),
            Err(CoreError::RevisionConflict {
                current_revision,
                expected_revision,
                target,
            }) => {
                assert_eq!(target, "notes/Contended.nom");
                losers.push((worker_index, expected_revision, current_revision));
            }
            Err(other) => {
                assert!(
                    matches!(other, CoreError::RevisionConflict { .. }),
                    "unexpected worker error: {other:?}"
                );
            }
        }
    }

    assert_eq!(winners.len(), 1, "exactly one barrier worker must win");
    assert_eq!(
        losers.len(),
        WORKER_COUNT - 1,
        "all other barrier workers must receive RevisionConflict"
    );
    let winning_rev = winners[0].1.revision.clone();
    assert_ne!(winning_rev, rev1);
    for (_, expected_revision, current_revision) in &losers {
        assert_eq!(expected_revision, &rev1);
        assert_eq!(current_revision.as_deref(), Some(winning_rev.as_str()));
    }

    // Verify invariants immediately after the concurrent burst.
    {
        let guard = shared_core.lock().expect("lock core for post-race check");
        assert_eq!(
            guard.current_event_seq(),
            seq_before_race + 1,
            "only the single winning write may emit an EntityUpdated event"
        );
        assert_eq!(
            guard.get_index_health().expect("index health").status,
            IndexHealthStatus::Current
        );
        assert_index_matches_entity_on_disk(&guard, &vault_dir, &entity_id)
            .expect("index must match disk");
        assert_no_orphaned_tmp_files(&vault_dir);
    }

    // Losing workers re-read and sequentially append their blocks -> 100% convergence.
    for (loser_index, _, _) in losers {
        let mut guard = shared_core.lock().expect("lock core for retry");
        let latest = guard.get_entity(&entity_id).expect("reread latest");
        let mut next_file = latest.file.clone();
        next_file.entity.blocks.push(text_block(
            &format!("b{loser_index}WrKr"),
            &format!("Worker {loser_index} payload"),
        ));
        let committed = guard
            .save_entity(&next_file, &latest.revision)
            .expect("sequential retry with fresh revision must succeed");
        assert_ne!(committed.revision, latest.revision);
    }

    let guard = shared_core.lock().expect("lock core for final check");
    let final_detail = guard.get_entity(&entity_id).expect("read final entity");
    assert_eq!(
        final_detail.file.entity.blocks.len(),
        1 + WORKER_COUNT,
        "seed block plus all 8 worker blocks must be preserved"
    );
    assert_eq!(final_detail.file.deleted, Vec::new());
    let block_ids: BTreeSet<String> = final_detail
        .file
        .entity
        .blocks
        .iter()
        .map(|block| block.id.clone())
        .collect();
    assert!(block_ids.contains("b0Base"));
    for worker_index in 0..WORKER_COUNT {
        let expected_id = format!("b{worker_index}WrKr");
        assert!(block_ids.contains(&expected_id), "missing {expected_id}");
        let hits = guard
            .list_entities(&EntityFilter {
                search_query: Some(format!("Worker {worker_index} payload")),
                ..EntityFilter::default()
            })
            .expect("search worker payload");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, entity_id);
    }
    assert_index_matches_entity_on_disk(&guard, &vault_dir, &entity_id)
        .expect("index must match disk");
    assert_eq!(
        guard.get_index_health().expect("final health").status,
        IndexHealthStatus::Current
    );
    assert_no_orphaned_tmp_files(&vault_dir);

    drop(guard);
    drop(shared_core);
    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn mixed_mode_conflicts_across_structured_raw_nom_external_edit_and_external_delete() {
    let vault_dir = common::unique_temp_vault("conflict-mixed-mode");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let created = core
        .create_entity(&sample_document_request(
            "notes/Mixed.nom",
            vec![text_block("b1MxD1", "Version one")],
        ))
        .expect("create entity");
    let entity_id = created.file.entity.id.clone();
    let rev1 = created.revision.clone();

    // 1. Raw NOM save advances rev1 -> rev2; stale structured save with rev1 fails cleanly.
    let raw_v2 = created.raw_nom.replace("Version one", "Version two raw");
    let raw_saved = core
        .save_raw_nom(&entity_id, &raw_v2, &rev1)
        .expect("raw nom save with rev1 must succeed");
    let rev2 = raw_saved.revision.clone();
    let disk_v2 = fs::read(vault_dir.join("notes/Mixed.nom")).expect("read disk v2");
    let seq_after_v2 = core.current_event_seq();

    let mut stale_structured = created.file.clone();
    stale_structured.entity.blocks[0] = text_block("b1MxD1", "Stale structured overwrite");
    assert_revision_conflict(
        core.save_entity(&stale_structured, &rev1),
        "notes/Mixed.nom",
        &rev1,
        Some(&rev2),
    );
    assert_conflict_invariants_for_file(
        &core,
        &vault_dir,
        "notes/Mixed.nom",
        Some(&disk_v2),
        Some(&rev2),
        seq_after_v2,
    )
    .expect("invariants must hold");
    assert_index_matches_entity_on_disk(&core, &vault_dir, &entity_id)
        .expect("index must match disk");

    // 2. Structured save advances rev2 -> rev3; stale raw_nom and raw_nom_file with rev2 fail cleanly.
    let mut structured_v3 = raw_saved.file.clone();
    structured_v3
        .entity
        .blocks
        .push(text_block("b2MxD2", "Version three structured"));
    let saved_v3 = core
        .save_entity(&structured_v3, &rev2)
        .expect("structured save with rev2 must succeed");
    let rev3 = saved_v3.revision.clone();
    let disk_v3 = fs::read(vault_dir.join("notes/Mixed.nom")).expect("read disk v3");
    let seq_after_v3 = core.current_event_seq();

    assert_revision_conflict(
        core.save_raw_nom(&entity_id, &raw_v2, &rev2),
        "notes/Mixed.nom",
        &rev2,
        Some(&rev3),
    );
    assert_revision_conflict(
        core.save_raw_nom_file("notes/Mixed.nom", &raw_v2, &rev2),
        "notes/Mixed.nom",
        &rev2,
        Some(&rev3),
    );
    assert_conflict_invariants_for_file(
        &core,
        &vault_dir,
        "notes/Mixed.nom",
        Some(&disk_v3),
        Some(&rev3),
        seq_after_v3,
    )
    .expect("invariants must hold");

    // 3. External disk edit without reconciliation -> rev4 on disk; structured/raw saves with rev3 fail.
    let external_v4 = saved_v3
        .raw_nom
        .replace("Version three structured", "External disk edit v4");
    fs::write(vault_dir.join("notes/Mixed.nom"), &external_v4).expect("write external v4");
    let rev4 = Revision::from_bytes(external_v4.as_bytes()).into_string();
    let seq_before_ext_conflict = core.current_event_seq();

    assert_revision_conflict(
        core.save_entity(&saved_v3.file, &rev3),
        "notes/Mixed.nom",
        &rev3,
        Some(&rev4),
    );
    assert_revision_conflict(
        core.save_raw_nom(&entity_id, &saved_v3.raw_nom, &rev3),
        "notes/Mixed.nom",
        &rev3,
        Some(&rev4),
    );
    assert_revision_conflict(
        core.save_raw_nom_file("notes/Mixed.nom", &saved_v3.raw_nom, &rev3),
        "notes/Mixed.nom",
        &rev3,
        Some(&rev4),
    );
    assert_conflict_invariants_for_file(
        &core,
        &vault_dir,
        "notes/Mixed.nom",
        Some(external_v4.as_bytes()),
        Some(&rev4),
        seq_before_ext_conflict,
    )
    .expect("invariants must hold");

    // 4. External deletion of `.nom` file -> RevisionConflict with current_revision = None across all save modes.
    fs::remove_file(vault_dir.join("notes/Mixed.nom")).expect("externally delete nom");
    let seq_before_del_conflict = core.current_event_seq();

    assert_revision_conflict(
        core.save_entity(&saved_v3.file, &rev4),
        "notes/Mixed.nom",
        &rev4,
        None,
    );
    assert_revision_conflict(
        core.save_raw_nom(&entity_id, &external_v4, &rev4),
        "notes/Mixed.nom",
        &rev4,
        None,
    );
    assert_revision_conflict(
        core.save_raw_nom_file("notes/Mixed.nom", &external_v4, &rev4),
        "notes/Mixed.nom",
        &rev4,
        None,
    );
    assert_conflict_invariants_for_file(
        &core,
        &vault_dir,
        "notes/Mixed.nom",
        None,
        None,
        seq_before_del_conflict,
    )
    .expect("invariants must hold");

    // 5. External modification & deletion on raw text file preserve invariants.
    fs::write(vault_dir.join("plain.txt"), "alpha\n").expect("seed plain.txt");
    let txt_rev1 = match core
        .open_vault_file("plain.txt", None)
        .expect("open plain.txt")
    {
        OpenedVaultFile::RawText { revision, .. } => Some(revision),
        _ => None,
    }
    .expect("expected RawText");
    fs::write(vault_dir.join("plain.txt"), "beta external\n").expect("external plain edit");
    let txt_rev2 = Revision::from_bytes(b"beta external\n").into_string();
    let seq_before_txt = core.current_event_seq();

    assert_revision_conflict(
        core.save_raw_text_file("plain.txt", "stale overwrite\n", &txt_rev1),
        "plain.txt",
        &txt_rev1,
        Some(&txt_rev2),
    );
    assert_conflict_invariants_for_file(
        &core,
        &vault_dir,
        "plain.txt",
        Some(b"beta external\n"),
        Some(&txt_rev2),
        seq_before_txt,
    )
    .expect("invariants must hold");

    fs::remove_file(vault_dir.join("plain.txt")).expect("delete plain.txt externally");
    assert_revision_conflict(
        core.save_raw_text_file("plain.txt", "resurrect\n", &txt_rev2),
        "plain.txt",
        &txt_rev2,
        None,
    );
    assert_conflict_invariants_for_file(&core, &vault_dir, "plain.txt", None, None, seq_before_txt)
        .expect("invariants must hold");

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn structural_move_and_delete_under_contention_keep_disk_and_index_intact_until_reread() {
    let vault_dir = common::unique_temp_vault("conflict-structural-ops");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let target = core
        .create_entity(&sample_document_request(
            "docs/Target.nom",
            vec![text_block("b1TgT1", "Target body")],
        ))
        .expect("create target");
    let target_id = target.file.entity.id.clone();
    let rev1 = target.revision.clone();

    let referrer = core
        .create_entity(&sample_document_request(
            "docs/Referrer.nom",
            vec![text_block(
                "b1RfR1",
                &format!("Links to [[{target_id}|Target]]"),
            )],
        ))
        .expect("create referrer");
    let referrer_id = referrer.file.entity.id.clone();

    // Concurrent content save advances Target.nom rev1 -> rev2.
    let mut updated_target = target.file.clone();
    updated_target
        .entity
        .blocks
        .push(text_block("b2TgT2", "Concurrent addition"));
    let saved_v2 = core
        .save_entity(&updated_target, &rev1)
        .expect("concurrent update");
    let rev2 = saved_v2.revision.clone();
    let disk_v2 = fs::read(vault_dir.join("docs/Target.nom")).expect("read v2");
    let seq_after_v2 = core.current_event_seq();

    // Stale move_entity and delete_entity fail with RevisionConflict and keep disk/index/links intact.
    assert_revision_conflict(
        core.move_entity(&target_id, "archive/TargetMoved.nom", Some(&rev1)),
        "docs/Target.nom",
        &rev1,
        Some(&rev2),
    );
    assert!(!vault_dir.join("archive/TargetMoved.nom").exists());
    assert_conflict_invariants_for_file(
        &core,
        &vault_dir,
        "docs/Target.nom",
        Some(&disk_v2),
        Some(&rev2),
        seq_after_v2,
    )
    .expect("invariants must hold");

    assert_revision_conflict(
        core.delete_entity(&target_id, Some(&rev1)),
        "docs/Target.nom",
        &rev1,
        Some(&rev2),
    );
    assert_conflict_invariants_for_file(
        &core,
        &vault_dir,
        "docs/Target.nom",
        Some(&disk_v2),
        Some(&rev2),
        seq_after_v2,
    )
    .expect("invariants must hold");
    assert_index_matches_entity_on_disk(&core, &vault_dir, &target_id)
        .expect("index must match disk");
    assert_eq!(
        core.get_entity(&target_id)
            .expect("target intact")
            .backlinks
            .len(),
        1,
        "backlink from referrer must remain intact"
    );

    // Re-read current revision -> move succeeds, preserving entity ID and backlinks.
    let reread = core.get_entity(&target_id).expect("reread target");
    assert_eq!(reread.revision, rev2);
    let moved = core
        .move_entity(
            &target_id,
            "archive/TargetMoved.nom",
            Some(&reread.revision),
        )
        .expect("move with current revision must succeed");
    assert_eq!(moved.relative_path, "archive/TargetMoved.nom");
    assert!(!vault_dir.join("docs/Target.nom").exists());
    assert!(vault_dir.join("archive/TargetMoved.nom").is_file());
    assert_index_matches_entity_on_disk(&core, &vault_dir, &target_id)
        .expect("index must match disk");
    let outgoing = core
        .get_entity(&referrer_id)
        .expect("referrer readable")
        .outgoing_links;
    assert_eq!(outgoing.len(), 1);
    assert_eq!(
        outgoing[0].target_relative_path.as_deref(),
        Some("archive/TargetMoved.nom")
    );

    // Delete with current revision succeeds and cleans index cleanly.
    let _ = core
        .delete_entity(&target_id, Some(&moved.revision))
        .expect("delete with current revision must succeed");
    assert!(!vault_dir.join("archive/TargetMoved.nom").exists());
    assert!(matches!(
        core.get_entity(&target_id),
        Err(CoreError::EntityNotFound)
    ));
    assert_eq!(
        core.get_index_health().expect("health").status,
        IndexHealthStatus::Current
    );
    assert_no_orphaned_tmp_files(&vault_dir);

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn move_entity_refreshes_externally_edited_content_in_sqlite_and_rejects_entity_id_mismatch() {
    let vault_dir = common::unique_temp_vault("move-entity-refresh-and-id");
    let vault_str = vault_dir.to_str().expect("utf8 path").to_owned();
    let mut core = common::core_with_app_plugins();
    let _ = core.open_vault(&vault_str, false).expect("open vault");

    let created = core
        .create_entity(&sample_document_request(
            "notes/a.nom",
            vec![text_block("b1OrG1", "OriginalTokenV1")],
        ))
        .expect("create a.nom");
    let entity_id = created.file.entity.id.clone();

    // Externally overwrite notes/a.nom with updated content while preserving entity ID.
    let external_v2 = format!(
        "NOM 1.0.0\n\ndocument {entity_id} 2026-12-06T01:00:00Z {{\n    doc_spec 0.1.0\n\n    text b1OrG1 2026-12-06T01:00:00Z {{\n        body \"UpdatedTokenV2\"\n    }}\n}}\n"
    );
    fs::write(vault_dir.join("notes/a.nom"), &external_v2).expect("write external v2");

    let moved = core
        .move_entity(&entity_id, "notes/b.nom", None)
        .expect("move externally edited entity");
    assert!(moved.raw_nom.contains("UpdatedTokenV2"));
    assert_eq!(moved.relative_path, "notes/b.nom");

    // SQLite FTS5 must immediately reflect UpdatedTokenV2 and drop stale OriginalTokenV1.
    let v2_hits = core
        .list_entities(&EntityFilter {
            search_query: Some("UpdatedTokenV2".to_owned()),
            ..EntityFilter::default()
        })
        .expect("search UpdatedTokenV2");
    assert_eq!(
        v2_hits.len(),
        1,
        "SQLite must index updated content during move_entity"
    );
    assert_eq!(v2_hits[0].relative_path, "notes/b.nom");
    let v1_hits = core
        .list_entities(&EntityFilter {
            search_query: Some("OriginalTokenV1".to_owned()),
            ..EntityFilter::default()
        })
        .expect("search OriginalTokenV1");
    assert!(
        v1_hits.is_empty(),
        "stale pre-edit FTS tokens must be replaced on move_entity"
    );
    assert_eq!(
        core.get_index_health().expect("health").status,
        IndexHealthStatus::Current
    );
    assert_eq!(
        core.repair_index(false).expect("repair").action,
        IndexRepairAction::None
    );

    // Close and reopen vault -> UpdatedTokenV2 must remain searchable after incremental sync.
    let _ = core.close_vault();
    let _ = core.open_vault(&vault_str, false).expect("reopen vault");
    let after_reopen = core
        .list_entities(&EntityFilter {
            search_query: Some("UpdatedTokenV2".to_owned()),
            ..EntityFilter::default()
        })
        .expect("search after reopen");
    assert_eq!(after_reopen.len(), 1);
    assert_eq!(after_reopen[0].id, entity_id);

    // Externally replacing the file's entity ID must make move_entity fail with EntityIdMismatch.
    let hijacked_raw =
        "NOM 1.0.0\n\ndocument 9hIjAcK002 2026-12-06T02:00:00Z {\n    doc_spec 0.1.0\n}\n";
    fs::write(vault_dir.join("notes/b.nom"), hijacked_raw).expect("overwrite with foreign id");
    let mismatch = core.move_entity(&entity_id, "notes/c.nom", None);
    assert!(
        matches!(mismatch, Err(CoreError::EntityIdMismatch)),
        "move_entity must reject mismatched on-disk entity ID, got {mismatch:?}"
    );
    assert!(vault_dir.join("notes/b.nom").is_file());
    assert!(!vault_dir.join("notes/c.nom").exists());

    let _ = fs::remove_dir_all(&vault_dir);
}
