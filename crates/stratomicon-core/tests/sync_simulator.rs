// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic local synchronization simulator stress-test suite covering all 11 critical
//! multi-device synchronization scenarios against the productive [`SyncEngine`], [`NomSyncHandler`],
//! [`BinaryAtomicHandler`], plugin [`SyncHandler`] delegation, `NOM Sync 1.0.0`, `CoreApi`,
//! `MutationCoordinator` (`MutationOrigin::Sync` + OCC + `HistoryOrigin::Sync`), `SQLite`
//! `IndexHealthStatus`, and `<vault_root>/.stratomicon/sync/`.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use stratomicon_core::{
        AcknowledgedMeta, ArgumentToken, BlockMember, BlockNode, BlockUpdatePatch, CleanupMode,
        ConflictKind, CoreApi, CoreError, CoreEvent, CreateEntityRequest, DeletionResolution,
        DeviceConfig, FieldNode, HistoryListRequest, HistoryOrigin, IndexHealthStatus, JsonValue,
        MutationSource, NewBlockInput, NomBaseErrorCode, NomSyncHandler, NomUtcTimestamp,
        PutCondition, ReadFailureMode, ReconcileInput, ReconcileResult, RemoteError, RemoteEtag,
        RemoteObject, RemoteObjectMeta, RemoteOperationKind, RemoteOperationRecord, RuntimeMode,
        SimulatorError, SyncConflictBuilder, SyncConflictReport, SyncEngine, SyncEngineConfig,
        SyncError, SyncHandler, SyncRemote, SyncSimulator, WasmEngine, WriteFailureMode,
        MAX_PUBLISH_RETRIES,
    };
    use stratomicon_library::nom_base::parse_nom_base_str;
    use stratomicon_plugin::{
        PluginError, SyncDecision, SyncHookContext, WasmFileInput, WasmModuleCacheKey,
        WasmPluginInfo, WasmSandboxLimits,
    };

    static SIM_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn repo_core_plugins_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
    }

    /// RAII temporary workspace directory using a deterministic process-local sequence.
    struct TempSimDir {
        path: PathBuf,
    }

    impl TempSimDir {
        fn new(label: &str) -> Self {
            let sequence = SIM_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "stratomicon-sync-sim-{label}-{}-{sequence}",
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

    impl Drop for TempSimDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn utc(raw: &str) -> NomUtcTimestamp {
        NomUtcTimestamp::parse_strict(raw).expect("valid NOM UTC timestamp fixture")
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

    fn body_update_patch(body: &str) -> BlockUpdatePatch {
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

    fn find_block<'a>(blocks: &'a [BlockNode], id: &str) -> Option<&'a BlockNode> {
        blocks.iter().find(|block| block.id == id)
    }

    fn assert_integrity(simulator: &SyncSimulator, device_id: &str) {
        let report = simulator.verify_device_integrity(device_id);
        assert!(
            report.is_ok(),
            "integrity check failed for '{device_id}': {report:?}"
        );
        let health = simulator
            .device(device_id)
            .expect("device exists")
            .core()
            .get_index_health()
            .expect("index health readable");
        assert_eq!(
            health.status,
            IndexHealthStatus::Current,
            "index health for '{device_id}' must be Current"
        );
    }

    fn assert_vaults_converged(simulator: &SyncSimulator, left: &str, right: &str) {
        let report = simulator.verify_vaults_converged(left, right);
        assert!(
            report.is_ok(),
            "vaults '{left}' and '{right}' failed convergence check: {report:?}"
        );
    }

    fn two_device_simulator(label: &str, initial: &str) -> (TempSimDir, SyncSimulator) {
        let temp = TempSimDir::new(label);
        let mut simulator =
            SyncSimulator::new(temp.path(), utc(initial)).expect("create simulator");
        let plugins_dir = repo_core_plugins_dir();
        simulator
            .add_device(DeviceConfig::new("vault-a").with_core_plugins_dir(&plugins_dir))
            .expect("add vault-a");
        simulator
            .add_device(DeviceConfig::new("vault-b").with_core_plugins_dir(&plugins_dir))
            .expect("add vault-b");
        (temp, simulator)
    }

    /// Scenario 01: Disjoint block edits merge cleanly; concurrent edits to the same block reconcile
    /// deterministically per `NOM-SYNC-013`; strict escalation mode persists `BlockContentConflict`.
    #[test]
    fn scenario_01_concurrent_same_block_edit_reconciles_and_supports_strict_conflict() {
        let (_temp, mut simulator) = two_device_simulator("s01", "2026-06-01T10:00:00Z");
        let created = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "Notes/Roadmap.nom",
                vec![
                    text_block("intro", "Baseline intro", utc("2026-06-01T10:00:00Z")),
                    text_block("notes", "Baseline notes", utc("2026-06-01T10:00:00Z")),
                ],
            ))
            .expect("create entity on vault-a");
        let entity_id = created.file.entity.id.clone();

        let push_a = simulator.sync_device("vault-a").expect("vault-a push");
        assert_eq!(push_a.pushed, vec!["Notes/Roadmap.nom"]);
        let pull_b = simulator.sync_device("vault-b").expect("vault-b pull");
        assert_eq!(pull_b.pulled, vec!["Notes/Roadmap.nom"]);
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // Part A: Disjoint edits (Vault A edits `intro`, Vault B edits `notes`) merge cleanly.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(&entity_id, "intro", body_update_patch("Disjoint A intro"))
            .expect("update intro on vault-a");
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(&entity_id, "notes", body_update_patch("Disjoint B notes"))
            .expect("update notes on vault-b");

        let _ = simulator.sync_device("vault-a").expect("push disjoint A");
        let merge_b = simulator.sync_device("vault-b").expect("merge disjoint B");
        assert_eq!(merge_b.merged, vec!["Notes/Roadmap.nom"]);
        assert!(!merge_b.has_unresolved_conflicts());
        let pull_a = simulator.sync_device("vault-a").expect("pull merged on A");
        assert_eq!(pull_a.pulled, vec!["Notes/Roadmap.nom"]);
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        let merged_doc = simulator
            .device("vault-a")
            .expect("vault-a")
            .get_entity(&entity_id)
            .expect("load merged doc");
        assert_eq!(
            block_body_text(find_block(&merged_doc.file.entity.blocks, "intro").expect("intro")),
            Some("Disjoint A intro")
        );
        assert_eq!(
            block_body_text(find_block(&merged_doc.file.entity.blocks, "notes").expect("notes")),
            Some("Disjoint B notes")
        );

        // Part B: Concurrent edits to the same `intro` block reconcile deterministically (NOM-SYNC-013).
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(&entity_id, "intro", body_update_patch("Edit from Vault A"))
            .expect("edit intro A");
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(&entity_id, "intro", body_update_patch("Edit from Vault B"))
            .expect("edit intro B");

        let _ = simulator.sync_device("vault-a").expect("push A same-block");
        let merge_same = simulator
            .sync_device("vault-b")
            .expect("reconcile same-block");
        assert_eq!(merge_same.merged, vec!["Notes/Roadmap.nom"]);
        assert!(!merge_same.has_unresolved_conflicts());
        let _ = simulator
            .sync_device("vault-a")
            .expect("pull reconciled on A");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        let reconciled = simulator
            .device("vault-a")
            .expect("vault-a")
            .get_entity(&entity_id)
            .expect("load reconciled");
        assert_eq!(
            block_body_text(find_block(&reconciled.file.entity.blocks, "intro").expect("intro")),
            Some("Edit from Vault B"),
            "later NOM-SYNC-013 block.modified timestamp must win deterministically"
        );
        assert_eq!(
            simulator
                .device("vault-b")
                .expect("vault-b")
                .list_sync_conflicts()
                .expect("conflicts"),
            Vec::new()
        );

        // Part C: Strict concurrent-edit escalation mode persists BlockContentConflict.
        let strict_temp = TempSimDir::new("s01-strict");
        let mut strict_sim =
            SyncSimulator::new(strict_temp.path(), utc("2026-06-01T10:00:00Z")).expect("sim");
        let plugins_dir = repo_core_plugins_dir();
        let strict_cfg = SyncEngineConfig {
            escalate_concurrent_block_edits: true,
            ..SyncEngineConfig::default()
        };
        strict_sim
            .add_device(
                DeviceConfig::new("vault-a")
                    .with_core_plugins_dir(&plugins_dir)
                    .with_sync_config(strict_cfg),
            )
            .expect("add strict A");
        strict_sim
            .add_device(
                DeviceConfig::new("vault-b")
                    .with_core_plugins_dir(&plugins_dir)
                    .with_sync_config(strict_cfg),
            )
            .expect("add strict B");
        let strict_doc = strict_sim
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "Strict.nom",
                vec![text_block("intro", "Base", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create strict");
        let _ = strict_sim.sync_device("vault-a").expect("push strict");
        let _ = strict_sim.sync_device("vault-b").expect("pull strict");
        let _ = strict_sim.advance_all_clocks(Duration::from_mins(1));
        let _ = strict_sim
            .device_mut("vault-a")
            .expect("a")
            .update_block(&strict_doc.file.entity.id, "intro", body_update_patch("A"))
            .expect("edit A");
        let _ = strict_sim
            .device_mut("vault-b")
            .expect("b")
            .update_block(&strict_doc.file.entity.id, "intro", body_update_patch("B"))
            .expect("edit B");
        let _ = strict_sim.sync_device("vault-a").expect("push A");
        let strict_sync = strict_sim
            .sync_device("vault-b")
            .expect("strict sync escalates");
        assert!(strict_sync.has_unresolved_conflicts());
        assert_eq!(
            strict_sync.conflicts[0].kind,
            ConflictKind::BlockContentConflict
        );
        assert_eq!(strict_sync.conflicts[0].block_ids, vec!["intro"]);
        let persisted = strict_sim
            .device("vault-b")
            .expect("b")
            .list_sync_conflicts()
            .expect("list persisted conflicts");
        assert_eq!(persisted.len(), 1);
        assert_eq!(persisted[0].kind, ConflictKind::BlockContentConflict);
        assert_integrity(&strict_sim, "vault-a");
        assert_integrity(&strict_sim, "vault-b");
    }

    /// Scenario 02: Concurrent delete + edit on the same block raises `NOM-SYNC-011`
    /// `DeletionConflict`, persists it to `.stratomicon/sync/conflicts.json`, emits
    /// `CoreEvent::SyncConflictsChanged`, and converges cleanly after explicit `Keep`/`Delete`.
    #[test]
    fn scenario_02_concurrent_delete_and_edit_same_block_conflicts_and_resolves() {
        let (_temp, mut simulator) = two_device_simulator("s02", "2026-06-01T10:00:00Z");
        let created = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "Spec.nom",
                vec![
                    text_block("intro", "Original intro", utc("2026-06-01T10:00:00Z")),
                    text_block("extra", "Original extra", utc("2026-06-01T10:00:00Z")),
                    text_block("notes", "Keep me", utc("2026-06-01T10:00:00Z")),
                ],
            ))
            .expect("create entity");
        let entity_id = created.file.entity.id.clone();

        let _ = simulator.sync_device("vault-a").expect("push initial");
        let _ = simulator.sync_device("vault-b").expect("pull initial");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // Subscribe to Vault B events to assert SyncConflictsChanged notifications.
        let conflict_events: Arc<Mutex<Vec<(MutationSource, usize)>>> =
            Arc::new(Mutex::new(Vec::new()));
        let event_sink = Arc::clone(&conflict_events);
        let _sub = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .core_mut()
            .subscribe_events(Arc::new(move |envelope| {
                if let CoreEvent::SyncConflictsChanged {
                    unresolved_count, ..
                } = envelope.event
                {
                    if let Ok(mut guard) = event_sink.lock() {
                        guard.push((envelope.source, unresolved_count));
                    }
                }
            }))
            .expect("subscribe");

        // Vault A deletes `intro` and `extra` at 10:02:00Z (records NOM-SYNC-007 tombstones).
        let _ = simulator.advance_all_clocks(Duration::from_mins(2));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .delete_block(&entity_id, "intro")
            .expect("delete intro on vault-a");
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .delete_block(&entity_id, "extra")
            .expect("delete extra on vault-a");

        // Vault B concurrently edits both `intro` and `extra` at 10:05:00Z.
        let _ = simulator.advance_all_clocks(Duration::from_mins(3));
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(&entity_id, "intro", body_update_patch("Important B intro"))
            .expect("edit intro on vault-b");
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(
                &entity_id,
                "extra",
                body_update_patch("Discardable B extra"),
            )
            .expect("edit extra on vault-b");

        let _ = simulator.sync_device("vault-a").expect("push deletions");
        let sync_b = simulator
            .sync_device("vault-b")
            .expect("sync vault-b detects deletion conflict");
        assert!(sync_b.has_unresolved_conflicts());
        assert_eq!(sync_b.conflicts.len(), 1);
        assert_eq!(sync_b.conflicts[0].kind, ConflictKind::DeletionConflict);
        assert_eq!(
            sync_b.conflicts[0].block_ids,
            vec!["extra".to_owned(), "intro".to_owned()]
        );
        assert_eq!(
            sync_b.conflicts[0].entity_id.as_deref(),
            Some(entity_id.as_str())
        );

        // Verify persisted conflict store and intact local edits on Vault B.
        let persisted = simulator
            .device("vault-b")
            .expect("vault-b")
            .list_sync_conflicts()
            .expect("list conflicts");
        assert_eq!(persisted.len(), 1);
        assert_eq!(persisted[0].kind, ConflictKind::DeletionConflict);
        let after_conflict_b = simulator
            .device("vault-b")
            .expect("vault-b")
            .get_entity(&entity_id)
            .expect("vault-b intact");
        assert_eq!(after_conflict_b.file.entity.blocks.len(), 3);
        assert_eq!(
            block_body_text(
                find_block(&after_conflict_b.file.entity.blocks, "intro").expect("intro")
            ),
            Some("Important B intro")
        );

        // Supply explicit Keep for `intro` and Delete for `extra`, then re-sync both vaults.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        {
            let engine_b = simulator
                .device_mut("vault-b")
                .expect("vault-b")
                .sync_engine_mut();
            engine_b.set_deletion_resolution("Spec.nom", "intro", DeletionResolution::Keep);
            engine_b.set_deletion_resolution("Spec.nom", "extra", DeletionResolution::Delete);
        }
        let resolved_b = simulator
            .sync_device("vault-b")
            .expect("resolved sync on vault-b");
        assert_eq!(resolved_b.merged, vec!["Spec.nom"]);
        assert!(!resolved_b.has_unresolved_conflicts());
        assert_eq!(
            simulator
                .device("vault-b")
                .expect("vault-b")
                .list_sync_conflicts()
                .expect("conflicts cleared"),
            Vec::new()
        );

        // Vault A pulls resolved state cleanly via NOM-SYNC-011 Rule 1 without re-raising conflicts.
        let pull_a = simulator
            .sync_device("vault-a")
            .expect("pull resolved on A");
        assert!(!pull_a.has_unresolved_conflicts());
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        let final_a = simulator
            .device("vault-a")
            .expect("vault-a")
            .get_entity(&entity_id)
            .expect("load final A");
        assert_eq!(
            block_body_text(find_block(&final_a.file.entity.blocks, "intro").expect("intro kept")),
            Some("Important B intro")
        );
        assert!(find_block(&final_a.file.entity.blocks, "extra").is_none());
        assert!(final_a
            .file
            .deleted
            .iter()
            .any(|rec| rec.block_id == "extra"));
        assert!(!final_a
            .file
            .deleted
            .iter()
            .any(|rec| rec.block_id == "intro"));

        let recorded_events = conflict_events.lock().expect("lock events").clone();
        assert_eq!(
            recorded_events,
            vec![(MutationSource::Sync, 1), (MutationSource::Sync, 0)]
        );
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    /// Scenario 03: Single-sided move, single-sided move + concurrent content edit, and concurrent
    /// divergent moves (`ConflictKind::PathConflict`) preserve entity identity and `SQLite` integrity.
    #[test]
    fn scenario_03_move_and_rename_same_entity_converges_and_flags_path_conflict() {
        let (_temp, mut simulator) = two_device_simulator("s03", "2026-06-01T10:00:00Z");
        let created = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "Notes/Plan.nom",
                vec![text_block(
                    "blk1",
                    "Move target",
                    utc("2026-06-01T10:00:00Z"),
                )],
            ))
            .expect("create entity");
        let entity_id = created.file.entity.id.clone();

        let _ = simulator.sync_device("vault-a").expect("push initial");
        let _ = simulator.sync_device("vault-b").expect("pull initial");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // Part A: Single-sided move propagates cleanly and preserves path-independent entity_id.
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .move_entity(&entity_id, "Archive/Plan-v1.nom")
            .expect("move on vault-a");
        let push_move = simulator.sync_device("vault-a").expect("push move");
        assert_eq!(push_move.moved_remote, vec!["Archive/Plan-v1.nom"]);
        assert_eq!(push_move.deleted_remote, vec!["Notes/Plan.nom"]);

        let pull_move = simulator.sync_device("vault-b").expect("pull move");
        assert_eq!(pull_move.moved_local, vec!["Archive/Plan-v1.nom"]);
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
        assert_eq!(
            simulator
                .device("vault-b")
                .expect("vault-b")
                .get_entity(&entity_id)
                .expect("entity survives move")
                .relative_path,
            "Archive/Plan-v1.nom"
        );

        // Part B: Move on Vault A + concurrent content edit on Vault B converge at new path!
        let _ = simulator.advance_all_clocks(Duration::from_mins(2));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .move_entity(&entity_id, "Projects/Plan-v2.nom")
            .expect("move to Projects on A");
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(&entity_id, "blk1", body_update_patch("Edited while moved"))
            .expect("edit blk1 on B");

        let _ = simulator.sync_device("vault-a").expect("push move v2");
        let merge_move_b = simulator
            .sync_device("vault-b")
            .expect("merge move + edit on B");
        assert_eq!(merge_move_b.moved_local, vec!["Projects/Plan-v2.nom"]);
        assert_eq!(merge_move_b.merged, vec!["Projects/Plan-v2.nom"]);
        let _ = simulator
            .sync_device("vault-a")
            .expect("pull merged content on A");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
        let merged_moved = simulator
            .device("vault-a")
            .expect("vault-a")
            .get_entity(&entity_id)
            .expect("load moved+edited");
        assert_eq!(merged_moved.relative_path, "Projects/Plan-v2.nom");
        assert_eq!(
            block_body_text(&merged_moved.file.entity.blocks[0]),
            Some("Edited while moved")
        );

        // Part C: Concurrent move/rename of the same entity_id to distinct paths persists PathConflict.
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .move_entity(&entity_id, "TeamA/Plan-A.nom")
            .expect("move on A");
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .move_entity(&entity_id, "TeamB/Plan-B.nom")
            .expect("move on B");

        let _ = simulator.sync_device("vault-a").expect("push A move");
        let sync_b = simulator
            .sync_device("vault-b")
            .expect("sync B detects path conflict");
        assert!(sync_b.conflicts.iter().any(|report| {
            report.kind == ConflictKind::PathConflict
                && report.entity_id.as_deref() == Some(entity_id.as_str())
                && report.local_path.as_deref() == Some("TeamB/Plan-B.nom")
                && report.remote_path.as_deref() == Some("TeamA/Plan-A.nom")
        }));
        let persisted = simulator
            .device("vault-b")
            .expect("vault-b")
            .list_sync_conflicts()
            .expect("persisted path conflict");
        assert_eq!(persisted.len(), 1);
        assert_eq!(persisted[0].kind, ConflictKind::PathConflict);
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    /// Scenario 04: Clock skew across 3 devices (-2h, 0, +2h) enforces monotonic revisions,
    /// negative-difference tombstone safety, and full 3-vault convergence across concurrent edits.
    #[test]
    fn scenario_04_clock_skew_enforces_monotonic_revisions_tombstone_safety_and_convergence() {
        let temp = TempSimDir::new("s04");
        let mut simulator =
            SyncSimulator::new(temp.path(), utc("2026-06-01T10:00:00Z")).expect("create simulator");
        let plugins_dir = repo_core_plugins_dir();
        simulator
            .add_device(
                DeviceConfig::new("vault-a")
                    .with_clock_skew(0)
                    .with_core_plugins_dir(&plugins_dir),
            )
            .expect("add vault-a");
        simulator
            .add_device(
                DeviceConfig::new("vault-b")
                    .with_clock_skew(-7_200)
                    .with_core_plugins_dir(&plugins_dir),
            )
            .expect("add vault-b (-2h skew)");
        simulator
            .add_device(
                DeviceConfig::new("vault-c")
                    .with_clock_skew(7_200)
                    .with_core_plugins_dir(&plugins_dir),
            )
            .expect("add vault-c (+2h skew)");

        let created = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "Skewed.nom",
                vec![
                    text_block("alpha", "Initial alpha", utc("2026-06-01T10:00:00Z")),
                    text_block("beta", "Initial beta", utc("2026-06-01T10:00:00Z")),
                    text_block("gamma", "Initial gamma", utc("2026-06-01T10:00:00Z")),
                ],
            ))
            .expect("create entity on vault-a");
        let entity_id = created.file.entity.id.clone();

        let _ = simulator.sync_device("vault-a").expect("push A");
        let _ = simulator.sync_device("vault-b").expect("pull B");
        let _ = simulator.sync_device("vault-c").expect("pull C");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
        assert_vaults_converged(&simulator, "vault-a", "vault-c");

        // Vault B (-2h) edits `alpha` (+1s monotonic), deletes `beta` (+1s tombstone), edits `alpha` again.
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(
                &entity_id,
                "alpha",
                body_update_patch("Updated by skewed B"),
            )
            .expect("edit alpha on skewed B");
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .delete_block(&entity_id, "beta")
            .expect("delete beta on skewed B");
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(
                &entity_id,
                "alpha",
                body_update_patch("Second edit by skewed B"),
            )
            .expect("second edit on skewed B");

        let after_second_save = simulator
            .device("vault-b")
            .expect("vault-b")
            .get_entity(&entity_id)
            .expect("load after skewed edits");
        assert_eq!(
            after_second_save.file.entity.blocks[0].modified,
            Some(utc("2026-06-01T10:00:02Z"))
        );
        assert_eq!(after_second_save.file.deleted.len(), 1);
        assert_eq!(
            after_second_save.file.deleted[0].deleted_at,
            utc("2026-06-01T10:00:01Z")
        );

        // Concurrently, Vault C (+2h) edits `gamma` before syncing!
        let _ = simulator
            .device_mut("vault-c")
            .expect("vault-c")
            .update_block(&entity_id, "gamma", body_update_patch("Updated by ahead C"))
            .expect("edit gamma on ahead C");

        // Sync B -> C (3-way merge of B's alpha edit + beta deletion + C's gamma edit) -> A -> B.
        let _ = simulator.sync_device("vault-b").expect("push B");
        let merge_c = simulator.sync_device("vault-c").expect("merge C");
        assert_eq!(merge_c.merged, vec!["Skewed.nom"]);
        assert!(!merge_c.has_unresolved_conflicts());
        let _ = simulator.sync_device("vault-a").expect("pull A");
        let _ = simulator.sync_device("vault-b").expect("pull B");

        assert_vaults_converged(&simulator, "vault-a", "vault-b");
        assert_vaults_converged(&simulator, "vault-b", "vault-c");
        let final_a = simulator
            .device("vault-a")
            .expect("vault-a")
            .get_entity(&entity_id)
            .expect("load final A");
        assert_eq!(
            block_body_text(find_block(&final_a.file.entity.blocks, "alpha").expect("alpha")),
            Some("Second edit by skewed B")
        );
        assert!(find_block(&final_a.file.entity.blocks, "beta").is_none());
        assert_eq!(
            block_body_text(find_block(&final_a.file.entity.blocks, "gamma").expect("gamma")),
            Some("Updated by ahead C")
        );
    }

    /// Scenario 05: Multi-week (36-day) offline operation across Vault A and Vault B converges ALL
    /// documents (disjoint, created offline, pruned tombstones, AND concurrently modified `Shared.nom`).
    #[test]
    fn scenario_05_multi_week_offline_sync_converges_all_docs_and_prunes_tombstones() {
        let (_temp, mut simulator) = two_device_simulator("s05", "2026-01-01T10:00:00Z");

        let doc_a = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "DocA.nom",
                vec![
                    text_block("keep", "Keep A", utc("2026-01-01T10:00:00Z")),
                    text_block("drop", "Drop A", utc("2026-01-01T10:00:00Z")),
                ],
            ))
            .expect("create DocA");
        let doc_b = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "DocB.nom",
                vec![text_block("b1", "Initial B", utc("2026-01-01T10:00:00Z"))],
            ))
            .expect("create DocB");
        let shared = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "Shared.nom",
                vec![
                    text_block("s1", "Initial shared", utc("2026-01-01T10:00:00Z")),
                    text_block("s2", "Second shared", utc("2026-01-01T10:00:00Z")),
                ],
            ))
            .expect("create Shared");

        let _ = simulator.sync_device("vault-a").expect("initial push");
        let _ = simulator.sync_device("vault-b").expect("initial pull");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        simulator
            .set_device_offline("vault-a", true)
            .expect("vault-a offline");
        simulator
            .set_device_offline("vault-b", true)
            .expect("vault-b offline");
        assert!(matches!(
            simulator.sync_device("vault-a"),
            Err(SimulatorError::Remote(RemoteError::Offline { .. }))
        ));

        // Day 1 offline mutations on both vaults.
        let _ = simulator.advance_all_clocks_days(1);
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .delete_block(&doc_a.file.entity.id, "drop")
            .expect("delete drop on Day 1");
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(
                &shared.file.entity.id,
                "s1",
                body_update_patch("Offline A s1"),
            )
            .expect("edit Shared s1 on A");
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "OfflineA.nom",
                vec![text_block(
                    "oa1",
                    "Created offline on A",
                    utc("2026-01-02T10:00:00Z"),
                )],
            ))
            .expect("create OfflineA");

        let _ = simulator.advance_all_clocks(Duration::from_mins(5));
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(
                &doc_b.file.entity.id,
                "b1",
                body_update_patch("Edited offline on B"),
            )
            .expect("edit DocB on B");
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(
                &shared.file.entity.id,
                "s1",
                body_update_patch("Offline B s1 newer"),
            )
            .expect("edit Shared s1 on B");
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(
                &shared.file.entity.id,
                "s2",
                body_update_patch("Offline B s2"),
            )
            .expect("edit Shared s2 on B");
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .create_entity(&document_create_request(
                "OfflineB.nom",
                vec![text_block(
                    "ob1",
                    "Created offline on B",
                    utc("2026-01-02T10:05:00Z"),
                )],
            ))
            .expect("create OfflineB");

        // Advance 35 more days past the default 30-day tombstone retention window.
        let _ = simulator.advance_all_clocks_days(35);
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(
                &doc_a.file.entity.id,
                "keep",
                body_update_patch("Keep A v2"),
            )
            .expect("save DocA triggers expiry pruning");
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("vault-a")
                .get_entity(&doc_a.file.entity.id)
                .expect("DocA")
                .file
                .deleted,
            Vec::new()
        );

        simulator
            .set_device_offline("vault-a", false)
            .expect("vault-a online");
        simulator
            .set_device_offline("vault-b", false)
            .expect("vault-b online");

        let _ = simulator.sync_device("vault-a").expect("A reconnect sync");
        let sync_b = simulator.sync_device("vault-b").expect("B reconnect sync");
        assert!(sync_b.merged.contains(&"Shared.nom".to_owned()));
        assert!(!sync_b.has_unresolved_conflicts());
        let _ = simulator
            .sync_device("vault-a")
            .expect("A pulls merged Shared and B work");

        // Full vault-wide byte-for-byte convergence across ALL 5 files!
        let convergence = simulator
            .verify_vaults_converged("vault-a", "vault-b")
            .expect("all 5 files must converge byte-for-byte after 36 days offline");
        assert_eq!(convergence.converged_file_count, 5);

        let final_shared = simulator
            .device("vault-a")
            .expect("vault-a")
            .get_entity(&shared.file.entity.id)
            .expect("final Shared");
        assert_eq!(
            block_body_text(find_block(&final_shared.file.entity.blocks, "s1").expect("s1")),
            Some("Offline B s1 newer")
        );
        assert_eq!(
            block_body_text(find_block(&final_shared.file.entity.blocks, "s2").expect("s2")),
            Some("Offline B s2")
        );
    }

    /// Remote wrapper forcing `PreconditionFailed` on every `put_object` to test bounded retry limits.
    struct AlwaysPreconditionFailRemote<R> {
        inner: R,
        put_attempts: AtomicU64,
    }

    impl<R: SyncRemote> SyncRemote for AlwaysPreconditionFailRemote<R> {
        fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
            self.inner.list_objects()
        }

        fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
            self.inner.get_object(path)
        }

        fn put_object(
            &self,
            path: &str,
            _bytes: &[u8],
            condition: PutCondition,
        ) -> Result<RemoteEtag, RemoteError> {
            let _ = self.put_attempts.fetch_add(1, Ordering::SeqCst);
            let expected = match condition {
                PutCondition::IfMatch(etag) => Some(etag),
                PutCondition::IfNoneMatch => None,
            };
            Err(RemoteError::PreconditionFailed {
                actual: None,
                expected,
                path: path.to_owned(),
            })
        }

        fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
            self.inner.delete_object(path, expected_etag)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    /// Scenario 06: Interrupted uploads, automatic in-cycle CAS retry on `PreconditionFailed`,
    /// bounded `PublishRetriesExhausted`, truncated downloads, and torn commits recover cleanly.
    #[test]
    fn scenario_06_interrupted_writes_cas_retries_and_downloads_recover_cleanly() {
        let (_temp, mut simulator) = two_device_simulator("s06", "2026-06-01T10:00:00Z");
        let created = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "Resilient.nom",
                vec![text_block("p1", "Version 1", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create entity");
        let entity_id = created.file.entity.id.clone();

        // 1. AbortedUpload interrupts initial push; remote stays empty and retry succeeds cleanly.
        simulator
            .remote()
            .inject_next_write_failure_for_device(
                "vault-a",
                WriteFailureMode::AbortedUpload { partial_bytes: 16 },
            )
            .expect("inject aborted upload");
        assert!(matches!(
            simulator.sync_device("vault-a"),
            Err(SimulatorError::Remote(RemoteError::InterruptedWrite {
                bytes_written: 16,
                ..
            }))
        ));
        assert_eq!(simulator.remote().list_objects().expect("list"), Vec::new());

        let retry_push = simulator.sync_device("vault-a").expect("retry push");
        assert_eq!(retry_push.pushed, vec!["Resilient.nom"]);
        let _ = simulator.sync_device("vault-b").expect("pull v1");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // 2a. Single injected PreconditionFailed auto-recovers within the SAME sync_once CAS retry loop!
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(&entity_id, "p1", body_update_patch("Version 2"))
            .expect("update to v2");
        let puts_before = simulator
            .remote()
            .operation_log()
            .expect("log")
            .iter()
            .filter(|rec| rec.kind == RemoteOperationKind::Put)
            .count();
        simulator
            .remote()
            .inject_next_write_failure_for_device("vault-a", WriteFailureMode::PreconditionFailed)
            .expect("inject single CAS failure");
        let auto_recovered = simulator
            .sync_device("vault-a")
            .expect("bounded CAS retry loop must recover automatically on attempt 2");
        assert_eq!(auto_recovered.pushed, vec!["Resilient.nom"]);
        let puts_after = simulator
            .remote()
            .operation_log()
            .expect("log")
            .iter()
            .filter(|rec| rec.kind == RemoteOperationKind::Put)
            .count();
        assert_eq!(
            puts_after - puts_before,
            2,
            "expected 1 failed CAS put + 1 successful retry put"
        );

        // 2b. Persistent PreconditionFailed terminates cleanly at MAX_PUBLISH_RETRIES.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(&entity_id, "p1", body_update_patch("Version 2b"))
            .expect("update to v2b");
        let always_fail = AlwaysPreconditionFailRemote {
            inner: simulator.remote().device_client("vault-a"),
            put_attempts: AtomicU64::new(0),
        };
        let exhausted = SyncEngine::new().sync_once(
            simulator.device_mut("vault-a").expect("a").core_mut(),
            &always_fail,
        );
        assert!(matches!(
            exhausted,
            Err(SyncError::PublishRetriesExhausted {
                attempts,
                ref relative_path,
            }) if attempts == MAX_PUBLISH_RETRIES && relative_path == "Resilient.nom"
        ));
        assert_eq!(
            always_fail.put_attempts.load(Ordering::SeqCst),
            MAX_PUBLISH_RETRIES as u64
        );
        // Clean retry immediately succeeds because baseline was preserved.
        let _ = simulator.sync_device("vault-a").expect("clean push v2b");

        // 3. TruncatedDownload interrupts Vault B pull; conflict persisted and cleared on retry.
        simulator
            .remote()
            .inject_next_read_failure_for_device(
                "vault-b",
                ReadFailureMode::TruncatedDownload { max_bytes: 24 },
            )
            .expect("inject truncated download");
        let truncated_sync = simulator
            .sync_device("vault-b")
            .expect("sync handles truncated download safely");
        assert!(truncated_sync.conflicts.iter().any(|report| {
            report.kind == ConflictKind::CorruptRemoteFile
                && report.relative_path == "Resilient.nom"
        }));
        assert_eq!(
            block_body_text(
                &simulator
                    .device("vault-b")
                    .expect("vault-b")
                    .get_entity(&entity_id)
                    .expect("v1 preserved")
                    .file
                    .entity
                    .blocks[0]
            ),
            Some("Version 1")
        );
        assert_integrity(&simulator, "vault-b");

        let clean_pull = simulator.sync_device("vault-b").expect("retry full pull");
        assert_eq!(clean_pull.pulled, vec!["Resilient.nom"]);
        assert_eq!(
            simulator
                .device("vault-b")
                .expect("vault-b")
                .list_sync_conflicts()
                .expect("conflicts cleared after clean pull"),
            Vec::new()
        );
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // 4. Non-atomic server TruncatedCommit leaves torn bytes on remote; Vault B preserves v2b.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(&entity_id, "p1", body_update_patch("Version 3"))
            .expect("update to v3");
        simulator
            .remote()
            .inject_next_write_failure_for_device(
                "vault-a",
                WriteFailureMode::TruncatedCommit { max_bytes: 18 },
            )
            .expect("inject truncated commit");
        assert!(matches!(
            simulator.sync_device("vault-a"),
            Err(SimulatorError::Remote(RemoteError::InterruptedWrite { .. }))
        ));

        let b_after_torn = simulator
            .sync_device("vault-b")
            .expect("vault-b rejects torn remote bytes");
        assert!(b_after_torn.conflicts.iter().any(|report| {
            report.kind == ConflictKind::CorruptRemoteFile
                && report.relative_path == "Resilient.nom"
        }));
        assert_eq!(
            block_body_text(
                &simulator
                    .device("vault-b")
                    .expect("vault-b")
                    .get_entity(&entity_id)
                    .expect("v2b still intact on B")
                    .file
                    .entity
                    .blocks[0]
            ),
            Some("Version 2b")
        );
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    /// Scenario 07: Corrupt syntax and non-UTF-8 `.nom` remote files persist `CorruptRemoteFile`
    /// conflicts without ever touching intact local files or `SQLite`.
    #[test]
    fn scenario_07_corrupt_and_non_utf8_remote_files_never_destroy_intact_local_data() {
        let (_temp, mut simulator) = two_device_simulator("s07", "2026-06-01T10:00:00Z");
        let first = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "Important.nom",
                vec![text_block(
                    "k1",
                    "Precious data",
                    utc("2026-06-01T10:00:00Z"),
                )],
            ))
            .expect("create Important");
        let second = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "Second.nom",
                vec![text_block(
                    "k2",
                    "Intact UTF-8",
                    utc("2026-06-01T10:00:00Z"),
                )],
            ))
            .expect("create Second");

        let _ = simulator.sync_device("vault-a").expect("push initial");
        let _ = simulator.sync_device("vault-b").expect("pull initial");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        let intact_first = simulator
            .device("vault-b")
            .expect("vault-b")
            .read_vault_file_bytes("Important.nom")
            .expect("read intact first");
        let intact_second = simulator
            .device("vault-b")
            .expect("vault-b")
            .read_vault_file_bytes("Second.nom")
            .expect("read intact second");

        let _ = simulator
            .remote()
            .corrupt_remote_object(
                "Important.nom",
                b"NOM 1.0.0\n\ndocument broken { unclosed".to_vec(),
            )
            .expect("inject syntax corruption");
        let _ = simulator
            .remote()
            .corrupt_remote_object("Second.nom", vec![0xFF, 0xFE, 0x00, 0x80])
            .expect("inject invalid UTF-8");

        let sync_b = simulator
            .sync_device("vault-b")
            .expect("sync protects local files");
        assert_eq!(sync_b.pulled, Vec::<String>::new());
        assert_eq!(sync_b.conflicts.len(), 2);
        assert!(sync_b
            .conflicts
            .iter()
            .all(|report| report.kind == ConflictKind::CorruptRemoteFile));

        let persisted = simulator
            .device("vault-b")
            .expect("vault-b")
            .list_sync_conflicts()
            .expect("persisted corrupt conflicts");
        assert_eq!(persisted.len(), 2);

        assert_eq!(
            simulator
                .device("vault-b")
                .expect("vault-b")
                .read_vault_file_bytes("Important.nom")
                .expect("first unchanged"),
            intact_first
        );
        assert_eq!(
            simulator
                .device("vault-b")
                .expect("vault-b")
                .read_vault_file_bytes("Second.nom")
                .expect("second unchanged"),
            intact_second
        );
        assert_eq!(
            simulator
                .device("vault-b")
                .expect("vault-b")
                .get_entity(&first.file.entity.id)
                .expect("first indexed")
                .relative_path,
            "Important.nom"
        );
        assert_eq!(
            simulator
                .device("vault-b")
                .expect("vault-b")
                .get_entity(&second.file.entity.id)
                .expect("second indexed")
                .relative_path,
            "Second.nom"
        );
        assert_integrity(&simulator, "vault-b");
    }

    /// Scenario 08: Intra-file duplicate `<block_id>` / tombstone reuse is rejected by `CoreApi`,
    /// and cross-file duplicate `<entity_id>` is persisted as `ConflictKind::DuplicateEntityId`.
    #[test]
    fn scenario_08_duplicate_entity_and_block_ids_prevent_corruption_and_persist_conflict() {
        let (_temp, mut simulator) = two_device_simulator("s08", "2026-06-01T10:00:00Z");

        let doc = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "UniqueBlocks.nom",
                vec![text_block("dup1", "First", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create UniqueBlocks");
        let dup_block_result = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .append_block(
                &doc.file.entity.id,
                NewBlockInput {
                    children: vec![BlockMember::Field(quoted_field("body", "Duplicate"))],
                    directive: "text".to_owned(),
                    id: Some("dup1".to_owned()),
                },
            );
        assert!(matches!(
            dup_block_result,
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::DuplicateIdentifier
        ));

        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .delete_block(&doc.file.entity.id, "dup1")
            .expect("delete dup1 to create active tombstone");
        let reuse_tombstone_result = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .append_block(
                &doc.file.entity.id,
                NewBlockInput {
                    children: vec![BlockMember::Field(quoted_field("body", "Early reuse"))],
                    directive: "text".to_owned(),
                    id: Some("dup1".to_owned()),
                },
            );
        assert!(matches!(
            reuse_tombstone_result,
            Err(CoreError::NomBase(error)) if error.code == NomBaseErrorCode::DuplicateIdentifier
        ));
        assert_integrity(&simulator, "vault-a");

        // Cross-file duplicate entity_id across Vault A (`Alpha.nom`) and Vault B (`Beta.nom`).
        let colliding_id = "7dUpLiCaTe";
        let alpha_nom = format!(
            "NOM 1.0.0\n\ndocument {colliding_id} 2026-06-01T10:00:00Z {{\n    doc_spec 0.1.0\n\n    text blkA 2026-06-01T10:00:00Z {{\n        body \"From Vault A\"\n    }}\n}}\n"
        );
        let beta_nom = format!(
            "NOM 1.0.0\n\ndocument {colliding_id} 2026-06-01T10:01:00Z {{\n    doc_spec 0.1.0\n\n    text blkB 2026-06-01T10:01:00Z {{\n        body \"From Vault B\"\n    }}\n}}\n"
        );
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .write_raw_vault_file_and_reconcile("Alpha.nom", alpha_nom.as_bytes())
            .expect("seed Alpha.nom on A");
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .write_raw_vault_file_and_reconcile("Beta.nom", beta_nom.as_bytes())
            .expect("seed Beta.nom on B");

        let _ = simulator.sync_device("vault-a").expect("push Alpha.nom");
        let sync_b = simulator
            .sync_device("vault-b")
            .expect("sync B detects duplicate entity_id");
        assert!(sync_b.conflicts.iter().any(|report| {
            report.kind == ConflictKind::DuplicateEntityId
                && report.entity_id.as_deref() == Some(colliding_id)
                && report.local_path.as_deref() == Some("Beta.nom")
                && report.remote_path.as_deref() == Some("Alpha.nom")
        }));
        assert!(!simulator
            .device("vault-b")
            .expect("vault-b")
            .vault_dir()
            .join("Alpha.nom")
            .exists());
        let persisted = simulator
            .device("vault-b")
            .expect("vault-b")
            .list_sync_conflicts()
            .expect("persisted duplicate ID conflict");
        assert_eq!(persisted.len(), 1);
        assert_eq!(persisted[0].kind, ConflictKind::DuplicateEntityId);
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    /// Remote wrapper hiding `sync_generation` (`Ok(None)`) to verify prior-ETag / timestamp rollback detection.
    struct GenerationBlindRemote<R>(R);

    impl<R: SyncRemote> SyncRemote for GenerationBlindRemote<R> {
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

        fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
            self.0.delete_object(path, expected_etag)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            Ok(None)
        }
    }

    /// Scenario 09: Restoring an outdated server backup snapshot persists `SyncGenerationRollback`
    /// and never overwrites newer local state or deletes post-backup files (both with and without
    /// remote generation watermarks).
    #[test]
    fn scenario_09_remote_backup_restore_blocks_silent_overwrite_and_deletion() {
        let (_temp, mut simulator) = two_device_simulator("s09", "2026-06-01T10:00:00Z");
        let journal = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "Journal.nom",
                vec![text_block("j1", "Backup v1", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create Journal");
        let journal_id = journal.file.entity.id.clone();

        let _ = simulator.sync_device("vault-a").expect("push v1");
        let _ = simulator.sync_device("vault-b").expect("pull v1");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        let backup_v1 = simulator
            .capture_remote_snapshot()
            .expect("capture remote backup v1");

        let _ = simulator.advance_all_clocks(Duration::from_hours(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(&journal_id, "j1", body_update_patch("Newer v2 content"))
            .expect("update Journal to v2");
        let post_backup = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "PostBackup.nom",
                vec![text_block(
                    "pb1",
                    "Created after backup",
                    utc("2026-06-01T11:00:00Z"),
                )],
            ))
            .expect("create PostBackup");

        let _ = simulator.sync_device("vault-a").expect("push v2");
        let _ = simulator.sync_device("vault-b").expect("pull v2");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        simulator
            .restore_remote_snapshot(&backup_v1)
            .expect("restore outdated remote backup");

        // Part A: Detection with remote sync_generation watermark.
        let sync_b = simulator
            .sync_device("vault-b")
            .expect("sync B detects rollback");
        assert_eq!(sync_b.pulled, Vec::<String>::new());
        assert_eq!(sync_b.deleted_local, Vec::<String>::new());
        assert!(sync_b.conflicts.iter().any(|report| {
            report.kind == ConflictKind::SyncGenerationRollback
                && report.relative_path == "Journal.nom"
        }));
        assert!(sync_b.conflicts.iter().any(|report| {
            report.kind == ConflictKind::SyncGenerationRollback
                && report.relative_path == "PostBackup.nom"
                && report.remote_etag.is_none()
        }));

        // Part B: Detection WITHOUT remote sync_generation (Layer B prior-ETag ring + Layer C timestamps).
        let blind_remote = GenerationBlindRemote(simulator.remote().device_client("vault-a"));
        let sync_a_blind = SyncEngine::new()
            .sync_once(
                simulator.device_mut("vault-a").expect("a").core_mut(),
                &blind_remote,
            )
            .expect("generation-blind sync still detects rollback");
        assert_eq!(sync_a_blind.pulled, Vec::<String>::new());
        assert_eq!(sync_a_blind.deleted_local, Vec::<String>::new());
        assert!(sync_a_blind.conflicts.iter().any(|report| {
            report.kind == ConflictKind::SyncGenerationRollback
                && report.relative_path == "Journal.nom"
        }));
        assert!(sync_a_blind.conflicts.iter().any(|report| {
            report.kind == ConflictKind::SyncGenerationRollback
                && report.relative_path == "PostBackup.nom"
        }));

        assert_eq!(
            block_body_text(
                &simulator
                    .device("vault-b")
                    .expect("vault-b")
                    .get_entity(&journal_id)
                    .expect("Journal v2 intact")
                    .file
                    .entity
                    .blocks[0]
            ),
            Some("Newer v2 content")
        );
        assert!(simulator
            .device("vault-b")
            .expect("vault-b")
            .get_entity(&post_backup.file.entity.id)
            .is_ok());
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    /// Scenario 10: Different plugin sets across Vault A (with `mermaid`) and Vault B (without
    /// `mermaid`) preserve unknown blocks losslessly through pull, sibling edits, AND concurrent
    /// 3-way merges (`NOM-SYNC-017` graceful degradation).
    #[test]
    fn scenario_10_plugin_version_differences_preserve_unknown_blocks_through_merge() {
        let temp = TempSimDir::new("s10");
        let mut simulator =
            SyncSimulator::new(temp.path(), utc("2026-06-01T10:00:00Z")).expect("create simulator");
        let plugins_dir = repo_core_plugins_dir();

        simulator
            .add_device(DeviceConfig::new("vault-a").with_core_plugins_dir(&plugins_dir))
            .expect("add vault-a with mermaid");
        simulator
            .add_device(
                DeviceConfig::new("vault-b")
                    .with_core_plugins_dir(&plugins_dir)
                    .with_excluded_core_plugins(["mermaid"]),
            )
            .expect("add vault-b without mermaid");

        let mermaid_block = BlockNode {
            children: vec![
                BlockMember::Field(quoted_field("body", "flowchart TD\n    A --> B")),
                BlockMember::Field(quoted_field("caption", "Sync pipeline")),
            ],
            directive: "mermaid_diagram".to_owned(),
            id: "diag1".to_owned(),
            modified: Some(utc("2026-06-01T10:00:00Z")),
            span: None,
        };
        let future_plugin_block = BlockNode {
            children: vec![
                BlockMember::Field(bare_field("columns", "todo")),
                BlockMember::Field(quoted_field("title", "Future plugin widget")),
            ],
            directive: "future_kanban".to_owned(),
            id: "kan1".to_owned(),
            modified: Some(utc("2026-06-01T10:00:00Z")),
            span: None,
        };

        let created = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "DiagramNote.nom",
                vec![
                    text_block("intro", "Written on A", utc("2026-06-01T10:00:00Z")),
                    mermaid_block,
                    future_plugin_block,
                ],
            ))
            .expect("create entity with mermaid and future blocks on A");
        let entity_id = created.file.entity.id.clone();

        let _ = simulator.sync_device("vault-a").expect("push from A");
        let pull_b = simulator.sync_device("vault-b").expect("pull onto B");
        assert_eq!(pull_b.pulled, vec!["DiagramNote.nom"]);
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // Concurrent 3-way merge: Vault A updates `mermaid_diagram` while Vault B (lacking mermaid
        // and future_kanban rulesets) concurrently edits `intro`!
        let _ = simulator.advance_all_clocks(Duration::from_mins(5));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(
                &entity_id,
                "diag1",
                body_update_patch("flowchart TD\n    A --> B --> C"),
            )
            .expect("update mermaid block on A");
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(
                &entity_id,
                "intro",
                body_update_patch("Edited on B without mermaid plugin"),
            )
            .expect("edit intro on B without stripping unknown blocks");

        let _ = simulator
            .sync_device("vault-a")
            .expect("push A mermaid edit");
        let merge_b = simulator
            .sync_device("vault-b")
            .expect("B merges concurrently preserving unknown blocks");
        assert_eq!(merge_b.merged, vec!["DiagramNote.nom"]);
        assert!(!merge_b.has_unresolved_conflicts());
        let _ = simulator.sync_device("vault-a").expect("pull merged on A");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        let final_a = simulator
            .device("vault-a")
            .expect("vault-a")
            .get_entity(&entity_id)
            .expect("load final on A");
        assert_eq!(final_a.file.entity.blocks.len(), 3);
        assert_eq!(
            block_body_text(&final_a.file.entity.blocks[0]),
            Some("Edited on B without mermaid plugin")
        );
        assert_eq!(final_a.file.entity.blocks[1].directive, "mermaid_diagram");
        assert_eq!(
            block_body_text(&final_a.file.entity.blocks[1]),
            Some("flowchart TD\n    A --> B --> C")
        );
        assert_eq!(final_a.file.entity.blocks[2].directive, "future_kanban");
        assert_eq!(
            final_a.file.entity.blocks[2].modified,
            Some(utc("2026-06-01T10:00:00Z"))
        );
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    /// Scenario 11: Expired tombstones prune cleanly without baseline synthesis (`NOM-SYNC-008` #4),
    /// converging offline blocks as newly added, and strict escalation surfaces `ExpiredTombstone`.
    #[test]
    fn scenario_11_expired_tombstones_prune_and_reconcile_without_baseline_synthesis() {
        // Variant A: Expired unpruned tombstone on remote + offline edit on B -> strict NOM Sync
        // discards expired tombstone, keeps offline block, and converges cleanly!
        let (_temp_a, mut sim_a) = two_device_simulator("s11-unpruned", "2026-01-01T00:00:00Z");
        sim_a
            .device_mut("vault-a")
            .expect("a")
            .set_tombstone_retention_days(30)
            .expect("retention 30");
        sim_a
            .device_mut("vault-b")
            .expect("b")
            .set_tombstone_retention_days(30)
            .expect("retention 30");

        let created_a = sim_a
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "ArchiveDoc.nom",
                vec![
                    text_block("keep_blk", "Still here", utc("2026-01-01T00:00:00Z")),
                    text_block("old_blk", "Will be deleted", utc("2026-01-01T00:00:00Z")),
                ],
            ))
            .expect("create ArchiveDoc");
        let entity_id = created_a.file.entity.id.clone();

        let _ = sim_a.sync_device("vault-a").expect("push initial");
        let _ = sim_a.sync_device("vault-b").expect("pull initial");
        sim_a
            .set_device_offline("vault-b", true)
            .expect("b offline");

        // Day 1: Vault A deletes `old_blk` and pushes tombstone.
        let _ = sim_a.advance_all_clocks_days(1);
        let _ = sim_a
            .device_mut("vault-a")
            .expect("a")
            .delete_block(&entity_id, "old_blk")
            .expect("delete old_blk");
        let _ = sim_a.sync_device("vault-a").expect("push tombstone");

        // Advance 30 full days to exact expiry boundary; offline B edits `keep_blk`.
        let _ = sim_a.advance_all_clocks_days(30);
        let _ = sim_a
            .device_mut("vault-b")
            .expect("b")
            .update_block(
                &entity_id,
                "keep_blk",
                body_update_patch("Offline B edit after 30d"),
            )
            .expect("edit keep_blk on offline B");
        sim_a
            .set_device_offline("vault-b", false)
            .expect("b online");

        // First verify strict expired-tombstone diagnostic mode detects ExpiredTombstone without mutating.
        let strict_engine = SyncEngine::with_config(SyncEngineConfig {
            escalate_expired_tombstones: true,
            ..SyncEngineConfig::default()
        });
        let b_remote = sim_a.remote().device_client("vault-b");
        let strict_check = strict_engine
            .sync_once(
                sim_a.device_mut("vault-b").expect("b").core_mut(),
                &b_remote,
            )
            .expect("strict expired tombstone check");
        assert!(strict_check.conflicts.iter().any(|report| {
            report.kind == ConflictKind::ExpiredTombstone && report.block_ids == vec!["old_blk"]
        }));

        // Now run productive NOM Sync 1.0.0 sync: expired tombstone is discarded, offline block
        // reconciles as newly added, conflict clears, and both vaults converge!
        let merged_b = sim_a
            .sync_device("vault-b")
            .expect("merge unpruned expired");
        assert_eq!(merged_b.merged, vec!["ArchiveDoc.nom"]);
        assert!(!merged_b.has_unresolved_conflicts());
        let _ = sim_a.sync_device("vault-a").expect("pull on A");
        assert_vaults_converged(&sim_a, "vault-a", "vault-b");

        let final_doc = sim_a
            .device("vault-a")
            .expect("a")
            .get_entity(&entity_id)
            .expect("final ArchiveDoc");
        assert_eq!(final_doc.file.deleted, Vec::new());
        assert!(find_block(&final_doc.file.entity.blocks, "old_blk").is_some());
        assert_eq!(
            block_body_text(find_block(&final_doc.file.entity.blocks, "keep_blk").expect("keep")),
            Some("Offline B edit after 30d")
        );

        // Variant B: Vault A already pruned the expired tombstone on save before Vault B reconnects.
        let (_temp_b, mut sim_b) = two_device_simulator("s11-pruned", "2026-01-01T00:00:00Z");
        let doc_b = sim_b
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "PrunedDoc.nom",
                vec![
                    text_block("keep_blk", "Still here", utc("2026-01-01T00:00:00Z")),
                    text_block(
                        "old_blk",
                        "Deleted then pruned",
                        utc("2026-01-01T00:00:00Z"),
                    ),
                ],
            ))
            .expect("create PrunedDoc");
        let id_b = doc_b.file.entity.id.clone();
        let _ = sim_b.sync_device("vault-a").expect("push init");
        let _ = sim_b.sync_device("vault-b").expect("pull init");
        sim_b
            .set_device_offline("vault-b", true)
            .expect("b offline");

        let _ = sim_b.advance_all_clocks_days(1);
        let _ = sim_b
            .device_mut("vault-a")
            .expect("a")
            .delete_block(&id_b, "old_blk")
            .expect("delete old_blk");
        let _ = sim_b.advance_all_clocks_days(30);
        let _ = sim_b
            .device_mut("vault-a")
            .expect("a")
            .update_block(&id_b, "keep_blk", body_update_patch("Pruned on A"))
            .expect("save on A prunes expired tombstone");
        assert_eq!(
            sim_b
                .device("vault-a")
                .expect("a")
                .get_entity(&id_b)
                .expect("load A")
                .file
                .deleted,
            Vec::new()
        );
        let _ = sim_b.sync_device("vault-a").expect("push pruned A");

        let _ = sim_b.advance_all_clocks(Duration::from_mins(1));
        let _ = sim_b
            .device_mut("vault-b")
            .expect("b")
            .update_block(&id_b, "keep_blk", body_update_patch("Offline B newer"))
            .expect("offline B edit");
        sim_b
            .set_device_offline("vault-b", false)
            .expect("b online");

        // Reconciler MUST NOT synthesize a tombstone from baseline B; old_blk survives!
        let sync_b_pruned = sim_b.sync_device("vault-b").expect("merge post-prune");
        assert_eq!(sync_b_pruned.merged, vec!["PrunedDoc.nom"]);
        let _ = sim_b.sync_device("vault-a").expect("pull on A");
        assert_vaults_converged(&sim_b, "vault-a", "vault-b");
        let final_b = sim_b
            .device("vault-a")
            .expect("a")
            .get_entity(&id_b)
            .expect("final pruned doc");
        assert!(find_block(&final_b.file.entity.blocks, "old_blk").is_some());
        assert_eq!(
            block_body_text(find_block(&final_b.file.entity.blocks, "keep_blk").expect("keep")),
            Some("Offline B newer")
        );
    }

    /// Determinism check: two independent simulator runs yield identical bytes, `ETag`s, and audit logs.
    #[test]
    fn simulator_is_deterministic_across_repeated_independent_runs() {
        fn run_deterministic_script(label: &str) -> (Vec<u8>, String, Vec<RemoteOperationRecord>) {
            let (_temp, mut simulator) = two_device_simulator(label, "2026-06-01T10:00:00Z");
            simulator
                .device("vault-b")
                .expect("vault-b")
                .clock()
                .set_skew(-3_600);

            let initial_nom = "\
NOM 1.0.0

document 1dEtErM1nE 2026-06-01T10:00:00Z {
    doc_spec 0.1.0

    text blk1 2026-06-01T10:00:00Z {
        body \"Seed\"
    }

    text blk2 2026-06-01T10:00:00Z {
        body \"Remove\"
    }
}
";
            let _ = simulator
                .device_mut("vault-a")
                .expect("vault-a")
                .write_raw_vault_file_and_reconcile("Deterministic.nom", initial_nom.as_bytes())
                .expect("seed deterministic file");
            let _ = simulator.sync_device("vault-a").expect("push seed");
            let _ = simulator.sync_device("vault-b").expect("pull seed");

            let _ = simulator.advance_all_clocks(Duration::from_mins(10));
            let _ = simulator
                .device_mut("vault-b")
                .expect("vault-b")
                .update_block("1dEtErM1nE", "blk1", body_update_patch("Skewed edit"))
                .expect("edit blk1 on B");
            let _ = simulator
                .device_mut("vault-b")
                .expect("vault-b")
                .delete_block("1dEtErM1nE", "blk2")
                .expect("delete blk2 on B");
            let _ = simulator.sync_device("vault-b").expect("push B");
            let _ = simulator.sync_device("vault-a").expect("pull A");
            assert_vaults_converged(&simulator, "vault-a", "vault-b");

            let final_bytes = simulator
                .device("vault-a")
                .expect("vault-a")
                .read_vault_file_bytes("Deterministic.nom")
                .expect("read final bytes");
            let remote_obj = simulator
                .remote()
                .get_object("Deterministic.nom")
                .expect("remote get")
                .expect("object exists");
            let audit_log = simulator.remote().operation_log().expect("audit log");
            (final_bytes, remote_obj.meta.etag.to_string(), audit_log)
        }

        let first_run = run_deterministic_script("det-run-1");
        let second_run = run_deterministic_script("det-run-2");
        assert_eq!(first_run.0, second_run.0, "canonical bytes must match");
        assert_eq!(first_run.1, second_run.1, "remote ETags must match");
        assert_eq!(first_run.2, second_run.2, "operation logs must match");
    }

    /// Commutativity property test: verifies `reconcile(B, L, R) == reconcile(B, R, L)` across a
    /// deterministic combinatorial matrix of `.nom` 3-way and 2-way merge cases.
    #[test]
    fn nom_sync_reconciliation_is_strictly_commutative_across_combinatorial_matrix() {
        let handler = NomSyncHandler::new();
        let now_sec = utc("2026-07-15T12:00:00Z").to_utc_seconds();

        let base = "\
NOM 1.0.0

document 1aBcDeFgHi 2026-06-01T10:00:00Z {
    doc_spec 0.1.0
    tag \"base\"

    text b1 2026-06-01T10:00:00Z {
        body \"Base 1\"
    }

    text b2 2026-06-01T10:00:00Z {
        body \"Base 2\"
    }

    future_widget w1 2026-06-01T10:00:00Z {
        mode compact
    }
}
";
        let variant_disjoint_a = "\
NOM 1.0.0

document 1aBcDeFgHi 2026-06-01T10:05:00Z {
    doc_spec 0.1.0
    tag \"alpha\"

    text b1 2026-06-01T10:05:00Z {
        body \"Edited 1A\"
    }

    text b2 2026-06-01T10:00:00Z {
        body \"Base 2\"
    }

    future_widget w1 2026-06-01T10:00:00Z {
        mode compact
    }

    text b3 2026-06-01T10:05:00Z {
        body \"Added A\"
    }
}
";
        let variant_disjoint_b = "\
NOM 1.0.0

document 1aBcDeFgHi 2026-06-01T10:05:00Z {
    doc_spec 0.1.0
    tag \"beta\"

    text b2 2026-06-01T10:05:00Z {
        body \"Edited 2B\"
    }

    text b1 2026-06-01T10:00:00Z {
        body \"Base 1\"
    }

    future_widget w1 2026-06-01T10:06:00Z {
        mode expanded
    }

    text b4 2026-06-01T10:05:00Z {
        body \"Added B\"
    }
}
";
        let variant_same_ts_edit_1 = "\
NOM 1.0.0

document 1aBcDeFgHi 2026-06-01T10:00:00Z {
    doc_spec 0.1.0
    tag \"base\"

    text b1 2026-06-01T10:10:00Z {
        body \"Tie A\"
    }

    text b2 2026-06-01T10:00:00Z {
        body \"Base 2\"
    }

    future_widget w1 2026-06-01T10:00:00Z {
        mode compact
    }
}
";
        let variant_same_ts_edit_2 = "\
NOM 1.0.0

document 1aBcDeFgHi 2026-06-01T10:00:00Z {
    doc_spec 0.1.0
    tag \"base\"

    text b1 2026-06-01T10:10:00Z {
        body \"Tie Z\"
    }

    text b2 2026-06-01T10:00:00Z {
        body \"Base 2\"
    }

    future_widget w1 2026-06-01T10:00:00Z {
        mode compact
    }
}
";
        let variant_delete_b2_active = "\
NOM 1.0.0

document 1aBcDeFgHi 2026-07-10T10:00:00Z {
    doc_spec 0.1.0
    tag \"base\"

    text b1 2026-06-01T10:00:00Z {
        body \"Base 1\"
    }

    future_widget w1 2026-06-01T10:00:00Z {
        mode compact
    }
}

deleted {
    block b2 2026-07-10T10:00:00Z
}
";
        let variant_delete_b2_expired = "\
NOM 1.0.0

document 1aBcDeFgHi 2026-06-02T10:00:00Z {
    doc_spec 0.1.0
    tag \"base\"

    text b1 2026-06-01T10:00:00Z {
        body \"Base 1\"
    }

    future_widget w1 2026-06-01T10:00:00Z {
        mode compact
    }
}

deleted {
    block b2 2026-06-02T10:00:00Z
}
";

        let variants = [
            base,
            variant_disjoint_a,
            variant_disjoint_b,
            variant_same_ts_edit_1,
            variant_same_ts_edit_2,
            variant_delete_b2_active,
            variant_delete_b2_expired,
        ];
        let resolution_sets = [
            BTreeMap::new(),
            BTreeMap::from([("b2".to_owned(), DeletionResolution::Keep)]),
            BTreeMap::from([("b2".to_owned(), DeletionResolution::Delete)]),
        ];

        for baseline_opt in [Some(base.as_bytes()), None] {
            for resolutions in &resolution_sets {
                for (left_idx, left_doc) in variants.iter().enumerate() {
                    for (right_idx, right_doc) in variants.iter().enumerate() {
                        let lr = handler
                            .reconcile(ReconcileInput {
                                baseline: baseline_opt,
                                deletion_resolutions: resolutions,
                                local: left_doc.as_bytes(),
                                mode: CleanupMode::PruneExpired,
                                now_utc: now_sec,
                                relative_path: "Matrix.nom",
                                remote: right_doc.as_bytes(),
                                retention_days: 30,
                            })
                            .expect("reconcile(L, R)");
                        let rl = handler
                            .reconcile(ReconcileInput {
                                baseline: baseline_opt,
                                deletion_resolutions: resolutions,
                                local: right_doc.as_bytes(),
                                mode: CleanupMode::PruneExpired,
                                now_utc: now_sec,
                                relative_path: "Matrix.nom",
                                remote: left_doc.as_bytes(),
                                retention_days: 30,
                            })
                            .expect("reconcile(R, L)");

                        match (lr, rl) {
                            (
                                ReconcileResult::Merged {
                                    bytes: lr_bytes,
                                    acknowledged_meta: lr_meta,
                                },
                                ReconcileResult::Merged {
                                    bytes: rl_bytes,
                                    acknowledged_meta: rl_meta,
                                },
                            ) => {
                                assert_eq!(
                                    lr_bytes, rl_bytes,
                                    "commutativity byte mismatch for ({left_idx}, {right_idx})"
                                );
                                assert_eq!(lr_meta, rl_meta);
                                // Verify canonical NOM Base parse roundtrip on every merged result.
                                let text = std::str::from_utf8(&lr_bytes).expect("utf8");
                                assert!(parse_nom_base_str(text).is_ok());
                            }
                            (
                                ReconcileResult::Conflict(lr_conflict),
                                ReconcileResult::Conflict(rl_conflict),
                            ) => {
                                assert_eq!(lr_conflict.kind, rl_conflict.kind);
                                assert_eq!(lr_conflict.block_ids, rl_conflict.block_ids);
                                assert_eq!(lr_conflict.entity_id, rl_conflict.entity_id);
                            }
                            (other_lr, other_rl) => {
                                assert_eq!(
                                    other_lr, other_rl,
                                    "asymmetric reconcile result for ({left_idx}, {right_idx})"
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    /// Deterministic custom `.tdf` `SyncHandler` performing commutative 3-way key=value merge.
    struct TestTdfKeyValueHandler {
        handler_id: String,
    }

    fn merge_tdf_kv_bytes(
        baseline: Option<&[u8]>,
        local: &[u8],
        remote: &[u8],
    ) -> Result<Vec<u8>, String> {
        let parse_kv = |raw: &[u8]| -> Result<BTreeMap<String, String>, String> {
            let text = std::str::from_utf8(raw).map_err(|err| err.to_string())?;
            let mut map = BTreeMap::new();
            for line in text.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Some((key, value)) = trimmed.split_once('=') else {
                    return Err(format!("invalid .tdf line '{trimmed}'"));
                };
                map.insert(key.trim().to_owned(), value.trim().to_owned());
            }
            Ok(map)
        };
        let base_map = match baseline {
            Some(bytes) => parse_kv(bytes)?,
            None => BTreeMap::new(),
        };
        let local_map = parse_kv(local)?;
        let remote_map = parse_kv(remote)?;
        let mut keys: Vec<String> = local_map.keys().chain(remote_map.keys()).cloned().collect();
        keys.sort();
        keys.dedup();
        let mut out = String::new();
        for key in keys {
            let base_val = base_map.get(&key);
            let local_val = local_map.get(&key);
            let remote_val = remote_map.get(&key);
            let chosen = match (local_val, remote_val) {
                (Some(l), Some(r)) if l == r => Some(l.as_str()),
                (Some(l), Some(r)) if base_val == Some(l) => Some(r.as_str()),
                (Some(l), Some(r)) if base_val == Some(r) => Some(l.as_str()),
                (Some(l), Some(r)) => Some(if l >= r { l.as_str() } else { r.as_str() }),
                (Some(l), None) if base_val == Some(l) => None,
                (Some(l), None) => Some(l.as_str()),
                (None, Some(r)) if base_val == Some(r) => None,
                (None, Some(r)) => Some(r.as_str()),
                (None, None) => None,
            };
            if let Some(val) = chosen {
                out.push_str(&key);
                out.push('=');
                out.push_str(val);
                out.push('\n');
            }
        }
        Ok(out.into_bytes())
    }

    impl SyncHandler for TestTdfKeyValueHandler {
        fn id(&self) -> &str {
            self.handler_id.as_str()
        }

        fn reconcile(&self, input: ReconcileInput<'_>) -> Result<ReconcileResult, SyncError> {
            let now_utc =
                NomUtcTimestamp::from_utc_seconds(input.now_utc).expect("valid test now_utc");
            match merge_tdf_kv_bytes(input.baseline, input.local, input.remote) {
                Ok(bytes) => Ok(ReconcileResult::Merged {
                    acknowledged_meta: AcknowledgedMeta::from_bytes(&bytes),
                    bytes,
                }),
                Err(detail) => Ok(ReconcileResult::Conflict(Box::new(
                    SyncConflictReport::build(SyncConflictBuilder {
                        base_bytes: input.baseline,
                        block_ids: Vec::new(),
                        conflict_copy_path: None,
                        detected_at: now_utc,
                        detail: &detail,
                        entity_id: None,
                        handler_id: self.id(),
                        kind: ConflictKind::PluginConflict,
                        local_bytes: Some(input.local),
                        local_path: None,
                        relative_path: input.relative_path,
                        remote_bytes: Some(input.remote),
                        remote_etag: None,
                        remote_path: None,
                    }),
                ))),
            }
        }
    }

    /// Custom registered byte-based `SyncHandler` for a third-party format (`.tdf`) reconciles
    /// two vaults end-to-end through the shared `SyncEngine` + `SimulatedRemote` + `MutationCoordinator`.
    #[test]
    fn custom_plugin_sync_handler_reconciles_tdf_format_end_to_end() {
        let (_temp, mut simulator) = two_device_simulator("tdf-handler", "2026-06-01T10:00:00Z");
        let handler: Arc<dyn SyncHandler> = Arc::new(TestTdfKeyValueHandler {
            handler_id: "test-tdf-kv-handler".to_owned(),
        });
        simulator
            .device_mut("vault-a")
            .expect("a")
            .sync_engine_mut()
            .register_extension_handler(".tdf", Arc::clone(&handler));
        simulator
            .device_mut("vault-b")
            .expect("b")
            .sync_engine_mut()
            .register_extension_handler("tdf", handler);

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile(
                "Boards/Sprint.tdf",
                b"task_a=todo\ntask_b=todo\ntask_c=done\n",
            )
            .expect("seed Sprint.tdf");
        let _ = simulator.sync_device("vault-a").expect("push seed .tdf");
        let _ = simulator.sync_device("vault-b").expect("pull seed .tdf");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // Concurrent disjoint edits to Sprint.tdf on Vault A and Vault B.
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile(
                "Boards/Sprint.tdf",
                b"task_a=in_progress\ntask_b=todo\ntask_c=done\ntask_d=new_a\n",
            )
            .expect("edit .tdf on A");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .write_raw_vault_file_and_reconcile(
                "Boards/Sprint.tdf",
                b"task_a=todo\ntask_b=done\ntask_c=done\ntask_e=new_b\n",
            )
            .expect("edit .tdf on B");

        let _ = simulator.sync_device("vault-a").expect("push .tdf A");
        let merged_b = simulator
            .sync_device("vault-b")
            .expect("merge .tdf via SyncHandler");
        assert_eq!(merged_b.merged, vec!["Boards/Sprint.tdf"]);
        assert!(!merged_b.has_unresolved_conflicts());
        let _ = simulator.sync_device("vault-a").expect("pull merged .tdf");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        let merged_bytes = simulator
            .device("vault-a")
            .expect("a")
            .read_vault_file_bytes("Boards/Sprint.tdf")
            .expect("read merged .tdf");
        assert_eq!(
            String::from_utf8(merged_bytes).expect("utf8"),
            "task_a=in_progress\ntask_b=done\ntask_c=done\ntask_d=new_a\ntask_e=new_b\n"
        );
    }

    /// Deterministic test `WasmEngine` executing `on_sync_conflict` for external `.tdf` plugins.
    struct TestTdfWasmEngine;

    impl WasmEngine for TestTdfWasmEngine {
        fn invoke_command(
            &self,
            _module_key: &WasmModuleCacheKey,
            _load_module_bytes: &mut dyn FnMut() -> Result<Vec<u8>, PluginError>,
            _command: &str,
            _params: &JsonValue,
            _file_input: &WasmFileInput,
            _limits: &WasmSandboxLimits,
        ) -> Result<JsonValue, PluginError> {
            Ok(JsonValue::Null)
        }

        fn invoke_sync_hook(
            &self,
            _module_key: &WasmModuleCacheKey,
            _load_module_bytes: &mut dyn FnMut() -> Result<Vec<u8>, PluginError>,
            context: &SyncHookContext,
            _limits: &WasmSandboxLimits,
        ) -> Result<SyncDecision, PluginError> {
            let baseline_bytes = context
                .baseline_state
                .as_ref()
                .and_then(|state| state.content_bytes.as_deref());
            let local_bytes = context
                .disk_state
                .as_ref()
                .and_then(|state| state.content_bytes.as_deref())
                .unwrap_or_default();
            let remote_bytes = context
                .remote_state
                .as_ref()
                .and_then(|state| state.content_bytes.as_deref())
                .unwrap_or_default();
            Ok(
                match merge_tdf_kv_bytes(baseline_bytes, local_bytes, remote_bytes) {
                    Ok(merged) => SyncDecision::MergedContent(merged),
                    Err(reason) => SyncDecision::DeferToUser { reason },
                },
            )
        }

        fn plugin_info(
            &self,
            _module_key: &WasmModuleCacheKey,
            _load_module_bytes: &mut dyn FnMut() -> Result<Vec<u8>, PluginError>,
            _limits: &WasmSandboxLimits,
        ) -> Result<WasmPluginInfo, PluginError> {
            Ok(WasmPluginInfo {
                abi_version: 2,
                commands: Vec::new(),
                hooks: vec!["on_sync_conflict".to_owned()],
                plugin_id: "tdf-sync".to_owned(),
                version: "1.0.0".to_owned(),
            })
        }
    }

    fn install_external_tdf_sync_plugin(vault_dir: &Path) {
        let plugin_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("tdf-sync");
        fs::create_dir_all(&plugin_dir).expect("create external plugin dir");
        let manifest = "\
NOM 1.0.0

plugin 8tDfSyNc1a 2026-06-01T00:00:00Z {
    plugin_spec 0.4.0
    id tdf-sync
    name \"TDF sync\"
    version 1.0.0
    description \"Reconciles third-party .tdf files via byte-based WASM sync hook.\"
    origin external
    permissions file:read sync:rules wasm:execute

    file_handler fh-tdf 2026-06-01T00:00:00Z {
        extensions \".tdf\"
        mime_types \"text/plain\"
        priority 100
        mode edit
    }

    wasm wasm-main 2026-06-01T00:00:00Z {
        path \"sync.wasm\"
        mode optional
        hooks on_sync_conflict
    }

    sync sync-main 2026-06-01T00:00:00Z {
        strategy binary_atomic
        on_conflict delegate_plugin
        watch_external_changes reload
        memory_authority disk_first
    }
}
";
        fs::write(plugin_dir.join("plugin.nom"), manifest).expect("write plugin.nom");
        fs::write(plugin_dir.join("sync.wasm"), b"\0asm\x01\0\0\0").expect("write stub wasm");
    }

    /// External `STRAT-PLUGIN 0.3.0` plugin declaring `on_conflict delegate_plugin` reconciles
    /// `.tdf` files through `SyncEngine` -> `CoreApi::invoke_plugin_sync_hook` -> `WasmEngine`,
    /// and degrades safely to `ConflictKind::PluginConflict` when WASM approval is revoked.
    #[test]
    fn external_plugin_delegate_plugin_wasm_hook_reconciles_tdf_end_to_end() {
        let temp = TempSimDir::new("tdf-wasm-plugin");
        let mut simulator =
            SyncSimulator::new(temp.path(), utc("2026-06-01T10:00:00Z")).expect("sim");
        let plugins_dir = repo_core_plugins_dir();
        let wasm_engine: Arc<dyn WasmEngine> = Arc::new(TestTdfWasmEngine);

        simulator
            .add_device_with_wasm_engine(
                DeviceConfig::new("vault-a").with_core_plugins_dir(&plugins_dir),
                Arc::clone(&wasm_engine),
            )
            .expect("add vault-a");
        simulator
            .add_device_with_wasm_engine(
                DeviceConfig::new("vault-b").with_core_plugins_dir(&plugins_dir),
                wasm_engine,
            )
            .expect("add vault-b");

        for device_id in ["vault-a", "vault-b"] {
            let vault_dir = simulator
                .device(device_id)
                .expect("dev")
                .vault_dir()
                .to_path_buf();
            install_external_tdf_sync_plugin(&vault_dir);
            let core = simulator.device_mut(device_id).expect("dev").core_mut();
            let _ = core
                .set_allow_external_plugins(true)
                .expect("allow external plugins");
            let _ = core
                .set_plugin_wasm_approval("tdf-sync", true)
                .expect("approve tdf-sync wasm");
        }

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("Boards/Roadmap.tdf", b"a=1\nb=1\n")
            .expect("seed tdf");
        let _ = simulator.sync_device("vault-a").expect("push seed");
        let _ = simulator.sync_device("vault-b").expect("pull seed");

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("Boards/Roadmap.tdf", b"a=2\nb=1\n")
            .expect("edit A");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .write_raw_vault_file_and_reconcile("Boards/Roadmap.tdf", b"a=1\nb=2\n")
            .expect("edit B");

        // Revoke WASM approval on Vault B -> must degrade safely to ConflictKind::PluginConflict!
        let _ = simulator.sync_device("vault-a").expect("push A");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .core_mut()
            .set_plugin_wasm_approval("tdf-sync", false)
            .expect("revoke wasm approval");
        let blocked_sync = simulator
            .sync_device("vault-b")
            .expect("unapproved wasm produces safe PluginConflict");
        assert_eq!(blocked_sync.conflicts.len(), 1);
        assert_eq!(blocked_sync.conflicts[0].kind, ConflictKind::PluginConflict);
        assert_eq!(blocked_sync.conflicts[0].handler_id, "plugin:tdf-sync");

        // Re-approve WASM on Vault B -> plugin hook reconciles cleanly and vaults converge!
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .core_mut()
            .set_plugin_wasm_approval("tdf-sync", true)
            .expect("re-approve wasm");
        let merged_sync = simulator
            .sync_device("vault-b")
            .expect("plugin wasm hook merges tdf");
        assert_eq!(merged_sync.merged, vec!["Boards/Roadmap.tdf"]);
        assert!(!merged_sync.has_unresolved_conflicts());
        let _ = simulator.sync_device("vault-a").expect("pull merged tdf");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("a")
                .read_vault_file_bytes("Boards/Roadmap.tdf")
                .expect("read tdf"),
            b"a=2\nb=2\n"
        );
    }

    /// `BinaryAtomicHandler::KeepBoth` converges concurrent edits to opaque binary files (`.pdf`)
    /// with deterministic conflict copies and zero data loss.
    #[test]
    fn binary_atomic_handler_keep_both_converges_concurrent_pdf_edits_end_to_end() {
        let (_temp, mut simulator) = two_device_simulator("pdf-keep-both", "2026-06-01T10:00:00Z");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("Docs/Spec.pdf", b"%PDF-1.5 base")
            .expect("seed pdf");
        let _ = simulator.sync_device("vault-a").expect("push pdf");
        let _ = simulator.sync_device("vault-b").expect("pull pdf");

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("Docs/Spec.pdf", b"%PDF-1.5 edit-alpha")
            .expect("edit pdf A");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .write_raw_vault_file_and_reconcile("Docs/Spec.pdf", b"%PDF-1.5 edit-beta")
            .expect("edit pdf B");

        let _ = simulator.sync_device("vault-a").expect("push pdf A");
        let merge_b = simulator
            .sync_device("vault-b")
            .expect("merge pdf keep_both");
        assert_eq!(merge_b.merged, vec!["Docs/Spec.pdf"]);
        let _ = simulator
            .sync_device("vault-a")
            .expect("pull conflict copy on A");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        let files_a = simulator
            .device("vault-a")
            .expect("a")
            .core()
            .list_vault_files()
            .expect("list files");
        assert_eq!(
            files_a.len(),
            2,
            "primary + deterministic conflict copy must exist"
        );
        assert!(files_a.iter().any(|f| f.relative_path == "Docs/Spec.pdf"));
        assert!(files_a.iter().any(|f| {
            f.relative_path.starts_with("Docs/Spec.conflict-")
                && Path::new(&f.relative_path)
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
        }));
    }

    /// Remote wrapper that triggers a concurrent local user edit on disk during `get_object`
    /// to test Editor-vs.-Sync OCC safety end-to-end.
    struct InjectLocalEditOnGetRemote<R> {
        edited_bytes: Vec<u8>,
        fired: AtomicBool,
        inner: R,
        target_file_path: PathBuf,
    }

    impl<R: SyncRemote> SyncRemote for InjectLocalEditOnGetRemote<R> {
        fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
            self.inner.list_objects()
        }

        fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
            let result = self.inner.get_object(path)?;
            if path == "EditorRace.nom" && !self.fired.swap(true, Ordering::SeqCst) {
                fs::write(&self.target_file_path, &self.edited_bytes)
                    .expect("simulate concurrent local editor save mid-sync");
            }
            Ok(result)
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
            self.inner.sync_generation()
        }
    }

    /// Editor-vs.-Sync OCC test: a concurrent local user edit during an active sync cycle is NEVER
    /// overwritten (`deferred_local_occ`), merges cleanly on the next cycle with zero data loss,
    /// and sync writes capture pre-write history snapshots tagged `HistoryOrigin::Sync`.
    #[test]
    fn editor_vs_sync_occ_preserves_concurrent_local_edit_and_captures_sync_history() {
        let (_temp, mut simulator) = two_device_simulator("editor-occ", "2026-06-01T10:00:00Z");
        let created = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "EditorRace.nom",
                vec![
                    text_block("blk1", "Base 1", utc("2026-06-01T10:00:00Z")),
                    text_block("blk2", "Base 2", utc("2026-06-01T10:00:00Z")),
                    text_block("blk3", "Base 3", utc("2026-06-01T10:00:00Z")),
                ],
            ))
            .expect("create EditorRace");
        let entity_id = created.file.entity.id.clone();

        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // Vault A edits blk1 and pushes to remote.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .update_block(&entity_id, "blk1", body_update_patch("Remote blk1 edit"))
            .expect("edit blk1 on A");
        let _ = simulator.sync_device("vault-a").expect("push blk1 edit");

        // Vault B locally edits blk2 before starting sync.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .update_block(&entity_id, "blk2", body_update_patch("Local blk2 edit"))
            .expect("edit blk2 on B");

        // Prepare a concurrent user edit to blk3 that will land on Vault B's disk mid-sync!
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let mut mid_sync_doc = simulator
            .device("vault-b")
            .expect("b")
            .get_entity(&entity_id)
            .expect("load B")
            .file;
        mid_sync_doc.entity.blocks[2] = text_block(
            "blk3",
            "Mid-sync user edit blk3",
            utc("2026-06-01T10:03:00Z"),
        );
        let mid_sync_nom =
            stratomicon_library::nom_base::serialize_nom_base(&mid_sync_doc).expect("serialize");

        let racing_remote = InjectLocalEditOnGetRemote {
            edited_bytes: mid_sync_nom.into_bytes(),
            fired: AtomicBool::new(false),
            inner: simulator.remote().device_client("vault-b"),
            target_file_path: simulator
                .device("vault-b")
                .expect("b")
                .vault_dir()
                .join("EditorRace.nom"),
        };

        // Run sync on Vault B while the simulated editor save lands mid-flight!
        let first_sync = SyncEngine::new()
            .sync_once(
                simulator.device_mut("vault-b").expect("b").core_mut(),
                &racing_remote,
            )
            .expect("OCC race defers cleanly without error");
        assert_eq!(first_sync.deferred_local_occ, vec!["EditorRace.nom"]);

        // Reconcile the external/editor disk save into SQLite and confirm user's blk3 edit is 100% intact!
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .core_mut()
            .reconcile_external_file_change("EditorRace.nom", MutationSource::FileWatcher)
            .expect("reconcile editor save");
        let after_race_b = simulator
            .device("vault-b")
            .expect("b")
            .get_entity(&entity_id)
            .expect("load B after deferred sync");
        assert_eq!(
            block_body_text(find_block(&after_race_b.file.entity.blocks, "blk3").expect("blk3")),
            Some("Mid-sync user edit blk3"),
            "concurrent editor edit MUST NOT be overwritten by in-flight sync"
        );

        // Next sync merges ALL THREE edits (blk1 + blk2 + blk3) cleanly with zero data loss!
        let second_sync = simulator
            .sync_device("vault-b")
            .expect("next sync merges all 3 edits");
        assert_eq!(second_sync.merged, vec!["EditorRace.nom"]);
        let _ = simulator
            .sync_device("vault-a")
            .expect("pull merged 3-block edit on A");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        let final_doc = simulator
            .device("vault-a")
            .expect("a")
            .get_entity(&entity_id)
            .expect("final doc");
        assert_eq!(
            block_body_text(find_block(&final_doc.file.entity.blocks, "blk1").expect("blk1")),
            Some("Remote blk1 edit")
        );
        assert_eq!(
            block_body_text(find_block(&final_doc.file.entity.blocks, "blk2").expect("blk2")),
            Some("Local blk2 edit")
        );
        assert_eq!(
            block_body_text(find_block(&final_doc.file.entity.blocks, "blk3").expect("blk3")),
            Some("Mid-sync user edit blk3")
        );

        // Verify MutationCoordinator captured a local history snapshot tagged with HistoryOrigin::Sync!
        let history_a = simulator
            .device("vault-a")
            .expect("a")
            .core()
            .list_document_history(&HistoryListRequest {
                change_group_id: None,
                entity_id: Some(entity_id),
                limit: Some(20),
                relative_path: None,
            })
            .expect("list history on A");
        assert!(
            history_a
                .entries
                .iter()
                .any(|entry| entry.origin == HistoryOrigin::Sync),
            "expected HistoryOrigin::Sync snapshot on synced write, got: {:?}",
            history_a.entries
        );
    }

    /// Verifies `<vault_root>/.stratomicon/sync/` (`baseline.json`, `blobs/`, `conflicts.json`) is
    /// strictly isolated from `list_entities`, `list_vault_files`, `list_folders`, and `SQLite` rebuilds.
    #[test]
    fn local_sync_store_is_strictly_isolated_from_vault_content_and_sqlite_index() {
        let (_temp, mut simulator) =
            two_device_simulator("store-isolation", "2026-06-01T10:00:00Z");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "Note.nom",
                vec![text_block("b1", "Hello", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create Note");
        let _ = simulator.sync_device("vault-a").expect("push Note");

        let sync_dir = simulator
            .device("vault-a")
            .expect("a")
            .vault_dir()
            .join(".stratomicon")
            .join("sync");
        assert!(sync_dir.join("baseline.json").is_file());
        assert!(sync_dir.join("blobs").is_dir());

        let status = simulator
            .device("vault-a")
            .expect("a")
            .get_sync_status()
            .expect("sync status");
        assert_eq!(status.baseline_entry_count, 1);
        assert_eq!(status.unresolved_conflict_count, 0);

        let core_a = simulator.device_mut("vault-a").expect("a").core_mut();
        let files = core_a.list_vault_files().expect("list files");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].relative_path, "Note.nom");
        assert_eq!(
            core_a.list_folders().expect("list folders"),
            Vec::<String>::new()
        );

        // Forced SQLite rebuild must ignore .stratomicon/sync/ and leave baseline intact!
        let _ = core_a.rebuild_index().expect("rebuild index");
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("a")
                .list_entities()
                .expect("entities")
                .len(),
            1
        );
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("a")
                .get_sync_status()
                .expect("status after rebuild")
                .baseline_entry_count,
            1
        );

        // Fresh CoreApi reopening the same vault reads the persisted baseline cleanly.
        let vault_path = simulator
            .device("vault-a")
            .expect("a")
            .vault_dir()
            .to_string_lossy()
            .into_owned();
        let mut reopened = CoreApi::new(RuntimeMode::LocalVault);
        let _ = reopened
            .open_vault(&vault_path, false)
            .expect("reopen vault");
        let reopened_status = reopened.get_sync_status().expect("reopened sync status");
        assert_eq!(reopened_status.baseline_entry_count, 1);
    }
}
