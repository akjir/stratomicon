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

    use rusqlite::Connection;
    use stratomicon_core::{
        ArgumentToken, BinaryAtomicHandler, BlockMember, BlockNode, BlockUpdatePatch,
        ConfigureWebDavSyncRequest, ConflictKind, CoreError, CoreEvent, CreateEntityRequest,
        DeviceConfig, FieldNode, IndexHealthStatus, NomUtcTimestamp, PutCondition, RemoteError,
        RemoteEtag, RemoteObject, RemoteObjectMeta, ResolveSyncConflictRequest, Revision,
        SimulatedRemote, SyncBlockMergeChoice, SyncConflictBlockStatus,
        SyncConflictResolutionStrategy, SyncEngine, SyncEngineConfig, SyncError, SyncRemote,
        SyncSimulator, WebDavSyncMode,
    };
    use stratomicon_plugin::ConflictResolutionPolicy;

    const NON_DOC_CORE_PLUGINS: [&str; 9] = [
        "app-gallery",
        "app-graph",
        "app-infobox",
        "app-log",
        "app-media",
        "app-pdf",
        "app-screenshot",
        "app-sync",
        "app-table",
    ];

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
            attributes: BTreeMap::new(),
            children: vec![BlockMember::Field(quoted_field("body", body))],
            directive: "text".to_owned(),
            id: id.to_owned(),
            modified: Some(modified),
            span: None,
        }
    }

    fn document_create_request(relative_path: &str, blocks: Vec<BlockNode>) -> CreateEntityRequest {
        CreateEntityRequest {
            attributes: BTreeMap::new(),
            blocks,
            directive: "document".to_owned(),
            fields: vec![bare_field("doc_spec", "0.1.0")],
            relative_path: Some(relative_path.to_owned()),
            title: String::new(),
        }
    }

    fn body_patch(body: &str) -> BlockUpdatePatch {
        BlockUpdatePatch {
            attributes: None,
            remove_attributes: Vec::new(),
            set_attributes: BTreeMap::new(),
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
                    .with_excluded_core_plugins(NON_DOC_CORE_PLUGINS)
                    .with_sync_config(strict_config),
            )
            .expect("add device-a");
        simulator
            .add_device(
                DeviceConfig::new("device-b")
                    .with_core_plugins_dir(&plugins_dir)
                    .with_excluded_core_plugins(NON_DOC_CORE_PLUGINS)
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

    #[test]
    fn keep_both_conflict_copy_prevents_duplicate_entity_id_when_index_degraded_or_dirty() {
        // Trigger A: IndexHealthStatus::Degraded must fail closed instead of writing duplicate ID.
        let (_temp_degraded, mut sim_degraded) = strict_two_device_simulator("keepboth-degraded");
        let created = sim_degraded
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/Plan.nom",
                vec![text_block("b001", "Original", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create Plan.nom");
        let original_id = created.file.entity.id.clone();
        let _ = sim_degraded.sync_device("device-a").expect("push base");
        let _ = sim_degraded.sync_device("device-b").expect("pull base");

        let _ = sim_degraded.advance_all_clocks(Duration::from_mins(1));
        let _ = sim_degraded
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&original_id, "b001", body_patch("Remote edit"))
            .expect("edit A");
        let _ = sim_degraded
            .device_mut("device-b")
            .expect("device-b")
            .update_block(&original_id, "b001", body_patch("Local edit"))
            .expect("edit B");
        let _ = sim_degraded.sync_device("device-a").expect("push A");
        let cycle = sim_degraded.sync_device("device-b").expect("conflict on B");
        let conflict = cycle
            .conflicts
            .iter()
            .find(|report| report.relative_path == "Notes/Plan.nom")
            .expect("Plan.nom conflict");
        let detail = sim_degraded
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&conflict.conflict_id)
            .expect("detail");

        let device_b_vault = sim_degraded
            .device("device-b")
            .expect("device-b")
            .vault_dir()
            .to_path_buf();
        let device_b_state_dir = sim_degraded
            .device("device-b")
            .expect("device-b")
            .vault_state_dir()
            .to_path_buf();
        let device_b_vault_str = device_b_vault.to_str().expect("utf8").to_owned();
        let _ = sim_degraded
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .close_vault();
        let db_path = device_b_state_dir.join("db").join("index.sqlite3");
        let _ = fs::remove_file(&db_path);
        let _ = fs::remove_file(db_path.with_extension("sqlite3-wal"));
        let _ = fs::remove_file(db_path.with_extension("sqlite3-shm"));
        fs::create_dir_all(db_path.join("blocker")).expect("block sqlite");
        let reopened = sim_degraded
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .open_vault(&device_b_vault_str, false)
            .expect("reopen degraded");
        assert_eq!(reopened.index_health.status, IndexHealthStatus::Degraded);

        let degraded_res = sim_degraded
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict.conflict_id.clone(),
                expected_revision: detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepBoth,
            });
        assert!(
            matches!(degraded_res, Err(CoreError::IndexDegraded)),
            "KeepBoth .nom conflict copy in Degraded mode must fail closed with IndexDegraded, got {degraded_res:?}"
        );

        // Trigger B: IndexHealthStatus::Dirty with unindexed local file must still allocate a
        // fresh unique entity ID for the conflict copy so KeepBoth succeeds without DuplicateEntityId.
        let (_temp_dirty, mut sim_dirty) = strict_two_device_simulator("keepboth-dirty");
        let created_dirty = sim_dirty
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/DirtyPlan.nom",
                vec![text_block("b001", "Original", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create DirtyPlan.nom");
        let dirty_id = created_dirty.file.entity.id.clone();
        let _ = sim_dirty.sync_device("device-a").expect("push base");
        let _ = sim_dirty.sync_device("device-b").expect("pull base");

        let _ = sim_dirty.advance_all_clocks(Duration::from_mins(1));
        let _ = sim_dirty
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&dirty_id, "b001", body_patch("Remote dirty edit"))
            .expect("edit A");
        let _ = sim_dirty
            .device_mut("device-b")
            .expect("device-b")
            .update_block(&dirty_id, "b001", body_patch("Local dirty edit"))
            .expect("edit B");
        let _ = sim_dirty.sync_device("device-a").expect("push A");
        let dirty_cycle = sim_dirty
            .sync_device("device-b")
            .expect("dirty conflict on B");
        let dirty_conflict = dirty_cycle
            .conflicts
            .iter()
            .find(|report| report.relative_path == "Notes/DirtyPlan.nom")
            .expect("DirtyPlan.nom conflict");
        let dirty_detail = sim_dirty
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&dirty_conflict.conflict_id)
            .expect("dirty detail");

        // Simulate Dirty index where Notes/DirtyPlan.nom is missing from SQLite (e.g., failed Stage 4).
        let dirty_state_dir = sim_dirty
            .device("device-b")
            .expect("device-b")
            .vault_state_dir()
            .to_path_buf();
        let dirty_db = dirty_state_dir.join("db").join("index.sqlite3");
        {
            let connection = Connection::open(&dirty_db).expect("open dirty sqlite");
            connection
                .execute_batch("DELETE FROM entities WHERE relative_path = 'Notes/DirtyPlan.nom';")
                .expect("evict local row to simulate unindexed dirty file");
        }
        // Trigger a non-structural Stage 4 failure on a sibling so health status transitions to Dirty.
        {
            let connection = Connection::open(&dirty_db).expect("open dirty sqlite");
            connection
                .execute_batch(
                    "CREATE TRIGGER fail_sibling BEFORE INSERT ON entities \
                     WHEN NEW.relative_path = 'Notes/Sibling.nom' \
                     BEGIN SELECT RAISE(ABORT, 'simulated_busy'); END;",
                )
                .expect("install sibling trigger");
        }
        let _ = sim_dirty
            .device_mut("device-b")
            .expect("device-b")
            .create_entity(&document_create_request("Notes/Sibling.nom", Vec::new()))
            .expect("create dirty sibling");
        {
            let connection = Connection::open(&dirty_db).expect("open dirty sqlite");
            connection
                .execute_batch("DROP TRIGGER fail_sibling;")
                .expect("drop sibling trigger");
        }
        assert_eq!(
            sim_dirty
                .device("device-b")
                .expect("device-b")
                .core()
                .get_index_health()
                .expect("health")
                .status,
            IndexHealthStatus::Dirty
        );

        let dirty_resolved = sim_dirty
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: dirty_conflict.conflict_id.clone(),
                expected_revision: dirty_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepBoth,
            })
            .expect("KeepBoth while Dirty with unindexed local file must succeed");
        let copy_path = dirty_resolved
            .conflict_copy_path
            .as_deref()
            .expect("conflict copy path");
        let copy_entity_id = sim_dirty
            .device("device-b")
            .expect("device-b")
            .list_entities()
            .expect("list entities")
            .into_iter()
            .find(|entry| entry.relative_path == copy_path)
            .expect("conflict copy indexed")
            .id;
        assert_ne!(
            copy_entity_id, dirty_id,
            "conflict copy must get a distinct entity ID even when local file was unindexed in Dirty SQLite"
        );
        assert_eq!(
            sim_dirty
                .device("device-b")
                .expect("device-b")
                .get_entity(&dirty_id)
                .expect("original entity indexed")
                .relative_path,
            "Notes/DirtyPlan.nom"
        );
    }

    #[test]
    fn apply_manual_merge_block_resolutions_preserves_non_conflicting_remote_changes() {
        let (_temp, mut simulator) = strict_two_device_simulator("preserve-remote-non-conflicting");

        let initial_timestamp = utc("2026-06-10T10:00:00Z");
        let created = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&CreateEntityRequest {
                attributes: BTreeMap::new(),
                blocks: vec![
                    text_block("b001", "Original B1", initial_timestamp),
                    text_block("b002", "Original B2", initial_timestamp),
                    text_block("b004", "Original B4 to delete cleanly", initial_timestamp),
                ],
                directive: "document".to_owned(),
                fields: vec![
                    bare_field("doc_spec", "0.1.0"),
                    quoted_field("tags", "initial-tag"),
                ],
                relative_path: Some("Notes/SharedDoc.nom".to_owned()),
                title: String::new(),
            })
            .expect("create shared document");
        let entity_id = created.file.entity.id.clone();
        let _ = simulator.sync_device("device-a").expect("push baseline");
        let _ = simulator.sync_device("device-b").expect("pull baseline");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));

        // Device A: delete b001 (conflicts with B), edit b002, add b003, cleanly delete b004,
        // and update direct Entity Field `tags`.
        let device_a = simulator.device_mut("device-a").expect("device-a");
        let _ = device_a
            .delete_block(&entity_id, "b001")
            .expect("delete b001 on A");
        let _ = device_a
            .update_block(&entity_id, "b002", body_patch("Remote B2"))
            .expect("edit b002 on A");
        let _ = device_a
            .append_block(
                &entity_id,
                stratomicon_core::NewBlockInput {
                    attributes: BTreeMap::new(),
                    children: vec![BlockMember::Field(quoted_field("body", "Remote B3"))],
                    directive: "text".to_owned(),
                    id: Some("b003".to_owned()),
                },
            )
            .expect("add b003 on A");
        let _ = device_a
            .delete_block(&entity_id, "b004")
            .expect("delete b004 on A");
        let _ = device_a
            .set_entity_field(
                &entity_id,
                "tags",
                vec![ArgumentToken::QuotedString("remote-updated-tag".to_owned())],
            )
            .expect("update tags on A");

        // Device B: edit only b001, leaving b002, b004, and Entity Fields untouched.
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .update_block(&entity_id, "b001", body_patch("Local B1"))
            .expect("edit b001 on B");

        let _ = simulator.sync_device("device-a").expect("sync A push");
        let conflict_cycle = simulator
            .sync_device("device-b")
            .expect("sync B deletion conflict");
        let deletion_conflict = conflict_cycle
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::DeletionConflict)
            .expect("DeletionConflict on b001");
        assert_eq!(deletion_conflict.block_ids, vec!["b001".to_owned()]);

        let detail = simulator
            .device("device-b")
            .expect("device-b")
            .core()
            .get_sync_conflict(&deletion_conflict.conflict_id)
            .expect("get conflict detail");

        // Resolve ONLY the reported conflicting block `b001` via block_resolutions.
        let mut choices = BTreeMap::new();
        choices.insert("b001".to_owned(), SyncBlockMergeChoice::Local);
        let resolved = simulator
            .device_mut("device-b")
            .expect("device-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: Some(choices),
                conflict_id: deletion_conflict.conflict_id.clone(),
                expected_revision: detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::ApplyManualMerge,
            })
            .expect("resolve deletion conflict with Local for b001");
        assert_eq!(resolved.remaining_conflict_count, 0);

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .sync_device("device-b")
            .expect("sync B push resolution");
        let _ = simulator
            .sync_device("device-a")
            .expect("sync A pull resolution");
        let _ = simulator
            .verify_vaults_converged("device-a", "device-b")
            .expect("vaults must converge after manual block resolution");

        for device_id in ["device-a", "device-b"] {
            let entity = simulator
                .device(device_id)
                .expect("device")
                .get_entity(&entity_id)
                .expect("get converged entity");
            let block_one = entity
                .file
                .entity
                .blocks
                .iter()
                .find(|block| block.id == "b001")
                .expect("b001 must survive");
            assert_eq!(
                block_body_text(block_one),
                Some("Local B1"),
                "b001 on {device_id} must retain Local choice"
            );
            let block_two = entity
                .file
                .entity
                .blocks
                .iter()
                .find(|block| block.id == "b002")
                .expect("b002 must survive");
            assert_eq!(
                block_body_text(block_two),
                Some("Remote B2"),
                "b002 on {device_id} must preserve Device A's non-conflicting edit"
            );
            let block_three = entity
                .file
                .entity
                .blocks
                .iter()
                .find(|block| block.id == "b003")
                .expect("b003 added on Device A must survive");
            assert_eq!(
                block_body_text(block_three),
                Some("Remote B3"),
                "b003 on {device_id} must preserve Device A's newly added block"
            );
            assert!(
                entity
                    .file
                    .entity
                    .blocks
                    .iter()
                    .all(|block| block.id != "b004"),
                "b004 cleanly deleted on Device A must stay deleted on {device_id}"
            );
            let tags_field = entity
                .file
                .entity
                .fields
                .iter()
                .find(|field| field.name == "tags")
                .expect("tags field must exist");
            assert_eq!(
                tags_field.arguments,
                vec![ArgumentToken::QuotedString("remote-updated-tag".to_owned())],
                "Device A's direct Entity Field update must survive on {device_id}"
            );
        }
    }

    fn setup_remote_move_deletion_conflict(
        label: &str,
    ) -> (TempTestDir, SyncSimulator, String, String) {
        let (temp, mut simulator) = strict_two_device_simulator(label);
        let created = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "old.nom",
                vec![
                    text_block("b1", "Block one", utc("2026-06-10T10:00:00Z")),
                    text_block("b2", "Block two", utc("2026-06-10T10:00:00Z")),
                ],
            ))
            .expect("create old.nom");
        let entity_id = created.file.entity.id.clone();
        let _ = simulator.sync_device("device-a").expect("push init");
        let _ = simulator.sync_device("device-b").expect("pull init");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        // Device A edits b1 at old.nom; Device B moves old.nom -> moved.nom and deletes b1.
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_id, "b1", body_patch("Edited locally at old.nom"))
            .expect("edit b1 on A");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_id, "moved.nom")
            .expect("move on B");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_block(&entity_id, "b1")
            .expect("delete b1 on B");
        let _ = simulator.sync_device("device-b").expect("push B");

        let cycle_a = simulator
            .sync_device("device-a")
            .expect("sync A deletion conflict on remote move");
        let conflict = cycle_a
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::DeletionConflict)
            .expect("DeletionConflict recorded on A");
        (temp, simulator, entity_id, conflict.conflict_id.clone())
    }

    fn setup_local_move_deletion_conflict(
        label: &str,
    ) -> (TempTestDir, SyncSimulator, String, String) {
        let (temp, mut simulator) = strict_two_device_simulator(label);
        let created = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "old.nom",
                vec![
                    text_block("b1", "Block one", utc("2026-06-10T10:00:00Z")),
                    text_block("b2", "Block two", utc("2026-06-10T10:00:00Z")),
                ],
            ))
            .expect("create old.nom");
        let entity_id = created.file.entity.id.clone();
        let _ = simulator.sync_device("device-a").expect("push init");
        let _ = simulator.sync_device("device-b").expect("pull init");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        // Device A moves old.nom -> moved.nom and edits b1; Device B deletes b1 in old.nom.
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_id, "moved.nom")
            .expect("move on A");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_id, "b1", body_patch("Edited locally at moved.nom"))
            .expect("edit b1 on A");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_block(&entity_id, "b1")
            .expect("delete b1 on B");
        let _ = simulator.sync_device("device-b").expect("push B");

        let cycle_a = simulator
            .sync_device("device-a")
            .expect("sync A deletion conflict on local move");
        let conflict = cycle_a
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::DeletionConflict)
            .expect("DeletionConflict recorded on A");
        (temp, simulator, entity_id, conflict.conflict_id.clone())
    }

    /// Regression for #126: move-plus-merge conflicts in `handle_remote_move` and
    /// `handle_local_move` must record accurate local/remote paths so all resolution strategies
    /// succeed cleanly and converge without deleting local files.
    #[test]
    fn move_plus_merge_conflicts_record_actionable_paths_and_resolve_cleanly() {
        // Test A1: handle_remote_move + KeepRemote.
        {
            let (_temp, mut simulator, entity_id, conflict_id) =
                setup_remote_move_deletion_conflict("r126-rm-keep-remote");
            let detail = simulator
                .device("device-a")
                .expect("a")
                .core()
                .get_sync_conflict(&conflict_id)
                .expect("detail");
            assert!(
                detail.current_local_exists,
                "local file old.nom must be detected by get_sync_conflict"
            );
            let _ = simulator
                .device_mut("device-a")
                .expect("a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id,
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepRemote,
                })
                .expect("KeepRemote on remote-move DeletionConflict must succeed");
            let next_a = simulator.sync_device("device-a").expect("next sync A");
            assert!(
                next_a.conflicts.is_empty(),
                "expected zero conflicts after KeepRemote: {next_a:?}"
            );
            let _ = simulator.sync_device("device-b").expect("next sync B");
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("converged after remote-move KeepRemote");
            assert_eq!(
                simulator
                    .device("device-a")
                    .expect("a")
                    .get_entity(&entity_id)
                    .expect("entity")
                    .relative_path,
                "moved.nom"
            );
        }

        // Test A2: handle_remote_move + ApplyManualMerge (block_resolutions).
        {
            let (_temp, mut simulator, entity_id, conflict_id) =
                setup_remote_move_deletion_conflict("r126-rm-manual-blocks");
            let detail = simulator
                .device("device-a")
                .expect("a")
                .core()
                .get_sync_conflict(&conflict_id)
                .expect("detail");
            let mut choices = BTreeMap::new();
            choices.insert("b1".to_owned(), SyncBlockMergeChoice::Local);
            let _ = simulator
                .device_mut("device-a")
                .expect("a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: Some(choices),
                    conflict_id,
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::ApplyManualMerge,
                })
                .expect("ApplyManualMerge block_resolutions on remote-move must succeed");
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let next_a = simulator.sync_device("device-a").expect("sync A");
            assert!(next_a.conflicts.is_empty(), "conflicts={next_a:?}");
            let _ = simulator.sync_device("device-b").expect("sync B");
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("converged after remote-move manual merge");
            let doc = simulator
                .device("device-b")
                .expect("b")
                .get_entity(&entity_id)
                .expect("entity on B");
            assert_eq!(doc.relative_path, "moved.nom");
            assert!(doc.file.entity.blocks.iter().any(|block| block.id == "b1"));
        }

        // Test A3: handle_remote_move + KeepLocal.
        {
            let (_temp, mut simulator, entity_id, conflict_id) =
                setup_remote_move_deletion_conflict("r126-rm-keep-local");
            let detail = simulator
                .device("device-a")
                .expect("a")
                .core()
                .get_sync_conflict(&conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id,
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("KeepLocal on remote-move must succeed");
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let next_a = simulator.sync_device("device-a").expect("sync A");
            assert!(next_a.conflicts.is_empty(), "conflicts={next_a:?}");
            let _ = simulator.sync_device("device-b").expect("sync B");
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("converged after remote-move KeepLocal");
            let doc = simulator
                .device("device-b")
                .expect("b")
                .get_entity(&entity_id)
                .expect("entity on B");
            assert_eq!(doc.relative_path, "moved.nom");
            assert!(doc.file.entity.blocks.iter().any(|block| block.id == "b1"));
        }

        // Test B1: handle_local_move + KeepRemote must NOT delete moved.nom on next sync!
        {
            let (_temp, mut simulator, entity_id, conflict_id) =
                setup_local_move_deletion_conflict("r126-lm-keep-remote");
            let detail = simulator
                .device("device-a")
                .expect("a")
                .core()
                .get_sync_conflict(&conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id,
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepRemote,
                })
                .expect("KeepRemote on local-move must succeed");
            let next_a = simulator.sync_device("device-a").expect("sync A");
            assert!(
                next_a.deleted_local.is_empty(),
                "moved.nom must NOT be deleted locally after KeepRemote: {next_a:?}"
            );
            assert!(next_a.conflicts.is_empty(), "conflicts={next_a:?}");
            assert!(
                simulator
                    .device("device-a")
                    .expect("a")
                    .vault_dir()
                    .join("moved.nom")
                    .exists(),
                "moved.nom must remain on Device A's disk"
            );
            let _ = simulator.sync_device("device-b").expect("sync B");
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("converged after local-move KeepRemote");
            let doc = simulator
                .device("device-b")
                .expect("b")
                .get_entity(&entity_id)
                .expect("entity on B");
            assert_eq!(doc.relative_path, "moved.nom");
            assert!(doc.file.entity.blocks.iter().all(|block| block.id != "b1"));
        }

        // Test B2: handle_local_move + KeepLocal.
        {
            let (_temp, mut simulator, entity_id, conflict_id) =
                setup_local_move_deletion_conflict("r126-lm-keep-local");
            let detail = simulator
                .device("device-a")
                .expect("a")
                .core()
                .get_sync_conflict(&conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id,
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("KeepLocal on local-move must succeed");
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let next_a = simulator.sync_device("device-a").expect("sync A");
            assert!(next_a.conflicts.is_empty(), "conflicts={next_a:?}");
            let _ = simulator.sync_device("device-b").expect("sync B");
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("converged after local-move KeepLocal");
            let doc = simulator
                .device("device-b")
                .expect("b")
                .get_entity(&entity_id)
                .expect("entity on B");
            assert_eq!(doc.relative_path, "moved.nom");
            assert!(doc.file.entity.blocks.iter().any(|block| block.id == "b1"));
        }
    }

    enum DeleteRaceAction {
        DeleteRemotely,
        UpdateRemotely(Vec<u8>),
    }

    struct ConcurrentDeleteRaceRemote<R> {
        action: DeleteRaceAction,
        fired: AtomicBool,
        inner: R,
        race_remote: SimulatedRemote,
        target_path: String,
    }

    impl<R: SyncRemote> SyncRemote for ConcurrentDeleteRaceRemote<R> {
        fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
            self.inner.list_objects()
        }

        fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
            self.inner.get_object(path)
        }

        fn put_object(
            &self,
            path: &str,
            bytes: &[u8],
            condition: PutCondition,
        ) -> Result<RemoteEtag, RemoteError> {
            self.inner.put_object(path, bytes, condition)
        }

        fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
            if path == self.target_path && !self.fired.swap(true, Ordering::SeqCst) {
                match &self.action {
                    DeleteRaceAction::UpdateRemotely(bytes) => {
                        let _ = self.race_remote.put_object(
                            path,
                            bytes,
                            PutCondition::IfMatch(expected_etag.clone()),
                        );
                    }
                    DeleteRaceAction::DeleteRemotely => {
                        let _ = self.race_remote.delete_object(path, expected_etag);
                    }
                }
            }
            self.inner.delete_object(path, expected_etag)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    /// Regression for #130: `handle_local_deleted_file` must record the fresh remote `ETag` after
    /// `PreconditionFailed` (so `KeepLocal` resolves cleanly) and treat concurrent remote deletion
    /// as cleanly synced without a bogus conflict.
    #[test]
    fn local_delete_precondition_failed_records_fresh_remote_etag_and_handles_both_side_delete() {
        // Case A: Concurrent remote edit right before delete_object -> fresh remote_etag + KeepLocal resolves.
        {
            let (_temp, mut simulator) = strict_two_device_simulator("r130-delete-edit-race");
            let created = simulator
                .device_mut("device-a")
                .expect("a")
                .create_entity(&document_create_request(
                    "doc.nom",
                    vec![text_block("b1", "Base", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create doc.nom");
            let entity_id = created.file.entity.id.clone();
            let _ = simulator.sync_device("device-a").expect("push init");
            let _ = simulator.sync_device("device-b").expect("pull init");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("b")
                .update_block(&entity_id, "b1", body_patch("Concurrent remote edit"))
                .expect("edit on B");
            let updated_bytes = simulator
                .device("device-b")
                .expect("b")
                .read_vault_file_bytes("doc.nom")
                .expect("read B bytes");

            let _ = simulator
                .device_mut("device-a")
                .expect("a")
                .delete_entity(&entity_id)
                .expect("delete doc.nom on A");

            let racing = ConcurrentDeleteRaceRemote {
                action: DeleteRaceAction::UpdateRemotely(updated_bytes),
                fired: AtomicBool::new(false),
                inner: simulator.remote().device_client("device-a"),
                race_remote: simulator.remote().clone(),
                target_path: "doc.nom".to_owned(),
            };
            let cycle_a = SyncEngine::new()
                .sync_once(
                    simulator.device_mut("device-a").expect("a").core_mut(),
                    &racing,
                )
                .expect("sync A delete race");
            let fresh_remote_etag = simulator
                .remote()
                .get_object("doc.nom")
                .expect("get remote")
                .expect("exists")
                .meta
                .etag;
            assert_eq!(cycle_a.conflicts.len(), 1);
            let conflict = &cycle_a.conflicts[0];
            assert_eq!(conflict.kind, ConflictKind::FileEditDeleteConflict);
            assert_eq!(
                conflict.remote_etag.as_deref(),
                Some(fresh_remote_etag.as_str()),
                "conflict must record fresh post-PreconditionFailed ETag, not stale list_objects ETag"
            );

            // Resolve via KeepLocal (confirming local deletion) -> next sync must delete remote cleanly!
            let _ = simulator
                .device_mut("device-a")
                .expect("a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: None,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve KeepLocal");
            let followup = simulator
                .sync_device("device-a")
                .expect("follow-up sync must delete remote cleanly");
            assert!(
                followup.conflicts.is_empty(),
                "KeepLocal resolution must not loop infinitely: {followup:?}"
            );
            assert_eq!(followup.deleted_remote, vec!["doc.nom"]);
            assert!(simulator
                .remote()
                .get_object("doc.nom")
                .expect("check remote deleted")
                .is_none());
        }

        // Case B: Concurrent remote deletion right before delete_object -> 0 conflicts, baseline cleaned.
        {
            let (_temp, mut simulator) = strict_two_device_simulator("r130-both-delete-race");
            let created = simulator
                .device_mut("device-a")
                .expect("a")
                .create_entity(&document_create_request(
                    "doc.nom",
                    vec![text_block("b1", "Base", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create doc.nom");
            let entity_id = created.file.entity.id.clone();
            let _ = simulator.sync_device("device-a").expect("push init");

            let _ = simulator
                .device_mut("device-a")
                .expect("a")
                .delete_entity(&entity_id)
                .expect("delete doc.nom on A");

            let racing = ConcurrentDeleteRaceRemote {
                action: DeleteRaceAction::DeleteRemotely,
                fired: AtomicBool::new(false),
                inner: simulator.remote().device_client("device-a"),
                race_remote: simulator.remote().clone(),
                target_path: "doc.nom".to_owned(),
            };
            let cycle_a = SyncEngine::new()
                .sync_once(
                    simulator.device_mut("device-a").expect("a").core_mut(),
                    &racing,
                )
                .expect("sync A concurrent both-side delete");
            assert!(
                cycle_a.conflicts.is_empty(),
                "concurrent both-side deletion must NOT record a bogus conflict: {cycle_a:?}"
            );
            assert_eq!(
                simulator
                    .device("device-a")
                    .expect("a")
                    .get_sync_status()
                    .expect("status")
                    .baseline_entry_count,
                0,
                "baseline entry must be removed after both-side delete"
            );
        }
    }

    #[test]
    fn duplicate_entity_id_keep_local_preserves_local_baseline_etag_without_false_rollback() {
        let (_temp, mut simulator) = strict_two_device_simulator("dup-id-keep-local-baseline");
        let created = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/Local.nom",
                vec![text_block(
                    "b001",
                    "Local original",
                    utc("2026-06-10T10:00:00Z"),
                )],
            ))
            .expect("create Local.nom");
        let local_bytes = simulator
            .device("device-a")
            .expect("device-a")
            .read_vault_file_bytes("Notes/Local.nom")
            .expect("read Local.nom bytes");
        let _ = simulator.sync_device("device-a").expect("sync Local.nom");

        // Seed distinct remote path with the SAME entity_id -> triggers DuplicateEntityId.
        let _ = simulator
            .remote()
            .put_object("Notes/Remote.nom", &local_bytes, PutCondition::IfNoneMatch)
            .expect("seed Notes/Remote.nom");

        let cycle_one = simulator
            .sync_device("device-a")
            .expect("detect DuplicateEntityId");
        let conflict = cycle_one
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::DuplicateEntityId)
            .expect("DuplicateEntityId persisted");
        assert_eq!(conflict.local_path.as_deref(), Some("Notes/Local.nom"));
        assert_eq!(conflict.remote_path.as_deref(), Some("Notes/Remote.nom"));

        let detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict.conflict_id)
            .expect("get DuplicateEntityId detail");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict.conflict_id.clone(),
                expected_revision: detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve DuplicateEntityId via KeepLocal");

        // Remove the duplicate remote file and run a follow-up sync: Notes/Local.nom's baseline
        // ETag must NOT have been corrupted with Notes/Remote.nom's ETag (no false rollback!).
        let remote_etag = simulator
            .remote()
            .get_object("Notes/Remote.nom")
            .expect("get Remote.nom")
            .expect("Remote.nom exists")
            .meta
            .etag;
        simulator
            .remote()
            .delete_object("Notes/Remote.nom", &remote_etag)
            .expect("remove duplicate remote file");

        let cycle_two = simulator
            .sync_device("device-a")
            .expect("follow-up sync after DuplicateEntityId KeepLocal");
        assert!(
            cycle_two.conflicts.is_empty(),
            "Notes/Local.nom baseline ETag must not be corrupted into false SyncGenerationRollback: {cycle_two:?}"
        );
        assert!(
            cycle_two.pushed.contains(&"Notes/Local.nom".to_owned()),
            "stamped Notes/Local.nom should push cleanly: {cycle_two:?}"
        );
        assert_eq!(created.file.entity.id.len(), 10);
    }

    #[test]
    fn both_created_conflicts_keep_both_copies_and_non_nom_rollback_converge_on_next_sync() {
        struct NoGenerationRemote<R>(R);

        impl<R: SyncRemote> SyncRemote for NoGenerationRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.0.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.0.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.0.put_object(path, bytes, condition)
            }

            fn delete_object(
                &self,
                path: &str,
                expected_etag: &RemoteEtag,
            ) -> Result<(), RemoteError> {
                self.0.delete_object(path, expected_etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                Ok(None)
            }
        }

        // Subtest A: Both-created EntityMismatch resolved via KeepLocal must push cleanly (no infinite loop).
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("both-created-entity-mismatch");
            let doc_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Alpha.nom",
                    vec![text_block("b001", "From A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Alpha on A");
            let _doc_b = simulator
                .device_mut("device-b")
                .expect("device-b")
                .create_entity(&document_create_request(
                    "Notes/Alpha.nom",
                    vec![text_block("b001", "From B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Alpha on B");
            let _ = simulator.sync_device("device-b").expect("push B Alpha");

            let cycle_a = simulator
                .sync_device("device-a")
                .expect("detect EntityMismatch on A");
            let conflict = cycle_a
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::EntityMismatch)
                .expect("EntityMismatch persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve both-created EntityMismatch via KeepLocal");

            let followup = simulator
                .sync_device("device-a")
                .expect("follow-up sync after both-created KeepLocal");
            assert!(
                followup.conflicts.is_empty(),
                "both-created EntityMismatch KeepLocal must not loop infinitely: {followup:?}"
            );
            assert!(
                followup.pushed.contains(&"Notes/Alpha.nom".to_owned()),
                "KeepLocal must push Device A's Alpha.nom: {followup:?}"
            );
            let remote_bytes = simulator
                .remote()
                .get_object("Notes/Alpha.nom")
                .expect("read remote Alpha")
                .expect("remote Alpha present")
                .bytes;
            let remote_text = String::from_utf8(remote_bytes).expect("utf8 nom");
            assert!(
                remote_text.contains(&doc_a.file.entity.id),
                "remote Alpha.nom must now contain Device A's entity ID"
            );
        }

        // Subtest B: DuplicateEntityId resolved via KeepBoth must push the fresh-ID copy cleanly
        // without re-raising EntityMismatch on the next sync.
        {
            let (_temp, mut simulator) = strict_two_device_simulator("dup-id-keep-both-converge");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Local.nom",
                    vec![text_block(
                        "b001",
                        "Local copy",
                        utc("2026-06-10T10:00:00Z"),
                    )],
                ))
                .expect("create Local.nom");
            let local_bytes = simulator
                .device("device-a")
                .expect("device-a")
                .read_vault_file_bytes("Notes/Local.nom")
                .expect("read Local.nom");
            let _ = simulator.sync_device("device-a").expect("sync Local.nom");
            let _ = simulator
                .remote()
                .put_object("Notes/Remote.nom", &local_bytes, PutCondition::IfNoneMatch)
                .expect("seed colliding Notes/Remote.nom");

            let cycle_one = simulator
                .sync_device("device-a")
                .expect("detect DuplicateEntityId");
            let conflict = cycle_one
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::DuplicateEntityId)
                .expect("DuplicateEntityId persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let resolved = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepBoth,
                })
                .expect("resolve DuplicateEntityId via KeepBoth");
            assert_eq!(
                resolved.conflict_copy_path.as_deref(),
                Some("Notes/Remote.nom")
            );

            let cycle_two = simulator
                .sync_device("device-a")
                .expect("follow-up sync after DuplicateEntityId KeepBoth");
            assert!(
                cycle_two.conflicts.is_empty(),
                "DuplicateEntityId KeepBoth must push fresh-ID copy cleanly without EntityMismatch: {cycle_two:?}"
            );
            assert!(
                cycle_two.pushed.contains(&"Notes/Remote.nom".to_owned()),
                "fresh-ID Notes/Remote.nom copy must be pushed to remote: {cycle_two:?}"
            );
        }

        // Subtest C: Divergent PathConflict resolved via KeepBoth must push the fresh-ID remote copy
        // cleanly without re-raising EntityMismatch.
        {
            let (_temp, mut simulator) = strict_two_device_simulator("path-conflict-keep-both");
            let created = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Origin.nom",
                    vec![text_block(
                        "b001",
                        "Shared origin",
                        utc("2026-06-10T10:00:00Z"),
                    )],
                ))
                .expect("create Origin.nom");
            let entity_id = created.file.entity.id.clone();
            let _ = simulator.sync_device("device-a").expect("push init");
            let _ = simulator.sync_device("device-b").expect("pull init");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_id, "Notes/LocalDest.nom")
                .expect("move on A");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_id, "Notes/RemoteDest.nom")
                .expect("move on B");
            let _ = simulator.sync_device("device-b").expect("push B move");

            let cycle_a = simulator
                .sync_device("device-a")
                .expect("detect PathConflict on A");
            let conflict = cycle_a
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::PathConflict)
                .expect("PathConflict persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let resolved = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepBoth,
                })
                .expect("resolve PathConflict via KeepBoth");
            assert_eq!(
                resolved.conflict_copy_path.as_deref(),
                Some("Notes/RemoteDest.nom")
            );

            let cycle_a_next = simulator
                .sync_device("device-a")
                .expect("follow-up sync A after PathConflict KeepBoth");
            assert!(
                cycle_a_next.conflicts.is_empty(),
                "PathConflict KeepBoth must converge without EntityMismatch: {cycle_a_next:?}"
            );
            let _ = simulator
                .sync_device("device-b")
                .expect("follow-up sync B after PathConflict KeepBoth");
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("A and B must converge after PathConflict KeepBoth");
        }

        // Subtest D: Tracked binary file Layer-B prior-ETag rollback (WebDAV-like remote without
        // sync_generation) resolved via KeepLocal must push local v2 back to remote rather than
        // silently diverging as `unchanged`.
        {
            let (_temp, mut simulator) = strict_two_device_simulator("binary-rollback-keep-local");
            let v1_bytes = b"\x89PNG\r\n\x1a\nV1-PAYLOAD-BYTES".to_vec();
            let v2_bytes = b"\x89PNG\r\n\x1a\nV2-NEWER-PAYLOAD-BYTES".to_vec();
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .create_binary_vault_file_bytes("Assets/Data.bin", &v1_bytes)
                .expect("create binary v1");
            let webdav_like = NoGenerationRemote(simulator.remote().device_client("device-a"));
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &webdav_like,
                )
                .expect("push v1");
            let snapshot_v1 = simulator
                .capture_remote_snapshot()
                .expect("capture v1 remote snapshot");

            fs::write(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .vault_dir()
                    .join("Assets/Data.bin"),
                &v2_bytes,
            )
            .expect("update binary to v2");
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &webdav_like,
                )
                .expect("push v2");

            // Revert remote to outdated v1 snapshot (Layer-B prior-ETag rollback on WebDAV).
            simulator
                .restore_remote_snapshot(&snapshot_v1)
                .expect("restore v1 remote snapshot");

            let rollback_cycle = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &webdav_like,
                )
                .expect("detect binary rollback");
            let conflict = rollback_cycle
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::SyncGenerationRollback)
                .expect("SyncGenerationRollback persisted for Data.bin");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve binary rollback via KeepLocal");

            let converge_cycle = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &webdav_like,
                )
                .expect("follow-up sync must push binary v2");
            assert!(
                converge_cycle.conflicts.is_empty(),
                "expected 0 conflicts on follow-up sync: {converge_cycle:?}"
            );
            assert!(
                converge_cycle
                    .pushed
                    .contains(&"Assets/Data.bin".to_owned()),
                "non-.nom rollback KeepLocal must push local v2 rather than silently marking unchanged: {converge_cycle:?}"
            );
            let remote_after = simulator
                .remote()
                .get_object("Assets/Data.bin")
                .expect("read remote Data.bin")
                .expect("Data.bin on remote")
                .bytes;
            assert_eq!(
                remote_after, v2_bytes,
                "remote Data.bin must converge to local v2 bytes"
            );
        }

        // Subtest E: Non-.nom text file ApplyManualMerge writing bytes equal to the previous
        // baseline while remote holds a rolled-back version must still push over remote rather
        // than silently classifying `unchanged`.
        {
            let (_temp, mut simulator) = strict_two_device_simulator("text-manual-merge-converge");
            let webdav_like = NoGenerationRemote(simulator.remote().device_client("device-a"));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .create_raw_text_file("notes.txt", "version one\n")
                .expect("create notes.txt v1");
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &webdav_like,
                )
                .expect("push v1");
            let snapshot_v1 = simulator
                .capture_remote_snapshot()
                .expect("capture v1 snapshot");

            fs::write(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .vault_dir()
                    .join("notes.txt"),
                "version two\n",
            )
            .expect("update notes.txt to v2");
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &webdav_like,
                )
                .expect("push v2");

            simulator
                .restore_remote_snapshot(&snapshot_v1)
                .expect("revert remote to v1");

            let conflict_cycle = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &webdav_like,
                )
                .expect("detect notes.txt rollback conflict");
            let conflict = conflict_cycle
                .conflicts
                .iter()
                .find(|report| report.relative_path == "notes.txt")
                .expect("notes.txt conflict persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: Some("version two\n".to_owned()),
                    strategy: SyncConflictResolutionStrategy::ApplyManualMerge,
                })
                .expect("manual merge keeping previous baseline bytes v2");

            let converge_cycle = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &webdav_like,
                )
                .expect("follow-up sync must push manual merge");
            assert!(
                converge_cycle.conflicts.is_empty(),
                "expected 0 conflicts: {converge_cycle:?}"
            );
            assert!(
                converge_cycle.pushed.contains(&"notes.txt".to_owned()),
                "manual merge keeping baseline bytes must push over rolled-back remote v1: {converge_cycle:?}"
            );
            let remote_text = String::from_utf8(
                simulator
                    .remote()
                    .get_object("notes.txt")
                    .expect("get remote notes.txt")
                    .expect("notes.txt exists")
                    .bytes,
            )
            .expect("utf8");
            assert_eq!(remote_text, "version two\n");
        }
    }

    #[test]
    fn keep_remote_duplicate_entity_id_preserves_local_file_when_target_write_fails() {
        // Case A: target parent `Sub` is blocked by an existing regular file `Sub`.
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("keep-remote-parent-file-block");
            let created = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Local.nom",
                    vec![text_block(
                        "b001",
                        "Precious local content",
                        utc("2026-06-10T10:00:00Z"),
                    )],
                ))
                .expect("create Local.nom");
            let entity_id = created.file.entity.id.clone();
            let local_bytes = simulator
                .device("device-a")
                .expect("device-a")
                .read_vault_file_bytes("Local.nom")
                .expect("read Local.nom");
            // Create a regular file `Sub` that blocks creating `Sub/Remote.nom`.
            fs::write(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .vault_dir()
                    .join("Sub"),
                b"blocking file",
            )
            .expect("create blocking file Sub");
            let _ = simulator
                .remote()
                .put_object("Sub/Remote.nom", &local_bytes, PutCondition::IfNoneMatch)
                .expect("seed Sub/Remote.nom");

            let cycle = simulator
                .sync_device("device-a")
                .expect("detect DuplicateEntityId");
            let conflict = cycle
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::DuplicateEntityId)
                .expect("DuplicateEntityId persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");

            let result = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepRemote,
                });
            assert!(
                result.is_err(),
                "KeepRemote must fail when target parent is a regular file"
            );
            assert!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .vault_dir()
                    .join("Local.nom")
                    .is_file(),
                "Local.nom must NOT be deleted when KeepRemote target write cannot succeed"
            );
            assert!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .get_entity(&entity_id)
                    .is_ok(),
                "Local.nom must remain indexed in SQLite after failed KeepRemote"
            );
        }

        // Case B: target path `Dir/Remote.nom` is already occupied by a directory.
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("keep-remote-target-dir-block");
            let created = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Local.nom",
                    vec![text_block(
                        "b001",
                        "Precious local content",
                        utc("2026-06-10T10:00:00Z"),
                    )],
                ))
                .expect("create Local.nom");
            let entity_id = created.file.entity.id.clone();
            let local_bytes = simulator
                .device("device-a")
                .expect("device-a")
                .read_vault_file_bytes("Local.nom")
                .expect("read Local.nom");
            fs::create_dir_all(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .vault_dir()
                    .join("Dir/Remote.nom"),
            )
            .expect("create directory at target path");
            let _ = simulator
                .remote()
                .put_object("Dir/Remote.nom", &local_bytes, PutCondition::IfNoneMatch)
                .expect("seed Dir/Remote.nom");

            let cycle = simulator
                .sync_device("device-a")
                .expect("detect DuplicateEntityId");
            let conflict = cycle
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::DuplicateEntityId)
                .expect("DuplicateEntityId persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");

            let result = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepRemote,
                });
            assert!(
                matches!(result, Err(CoreError::TargetPathExists)),
                "KeepRemote must reject directory at target_path with TargetPathExists, got {result:?}"
            );
            assert!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .vault_dir()
                    .join("Local.nom")
                    .is_file(),
                "Local.nom must NOT be deleted when target_path is a directory"
            );
            assert!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .get_entity(&entity_id)
                    .is_ok(),
                "Local.nom must remain indexed in SQLite"
            );
        }
    }

    #[test]
    fn resolve_and_clear_sync_conflict_reject_with_sync_in_progress_during_active_sync() {
        let (_temp, mut simulator) = strict_two_device_simulator("conflict-ops-during-sync");
        let _ = simulator
            .remote()
            .put_object("Corrupt.nom", b"not valid nom", PutCondition::IfNoneMatch)
            .expect("seed corrupt remote");
        let cycle = simulator
            .sync_device("device-a")
            .expect("sync creates conflict");
        let conflict_id = cycle.conflicts[0].conflict_id.clone();

        let core = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut();
        let _ = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: true,
                base_path: "vault".to_owned(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "http://127.0.0.1:8080/dav".to_owned(),
                username: String::new(),
            })
            .expect("configure webdav for prepare_sync_run");
        let prepared = core.prepare_sync_run("manual").expect("prepare sync run");

        let resolve_res = core.resolve_sync_conflict(&ResolveSyncConflictRequest {
            block_resolutions: None,
            conflict_id: conflict_id.clone(),
            expected_revision: None,
            merged_content: None,
            strategy: SyncConflictResolutionStrategy::KeepLocal,
        });
        assert!(
            matches!(resolve_res, Err(CoreError::SyncInProgress)),
            "resolve_sync_conflict must return SyncInProgress while sync is active, got {resolve_res:?}"
        );

        let clear_res = core.clear_sync_conflict(&conflict_id);
        assert!(
            matches!(clear_res, Err(SyncError::Core(CoreError::SyncInProgress))),
            "clear_sync_conflict must return SyncInProgress while sync is active, got {clear_res:?}"
        );
        assert_eq!(
            core.list_sync_conflicts().expect("list conflicts").len(),
            1,
            "rejected calls during active sync must leave persisted conflicts intact"
        );

        core.commit_sync_run_failure(
            &prepared,
            &CoreError::SyncRemoteUnavailable {
                detail: "aborted test sync".to_owned(),
            },
        );
        let cleared_after = core
            .clear_sync_conflict(&conflict_id)
            .expect("clear_sync_conflict succeeds after sync finishes");
        assert!(cleared_after);
    }

    #[test]
    fn keep_local_on_rollback_missing_and_resurrected_files_must_not_delete_or_resurrect() {
        struct NoGenerationRemote<R>(R);
        impl<R: SyncRemote> SyncRemote for NoGenerationRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.0.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.0.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.0.put_object(path, bytes, condition)
            }

            fn delete_object(&self, path: &str, etag: &RemoteEtag) -> Result<(), RemoteError> {
                self.0.delete_object(path, etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                Ok(None)
            }
        }

        let (_temp, mut simulator) = strict_two_device_simulator("rollback-keep-local-data-loss");
        let alpha = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/Alpha.nom",
                vec![text_block("b001", "v1", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create Alpha");
        let deleted_later = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/DeletedLater.nom",
                vec![text_block("b001", "old", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create DeletedLater");
        let remote = NoGenerationRemote(simulator.remote().device_client("device-a"));
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("initial sync");
        let snapshot_s1 = simulator.capture_remote_snapshot().expect("capture S1");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&alpha.file.entity.id, "b001", body_patch("v2"))
            .expect("update Alpha v2");
        let important_bytes = b"\x89PNG\r\n\x1a\nPRECIOUS-POST-BACKUP-DATA".to_vec();
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .create_binary_vault_file_bytes("Assets/Important.bin", &important_bytes)
            .expect("create Important.bin");
        let post_backup_nom = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/PostBackup.nom",
                vec![text_block(
                    "b001",
                    "Post backup doc",
                    utc("2026-06-10T10:01:00Z"),
                )],
            ))
            .expect("create PostBackup.nom");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .delete_entity(&deleted_later.file.entity.id, None)
            .expect("delete DeletedLater");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("sync post-backup state");

        simulator
            .restore_remote_snapshot(&snapshot_s1)
            .expect("restore outdated S1 backup");
        let rollback_cycle = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("detect rollback conflicts");
        assert_eq!(rollback_cycle.conflicts.len(), 4);

        for conflict in &rollback_cycle.conflicts {
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("conflict detail");
            if conflict.relative_path == "Notes/PostBackup.nom" {
                let _ = simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut()
                    .resolve_sync_conflict(&ResolveSyncConflictRequest {
                        block_resolutions: None,
                        conflict_id: conflict.conflict_id.clone(),
                        expected_revision: detail.current_local_revision,
                        merged_content: Some(post_backup_nom.raw_nom.clone()),
                        strategy: SyncConflictResolutionStrategy::ApplyManualMerge,
                    })
                    .expect("resolve PostBackup.nom with ApplyManualMerge");
            } else {
                let _ = simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut()
                    .resolve_sync_conflict(&ResolveSyncConflictRequest {
                        block_resolutions: None,
                        conflict_id: conflict.conflict_id.clone(),
                        expected_revision: detail.current_local_revision,
                        merged_content: None,
                        strategy: SyncConflictResolutionStrategy::KeepLocal,
                    })
                    .expect("resolve rollback conflict with KeepLocal");
            }
        }

        let followup = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("follow-up sync");
        assert!(
            followup.conflicts.is_empty(),
            "unexpected conflicts on follow-up sync: {followup:?}"
        );
        assert!(
            simulator
                .device("device-a")
                .expect("device-a")
                .vault_dir()
                .join("Assets/Important.bin")
                .is_file(),
            "KeepLocal post-backup binary file must survive on disk: {followup:?}"
        );
        assert_eq!(
            simulator
                .remote()
                .get_object("Assets/Important.bin")
                .expect("remote Important.bin")
                .map(|object| object.bytes),
            Some(important_bytes),
            "KeepLocal post-backup binary file must be re-pushed to remote"
        );
        assert!(
            simulator
                .device("device-a")
                .expect("device-a")
                .vault_dir()
                .join("Notes/PostBackup.nom")
                .is_file(),
            "ApplyManualMerge post-backup .nom file must survive on disk"
        );
        assert!(
            simulator
                .remote()
                .get_object("Notes/PostBackup.nom")
                .expect("remote PostBackup.nom")
                .is_some(),
            "ApplyManualMerge post-backup .nom file must be re-pushed to remote"
        );
        assert!(
            !simulator
                .device("device-a")
                .expect("device-a")
                .vault_dir()
                .join("Notes/DeletedLater.nom")
                .exists(),
            "KeepLocal locally-deleted file must not be resurrected from backup: {followup:?}"
        );
        assert!(
            simulator
                .remote()
                .get_object("Notes/DeletedLater.nom")
                .expect("remote DeletedLater.nom")
                .is_none(),
            "KeepLocal locally-deleted file must be deleted from rolled-back remote"
        );
        assert_healthy_index(&simulator, "device-a");
    }

    #[test]
    fn divergent_path_conflict_and_remote_move_rollback_keep_local_must_converge() {
        struct NoGenerationRemote<R>(R);
        impl<R: SyncRemote> SyncRemote for NoGenerationRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.0.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.0.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.0.put_object(path, bytes, condition)
            }

            fn delete_object(&self, path: &str, etag: &RemoteEtag) -> Result<(), RemoteError> {
                self.0.delete_object(path, etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                Ok(None)
            }
        }

        // Part A1 & A2: Divergent PathConflict resolved via KeepLocal or ApplyManualMerge must
        // relocate remote to LocalDest without duplicating the entity ID.
        for strategy in [
            SyncConflictResolutionStrategy::KeepLocal,
            SyncConflictResolutionStrategy::ApplyManualMerge,
        ] {
            let (_temp, mut simulator) =
                strict_two_device_simulator(&format!("divergent-path-{}", strategy.as_str()));
            let created = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Origin.nom",
                    vec![text_block("b001", "Shared", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Origin");
            let entity_id = created.file.entity.id.clone();
            let _ = simulator.sync_device("device-a").expect("push base");
            let _ = simulator.sync_device("device-b").expect("pull base");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let moved_local = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_id, "Notes/LocalDest.nom")
                .expect("move A");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_id, "Notes/RemoteDest.nom")
                .expect("move B");
            let _ = simulator.sync_device("device-b").expect("push move B");

            let cycle_a = simulator
                .sync_device("device-a")
                .expect("detect divergent PathConflict");
            let conflict = cycle_a
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::PathConflict)
                .expect("PathConflict persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let merged_content = (strategy == SyncConflictResolutionStrategy::ApplyManualMerge)
                .then_some(moved_local.raw_nom.clone());
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content,
                    strategy,
                })
                .expect("resolve divergent PathConflict");

            let followup_a = simulator.sync_device("device-a").expect("follow-up sync A");
            assert!(
                followup_a.conflicts.is_empty(),
                "divergent PathConflict {strategy:?} must converge without DuplicateEntityId: {followup_a:?}"
            );
            assert!(simulator
                .remote()
                .get_object("Notes/RemoteDest.nom")
                .expect("remote RemoteDest")
                .is_none());
            assert!(simulator
                .remote()
                .get_object("Notes/LocalDest.nom")
                .expect("remote LocalDest")
                .is_some());
            let followup_b = simulator.sync_device("device-b").expect("follow-up sync B");
            assert!(
                followup_b.conflicts.is_empty(),
                "device-b must converge cleanly to Notes/LocalDest.nom: {followup_b:?}"
            );
            assert!(simulator
                .device("device-b")
                .expect("device-b")
                .vault_dir()
                .join("Notes/LocalDest.nom")
                .is_file());
            assert_healthy_index(&simulator, "device-a");
            assert_healthy_index(&simulator, "device-b");
        }

        // Part B1 (timestamp + ETag rollback) and Part B2 (ETag-only rollback):
        // Remote-move SyncGenerationRollback resolved via KeepLocal must converge at Notes/New.nom.
        for edit_after_move in [true, false] {
            let (_temp, mut simulator) =
                strict_two_device_simulator(&format!("remote-move-rollback-{edit_after_move}"));
            let created = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Old.nom",
                    vec![text_block("b001", "v1", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Old");
            let entity_id = created.file.entity.id.clone();
            let remote = NoGenerationRemote(simulator.remote().device_client("device-a"));
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("sync v1");
            let snapshot_v1 = simulator.capture_remote_snapshot().expect("capture v1");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_id, "Notes/New.nom")
                .expect("move to New");
            if edit_after_move {
                let _ = simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .update_block(&entity_id, "b001", body_patch("v2"))
                    .expect("update New v2");
            }
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("sync moved New");

            simulator
                .restore_remote_snapshot(&snapshot_v1)
                .expect("restore S1");
            let cycle = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("detect remote-move rollback");
            let conflict = cycle
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::SyncGenerationRollback)
                .expect("SyncGenerationRollback persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve remote-move rollback KeepLocal");

            let followup = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("follow-up sync");
            assert!(
                followup.conflicts.is_empty(),
                "remote-move rollback KeepLocal (edit_after_move={edit_after_move}) must converge cleanly: {followup:?}"
            );
            assert!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .vault_dir()
                    .join("Notes/New.nom")
                    .is_file(),
                "KeepLocal must keep Notes/New.nom instead of reverting to Notes/Old.nom"
            );
            assert!(simulator
                .remote()
                .get_object("Notes/Old.nom")
                .expect("remote Old.nom")
                .is_none());
            assert!(simulator
                .remote()
                .get_object("Notes/New.nom")
                .expect("remote New.nom")
                .is_some());
            assert_healthy_index(&simulator, "device-a");
        }
    }

    #[test]
    fn remote_and_local_move_target_occupied_path_conflict_resolves_across_all_strategies() {
        let setup_remote_move_collision = |label: &str| {
            let (temp, mut simulator) = strict_two_device_simulator(label);
            let doc_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Old.nom",
                    vec![text_block("b001", "Entity A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Old.nom");
            let entity_a = doc_a.file.entity.id.clone();
            let _ = simulator.sync_device("device-a").expect("push A");
            let _ = simulator.sync_device("device-b").expect("pull B");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_a, "Notes/Taken.nom")
                .expect("rename B");
            let _ = simulator.sync_device("device-b").expect("push rename B");

            let doc_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Taken.nom",
                    vec![text_block("b001", "Entity B", utc("2026-06-10T10:01:00Z"))],
                ))
                .expect("create local Taken.nom");
            let cycle = simulator
                .sync_device("device-a")
                .expect("detect PathConflict");
            let conflict = cycle
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::PathConflict)
                .expect("PathConflict persisted")
                .clone();
            (temp, simulator, entity_a, doc_b, conflict)
        };

        // 1. ApplyManualMerge keeping local Entity B succeeds and converges on both devices.
        {
            let (_temp, mut simulator, entity_a, doc_b, conflict) =
                setup_remote_move_collision("remote-occupied-manual");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let manual_res = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id,
                    expected_revision: detail.current_local_revision,
                    merged_content: Some(doc_b.raw_nom),
                    strategy: SyncConflictResolutionStrategy::ApplyManualMerge,
                });
            assert!(
                manual_res.is_ok(),
                "ApplyManualMerge keeping local Entity B must succeed: {manual_res:?}"
            );
            let followup_a = simulator.sync_device("device-a").expect("sync A");
            assert!(
                followup_a.conflicts.is_empty(),
                "manual merge follow-up must converge without loop: {followup_a:?}"
            );
            let followup_b = simulator.sync_device("device-b").expect("sync B");
            assert!(
                followup_b.conflicts.is_empty(),
                "device-b must converge cleanly: {followup_b:?}"
            );
            assert_eq!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .get_entity(&entity_a)
                    .expect("entity A on A")
                    .relative_path,
                "Notes/Old.nom"
            );
            assert_eq!(
                simulator
                    .device("device-b")
                    .expect("device-b")
                    .get_entity(&entity_a)
                    .expect("entity A on B")
                    .relative_path,
                "Notes/Old.nom"
            );
            assert_healthy_index(&simulator, "device-a");
            assert_healthy_index(&simulator, "device-b");
        }

        // 2. KeepRemote relocates Notes/Old.nom -> Notes/Taken.nom without DuplicateEntityId and converges.
        {
            let (_temp, mut simulator, entity_a, _doc_b, conflict) =
                setup_remote_move_collision("remote-occupied-keep-remote");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let keep_remote_res = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id,
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepRemote,
                });
            assert!(
                keep_remote_res.is_ok(),
                "KeepRemote on occupied remote move must relocate Old.nom -> Taken.nom: {keep_remote_res:?}"
            );
            assert!(!simulator
                .device("device-a")
                .expect("device-a")
                .vault_dir()
                .join("Notes/Old.nom")
                .exists());
            assert_eq!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .get_entity(&entity_a)
                    .expect("entity A relocated")
                    .relative_path,
                "Notes/Taken.nom"
            );
            let followup = simulator.sync_device("device-a").expect("sync A");
            assert!(
                followup.conflicts.is_empty(),
                "KeepRemote follow-up must converge cleanly: {followup:?}"
            );
            assert_healthy_index(&simulator, "device-a");
        }

        // 3. KeepLocal preserves Notes/Old.nom (Entity A) and Notes/Taken.nom (Entity B) without looping.
        {
            let (_temp, mut simulator, _entity_a, _doc_b, conflict) =
                setup_remote_move_collision("remote-occupied-keep-local");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id,
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve KeepLocal");
            let followup_a = simulator.sync_device("device-a").expect("sync A");
            assert!(
                followup_a.conflicts.is_empty(),
                "KeepLocal follow-up must converge without PathConflict loop: {followup_a:?}"
            );
            let followup_b = simulator.sync_device("device-b").expect("sync B");
            assert!(
                followup_b.conflicts.is_empty(),
                "device-b must converge cleanly: {followup_b:?}"
            );
            assert_healthy_index(&simulator, "device-a");
            assert_healthy_index(&simulator, "device-b");
        }

        // 4. KeepBoth preserves Entity A at Old.nom, Entity B at Taken.nom, and conflict copy without looping.
        {
            let (_temp, mut simulator, _entity_a, _doc_b, conflict) =
                setup_remote_move_collision("remote-occupied-keep-both");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let resolved = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id,
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepBoth,
                })
                .expect("resolve KeepBoth");
            assert!(resolved.conflict_copy_path.is_some());
            let followup = simulator.sync_device("device-a").expect("sync A");
            assert!(
                followup.conflicts.is_empty(),
                "KeepBoth follow-up must converge without PathConflict loop: {followup:?}"
            );
            assert_healthy_index(&simulator, "device-a");
        }

        // 5. Symmetric local-move target collision: Device A moves Old.nom (E_A) -> Taken.nom while
        //    remote has unrelated Taken.nom (E_B). KeepLocal must delete remote Old.nom and publish E_A at Taken.nom.
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("local-move-occupied-keep-local");
            let doc_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Old.nom",
                    vec![text_block("b001", "Entity A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Old.nom");
            let entity_a = doc_a.file.entity.id.clone();
            let _ = simulator.sync_device("device-a").expect("push A");
            let _ = simulator.sync_device("device-b").expect("pull B");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .create_entity(&document_create_request(
                    "Notes/Taken.nom",
                    vec![text_block("b001", "Entity B", utc("2026-06-10T10:01:00Z"))],
                ))
                .expect("create remote Taken.nom");
            let _ = simulator.sync_device("device-b").expect("push Taken.nom");

            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/Taken.nom")
                .expect("local move to Taken.nom");
            let cycle = simulator
                .sync_device("device-a")
                .expect("detect local-move PathConflict");
            let conflict = cycle
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::PathConflict)
                .expect("PathConflict persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve local-move collision KeepLocal");

            let followup_a = simulator.sync_device("device-a").expect("sync A");
            assert!(
                followup_a.conflicts.is_empty(),
                "local-move collision KeepLocal must converge without loop: {followup_a:?}"
            );
            assert!(
                simulator
                    .remote()
                    .get_object("Notes/Old.nom")
                    .expect("remote Old.nom")
                    .is_none(),
                "old remote source path Notes/Old.nom must be deleted on follow-up sync"
            );
            let followup_b = simulator.sync_device("device-b").expect("sync B");
            assert!(
                followup_b.conflicts.is_empty(),
                "device-b must converge cleanly: {followup_b:?}"
            );
            assert_eq!(
                simulator
                    .device("device-b")
                    .expect("device-b")
                    .get_entity(&entity_a)
                    .expect("entity A on B")
                    .relative_path,
                "Notes/Taken.nom"
            );
            assert_healthy_index(&simulator, "device-a");
            assert_healthy_index(&simulator, "device-b");
        }
    }

    #[test]
    fn keep_both_avoids_orphan_copy_handles_obstacles_and_rejects_absent_local() {
        // Subtest A: Remote .nom at 9999-12-31T23:59:59Z causes stamp_nom_monotonically to fail
        // with InvalidTimestamp; execute_keep_both must not leak an orphan conflict copy.
        {
            let (_temp, mut simulator) = strict_two_device_simulator("keep-both-orphan-leak");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Doc.nom",
                    vec![text_block("b001", "Local", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Doc.nom");
            let max_ts_remote = "NOM 1.0.0\n\ndocument zzzzzzzzz1 9999-12-31T23:59:59Z {\n    doc_spec 0.1.0\n    text b001 9999-12-31T23:59:59Z {\n        body \"Remote\"\n    }\n}\n";
            let _ = simulator
                .remote()
                .put_object(
                    "Notes/Doc.nom",
                    max_ts_remote.as_bytes(),
                    PutCondition::IfNoneMatch,
                )
                .expect("seed max-ts remote");

            let cycle = simulator
                .sync_device("device-a")
                .expect("detect EntityMismatch");
            let conflict = cycle
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::EntityMismatch)
                .expect("EntityMismatch persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");

            let result = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepBoth,
                });
            assert!(result.is_err(), "timestamp overflow must fail");
            let files_after = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .list_vault_files()
                .expect("list files");
            assert_eq!(
                files_after.len(),
                1,
                "failed KeepBoth must not leak an orphan conflict copy file: {files_after:?}"
            );
            assert_healthy_index(&simulator, "device-a");
        }

        // Subtest B: DuplicateEntityId where remote_path is occupied by a directory must fall back
        // to a unique sibling conflict copy path.
        {
            let (_temp, mut simulator) = strict_two_device_simulator("keep-both-dir-obstacle");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Local.nom",
                    vec![text_block("b001", "Local", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Local.nom");
            let local_bytes = simulator
                .device("device-a")
                .expect("device-a")
                .read_vault_file_bytes("Local.nom")
                .expect("read Local.nom");
            fs::create_dir_all(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .vault_dir()
                    .join("Dir/Remote.nom"),
            )
            .expect("create directory obstacle");
            let _ = simulator
                .remote()
                .put_object("Dir/Remote.nom", &local_bytes, PutCondition::IfNoneMatch)
                .expect("seed Dir/Remote.nom");

            let cycle = simulator
                .sync_device("device-a")
                .expect("detect DuplicateEntityId");
            let conflict = cycle
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::DuplicateEntityId)
                .expect("DuplicateEntityId persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");

            let resolved = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepBoth,
                });
            assert!(
                resolved.is_ok(),
                "KeepBoth must fall back when remote_path is occupied by a directory: {resolved:?}"
            );
            assert_healthy_index(&simulator, "device-a");
        }

        // Subtest C: DuplicateEntityId where remote_path parent is a regular file must fall back.
        {
            let (_temp, mut simulator) = strict_two_device_simulator("keep-both-file-parent");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Local.nom",
                    vec![text_block("b001", "Local", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Local.nom");
            let local_bytes = simulator
                .device("device-a")
                .expect("device-a")
                .read_vault_file_bytes("Local.nom")
                .expect("read Local.nom");
            fs::write(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .vault_dir()
                    .join("Sub"),
                b"regular file blocking Sub/Remote.nom",
            )
            .expect("create parent file obstacle");
            let _ = simulator
                .remote()
                .put_object("Sub/Remote.nom", &local_bytes, PutCondition::IfNoneMatch)
                .expect("seed Sub/Remote.nom");

            let cycle = simulator
                .sync_device("device-a")
                .expect("detect DuplicateEntityId");
            let conflict = cycle
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::DuplicateEntityId)
                .expect("DuplicateEntityId persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");

            let resolved = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepBoth,
                });
            assert!(
                resolved.is_ok(),
                "KeepBoth must fall back when remote_path parent is a regular file: {resolved:?}"
            );
            assert_healthy_index(&simulator, "device-a");
        }

        // Subtest D: First deterministic conflict-copy candidate occupied by a directory must advance to -2.
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("keep-both-copy-candidate-dir");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Doc.nom",
                    vec![text_block("b001", "Local", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Doc.nom");
            let remote_source = "NOM 1.0.0\n\ndocument zzzzzzzzz2 2026-06-10T10:01:00Z {\n    doc_spec 0.1.0\n    text b001 2026-06-10T10:01:00Z {\n        body \"Remote\"\n    }\n}\n";
            let first_candidate = stratomicon_core::build_unique_conflict_copy_path(
                "Notes/Doc.nom",
                remote_source.as_bytes(),
                |_| false,
            )
            .expect("first deterministic copy path");
            fs::create_dir_all(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .vault_dir()
                    .join(&first_candidate),
            )
            .expect("occupy first copy candidate with directory");
            let _ = simulator
                .remote()
                .put_object(
                    "Notes/Doc.nom",
                    remote_source.as_bytes(),
                    PutCondition::IfNoneMatch,
                )
                .expect("seed remote Doc.nom");

            let cycle = simulator
                .sync_device("device-a")
                .expect("detect EntityMismatch");
            let conflict = cycle
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::EntityMismatch)
                .expect("EntityMismatch persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");

            let resolved = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepBoth,
                })
                .expect("KeepBoth must fall back to -2 when first candidate is a directory");
            assert!(
                resolved
                    .conflict_copy_path
                    .as_deref()
                    .is_some_and(|path| path.contains("-2.nom")),
                "expected -2 fallback copy path, got {:?}",
                resolved.conflict_copy_path
            );
            assert_healthy_index(&simulator, "device-a");
        }

        // Subtest E: When local file was deleted before resolution, KeepBoth must be rejected
        // cleanly without creating a conflict copy or deleting the remote file on next sync.
        {
            let (_temp, mut simulator) = strict_two_device_simulator("keep-both-absent-local");
            let created = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Plan.nom",
                    vec![text_block("b001", "Base", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Plan.nom");
            let entity_id = created.file.entity.id.clone();
            let _ = simulator.sync_device("device-a").expect("push base");
            let _ = simulator.sync_device("device-b").expect("pull base");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_id, "b001", body_patch("Remote A"))
                .expect("edit A");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .update_block(&entity_id, "b001", body_patch("Local B"))
                .expect("edit B");
            let _ = simulator.sync_device("device-a").expect("push A");
            let cycle = simulator
                .sync_device("device-b")
                .expect("detect BlockContentConflict");
            let conflict_id = cycle.conflicts[0].conflict_id.clone();

            // Delete local file on device-b before resolving.
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .core_mut()
                .delete_entity(&entity_id, None)
                .expect("delete local Plan.nom");

            let detail = simulator
                .device("device-b")
                .expect("device-b")
                .core()
                .get_sync_conflict(&conflict_id)
                .expect("detail");
            assert!(!detail.current_local_exists);
            assert!(
                !detail
                    .allowed_strategies
                    .contains(&SyncConflictResolutionStrategy::KeepBoth),
                "KeepBoth must not be offered when local file is absent: {:?}",
                detail.allowed_strategies
            );
            let result = simulator
                .device_mut("device-b")
                .expect("device-b")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id,
                    expected_revision: None,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepBoth,
                });
            assert!(
                matches!(result, Err(CoreError::SyncConflictInvalidInput)),
                "KeepBoth with absent local file must return SyncConflictInvalidInput, got {result:?}"
            );
            assert!(
                simulator
                    .device("device-b")
                    .expect("device-b")
                    .core()
                    .list_vault_files()
                    .expect("list files")
                    .is_empty(),
                "rejected KeepBoth must not create any conflict copy"
            );
        }
    }

    #[test]
    fn local_move_target_occupied_keep_remote_preserves_moved_entity_on_all_devices() {
        let (_temp, mut simulator) = strict_two_device_simulator("local-move-occupied-keep-remote");
        let document_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/Old.nom",
                vec![text_block("b001", "Entity A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create Old.nom");
        let entity_a = document_a.file.entity.id.clone();
        let _ = simulator.sync_device("device-a").expect("push A");
        let _ = simulator.sync_device("device-b").expect("pull B");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let document_b = simulator
            .device_mut("device-b")
            .expect("device-b")
            .create_entity(&document_create_request(
                "Notes/Taken.nom",
                vec![text_block("b001", "Entity B", utc("2026-06-10T10:01:00Z"))],
            ))
            .expect("create remote Taken.nom");
        let entity_b = document_b.file.entity.id.clone();
        let _ = simulator.sync_device("device-b").expect("push Taken.nom");

        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/Taken.nom")
            .expect("local move to Taken.nom");
        let cycle = simulator
            .sync_device("device-a")
            .expect("detect local-move PathConflict");
        let conflict = cycle
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::PathConflict)
            .expect("PathConflict persisted");
        let detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict.conflict_id)
            .expect("detail");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict.conflict_id.clone(),
                expected_revision: detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepRemote,
            })
            .expect("resolve local-move collision KeepRemote");

        let followup_a = simulator.sync_device("device-a").expect("sync A");
        assert!(
            followup_a.conflicts.is_empty(),
            "KeepRemote follow-up must converge cleanly: {followup_a:?}"
        );
        assert!(
            simulator
                .remote()
                .get_object("Notes/Old.nom")
                .expect("remote Old.nom")
                .is_some(),
            "KeepRemote must not delete Notes/Old.nom from remote"
        );
        let followup_b = simulator.sync_device("device-b").expect("sync B");
        assert!(
            followup_b.conflicts.is_empty(),
            "device-b must converge cleanly: {followup_b:?}"
        );
        assert_eq!(
            simulator
                .device("device-a")
                .expect("device-a")
                .get_entity(&entity_a)
                .expect("entity A restored on device-a")
                .relative_path,
            "Notes/Old.nom"
        );
        assert_eq!(
            simulator
                .device("device-a")
                .expect("device-a")
                .get_entity(&entity_b)
                .expect("entity B kept on device-a")
                .relative_path,
            "Notes/Taken.nom"
        );
        assert_eq!(
            simulator
                .device("device-b")
                .expect("device-b")
                .get_entity(&entity_a)
                .expect("entity A preserved on device-b")
                .relative_path,
            "Notes/Old.nom"
        );
        assert_healthy_index(&simulator, "device-a");
        assert_healthy_index(&simulator, "device-b");
    }

    #[test]
    fn local_move_destination_rollback_and_corrupt_remote_resolve_without_loop() {
        // Subcase A: SyncGenerationRollback at local move destination resolved with KeepLocal and KeepRemote.
        for strategy in [
            SyncConflictResolutionStrategy::KeepLocal,
            SyncConflictResolutionStrategy::KeepRemote,
        ] {
            let (_temp, mut simulator) = strict_two_device_simulator(&format!(
                "local-move-dest-rollback-{}",
                strategy.as_str()
            ));
            let created = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Old.nom",
                    vec![text_block("b001", "v1 older", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Old.nom");
            let entity_id = created.file.entity.id.clone();
            let older_bytes = simulator
                .device("device-a")
                .expect("device-a")
                .read_vault_file_bytes("Notes/Old.nom")
                .expect("read older bytes");

            let _ = simulator.advance_all_clocks(Duration::from_mins(5));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_id, "b001", body_patch("v2 newer"))
                .expect("update Old.nom");
            let _ = simulator.sync_device("device-a").expect("push v2");

            let _ = simulator
                .remote()
                .put_object("Notes/New.nom", &older_bytes, PutCondition::IfNoneMatch)
                .expect("seed older remote destination");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_id, "Notes/New.nom")
                .expect("move local Old.nom -> New.nom");

            let cycle = simulator
                .sync_device("device-a")
                .expect("detect SyncGenerationRollback at move dest");
            let conflict = cycle
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::SyncGenerationRollback)
                .expect("SyncGenerationRollback persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy,
                })
                .expect("resolve rollback at move dest");

            let followup = simulator.sync_device("device-a").expect("follow-up sync");
            assert!(
                followup.conflicts.is_empty(),
                "local-move destination rollback ({}) must not loop infinitely: {followup:?}",
                strategy.as_str()
            );
            assert!(
                simulator
                    .remote()
                    .get_object("Notes/Old.nom")
                    .expect("remote Old.nom")
                    .is_none(),
                "stale remote Notes/Old.nom must be deleted after {}",
                strategy.as_str()
            );
            assert!(
                simulator
                    .remote()
                    .get_object("Notes/New.nom")
                    .expect("remote New.nom")
                    .is_some(),
                "remote Notes/New.nom must converge after {}",
                strategy.as_str()
            );
            assert_healthy_index(&simulator, "device-a");
        }

        // Subcase B: CorruptRemoteFile at local move destination resolved with KeepLocal.
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("local-move-dest-corrupt-remote");
            let created = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Old.nom",
                    vec![text_block(
                        "b001",
                        "Valid local",
                        utc("2026-06-10T10:00:00Z"),
                    )],
                ))
                .expect("create Old.nom");
            let entity_id = created.file.entity.id.clone();
            let _ = simulator.sync_device("device-a").expect("push Old.nom");

            let _ = simulator
                .remote()
                .put_object("Notes/New.nom", b"not valid nom", PutCondition::IfNoneMatch)
                .expect("seed corrupt remote destination");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_id, "Notes/New.nom")
                .expect("move local Old.nom -> New.nom");

            let cycle = simulator
                .sync_device("device-a")
                .expect("detect CorruptRemoteFile at move dest");
            let conflict = cycle
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::CorruptRemoteFile)
                .expect("CorruptRemoteFile persisted");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve CorruptRemoteFile with KeepLocal");

            let followup = simulator.sync_device("device-a").expect("follow-up sync");
            assert!(
                followup.conflicts.is_empty(),
                "CorruptRemoteFile at local move destination must not loop: {followup:?}"
            );
            assert!(
                simulator
                    .remote()
                    .get_object("Notes/Old.nom")
                    .expect("remote Old.nom")
                    .is_none(),
                "stale remote Notes/Old.nom must be deleted"
            );
            let remote_new = simulator
                .remote()
                .get_object("Notes/New.nom")
                .expect("remote New.nom")
                .expect("New.nom present on remote");
            let remote_text = String::from_utf8(remote_new.bytes).expect("utf8");
            assert!(
                remote_text.contains("Valid local"),
                "remote Notes/New.nom must hold valid local document: {remote_text}"
            );
            assert_healthy_index(&simulator, "device-a");
        }
    }

    #[test]
    fn remote_move_entity_mismatch_keep_local_and_keep_both_converge_at_local_path() {
        for strategy in [
            SyncConflictResolutionStrategy::KeepLocal,
            SyncConflictResolutionStrategy::KeepBoth,
        ] {
            let (_temp, mut simulator) = strict_two_device_simulator(&format!(
                "remote-move-entity-mismatch-{}",
                strategy.as_str()
            ));
            let created = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Old.nom",
                    vec![text_block("b001", "Local doc", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Old.nom");
            let entity_id = created.file.entity.id.clone();
            let _ = simulator.sync_device("device-a").expect("push Old.nom");

            let old_etag = simulator
                .remote()
                .get_object("Notes/Old.nom")
                .expect("get remote Old.nom")
                .expect("exists")
                .meta
                .etag;
            let moved_task = format!(
                "NOM 1.0.0\n\ntask {entity_id} 2026-06-10T10:01:00Z {{\n    text b001 2026-06-10T10:01:00Z {{\n        body \"Remote task\"\n    }}\n}}\n"
            );
            simulator
                .remote()
                .delete_object("Notes/Old.nom", &old_etag)
                .expect("delete remote Old.nom");
            let _ = simulator
                .remote()
                .put_object(
                    "Notes/New.nom",
                    moved_task.as_bytes(),
                    PutCondition::IfNoneMatch,
                )
                .expect("put remote New.nom with task directive");

            let cycle = simulator
                .sync_device("device-a")
                .expect("detect EntityMismatch");
            let conflict = cycle
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::EntityMismatch)
                .expect("EntityMismatch persisted");
            assert_eq!(conflict.local_path.as_deref(), Some("Notes/Old.nom"));
            assert_eq!(conflict.remote_path.as_deref(), Some("Notes/New.nom"));

            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy,
                })
                .expect("resolve remote-move EntityMismatch");

            let followup = simulator.sync_device("device-a").expect("follow-up sync");
            assert!(
                followup.conflicts.is_empty(),
                "remote-move EntityMismatch ({}) must converge cleanly: {followup:?}",
                strategy.as_str()
            );
            assert!(
                simulator
                    .remote()
                    .get_object("Notes/Old.nom")
                    .expect("remote Old.nom")
                    .is_some(),
                "local document must be published at Notes/Old.nom for {}",
                strategy.as_str()
            );
            assert!(
                simulator
                    .remote()
                    .get_object("Notes/New.nom")
                    .expect("remote New.nom")
                    .is_none(),
                "superseded mismatched Notes/New.nom must be deleted for {}",
                strategy.as_str()
            );
            assert_eq!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .get_entity(&entity_id)
                    .expect("entity on device-a")
                    .file
                    .entity
                    .directive,
                "document"
            );
            assert_healthy_index(&simulator, "device-a");
        }
    }

    #[test]
    fn duplicate_entity_id_keep_remote_clears_discarded_baseline_id_without_false_rollback() {
        let (_temp, mut simulator) =
            strict_two_device_simulator("dup-entity-keep-remote-no-false-rollback");
        let created = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/Local.nom",
                vec![text_block("b001", "v1 older", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create Local.nom");
        let entity_id = created.file.entity.id.clone();
        let older_bytes = simulator
            .device("device-a")
            .expect("device-a")
            .read_vault_file_bytes("Notes/Local.nom")
            .expect("read older bytes");

        let _ = simulator.advance_all_clocks(Duration::from_mins(5));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_id, "b001", body_patch("v2 newer"))
            .expect("update Local.nom");
        let _ = simulator.sync_device("device-a").expect("push Local.nom");

        let _ = simulator
            .remote()
            .put_object("Notes/Remote.nom", &older_bytes, PutCondition::IfNoneMatch)
            .expect("seed duplicate remote file");

        let cycle = simulator
            .sync_device("device-a")
            .expect("detect DuplicateEntityId");
        let conflict = cycle
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::DuplicateEntityId)
            .expect("DuplicateEntityId persisted");
        assert_eq!(conflict.local_path.as_deref(), Some("Notes/Local.nom"));
        assert_eq!(conflict.remote_path.as_deref(), Some("Notes/Remote.nom"));

        let detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict.conflict_id)
            .expect("detail");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict.conflict_id.clone(),
                expected_revision: detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepRemote,
            })
            .expect("resolve DuplicateEntityId KeepRemote");

        let followup = simulator.sync_device("device-a").expect("follow-up sync");
        assert!(
            followup.conflicts.is_empty(),
            "DuplicateEntityId KeepRemote must not trigger false SyncGenerationRollback: {followup:?}"
        );
        assert!(
            simulator
                .remote()
                .get_object("Notes/Local.nom")
                .expect("remote Local.nom")
                .is_none(),
            "discarded remote Notes/Local.nom must be deleted cleanly"
        );
        assert!(
            simulator
                .remote()
                .get_object("Notes/Remote.nom")
                .expect("remote Remote.nom")
                .is_some(),
            "adopted remote Notes/Remote.nom must remain intact"
        );
        assert_eq!(
            simulator
                .device("device-a")
                .expect("device-a")
                .get_entity(&entity_id)
                .expect("adopted entity")
                .relative_path,
            "Notes/Remote.nom"
        );
        assert_healthy_index(&simulator, "device-a");
    }

    #[test]
    fn concurrent_local_and_remote_moves_into_same_path_preserve_second_entity_after_first_keep_local(
    ) {
        let (_temp, mut simulator) =
            strict_two_device_simulator("dual-move-same-dest-preserve-second");
        let document_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "a.nom",
                vec![text_block("a1", "Entity A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create a.nom");
        let document_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "b.nom",
                vec![text_block("b1", "Entity B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create b.nom");
        let entity_id_a = document_a.file.entity.id;
        let entity_id_b = document_b.file.entity.id;
        let _ = simulator.sync_device("device-a").expect("push init");
        let _ = simulator.sync_device("device-b").expect("pull init");

        // Device B moves b.nom (E2) -> c.nom and syncs; Device A moves a.nom (E1) -> c.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_id_b, "c.nom")
            .expect("move b -> c on B");
        let _ = simulator.sync_device("device-b").expect("push B move");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_id_a, "c.nom")
            .expect("move a -> c on A");

        // Cycle 1 detects both PathConflicts on c.nom (one for entity_id_a, one for entity_id_b).
        let cycle_one = simulator.sync_device("device-a").expect("cycle 1");
        let first_conflict = cycle_one
            .conflicts
            .iter()
            .find(|report| {
                report.kind == ConflictKind::PathConflict
                    && report.entity_id.as_deref() == Some(entity_id_a.as_str())
            })
            .expect("PathConflict for entity_id_a")
            .clone();

        // Resolve only the first conflict with KeepLocal and run Cycle 2 before resolving the second.
        let detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&first_conflict.conflict_id)
            .expect("detail");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: first_conflict.conflict_id,
                expected_revision: detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve first PathConflict KeepLocal");

        let cycle_two = simulator.sync_device("device-a").expect("cycle 2");
        assert!(
            simulator
                .device("device-a")
                .expect("device-a")
                .vault_dir()
                .join("b.nom")
                .is_file(),
            "Entity B at b.nom must never be silently deleted on Cycle 2: {cycle_two:?}"
        );
        assert!(
            simulator
                .device("device-a")
                .expect("device-a")
                .get_entity(&entity_id_b)
                .is_ok(),
            "Entity B must remain intact locally"
        );
        let second_conflict = cycle_two
            .conflicts
            .iter()
            .find(|report| {
                report.kind == ConflictKind::PathConflict
                    && report.entity_id.as_deref() == Some(entity_id_b.as_str())
            })
            .expect("PathConflict for entity_id_b must remain active")
            .clone();

        // Resolving the second conflict with KeepLocal must converge both entities losslessly.
        let second_detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&second_conflict.conflict_id)
            .expect("second detail");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: second_conflict.conflict_id,
                expected_revision: second_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve second PathConflict KeepLocal");
        let cycle_three = simulator.sync_device("device-a").expect("cycle 3");
        assert!(
            cycle_three.conflicts.is_empty(),
            "cycle 3 must converge cleanly: {cycle_three:?}"
        );
        let _ = simulator.sync_device("device-b").expect("sync B");
        assert!(simulator
            .device("device-b")
            .expect("device-b")
            .get_entity(&entity_id_a)
            .is_ok());
        assert!(simulator
            .device("device-b")
            .expect("device-b")
            .get_entity(&entity_id_b)
            .is_ok());
        assert_healthy_index(&simulator, "device-a");
        assert_healthy_index(&simulator, "device-b");
    }

    #[test]
    fn remote_move_entity_directive_mismatch_keep_local_converges_when_remote_path_in_baseline() {
        let (_temp, mut simulator) =
            strict_two_device_simulator("remote-move-directive-baseline-dest-keep-local");
        let source_document = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "move_src.nom",
                vec![text_block("b1", "Local doc", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create move_src.nom");
        let occupied_document = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "move_dst.nom",
                vec![text_block("b2", "Retired doc", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create move_dst.nom");
        let entity_id = source_document.file.entity.id;
        let retired_entity_id = occupied_document.file.entity.id;
        let _ = simulator.sync_device("device-a").expect("push init");

        // Local deletes move_dst.nom (leaving move_dst.nom anchored in baseline.entries), while
        // remote moves move_src.nom -> move_dst.nom with a mutated directive `note`.
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .delete_entity(&retired_entity_id)
            .expect("delete move_dst.nom locally");
        let remote = simulator.remote();
        let source_etag = remote
            .get_object("move_src.nom")
            .expect("get move_src")
            .expect("exists")
            .meta
            .etag;
        let dest_etag = remote
            .get_object("move_dst.nom")
            .expect("get move_dst")
            .expect("exists")
            .meta
            .etag;
        let moved_note = format!(
            "NOM 1.0.0\n\nnote {entity_id} 2026-06-10T10:01:00Z {{\n    text b1 2026-06-10T10:01:00Z {{\n        body \"Remote note\"\n    }}\n}}\n"
        );
        let _ = remote
            .put_object(
                "move_dst.nom",
                moved_note.as_bytes(),
                PutCondition::IfMatch(dest_etag),
            )
            .expect("replace move_dst.nom with mutated directive note");
        remote
            .delete_object("move_src.nom", &source_etag)
            .expect("delete remote move_src.nom");

        let cycle_one = simulator.sync_device("device-a").expect("cycle 1");
        let conflict = cycle_one
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::EntityMismatch)
            .expect("EntityMismatch detected")
            .clone();
        let detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict.conflict_id)
            .expect("detail");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict.conflict_id,
                expected_revision: detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve EntityMismatch KeepLocal");

        let cycle_two = simulator.sync_device("device-a").expect("cycle 2");
        assert!(
            cycle_two.conflicts.is_empty(),
            "KeepLocal on remote-move EntityMismatch must converge via fast path: {cycle_two:?}"
        );
        assert_eq!(
            simulator
                .device("device-a")
                .expect("device-a")
                .get_entity(&entity_id)
                .expect("entity on device-a")
                .file
                .entity
                .directive,
            "document"
        );
        assert_healthy_index(&simulator, "device-a");
    }

    #[test]
    fn remote_move_cycle_deletion_conflict_keep_local_converges_without_loop() {
        let (_temp, mut simulator) =
            strict_two_device_simulator("remote-cycle-deletion-keep-local");
        let document_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "a.nom",
                vec![text_block("b1", "Base A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create a.nom");
        let document_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "b.nom",
                vec![text_block("b2", "Base B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create b.nom");
        let entity_id_a = document_a.file.entity.id;
        let entity_id_b = document_b.file.entity.id;
        let _ = simulator.sync_device("device-a").expect("push init");
        let _ = simulator.sync_device("device-b").expect("pull init");

        // Device B swaps a.nom <-> b.nom and deletes block b1 from entity_id_a.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_id_a, "tmp.nom")
            .expect("a -> tmp");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_id_b, "a.nom")
            .expect("b -> a");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_id_a, "b.nom")
            .expect("tmp -> b");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_block(&entity_id_a, "b1")
            .expect("delete b1 on B");
        let _ = simulator.sync_device("device-b").expect("push swap B");

        // Device A edits b1 in a.nom -> DeletionConflict during remote rename cycle.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_id_a, "b1", body_patch("Kept local edit"))
            .expect("edit b1 on A");
        let cycle_one = simulator.sync_device("device-a").expect("cycle 1");
        let conflict = cycle_one
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::DeletionConflict)
            .expect("DeletionConflict in remote swap cycle")
            .clone();

        let detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict.conflict_id)
            .expect("detail");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict.conflict_id,
                expected_revision: detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve cycle DeletionConflict KeepLocal");

        let cycle_two = simulator.sync_device("device-a").expect("cycle 2");
        assert!(
            cycle_two.conflicts.is_empty(),
            "KeepLocal on remote swap DeletionConflict must converge cleanly: {cycle_two:?}"
        );
        let final_b = String::from_utf8(
            simulator
                .device("device-a")
                .expect("device-a")
                .read_vault_file_bytes("b.nom")
                .expect("read b.nom"),
        )
        .expect("utf8");
        assert!(
            final_b.contains("Kept local edit"),
            "resolved b.nom must keep local edit: {final_b}"
        );
        assert_healthy_index(&simulator, "device-a");
    }

    #[test]
    fn remote_move_rollback_when_local_also_moved_exposes_real_local_file_and_resolves() {
        struct NoGenRemote<R>(R);

        impl<R: SyncRemote> SyncRemote for NoGenRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.0.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.0.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.0.put_object(path, bytes, condition)
            }

            fn delete_object(&self, path: &str, expected: &RemoteEtag) -> Result<(), RemoteError> {
                self.0.delete_object(path, expected)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                Ok(None)
            }
        }

        for strategy in [
            SyncConflictResolutionStrategy::KeepRemote,
            SyncConflictResolutionStrategy::KeepLocal,
        ] {
            let (_temp, mut simulator) = strict_two_device_simulator(&format!(
                "move-rollback-local-moved-{}",
                strategy.as_str()
            ));
            let created = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "v1.nom",
                    vec![text_block("b1", "v1", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create v1.nom");
            let entity_id = created.file.entity.id;
            let remote = NoGenRemote(simulator.remote().device_client("device-a"));
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("sync v1");
            let snapshot_v1 = simulator.capture_remote_snapshot().expect("capture S1");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_id, "v2.nom")
                .expect("move v1 -> v2");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_id, "b1", body_patch("v2"))
                .expect("update v2");
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("sync v2");

            // Move locally v2.nom -> v3.nom and restore remote backup to S1 (v1.nom).
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_id, "v3.nom")
                .expect("move v2 -> v3");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_id, "b1", body_patch("v3"))
                .expect("update v3");
            simulator
                .restore_remote_snapshot(&snapshot_v1)
                .expect("restore S1");

            let cycle = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("detect remote-move rollback");
            let conflict = cycle
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::SyncGenerationRollback)
                .expect("SyncGenerationRollback detected");

            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            assert!(
                detail.current_local_exists,
                "live local file at v3.nom must be visible in conflict detail"
            );
            assert_eq!(detail.local.path.as_deref(), Some("v3.nom"));
            assert!(detail
                .allowed_strategies
                .contains(&SyncConflictResolutionStrategy::KeepBoth));

            let resolution = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy,
                });
            assert!(
                resolution.is_ok(),
                "strategy {} must resolve without DuplicateEntityId: {resolution:?}",
                strategy.as_str()
            );

            let followup = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("follow-up sync");
            assert!(
                followup.conflicts.is_empty(),
                "follow-up sync after {} must converge cleanly: {followup:?}",
                strategy.as_str()
            );
            let expected_path = match strategy {
                SyncConflictResolutionStrategy::KeepRemote => "v1.nom",
                _ => "v3.nom",
            };
            assert_eq!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .get_entity(&entity_id)
                    .expect("entity on device-a")
                    .relative_path,
                expected_path
            );
            assert_healthy_index(&simulator, "device-a");
        }
    }

    #[test]
    fn local_swap_deletion_conflict_resolution_must_not_corrupt_peer_baseline_or_trigger_false_rollback(
    ) {
        for strategy in [
            SyncConflictResolutionStrategy::KeepLocal,
            SyncConflictResolutionStrategy::KeepRemote,
            SyncConflictResolutionStrategy::KeepBoth,
        ] {
            let (_temp, mut simulator) =
                strict_two_device_simulator(&format!("swap-conflict-{}", strategy.as_str()));
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("b1", "Base A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A");
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/B.nom",
                    vec![text_block("b2", "Base B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B");
            let entity_id_a = entity_a.file.entity.id.clone();
            let entity_id_b = entity_b.file.entity.id.clone();
            let _ = simulator.sync_device("device-a").expect("push base");
            let _ = simulator.sync_device("device-b").expect("pull base");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let device_a = simulator.device_mut("device-a").expect("device-a");
            let _ = device_a
                .move_entity(&entity_id_a, "Notes/SwapTmp.nom")
                .expect("stage A");
            let _ = device_a
                .move_entity(&entity_id_b, "Notes/A.nom")
                .expect("move B to A");
            let _ = device_a
                .move_entity(&entity_id_a, "Notes/B.nom")
                .expect("move A to B");
            let _ = device_a
                .update_block(&entity_id_a, "b1", body_patch("Local A edit"))
                .expect("edit A locally");

            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .delete_block(&entity_id_a, "b1")
                .expect("delete b1 on B");
            let _ = simulator.sync_device("device-b").expect("push B deletion");

            let cycle_one = simulator
                .sync_device("device-a")
                .expect("detect swap deletion conflict");
            let conflict = cycle_one
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::DeletionConflict)
                .expect("DeletionConflict from local swap");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("get conflict detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy,
                })
                .expect("resolve swap deletion conflict");

            let cycle_two = simulator.sync_device("device-a").expect("follow-up sync A");
            assert!(
                cycle_two.conflicts.is_empty(),
                "expected clean convergence for {strategy:?}, got {cycle_two:?}"
            );
            let cycle_two_b = simulator.sync_device("device-b").expect("follow-up sync B");
            assert!(
                cycle_two_b.conflicts.is_empty(),
                "expected zero conflicts on device-b for {strategy:?}, got {cycle_two_b:?}"
            );
            simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("vaults converged");
            assert_healthy_index(&simulator, "device-a");
            assert_healthy_index(&simulator, "device-b");
        }
    }

    #[test]
    fn remote_swap_rollback_conflict_resolution_must_not_corrupt_peer_baseline() {
        for strategy in [
            SyncConflictResolutionStrategy::KeepLocal,
            SyncConflictResolutionStrategy::KeepRemote,
        ] {
            let (_temp, mut simulator) =
                strict_two_device_simulator(&format!("remote-swap-rollback-{}", strategy.as_str()));
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("b1", "Base A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A");
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/B.nom",
                    vec![text_block("b2", "Base B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B");
            let entity_id_a = entity_a.file.entity.id.clone();
            let entity_id_b = entity_b.file.entity.id.clone();
            let stale_bytes_a = entity_a.raw_nom.as_bytes().to_vec();
            let bytes_b = entity_b.raw_nom.as_bytes().to_vec();

            let remote = SimulatedRemote::with_default_clock();
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("initial sync");

            let _ = simulator.advance_all_clocks(Duration::from_mins(2));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_id_a, "b1", body_patch("Updated A"))
                .expect("update A");
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("sync updated A");

            let remote_a = remote
                .get_object("Notes/A.nom")
                .expect("get remote A")
                .expect("remote A exists");
            let remote_b = remote
                .get_object("Notes/B.nom")
                .expect("get remote B")
                .expect("remote B exists");
            let _ = remote
                .put_object(
                    "Notes/A.nom",
                    &bytes_b,
                    PutCondition::IfMatch(remote_a.meta.etag),
                )
                .expect("swap B onto remote A");
            let _ = remote
                .put_object(
                    "Notes/B.nom",
                    &stale_bytes_a,
                    PutCondition::IfMatch(remote_b.meta.etag),
                )
                .expect("swap regressed A onto remote B");

            let cycle_one = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("detect remote swap rollback");
            let conflict = cycle_one
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::SyncGenerationRollback)
                .expect("SyncGenerationRollback during remote swap");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("get conflict detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy,
                })
                .expect("resolve remote swap rollback");

            let cycle_two = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("follow-up sync after remote swap rollback");
            assert!(
                cycle_two.conflicts.is_empty(),
                "expected clean convergence for {strategy:?}, got {cycle_two:?}"
            );
            assert_eq!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .get_entity(&entity_id_a)
                    .expect("entity A")
                    .relative_path,
                "Notes/B.nom"
            );
            assert_eq!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .get_entity(&entity_id_b)
                    .expect("entity B")
                    .relative_path,
                "Notes/A.nom"
            );
            assert_healthy_index(&simulator, "device-a");
        }
    }

    #[test]
    fn divergent_path_conflict_keep_both_with_occupied_remote_path_must_converge_without_duplicate_ids(
    ) {
        let (_temp, mut simulator) = strict_two_device_simulator("path-keep-both-occupied-remote");
        let created = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/Origin.nom",
                vec![text_block("b1", "Shared", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create origin");
        let entity_id = created.file.entity.id.clone();
        let _ = simulator.sync_device("device-a").expect("push base");
        let _ = simulator.sync_device("device-b").expect("pull base");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let device_a = simulator.device_mut("device-a").expect("device-a");
        let _ = device_a
            .move_entity(&entity_id, "Notes/LocalDest.nom")
            .expect("move locally");
        let occupant = device_a
            .create_entity(&document_create_request(
                "Notes/RemoteDest.nom",
                vec![text_block(
                    "b3",
                    "Unrelated local",
                    utc("2026-06-10T10:01:00Z"),
                )],
            ))
            .expect("create local occupant at RemoteDest");
        let occupant_id = occupant.file.entity.id.clone();

        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_id, "Notes/RemoteDest.nom")
            .expect("move remotely");
        let _ = simulator.sync_device("device-b").expect("push remote move");

        let cycle_one = simulator
            .sync_device("device-a")
            .expect("detect divergent PathConflict");
        let conflict = cycle_one
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::PathConflict)
            .expect("divergent PathConflict");
        let detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict.conflict_id)
            .expect("get conflict detail");
        let resolved = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict.conflict_id.clone(),
                expected_revision: detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepBoth,
            })
            .expect("resolve KeepBoth");
        assert_ne!(
            resolved.conflict_copy_path.as_deref(),
            Some("Notes/RemoteDest.nom")
        );

        let cycle_two_a = simulator
            .sync_device("device-a")
            .expect("sync A after KeepBoth");
        assert!(
            cycle_two_a.conflicts.is_empty(),
            "expected zero conflicts on device-a: {cycle_two_a:?}"
        );
        let cycle_two_b = simulator
            .sync_device("device-b")
            .expect("sync B after KeepBoth");
        assert!(
            cycle_two_b.conflicts.is_empty(),
            "expected zero conflicts on device-b: {cycle_two_b:?}"
        );
        simulator
            .verify_vaults_converged("device-a", "device-b")
            .expect("vaults converged");
        assert_eq!(
            simulator
                .device("device-b")
                .expect("device-b")
                .get_entity(&entity_id)
                .expect("entity moved on B")
                .relative_path,
            "Notes/LocalDest.nom"
        );
        assert_eq!(
            simulator
                .device("device-b")
                .expect("device-b")
                .get_entity(&occupant_id)
                .expect("occupant synced to B")
                .relative_path,
            "Notes/RemoteDest.nom"
        );
        assert_healthy_index(&simulator, "device-a");
        assert_healthy_index(&simulator, "device-b");
    }

    struct RacingRemoteMovePutWrapper {
        alias_source_etag: Option<RemoteEtag>,
        alias_target_etag: Option<RemoteEtag>,
        injected: AtomicBool,
        inner: SimulatedRemote,
        occupant_bytes: Vec<u8>,
        target_path: String,
        vault_dir: PathBuf,
    }

    impl RacingRemoteMovePutWrapper {
        fn translate_out(&self, etag: RemoteEtag) -> RemoteEtag {
            if let (Some(source), Some(target)) = (&self.alias_source_etag, &self.alias_target_etag)
            {
                if &etag == source {
                    return target.clone();
                }
            }
            etag
        }

        fn translate_in(&self, etag: RemoteEtag) -> RemoteEtag {
            if let (Some(source), Some(target)) = (&self.alias_source_etag, &self.alias_target_etag)
            {
                if &etag == target {
                    return source.clone();
                }
            }
            etag
        }
    }

    impl SyncRemote for RacingRemoteMovePutWrapper {
        fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
            let mut objects = self.inner.list_objects()?;
            for meta in &mut objects {
                if meta.path == self.target_path {
                    meta.etag = self.translate_out(meta.etag.clone());
                }
            }
            Ok(objects)
        }

        fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
            let mut object = self.inner.get_object(path)?;
            if path == self.target_path {
                if let Some(ref mut found) = object {
                    found.meta.etag = self.translate_out(found.meta.etag.clone());
                }
            }
            Ok(object)
        }

        fn put_object(
            &self,
            path: &str,
            bytes: &[u8],
            condition: PutCondition,
        ) -> Result<RemoteEtag, RemoteError> {
            let forwarded_condition = match condition {
                PutCondition::IfMatch(etag) if path == self.target_path => {
                    PutCondition::IfMatch(self.translate_in(etag))
                }
                other => other,
            };
            let new_etag = self.inner.put_object(path, bytes, forwarded_condition)?;
            if path == self.target_path && !self.injected.swap(true, Ordering::SeqCst) {
                let target_file = self.vault_dir.join(path);
                if let Some(parent) = target_file.parent() {
                    fs::create_dir_all(parent).expect("create colliding parent dir");
                }
                fs::write(&target_file, &self.occupant_bytes)
                    .expect("inject concurrent local occupant file after off-lock PUT");
            }
            Ok(new_etag)
        }

        fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
            let forwarded = if path == self.target_path {
                self.translate_in(expected_etag.clone())
            } else {
                expected_etag.clone()
            };
            self.inner.delete_object(path, &forwarded)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    #[test]
    fn handle_remote_move_target_exists_after_put_must_record_committed_remote_bytes() {
        for (label, preserve_etag_fast_path) in [
            ("remote-move-race-fast-path", true),
            ("remote-move-race-merge-path", false),
        ] {
            let (_temp, mut simulator) = strict_two_device_simulator(label);
            let created = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("b1", "Base", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A");
            let entity_id = created.file.entity.id.clone();

            let remote = SimulatedRemote::with_default_clock();
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("initial sync");
            let initial_remote_a = remote
                .get_object("Notes/A.nom")
                .expect("get remote A")
                .expect("remote A exists");
            let base_etag = initial_remote_a.meta.etag.clone();

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_id, "b1", body_patch("Local edit"))
                .expect("edit A locally");

            let remote_moved_bytes = if preserve_etag_fast_path {
                initial_remote_a.bytes.clone()
            } else {
                format!(
                    "NOM 1.0.0\n\ndocument {entity_id} 2026-06-10T10:01:00Z {{\n    doc_spec 0.1.0\n\n    text b1 2026-06-10T10:00:00Z {{\n        body \"Base\"\n    }}\n\n    text b2 2026-06-10T10:01:00Z {{\n        body \"Remote B2\"\n    }}\n}}\n"
                )
                .into_bytes()
            };
            let moved_remote_etag = remote
                .put_object(
                    "Notes/B.nom",
                    &remote_moved_bytes,
                    PutCondition::IfNoneMatch,
                )
                .expect("create remote B");
            remote
                .delete_object("Notes/A.nom", &base_etag)
                .expect("delete remote A");

            let vault_dir = simulator
                .device("device-a")
                .expect("device-a")
                .vault_dir()
                .to_path_buf();
            let occupant_bytes =
                b"NOM 1.0.0\n\ndocument 9oCcUpAnT1 2026-06-10T10:01:30Z {\n    doc_spec 0.1.0\n\n    text b9 2026-06-10T10:01:30Z {\n        body \"Unrelated occupant\"\n    }\n}\n"
                    .to_vec();
            let racing_remote = RacingRemoteMovePutWrapper {
                alias_source_etag: preserve_etag_fast_path.then_some(moved_remote_etag),
                alias_target_etag: preserve_etag_fast_path.then_some(base_etag),
                injected: AtomicBool::new(false),
                inner: remote.clone(),
                occupant_bytes,
                target_path: "Notes/B.nom".to_owned(),
                vault_dir,
            };

            let cycle_one = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &racing_remote,
                )
                .expect("sync hits TargetPathExists after off-lock PUT");
            let conflict = cycle_one
                .conflicts
                .iter()
                .find(|report| report.kind == ConflictKind::PathConflict)
                .expect("PathConflict recorded on TargetPathExists");

            let remote_after_put = remote
                .get_object("Notes/B.nom")
                .expect("get remote B")
                .expect("remote B exists");
            let expected_remote_revision =
                Revision::from_bytes(&remote_after_put.bytes).into_string();
            assert_eq!(
                conflict.remote_revision.as_deref(),
                Some(expected_remote_revision.as_str()),
                "conflict remote_revision must match post-PUT remote bytes for {label}"
            );

            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("get conflict detail");
            assert!(
                detail
                    .remote
                    .text
                    .as_deref()
                    .expect("remote text")
                    .contains("Local edit"),
                "conflict remote snapshot must retain committed Local edit for {label}"
            );

            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepRemote,
                })
                .expect("resolve KeepRemote");

            let followup = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("follow-up sync");
            assert!(
                followup.conflicts.is_empty(),
                "expected clean follow-up sync for {label}: {followup:?}"
            );
            let local_after_followup = simulator
                .device("device-a")
                .expect("device-a")
                .read_vault_file_bytes("Notes/B.nom")
                .expect("read local B");
            let remote_after_followup = remote
                .get_object("Notes/B.nom")
                .expect("get remote B after follow-up")
                .expect("remote B exists")
                .bytes;
            assert_eq!(
                local_after_followup, remote_after_followup,
                "local and remote Notes/B.nom must not silently diverge for {label}"
            );
            assert_healthy_index(&simulator, "device-a");
        }
    }

    #[test]
    fn keep_remote_allows_case_only_rename_on_case_insensitive_filesystems() {
        let (_temp, mut simulator) = strict_two_device_simulator("keep-remote-case-only");
        let created = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "notes/plan.nom",
                vec![text_block("b1", "Base", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create plan.nom");
        let entity_id = created.file.entity.id.clone();
        let _ = simulator.sync_device("device-a").expect("push base");
        let _ = simulator.sync_device("device-b").expect("pull base");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_id, "b1", body_patch("Local edit"))
            .expect("edit on A");
        let device_b = simulator.device_mut("device-b").expect("device-b");
        let _ = device_b
            .move_entity(&entity_id, "notes/Plan.nom")
            .expect("case-only rename on B");
        let _ = device_b
            .delete_block(&entity_id, "b1")
            .expect("delete block on B");
        let _ = simulator.sync_device("device-b").expect("push B");

        let cycle = simulator
            .sync_device("device-a")
            .expect("detect DeletionConflict");
        let conflict = cycle
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::DeletionConflict)
            .expect("DeletionConflict on case-only remote move");
        let detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict.conflict_id)
            .expect("get conflict detail");

        let resolved = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict.conflict_id.clone(),
                expected_revision: detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepRemote,
            });
        assert!(
            resolved.is_ok(),
            "KeepRemote must allow case-only rename on NTFS/FUSE: {resolved:?}"
        );
        let followup = simulator.sync_device("device-a").expect("follow-up sync A");
        assert!(
            followup.conflicts.is_empty(),
            "expected zero conflicts after KeepRemote case-only rename: {followup:?}"
        );
        simulator
            .verify_vaults_converged("device-a", "device-b")
            .expect("vaults converged");
        assert_healthy_index(&simulator, "device-a");
    }

    struct FlakyPostCycleGenerationRemote {
        generation_calls: AtomicU64,
        inner: SimulatedRemote,
    }

    impl SyncRemote for FlakyPostCycleGenerationRemote {
        fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
            self.inner.list_objects()
        }

        fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
            self.inner.get_object(path)
        }

        fn put_object(
            &self,
            path: &str,
            bytes: &[u8],
            condition: PutCondition,
        ) -> Result<RemoteEtag, RemoteError> {
            self.inner.put_object(path, bytes, condition)
        }

        fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
            self.inner.delete_object(path, expected_etag)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            let call_number = self.generation_calls.fetch_add(1, Ordering::SeqCst);
            if call_number == 1 {
                return Err(RemoteError::Unavailable {
                    message: "transient disconnect".to_owned(),
                });
            }
            self.inner.sync_generation()
        }
    }

    #[test]
    fn post_cycle_sync_generation_error_must_persist_committed_baseline_and_conflicts() {
        let (_temp, mut simulator) = strict_two_device_simulator("post-cycle-gen-err");
        let created = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/Doc.nom",
                vec![text_block("b1", "v1", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create Doc");
        let entity_id = created.file.entity.id.clone();

        let remote = SimulatedRemote::with_default_clock();
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("initial clean sync");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_id, "b1", body_patch("v2"))
            .expect("edit b1 to v2");
        let corrupt_etag = remote
            .put_object("Bad.nom", b"not valid nom", PutCondition::IfNoneMatch)
            .expect("seed corrupt remote file");

        let flaky_remote = FlakyPostCycleGenerationRemote {
            generation_calls: AtomicU64::new(0),
            inner: remote.clone(),
        };
        let failed_cycle = SyncEngine::new().sync_once(
            simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut(),
            &flaky_remote,
        );
        assert!(
            matches!(
                failed_cycle,
                Err(SyncError::Remote(RemoteError::Unavailable { .. }))
            ),
            "expected Unavailable from post-cycle sync_generation, got {failed_cycle:?}"
        );

        let persisted_conflicts = simulator
            .device("device-a")
            .expect("device-a")
            .list_sync_conflicts()
            .expect("list persisted conflicts");
        assert_eq!(
            persisted_conflicts.len(),
            1,
            "corrupt remote conflict detected during cycle must be persisted even when post-cycle sync_generation fails"
        );
        assert_eq!(persisted_conflicts[0].kind, ConflictKind::CorruptRemoteFile);
        assert_eq!(persisted_conflicts[0].relative_path, "Bad.nom");

        remote
            .delete_object("Bad.nom", &corrupt_etag)
            .expect("remove corrupt remote file");
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .delete_block(&entity_id, "b1")
            .expect("delete b1 locally");

        let followup = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("follow-up sync against healthy remote");
        assert!(
            followup.conflicts.is_empty(),
            "committed v2 baseline must prevent spurious DeletionConflict on b1: {followup:?}"
        );
        assert_healthy_index(&simulator, "device-a");
    }

    #[test]
    fn divergent_path_conflict_peer_baseline_must_not_resurrect_deleted_entity() {
        for (label, strategy) in [
            ("keep-local", SyncConflictResolutionStrategy::KeepLocal),
            ("keep-both", SyncConflictResolutionStrategy::KeepBoth),
        ] {
            let (_temp, mut simulator) =
                strict_two_device_simulator(&format!("div-path-peer-del-{label}"));
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Origin.nom",
                    vec![text_block("b1", "Entity A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Entity A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/RemoteDest.nom",
                    vec![text_block("b2", "Entity B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Entity B")
                .file
                .entity
                .id;
            let _ = simulator.sync_device("device-a").expect("sync A initial");
            let _ = simulator.sync_device("device-b").expect("sync B initial");

            // Device B deletes Entity B and moves Entity A into Notes/RemoteDest.nom.
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .delete_entity(&entity_b)
                .expect("delete Entity B on B");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_a, "Notes/RemoteDest.nom")
                .expect("move Entity A to RemoteDest on B");
            let _ = simulator.sync_device("device-b").expect("sync B move+del");

            // Device A moves Entity A to Notes/LocalDest.nom and leaves Entity B untouched locally.
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/LocalDest.nom")
                .expect("move Entity A to LocalDest on A");
            let cycle_a = simulator.sync_device("device-a").expect("sync A conflict");
            let conflict = cycle_a
                .conflicts
                .iter()
                .find(|report| {
                    report.kind == ConflictKind::PathConflict
                        && report.entity_id.as_deref() == Some(entity_a.as_str())
                })
                .expect("PathConflict recorded for Entity A");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("load PathConflict detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy,
                })
                .expect("resolve PathConflict");

            let followup_a = simulator.sync_device("device-a").expect("follow-up sync A");
            assert!(
                followup_a.conflicts.is_empty(),
                "[{label}] follow-up sync A must converge cleanly without conflicts: {followup_a:?}"
            );
            assert!(
                simulator
                    .remote()
                    .get_object("Notes/RemoteDest.nom")
                    .expect("inspect remote RemoteDest")
                    .is_none(),
                "[{label}] peer-deleted Entity B must NOT be resurrected onto remote at Notes/RemoteDest.nom"
            );
            assert!(
                !simulator
                    .device("device-a")
                    .expect("device-a")
                    .vault_dir()
                    .join("Notes/RemoteDest.nom")
                    .exists(),
                "[{label}] unmodified peer-deleted Entity B must be deleted locally on A"
            );
            let _ = simulator.sync_device("device-b").expect("follow-up sync B");
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("A and B must converge cleanly");
            assert_healthy_index(&simulator, "device-a");
            assert_healthy_index(&simulator, "device-b");
        }

        // Also verify that when Device A locally edited peer-deleted Entity B, resolving Entity A's
        // PathConflict preserves Entity B's baseline so follow-up sync raises FileEditDeleteConflict
        // instead of silently pushing/resurrecting Entity B onto remote.
        {
            let (_temp, mut simulator) = strict_two_device_simulator("div-path-peer-edit-del");
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Origin.nom",
                    vec![text_block("b1", "Entity A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Entity A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/RemoteDest.nom",
                    vec![text_block("b2", "Entity B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Entity B")
                .file
                .entity
                .id;
            let _ = simulator.sync_device("device-a").expect("sync A initial");
            let _ = simulator.sync_device("device-b").expect("sync B initial");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .delete_entity(&entity_b)
                .expect("delete Entity B on B");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_a, "Notes/RemoteDest.nom")
                .expect("move Entity A to RemoteDest on B");
            let _ = simulator.sync_device("device-b").expect("sync B");

            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/LocalDest.nom")
                .expect("move Entity A to LocalDest on A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_b, "b2", body_patch("Edited locally on A"))
                .expect("edit Entity B locally on A");
            let cycle_a = simulator.sync_device("device-a").expect("sync A conflict");
            let conflict = cycle_a
                .conflicts
                .iter()
                .find(|report| {
                    report.kind == ConflictKind::PathConflict
                        && report.entity_id.as_deref() == Some(entity_a.as_str())
                })
                .expect("PathConflict for Entity A");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve PathConflict via KeepLocal");

            let followup_a = simulator.sync_device("device-a").expect("follow-up sync A");
            assert!(
                followup_a.conflicts.iter().any(|report| {
                    report.kind == ConflictKind::FileEditDeleteConflict
                        && report.relative_path == "Notes/RemoteDest.nom"
                }),
                "locally edited peer-deleted Entity B must raise FileEditDeleteConflict, got {followup_a:?}"
            );
            assert!(
                simulator
                    .remote()
                    .get_object("Notes/RemoteDest.nom")
                    .expect("inspect remote RemoteDest")
                    .is_none(),
                "locally edited peer-deleted Entity B must NOT bypass FileEditDeleteConflict and push onto remote"
            );
            assert_healthy_index(&simulator, "device-a");
        }
    }

    #[test]
    fn chained_divergent_path_conflicts_resolved_in_chain_order_must_not_duplicate_ids() {
        for (label, first_strategy, second_strategy) in [
            (
                "keep-local-then-keep-local",
                SyncConflictResolutionStrategy::KeepLocal,
                SyncConflictResolutionStrategy::KeepLocal,
            ),
            (
                "keep-both-then-keep-remote",
                SyncConflictResolutionStrategy::KeepBoth,
                SyncConflictResolutionStrategy::KeepRemote,
            ),
            (
                "keep-remote-then-keep-local",
                SyncConflictResolutionStrategy::KeepRemote,
                SyncConflictResolutionStrategy::KeepLocal,
            ),
        ] {
            let (_temp, mut simulator) =
                strict_two_device_simulator(&format!("chained-div-path-{label}"));
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/B.nom",
                    vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B")
                .file
                .entity
                .id;
            let _ = simulator.sync_device("device-a").expect("initial sync A");
            let _ = simulator.sync_device("device-b").expect("initial sync B");

            // Device B shifts chain B -> RemoteB, A -> B.
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_b, "Notes/RemoteB.nom")
                .expect("move B -> RemoteB on B");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_a, "Notes/B.nom")
                .expect("move A -> B on B");
            let _ = simulator.sync_device("device-b").expect("sync B chain");

            // Device A moves both independently: A -> LocalA, B -> LocalB.
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/LocalA.nom")
                .expect("move A -> LocalA on A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_b, "Notes/LocalB.nom")
                .expect("move B -> LocalB on A");

            let cycle_a = simulator.sync_device("device-a").expect("sync A conflicts");
            let conflict_a = cycle_a
                .conflicts
                .iter()
                .find(|report| {
                    report.kind == ConflictKind::PathConflict
                        && report.entity_id.as_deref() == Some(entity_a.as_str())
                })
                .expect("PathConflict 1 for A");
            let conflict_b = cycle_a
                .conflicts
                .iter()
                .find(|report| {
                    report.kind == ConflictKind::PathConflict
                        && report.entity_id.as_deref() == Some(entity_b.as_str())
                })
                .expect("PathConflict 2 for B");

            // Resolve Conflict 1 (A) FIRST while Conflict 2 (B) still owns baseline["Notes/B.nom"].
            let detail_a = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict_a.conflict_id)
                .expect("detail A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict_a.conflict_id.clone(),
                    expected_revision: detail_a.current_local_revision,
                    merged_content: None,
                    strategy: first_strategy,
                })
                .expect("resolve Conflict 1 (A)");

            // Resolve Conflict 2 (B) SECOND.
            let detail_b = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict_b.conflict_id)
                .expect("detail B");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict_b.conflict_id.clone(),
                    expected_revision: detail_b.current_local_revision,
                    merged_content: None,
                    strategy: second_strategy,
                })
                .expect("resolve Conflict 2 (B)");

            let followup_a = simulator.sync_device("device-a").expect("follow-up sync A");
            assert!(
                followup_a.conflicts.is_empty(),
                "[{label}] follow-up sync A must converge without DuplicateEntityId/EntityMismatch: {followup_a:?}"
            );
            let followup_b = simulator.sync_device("device-b").expect("follow-up sync B");
            assert!(
                followup_b.conflicts.is_empty(),
                "[{label}] follow-up sync B must converge cleanly: {followup_b:?}"
            );
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("A and B must converge with unique entity IDs");
            assert_healthy_index(&simulator, "device-a");
            assert_healthy_index(&simulator, "device-b");
        }
    }

    #[test]
    fn anchored_local_move_target_collision_and_phase2_blocking_must_preserve_baselines() {
        // Part 1: Another local move (0_D -> A) targeting an anchored move's base_path must not
        // have its newly saved baseline wiped by the anchored move removing base_path.
        {
            let (_temp, mut simulator) = strict_two_device_simulator("anchored-move-base-reuse");
            let entity_d = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/0_D.nom",
                    vec![text_block("bd", "Entity D", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create 0_D")
                .file
                .entity
                .id;
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/B.nom",
                    vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B")
                .file
                .entity
                .id;
            let _ = simulator.sync_device("device-a").expect("init sync A");
            let _ = simulator.sync_device("device-b").expect("init sync B");

            // Device B deletes B and moves A -> B.
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .delete_entity(&entity_b)
                .expect("delete B on B");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_a, "Notes/B.nom")
                .expect("move A -> B on B");
            let _ = simulator.sync_device("device-b").expect("sync B");

            // Device A moves A -> LocalA (leaving B intact) -> PathConflict for A.
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/LocalA.nom")
                .expect("move A -> LocalA on A");
            let cycle1 = simulator.sync_device("device-a").expect("sync A conflict");
            let conflict_a = cycle1
                .conflicts
                .iter()
                .find(|report| {
                    report.kind == ConflictKind::PathConflict
                        && report.entity_id.as_deref() == Some(entity_a.as_str())
                })
                .expect("PathConflict for A");
            let detail_a = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict_a.conflict_id)
                .expect("detail A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict_a.conflict_id.clone(),
                    expected_revision: detail_a.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve A KeepLocal");

            // Before syncing A, move 0_D -> Notes/A.nom (which holds A's anchored baseline).
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_d, "Notes/A.nom")
                .expect("move 0_D -> A on A");
            let cycle2 = simulator.sync_device("device-a").expect("sync A moves");
            assert!(
                cycle2.conflicts.is_empty(),
                "cycle 2 must converge cleanly without conflicts: {cycle2:?}"
            );

            // Device B syncs, deletes Notes/A.nom (D), and syncs.
            let _ = simulator.sync_device("device-b").expect("sync B pull D");
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .delete_entity(&entity_d)
                .expect("delete D on B");
            let _ = simulator.sync_device("device-b").expect("sync B delete D");

            // Device A syncs: D must be deleted locally, NOT resurrected to remote.
            let cycle3 = simulator.sync_device("device-a").expect("sync A delete D");
            assert!(
                cycle3.conflicts.is_empty(),
                "cycle 3 must delete D cleanly: {cycle3:?}"
            );
            assert!(
                simulator
                    .remote()
                    .get_object("Notes/A.nom")
                    .expect("remote A.nom")
                    .is_none(),
                "Entity D must not be resurrected onto remote"
            );
            assert!(
                !simulator
                    .device("device-a")
                    .expect("device-a")
                    .vault_dir()
                    .join("Notes/A.nom")
                    .exists(),
                "Entity D must be deleted from Device A"
            );
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("A and B converged");
        }

        // Part 2: Phase 2 blocking must block both base_path and remote_source_path of a
        // downstream anchored move blocked by an unresolved divergent PathConflict.
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("anchored-move-phase2-blocking");
            let entity_d = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/0_D.nom",
                    vec![text_block("bd", "Entity D", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create 0_D")
                .file
                .entity
                .id;
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/B.nom",
                    vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B")
                .file
                .entity
                .id;
            let entity_c = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/C.nom",
                    vec![text_block("bc", "Entity C", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create C")
                .file
                .entity
                .id;
            let _ = simulator.sync_device("device-a").expect("init sync A");
            let _ = simulator.sync_device("device-b").expect("init sync B");

            // Create anchored PathConflict for A at Notes/A.nom -> remote Notes/B.nom.
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .delete_entity(&entity_b)
                .expect("delete B on B");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_a, "Notes/B.nom")
                .expect("move A -> B on B");
            let _ = simulator.sync_device("device-b").expect("sync B step 1");

            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/LocalA.nom")
                .expect("move A -> LocalA on A");
            let cycle1 = simulator.sync_device("device-a").expect("sync A conflict");
            let conflict_a = cycle1
                .conflicts
                .iter()
                .find(|report| {
                    report.kind == ConflictKind::PathConflict
                        && report.entity_id.as_deref() == Some(entity_a.as_str())
                })
                .expect("PathConflict for A");
            let detail_a = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict_a.conflict_id)
                .expect("detail A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict_a.conflict_id.clone(),
                    expected_revision: detail_a.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve A KeepLocal");

            // Now create a divergent move on C (B: C -> RemoteC, A: C -> LocalC), move A -> C,
            // and move 0_D -> A before syncing A.
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_c, "Notes/RemoteC.nom")
                .expect("move C -> RemoteC on B");
            let _ = simulator.sync_device("device-b").expect("sync B move C");

            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_c, "Notes/LocalC.nom")
                .expect("move C -> LocalC on A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/C.nom")
                .expect("move A -> C on A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_d, "Notes/A.nom")
                .expect("move 0_D -> A on A");

            let cycle2 = simulator.sync_device("device-a").expect("sync A blocked");
            assert!(
                cycle2
                    .conflicts
                    .iter()
                    .all(|report| report.kind == ConflictKind::PathConflict
                        && report.entity_id.as_deref() == Some(entity_c.as_str())),
                "blocking A must not emit bogus EntityMismatch/FileEditDeleteConflict on Notes/B.nom: {:?}",
                cycle2.conflicts
            );

            // Resolve C's PathConflict via KeepLocal and verify full convergence with unique IDs.
            let conflict_c = cycle2
                .conflicts
                .iter()
                .find(|report| report.entity_id.as_deref() == Some(entity_c.as_str()))
                .expect("PathConflict for C");
            let detail_c = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict_c.conflict_id)
                .expect("detail C");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict_c.conflict_id.clone(),
                    expected_revision: detail_c.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve C KeepLocal");

            let cycle3 = simulator.sync_device("device-a").expect("sync A converge");
            assert!(
                cycle3.conflicts.is_empty(),
                "cycle 3 after resolving C must converge cleanly: {:?}",
                cycle3.conflicts
            );
            let cycle4 = simulator.sync_device("device-b").expect("sync B converge");
            assert!(
                cycle4.conflicts.is_empty(),
                "Device B must converge cleanly without DuplicateEntityId: {:?}",
                cycle4.conflicts
            );
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("A and B converged cleanly");
        }
    }

    #[test]
    fn remote_move_rollback_onto_post_backup_entity_must_preserve_both_files_and_keep_local() {
        struct NoGenerationRemote<R>(R);
        impl<R: SyncRemote> SyncRemote for NoGenerationRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.0.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.0.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.0.put_object(path, bytes, condition)
            }

            fn delete_object(&self, path: &str, etag: &RemoteEtag) -> Result<(), RemoteError> {
                self.0.delete_object(path, etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                Ok(None)
            }
        }

        // Test all resolution orders: resolve A then B, resolve B then A, and partial (A only
        // followed by a sync before resolving B).
        for mode in ["a-then-b", "b-then-a", "a-only-then-sync-then-b"] {
            let (_temp, mut simulator) =
                strict_two_device_simulator(&format!("rollback-reuse-{mode}"));
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/OldA.nom",
                    vec![text_block("ba", "A v1", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create OldA")
                .file
                .entity
                .id;
            let remote = NoGenerationRemote(simulator.remote().device_client("device-a"));
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("initial sync S1");
            let snapshot_s1 = simulator.capture_remote_snapshot().expect("capture S1");

            // T2: move A -> NewA, edit A to v2, create brand new post-backup B at OldA.
            let _ = simulator.advance_all_clocks(Duration::from_mins(2));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/NewA.nom")
                .expect("move A -> NewA");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_a, "ba", body_patch("A v2 post-backup"))
                .expect("save A v2");
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/OldA.nom",
                    vec![text_block(
                        "bb",
                        "Post-backup Entity B",
                        utc("2026-06-10T10:02:00Z"),
                    )],
                ))
                .expect("create post-backup B at OldA")
                .file
                .entity
                .id;
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("sync T2");

            // Restore remote snapshot S1 (only Notes/OldA.nom = A v1 exists on remote).
            simulator
                .restore_remote_snapshot(&snapshot_s1)
                .expect("restore S1");

            let cycle1 = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("cycle 1 rollback detection");
            let conflict_a = cycle1
                .conflicts
                .iter()
                .find(|report| {
                    report.kind == ConflictKind::SyncGenerationRollback
                        && report.entity_id.as_deref() == Some(entity_a.as_str())
                })
                .expect("SyncGenerationRollback for A")
                .clone();
            let conflict_b = cycle1
                .conflicts
                .iter()
                .find(|report| {
                    report.kind == ConflictKind::SyncGenerationRollback
                        && report.entity_id.as_deref() == Some(entity_b.as_str())
                })
                .expect("SyncGenerationRollback must also be recorded for post-backup Entity B")
                .clone();

            let resolve_keep_local = |sim: &mut SyncSimulator, conflict_id: &str| {
                let detail = sim
                    .device("device-a")
                    .expect("device-a")
                    .core()
                    .get_sync_conflict(conflict_id)
                    .expect("detail");
                let _ = sim
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut()
                    .resolve_sync_conflict(&ResolveSyncConflictRequest {
                        block_resolutions: None,
                        conflict_id: conflict_id.to_owned(),
                        expected_revision: detail.current_local_revision,
                        merged_content: None,
                        strategy: SyncConflictResolutionStrategy::KeepLocal,
                    })
                    .expect("resolve KeepLocal");
            };

            match mode {
                "a-then-b" => {
                    resolve_keep_local(&mut simulator, &conflict_a.conflict_id);
                    resolve_keep_local(&mut simulator, &conflict_b.conflict_id);
                }
                "b-then-a" => {
                    resolve_keep_local(&mut simulator, &conflict_b.conflict_id);
                    resolve_keep_local(&mut simulator, &conflict_a.conflict_id);
                }
                "a-only-then-sync-then-b" => {
                    resolve_keep_local(&mut simulator, &conflict_a.conflict_id);
                    let mid_cycle = SyncEngine::new()
                        .sync_once(
                            simulator
                                .device_mut("device-a")
                                .expect("device-a")
                                .core_mut(),
                            &remote,
                        )
                        .expect("mid cycle with B still unresolved");
                    assert!(
                        simulator
                            .device("device-a")
                            .expect("device-a")
                            .vault_dir()
                            .join("Notes/OldA.nom")
                            .exists(),
                        "[{mode}] unresolved post-backup Entity B must never be deleted locally: {mid_cycle:?}"
                    );
                    let remaining_b = simulator
                        .device("device-a")
                        .expect("device-a")
                        .core()
                        .list_sync_conflicts()
                        .expect("list conflicts")
                        .into_iter()
                        .find(|c| c.entity_id.as_deref() == Some(entity_b.as_str()))
                        .expect(
                            "B rollback conflict must remain unresolved until explicitly resolved",
                        );
                    resolve_keep_local(&mut simulator, &remaining_b.conflict_id);
                }
                _ => unreachable!(),
            }

            let cycle2 = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("cycle 2 publish");
            assert!(
                cycle2.conflicts.is_empty(),
                "[{mode}] cycle 2 must converge cleanly: {:?}",
                cycle2.conflicts
            );

            // Entity A must remain at Notes/NewA.nom and Entity B must survive at Notes/OldA.nom
            // on both local disk and remote.
            let local_a = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_entity(&entity_a)
                .expect("Entity A must remain indexed");
            assert_eq!(local_a.relative_path, "Notes/NewA.nom");
            assert!(local_a.raw_nom.contains("A v2 post-backup"));
            let local_b = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_entity(&entity_b)
                .expect("Post-backup Entity B must survive locally");
            assert_eq!(local_b.relative_path, "Notes/OldA.nom");
            assert!(local_b.raw_nom.contains("Post-backup Entity B"));

            let remote_a = remote
                .get_object("Notes/NewA.nom")
                .expect("remote NewA")
                .expect("remote NewA exists");
            assert!(
                String::from_utf8_lossy(&remote_a.bytes).contains(&entity_a),
                "[{mode}] remote NewA must hold Entity A"
            );
            let remote_b = remote
                .get_object("Notes/OldA.nom")
                .expect("remote OldA")
                .expect("remote OldA exists");
            assert!(
                String::from_utf8_lossy(&remote_b.bytes).contains(&entity_b),
                "[{mode}] remote OldA must hold post-backup Entity B"
            );
        }
    }

    #[test]
    fn anchored_resolved_remote_path_handles_subsequent_local_delete_and_rename_back() {
        // Subcase A: Deleting A locally after resolving A via KeepRemote (anchored at Notes/A.nom
        // with resolved_remote_path = Notes/B.nom) must delete remote Notes/B.nom, not resurrect A.
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("anchored-local-delete-no-resurrect");
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/B.nom",
                    vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B")
                .file
                .entity
                .id;
            let _ = simulator.sync_device("device-a").expect("init sync A");
            let _ = simulator.sync_device("device-b").expect("init sync B");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_b, "Notes/RemoteB.nom")
                .expect("B -> RemoteB");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_a, "Notes/B.nom")
                .expect("A -> B");
            let _ = simulator.sync_device("device-b").expect("sync B");

            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/LocalA.nom")
                .expect("A -> LocalA");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_b, "Notes/LocalB.nom")
                .expect("B -> LocalB");
            let cycle1 = simulator.sync_device("device-a").expect("sync A conflicts");
            let conflict_a = cycle1
                .conflicts
                .iter()
                .find(|r| r.entity_id.as_deref() == Some(entity_a.as_str()))
                .expect("conflict A");
            let conflict_b = cycle1
                .conflicts
                .iter()
                .find(|r| r.entity_id.as_deref() == Some(entity_b.as_str()))
                .expect("conflict B");

            for (cid, strat) in [
                (
                    &conflict_a.conflict_id,
                    SyncConflictResolutionStrategy::KeepRemote,
                ),
                (
                    &conflict_b.conflict_id,
                    SyncConflictResolutionStrategy::KeepRemote,
                ),
            ] {
                let detail = simulator
                    .device("device-a")
                    .expect("device-a")
                    .core()
                    .get_sync_conflict(cid)
                    .expect("detail");
                let _ = simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut()
                    .resolve_sync_conflict(&ResolveSyncConflictRequest {
                        block_resolutions: None,
                        conflict_id: cid.clone(),
                        expected_revision: detail.current_local_revision,
                        merged_content: None,
                        strategy: strat,
                    })
                    .expect("resolve KeepRemote");
            }

            // Delete Entity A locally before syncing Device A.
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .delete_entity(&entity_a)
                .expect("delete A locally");

            let cycle2 = simulator.sync_device("device-a").expect("sync A delete");
            assert!(
                cycle2.conflicts.is_empty(),
                "anchored local delete must converge without conflicts: {:?}",
                cycle2.conflicts
            );
            assert!(
                !simulator
                    .device("device-a")
                    .expect("device-a")
                    .vault_dir()
                    .join("Notes/B.nom")
                    .exists(),
                "deleted Entity A must not be resurrected locally at Notes/B.nom"
            );
            assert!(
                simulator
                    .remote()
                    .get_object("Notes/B.nom")
                    .expect("remote Notes/B.nom")
                    .is_none(),
                "deleted Entity A must be deleted from remote Notes/B.nom"
            );
            let _ = simulator.sync_device("device-b").expect("sync B converge");
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("A and B converged");
        }

        // Subcase B: Moving A locally back to Notes/A.nom after KeepLocal must push A to
        // Notes/A.nom and delete remote Notes/B.nom (never move A back to rejected Notes/B.nom).
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("anchored-keep-local-rename-back");
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/B.nom",
                    vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B")
                .file
                .entity
                .id;
            let _ = simulator.sync_device("device-a").expect("init sync A");
            let _ = simulator.sync_device("device-b").expect("init sync B");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_b, "Notes/RemoteB.nom")
                .expect("B -> RemoteB");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_a, "Notes/B.nom")
                .expect("A -> B");
            let _ = simulator.sync_device("device-b").expect("sync B");

            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/LocalA.nom")
                .expect("A -> LocalA");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_b, "Notes/LocalB.nom")
                .expect("B -> LocalB");
            let cycle1 = simulator.sync_device("device-a").expect("sync A conflicts");
            let conflict_a = cycle1
                .conflicts
                .iter()
                .find(|r| r.entity_id.as_deref() == Some(entity_a.as_str()))
                .expect("conflict A");
            let conflict_b = cycle1
                .conflicts
                .iter()
                .find(|r| r.entity_id.as_deref() == Some(entity_b.as_str()))
                .expect("conflict B");

            for (cid, strat) in [
                (
                    &conflict_a.conflict_id,
                    SyncConflictResolutionStrategy::KeepLocal,
                ),
                (
                    &conflict_b.conflict_id,
                    SyncConflictResolutionStrategy::KeepRemote,
                ),
            ] {
                let detail = simulator
                    .device("device-a")
                    .expect("device-a")
                    .core()
                    .get_sync_conflict(cid)
                    .expect("detail");
                let _ = simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut()
                    .resolve_sync_conflict(&ResolveSyncConflictRequest {
                        block_resolutions: None,
                        conflict_id: cid.clone(),
                        expected_revision: detail.current_local_revision,
                        merged_content: None,
                        strategy: strat,
                    })
                    .expect("resolve conflict");
            }

            // Rename A locally from Notes/LocalA.nom back to Notes/A.nom before syncing.
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/A.nom")
                .expect("move A back to Notes/A.nom");

            let cycle2 = simulator.sync_device("device-a").expect("sync A move back");
            assert!(
                cycle2.conflicts.is_empty(),
                "anchored KeepLocal rename back must converge without conflicts: {:?}",
                cycle2.conflicts
            );
            let local_a = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_entity(&entity_a)
                .expect("get A");
            assert_eq!(
                local_a.relative_path, "Notes/A.nom",
                "KeepLocal choice must not be reversed to rejected remote Notes/B.nom"
            );
            assert!(
                simulator
                    .remote()
                    .get_object("Notes/A.nom")
                    .expect("remote A")
                    .is_some(),
                "Entity A must be pushed to remote Notes/A.nom"
            );
            assert!(
                simulator
                    .remote()
                    .get_object("Notes/B.nom")
                    .expect("remote B")
                    .is_none(),
                "rejected remote Notes/B.nom must be deleted"
            );
            let _ = simulator.sync_device("device-b").expect("sync B converge");
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("A and B converged");
        }
    }

    #[test]
    fn keep_both_must_not_write_conflict_copy_into_peer_baseline_path() {
        let (_temp, mut simulator) = strict_two_device_simulator("keep-both-peer-baseline-path");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let entity_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create B")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("device-a").expect("init sync A");
        let _ = simulator.sync_device("device-b").expect("init sync B");

        // Device B deletes B and moves A -> Notes/B.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_entity(&entity_b)
            .expect("delete B on B");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_a, "Notes/B.nom")
            .expect("move A -> B on B");
        let _ = simulator.sync_device("device-b").expect("sync B");

        // Device A deletes B locally and moves A -> Notes/LocalA.nom.
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .delete_entity(&entity_b)
            .expect("delete B on A");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/LocalA.nom")
            .expect("move A -> LocalA on A");
        let cycle1 = simulator.sync_device("device-a").expect("sync A conflict");
        let conflict_a = cycle1
            .conflicts
            .iter()
            .find(|r| {
                r.kind == ConflictKind::PathConflict
                    && r.entity_id.as_deref() == Some(entity_a.as_str())
            })
            .expect("PathConflict for A");

        let detail_a = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict_a.conflict_id)
            .expect("detail A");
        let resolved = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict_a.conflict_id.clone(),
                expected_revision: detail_a.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepBoth,
            })
            .expect("resolve KeepBoth");
        let copy_path = resolved
            .conflict_copy_path
            .expect("KeepBoth conflict copy path");
        assert_ne!(
            copy_path, "Notes/B.nom",
            "KeepBoth must not write conflict copy onto peer-owned baseline path Notes/B.nom"
        );

        let cycle2 = simulator.sync_device("device-a").expect("follow-up sync A");
        assert!(
            cycle2.conflicts.is_empty(),
            "follow-up sync after KeepBoth must not raise spurious FileEditDeleteConflict: {:?}",
            cycle2.conflicts
        );
        assert!(
            simulator
                .remote()
                .get_object(&copy_path)
                .expect("remote conflict copy")
                .is_some(),
            "KeepBoth conflict copy must be pushed to remote"
        );
        let cycle3 = simulator.sync_device("device-b").expect("sync B converge");
        assert!(
            cycle3.conflicts.is_empty(),
            "Device B must converge cleanly: {:?}",
            cycle3.conflicts
        );
        let _ = simulator
            .verify_vaults_converged("device-a", "device-b")
            .expect("A and B converged");
    }

    #[test]
    fn anchored_local_move_followup_deletion_conflict_resolves_without_loop_or_duplicate_baseline()
    {
        for strategy in [
            SyncConflictResolutionStrategy::KeepLocal,
            SyncConflictResolutionStrategy::KeepRemote,
        ] {
            let (_temp, mut simulator) = strict_two_device_simulator(&format!(
                "anchored-followup-del-{}",
                strategy.as_str()
            ));
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("b1", "Base", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/B.nom",
                    vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B")
                .file
                .entity
                .id;
            let _ = simulator.sync_device("device-a").expect("init sync A");
            let _ = simulator.sync_device("device-b").expect("init sync B");

            // Device B deletes B and moves A -> Notes/B.nom.
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .delete_entity(&entity_b)
                .expect("delete B on B");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_a, "Notes/B.nom")
                .expect("move A -> B on B");
            let _ = simulator.sync_device("device-b").expect("sync B move");

            // Device A moves A -> LocalA, edits b1, leaves B intact -> PathConflict for A.
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/LocalA.nom")
                .expect("move A -> LocalA");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_a, "b1", body_patch("Local edit on b1"))
                .expect("edit A on A");
            let cycle1 = simulator.sync_device("device-a").expect("sync A conflict");
            let conflict_a = cycle1
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::PathConflict
                        && r.entity_id.as_deref() == Some(entity_a.as_str())
                })
                .expect("PathConflict for A");
            let detail_a = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict_a.conflict_id)
                .expect("detail A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict_a.conflict_id.clone(),
                    expected_revision: detail_a.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve A KeepLocal");

            // Before A syncs, Device B deletes block b1 on A at Notes/B.nom and syncs.
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .delete_block(&entity_a, "b1")
                .expect("delete b1 on B");
            let _ = simulator.sync_device("device-b").expect("sync B delete b1");

            // Device A syncs -> DeletionConflict during anchored handle_local_move.
            let cycle2 = simulator
                .sync_device("device-a")
                .expect("sync A deletion conflict");
            let del_conflict = cycle2
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::DeletionConflict
                        && r.entity_id.as_deref() == Some(entity_a.as_str())
                })
                .expect("DeletionConflict on anchored move");
            let del_detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&del_conflict.conflict_id)
                .expect("del detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: del_conflict.conflict_id.clone(),
                    expected_revision: del_detail.current_local_revision,
                    merged_content: None,
                    strategy,
                })
                .expect("resolve DeletionConflict");

            // Follow-up sync on A must converge without re-raising DeletionConflict or duplicating
            // baseline entries.
            let cycle3 = simulator.sync_device("device-a").expect("follow-up sync A");
            assert!(
                cycle3.conflicts.is_empty(),
                "[{}] follow-up sync A must not loop DeletionConflict: {:?}",
                strategy.as_str(),
                cycle3.conflicts
            );
            let cycle4 = simulator.sync_device("device-b").expect("follow-up sync B");
            assert!(
                cycle4.conflicts.is_empty(),
                "[{}] Device B must converge cleanly: {:?}",
                strategy.as_str(),
                cycle4.conflicts
            );
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("A and B converged");
            assert_healthy_index(&simulator, "device-a");
            assert_healthy_index(&simulator, "device-b");
        }
    }

    #[test]
    fn anchored_local_move_same_path_conflict_keep_local_must_delete_old_remote_copy() {
        for peer_baseline_still_present in [false, true] {
            let label = if peer_baseline_still_present {
                "peer-owned-baseline"
            } else {
                "peer-baseline-removed"
            };
            let (_temp, mut simulator) =
                strict_two_device_simulator(&format!("anchored-same-path-{label}"));
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/B.nom",
                    vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B")
                .file
                .entity
                .id;
            let _ = simulator.sync_device("device-a").expect("init sync A");
            let _ = simulator.sync_device("device-b").expect("init sync B");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            if peer_baseline_still_present {
                let _ = simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .delete_entity(&entity_b)
                    .expect("delete B on B");
            } else {
                let _ = simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .move_entity(&entity_b, "Notes/RemoteB.nom")
                    .expect("B -> RemoteB");
            }
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_a, "Notes/B.nom")
                .expect("A -> B on B");
            let _ = simulator.sync_device("device-b").expect("sync B");

            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/LocalA.nom")
                .expect("A -> LocalA");
            if !peer_baseline_still_present {
                let _ = simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .move_entity(&entity_b, "Notes/LocalB.nom")
                    .expect("B -> LocalB");
            }
            let cycle1 = simulator.sync_device("device-a").expect("sync A conflicts");
            let conflict_a = cycle1
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::PathConflict
                        && r.entity_id.as_deref() == Some(entity_a.as_str())
                })
                .expect("conflict A");
            let detail_a = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict_a.conflict_id)
                .expect("detail A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict_a.conflict_id.clone(),
                    expected_revision: detail_a.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve A KeepLocal");

            if !peer_baseline_still_present {
                let conflict_b = cycle1
                    .conflicts
                    .iter()
                    .find(|r| {
                        r.kind == ConflictKind::PathConflict
                            && r.entity_id.as_deref() == Some(entity_b.as_str())
                    })
                    .expect("conflict B");
                let detail_b = simulator
                    .device("device-a")
                    .expect("device-a")
                    .core()
                    .get_sync_conflict(&conflict_b.conflict_id)
                    .expect("detail B");
                let _ = simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut()
                    .resolve_sync_conflict(&ResolveSyncConflictRequest {
                        block_resolutions: None,
                        conflict_id: conflict_b.conflict_id.clone(),
                        expected_revision: detail_b.current_local_revision,
                        merged_content: None,
                        strategy: SyncConflictResolutionStrategy::KeepRemote,
                    })
                    .expect("resolve B KeepRemote");
            }

            // Before A syncs, Device B creates new Entity C at Notes/LocalA.nom.
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .create_entity(&document_create_request(
                    "Notes/LocalA.nom",
                    vec![text_block("bc", "Entity C", utc("2026-06-10T10:02:00Z"))],
                ))
                .expect("create C at LocalA on B");
            let _ = simulator.sync_device("device-b").expect("sync B push C");

            // Device A syncs -> same-path PathConflict at Notes/LocalA.nom.
            let cycle2 = simulator
                .sync_device("device-a")
                .expect("sync A same-path conflict");
            let same_path_conflict = cycle2
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::PathConflict && r.relative_path == "Notes/LocalA.nom"
                })
                .expect("same-path PathConflict at Notes/LocalA.nom");
            let sp_detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&same_path_conflict.conflict_id)
                .expect("same-path detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: same_path_conflict.conflict_id.clone(),
                    expected_revision: sp_detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve same-path PathConflict KeepLocal");

            let cycle3 = simulator.sync_device("device-a").expect("follow-up sync A");
            assert!(
                cycle3.conflicts.is_empty(),
                "[{label}] follow-up sync A must not hit DuplicateEntityId: {:?}",
                cycle3.conflicts
            );
            assert!(
                simulator
                    .remote()
                    .get_object("Notes/B.nom")
                    .expect("remote Notes/B.nom")
                    .is_none(),
                "[{label}] old remote copy of A at Notes/B.nom must be deleted"
            );
            let cycle4 = simulator.sync_device("device-b").expect("follow-up sync B");
            assert!(
                cycle4.conflicts.is_empty(),
                "[{label}] Device B must converge cleanly without DuplicateEntityId: {:?}",
                cycle4.conflicts
            );
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("A and B converged cleanly");
        }
    }

    #[test]
    fn cas_retry_file_edit_delete_conflict_after_entity_mismatch_keep_local_must_converge() {
        struct DeleteOnFirstPutRemote {
            deleted_once: std::sync::atomic::AtomicBool,
            inner: SimulatedRemote,
            target_path: String,
        }

        impl SyncRemote for DeleteOnFirstPutRemote {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.inner.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.inner.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                if path == self.target_path
                    && !self
                        .deleted_once
                        .swap(true, std::sync::atomic::Ordering::SeqCst)
                {
                    if let Ok(Some(obj)) = self.inner.get_object(path) {
                        let _ = self.inner.delete_object(path, &obj.meta.etag);
                    }
                    return Err(RemoteError::PreconditionFailed {
                        actual: None,
                        expected: match condition {
                            PutCondition::IfMatch(etag) => Some(etag),
                            PutCondition::IfNoneMatch => None,
                        },
                        path: path.to_owned(),
                    });
                }
                self.inner.put_object(path, bytes, condition)
            }

            fn delete_object(
                &self,
                path: &str,
                expected_etag: &RemoteEtag,
            ) -> Result<(), RemoteError> {
                self.inner.delete_object(path, expected_etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                self.inner.sync_generation()
            }
        }

        let (_temp, mut simulator) =
            strict_two_device_simulator("cas-retry-entity-mismatch-keep-local");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/Doc.nom",
                vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create Doc")
            .file
            .entity
            .id;

        let remote = DeleteOnFirstPutRemote {
            deleted_once: std::sync::atomic::AtomicBool::new(true), // armed later
            inner: SimulatedRemote::with_default_clock(),
            target_path: "Notes/Doc.nom".to_owned(),
        };
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("initial sync");

        // Replace remote Notes/Doc.nom with a completely different entity ID X.
        let existing = remote
            .get_object("Notes/Doc.nom")
            .expect("get remote")
            .expect("remote exists");
        let entity_x_bytes =
            b"NOM 1.0.0\n\ndocument xXxXxXxX01 2026-06-10T10:01:00Z {\n    text bx 2026-06-10T10:01:00Z {\n        body \"Entity X\"\n    }\n}\n";
        let _ = remote
            .inner
            .put_object(
                "Notes/Doc.nom",
                entity_x_bytes,
                PutCondition::IfMatch(existing.meta.etag),
            )
            .expect("replace with Entity X");

        // Sync detects EntityMismatch; resolve via KeepLocal (seeds entity_id: None baseline).
        let cycle1 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("cycle 1 EntityMismatch");
        let mismatch = cycle1
            .conflicts
            .iter()
            .find(|r| r.kind == ConflictKind::EntityMismatch)
            .expect("EntityMismatch conflict");
        let mismatch_detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&mismatch.conflict_id)
            .expect("mismatch detail");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: mismatch.conflict_id.clone(),
                expected_revision: mismatch_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve EntityMismatch KeepLocal");

        // Arm concurrent remote delete on first PUT -> raises FileEditDeleteConflict during CAS retry.
        remote
            .deleted_once
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let cycle2 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("cycle 2 CAS delete conflict");
        let edit_del = cycle2
            .conflicts
            .iter()
            .find(|r| r.kind == ConflictKind::FileEditDeleteConflict)
            .expect("FileEditDeleteConflict on concurrent remote delete");
        let edit_del_detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&edit_del.conflict_id)
            .expect("edit-delete detail");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: edit_del.conflict_id.clone(),
                expected_revision: edit_del_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve FileEditDeleteConflict KeepLocal");

        // Follow-up sync must push Notes/Doc.nom with 0 conflicts instead of re-raising FileEditDeleteConflict.
        let cycle3 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("cycle 3 push Doc");
        assert!(
            cycle3.conflicts.is_empty(),
            "follow-up sync must push Notes/Doc.nom without looping FileEditDeleteConflict: {:?}",
            cycle3.conflicts
        );
        let remote_doc = remote
            .get_object("Notes/Doc.nom")
            .expect("get remote Doc")
            .expect("remote Doc pushed");
        assert!(
            String::from_utf8_lossy(&remote_doc.bytes).contains(&entity_a),
            "remote Notes/Doc.nom must contain local Entity A"
        );
    }

    #[test]
    fn partial_rollback_resolution_must_not_resurrect_deleted_file_or_overwrite_binary() {
        struct NoGenerationRemote<R>(R);
        impl<R: SyncRemote> SyncRemote for NoGenerationRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.0.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.0.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.0.put_object(path, bytes, condition)
            }

            fn delete_object(&self, path: &str, etag: &RemoteEtag) -> Result<(), RemoteError> {
                self.0.delete_object(path, etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                Ok(None)
            }
        }

        let (_temp, mut simulator) = strict_two_device_simulator("partial-rollback-resurrect");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("ba", "A v1", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let entity_del = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/DeletedAfterBackup.nom",
                vec![text_block("bd", "Gone later", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create DeletedAfterBackup")
            .file
            .entity
            .id;
        fs::create_dir_all(
            simulator
                .device("device-a")
                .expect("device-a")
                .vault_dir()
                .join("Assets"),
        )
        .expect("mkdir Assets");
        fs::write(
            simulator
                .device("device-a")
                .expect("device-a")
                .vault_dir()
                .join("Assets/Chart.bin"),
            b"chart-v1",
        )
        .expect("write Chart.bin v1");

        let remote = NoGenerationRemote(simulator.remote().device_client("device-a"));
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("initial sync S1");
        let snapshot_s1 = simulator.capture_remote_snapshot().expect("capture S1");

        // Advance clock, edit A -> v2, delete DeletedAfterBackup, and edit Chart.bin -> v2.
        let _ = simulator.advance_all_clocks(Duration::from_mins(2));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_a, "ba", body_patch("A v2"))
            .expect("edit A");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .delete_entity(&entity_del)
            .expect("delete DeletedAfterBackup");
        fs::write(
            simulator
                .device("device-a")
                .expect("device-a")
                .vault_dir()
                .join("Assets/Chart.bin"),
            b"chart-v2-newer",
        )
        .expect("write Chart.bin v2");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("sync T2");

        // Restore backup S1 (and simulate fresh ETag on restored binary so Layer B alone would not fire).
        simulator
            .restore_remote_snapshot(&snapshot_s1)
            .expect("restore S1");
        let restored_bin = remote
            .get_object("Assets/Chart.bin")
            .expect("get restored bin")
            .expect("restored bin exists");
        let _ = remote
            .put_object(
                "Assets/Chart.bin",
                b"chart-v1",
                PutCondition::IfMatch(restored_bin.meta.etag),
            )
            .expect("rewrite restored bin with fresh ETag");

        let cycle1 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("cycle 1 rollback");
        let conflict_a = cycle1
            .conflicts
            .iter()
            .find(|r| {
                r.kind == ConflictKind::SyncGenerationRollback && r.relative_path == "Notes/A.nom"
            })
            .expect("rollback conflict on A")
            .clone();
        assert!(
            cycle1.conflicts.iter().any(|r| {
                r.kind == ConflictKind::SyncGenerationRollback
                    && r.relative_path == "Notes/DeletedAfterBackup.nom"
            }),
            "rollback conflict must be recorded for DeletedAfterBackup"
        );
        assert!(
            cycle1.conflicts.iter().any(|r| {
                r.kind == ConflictKind::SyncGenerationRollback
                    && r.relative_path == "Assets/Chart.bin"
            }),
            "rollback conflict must be recorded for Chart.bin"
        );

        // Resolve ONLY Notes/A.nom via KeepLocal, leaving the other two conflicts open.
        let detail_a = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict_a.conflict_id)
            .expect("detail A");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict_a.conflict_id,
                expected_revision: detail_a.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve A KeepLocal");

        // Cycle 2: unresolved DeletedAfterBackup must NOT be resurrected, and Chart.bin must NOT
        // be overwritten with stale backup bytes.
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("cycle 2 partial resolution");
        let vault_a = simulator
            .device("device-a")
            .expect("device-a")
            .vault_dir()
            .to_path_buf();
        assert!(
            !vault_a.join("Notes/DeletedAfterBackup.nom").exists(),
            "unresolved rollback DeletedAfterBackup must not be resurrected locally"
        );
        assert_eq!(
            fs::read(vault_a.join("Assets/Chart.bin")).expect("read Chart.bin"),
            b"chart-v2-newer",
            "unresolved rollback Chart.bin must not be overwritten with stale backup bytes"
        );
        let remaining = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .list_sync_conflicts()
            .expect("list conflicts");
        assert!(
            remaining
                .iter()
                .any(|r| r.relative_path == "Notes/DeletedAfterBackup.nom"),
            "DeletedAfterBackup rollback conflict must remain open until resolved: {remaining:?}"
        );
        assert!(
            remaining
                .iter()
                .any(|r| r.relative_path == "Assets/Chart.bin"),
            "Chart.bin rollback conflict must remain open until resolved: {remaining:?}"
        );
    }

    #[test]
    fn swap_rollback_must_record_remote_payload_for_both_entities_and_converge() {
        struct NoGenerationRemote<R>(R);
        impl<R: SyncRemote> SyncRemote for NoGenerationRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.0.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.0.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.0.put_object(path, bytes, condition)
            }

            fn delete_object(&self, path: &str, etag: &RemoteEtag) -> Result<(), RemoteError> {
                self.0.delete_object(path, etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                Ok(None)
            }
        }

        // Part 1: Layer A SimulatedRemote swap rollback must record non-None remote_path +
        // remote_revision for BOTH entities so KeepRemote never deletes Entity A.
        {
            let (_temp, mut simulator) = strict_two_device_simulator("swap-rollback-layer-a");
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/B.nom",
                    vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B")
                .file
                .entity
                .id;
            let _ = simulator.sync_device("device-a").expect("sync S1");
            let snapshot_s1 = simulator.capture_remote_snapshot().expect("capture S1");

            // Swap A <-> B locally and sync.
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/Tmp.nom")
                .expect("A -> Tmp");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_b, "Notes/A.nom")
                .expect("B -> A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/B.nom")
                .expect("Tmp -> B");
            let _ = simulator.sync_device("device-a").expect("sync swap");

            simulator
                .restore_remote_snapshot(&snapshot_s1)
                .expect("restore S1");
            let cycle1 = simulator.sync_device("device-a").expect("sync rollback");
            let conflict_a = cycle1
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::SyncGenerationRollback
                        && r.entity_id.as_deref() == Some(entity_a.as_str())
                })
                .expect("SyncGenerationRollback for Entity A");
            let conflict_b = cycle1
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::SyncGenerationRollback
                        && r.entity_id.as_deref() == Some(entity_b.as_str())
                })
                .expect("SyncGenerationRollback for Entity B");
            assert_eq!(
                conflict_a.remote_path.as_deref(),
                Some("Notes/A.nom"),
                "Entity A rollback conflict must point to remote Notes/A.nom: {conflict_a:?}"
            );
            assert!(
                conflict_a.remote_revision.is_some(),
                "Entity A rollback conflict must carry remote_revision so KeepRemote never deletes A"
            );
            assert_eq!(
                conflict_b.remote_path.as_deref(),
                Some("Notes/B.nom"),
                "Entity B rollback conflict must point to remote Notes/B.nom: {conflict_b:?}"
            );
            assert!(
                conflict_b.remote_revision.is_some(),
                "Entity B rollback conflict must carry remote_revision"
            );
        }

        // Part 2: Stateless NoGenerationRemote swap rollback resolved via KeepLocal + KeepLocal
        // must converge cleanly keeping swapped paths (A at Notes/B.nom, B at Notes/A.nom).
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("swap-rollback-keep-local-both");
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/B.nom",
                    vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B")
                .file
                .entity
                .id;
            let remote = NoGenerationRemote(simulator.remote().device_client("device-a"));
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("sync S1");
            let snapshot_s1 = simulator.capture_remote_snapshot().expect("capture S1");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/Tmp.nom")
                .expect("A -> Tmp");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_b, "Notes/A.nom")
                .expect("B -> A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/B.nom")
                .expect("Tmp -> B");
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("sync swap");

            simulator
                .restore_remote_snapshot(&snapshot_s1)
                .expect("restore S1");
            let cycle1 = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("cycle 1 rollback");
            let conflict_a = cycle1
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::SyncGenerationRollback
                        && r.entity_id.as_deref() == Some(entity_a.as_str())
                })
                .expect("rollback A")
                .clone();
            let conflict_b = cycle1
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::SyncGenerationRollback
                        && r.entity_id.as_deref() == Some(entity_b.as_str())
                })
                .expect("rollback B")
                .clone();
            for cid in [&conflict_b.conflict_id, &conflict_a.conflict_id] {
                let detail = simulator
                    .device("device-a")
                    .expect("device-a")
                    .core()
                    .get_sync_conflict(cid)
                    .expect("detail");
                let _ = simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut()
                    .resolve_sync_conflict(&ResolveSyncConflictRequest {
                        block_resolutions: None,
                        conflict_id: cid.clone(),
                        expected_revision: detail.current_local_revision,
                        merged_content: None,
                        strategy: SyncConflictResolutionStrategy::KeepLocal,
                    })
                    .expect("resolve KeepLocal");
            }

            let cycle2 = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote,
                )
                .expect("cycle 2 converge");
            assert!(
                cycle2.conflicts.is_empty(),
                "swap rollback KeepLocal+KeepLocal must converge cleanly: {:?}",
                cycle2.conflicts
            );
            assert_eq!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .core()
                    .get_entity(&entity_a)
                    .expect("get A")
                    .relative_path,
                "Notes/B.nom"
            );
            assert_eq!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .core()
                    .get_entity(&entity_b)
                    .expect("get B")
                    .relative_path,
                "Notes/A.nom"
            );
        }
    }

    #[test]
    fn keep_remote_on_anchored_conflict_at_effective_path_must_preserve_resolved_remote_path() {
        let (_temp, mut simulator) =
            strict_two_device_simulator("anchored-keep-remote-at-effective-path");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("b1", "Base", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let entity_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create B")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("device-a").expect("init sync A");
        let _ = simulator.sync_device("device-b").expect("init sync B");

        // Device B deletes B and moves A -> Notes/B.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_entity(&entity_b)
            .expect("delete B on B");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_a, "Notes/B.nom")
            .expect("move A -> B on B");
        let _ = simulator.sync_device("device-b").expect("sync B");

        // Device A moves A -> LocalA, edits b1, leaves B intact -> PathConflict -> KeepLocal.
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/LocalA.nom")
            .expect("move A -> LocalA");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_a, "b1", body_patch("Local edit"))
            .expect("edit b1");
        let cycle1 = simulator.sync_device("device-a").expect("sync A conflict");
        let conflict_a = cycle1
            .conflicts
            .iter()
            .find(|r| {
                r.kind == ConflictKind::PathConflict
                    && r.entity_id.as_deref() == Some(entity_a.as_str())
            })
            .expect("PathConflict A");
        let detail_a = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict_a.conflict_id)
            .expect("detail A");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict_a.conflict_id.clone(),
                expected_revision: detail_a.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve A KeepLocal");

        // Rename A back to Notes/A.nom locally, while Device B deletes b1 on remote Notes/B.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/A.nom")
            .expect("rename A back to Notes/A.nom");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_block(&entity_a, "b1")
            .expect("delete b1 on B");
        let _ = simulator.sync_device("device-b").expect("sync B delete b1");

        // Cycle 2 raises DeletionConflict at Notes/A.nom -> resolve via KeepRemote.
        let cycle2 = simulator
            .sync_device("device-a")
            .expect("cycle 2 deletion conflict");
        let del_conflict = cycle2
            .conflicts
            .iter()
            .find(|r| {
                r.kind == ConflictKind::DeletionConflict
                    && r.entity_id.as_deref() == Some(entity_a.as_str())
            })
            .expect("DeletionConflict on Notes/A.nom");
        let del_detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&del_conflict.conflict_id)
            .expect("del detail");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: del_conflict.conflict_id.clone(),
                expected_revision: del_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepRemote,
            })
            .expect("resolve DeletionConflict KeepRemote");

        // Cycle 3 must push Notes/A.nom and delete remote Notes/B.nom with 0 conflicts.
        let cycle3 = simulator.sync_device("device-a").expect("cycle 3 converge");
        assert!(
            cycle3.conflicts.is_empty(),
            "cycle 3 must converge cleanly without PathConflict: {:?}",
            cycle3.conflicts
        );
        assert_eq!(
            simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_entity(&entity_a)
                .expect("get A")
                .relative_path,
            "Notes/A.nom"
        );
        let cycle4 = simulator.sync_device("device-b").expect("cycle 4 B");
        assert!(
            cycle4.conflicts.is_empty(),
            "cycle 4 B must converge cleanly: {:?}",
            cycle4.conflicts
        );
        let _ = simulator
            .verify_vaults_converged("device-a", "device-b")
            .expect("A and B converged");
    }

    #[test]
    fn anchored_keep_remote_followed_by_remote_delete_must_not_resurrect_entity() {
        let (_temp, mut simulator) =
            strict_two_device_simulator("anchored-keep-remote-then-remote-delete");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let entity_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create B")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("device-a").expect("init sync A");
        let _ = simulator.sync_device("device-b").expect("init sync B");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_b, "Notes/RemoteB.nom")
            .expect("B -> RemoteB");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_a, "Notes/B.nom")
            .expect("A -> B");
        let _ = simulator.sync_device("device-b").expect("sync B");

        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/LocalA.nom")
            .expect("A -> LocalA");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_b, "Notes/LocalB.nom")
            .expect("B -> LocalB");
        let cycle1 = simulator.sync_device("device-a").expect("sync A conflicts");
        let conflict_a = cycle1
            .conflicts
            .iter()
            .find(|r| r.entity_id.as_deref() == Some(entity_a.as_str()))
            .expect("conflict A");
        let conflict_b = cycle1
            .conflicts
            .iter()
            .find(|r| r.entity_id.as_deref() == Some(entity_b.as_str()))
            .expect("conflict B");

        for cid in [&conflict_a.conflict_id, &conflict_b.conflict_id] {
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(cid)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: cid.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepRemote,
                })
                .expect("resolve KeepRemote");
        }

        // Before Device A syncs, Device B deletes Entity A (Notes/B.nom) and syncs.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_entity(&entity_a)
            .expect("delete A on B");
        let _ = simulator.sync_device("device-b").expect("sync B delete A");

        // Device A syncs: unmodified Entity A at Notes/B.nom must be deleted locally, not resurrected.
        let cycle2 = simulator.sync_device("device-a").expect("sync A delete");
        assert!(
            cycle2.conflicts.is_empty(),
            "remote delete after anchored KeepRemote must converge cleanly: {:?}",
            cycle2.conflicts
        );
        assert!(
            !simulator
                .device("device-a")
                .expect("device-a")
                .vault_dir()
                .join("Notes/B.nom")
                .exists(),
            "remotely deleted Entity A must be removed from Device A"
        );
        assert!(
            simulator
                .remote()
                .get_object("Notes/B.nom")
                .expect("remote Notes/B.nom")
                .is_none(),
            "remotely deleted Entity A must not be resurrected onto remote"
        );
        let _ = simulator.sync_device("device-b").expect("sync B final");
        let _ = simulator
            .verify_vaults_converged("device-a", "device-b")
            .expect("A and B converged");
    }

    #[test]
    fn unowned_anchored_rollback_keep_local_must_not_overwrite_peer_baseline() {
        struct NoGenerationRemote<R>(R);
        impl<R: SyncRemote> SyncRemote for NoGenerationRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.0.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.0.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.0.put_object(path, bytes, condition)
            }

            fn delete_object(&self, path: &str, etag: &RemoteEtag) -> Result<(), RemoteError> {
                self.0.delete_object(path, etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                Ok(None)
            }
        }

        let (_temp, mut simulator) =
            strict_two_device_simulator("unowned-anchored-rollback-peer-baseline");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("b1", "Base", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let entity_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create B")
            .file
            .entity
            .id;
        let remote_a = NoGenerationRemote(simulator.remote().device_client("device-a"));
        let remote_b = NoGenerationRemote(simulator.remote().device_client("device-b"));
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("init A");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .core_mut(),
                &remote_b,
            )
            .expect("init B");

        // Device B deletes B and moves A -> Notes/B.nom -> capture snapshot S1.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_entity(&entity_b)
            .expect("delete B on B");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_a, "Notes/B.nom")
            .expect("move A -> B on B");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .core_mut(),
                &remote_b,
            )
            .expect("sync B S1");
        let snapshot_s1 = simulator.capture_remote_snapshot().expect("capture S1");

        // Device A moves A -> LocalA, edits b1, leaves B intact -> PathConflict -> KeepLocal.
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/LocalA.nom")
            .expect("move A -> LocalA");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_a, "b1", body_patch("Local edit"))
            .expect("edit b1");
        let cycle1 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 1 PathConflict");
        let conflict1 = cycle1
            .conflicts
            .iter()
            .find(|r| r.kind == ConflictKind::PathConflict)
            .expect("PathConflict A")
            .clone();
        let detail1 = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict1.conflict_id)
            .expect("detail 1");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict1.conflict_id,
                expected_revision: detail1.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve PathConflict KeepLocal");

        // Device B deletes b1 on A at Notes/B.nom (advancing ETag to e2) -> Device A gets
        // DeletionConflict -> resolves KeepLocal (anchor now has e2 with prior [e1]).
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_block(&entity_a, "b1")
            .expect("delete b1 on B");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .core_mut(),
                &remote_b,
            )
            .expect("sync B e2");
        let cycle2 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 2 DeletionConflict");
        let conflict2 = cycle2
            .conflicts
            .iter()
            .find(|r| r.kind == ConflictKind::DeletionConflict)
            .expect("DeletionConflict A")
            .clone();
        let detail2 = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict2.conflict_id)
            .expect("detail 2");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict2.conflict_id,
                expected_revision: detail2.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve DeletionConflict KeepLocal");

        // Device B creates Entity C at Notes/LocalA.nom -> Device A gets same-path PathConflict
        // -> resolves KeepLocal -> turns Notes/A.nom anchor into entity_id: None with prior [e1].
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .create_entity(&document_create_request(
                "Notes/LocalA.nom",
                vec![text_block("bc", "Entity C", utc("2026-06-10T10:03:00Z"))],
            ))
            .expect("create C on B");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .core_mut(),
                &remote_b,
            )
            .expect("sync B C");
        let cycle3 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 3 same-path PathConflict");
        let conflict3 = cycle3
            .conflicts
            .iter()
            .find(|r| r.kind == ConflictKind::PathConflict && r.relative_path == "Notes/LocalA.nom")
            .expect("same-path PathConflict")
            .clone();
        let detail3 = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict3.conflict_id)
            .expect("detail 3");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict3.conflict_id,
                expected_revision: detail3.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve same-path PathConflict KeepLocal");

        // Restore remote snapshot S1 (Notes/B.nom = A v1 at e1) -> Cycle 4 triggers
        // SyncGenerationRollback on the unowned anchored delete at Notes/A.nom.
        simulator
            .restore_remote_snapshot(&snapshot_s1)
            .expect("restore S1");
        let cycle4 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 4 rollback");
        let rb_anchor = cycle4
            .conflicts
            .iter()
            .find(|r| {
                r.kind == ConflictKind::SyncGenerationRollback && r.relative_path == "Notes/A.nom"
            })
            .expect("SyncGenerationRollback on unowned anchor Notes/A.nom")
            .clone();
        let rb_detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&rb_anchor.conflict_id)
            .expect("rb detail");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: rb_anchor.conflict_id,
                expected_revision: rb_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve unowned anchor rollback KeepLocal");

        // Also resolve any other rollback conflict (e.g. LocalA missing from S1) via KeepLocal.
        for other in simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .list_sync_conflicts()
            .expect("list conflicts")
        {
            if other.relative_path != "Notes/B.nom" {
                let d = simulator
                    .device("device-a")
                    .expect("device-a")
                    .core()
                    .get_sync_conflict(&other.conflict_id)
                    .expect("other detail");
                let _ = simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut()
                    .resolve_sync_conflict(&ResolveSyncConflictRequest {
                        block_resolutions: None,
                        conflict_id: other.conflict_id,
                        expected_revision: d.current_local_revision,
                        merged_content: None,
                        strategy: SyncConflictResolutionStrategy::KeepLocal,
                    })
                    .expect("resolve other KeepLocal");
            }
        }

        // Cycle 5 must NOT resurrect deleted Entity B onto remote Notes/B.nom.
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 5");
        assert!(
            remote_a
                .get_object("Notes/B.nom")
                .expect("remote Notes/B.nom")
                .is_none(),
            "deleted Entity B must not be resurrected onto remote Notes/B.nom"
        );
    }

    #[test]
    fn anchored_three_way_local_move_cycle_with_conflict_must_not_lose_baseline_or_duplicate_ids() {
        let (_temp, mut simulator) =
            strict_two_device_simulator("anchored-three-way-cycle-preserve-baseline");
        let mut ids = BTreeMap::new();
        for (name, block_id, body) in [
            ("Notes/A.nom", "ba", "Entity A"),
            ("Notes/B.nom", "bb", "Entity B"),
            ("Notes/C.nom", "bc", "Entity C"),
            ("Notes/D.nom", "bd", "Entity D"),
            ("Notes/E.nom", "be", "Entity E"),
            ("Notes/F.nom", "bf", "Entity F"),
        ] {
            let id = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    name,
                    vec![text_block(block_id, body, utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create entity")
                .file
                .entity
                .id;
            ids.insert(name, id);
        }
        let entity_a = ids["Notes/A.nom"].clone();
        let entity_b = ids["Notes/B.nom"].clone();
        let entity_c = ids["Notes/C.nom"].clone();
        let entity_d = ids["Notes/D.nom"].clone();
        let entity_e = ids["Notes/E.nom"].clone();
        let entity_f = ids["Notes/F.nom"].clone();

        let _ = simulator.sync_device("device-a").expect("init A");
        let _ = simulator.sync_device("device-b").expect("init B");

        // Device B deletes B, D, F and moves A->B, C->D, E->F.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        for peer_id in [&entity_b, &entity_d, &entity_f] {
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .delete_entity(peer_id)
                .expect("delete peer on B");
        }
        for (eid, dest) in [
            (&entity_a, "Notes/B.nom"),
            (&entity_c, "Notes/D.nom"),
            (&entity_e, "Notes/F.nom"),
        ] {
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(eid, dest)
                .expect("move on B");
        }
        let _ = simulator.sync_device("device-b").expect("sync B moves");

        // Device A moves A->LocalA, C->LocalC, E->LocalE (editing be), leaving B, D, F intact.
        for (eid, dest) in [
            (&entity_a, "Notes/LocalA.nom"),
            (&entity_c, "Notes/LocalC.nom"),
            (&entity_e, "Notes/LocalE.nom"),
        ] {
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(eid, dest)
                .expect("move on A");
        }
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_e, "be", body_patch("Local E edit"))
            .expect("edit E on A");
        let cycle1 = simulator
            .sync_device("device-a")
            .expect("sync A 3 conflicts");
        for eid in [&entity_a, &entity_c, &entity_e] {
            let conflict = cycle1
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::PathConflict
                        && r.entity_id.as_deref() == Some(eid.as_str())
                })
                .expect("PathConflict for anchored entity");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve KeepLocal");
        }

        // Device A creates 3-anchor cycle: LocalA->C, LocalC->E, LocalE->A.
        // Device B deletes block `be` on E at Notes/F.nom so E hits DeletionConflict.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        for (eid, dest) in [
            (&entity_a, "Notes/C.nom"),
            (&entity_c, "Notes/E.nom"),
            (&entity_e, "Notes/A.nom"),
        ] {
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(eid, dest)
                .expect("move cycle on A");
        }
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_block(&entity_e, "be")
            .expect("delete be on B");
        let _ = simulator.sync_device("device-b").expect("sync B delete be");

        // Cycle 2 on A hits DeletionConflict on E; resolve via KeepLocal.
        let cycle2 = simulator.sync_device("device-a").expect("cycle 2 A");
        let del_e = cycle2
            .conflicts
            .iter()
            .find(|r| {
                r.kind == ConflictKind::DeletionConflict
                    && r.entity_id.as_deref() == Some(entity_e.as_str())
            })
            .expect("DeletionConflict on E");
        let detail_e = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&del_e.conflict_id)
            .expect("detail E");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: del_e.conflict_id.clone(),
                expected_revision: detail_e.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve E DeletionConflict KeepLocal");

        // Cycle 3 on A and Cycle 4 on B must converge cleanly with unique entity IDs.
        let cycle3 = simulator.sync_device("device-a").expect("cycle 3 A");
        assert!(
            cycle3.conflicts.is_empty(),
            "cycle 3 A must converge without duplicates or conflicts: {:?}",
            cycle3.conflicts
        );
        let remote_objects = simulator
            .remote()
            .list_objects()
            .expect("list remote objects");
        let remote_c_copies: Vec<String> = remote_objects
            .iter()
            .filter_map(|meta| {
                let obj = simulator
                    .remote()
                    .get_object(&meta.path)
                    .expect("get remote")
                    .expect("remote exists");
                String::from_utf8_lossy(&obj.bytes)
                    .contains(&entity_c)
                    .then(|| meta.path.clone())
            })
            .collect();
        assert_eq!(
            remote_c_copies,
            vec!["Notes/E.nom".to_owned()],
            "Entity C must exist at exactly one remote path, got {remote_c_copies:?}"
        );
        let cycle4 = simulator.sync_device("device-b").expect("cycle 4 B");
        assert!(
            cycle4.conflicts.is_empty(),
            "Device B must converge with 0 conflicts: {:?}",
            cycle4.conflicts
        );
        let _ = simulator
            .verify_vaults_converged("device-a", "device-b")
            .expect("A and B converged");
    }

    #[test]
    fn local_duplicate_id_at_resolved_remote_path_must_not_drop_anchored_baseline_or_duplicate_remote(
    ) {
        let (_temp, mut simulator) =
            strict_two_device_simulator("local-dup-id-at-resolved-remote-path");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let entity_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create B")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("device-a").expect("init A");
        let _ = simulator.sync_device("device-b").expect("init B");

        // Device B deletes B and moves A -> Notes/B.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_entity(&entity_b)
            .expect("delete B on B");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_a, "Notes/B.nom")
            .expect("move A -> B on B");
        let _ = simulator.sync_device("device-b").expect("sync B");

        // Device A moves A -> LocalA (leaving B at Notes/B.nom) -> PathConflict -> KeepLocal.
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/LocalA.nom")
            .expect("move A -> LocalA");
        let cycle1 = simulator.sync_device("device-a").expect("cycle 1 conflict");
        let conflict_a = cycle1
            .conflicts
            .iter()
            .find(|r| {
                r.kind == ConflictKind::PathConflict
                    && r.entity_id.as_deref() == Some(entity_a.as_str())
            })
            .expect("PathConflict A");
        let detail_a = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict_a.conflict_id)
            .expect("detail A");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict_a.conflict_id.clone(),
                expected_revision: detail_a.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve A KeepLocal");

        // Externally copy Notes/B.nom -> Notes/B_copy.nom creating a local DuplicateEntityId for B.
        let vault_a = simulator
            .device("device-a")
            .expect("device-a")
            .vault_dir()
            .to_path_buf();
        fs::copy(
            vault_a.join("Notes/B.nom"),
            vault_a.join("Notes/B_copy.nom"),
        )
        .expect("copy B to B_copy");

        let _ = simulator.sync_device("device-a").expect("cycle 2 A");
        let remote_objects = simulator
            .remote()
            .list_objects()
            .expect("list remote objects");
        let remote_a_copies: Vec<String> = remote_objects
            .iter()
            .filter_map(|meta| {
                let obj = simulator
                    .remote()
                    .get_object(&meta.path)
                    .expect("get remote")
                    .expect("remote exists");
                String::from_utf8_lossy(&obj.bytes)
                    .contains(&entity_a)
                    .then(|| meta.path.clone())
            })
            .collect();
        assert_eq!(
            remote_a_copies.len(),
            1,
            "Entity A must never be duplicated across remote paths when local B has a duplicate ID: {remote_a_copies:?}"
        );
    }

    #[test]
    fn stateless_vault_rollback_with_fresh_etags_must_flag_swapped_files_and_preserve_swap() {
        struct NoGenerationRemote<R>(R);
        impl<R: SyncRemote> SyncRemote for NoGenerationRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.0.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.0.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.0.put_object(path, bytes, condition)
            }

            fn delete_object(&self, path: &str, etag: &RemoteEtag) -> Result<(), RemoteError> {
                self.0.delete_object(path, etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                Ok(None)
            }
        }

        let (_temp, mut simulator) =
            strict_two_device_simulator("stateless-vault-rollback-fresh-etag-swap");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let entity_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create B")
            .file
            .entity
            .id;
        let entity_c = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/C.nom",
                vec![text_block("bc", "C v1", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create C")
            .file
            .entity
            .id;

        let remote = NoGenerationRemote(simulator.remote().device_client("device-a"));
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("sync S1");
        let snapshot_s1 = simulator.capture_remote_snapshot().expect("capture S1");

        // Swap A <-> B (without editing content) and edit C -> v2.
        let _ = simulator.advance_all_clocks(Duration::from_mins(2));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/Tmp.nom")
            .expect("A -> Tmp");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_b, "Notes/A.nom")
            .expect("B -> A");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/B.nom")
            .expect("Tmp -> B");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_c, "bc", body_patch("C v2"))
            .expect("edit C");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("sync T2");

        // Restore S1 and give Notes/A.nom and Notes/B.nom fresh WebDAV ETags.
        simulator
            .restore_remote_snapshot(&snapshot_s1)
            .expect("restore S1");
        for path in ["Notes/A.nom", "Notes/B.nom"] {
            let obj = remote
                .get_object(path)
                .expect("get restored")
                .expect("restored exists");
            let _ = remote
                .put_object(path, &obj.bytes, PutCondition::IfMatch(obj.meta.etag))
                .expect("rewrite with fresh ETag");
        }

        let cycle1 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("cycle 1 rollback");
        assert!(
            cycle1.conflicts.iter().any(|r| {
                r.kind == ConflictKind::SyncGenerationRollback
                    && r.entity_id.as_deref() == Some(entity_a.as_str())
            }),
            "vault-wide rollback with fresh ETags must record SyncGenerationRollback for Entity A: {:?}",
            cycle1.conflicts
        );
        assert!(
            cycle1.conflicts.iter().any(|r| {
                r.kind == ConflictKind::SyncGenerationRollback
                    && r.entity_id.as_deref() == Some(entity_b.as_str())
            }),
            "vault-wide rollback with fresh ETags must record SyncGenerationRollback for Entity B: {:?}",
            cycle1.conflicts
        );

        // Resolving ONLY C must NOT un-swap A and B on Cycle 2.
        let conflict_c = cycle1
            .conflicts
            .iter()
            .find(|r| r.entity_id.as_deref() == Some(entity_c.as_str()))
            .expect("conflict C")
            .clone();
        let detail_c = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict_c.conflict_id)
            .expect("detail C");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict_c.conflict_id,
                expected_revision: detail_c.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve C KeepLocal");

        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("cycle 2 with A and B still unresolved");
        assert_eq!(
            simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_entity(&entity_a)
                .expect("get A")
                .relative_path,
            "Notes/B.nom",
            "Entity A must remain at swapped path Notes/B.nom while rollback is unresolved"
        );
        assert_eq!(
            simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_entity(&entity_b)
                .expect("get B")
                .relative_path,
            "Notes/A.nom",
            "Entity B must remain at swapped path Notes/A.nom while rollback is unresolved"
        );

        // Now resolve remaining A and B conflicts via KeepLocal and verify clean convergence.
        for remaining in simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .list_sync_conflicts()
            .expect("list conflicts")
        {
            let d = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&remaining.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: remaining.conflict_id,
                    expected_revision: d.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve remaining KeepLocal");
        }
        let cycle3 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote,
            )
            .expect("cycle 3 converge");
        assert!(
            cycle3.conflicts.is_empty(),
            "cycle 3 after resolving all swap rollback conflicts must converge: {:?}",
            cycle3.conflicts
        );
        assert_eq!(
            simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_entity(&entity_a)
                .expect("get A")
                .relative_path,
            "Notes/B.nom"
        );
        assert_eq!(
            simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_entity(&entity_b)
                .expect("get B")
                .relative_path,
            "Notes/A.nom"
        );
    }

    #[test]
    fn vault_rollback_with_anchored_baseline_must_not_resurrect_deleted_entity_or_duplicate() {
        struct NoGenerationRemote<R>(R);
        impl<R: SyncRemote> SyncRemote for NoGenerationRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.0.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.0.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.0.put_object(path, bytes, condition)
            }

            fn delete_object(&self, path: &str, etag: &RemoteEtag) -> Result<(), RemoteError> {
                self.0.delete_object(path, etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                Ok(None)
            }
        }

        let (_temp, mut simulator) =
            strict_two_device_simulator("vault-rollback-anchored-no-resurrect");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let entity_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create B")
            .file
            .entity
            .id;
        let entity_c = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/C.nom",
                vec![text_block("bc", "C v1", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create C")
            .file
            .entity
            .id;

        let remote_a = NoGenerationRemote(simulator.remote().device_client("device-a"));
        let remote_b = NoGenerationRemote(simulator.remote().device_client("device-b"));
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("init A");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .core_mut(),
                &remote_b,
            )
            .expect("init B");

        // Device B deletes B and moves A -> Notes/B.nom; capture S1.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_entity(&entity_b)
            .expect("delete B on B");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_a, "Notes/B.nom")
            .expect("move A -> B on B");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .core_mut(),
                &remote_b,
            )
            .expect("sync B S1");
        let snapshot_s1 = simulator.capture_remote_snapshot().expect("capture S1");

        // Device A moves A -> LocalA, edits C -> v2, syncs A -> PathConflict on A -> KeepLocal.
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/LocalA.nom")
            .expect("move A -> LocalA");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_c, "bc", body_patch("C v2"))
            .expect("edit C");
        let cycle1 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 1 A");
        let conflict_a = cycle1
            .conflicts
            .iter()
            .find(|r| r.kind == ConflictKind::PathConflict)
            .expect("PathConflict A")
            .clone();
        let detail_a = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict_a.conflict_id)
            .expect("detail A");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict_a.conflict_id,
                expected_revision: detail_a.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve A KeepLocal");

        // Delete both A and B locally on Device A, then restore S1.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .delete_entity(&entity_a)
            .expect("delete A on A");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .delete_entity(&entity_b)
            .expect("delete B on A");
        simulator
            .restore_remote_snapshot(&snapshot_s1)
            .expect("restore S1");

        // Cycle 2 triggers rollback via Notes/C.nom; resolve all reported conflicts via KeepLocal.
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 2 rollback");
        for conflict in simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .list_sync_conflicts()
            .expect("list conflicts")
        {
            let d = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id,
                    expected_revision: d.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve rollback KeepLocal");
        }

        // Cycle 3 must delete remote Notes/B.nom and never resurrect deleted Entity A locally.
        let cycle3 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 3 converge");
        assert!(
            cycle3.conflicts.is_empty(),
            "cycle 3 must converge cleanly: {:?}",
            cycle3.conflicts
        );
        assert!(
            !simulator
                .device("device-a")
                .expect("device-a")
                .vault_dir()
                .join("Notes/B.nom")
                .exists(),
            "deleted Entity A must not be resurrected locally at Notes/B.nom"
        );
        assert!(
            remote_a
                .get_object("Notes/B.nom")
                .expect("remote Notes/B.nom")
                .is_none(),
            "deleted Entity A must be deleted from remote Notes/B.nom"
        );
    }

    #[test]
    fn keep_remote_on_anchored_cycle_conflict_must_check_baseline_ownership_and_avoid_duplicates() {
        // Part 3A: KeepRemote on DeletionConflict in a local swap cycle [A: B->C, C: C->B] must
        // keep A at Notes/C.nom instead of failing with TargetPathExists against C at Notes/B.nom.
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("anchored-cycle-keep-remote-3a");
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("ba", "Base A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/B.nom",
                    vec![text_block("bb", "Base B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B")
                .file
                .entity
                .id;
            let entity_c = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/C.nom",
                    vec![text_block("bc", "Base C", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create C")
                .file
                .entity
                .id;
            let _ = simulator.sync_device("device-a").expect("init A");
            let _ = simulator.sync_device("device-b").expect("init B");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_b, "Notes/RemoteB.nom")
                .expect("B -> RemoteB");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_a, "Notes/B.nom")
                .expect("A -> B");
            let _ = simulator.sync_device("device-b").expect("sync B");

            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/LocalA.nom")
                .expect("A -> LocalA");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_a, "ba", body_patch("Local A"))
                .expect("edit A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_b, "Notes/LocalB.nom")
                .expect("B -> LocalB");
            let cycle1 = simulator
                .sync_device("device-a")
                .expect("cycle 1 conflicts");
            let conflict_a = cycle1
                .conflicts
                .iter()
                .find(|r| r.entity_id.as_deref() == Some(entity_a.as_str()))
                .expect("conflict A");
            let conflict_b = cycle1
                .conflicts
                .iter()
                .find(|r| r.entity_id.as_deref() == Some(entity_b.as_str()))
                .expect("conflict B");
            for (cid, strat) in [
                (
                    &conflict_a.conflict_id,
                    SyncConflictResolutionStrategy::KeepLocal,
                ),
                (
                    &conflict_b.conflict_id,
                    SyncConflictResolutionStrategy::KeepRemote,
                ),
            ] {
                let d = simulator
                    .device("device-a")
                    .expect("device-a")
                    .core()
                    .get_sync_conflict(cid)
                    .expect("detail");
                let _ = simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut()
                    .resolve_sync_conflict(&ResolveSyncConflictRequest {
                        block_resolutions: None,
                        conflict_id: cid.clone(),
                        expected_revision: d.current_local_revision,
                        merged_content: None,
                        strategy: strat,
                    })
                    .expect("resolve");
            }

            // Device B deletes block ba on A; Device A swaps C -> B and A -> C.
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .delete_block(&entity_a, "ba")
                .expect("delete ba on B");
            let _ = simulator.sync_device("device-b").expect("sync B delete ba");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_c, "Notes/B.nom")
                .expect("C -> B");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/C.nom")
                .expect("A -> C");

            let cycle2 = simulator.sync_device("device-a").expect("cycle 2 swap del");
            let del_a = cycle2
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::DeletionConflict
                        && r.entity_id.as_deref() == Some(entity_a.as_str())
                })
                .expect("DeletionConflict for A");
            let del_detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&del_a.conflict_id)
                .expect("del detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: del_a.conflict_id.clone(),
                    expected_revision: del_detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepRemote,
                })
                .expect("KeepRemote on anchored cycle DeletionConflict must not fail with TargetPathExists");

            let cycle3 = simulator.sync_device("device-a").expect("cycle 3 converge");
            assert!(
                cycle3.conflicts.is_empty(),
                "cycle 3 must converge cleanly: {:?}",
                cycle3.conflicts
            );
            let cycle4 = simulator.sync_device("device-b").expect("cycle 4 B");
            assert!(
                cycle4.conflicts.is_empty(),
                "Device B must converge cleanly: {:?}",
                cycle4.conflicts
            );
            let _ = simulator
                .verify_vaults_converged("device-a", "device-b")
                .expect("A and B converged");
        }
    }

    #[test]
    fn chained_unowned_anchored_rollback_keep_local_must_preserve_downstream_anchor() {
        struct NoGenerationRemote<R>(R);
        impl<R: SyncRemote> SyncRemote for NoGenerationRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.0.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.0.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.0.put_object(path, bytes, condition)
            }

            fn delete_object(&self, path: &str, etag: &RemoteEtag) -> Result<(), RemoteError> {
                self.0.delete_object(path, etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                Ok(None)
            }
        }

        let (_temp, mut simulator) =
            strict_two_device_simulator("chained-unowned-anchored-rollback");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("ba", "Base A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let entity_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bb", "Base B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create B")
            .file
            .entity
            .id;
        let entity_c = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/C.nom",
                vec![text_block("bc", "Base C", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create C")
            .file
            .entity
            .id;
        let remote_a = NoGenerationRemote(simulator.remote().device_client("device-a"));
        let remote_b = NoGenerationRemote(simulator.remote().device_client("device-b"));
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("init A");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .core_mut(),
                &remote_b,
            )
            .expect("init B");

        // Device B shifts chain C->RemoteC, B->C, A->B; capture S1.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_c, "Notes/RemoteC.nom")
            .expect("C -> RemoteC");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_b, "Notes/C.nom")
            .expect("B -> C");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_a, "Notes/B.nom")
            .expect("A -> B");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .core_mut(),
                &remote_b,
            )
            .expect("sync B S1");
        let snapshot_s1 = simulator.capture_remote_snapshot().expect("capture S1");

        // Device A moves A->LocalA (edits ba), B->LocalB (edits bb), C->LocalC.
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/LocalA.nom")
            .expect("A -> LocalA");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_a, "ba", body_patch("Local A"))
            .expect("edit A");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_b, "Notes/LocalB.nom")
            .expect("B -> LocalB");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_b, "bb", body_patch("Local B"))
            .expect("edit B");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_c, "Notes/LocalC.nom")
            .expect("C -> LocalC");

        let cycle1 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 1 3 PathConflicts");
        for eid in [&entity_a, &entity_b] {
            let c = cycle1
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::PathConflict
                        && r.entity_id.as_deref() == Some(eid.as_str())
                })
                .expect("PathConflict");
            let d = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&c.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: c.conflict_id.clone(),
                    expected_revision: d.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve PathConflict KeepLocal");
        }

        // Device B deletes ba on A and bb on B -> Cycle 2 DeletionConflicts -> KeepLocal (adds priors).
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_block(&entity_a, "ba")
            .expect("delete ba");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_block(&entity_b, "bb")
            .expect("delete bb");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .core_mut(),
                &remote_b,
            )
            .expect("sync B e2");
        let cycle2 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 2 DeletionConflicts");
        for eid in [&entity_a, &entity_b] {
            let c = cycle2
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::DeletionConflict
                        && r.entity_id.as_deref() == Some(eid.as_str())
                })
                .expect("DeletionConflict");
            let d = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&c.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: c.conflict_id.clone(),
                    expected_revision: d.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve DeletionConflict KeepLocal");
        }

        // Device B creates D at LocalA and E at LocalB -> Cycle 3 same-path PathConflicts ->
        // KeepLocal converts both Notes/A.nom -> Notes/B.nom and Notes/B.nom -> Notes/C.nom into
        // chained unowned anchors (entity_id: None).
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .create_entity(&document_create_request(
                "Notes/LocalA.nom",
                vec![text_block("bd", "Entity D", utc("2026-06-10T10:03:00Z"))],
            ))
            .expect("create D");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .create_entity(&document_create_request(
                "Notes/LocalB.nom",
                vec![text_block("be", "Entity E", utc("2026-06-10T10:03:00Z"))],
            ))
            .expect("create E");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .core_mut(),
                &remote_b,
            )
            .expect("sync B D+E");
        let cycle3 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 3 same-path PathConflicts");
        for path in ["Notes/LocalA.nom", "Notes/LocalB.nom"] {
            let c = cycle3
                .conflicts
                .iter()
                .find(|r| r.kind == ConflictKind::PathConflict && r.relative_path == path)
                .expect("same-path PathConflict");
            let d = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&c.conflict_id)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: c.conflict_id.clone(),
                    expected_revision: d.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepLocal,
                })
                .expect("resolve same-path KeepLocal");
        }

        // Restore S1 -> Cycle 4 triggers rollback on chained unowned anchors.
        simulator
            .restore_remote_snapshot(&snapshot_s1)
            .expect("restore S1");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 4 rollback");

        // Resolve Notes/A.nom FIRST (while Notes/B.nom still holds the downstream unowned anchor),
        // then resolve all remaining conflicts (KeepRemote for C, KeepLocal for rollbacks).
        let mut conflicts = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .list_sync_conflicts()
            .expect("list conflicts");
        conflicts.sort_by_key(|c| {
            if c.relative_path == "Notes/A.nom" {
                0u8
            } else if c.relative_path == "Notes/B.nom" {
                1u8
            } else if c.entity_id.as_deref() == Some(entity_c.as_str()) {
                2u8
            } else {
                3u8
            }
        });
        for c in conflicts {
            let d = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&c.conflict_id)
                .expect("detail");
            let strategy = if c.kind == ConflictKind::PathConflict
                && c.entity_id.as_deref() == Some(entity_c.as_str())
            {
                SyncConflictResolutionStrategy::KeepRemote
            } else {
                SyncConflictResolutionStrategy::KeepLocal
            };
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: c.conflict_id,
                    expected_revision: d.current_local_revision,
                    merged_content: None,
                    strategy,
                })
                .expect("resolve cycle 4 conflict");
        }

        // Cycle 5 must delete BOTH stale remote Notes/B.nom (A v1) and Notes/C.nom (B v1) with 0 conflicts.
        let cycle5 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 5 converge");
        assert!(
            cycle5.conflicts.is_empty(),
            "cycle 5 must converge cleanly without DuplicateEntityId: {:?}",
            cycle5.conflicts
        );
        assert!(
            remote_a
                .get_object("Notes/C.nom")
                .expect("remote Notes/C.nom")
                .is_none(),
            "downstream chained unowned anchor must delete stale remote Notes/C.nom"
        );
    }

    #[test]
    fn anchored_local_move_clears_earlier_entity_placeholder_without_spurious_conflict() {
        let (_temp, mut simulator) =
            strict_two_device_simulator("anchored-move-clear-earlier-placeholder");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let entity_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create B")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("device-a").expect("init A");
        let _ = simulator.sync_device("device-b").expect("init B");

        // Create same-path PathConflict on Notes/LocalB.nom -> KeepLocal leaves unowned placeholder
        // at baseline["Notes/B.nom"] with eB1.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .create_entity(&document_create_request(
                "Notes/LocalB.nom",
                vec![text_block("bc", "Entity C", utc("2026-06-10T10:01:00Z"))],
            ))
            .expect("create C on B");
        let _ = simulator.sync_device("device-b").expect("sync B C");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_b, "Notes/LocalB.nom")
            .expect("move B -> LocalB");
        let cycle1 = simulator.sync_device("device-a").expect("cycle 1 conflict");
        let c1 = cycle1
            .conflicts
            .iter()
            .find(|r| r.kind == ConflictKind::PathConflict && r.relative_path == "Notes/LocalB.nom")
            .expect("PathConflict LocalB");
        let d1 = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&c1.conflict_id)
            .expect("detail 1");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: c1.conflict_id.clone(),
                expected_revision: d1.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve LocalB KeepLocal");

        // Device B deletes B and moves A -> Notes/B.nom (eA2 != eB1); Device A moves A -> LocalA.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_entity(&entity_b)
            .expect("delete B on B");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_a, "Notes/B.nom")
            .expect("move A -> B on B");
        let _ = simulator.sync_device("device-b").expect("sync B move A");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/LocalA.nom")
            .expect("move A -> LocalA");
        let cycle2 = simulator.sync_device("device-a").expect("cycle 2 conflict");
        let c2 = cycle2
            .conflicts
            .iter()
            .find(|r| {
                r.kind == ConflictKind::PathConflict
                    && r.entity_id.as_deref() == Some(entity_a.as_str())
            })
            .expect("PathConflict A");
        let d2 = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&c2.conflict_id)
            .expect("detail 2");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: c2.conflict_id.clone(),
                expected_revision: d2.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve A KeepLocal");

        // Device A creates brand-new Entity D at Notes/B.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let entity_d = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bd", "Entity D", utc("2026-06-10T10:03:00Z"))],
            ))
            .expect("create D at Notes/B.nom")
            .file
            .entity
            .id;

        let cycle3 = simulator.sync_device("device-a").expect("cycle 3 converge");
        assert!(
            cycle3.conflicts.is_empty(),
            "cycle 3 must push new Entity D cleanly without spurious FileEditDeleteConflict: {:?}",
            cycle3.conflicts
        );
        let remote_d = simulator
            .remote()
            .get_object("Notes/B.nom")
            .expect("remote Notes/B.nom")
            .expect("remote Notes/B.nom exists");
        assert!(
            String::from_utf8_lossy(&remote_d.bytes).contains(&entity_d),
            "remote Notes/B.nom must contain brand-new Entity D"
        );
        // Device B accepts Device A's KeepLocal winner (Entity B) at Notes/LocalB.nom and pulls D.
        let cycle4 = simulator.sync_device("device-b").expect("cycle 4 B");
        for mismatch in &cycle4.conflicts {
            assert_eq!(mismatch.relative_path, "Notes/LocalB.nom");
            let d = simulator
                .device("device-b")
                .expect("device-b")
                .core()
                .get_sync_conflict(&mismatch.conflict_id)
                .expect("mismatch detail");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: mismatch.conflict_id.clone(),
                    expected_revision: d.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepRemote,
                })
                .expect("resolve B KeepRemote on LocalB");
        }
        let cycle5 = simulator.sync_device("device-b").expect("cycle 5 B");
        assert!(
            cycle5.conflicts.is_empty(),
            "Device B must converge cleanly: {:?}",
            cycle5.conflicts
        );
        let _ = simulator
            .verify_vaults_converged("device-a", "device-b")
            .expect("A and B converged");
    }

    #[test]
    fn same_path_conflict_keep_local_with_new_file_at_old_path_must_not_duplicate_remote_entity() {
        let (_temp, mut simulator) =
            strict_two_device_simulator("same-path-keep-local-new-file-at-old-path");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("device-a").expect("init A");
        let _ = simulator.sync_device("device-b").expect("init B");

        // Device B creates Entity C at Notes/LocalA.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .create_entity(&document_create_request(
                "Notes/LocalA.nom",
                vec![text_block("bc", "Entity C", utc("2026-06-10T10:01:00Z"))],
            ))
            .expect("create C on B");
        let _ = simulator.sync_device("device-b").expect("sync B C");

        // Device A moves A -> Notes/LocalA.nom and creates new Entity D at Notes/A.nom.
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/LocalA.nom")
            .expect("move A -> LocalA");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("bd", "Entity D", utc("2026-06-10T10:01:00Z"))],
            ))
            .expect("create D at Notes/A.nom");

        let cycle1 = simulator.sync_device("device-a").expect("cycle 1 conflict");
        let conflict = cycle1
            .conflicts
            .iter()
            .find(|r| r.kind == ConflictKind::PathConflict && r.relative_path == "Notes/LocalA.nom")
            .expect("PathConflict at Notes/LocalA.nom");
        let detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict.conflict_id)
            .expect("detail");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict.conflict_id.clone(),
                expected_revision: detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve PathConflict KeepLocal");

        let cycle2 = simulator.sync_device("device-a").expect("cycle 2 converge");
        assert!(
            cycle2.conflicts.is_empty(),
            "cycle 2 must overwrite old remote A with new Entity D without EntityMismatch: {:?}",
            cycle2.conflicts
        );
        let remote_a_copies: Vec<String> = simulator
            .remote()
            .list_objects()
            .expect("list remote")
            .into_iter()
            .filter_map(|meta| {
                let obj = simulator
                    .remote()
                    .get_object(&meta.path)
                    .expect("get remote")
                    .expect("remote exists");
                String::from_utf8_lossy(&obj.bytes)
                    .contains(&entity_a)
                    .then_some(meta.path)
            })
            .collect();
        assert_eq!(
            remote_a_copies,
            vec!["Notes/LocalA.nom".to_owned()],
            "Entity A must not be duplicated on remote: {remote_a_copies:?}"
        );
        let cycle3 = simulator.sync_device("device-b").expect("cycle 3 B");
        assert!(
            cycle3.conflicts.is_empty(),
            "Device B must converge cleanly: {:?}",
            cycle3.conflicts
        );
        let _ = simulator
            .verify_vaults_converged("device-a", "device-b")
            .expect("A and B converged");
    }

    #[test]
    fn local_duplicate_on_anchored_entity_must_not_leave_stuck_phantom_conflict_at_remote_path() {
        let (_temp, mut simulator) =
            strict_two_device_simulator("anchored-local-dup-no-phantom-conflict");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let entity_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create B")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("device-a").expect("init A");
        let _ = simulator.sync_device("device-b").expect("init B");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_b, "Notes/RemoteB.nom")
            .expect("B -> RemoteB");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_a, "Notes/B.nom")
            .expect("A -> B");
        let _ = simulator.sync_device("device-b").expect("sync B");

        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/LocalA.nom")
            .expect("A -> LocalA");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_b, "Notes/LocalB.nom")
            .expect("B -> LocalB");
        let cycle1 = simulator
            .sync_device("device-a")
            .expect("cycle 1 conflicts");
        let conflict_a = cycle1
            .conflicts
            .iter()
            .find(|r| r.entity_id.as_deref() == Some(entity_a.as_str()))
            .expect("conflict A");
        let conflict_b = cycle1
            .conflicts
            .iter()
            .find(|r| r.entity_id.as_deref() == Some(entity_b.as_str()))
            .expect("conflict B");
        for (cid, strat) in [
            (
                &conflict_a.conflict_id,
                SyncConflictResolutionStrategy::KeepLocal,
            ),
            (
                &conflict_b.conflict_id,
                SyncConflictResolutionStrategy::KeepRemote,
            ),
        ] {
            let d = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(cid)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: cid.clone(),
                    expected_revision: d.current_local_revision,
                    merged_content: None,
                    strategy: strat,
                })
                .expect("resolve");
        }

        // Externally copy LocalA -> LocalA_copy creating local DuplicateEntityId on anchored A.
        let vault_a = simulator
            .device("device-a")
            .expect("device-a")
            .vault_dir()
            .to_path_buf();
        fs::copy(
            vault_a.join("Notes/LocalA.nom"),
            vault_a.join("Notes/LocalA_copy.nom"),
        )
        .expect("copy LocalA");
        let _ = simulator.sync_device("device-a").expect("cycle 2 dup");

        // Remove duplicate copy and sync again -> zero conflicts must remain in conflicts.json.
        fs::remove_file(vault_a.join("Notes/LocalA_copy.nom")).expect("remove copy");
        let _ = simulator.sync_device("device-a").expect("cycle 3 converge");
        let _ = simulator.sync_device("device-a").expect("cycle 4 verify");
        let _ = simulator.sync_device("device-b").expect("cycle 5 B");
        let remaining = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .list_sync_conflicts()
            .expect("list conflicts");
        assert!(
            remaining.is_empty(),
            "no phantom DuplicateEntityId conflict may remain stuck at Notes/B.nom: {remaining:?}"
        );
        let _ = simulator
            .verify_vaults_converged("device-a", "device-b")
            .expect("A and B converged");
    }

    #[test]
    fn anchored_baseline_rollback_prescan_must_preserve_post_backup_files() {
        struct NoGenerationRemote<R>(R);
        impl<R: SyncRemote> SyncRemote for NoGenerationRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.0.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.0.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.0.put_object(path, bytes, condition)
            }

            fn delete_object(&self, path: &str, etag: &RemoteEtag) -> Result<(), RemoteError> {
                self.0.delete_object(path, etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                Ok(None)
            }
        }

        let (_temp, mut simulator) = strict_two_device_simulator("anchored-prescan-rollback");
        let entity_c = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/C.nom",
                vec![text_block("bc", "Base C", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create C")
            .file
            .entity
            .id;
        let entity_d = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/D.nom",
                vec![text_block("bd", "Base D", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create D")
            .file
            .entity
            .id;
        let remote_a = NoGenerationRemote(simulator.remote().device_client("device-a"));
        let remote_b = NoGenerationRemote(simulator.remote().device_client("device-b"));
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("init A");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .core_mut(),
                &remote_b,
            )
            .expect("init B");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_d, "Notes/RemoteD.nom")
            .expect("D -> RemoteD");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_c, "Notes/D.nom")
            .expect("C -> D");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .core_mut(),
                &remote_b,
            )
            .expect("sync B S1");
        let snapshot_s1 = simulator.capture_remote_snapshot().expect("capture S1");

        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_c, "Notes/LocalC.nom")
            .expect("C -> LocalC");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_c, "bc", body_patch("Edited C on A"))
            .expect("edit C");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_d, "Notes/LocalD.nom")
            .expect("D -> LocalD");
        let cycle1 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 1 conflicts");
        let conflict_c = cycle1
            .conflicts
            .iter()
            .find(|r| r.entity_id.as_deref() == Some(entity_c.as_str()))
            .expect("divergent conflict C");
        let detail_c = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict_c.conflict_id)
            .expect("detail C");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict_c.conflict_id.clone(),
                expected_revision: detail_c.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve C KeepLocal leaving D unresolved");

        let _ = simulator.advance_all_clocks(Duration::from_mins(2));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_block(&entity_c, "bc")
            .expect("delete block bc on B");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .create_entity(&document_create_request(
                "Notes/PostBackup.nom",
                vec![text_block(
                    "bz",
                    "Post-backup Z",
                    utc("2026-06-10T10:03:00Z"),
                )],
            ))
            .expect("create PostBackup");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .core_mut(),
                &remote_b,
            )
            .expect("sync B post-backup");

        let cycle2 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 2");
        assert!(
            simulator
                .device("device-a")
                .expect("device-a")
                .vault_dir()
                .join("Notes/PostBackup.nom")
                .is_file(),
            "PostBackup.nom must be pulled in cycle 2"
        );
        let del_conflict_c = cycle2
            .conflicts
            .iter()
            .find(|r| {
                r.kind == ConflictKind::DeletionConflict
                    && r.entity_id.as_deref() == Some(entity_c.as_str())
            })
            .expect("DeletionConflict on anchored C");
        let del_detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&del_conflict_c.conflict_id)
            .expect("detail deletion conflict");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: del_conflict_c.conflict_id.clone(),
                expected_revision: del_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve DeletionConflict KeepLocal");

        let _ = simulator.advance_all_clocks(Duration::from_mins(2));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .create_entity(&document_create_request(
                "Notes/LocalC.nom",
                vec![text_block("be", "Entity E", utc("2026-06-10T10:05:00Z"))],
            ))
            .expect("create E at LocalC");
        let _ = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-b")
                    .expect("device-b")
                    .core_mut(),
                &remote_b,
            )
            .expect("sync B E");
        let cycle3 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 3");
        let path_conflict = cycle3
            .conflicts
            .iter()
            .find(|r| r.kind == ConflictKind::PathConflict && r.relative_path == "Notes/LocalC.nom")
            .expect("same-path PathConflict at LocalC");
        let path_detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&path_conflict.conflict_id)
            .expect("detail path conflict");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: path_conflict.conflict_id.clone(),
                expected_revision: path_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve same-path PathConflict KeepLocal");

        // Roll back remote to S1 (Notes/D.nom regresses to eC1; Notes/PostBackup.nom is absent).
        simulator
            .restore_remote_snapshot(&snapshot_s1)
            .expect("restore S1");
        let cycle4 = SyncEngine::new()
            .sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &remote_a,
            )
            .expect("cycle 4 rollback");
        assert!(
            simulator
                .device("device-a")
                .expect("device-a")
                .vault_dir()
                .join("Notes/PostBackup.nom")
                .is_file(),
            "PostBackup.nom MUST survive rollback detected via anchored baseline: {cycle4:?}"
        );
        assert!(
            cycle4
                .conflicts
                .iter()
                .any(|r| r.kind == ConflictKind::SyncGenerationRollback
                    && r.relative_path == "Notes/PostBackup.nom"),
            "PostBackup.nom must record SyncGenerationRollback instead of silent delete: {cycle4:?}"
        );
    }

    #[test]
    fn unowned_anchored_delete_must_not_erase_unrelated_entity_occupying_remote_path() {
        let (_temp, mut simulator) =
            strict_two_device_simulator("unowned-anchored-delete-unrelated-entity");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let entity_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create B")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("device-a").expect("init A");
        let _ = simulator.sync_device("device-b").expect("init B");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_b, "Notes/RemoteB.nom")
            .expect("B -> RemoteB");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_a, "Notes/B.nom")
            .expect("A -> B");
        let _ = simulator.sync_device("device-b").expect("sync B 1");

        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/LocalA.nom")
            .expect("A -> LocalA");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_b, "Notes/LocalB.nom")
            .expect("B -> LocalB");
        let cycle1 = simulator.sync_device("device-a").expect("cycle 1");
        let conflict_a = cycle1
            .conflicts
            .iter()
            .find(|r| r.entity_id.as_deref() == Some(entity_a.as_str()))
            .expect("conflict A");
        let conflict_b = cycle1
            .conflicts
            .iter()
            .find(|r| r.entity_id.as_deref() == Some(entity_b.as_str()))
            .expect("conflict B");
        let detail_a = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict_a.conflict_id)
            .expect("detail A");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict_a.conflict_id.clone(),
                expected_revision: detail_a.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve A KeepLocal");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .create_entity(&document_create_request(
                "Notes/LocalA.nom",
                vec![text_block("be", "Entity E", utc("2026-06-10T10:02:00Z"))],
            ))
            .expect("create E at LocalA");
        let _ = simulator.sync_device("device-b").expect("sync B E");

        let cycle2 = simulator.sync_device("device-a").expect("cycle 2");
        let same_path_conflict = cycle2
            .conflicts
            .iter()
            .find(|r| r.kind == ConflictKind::PathConflict && r.relative_path == "Notes/LocalA.nom")
            .expect("same-path conflict on LocalA");
        for (cid, strat) in [
            (
                &same_path_conflict.conflict_id,
                SyncConflictResolutionStrategy::KeepLocal,
            ),
            (
                &conflict_b.conflict_id,
                SyncConflictResolutionStrategy::KeepRemote,
            ),
        ] {
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(cid)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: cid.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: strat,
                })
                .expect("resolve");
        }

        // Device B deletes A at Notes/B.nom and moves Entity B back to Notes/B.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_entity(&entity_a)
            .expect("delete A on B");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_b, "Notes/B.nom")
            .expect("move B -> B");
        let _ = simulator.sync_device("device-b").expect("sync B move back");

        let cycle3 = simulator.sync_device("device-a").expect("cycle 3");
        assert!(
            cycle3.conflicts.is_empty(),
            "stale unowned anchor must retire without conflicting on Entity B: {cycle3:?}"
        );
        let cycle4 = simulator.sync_device("device-a").expect("cycle 4");
        assert!(
            cycle4.conflicts.is_empty(),
            "cycle 4 must remain conflict-free: {cycle4:?}"
        );
        let cycle5_b = simulator.sync_device("device-b").expect("cycle 5 B");
        assert!(
            simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_entity(&entity_b)
                .is_ok(),
            "Entity B must NEVER be erased from device-a"
        );
        assert!(
            simulator
                .device("device-b")
                .expect("device-b")
                .core()
                .get_entity(&entity_b)
                .is_ok(),
            "Entity B must NEVER be erased from device-b"
        );
        if let Some(mismatch) = cycle5_b
            .conflicts
            .iter()
            .find(|r| r.relative_path == "Notes/LocalA.nom")
        {
            let detail_b = simulator
                .device("device-b")
                .expect("device-b")
                .core()
                .get_sync_conflict(&mismatch.conflict_id)
                .expect("detail B");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: mismatch.conflict_id.clone(),
                    expected_revision: detail_b.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepRemote,
                })
                .expect("resolve B EntityMismatch KeepRemote");
            let _ = simulator.sync_device("device-b").expect("sync B final");
        }
        let _ = simulator
            .verify_vaults_converged("device-a", "device-b")
            .expect("vaults converged");
    }

    #[test]
    fn convergent_move_collision_keep_remote_must_not_erase_displaced_entity() {
        let (_temp, mut simulator) =
            strict_two_device_simulator("convergent-move-keep-remote-displaced");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let entity_c = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/C.nom",
                vec![text_block("bc", "Entity C", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create C")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("device-a").expect("init A");
        let _ = simulator.sync_device("device-b").expect("init B");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_c, "Notes/B.nom")
            .expect("C -> B on B");
        let _ = simulator.sync_device("device-b").expect("sync B");

        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/B.nom")
            .expect("A -> B on A");
        let cycle1 = simulator.sync_device("device-a").expect("cycle 1");
        let path_conflicts: Vec<_> = cycle1
            .conflicts
            .iter()
            .filter(|r| r.kind == ConflictKind::PathConflict && r.relative_path == "Notes/B.nom")
            .collect();
        assert_eq!(
            path_conflicts.len(),
            1,
            "convergent move collision must emit exactly one PathConflict, got: {path_conflicts:?}"
        );

        let conflict = path_conflicts[0];
        let detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict.conflict_id)
            .expect("detail");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict.conflict_id.clone(),
                expected_revision: detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepRemote,
            })
            .expect("resolve KeepRemote");

        let cycle2 = simulator.sync_device("device-a").expect("cycle 2");
        assert!(
            cycle2.conflicts.is_empty(),
            "cycle 2 after KeepRemote must converge cleanly: {cycle2:?}"
        );
        let _ = simulator.sync_device("device-b").expect("cycle 3 B");

        let restored_a = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_entity(&entity_a)
            .expect("displaced Entity A must be restored on device-a");
        assert_eq!(restored_a.relative_path, "Notes/A.nom");
        let kept_c = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_entity(&entity_c)
            .expect("Entity C must reside at Notes/B.nom");
        assert_eq!(kept_c.relative_path, "Notes/B.nom");
        let _ = simulator
            .verify_vaults_converged("device-a", "device-b")
            .expect("vaults converged");
    }

    #[test]
    fn local_move_with_remote_delete_and_replacement_must_not_duplicate_baseline_entity_id() {
        let (_temp, mut simulator) =
            strict_two_device_simulator("local-move-remote-delete-replace");
        let entity_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bb", "Base B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create B")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("device-a").expect("init A");
        let _ = simulator.sync_device("device-b").expect("init B");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .delete_entity(&entity_b)
            .expect("delete B on B");
        let entity_c = simulator
            .device_mut("device-b")
            .expect("device-b")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bc", "Entity C", utc("2026-06-10T10:01:00Z"))],
            ))
            .expect("create C at B")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("device-b").expect("sync B replace");

        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_b, "Notes/LocalB.nom")
            .expect("move B -> LocalB");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .update_block(&entity_b, "bb", body_patch("Local B v2"))
            .expect("edit B");
        let cycle1 = simulator.sync_device("device-a").expect("cycle 1");
        assert!(
            cycle1.conflicts.is_empty(),
            "local move + remote delete/replace must pull C and push LocalB cleanly: {cycle1:?}"
        );
        let _ = simulator
            .sync_device("device-b")
            .expect("sync B pull LocalB");

        // Single-sided remote edit on LocalB must pull cleanly without spurious conflict.
        let _ = simulator.advance_all_clocks(Duration::from_mins(2));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .update_block(&entity_b, "bb", body_patch("Remote B v3"))
            .expect("edit B on B");
        let _ = simulator.sync_device("device-b").expect("sync B edit");

        let cycle2 = simulator.sync_device("device-a").expect("cycle 2");
        assert!(
            cycle2.conflicts.is_empty(),
            "follow-up single-sided edit must not hit stale duplicate baseline: {cycle2:?}"
        );
        assert_eq!(
            simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_entity(&entity_c)
                .expect("Entity C on A")
                .relative_path,
            "Notes/B.nom"
        );
        let _ = simulator
            .verify_vaults_converged("device-a", "device-b")
            .expect("vaults converged");
    }

    #[test]
    fn shifted_entity_and_anchored_rollback_must_not_emit_phantom_conflicts_or_duplicate_remote() {
        struct NoGenerationRemote<R>(R);
        impl<R: SyncRemote> SyncRemote for NoGenerationRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.0.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.0.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.0.put_object(path, bytes, condition)
            }

            fn delete_object(&self, path: &str, etag: &RemoteEtag) -> Result<(), RemoteError> {
                self.0.delete_object(path, etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                Ok(None)
            }
        }

        // Part A: 2-file shift rollback (A->B, B->C) resolved via KeepLocal in both orders.
        for reverse_order in [false, true] {
            let (_temp, mut simulator) = strict_two_device_simulator(if reverse_order {
                "shift-rollback-reverse"
            } else {
                "shift-rollback-forward"
            });
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("ba", "A v1", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/B.nom",
                    vec![text_block("bb", "B v1", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B")
                .file
                .entity
                .id;
            let entity_d = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/D.nom",
                    vec![text_block("bd", "D v1", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create D")
                .file
                .entity
                .id;
            let remote_a = NoGenerationRemote(simulator.remote().device_client("device-a"));
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("sync S1");
            let snapshot_s1 = simulator.capture_remote_snapshot().expect("capture S1");

            let _ = simulator.advance_all_clocks(Duration::from_mins(2));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_b, "Notes/C.nom")
                .expect("B -> C");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/B.nom")
                .expect("A -> B");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_d, "bd", body_patch("D v2"))
                .expect("edit D");
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("sync S2");

            simulator
                .restore_remote_snapshot(&snapshot_s1)
                .expect("restore S1");
            let cycle1 = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("rollback cycle");
            assert_eq!(
                cycle1.conflicts.len(),
                3,
                "must emit exactly 3 rollback conflicts (A, B, D) with zero phantoms: {cycle1:?}"
            );

            let mut conflicts = cycle1.conflicts.clone();
            if reverse_order {
                conflicts.reverse();
            }
            for conflict in &conflicts {
                let detail = simulator
                    .device("device-a")
                    .expect("device-a")
                    .core()
                    .get_sync_conflict(&conflict.conflict_id)
                    .expect("detail");
                let _ = simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut()
                    .resolve_sync_conflict(&ResolveSyncConflictRequest {
                        block_resolutions: None,
                        conflict_id: conflict.conflict_id.clone(),
                        expected_revision: detail.current_local_revision,
                        merged_content: None,
                        strategy: SyncConflictResolutionStrategy::KeepLocal,
                    })
                    .expect("resolve KeepLocal");
            }

            let cycle2 = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("post-resolution sync");
            assert!(
                cycle2.conflicts.is_empty(),
                "post-resolution sync (reverse={reverse_order}) must converge cleanly: {cycle2:?}"
            );
            let remote_paths: Vec<String> = simulator
                .remote()
                .list_objects()
                .expect("list remote")
                .into_iter()
                .map(|m| m.path)
                .collect();
            assert_eq!(
                remote_paths,
                vec![
                    "Notes/B.nom".to_owned(),
                    "Notes/C.nom".to_owned(),
                    "Notes/D.nom".to_owned()
                ],
                "remote must have exact 3 shifted files with zero duplicate entities"
            );
        }

        // Part B: Anchored entry with vacated resolved_remote_path sorting before base_path under rollback.
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("anchored-vacated-resolved-rollback");
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/Z_A.nom",
                    vec![text_block("ba", "Base A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/0_Target.nom",
                    vec![text_block("bb", "Base B", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B")
                .file
                .entity
                .id;
            let entity_c = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/C.nom",
                    vec![text_block("bc", "C v1", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create C")
                .file
                .entity
                .id;
            let remote_a = NoGenerationRemote(simulator.remote().device_client("device-a"));
            let remote_b = NoGenerationRemote(simulator.remote().device_client("device-b"));
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("init A");
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-b")
                        .expect("device-b")
                        .core_mut(),
                    &remote_b,
                )
                .expect("init B");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_b, "Notes/RemoteB.nom")
                .expect("B -> RemoteB");
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .move_entity(&entity_a, "Notes/0_Target.nom")
                .expect("A -> 0_Target");
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-b")
                        .expect("device-b")
                        .core_mut(),
                    &remote_b,
                )
                .expect("sync B S1");
            let snapshot_s1 = simulator.capture_remote_snapshot().expect("capture S1");

            let _ = simulator.advance_all_clocks(Duration::from_mins(2));
            let _ = simulator
                .device_mut("device-b")
                .expect("device-b")
                .update_block(&entity_c, "bc", body_patch("C v2"))
                .expect("edit C");
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-b")
                        .expect("device-b")
                        .core_mut(),
                    &remote_b,
                )
                .expect("sync B S2");

            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/LocalA.nom")
                .expect("A -> LocalA");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_b, "Notes/LocalB.nom")
                .expect("B -> LocalB");
            let cycle1 = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("cycle 1");
            let ca = cycle1
                .conflicts
                .iter()
                .find(|r| r.entity_id.as_deref() == Some(entity_a.as_str()))
                .expect("conflict A");
            let cb = cycle1
                .conflicts
                .iter()
                .find(|r| r.entity_id.as_deref() == Some(entity_b.as_str()))
                .expect("conflict B");
            for (cid, strat) in [
                (&ca.conflict_id, SyncConflictResolutionStrategy::KeepLocal),
                (&cb.conflict_id, SyncConflictResolutionStrategy::KeepRemote),
            ] {
                let d = simulator
                    .device("device-a")
                    .expect("device-a")
                    .core()
                    .get_sync_conflict(cid)
                    .expect("detail");
                let _ = simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut()
                    .resolve_sync_conflict(&ResolveSyncConflictRequest {
                        block_resolutions: None,
                        conflict_id: cid.clone(),
                        expected_revision: d.current_local_revision,
                        merged_content: None,
                        strategy: strat,
                    })
                    .expect("resolve");
            }

            // Now baseline["Notes/Z_A.nom"] is anchored to "Notes/0_Target.nom" and baseline["Notes/0_Target.nom"] is absent.
            // Restore S1 -> C rolls back (vault rollback); 0_Target.nom still matches anchor A.
            simulator
                .restore_remote_snapshot(&snapshot_s1)
                .expect("restore S1");
            let cycle2 = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("cycle 2 rollback");
            assert!(
                !cycle2
                    .conflicts
                    .iter()
                    .any(|r| r.relative_path == "Notes/0_Target.nom"),
                "vacated resolved_remote_path must NOT emit phantom rollback conflict: {cycle2:?}"
            );
        }
    }

    #[test]
    fn anchored_local_delete_conflict_must_not_expose_or_overwrite_unrelated_file_at_base_path() {
        let (_temp, mut simulator) =
            strict_two_device_simulator("anchored-local-delete-unrelated-base-path");
        let entity_a = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block("ba", "Entity A", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create A")
            .file
            .entity
            .id;
        let entity_b = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/B.nom",
                vec![text_block("bb", "Entity B", utc("2026-06-10T10:00:00Z"))],
            ))
            .expect("create B")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("device-a").expect("init A");
        let _ = simulator.sync_device("device-b").expect("init B");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_b, "Notes/RemoteB.nom")
            .expect("B -> RemoteB");
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .move_entity(&entity_a, "Notes/B.nom")
            .expect("A -> B");
        let _ = simulator.sync_device("device-b").expect("sync B 1");

        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_a, "Notes/LocalA.nom")
            .expect("A -> LocalA");
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .move_entity(&entity_b, "Notes/LocalB.nom")
            .expect("B -> LocalB");
        let cycle1 = simulator.sync_device("device-a").expect("cycle 1");
        let conflict_a = cycle1
            .conflicts
            .iter()
            .find(|r| r.entity_id.as_deref() == Some(entity_a.as_str()))
            .expect("conflict A");
        let conflict_b = cycle1
            .conflicts
            .iter()
            .find(|r| r.entity_id.as_deref() == Some(entity_b.as_str()))
            .expect("conflict B");
        for (cid, strat) in [
            (
                &conflict_a.conflict_id,
                SyncConflictResolutionStrategy::KeepLocal,
            ),
            (
                &conflict_b.conflict_id,
                SyncConflictResolutionStrategy::KeepRemote,
            ),
        ] {
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(cid)
                .expect("detail");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: cid.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: strat,
                })
                .expect("resolve");
        }

        // Device A deletes A and creates unrelated Entity X at Notes/A.nom; Device B edits A at Notes/B.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(2));
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .delete_entity(&entity_a)
            .expect("delete A on A");
        let entity_x = simulator
            .device_mut("device-a")
            .expect("device-a")
            .create_entity(&document_create_request(
                "Notes/A.nom",
                vec![text_block(
                    "bx",
                    "Unrelated Entity X",
                    utc("2026-06-10T10:03:00Z"),
                )],
            ))
            .expect("create unrelated X at Notes/A.nom")
            .file
            .entity
            .id;
        let _ = simulator
            .device_mut("device-b")
            .expect("device-b")
            .update_block(&entity_a, "ba", body_patch("Edited A on B"))
            .expect("edit A on B");
        let _ = simulator.sync_device("device-b").expect("sync B edit A");

        let cycle2 = simulator.sync_device("device-a").expect("cycle 2");
        let conflict = cycle2
            .conflicts
            .iter()
            .find(|r| {
                r.kind == ConflictKind::FileEditDeleteConflict
                    && r.relative_path == "Notes/A.nom"
                    && r.remote_path.as_deref() == Some("Notes/B.nom")
            })
            .expect("anchored FileEditDeleteConflict");

        let detail = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_sync_conflict(&conflict.conflict_id)
            .expect("get_sync_conflict");
        assert!(
            !detail.current_local_exists,
            "anchored local delete must not expose unrelated Entity X as local side"
        );
        assert!(
            detail.current_local_revision.is_none(),
            "anchored local delete must report current_local_revision = None"
        );
        assert!(
            !detail
                .allowed_strategies
                .contains(&SyncConflictResolutionStrategy::KeepBoth),
            "KeepBoth must be disallowed for anchored local delete"
        );
        assert!(
            !detail
                .allowed_strategies
                .contains(&SyncConflictResolutionStrategy::ApplyManualMerge),
            "ApplyManualMerge must be disallowed for anchored local delete"
        );

        let manual_merge_result = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict.conflict_id.clone(),
                expected_revision: None,
                merged_content: detail.remote.text.clone(),
                strategy: SyncConflictResolutionStrategy::ApplyManualMerge,
            });
        assert!(
            manual_merge_result.is_err(),
            "ApplyManualMerge must be rejected so unrelated Entity X is never overwritten"
        );

        // Resolving via KeepLocal confirms deletion of A while preserving unrelated Entity X.
        let _ = simulator
            .device_mut("device-a")
            .expect("device-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: conflict.conflict_id.clone(),
                expected_revision: None,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve KeepLocal");
        let cycle3 = simulator.sync_device("device-a").expect("cycle 3");
        assert!(
            cycle3.conflicts.is_empty(),
            "cycle 3 must converge cleanly without conflict loop: {cycle3:?}"
        );
        let kept_x = simulator
            .device("device-a")
            .expect("device-a")
            .core()
            .get_entity(&entity_x)
            .expect("unrelated Entity X must survive intact");
        assert_eq!(kept_x.relative_path, "Notes/A.nom");
        let _ = simulator.sync_device("device-b").expect("sync B");
        let _ = simulator
            .verify_vaults_converged("device-a", "device-b")
            .expect("vaults converged");
    }

    #[test]
    fn interrupted_local_move_followed_by_block_delete_must_converge_for_all_strategies() {
        struct DropFirstDeleteRemote<R> {
            dropped: AtomicBool,
            inner: R,
            target_path: String,
        }

        impl<R: SyncRemote> SyncRemote for DropFirstDeleteRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.inner.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.inner.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.inner.put_object(path, bytes, condition)
            }

            fn delete_object(&self, path: &str, etag: &RemoteEtag) -> Result<(), RemoteError> {
                if path == self.target_path && !self.dropped.swap(true, Ordering::SeqCst) {
                    return Err(RemoteError::Offline { device_id: None });
                }
                self.inner.delete_object(path, etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                self.inner.sync_generation()
            }
        }

        for strategy in [
            SyncConflictResolutionStrategy::KeepLocal,
            SyncConflictResolutionStrategy::KeepRemote,
            SyncConflictResolutionStrategy::ApplyManualMerge,
            SyncConflictResolutionStrategy::KeepBoth,
        ] {
            let (_temp, mut simulator) =
                strict_two_device_simulator(&format!("interrupted-move-{strategy:?}"));
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("ba", "Base A", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let _ = simulator.sync_device("device-a").expect("init A");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/LocalA.nom")
                .expect("move A -> LocalA");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_a, "ba", body_patch("Edited T1"))
                .expect("edit T1");

            let flaky_remote = DropFirstDeleteRemote {
                dropped: AtomicBool::new(false),
                inner: simulator.remote().device_client("device-a"),
                target_path: "Notes/A.nom".to_owned(),
            };
            let interrupted = SyncEngine::new().sync_once(
                simulator
                    .device_mut("device-a")
                    .expect("device-a")
                    .core_mut(),
                &flaky_remote,
            );
            assert!(
                interrupted.is_err(),
                "simulated network drop during DELETE Notes/A.nom must abort cycle"
            );

            // Advance clock and delete block `ba` locally, then sync with recovered network.
            let _ = simulator.advance_all_clocks(Duration::from_mins(2));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .delete_block(&entity_a, "ba")
                .expect("delete block ba");

            let cycle2 = simulator.sync_device("device-a").expect("cycle 2 conflict");
            let conflict = cycle2
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::DeletionConflict
                        && r.relative_path == "Notes/LocalA.nom"
                })
                .expect("DeletionConflict on Notes/LocalA.nom");
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict.conflict_id)
                .expect("detail");
            let merged_content = (strategy == SyncConflictResolutionStrategy::ApplyManualMerge)
                .then(|| detail.local.text.clone())
                .flatten();
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content,
                    strategy,
                })
                .expect("resolve DeletionConflict");

            let cycle3 = simulator.sync_device("device-a").expect("cycle 3 converge");
            assert!(
                cycle3.conflicts.is_empty(),
                "strategy {strategy:?} must converge with 0 conflicts on cycle 3: {cycle3:?}"
            );
            let cycle4 = simulator
                .sync_device("device-a")
                .expect("cycle 4 idempotent");
            assert!(
                cycle4.conflicts.is_empty(),
                "strategy {strategy:?} must remain conflict-free on cycle 4: {cycle4:?}"
            );
            assert!(
                simulator
                    .remote()
                    .get_object("Notes/A.nom")
                    .expect("inspect orphaned Notes/A.nom")
                    .is_none(),
                "strategy {strategy:?} must clean up orphaned remote Notes/A.nom"
            );
        }
    }

    #[test]
    fn rollback_preserves_phase1_baselines_unowned_layer_c_and_actual_local_paths() {
        struct NoGenerationRemote<R>(R);
        impl<R: SyncRemote> SyncRemote for NoGenerationRemote<R> {
            fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
                self.0.list_objects()
            }

            fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
                self.0.get_object(path)
            }

            fn put_object(
                &self,
                path: &str,
                bytes: &[u8],
                condition: PutCondition,
            ) -> Result<RemoteEtag, RemoteError> {
                self.0.put_object(path, bytes, condition)
            }

            fn delete_object(&self, path: &str, etag: &RemoteEtag) -> Result<(), RemoteError> {
                self.0.delete_object(path, etag)
            }

            fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
                Ok(None)
            }
        }

        // Scenario A (Item 2): Phase 1 (LocalMoved, RemoteDeleted) on A.nom must not retire A's
        // baseline when later entry Z.nom triggers remote-move rollback in the same cycle.
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("phase1-deferred-retire-rollback");
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("ba", "A v1", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let entity_z = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/OldZ.nom",
                    vec![text_block("bz", "Z v1", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create Z")
                .file
                .entity
                .id;
            let remote_a = NoGenerationRemote(simulator.remote().device_client("device-a"));
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("sync S1");
            // Delete A on remote in snapshot S1_no_A so A is absent on restored backup while Z is at OldZ.
            let a_obj = simulator
                .remote()
                .get_object("Notes/A.nom")
                .expect("get A")
                .expect("A exists");
            simulator
                .remote()
                .delete_object("Notes/A.nom", &a_obj.meta.etag)
                .expect("remove A from backup");
            let snapshot_backup = simulator.capture_remote_snapshot().expect("capture backup");
            // Restore A onto remote and advance Z -> Notes/Z.nom (v2), then sync A cleanly.
            let _ = simulator
                .remote()
                .put_object("Notes/A.nom", &a_obj.bytes, PutCondition::IfNoneMatch)
                .expect("restore A");
            let _ = simulator.advance_all_clocks(Duration::from_mins(2));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_z, "Notes/Z.nom")
                .expect("Z -> Notes/Z.nom");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_z, "bz", body_patch("Z v2"))
                .expect("edit Z");
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("sync S2");

            // Locally move A -> A2, restore backup (A absent, Z regressed to OldZ).
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/A2.nom")
                .expect("move A -> A2");
            simulator
                .restore_remote_snapshot(&snapshot_backup)
                .expect("restore backup");
            let cycle = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("rollback cycle");
            assert!(
                cycle.conflicts.iter().any(|r| {
                    r.kind == ConflictKind::SyncGenerationRollback
                        && r.relative_path == "Notes/A.nom"
                }),
                "Notes/A.nom baseline must NOT be prematurely retired before Z.nom triggers rollback: {cycle:?}"
            );
        }

        // Scenario B (Item 3A): LocalEntityState::Deleted + unrelated entity at base_path must NOT
        // attach unrelated file bytes when remote rolls back to OldA.nom.
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("rollback-deleted-unrelated-base-path");
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/OldA.nom",
                    vec![text_block("ba", "A v1", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let remote_a = NoGenerationRemote(simulator.remote().device_client("device-a"));
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("sync S1");
            let snapshot_s1 = simulator.capture_remote_snapshot().expect("capture S1");

            let _ = simulator.advance_all_clocks(Duration::from_mins(2));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/A.nom")
                .expect("move A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_a, "ba", body_patch("A v2"))
                .expect("edit A");
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("sync S2");

            // Delete A and create unrelated Entity X at Notes/A.nom, then roll back remote to S1.
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .delete_entity(&entity_a)
                .expect("delete A");
            let entity_x = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/A.nom",
                    vec![text_block("bx", "Unrelated X", utc("2026-06-10T10:03:00Z"))],
                ))
                .expect("create X at A.nom")
                .file
                .entity
                .id;
            simulator
                .restore_remote_snapshot(&snapshot_s1)
                .expect("restore S1");
            let cycle = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("rollback cycle");
            let conflict = cycle
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::SyncGenerationRollback
                        && r.entity_id.as_deref() == Some(entity_a.as_str())
                })
                .expect("rollback conflict for A");
            assert!(
                conflict.local_revision.is_none(),
                "deleted entity rollback must NOT attach unrelated Entity X bytes: {conflict:?}"
            );
            // KeepRemote must restore A at OldA.nom without touching Entity X at A.nom.
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict.conflict_id.clone(),
                    expected_revision: None,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepRemote,
                })
                .expect("KeepRemote must restore A at OldA.nom cleanly");
            assert_eq!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .core()
                    .get_entity(&entity_x)
                    .expect("X survives")
                    .relative_path,
                "Notes/A.nom"
            );
        }

        // Scenario C (Item 3B): Under vault rollback, locally moved E1 (A -> NewA) while remote
        // rolled back to OldA must report local_path = Some("Notes/NewA.nom") so KeepRemote works.
        {
            let (_temp, mut simulator) =
                strict_two_device_simulator("vault-rollback-local-moved-keep-remote");
            let entity_a = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/OldA.nom",
                    vec![text_block("ba", "A v1", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create A")
                .file
                .entity
                .id;
            let entity_b = simulator
                .device_mut("device-a")
                .expect("device-a")
                .create_entity(&document_create_request(
                    "Notes/B.nom",
                    vec![text_block("bb", "B v1", utc("2026-06-10T10:00:00Z"))],
                ))
                .expect("create B")
                .file
                .entity
                .id;
            let remote_a = NoGenerationRemote(simulator.remote().device_client("device-a"));
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("sync S1");
            let snapshot_s1 = simulator.capture_remote_snapshot().expect("capture S1");

            let _ = simulator.advance_all_clocks(Duration::from_mins(2));
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/A.nom")
                .expect("move A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_a, "ba", body_patch("A v2"))
                .expect("edit A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .update_block(&entity_b, "bb", body_patch("B v2"))
                .expect("edit B");
            let _ = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("sync S2");

            // Move A locally to NewA, restore S1 (B triggers vault rollback; A regressed to OldA).
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .move_entity(&entity_a, "Notes/NewA.nom")
                .expect("A -> NewA");
            simulator
                .restore_remote_snapshot(&snapshot_s1)
                .expect("restore S1");
            let cycle = SyncEngine::new()
                .sync_once(
                    simulator
                        .device_mut("device-a")
                        .expect("device-a")
                        .core_mut(),
                    &remote_a,
                )
                .expect("vault rollback cycle");
            let conflict_a = cycle
                .conflicts
                .iter()
                .find(|r| {
                    r.kind == ConflictKind::SyncGenerationRollback
                        && r.entity_id.as_deref() == Some(entity_a.as_str())
                })
                .expect("rollback conflict A");
            assert_eq!(
                conflict_a.local_path.as_deref(),
                Some("Notes/NewA.nom"),
                "vault rollback must track actual moved local_path: {conflict_a:?}"
            );
            let detail = simulator
                .device("device-a")
                .expect("device-a")
                .core()
                .get_sync_conflict(&conflict_a.conflict_id)
                .expect("detail A");
            let _ = simulator
                .device_mut("device-a")
                .expect("device-a")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: conflict_a.conflict_id.clone(),
                    expected_revision: detail.current_local_revision,
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepRemote,
                })
                .expect("KeepRemote must relocate A from NewA to OldA without DuplicateEntityId");
            assert_eq!(
                simulator
                    .device("device-a")
                    .expect("device-a")
                    .core()
                    .get_entity(&entity_a)
                    .expect("entity A")
                    .relative_path,
                "Notes/OldA.nom"
            );
        }
    }
}
