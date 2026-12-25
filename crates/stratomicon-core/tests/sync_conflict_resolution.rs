// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end Core integration tests for inspecting and resolving persistent synchronization
//! conflicts (`list_sync_conflicts`, `get_sync_conflict`, `resolve_sync_conflict`):
//! - All four resolution strategies (`KeepLocal`, `KeepRemote`, `ApplyManualMerge`, `KeepBoth`).
//! - Lossless >1 KiB conflict blob storage and cleanup across `.nom` and opaque binary files.
//! - Layer 1 syntax and Layer 2 `STRAT-RULESET` rejection leaving conflicts open and disk untouched.
//! - OCC stale-resolution guard (`CoreError::RevisionConflict`) against concurrent local edits.
//! - `MutationCoordinator` persistence, `EventBus` (`SyncConflictsChanged`), `SQLite` index health,
//!   and post-resolution multi-device convergence.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    use stratomicon_core::{
        ArgumentToken, BinaryAtomicHandler, BlockMember, BlockNode, BlockUpdatePatch, ConflictKind,
        CoreError, CoreEvent, CreateEntityRequest, DeviceConfig, FieldNode, IndexHealthStatus,
        NomUtcTimestamp, ResolveSyncConflictRequest, SyncBlockMergeChoice, SyncConflictBlockStatus,
        SyncConflictResolutionStrategy, SyncEngineConfig, SyncSimulator,
    };
    use stratomicon_plugin::ConflictResolutionPolicy;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn repo_core_plugins_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
    }

    struct TempTestDir {
        path: PathBuf,
    }

    impl TempTestDir {
        fn new(label: &str) -> Self {
            let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "stratomicon-sync-resolve-{label}-{}-{sequence}",
                process::id()
            ));
            if path.exists() {
                let _ = fs::remove_dir_all(&path);
            }
            Self { path }
        }

        fn path(&self) -> &Path {
            self.path.as_path()
        }
    }

    impl Drop for TempTestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn utc(raw: &str) -> NomUtcTimestamp {
        NomUtcTimestamp::parse_strict(raw).expect("valid NOM UTC timestamp")
    }

    fn quoted_field(name: &str, value: &str) -> FieldNode {
        FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::QuotedString(value.to_owned())],
            name: name.to_owned(),
            span: None,
        }
    }

    fn bare_field(name: &str, value: &str) -> FieldNode {
        FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord(value.to_owned())],
            name: name.to_owned(),
            span: None,
        }
    }

    fn text_block(id: &str, body: &str, modified: NomUtcTimestamp) -> BlockNode {
        BlockNode {
            children: vec![BlockMember::Field(quoted_field("body", body))],
            directive: "text".to_owned(),
            id: id.to_owned(),
            modified: Some(modified),
            span: None,
        }
    }

    fn document_create_request(relative_path: &str, blocks: Vec<BlockNode>) -> CreateEntityRequest {
        CreateEntityRequest {
            blocks,
            directive: "document".to_owned(),
            fields: vec![bare_field("doc_spec", "0.1.0")],
            relative_path: Some(relative_path.to_owned()),
            title: String::new(),
        }
    }

    fn body_patch(body: &str) -> BlockUpdatePatch {
        BlockUpdatePatch {
            children: None,
            directive: None,
            remove_fields: Vec::new(),
            set_fields: vec![quoted_field("body", body)],
        }
    }

    fn block_body_text(block: &BlockNode) -> Option<&str> {
        block.children.iter().find_map(|member| match member {
            BlockMember::Field(field) if field.name == "body" => match field.arguments.first() {
                Some(ArgumentToken::QuotedString(text) | ArgumentToken::BareWord(text)) => {
                    Some(text.as_str())
                }
                None => None,
            },
            _ => None,
        })
    }

    fn strict_two_device_simulator(label: &str) -> (TempTestDir, SyncSimulator) {
        let temp = TempTestDir::new(label);
        let mut simulator =
            SyncSimulator::new(temp.path(), utc("2026-06-10T10:00:00Z")).expect("simulator");
        let plugins_dir = repo_core_plugins_dir();
        let strict_config = SyncEngineConfig {
            escalate_concurrent_block_edits: true,
            ..SyncEngineConfig::default()
        };
        simulator
            .add_device(
                DeviceConfig::new("device-a")
                    .with_core_plugins_dir(&plugins_dir)
                    .with_sync_config(strict_config),
            )
            .expect("add device-a");
        simulator
            .add_device(
                DeviceConfig::new("device-b")
                    .with_core_plugins_dir(&plugins_dir)
                    .with_sync_config(strict_config),
            )
            .expect("add device-b");
        (temp, simulator)
    }

    fn assert_healthy_index(simulator: &SyncSimulator, device_id: &str) {
        let integrity = simulator.verify_device_integrity(device_id);
        assert!(
            integrity.is_ok(),
            "integrity failed for {device_id}: {integrity:?}"
        );
        let health = simulator
            .device(device_id)
            .expect("device exists")
            .core()
            .get_index_health()
            .expect("index health");
        assert_eq!(health.status, IndexHealthStatus::Current);
    }

    #[test]
    fn list_get_and_keep_local_clears_conflict_emits_event_and_converges() {
        let (_temp, mut simulator) = strict_two_device_simulator("keep-local");
        let created = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/Plan.nom",
                vec![text_block(
                    "b001",
                    "Baseline paragraph",
                    utc("2026-06-10T10:00:00Z"),
                )],
            ))
            .expect("create entity");
        let entity_id = created.file.entity.id.clone();

        let _ = simulator.sync_device("device-a").expect("push base");
        let _ = simulator.sync_device("device-b").expect("pull base");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_id, "b001", body_patch("Remote Device A edit"))
            .expect("edit A");
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .update_block(&entity_id, "b001", body_patch("Local Device B edit"))
            .expect("edit B");

        let _ = simulator.sync_device("device-a").expect("push A");
        let cycle = simulator.sync_device("device-b").expect("escalate on B");
        assert_eq!(cycle.conflicts.len(), 1);
        assert_eq!(cycle.conflicts[0].kind, ConflictKind::BlockContentConflict);

        let listed = simulator
            .device("device-b")
            .expect("device-b")
            .list_sync_conflicts()
            .expect("list conflicts");
        assert_eq!(listed.len(), 1);
        let conflict_id = listed[0].conflict_id.clone();

        let detail = simulator
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&conflict_id)
            .expect("get conflict detail");
        assert!(detail.is_nom);
        assert!(detail.current_local_exists);
        assert!(!detail.local_changed_since_detection);
        assert!(detail
            .local
            .text
            .as_deref()
            .expect("local text")
            .contains("Local Device B edit"));
        assert!(detail
            .remote
            .text
            .as_deref()
            .expect("remote text")
            .contains("Remote Device A edit"));
        assert!(detail
            .base
            .text
            .as_deref()
            .expect("base text")
            .contains("Baseline paragraph"));
        assert_eq!(detail.block_diffs.len(), 1);
        assert_eq!(detail.block_diffs[0].block_id, "b001");
        assert_eq!(
            detail.block_diffs[0].status,
            SyncConflictBlockStatus::ModifiedBoth
        );
        assert!(detail
            .allowed_strategies
            .contains(&SyncConflictResolutionStrategy::KeepLocal));
        assert!(detail
            .allowed_strategies
            .contains(&SyncConflictResolutionStrategy::KeepRemote));
        assert!(detail
            .allowed_strategies
            .contains(&SyncConflictResolutionStrategy::ApplyManualMerge));
        assert!(detail
            .allowed_strategies
            .contains(&SyncConflictResolutionStrategy::KeepBoth));

        let saw_conflicts_changed = Arc::new(AtomicBool::new(false));
        let saw_flag = Arc::clone(&saw_conflicts_changed);
        let sub_id = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .subscribe_events(Arc::new(move |envelope| {
                if matches!(
                    envelope.event,
                    CoreEvent::SyncConflictsChanged {
                        unresolved_count: 0,
                        ..
                    }
                ) {
                    saw_flag.store(true, Ordering::SeqCst);
                }
            }))
            .expect("subscribe events");

        let outcome = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict_id.clone(),
                expected_revision: detail.current_local_revision.clone(),
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve keep_local");
        assert_eq!(outcome.remaining_conflict_count, 0);
        assert_eq!(outcome.strategy, SyncConflictResolutionStrategy::KeepLocal);
        assert_eq!(outcome.index_status, IndexHealthStatus::Current);
        assert!(outcome.revision.is_some());
        assert_eq!(
            simulator
                .device("device-b")
                .expect("device-b")
                .list_sync_conflicts()
                .expect("empty list"),
            Vec::new()
        );

        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .unsubscribe_events(sub_id);
        assert!(
            saw_conflicts_changed.load(Ordering::SeqCst),
            "resolving a sync conflict must emit CoreEvent::SyncConflictsChanged"
        );

        // Next sync pushes Device B's authoritative resolution to remote and Device A converges cleanly.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let push_b = simulator.sync_device("device-b").expect("push resolved B");
        assert!(!push_b.has_unresolved_conflicts());
        let pull_a = simulator.sync_device("device-a").expect("pull resolved A");
        assert!(!pull_a.has_unresolved_conflicts());

        let converged_a = simulator
            .device("device-a")
            .expect("device-a")
            .get_entity(&entity_id)
            .expect("entity on A");
        assert_eq!(
            block_body_text(&converged_a.file.entity.blocks[0]),
            Some("Local Device B edit")
        );
        assert_healthy_index(&simulator, "device-a");
        assert_healthy_index(&simulator, "device-b");
    }

    #[test]
    fn keep_remote_resolves_large_nom_path_edit_delete_and_rollback_losslessly() {
        let (_temp, mut simulator) = strict_two_device_simulator("keep-remote");
        let large_remote_body = format!("Remote payload: {}", "R".repeat(1600));

        // 1. Large >1 KiB BlockContentConflict resolved via KeepRemote.
        let created = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Large.nom",
                vec![text_block(
                    "b001",
                    "Small base",
                    utc("2026-06-10T10:00:00Z"),
                )],
            ))
            .expect("create large doc");
        let entity_id = created.file.entity.id.clone();
        let _ = simulator.sync_device("device-a").expect("push base");
        let _ = simulator.sync_device("device-b").expect("pull base");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_id, "b001", body_patch(&large_remote_body))
            .expect("edit large on A");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .update_block(&entity_id, "b001", body_patch("Short local edit"))
            .expect("edit on B");
        let _ = simulator.sync_device("device-a").expect("push large A");
        let large_cycle = simulator.sync_device("device-b").expect("conflict on B");
        assert_eq!(large_cycle.conflicts.len(), 1);
        let large_conflict_id = large_cycle.conflicts[0].conflict_id.clone();
        let large_detail = simulator
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&large_conflict_id)
            .expect("detail");
        assert!(!large_detail.remote.truncated);
        assert!(large_detail
            .remote
            .text
            .as_deref()
            .expect("remote full text")
            .contains(&large_remote_body));

        let resolved_large = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: large_conflict_id,
                expected_revision: large_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepRemote,
            })
            .expect("keep_remote large");
        assert_eq!(resolved_large.remaining_conflict_count, 0);
        let reloaded_b = simulator
            .device("device-b")
            .expect("device-b")
            .get_entity(&entity_id)
            .expect("reloaded entity");
        assert_eq!(
            block_body_text(&reloaded_b.file.entity.blocks[0]),
            Some(large_remote_body.as_str()),
            "KeepRemote must restore the complete >1 KiB remote payload without truncation"
        );
        assert_healthy_index(&simulator, "device-b");

        // 2. PathConflict resolved via KeepRemote moves entity to remote path with zero duplicate IDs.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_id, "RenamedRemote.nom")
            .expect("move on A");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_id, "RenamedLocal.nom")
            .expect("move on B");
        let _ = simulator.sync_device("device-a").expect("push rename A");
        let path_cycle = simulator
            .sync_device("device-b")
            .expect("path conflict on B");
        let path_conflict = path_cycle
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::PathConflict)
            .expect("PathConflict persisted");
        let path_detail = simulator
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&path_conflict.conflict_id)
            .expect("path detail");
        let resolved_path = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: path_conflict.conflict_id.clone(),
                expected_revision: path_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepRemote,
            })
            .expect("resolve path keep_remote");
        assert_eq!(resolved_path.relative_path, "RenamedRemote.nom");
        assert!(!simulator
            .device("device-b")
            .expect("device-b")
            .vault_dir()
            .join("RenamedLocal.nom")
            .exists());
        assert!(simulator
            .device("device-b")
            .expect("device-b")
            .vault_dir()
            .join("RenamedRemote.nom")
            .exists());
        assert_healthy_index(&simulator, "device-b");

        // 3. FileEditDeleteConflict (edited locally, deleted remotely) resolved via KeepRemote deletes locally.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .delete_entity(&entity_id)
            .expect("delete on A");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .update_block(
                &entity_id,
                "b001",
                body_patch("Edited before noticing delete"),
            )
            .expect("edit on B");
        let _ = simulator.sync_device("device-a").expect("push delete A");
        let del_cycle = simulator
            .sync_device("device-b")
            .expect("edit-delete conflict");
        let del_conflict = del_cycle
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::FileEditDeleteConflict)
            .expect("FileEditDeleteConflict persisted");
        let del_detail = simulator
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&del_conflict.conflict_id)
            .expect("del detail");
        assert!(!del_detail.remote.exists);
        let resolved_del = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: del_conflict.conflict_id.clone(),
                expected_revision: del_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepRemote,
            })
            .expect("confirm remote deletion");
        assert_eq!(resolved_del.revision, None);
        assert!(!simulator
            .device("device-b")
            .expect("device-b")
            .vault_dir()
            .join("RenamedRemote.nom")
            .exists());
        assert_healthy_index(&simulator, "device-b");
    }

    #[test]
    fn manual_merge_rejects_invalid_layer1_and_layer2_and_applies_valid_block_and_raw_merges() {
        let (_temp, mut simulator) = strict_two_device_simulator("manual-merge");
        let created = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Merge.nom",
                vec![
                    text_block("b001", "Block one base", utc("2026-06-10T10:00:00Z")),
                    text_block("b002", "Block two base", utc("2026-06-10T10:00:00Z")),
                ],
            ))
            .expect("create merge doc");
        let entity_id = created.file.entity.id.clone();
        let _ = simulator.sync_device("device-a").expect("push base");
        let _ = simulator.sync_device("device-b").expect("pull base");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_id, "b001", body_patch("Remote B1"))
            .expect("edit b001 A");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_id, "b002", body_patch("Remote B2"))
            .expect("edit b002 A");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .update_block(&entity_id, "b001", body_patch("Local B1"))
            .expect("edit b001 B");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .update_block(&entity_id, "b002", body_patch("Local B2"))
            .expect("edit b002 B");

        let _ = simulator.sync_device("device-a").expect("push A");
        let cycle = simulator.sync_device("device-b").expect("conflict on B");
        assert_eq!(cycle.conflicts.len(), 1);
        let conflict_id = cycle.conflicts[0].conflict_id.clone();

        let disk_before = simulator
            .device("device-b")
            .expect("device-b")
            .read_vault_file_bytes("Merge.nom")
            .expect("bytes before");
        let detail = simulator
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&conflict_id)
            .expect("detail");

        // 1. Invalid Layer 1 NOM syntax must fail without touching disk or closing conflict.
        let invalid_layer1 = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict_id.clone(),
                expected_revision: detail.current_local_revision.clone(),
                merged_content: Some("NOT VALID NOM {{{".to_owned()),
                strategy: SyncConflictResolutionStrategy::ApplyManualMerge,
            });
        assert!(
            matches!(invalid_layer1, Err(CoreError::NomBase(_))),
            "expected CoreError::NomBase for broken syntax, got {invalid_layer1:?}"
        );
        assert_eq!(
            simulator
                .device("device-b")
                .expect("device-b")
                .read_vault_file_bytes("Merge.nom")
                .expect("bytes unchanged"),
            disk_before
        );
        assert_eq!(
            simulator
                .device("device-b")
                .expect("device-b")
                .list_sync_conflicts()
                .expect("still open")
                .len(),
            1
        );

        // 2. Valid Layer 1 NOM violating STRAT-DOC Layer 2 ruleset (`heading` level 9) must fail with SchemaValidationFailed.
        let invalid_layer2_nom = format!(
            "NOM 1.0.0\n\ndocument {entity_id} 2026-06-10T10:05:00Z {{\n    doc_spec 0.1.0\n\n    heading b001 2026-06-10T10:05:00Z {{\n        level 9\n        text \"Out of range heading\"\n    }}\n}}\n"
        );
        let invalid_layer2 = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict_id.clone(),
                expected_revision: detail.current_local_revision.clone(),
                merged_content: Some(invalid_layer2_nom),
                strategy: SyncConflictResolutionStrategy::ApplyManualMerge,
            });
        assert!(
            matches!(
                invalid_layer2,
                Err(CoreError::SchemaValidationFailed { .. })
            ),
            "expected SchemaValidationFailed for Layer 2 violation, got {invalid_layer2:?}"
        );
        assert_eq!(
            simulator
                .device("device-b")
                .expect("device-b")
                .read_vault_file_bytes("Merge.nom")
                .expect("bytes unchanged"),
            disk_before
        );
        assert_eq!(
            simulator
                .device("device-b")
                .expect("device-b")
                .list_sync_conflicts()
                .expect("still open")
                .len(),
            1
        );

        // 3. Per-block manual merge choosing Local for b001 and Remote for b002 succeeds cleanly.
        let mut block_resolutions = BTreeMap::new();
        block_resolutions.insert("b001".to_owned(), SyncBlockMergeChoice::Local);
        block_resolutions.insert("b002".to_owned(), SyncBlockMergeChoice::Remote);
        let merged = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: Some(block_resolutions),
                conflict_id,
                expected_revision: detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::ApplyManualMerge,
            })
            .expect("block merge succeeds");
        assert_eq!(merged.remaining_conflict_count, 0);

        let entity_after = simulator
            .device("device-b")
            .expect("device-b")
            .get_entity(&entity_id)
            .expect("entity after block merge");
        assert_eq!(
            block_body_text(
                entity_after
                    .file
                    .entity
                    .blocks
                    .iter()
                    .find(|block| block.id == "b001")
                    .expect("b001")
            ),
            Some("Local B1")
        );
        assert_eq!(
            block_body_text(
                entity_after
                    .file
                    .entity
                    .blocks
                    .iter()
                    .find(|block| block.id == "b002")
                    .expect("b002")
            ),
            Some("Remote B2")
        );
        assert_healthy_index(&simulator, "device-b");

        // 4. Raw `merged_content` manual merge on a second conflict persists exact merged content.
        let _ = simulator.sync_device("device-b").expect("push merged B");
        let _ = simulator.sync_device("device-a").expect("pull merged A");
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_id, "b001", body_patch("Round 2 A"))
            .expect("r2 A");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .update_block(&entity_id, "b001", body_patch("Round 2 B"))
            .expect("r2 B");
        let _ = simulator.sync_device("device-a").expect("push r2 A");
        let round2 = simulator.sync_device("device-b").expect("r2 conflict");
        let r2_id = round2.conflicts[0].conflict_id.clone();
        let r2_detail = simulator
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&r2_id)
            .expect("r2 detail");

        let custom_merged = format!(
            "NOM 1.0.0\n\ndocument {entity_id} 2026-06-10T10:10:00Z {{\n    doc_spec 0.1.0\n\n    text b001 2026-06-10T10:10:00Z {{\n        body \"Combined A and B\"\n    }}\n}}\n"
        );
        let r2_res = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: r2_id,
                expected_revision: r2_detail.current_local_revision,
                merged_content: Some(custom_merged),
                strategy: SyncConflictResolutionStrategy::ApplyManualMerge,
            })
            .expect("raw manual merge");
        assert_eq!(r2_res.remaining_conflict_count, 0);
        let final_entity = simulator
            .device("device-b")
            .expect("device-b")
            .get_entity(&entity_id)
            .expect("final entity");
        assert_eq!(
            block_body_text(&final_entity.file.entity.blocks[0]),
            Some("Combined A and B")
        );
        assert_healthy_index(&simulator, "device-b");
    }

    #[test]
    fn keep_both_preserves_opaque_binary_and_allocates_unique_entity_id_for_nom_copy() {
        let (_temp, mut simulator) = strict_two_device_simulator("keep-both");

        // 1. Opaque binary file (>2 KiB) BinaryConflict -> KeepBoth preserves both losslessly.
        simulator
            .device_mut("device-b")
            .expect("device-b")
            .sync_engine_mut()
            .register_extension_handler(
                "bin",
                Arc::new(BinaryAtomicHandler::new(
                    ConflictResolutionPolicy::DelegatePlugin,
                )),
            );
        let base_bin = vec![0x89, 0x50, 0x4E, 0x47, 0x00, 0x01, 0x02, 0x03];
        let mut remote_bin = vec![0x89, 0x50, 0x4E, 0x47, 0xAA, 0xBB];
        remote_bin.extend(std::iter::repeat_n(0xFE, 2200));
        let mut local_bin = vec![0x89, 0x50, 0x4E, 0x47, 0x11, 0x22];
        local_bin.extend(std::iter::repeat_n(0x33, 2100));

        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .write_raw_vault_file_and_reconcile("Assets/Chart.bin", &base_bin)
            .expect("write base bin");
        let _ = simulator.sync_device("device-a").expect("push base bin");
        let _ = simulator.sync_device("device-b").expect("pull base bin");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .write_raw_vault_file_and_reconcile("Assets/Chart.bin", &remote_bin)
            .expect("write remote bin");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .write_raw_vault_file_and_reconcile("Assets/Chart.bin", &local_bin)
            .expect("write local bin");
        let _ = simulator.sync_device("device-a").expect("push remote bin");
        let bin_cycle = simulator.sync_device("device-b").expect("binary conflict");
        let bin_conflict = bin_cycle
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::BinaryConflict)
            .expect("BinaryConflict");
        let bin_detail = simulator
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&bin_conflict.conflict_id)
            .expect("bin detail");
        assert!(bin_detail.local.is_binary);
        assert!(bin_detail.remote.is_binary);
        assert!(!bin_detail
            .allowed_strategies
            .contains(&SyncConflictResolutionStrategy::ApplyManualMerge));
        assert!(bin_detail
            .allowed_strategies
            .contains(&SyncConflictResolutionStrategy::KeepBoth));

        let bin_resolved = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: bin_conflict.conflict_id.clone(),
                expected_revision: bin_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepBoth,
            })
            .expect("keep_both binary");
        let copy_path = bin_resolved
            .conflict_copy_path
            .as_deref()
            .expect("conflict copy path");
        assert!(copy_path.starts_with("Assets/Chart.conflict-"));
        assert!(Path::new(copy_path)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("bin")));
        assert_eq!(
            simulator
                .device("device-b")
                .expect("device-b")
                .read_vault_file_bytes("Assets/Chart.bin")
                .expect("local bin kept"),
            local_bin
        );
        assert_eq!(
            simulator
                .device("device-b")
                .expect("device-b")
                .read_vault_file_bytes(copy_path)
                .expect("remote bin copy lossless"),
            remote_bin
        );

        // 2. `.nom` conflict -> KeepBoth allocates a fresh unique entity ID for the copy.
        let doc = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Dual.nom",
                vec![text_block("b001", "Original", utc("2026-06-10T10:02:00Z"))],
            ))
            .expect("create dual");
        let original_id = doc.file.entity.id.clone();
        let _ = simulator.sync_device("device-a").expect("push dual");
        let _ = simulator.sync_device("device-b").expect("pull dual");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&original_id, "b001", body_patch("Remote dual copy"))
            .expect("edit dual A");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .update_block(&original_id, "b001", body_patch("Local dual original"))
            .expect("edit dual B");
        let _ = simulator.sync_device("device-a").expect("push dual A");
        let nom_cycle = simulator.sync_device("device-b").expect("dual conflict");
        let nom_conflict = nom_cycle
            .conflicts
            .iter()
            .find(|report| report.relative_path == "Dual.nom")
            .expect("Dual.nom conflict");
        let nom_detail = simulator
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&nom_conflict.conflict_id)
            .expect("dual detail");

        let nom_resolved = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: nom_conflict.conflict_id.clone(),
                expected_revision: nom_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepBoth,
            })
            .expect("keep_both nom");
        let nom_copy_path = nom_resolved
            .conflict_copy_path
            .as_deref()
            .expect("nom conflict copy path");
        let entities = simulator
            .device("device-b")
            .expect("device-b")
            .list_entities()
            .expect("list entities");
        let copy_summary = entities
            .iter()
            .find(|entry| entry.relative_path == nom_copy_path)
            .expect("conflict copy indexed");
        assert_ne!(
            copy_summary.id, original_id,
            "KeepBoth .nom copy must receive a fresh unique entity ID to prevent DuplicateEntityId"
        );
        let copy_entity = simulator
            .device("device-b")
            .expect("device-b")
            .get_entity(&copy_summary.id)
            .expect("load copy entity");
        assert_eq!(
            block_body_text(&copy_entity.file.entity.blocks[0]),
            Some("Remote dual copy")
        );
        assert_healthy_index(&simulator, "device-b");
    }

    #[test]
    fn resolve_sync_conflict_enforces_occ_guard_against_concurrent_local_edits() {
        let (_temp, mut simulator) = strict_two_device_simulator("occ-guard");
        let created = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Guarded.nom",
                vec![text_block("b001", "Base", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create guarded");
        let entity_id = created.file.entity.id.clone();
        let _ = simulator.sync_device("device-a").expect("push base");
        let _ = simulator.sync_device("device-b").expect("pull base");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_id, "b001", body_patch("Remote update"))
            .expect("edit A");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .update_block(&entity_id, "b001", body_patch("Initial local edit"))
            .expect("edit B");
        let _ = simulator.sync_device("device-a").expect("push A");
        let cycle = simulator.sync_device("device-b").expect("conflict on B");
        let conflict_id = cycle.conflicts[0].conflict_id.clone();

        let initial_detail = simulator
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&conflict_id)
            .expect("initial detail");
        let stale_revision = initial_detail
            .current_local_revision
            .clone()
            .expect("local revision");

        // Concurrent local edit happens after inspecting the conflict.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let concurrent = simulator
            .device_mut("device-b")
            .expect("device-b")
            .update_block(
                &entity_id,
                "b001",
                body_patch("Concurrent unsaved-race edit"),
            )
            .expect("concurrent edit");
        let live_revision = concurrent.revision;
        assert_ne!(stale_revision, live_revision);

        // Resolving with the stale revision must fail with RevisionConflict and keep local edit intact.
        let rejected = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict_id.clone(),
                expected_revision: Some(stale_revision.clone()),
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepRemote,
            });
        assert!(
            matches!(rejected, Err(CoreError::RevisionConflict { .. })),
            "expected CoreError::RevisionConflict, got {rejected:?}"
        );
        if let Err(CoreError::RevisionConflict {
            expected_revision,
            current_revision,
            ..
        }) = rejected
        {
            assert_eq!(expected_revision, stale_revision);
            assert_eq!(current_revision.as_deref(), Some(live_revision.as_str()));
        }

        // Conflict remains open and concurrent local edit was NOT overwritten.
        assert_eq!(
            simulator
                .device("device-b")
                .expect("device-b")
                .list_sync_conflicts()
                .expect("still open")
                .len(),
            1
        );
        let preserved = simulator
            .device("device-b")
            .expect("device-b")
            .get_entity(&entity_id)
            .expect("preserved");
        assert_eq!(
            block_body_text(&preserved.file.entity.blocks[0]),
            Some("Concurrent unsaved-race edit")
        );

        // Refreshing conflict detail reports `local_changed_since_detection == true` and updated revision.
        let refreshed_detail = simulator
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&conflict_id)
            .expect("refreshed detail");
        assert!(refreshed_detail.local_changed_since_detection);
        assert_eq!(
            refreshed_detail.current_local_revision.as_deref(),
            Some(live_revision.as_str())
        );

        let resolved = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id,
                expected_revision: Some(live_revision),
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepRemote,
            })
            .expect("retry with live revision succeeds");
        assert_eq!(resolved.remaining_conflict_count, 0);
        assert_healthy_index(&simulator, "device-b");
    }

    #[test]
    fn deletion_conflict_and_sync_generation_rollback_resolve_deterministically() {
        let (_temp, mut simulator) = strict_two_device_simulator("del-and-rollback");

        // 1. DeletionConflict: Device A deletes `b002` while Device B edits `b002` concurrently.
        let created = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Journal.nom",
                vec![
                    text_block("b001", "Header note", utc("2026-06-10T10:00:00Z")),
                    text_block("b002", "Draft to delete", utc("2026-06-10T10:00:00Z")),
                ],
            ))
            .expect("create journal");
        let entity_id = created.file.entity.id.clone();
        let _ = simulator.sync_device("device-a").expect("push v1");
        let _ = simulator.sync_device("device-b").expect("pull v1");
        let backup_v1 = simulator.capture_remote_snapshot().expect("capture backup");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .delete_block(&entity_id, "b002")
            .expect("delete b002 on A");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .update_block(&entity_id, "b002", body_patch("Edited before deletion"))
            .expect("edit b002 on B");
        let _ = simulator.sync_device("device-a").expect("push delete A");
        let del_cycle = simulator
            .sync_device("device-b")
            .expect("deletion conflict");
        let del_conflict = del_cycle
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::DeletionConflict)
            .expect("DeletionConflict persisted");
        let del_detail = simulator
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&del_conflict.conflict_id)
            .expect("del detail");
        assert!(del_detail
            .block_diffs
            .iter()
            .any(|diff| diff.block_id == "b002"
                && diff.status == SyncConflictBlockStatus::EditedLocallyDeletedRemotely));

        let mut choices = BTreeMap::new();
        choices.insert("b002".to_owned(), SyncBlockMergeChoice::Delete);
        let del_resolved = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: Some(choices),
                conflict_id: del_conflict.conflict_id.clone(),
                expected_revision: del_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::ApplyManualMerge,
            })
            .expect("delete block choice succeeds");
        assert_eq!(del_resolved.remaining_conflict_count, 0);
        let after_del = simulator
            .device("device-b")
            .expect("device-b")
            .get_entity(&entity_id)
            .expect("after del");
        assert!(
            after_del
                .file
                .entity
                .blocks
                .iter()
                .all(|block| block.id != "b002"),
            "b002 must be removed after Delete choice"
        );
        assert!(
            after_del
                .file
                .deleted
                .iter()
                .any(|tombstone| tombstone.block_id == "b002"),
            "tombstone for b002 must be recorded"
        );

        // 2. SyncGenerationRollback: advance remote beyond v1, then restore outdated backup_v1.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .update_block(&entity_id, "b001", body_patch("Newer local v2"))
            .expect("update b001 v2");
        let _ = simulator.sync_device("device-b").expect("push v2");
        simulator
            .restore_remote_snapshot(&backup_v1)
            .expect("restore outdated backup");

        let rollback_cycle = simulator.sync_device("device-b").expect("detect rollback");
        let rollback_conflict = rollback_cycle
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::SyncGenerationRollback)
            .expect("SyncGenerationRollback persisted");
        let rollback_detail = simulator
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&rollback_conflict.conflict_id)
            .expect("rollback detail");
        assert!(rollback_detail
            .allowed_strategies
            .contains(&SyncConflictResolutionStrategy::KeepLocal));
        assert!(rollback_detail
            .allowed_strategies
            .contains(&SyncConflictResolutionStrategy::KeepRemote));

        let rollback_resolved = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: rollback_conflict.conflict_id.clone(),
                expected_revision: rollback_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve rollback via KeepLocal");
        assert_eq!(rollback_resolved.remaining_conflict_count, 0);
        let preserved = simulator
            .device("device-b")
            .expect("device-b")
            .get_entity(&entity_id)
            .expect("preserved local v2");
        assert_eq!(
            block_body_text(&preserved.file.entity.blocks[0]),
            Some("Newer local v2")
        );
        assert_healthy_index(&simulator, "device-b");
    }
}
