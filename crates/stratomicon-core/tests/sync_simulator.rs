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
    use std::collections::{BTreeMap, BTreeSet};
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process;
    use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use stratomicon_core::{
        AcknowledgedMeta, AppendBlockRequest, ArgumentToken, BlockMember, BlockNode,
        BlockUpdatePatch, CleanupMode, ConflictKind, CoreApi, CoreError, CoreEvent,
        CreateEntityRequest, DeletionResolution, DeviceConfig, FieldNode, HistoryListRequest,
        HistoryOrigin, IndexHealthStatus, JsonValue, MutationSource, NewBlockInput,
        NomBaseErrorCode, NomSyncHandler, NomUtcTimestamp, PutCondition, ReadFailureMode,
        ReconcileInput, ReconcileResult, RemoteError, RemoteEtag, RemoteObject, RemoteObjectMeta,
        RemoteOperationKind, RemoteOperationRecord, ResolveSyncConflictRequest, RuntimeMode,
        SimulatedRemote, SimulatorError, SyncConflictBuilder, SyncConflictReport,
        SyncConflictResolutionStrategy, SyncCoreAccess, SyncEngine, SyncEngineConfig, SyncError,
        SyncHandler, SyncRemote, SyncSimulator, WasmEngine, WriteFailureMode,
        LOCAL_SETTINGS_FILE_NAME, MAX_PUBLISH_RETRIES,
    };
    use stratomicon_library::nom_base::parse_nom_base_str;
    use stratomicon_library::sha256_hex;
    use stratomicon_plugin::{
        PluginError, SyncDecision, SyncHookContext, WasmFileInput, WasmModuleCacheKey,
        WasmPluginInfo, WasmSandboxLimits,
    };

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

    fn body_update_patch(body: &str) -> BlockUpdatePatch {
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
            .add_device(
                DeviceConfig::new("vault-a")
                    .with_core_plugins_dir(&plugins_dir)
                    .with_excluded_core_plugins(NON_DOC_CORE_PLUGINS),
            )
            .expect("add vault-a");
        simulator
            .add_device(
                DeviceConfig::new("vault-b")
                    .with_core_plugins_dir(&plugins_dir)
                    .with_excluded_core_plugins(NON_DOC_CORE_PLUGINS),
            )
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
                    .with_excluded_core_plugins(NON_DOC_CORE_PLUGINS)
                    .with_sync_config(strict_cfg),
            )
            .expect("add strict A");
        strict_sim
            .add_device(
                DeviceConfig::new("vault-b")
                    .with_core_plugins_dir(&plugins_dir)
                    .with_excluded_core_plugins(NON_DOC_CORE_PLUGINS)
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
                    .with_core_plugins_dir(&plugins_dir)
                    .with_excluded_core_plugins(NON_DOC_CORE_PLUGINS),
            )
            .expect("add vault-a");
        simulator
            .add_device(
                DeviceConfig::new("vault-b")
                    .with_clock_skew(-7_200)
                    .with_core_plugins_dir(&plugins_dir)
                    .with_excluded_core_plugins(NON_DOC_CORE_PLUGINS),
            )
            .expect("add vault-b (-2h skew)");
        simulator
            .add_device(
                DeviceConfig::new("vault-c")
                    .with_clock_skew(7_200)
                    .with_core_plugins_dir(&plugins_dir)
                    .with_excluded_core_plugins(NON_DOC_CORE_PLUGINS),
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

        fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
            self.inner.head_object(path)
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
                    attributes: BTreeMap::new(),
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
                    attributes: BTreeMap::new(),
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

    /// Scenario 10: Different plugin sets across Vault A (with optional `diagram-opt`) and Vault B
    /// (without `diagram-opt`) preserve unknown blocks losslessly through pull, sibling edits, AND
    /// concurrent 3-way merges (`NOM-SYNC-017` graceful degradation).
    #[test]
    fn scenario_10_plugin_version_differences_preserve_unknown_blocks_through_merge() {
        let temp = TempSimDir::new("s10");
        let mut simulator =
            SyncSimulator::new(temp.path(), utc("2026-06-01T10:00:00Z")).expect("create simulator");
        let plugins_dir = temp.path().join("core-plugins");
        let app_docs_src = repo_core_plugins_dir().join("app-docs");
        let app_docs_dst = plugins_dir.join("app-docs");
        fs::create_dir_all(app_docs_dst.join("rulesets")).expect("create app-docs rulesets dir");
        fs::create_dir_all(app_docs_dst.join("ui")).expect("create app-docs ui dir");
        fs::copy(
            app_docs_src.join("plugin.nom"),
            app_docs_dst.join("plugin.nom"),
        )
        .expect("copy app-docs plugin.nom");
        fs::copy(
            app_docs_src.join("rulesets").join("document.nom"),
            app_docs_dst.join("rulesets").join("document.nom"),
        )
        .expect("copy app-docs document.nom");
        fs::write(app_docs_dst.join("ui").join("app-docs.js"), "export {};\n")
            .expect("write app-docs stub ui");
        fs::write(app_docs_dst.join("ui").join("app-docs.css"), "")
            .expect("write app-docs stub css");
        let seeds_src = app_docs_src.join("assets").join("starter");
        let seeds_dst = app_docs_dst.join("assets").join("starter");
        let mut copy_stack = vec![(seeds_src, seeds_dst)];
        while let Some((src_dir, dst_dir)) = copy_stack.pop() {
            fs::create_dir_all(&dst_dir).expect("create app-docs starter dir");
            for entry in fs::read_dir(&src_dir).expect("read starter seeds") {
                let entry = entry.expect("starter seed entry");
                let file_type = entry.file_type().expect("file type");
                let next_dst = dst_dir.join(entry.file_name());
                if file_type.is_dir() {
                    copy_stack.push((entry.path(), next_dst));
                } else if file_type.is_file() {
                    fs::copy(entry.path(), next_dst).expect("copy starter seed");
                }
            }
        }
        let diagram_plugin_dir = plugins_dir.join("diagram-opt");
        fs::create_dir_all(diagram_plugin_dir.join("rulesets"))
            .expect("create diagram-opt rulesets dir");
        fs::write(
            diagram_plugin_dir.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 7dIaGrAm10 2026-12-09T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id diagram-opt\n",
                "    name \"Optional diagrams\"\n",
                "    version 0.1.0\n",
                "    origin core\n",
                "    ruleset_file rs-diagram 2026-12-09T00:00:00Z {\n",
                "        path \"rulesets/diagram.nom\"\n",
                "    }\n",
                "}\n",
            ),
        )
        .expect("write diagram-opt manifest");
        fs::write(
            diagram_plugin_dir.join("rulesets").join("diagram.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "ruleset 7dIaGrAmR2 2026-12-09T00:00:00Z {\n",
                "    ruleset_spec 0.5.0\n",
                "    version 0.1.0\n",
                "    namespace core\n",
                "    block_rule blk-diagram-card 2026-12-09T00:00:00Z {\n",
                "        directive diagram_card\n",
                "        applies_to *\n",
                "        sub_blocks closed\n",
                "        unknown_fields preserve\n",
                "        field body {\n",
                "            name body\n",
                "            cardinality 1 1\n",
                "            arg 1 {\n",
                "                type string\n",
                "            }\n",
                "        }\n",
                "        field caption {\n",
                "            name caption\n",
                "            cardinality 0 1\n",
                "            arg 1 {\n",
                "                type string\n",
                "                length 0 256\n",
                "            }\n",
                "        }\n",
                "    }\n",
                "}\n",
            ),
        )
        .expect("write diagram-opt ruleset");

        simulator
            .add_device(DeviceConfig::new("vault-a").with_core_plugins_dir(&plugins_dir))
            .expect("add vault-a with diagram-opt");
        simulator
            .add_device(
                DeviceConfig::new("vault-b")
                    .with_core_plugins_dir(&plugins_dir)
                    .with_excluded_core_plugins(["diagram-opt"]),
            )
            .expect("add vault-b without diagram-opt");

        let diagram_block = BlockNode {
            attributes: std::collections::BTreeMap::new(),
            children: vec![
                BlockMember::Field(quoted_field("body", "flowchart TD\n    A --> B")),
                BlockMember::Field(quoted_field("caption", "Sync pipeline")),
            ],
            directive: "diagram_card".to_owned(),
            id: "diag1".to_owned(),
            modified: Some(utc("2026-06-01T10:00:00Z")),
            span: None,
        };
        let future_plugin_block = BlockNode {
            attributes: std::collections::BTreeMap::new(),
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
                    diagram_block,
                    future_plugin_block,
                ],
            ))
            .expect("create entity with diagram and future blocks on A");
        let entity_id = created.file.entity.id.clone();

        let _ = simulator.sync_device("vault-a").expect("push from A");
        let pull_b = simulator.sync_device("vault-b").expect("pull onto B");
        assert_eq!(pull_b.pulled, vec!["DiagramNote.nom"]);
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // Concurrent 3-way merge: Vault A updates `diagram_card` while Vault B (lacking diagram-opt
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
            .expect("update diagram block on A");
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(
                &entity_id,
                "intro",
                body_update_patch("Edited on B without diagram plugin"),
            )
            .expect("edit intro on B without stripping unknown blocks");

        let _ = simulator
            .sync_device("vault-a")
            .expect("push A diagram edit");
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
            Some("Edited on B without diagram plugin")
        );
        assert_eq!(final_a.file.entity.blocks[1].directive, "diagram_card");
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
    plugin_spec 0.5.0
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
                DeviceConfig::new("vault-a")
                    .with_core_plugins_dir(&plugins_dir)
                    .with_excluded_core_plugins(NON_DOC_CORE_PLUGINS),
                Arc::clone(&wasm_engine),
            )
            .expect("add vault-a");
        simulator
            .add_device_with_wasm_engine(
                DeviceConfig::new("vault-b")
                    .with_core_plugins_dir(&plugins_dir)
                    .with_excluded_core_plugins(NON_DOC_CORE_PLUGINS),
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

        fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
            self.inner.head_object(path)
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

    /// Verifies device-local `<app_local_data_dir>/vaults/<vault_id>/sync/` (`baseline.json`,
    /// `blobs/`, `conflicts.json`) is stored outside `<vault_root>/.stratomicon/` and remains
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
            .vault_state_dir()
            .join("sync");
        assert!(sync_dir.join("baseline.json").is_file());
        assert!(sync_dir.join("blobs").is_dir());
        assert!(
            !simulator
                .device("vault-a")
                .expect("a")
                .vault_dir()
                .join(".stratomicon")
                .join("sync")
                .exists(),
            "device-local sync state must not be stored inside <vault_root>/.stratomicon/sync/"
        );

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

        // Fresh CoreApi configured with the same device app_data dir reopening the vault reads the
        // persisted baseline cleanly from <app_local_data_dir>/vaults/<vault_id>/sync/.
        let device_a = simulator.device("vault-a").expect("a");
        let vault_path = device_a.vault_dir().to_string_lossy().into_owned();
        let settings_path = device_a.app_data_dir().join(LOCAL_SETTINGS_FILE_NAME);
        let mut reopened = CoreApi::new(RuntimeMode::LocalVault);
        let _ = reopened
            .configure_settings_path(&settings_path)
            .expect("configure device settings path");
        let _ = reopened
            .open_vault(&vault_path, false)
            .expect("reopen vault");
        let reopened_status = reopened.get_sync_status().expect("reopened sync status");
        assert_eq!(reopened_status.baseline_entry_count, 1);
    }

    fn pick_ordered_binary_pair() -> (Vec<u8>, Vec<u8>) {
        let first = b"binary-payload-alpha-120".to_vec();
        let second = b"binary-payload-beta-120".to_vec();
        if sha256_hex(&second) > sha256_hex(&first) {
            (first, second)
        } else {
            (second, first)
        }
    }

    /// Regression for #120 (part 1): `run_cycle_steps` must re-check `handled_paths` inside its
    /// loop so a `keep_both` binary conflict copy already present on remote is never deleted in
    /// the same cycle.
    #[test]
    fn keep_both_conflict_copy_already_on_remote_is_not_deleted_in_same_cycle() {
        let (_temp, mut simulator) =
            two_device_simulator("r120-copy-delete", "2026-06-01T10:00:00Z");
        let (loser_bytes, winner_bytes) = pick_ordered_binary_pair();
        assert!(sha256_hex(&winner_bytes) > sha256_hex(&loser_bytes));
        let loser_hash8 = &sha256_hex(&loser_bytes)[..8];
        let copy_path = format!("data.conflict-{loser_hash8}.bin");
        assert!("data.bin" < copy_path.as_str());

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("data.bin", b"v0")
            .expect("seed v0");
        let _ = simulator.sync_device("vault-a").expect("push v0");
        let _ = simulator.sync_device("vault-b").expect("pull v0");

        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .write_raw_vault_file_and_reconcile("data.bin", &winner_bytes)
            .expect("write winner on B");
        let _ = simulator.sync_device("vault-b").expect("push winner");
        // Seed remote with the deterministic conflict copy (e.g., created by another peer).
        let _ = simulator
            .remote()
            .put_object(&copy_path, &loser_bytes, PutCondition::IfNoneMatch)
            .expect("seed remote conflict copy");

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("data.bin", &loser_bytes)
            .expect("write loser on A");

        let sync_a = simulator.sync_device("vault-a").expect("sync A");
        assert!(
            !sync_a.deleted_remote.contains(&copy_path),
            "conflict copy must NOT be deleted from remote in the same cycle: {sync_a:?}"
        );
        let remote_copy = simulator
            .remote()
            .get_object(&copy_path)
            .expect("get remote copy");
        assert_eq!(
            remote_copy.as_ref().map(|obj| obj.bytes.as_slice()),
            Some(loser_bytes.as_slice()),
            "remote conflict copy must remain intact with loser bytes"
        );
        let _ = simulator.sync_device("vault-b").expect("sync B pulls copy");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
        assert_eq!(
            simulator
                .device("vault-b")
                .expect("b")
                .read_vault_file_bytes(&copy_path)
                .expect("read copy on B"),
            loser_bytes
        );
    }

    /// Regression for #120 (part 2): `persist_and_publish_extra_file` must not overwrite or corrupt
    /// baseline when an unrelated file already occupies `extra.relative_path` on local or remote.
    #[test]
    fn keep_both_conflict_copy_path_collision_preserves_unrelated_file_and_extra_bytes() {
        let (_temp, mut simulator) =
            two_device_simulator("r120-copy-collision", "2026-06-01T10:00:00Z");
        let (loser_bytes, winner_bytes) = pick_ordered_binary_pair();
        let loser_hash8 = &sha256_hex(&loser_bytes)[..8];
        let colliding_path = format!("data.conflict-{loser_hash8}.bin");
        let unrelated_bytes = b"UNRELATED-USER-FILE-CONTENT-DO-NOT-CLOBBER".to_vec();

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("data.bin", b"v0")
            .expect("seed v0");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile(&colliding_path, &unrelated_bytes)
            .expect("seed unrelated file at colliding path");
        let _ = simulator.sync_device("vault-a").expect("push initial");
        let _ = simulator.sync_device("vault-b").expect("pull initial");

        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .write_raw_vault_file_and_reconcile("data.bin", &winner_bytes)
            .expect("edit B");
        let _ = simulator.sync_device("vault-b").expect("push B");

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("data.bin", &loser_bytes)
            .expect("edit A");
        let _ = simulator.sync_device("vault-a").expect("reconcile A");
        let _ = simulator.sync_device("vault-b").expect("converge B");
        let _ = simulator.sync_device("vault-a").expect("stabilize A");

        assert_vaults_converged(&simulator, "vault-a", "vault-b");
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("a")
                .read_vault_file_bytes(&colliding_path)
                .expect("unrelated file preserved locally"),
            unrelated_bytes,
            "pre-existing unrelated file must remain untouched"
        );
        assert_eq!(
            simulator
                .remote()
                .get_object(&colliding_path)
                .expect("remote colliding path")
                .expect("exists remotely")
                .bytes,
            unrelated_bytes,
            "pre-existing unrelated file must remain untouched remotely"
        );
        let files_a = simulator
            .device("vault-a")
            .expect("a")
            .core()
            .list_vault_files()
            .expect("list vault files");
        let preserved_loser = files_a.iter().any(|entry| {
            entry.relative_path != "data.bin"
                && entry.relative_path != colliding_path
                && simulator
                    .device("vault-a")
                    .expect("a")
                    .read_vault_file_bytes(&entry.relative_path)
                    .ok()
                    .as_deref()
                    == Some(loser_bytes.as_slice())
        });
        assert!(
            preserved_loser,
            "secondary conflict bytes must be preserved at a collision-free path; files={files_a:?}"
        );
    }

    /// Regression for #121: `handle_remote_move` must enforce Layer B prior-ETag and Layer C
    /// timestamp rollback checks on stateless remotes (`sync_generation() == Ok(None)`).
    #[test]
    fn stateless_remote_move_enforces_layer_b_prior_etag_and_layer_c_timestamp_rollback() {
        let (_temp, mut simulator) =
            two_device_simulator("r121-move-rollback", "2026-06-01T10:00:00Z");
        let created = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "old.nom",
                vec![text_block("b1", "Backup v1", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create old.nom");
        let entity_id = created.file.entity.id.clone();

        let _ = simulator.sync_device("vault-a").expect("push v1");
        let _ = simulator.sync_device("vault-b").expect("pull v1");
        let backup_v1 = simulator.capture_remote_snapshot().expect("snapshot v1");

        let _ = simulator.advance_all_clocks(Duration::from_hours(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .move_entity(&entity_id, "new.nom")
            .expect("move old -> new");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .update_block(&entity_id, "b1", body_update_patch("Newer v2"))
            .expect("update to v2");
        let _ = simulator.sync_device("vault-a").expect("push v2");
        let _ = simulator.sync_device("vault-b").expect("pull v2");

        // Vault B also edits new.nom locally before backup restore (tests the merged branch too).
        let _ = simulator.advance_all_clocks(Duration::from_mins(5));
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .update_block(&entity_id, "b1", body_update_patch("Even newer v3"))
            .expect("edit v3 on B");

        simulator
            .restore_remote_snapshot(&backup_v1)
            .expect("restore backup_v1");

        let blind_a = GenerationBlindRemote(simulator.remote().device_client("vault-a"));
        let sync_a = SyncEngine::new()
            .sync_once(
                simulator.device_mut("vault-a").expect("a").core_mut(),
                &blind_a,
            )
            .expect("sync A with generation-blind remote");
        assert!(
            sync_a
                .conflicts
                .iter()
                .any(|report| report.kind == ConflictKind::SyncGenerationRollback),
            "expected SyncGenerationRollback on vault-a, got {sync_a:?}"
        );
        assert!(
            sync_a.moved_local.is_empty(),
            "rollback must not move vault-a back to old.nom: {sync_a:?}"
        );
        let entity_a = simulator
            .device("vault-a")
            .expect("a")
            .get_entity(&entity_id)
            .expect("entity intact on A");
        assert_eq!(entity_a.relative_path, "new.nom");
        assert_eq!(
            block_body_text(&entity_a.file.entity.blocks[0]),
            Some("Newer v2")
        );
        assert!(!simulator
            .device("vault-a")
            .expect("a")
            .vault_dir()
            .join("old.nom")
            .exists());

        let blind_b = GenerationBlindRemote(simulator.remote().device_client("vault-b"));
        let sync_b = SyncEngine::new()
            .sync_once(
                simulator.device_mut("vault-b").expect("b").core_mut(),
                &blind_b,
            )
            .expect("sync B with generation-blind remote");
        assert!(
            sync_b
                .conflicts
                .iter()
                .any(|report| report.kind == ConflictKind::SyncGenerationRollback),
            "expected SyncGenerationRollback on vault-b, got {sync_b:?}"
        );
        assert!(
            sync_b.moved_local.is_empty(),
            "rollback must not move vault-b back to old.nom: {sync_b:?}"
        );
        let entity_b = simulator
            .device("vault-b")
            .expect("b")
            .get_entity(&entity_id)
            .expect("entity intact on B");
        assert_eq!(entity_b.relative_path, "new.nom");
        assert_eq!(
            block_body_text(&entity_b.file.entity.blocks[0]),
            Some("Even newer v3")
        );
    }

    /// Regression for #122: when `rollback_detected` is `true`, `sync_single_path` must not
    /// resurrect previously deleted files from backup and must not execute remote PUT/DELETE writes.
    #[test]
    fn rollback_detected_cycle_does_not_resurrect_deleted_files_or_write_to_rolled_back_remote() {
        let (_temp, mut simulator) =
            two_device_simulator("r122-no-resurrect", "2026-06-01T10:00:00Z");
        let keep = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "keep.nom",
                vec![text_block("k1", "Keep v1", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create keep.nom");
        let deleted_later = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "deleted_later.nom",
                vec![text_block("d1", "Delete me", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create deleted_later.nom");
        let _ = simulator.sync_device("vault-a").expect("push v1");
        let backup_v1 = simulator.capture_remote_snapshot().expect("snapshot v1");

        let _ = simulator.advance_all_clocks(Duration::from_hours(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .update_block(&keep.file.entity.id, "k1", body_update_patch("Keep v2"))
            .expect("update keep");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .delete_entity(&deleted_later.file.entity.id)
            .expect("delete deleted_later");
        let _ = simulator.sync_device("vault-a").expect("push v2 + delete");

        // Also create a brand-new local file that must not be written to the rolled-back remote.
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "brand_new_local.nom",
                vec![text_block("n1", "New local", utc("2026-06-01T11:00:00Z"))],
            ))
            .expect("create brand_new_local");

        simulator
            .restore_remote_snapshot(&backup_v1)
            .expect("restore backup_v1");

        let ops_before = simulator
            .remote()
            .operation_log()
            .expect("ops before")
            .len();
        let sync_a = simulator.sync_device("vault-a").expect("sync rollback");
        let ops_after = simulator.remote().operation_log().expect("ops after");
        let remote_writes: Vec<&RemoteOperationRecord> = ops_after
            .get(ops_before..)
            .unwrap_or_default()
            .iter()
            .filter(|op| {
                matches!(
                    op.kind,
                    RemoteOperationKind::Put | RemoteOperationKind::Delete
                )
            })
            .collect();

        assert!(
            !sync_a.pulled.contains(&"deleted_later.nom".to_owned()),
            "deleted_later.nom must not be resurrected on rollback: {sync_a:?}"
        );
        assert!(
            !simulator
                .device("vault-a")
                .expect("a")
                .vault_dir()
                .join("deleted_later.nom")
                .exists(),
            "deleted_later.nom must not exist on local disk after rollback"
        );
        assert!(
            sync_a.conflicts.iter().any(|report| {
                report.kind == ConflictKind::SyncGenerationRollback
                    && report.relative_path == "deleted_later.nom"
                    && report.local_revision.is_none()
                    && report.remote_revision.is_some()
            }),
            "expected SyncGenerationRollback conflict for deleted_later.nom: {:?}",
            sync_a.conflicts
        );
        assert!(
            remote_writes.is_empty(),
            "no remote PUT/DELETE mutations may execute against a rolled-back server: {remote_writes:?}"
        );
        assert!(
            simulator
                .remote()
                .get_object("brand_new_local.nom")
                .expect("check remote")
                .is_none(),
            "brand_new_local.nom must not be pushed during rollback"
        );
    }

    /// Regression for #123: alphabetical path processing must not delete post-backup files before
    /// Layer C timestamp rollback detection runs on a stateless remote with evicted `ETags`.
    #[test]
    fn layer_c_timestamp_rollback_preserves_alphabetically_earlier_post_backup_files() {
        let (_temp, mut simulator) =
            two_device_simulator("r123-layer-c-order", "2026-06-01T10:00:00Z");
        let z_doc = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "z_existing.nom",
                vec![text_block("z1", "Backup v0", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create z_existing");
        let _ = simulator.sync_device("vault-a").expect("push v0");
        let backup_v0 = simulator.capture_remote_snapshot().expect("snapshot v0");

        // Perform 17 updates to evict backup_v0's ETag from MAX_PREVIOUS_REMOTE_ETAGS (16).
        for step in 1..=17 {
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("vault-a")
                .expect("a")
                .update_block(
                    &z_doc.file.entity.id,
                    "z1",
                    body_update_patch(&format!("Revision {step}")),
                )
                .expect("edit z_existing");
            let _ = simulator.sync_device("vault-a").expect("sync revision");
        }

        let post_backup = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "a_post_backup.nom",
                vec![text_block(
                    "a1",
                    "Created after backup",
                    utc("2026-06-01T10:17:00Z"),
                )],
            ))
            .expect("create a_post_backup");
        let _ = simulator.sync_device("vault-a").expect("push post backup");

        simulator
            .restore_remote_snapshot(&backup_v0)
            .expect("restore backup_v0");

        let blind_remote = GenerationBlindRemote(simulator.remote().device_client("vault-a"));
        let sync_a = SyncEngine::new()
            .sync_once(
                simulator.device_mut("vault-a").expect("a").core_mut(),
                &blind_remote,
            )
            .expect("sync with blind remote");
        assert!(
            sync_a.deleted_local.is_empty(),
            "post-backup file a_post_backup.nom must NOT be deleted before Layer C runs: {sync_a:?}"
        );
        assert!(
            simulator
                .device("vault-a")
                .expect("a")
                .get_entity(&post_backup.file.entity.id)
                .is_ok(),
            "a_post_backup.nom must survive on local disk and in SQLite"
        );
        assert!(sync_a.conflicts.iter().any(|report| {
            report.kind == ConflictKind::SyncGenerationRollback
                && report.relative_path == "a_post_backup.nom"
        }));
        assert!(sync_a.conflicts.iter().any(|report| {
            report.kind == ConflictKind::SyncGenerationRollback
                && report.relative_path == "z_existing.nom"
        }));
    }

    /// Regression for #124: spec-compliant `NOM-SYNC-008` tombstone expiry pruning must NOT
    /// trigger false-positive `SyncGenerationRollback`.
    #[test]
    fn nom_sync_008_tombstone_expiry_pruning_does_not_trigger_false_rollback() {
        let temp = TempSimDir::new("r124-tombstone-prune");
        let mut simulator =
            SyncSimulator::new(temp.path(), utc("2026-01-01T00:00:00Z")).expect("sim");
        let plugins_dir = repo_core_plugins_dir();
        for id in ["vault-a", "vault-b"] {
            simulator
                .add_device(
                    DeviceConfig::new(id)
                        .with_core_plugins_dir(&plugins_dir)
                        .with_excluded_core_plugins(NON_DOC_CORE_PLUGINS)
                        .with_tombstone_retention_days(30),
                )
                .expect("add device");
        }

        let doc = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "doc.nom",
                vec![
                    text_block("b1", "Keep", utc("2026-01-01T00:00:00Z")),
                    text_block("b2", "Temp", utc("2026-01-01T00:00:00Z")),
                ],
            ))
            .expect("create doc.nom");
        let other = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "zz_other.nom",
                vec![text_block("o1", "Other v1", utc("2026-01-01T00:00:00Z"))],
            ))
            .expect("create zz_other.nom");
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // At T2: edit b2 (b2.modified = T2, entity.modified stays T1) and immediately delete b2
        // at the same T2 -> entity.modified = T2 while deleted b2 @ T2+1s > T2!
        let _ = simulator.advance_all_clocks_days(1);
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .update_block(&doc.file.entity.id, "b2", body_update_patch("Edited at T2"))
            .expect("edit b2 at T2");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .delete_block(&doc.file.entity.id, "b2")
            .expect("delete b2 at same T2");
        let _ = simulator.sync_device("vault-a").expect("push tombstoned");
        let _ = simulator.sync_device("vault-b").expect("pull tombstoned");

        // Advance 31 days -> save_entity on vault-b triggers NOM-SYNC-008 #3 expiry pruning
        // without advancing entity.modified!
        let _ = simulator.advance_all_clocks_days(31);
        let current_b = simulator
            .device("vault-b")
            .expect("b")
            .get_entity(&doc.file.entity.id)
            .expect("get doc on B");
        assert_eq!(current_b.file.deleted.len(), 1);
        let saved_b = simulator
            .device_mut("vault-b")
            .expect("b")
            .save_entity(&current_b.file)
            .expect("save_entity triggers tombstone pruning");
        assert!(
            saved_b.file.deleted.is_empty(),
            "expired tombstone should be pruned on save"
        );
        assert_eq!(
            saved_b.file.entity.modified, current_b.file.entity.modified,
            "NOM-SYNC-008 #3 pruning must not advance entity.modified"
        );
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .update_block(&other.file.entity.id, "o1", body_update_patch("Other v2"))
            .expect("edit zz_other on B");
        let _ = simulator.sync_device("vault-b").expect("push pruned doc");

        let sync_a = simulator
            .sync_device("vault-a")
            .expect("sync A must pull pruned doc cleanly");
        assert!(
            sync_a.conflicts.is_empty(),
            "tombstone expiry pruning must NOT trigger SyncGenerationRollback: {:?}",
            sync_a.conflicts
        );
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
    }

    /// Regression for #125 (part 1): local move destination collision must record a conflict
    /// instead of returning `Err(PreconditionFailed)` and wedging the vault.
    #[test]
    fn local_move_destination_collision_records_conflict_without_wedging_vault_sync() {
        let (_temp, mut simulator) =
            two_device_simulator("r125-dest-collision", "2026-06-01T10:00:00Z");
        let e1 = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "old.nom",
                vec![text_block("b1", "Entity 1", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create old.nom");
        let _ = simulator.sync_device("vault-a").expect("push old.nom");
        let _ = simulator.sync_device("vault-b").expect("pull old.nom");

        // Offline: A moves old.nom -> target.nom and creates unrelated other.nom;
        // B creates independent target.nom (E2) and syncs.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .move_entity(&e1.file.entity.id, "target.nom")
            .expect("move on A");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "other.nom",
                vec![text_block("o1", "Unrelated", utc("2026-06-01T10:01:00Z"))],
            ))
            .expect("create other.nom on A");

        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .create_entity(&document_create_request(
                "target.nom",
                vec![text_block("b2", "Entity 2", utc("2026-06-01T10:01:00Z"))],
            ))
            .expect("create target.nom on B");
        let _ = simulator.sync_device("vault-b").expect("push E2");

        let sync_a = simulator
            .sync_device("vault-a")
            .expect("destination collision must not abort sync_once");
        assert!(
            sync_a.pushed.contains(&"other.nom".to_owned()),
            "unrelated files must still sync cleanly: {sync_a:?}"
        );
        assert!(
            sync_a.conflicts.iter().any(|report| {
                matches!(
                    report.kind,
                    ConflictKind::PathConflict | ConflictKind::EntityMismatch
                )
            }),
            "destination collision must persist a conflict report: {sync_a:?}"
        );
        // Repeated sync must also remain non-fatal and idempotent.
        let repeat_a = simulator
            .sync_device("vault-a")
            .expect("repeated sync must stay healthy");
        assert!(
            !repeat_a.conflicts.is_empty(),
            "repeated sync must continue reporting destination collision conflict: {repeat_a:?}"
        );
    }

    /// Remote wrapper simulating a concurrent remote edit on `target_delete_path` right before
    /// `delete_object` executes (triggering non-atomic PUT+DELETE `PreconditionFailed`).
    struct RaceOnDeleteRemote<R> {
        concurrent_bytes: Vec<u8>,
        fired: AtomicBool,
        inner: R,
        race_remote: stratomicon_core::SimulatedRemote,
        target_delete_path: String,
    }

    impl<R: SyncRemote> SyncRemote for RaceOnDeleteRemote<R> {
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
            if path == self.target_delete_path && !self.fired.swap(true, Ordering::SeqCst) {
                let _ = self.race_remote.put_object(
                    path,
                    &self.concurrent_bytes,
                    PutCondition::IfMatch(expected_etag.clone()),
                );
            }
            self.inner.delete_object(path, expected_etag)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    /// Remote wrapper simulating a network drop on the first `delete_object` for
    /// `target_delete_path` after `put_object` already succeeded.
    struct DropFirstDeleteRemote<R> {
        fired: AtomicBool,
        inner: R,
        target_delete_path: String,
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

        fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
            if path == self.target_delete_path && !self.fired.swap(true, Ordering::SeqCst) {
                return Err(RemoteError::Unavailable {
                    message: "simulated network drop after PUT".to_owned(),
                });
            }
            self.inner.delete_object(path, expected_etag)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    /// Regression for #125 (part 2): `handle_local_move` must recover cleanly from non-atomic
    /// PUT+DELETE races (`PreconditionFailed` or interrupted delete) without leaving duplicates.
    #[test]
    fn local_move_recovers_from_non_atomic_put_delete_precondition_failure() {
        let (_temp, mut simulator) =
            two_device_simulator("r125-put-del-race", "2026-06-01T10:00:00Z");
        let created = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "old.nom",
                vec![
                    text_block("b1", "Base 1", utc("2026-06-01T10:00:00Z")),
                    text_block("b2", "Base 2", utc("2026-06-01T10:00:00Z")),
                ],
            ))
            .expect("create old.nom");
        let entity_id = created.file.entity.id.clone();
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .move_entity(&entity_id, "moved.nom")
            .expect("move on A");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .update_block(&entity_id, "b1", body_update_patch("Local A edit"))
            .expect("edit b1 on A");

        // Prepare a concurrent remote edit to b2 on vault-b (not yet pushed).
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .update_block(&entity_id, "b2", body_update_patch("Concurrent B edit"))
            .expect("edit b2 on B");
        let concurrent_bytes = simulator
            .device("vault-b")
            .expect("b")
            .read_vault_file_bytes("old.nom")
            .expect("read B bytes");

        let racing_remote = RaceOnDeleteRemote {
            concurrent_bytes,
            fired: AtomicBool::new(false),
            inner: simulator.remote().device_client("vault-a"),
            race_remote: simulator.remote().clone(),
            target_delete_path: "old.nom".to_owned(),
        };
        let sync_a = SyncEngine::new()
            .sync_once(
                simulator.device_mut("vault-a").expect("a").core_mut(),
                &racing_remote,
            )
            .expect("PUT+DELETE race must recover cleanly");
        assert!(
            sync_a.conflicts.is_empty(),
            "PUT+DELETE retry recovery must finish with zero conflicts: {sync_a:?}"
        );
        assert!(
            simulator
                .remote()
                .get_object("old.nom")
                .expect("check old.nom")
                .is_none(),
            "old.nom must be removed from remote after retry recovery"
        );
        assert!(simulator
            .remote()
            .get_object("moved.nom")
            .expect("check moved.nom")
            .is_some());

        let _ = simulator.sync_device("vault-b").expect("sync B");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
        let final_doc = simulator
            .device("vault-a")
            .expect("a")
            .get_entity(&entity_id)
            .expect("final entity");
        assert_eq!(final_doc.relative_path, "moved.nom");
        assert_eq!(
            block_body_text(find_block(&final_doc.file.entity.blocks, "b1").expect("b1")),
            Some("Local A edit")
        );
        assert_eq!(
            block_body_text(find_block(&final_doc.file.entity.blocks, "b2").expect("b2")),
            Some("Concurrent B edit")
        );

        // Also verify recovery when a network drop interrupts DELETE after PUT already succeeded,
        // leaving duplicate remote objects at old and new paths across cycles.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .move_entity(&entity_id, "final_moved.nom")
            .expect("move moved.nom -> final_moved.nom");
        let drop_remote = DropFirstDeleteRemote {
            fired: AtomicBool::new(false),
            inner: simulator.remote().device_client("vault-a"),
            target_delete_path: "moved.nom".to_owned(),
        };
        let dropped = SyncEngine::new().sync_once(
            simulator.device_mut("vault-a").expect("a").core_mut(),
            &drop_remote,
        );
        assert!(
            dropped.is_err(),
            "injected network drop on delete_object must abort first cycle"
        );
        assert!(simulator
            .remote()
            .get_object("moved.nom")
            .expect("old path still on remote")
            .is_some());
        assert!(simulator
            .remote()
            .get_object("final_moved.nom")
            .expect("new path already put on remote")
            .is_some());
        let recovered = simulator
            .sync_device("vault-a")
            .expect("next sync must recover interrupted 2-step move instead of wedging");
        assert!(
            recovered.conflicts.is_empty(),
            "interrupted 2-step move recovery must have 0 conflicts: {recovered:?}"
        );
        assert!(simulator
            .remote()
            .get_object("moved.nom")
            .expect("old path deleted after recovery")
            .is_none());
        let _ = simulator.sync_device("vault-b").expect("sync B");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
    }

    /// Regression for #127: `handle_remote_move` must record a conflict when `remote_dest` is
    /// already occupied locally instead of reporting `deferred_local_occ` or mutating remote.
    #[test]
    fn remote_move_target_path_exists_records_conflict_without_mutating_remote() {
        let (_temp, mut simulator) =
            two_device_simulator("r127-target-exists", "2026-06-01T10:00:00Z");
        let e1 = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "old.nom",
                vec![text_block("b1", "Entity 1", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create old.nom");
        let _ = simulator.sync_device("vault-a").expect("push old.nom");
        let _ = simulator.sync_device("vault-b").expect("pull old.nom");

        // Vault B moves old.nom -> new.nom and syncs.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&e1.file.entity.id, "new.nom")
            .expect("move on B");
        let _ = simulator.sync_device("vault-b").expect("push move B");

        // Vault A creates an independent local file at new.nom (E2) and also edits old.nom.
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "new.nom",
                vec![text_block("b2", "Entity 2", utc("2026-06-01T10:01:00Z"))],
            ))
            .expect("create independent new.nom on A");

        let remote_before = simulator
            .remote()
            .get_object("new.nom")
            .expect("get remote new.nom")
            .expect("remote new.nom exists");

        // Case A: old.nom unchanged on A.
        let sync_a_unchanged = simulator
            .sync_device("vault-a")
            .expect("sync A with target collision");
        assert!(
            sync_a_unchanged.deferred_local_occ.is_empty(),
            "deterministic TargetPathExists must NOT be deferred_local_occ: {sync_a_unchanged:?}"
        );
        assert!(
            sync_a_unchanged.conflicts.iter().any(|report| {
                matches!(
                    report.kind,
                    ConflictKind::PathConflict | ConflictKind::EntityMismatch
                )
            }),
            "expected PathConflict/EntityMismatch on target collision: {sync_a_unchanged:?}"
        );

        // Case B: old.nom also edited locally on A -> must still record conflict WITHOUT mutating remote!
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .update_block(&e1.file.entity.id, "b1", body_update_patch("Edited on A"))
            .expect("edit old.nom on A");
        let sync_a_edited = simulator
            .sync_device("vault-a")
            .expect("sync A edited with target collision");
        assert!(
            sync_a_edited.deferred_local_occ.is_empty(),
            "edited remote move collision must not report deferred_local_occ: {sync_a_edited:?}"
        );
        assert!(
            !sync_a_edited.conflicts.is_empty(),
            "edited remote move collision must persist conflict: {sync_a_edited:?}"
        );
        let remote_after = simulator
            .remote()
            .get_object("new.nom")
            .expect("get remote new.nom after")
            .expect("remote new.nom still exists");
        assert_eq!(
            remote_after.meta.etag, remote_before.meta.etag,
            "remote new.nom must NOT be mutated when local target path is occupied"
        );
        assert_eq!(remote_after.bytes, remote_before.bytes);
    }

    /// Regression for #128: single-device path reuse (delete + move), chain renames, and swaps
    /// must converge cleanly on untouched peers with zero entity loss and zero false conflicts.
    #[test]
    fn entity_move_graph_converges_path_reuse_chain_renames_and_swaps() {
        // Subtest 1: Delete b.nom (E2) + Move a.nom (E1) -> b.nom.
        {
            let (_temp, mut simulator) =
                two_device_simulator("r128-path-reuse", "2026-06-01T10:00:00Z");
            let e1 = simulator
                .device_mut("vault-a")
                .expect("a")
                .create_entity(&document_create_request(
                    "a.nom",
                    vec![text_block("a1", "Entity 1", utc("2026-06-01T10:00:00Z"))],
                ))
                .expect("create a.nom");
            let e2 = simulator
                .device_mut("vault-a")
                .expect("a")
                .create_entity(&document_create_request(
                    "b.nom",
                    vec![text_block("b1", "Entity 2", utc("2026-06-01T10:00:00Z"))],
                ))
                .expect("create b.nom");
            let _ = simulator.sync_device("vault-a").expect("push init");
            let _ = simulator.sync_device("vault-b").expect("pull init");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("vault-a")
                .expect("a")
                .delete_entity(&e2.file.entity.id)
                .expect("delete b.nom on A");
            let _ = simulator
                .device_mut("vault-a")
                .expect("a")
                .move_entity(&e1.file.entity.id, "b.nom")
                .expect("move a.nom -> b.nom on A");

            let sync_a = simulator.sync_device("vault-a").expect("sync A reuse");
            assert!(sync_a.conflicts.is_empty(), "A conflicts: {sync_a:?}");
            let sync_b = simulator
                .sync_device("vault-b")
                .expect("sync untouched B reuse");
            assert!(sync_b.conflicts.is_empty(), "B conflicts: {sync_b:?}");
            assert_vaults_converged(&simulator, "vault-a", "vault-b");
            let b_e1 = simulator
                .device("vault-b")
                .expect("b")
                .get_entity(&e1.file.entity.id)
                .expect("E1 must survive on untouched B");
            assert_eq!(b_e1.relative_path, "b.nom");
            assert!(simulator
                .device("vault-b")
                .expect("b")
                .get_entity(&e2.file.entity.id)
                .is_err());
        }

        // Subtest 2: Chain rename b.nom (E2) -> c.nom, then a.nom (E1) -> b.nom.
        {
            let (_temp, mut simulator) =
                two_device_simulator("r128-chain-rename", "2026-06-01T10:00:00Z");
            let e1 = simulator
                .device_mut("vault-a")
                .expect("a")
                .create_entity(&document_create_request(
                    "a.nom",
                    vec![text_block("a1", "Entity 1", utc("2026-06-01T10:00:00Z"))],
                ))
                .expect("create a.nom");
            let e2 = simulator
                .device_mut("vault-a")
                .expect("a")
                .create_entity(&document_create_request(
                    "b.nom",
                    vec![text_block("b1", "Entity 2", utc("2026-06-01T10:00:00Z"))],
                ))
                .expect("create b.nom");
            let _ = simulator.sync_device("vault-a").expect("push init");
            let _ = simulator.sync_device("vault-b").expect("pull init");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("vault-a")
                .expect("a")
                .move_entity(&e2.file.entity.id, "c.nom")
                .expect("move b -> c");
            let _ = simulator
                .device_mut("vault-a")
                .expect("a")
                .move_entity(&e1.file.entity.id, "b.nom")
                .expect("move a -> b");

            let sync_a = simulator.sync_device("vault-a").expect("sync A chain");
            assert!(sync_a.conflicts.is_empty(), "A conflicts: {sync_a:?}");
            let sync_b = simulator
                .sync_device("vault-b")
                .expect("sync untouched B chain");
            assert!(sync_b.conflicts.is_empty(), "B conflicts: {sync_b:?}");
            assert_vaults_converged(&simulator, "vault-a", "vault-b");
            assert_eq!(
                simulator
                    .device("vault-b")
                    .expect("b")
                    .get_entity(&e1.file.entity.id)
                    .expect("E1 on B")
                    .relative_path,
                "b.nom"
            );
            assert_eq!(
                simulator
                    .device("vault-b")
                    .expect("b")
                    .get_entity(&e2.file.entity.id)
                    .expect("E2 on B")
                    .relative_path,
                "c.nom"
            );
        }

        // Subtest 3: Swap a.nom (E1) <-> b.nom (E2).
        {
            let (_temp, mut simulator) = two_device_simulator("r128-swap", "2026-06-01T10:00:00Z");
            let e1 = simulator
                .device_mut("vault-a")
                .expect("a")
                .create_entity(&document_create_request(
                    "a.nom",
                    vec![text_block("a1", "Entity 1", utc("2026-06-01T10:00:00Z"))],
                ))
                .expect("create a.nom");
            let e2 = simulator
                .device_mut("vault-a")
                .expect("a")
                .create_entity(&document_create_request(
                    "b.nom",
                    vec![text_block("b1", "Entity 2", utc("2026-06-01T10:00:00Z"))],
                ))
                .expect("create b.nom");
            let _ = simulator.sync_device("vault-a").expect("push init");
            let _ = simulator.sync_device("vault-b").expect("pull init");

            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            let _ = simulator
                .device_mut("vault-a")
                .expect("a")
                .move_entity(&e1.file.entity.id, "swap_tmp.nom")
                .expect("move a -> tmp");
            let _ = simulator
                .device_mut("vault-a")
                .expect("a")
                .move_entity(&e2.file.entity.id, "a.nom")
                .expect("move b -> a");
            let _ = simulator
                .device_mut("vault-a")
                .expect("a")
                .move_entity(&e1.file.entity.id, "b.nom")
                .expect("move tmp -> b");

            let sync_a = simulator.sync_device("vault-a").expect("sync A swap");
            assert!(sync_a.conflicts.is_empty(), "A conflicts: {sync_a:?}");
            let sync_b = simulator
                .sync_device("vault-b")
                .expect("sync untouched B swap");
            assert!(sync_b.conflicts.is_empty(), "B conflicts: {sync_b:?}");
            assert_vaults_converged(&simulator, "vault-a", "vault-b");
            assert_eq!(
                simulator
                    .device("vault-b")
                    .expect("b")
                    .get_entity(&e1.file.entity.id)
                    .expect("E1 on B")
                    .relative_path,
                "b.nom"
            );
            assert_eq!(
                simulator
                    .device("vault-b")
                    .expect("b")
                    .get_entity(&e2.file.entity.id)
                    .expect("E2 on B")
                    .relative_path,
                "a.nom"
            );
        }
    }

    /// `SyncCoreAccess` wrapper that trips `CoreError::StaleVaultEpoch` on the `fail_on_call`-th
    /// `with_core` invocation to simulate mid-sync vault switching during plugin reconciliation.
    struct StaleEpochOnCallAccess<'a> {
        call_count: usize,
        core: &'a mut CoreApi,
        fail_from_call: usize,
    }

    impl SyncCoreAccess for StaleEpochOnCallAccess<'_> {
        fn with_core<T>(
            &mut self,
            operation: impl FnOnce(&mut CoreApi) -> Result<T, SyncError>,
        ) -> Result<T, SyncError> {
            self.call_count += 1;
            if self.call_count >= self.fail_from_call {
                return Err(SyncError::Core(CoreError::StaleVaultEpoch));
            }
            operation(self.core)
        }
    }

    /// Regression for #129: `reconcile_bytes` must propagate `CoreError::StaleVaultEpoch` from
    /// `invoke_plugin_sync_hook` instead of swallowing it into a `PluginConflict` and letting
    /// subsequent remote mutations execute.
    #[test]
    fn reconcile_bytes_propagates_stale_vault_epoch_from_plugin_hook_without_subsequent_remote_writes(
    ) {
        let temp = TempSimDir::new("r129-stale-epoch");
        let mut simulator =
            SyncSimulator::new(temp.path(), utc("2026-06-01T10:00:00Z")).expect("sim");
        let plugins_dir = repo_core_plugins_dir();
        let wasm_engine: Arc<dyn WasmEngine> = Arc::new(TestTdfWasmEngine);
        for id in ["vault-a", "vault-b"] {
            simulator
                .add_device_with_wasm_engine(
                    DeviceConfig::new(id)
                        .with_core_plugins_dir(&plugins_dir)
                        .with_excluded_core_plugins(NON_DOC_CORE_PLUGINS),
                    Arc::clone(&wasm_engine),
                )
                .expect("add device");
            let vault_dir = simulator.device(id).expect("dev").vault_dir().to_path_buf();
            install_external_tdf_sync_plugin(&vault_dir);
            let core = simulator.device_mut(id).expect("dev").core_mut();
            let _ = core
                .set_allow_external_plugins(true)
                .expect("allow external plugins");
            let _ = core
                .set_plugin_wasm_approval("tdf-sync", true)
                .expect("approve wasm");
        }

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("a_board.tdf", b"a=1\nb=1\n")
            .expect("seed tdf");
        let del_doc = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "b_deleted.nom",
                vec![text_block("b1", "Delete me", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("seed b_deleted.nom");
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // Concurrent edit to a_board.tdf (triggers delegate_plugin hook) + local delete of b_deleted.nom on B.
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("a_board.tdf", b"a=2\nb=1\n")
            .expect("edit tdf on A");
        let _ = simulator.sync_device("vault-a").expect("push tdf A");

        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .write_raw_vault_file_and_reconcile("a_board.tdf", b"a=1\nb=2\n")
            .expect("edit tdf on B");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .delete_entity(&del_doc.file.entity.id)
            .expect("delete b_deleted.nom on B");

        // Exact with_core calls on vault-b before invoke_plugin_sync_hook for "a_board.tdf":
        // 1: Phase 0 pre-load (sync_store, retention_days, log_filter_gate)
        // 2: Phase 0 list_local_vault_shared_remote_paths
        // 3: Phase 0 inspect live .stratomicon/settings.nom
        // 4: Phase 1 snapshot (exclusions, local_handles, retention_days)
        // 5: should_ignore_path("a_board.tdf")
        // 6: now_utc() inside reconcile_bytes
        // 7: sync_rules_for_path("a_board.tdf") inside reconcile_bytes
        // 8: invoke_plugin_sync_hook -> flip to StaleVaultEpoch here!
        let remote_b = simulator.remote().device_client("vault-b");
        let mut access = StaleEpochOnCallAccess {
            call_count: 0,
            core: simulator.device_mut("vault-b").expect("b").core_mut(),
            fail_from_call: 8,
        };
        let outcome = SyncEngine::new().sync_once_with_access(&mut access, &remote_b);
        assert!(
            matches!(outcome, Err(SyncError::Core(CoreError::StaleVaultEpoch))),
            "expected StaleVaultEpoch abort, got {outcome:?}"
        );
        assert!(
            simulator
                .remote()
                .get_object("b_deleted.nom")
                .expect("check remote b_deleted.nom")
                .is_some(),
            "remote DELETE on b_deleted.nom must NOT execute after StaleVaultEpoch!"
        );
    }

    /// Remote wrapper that writes a newer local edit `next_local_bytes` to `target_file_path`
    /// while `put_object` for `target_remote_path` is in flight.
    struct InjectLocalEditOnPutRemote<R> {
        fired: AtomicBool,
        inner: R,
        next_local_bytes: Vec<u8>,
        target_file_path: PathBuf,
        target_remote_path: String,
    }

    impl<R: SyncRemote> SyncRemote for InjectLocalEditOnPutRemote<R> {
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
            let etag = self.inner.put_object(path, bytes, condition)?;
            if path == self.target_remote_path && !self.fired.swap(true, Ordering::SeqCst) {
                fs::write(&self.target_file_path, &self.next_local_bytes)
                    .expect("simulate concurrent local edit during PUT");
            }
            Ok(etag)
        }

        fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
            self.inner.delete_object(path, expected_etag)
        }

        fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
            self.inner.head_object(path)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    /// Regression for #131: when `reconcile_and_publish_with_cas_retry` succeeds in `put_object`
    /// with `merged_bytes == local_bytes`, it must commit the confirmed baseline even if local
    /// changed concurrently during the PUT so `keep_both` does not revert newer edits next cycle.
    #[test]
    fn cas_publish_commits_confirmed_baseline_when_local_changes_during_put() {
        let (_temp, mut simulator) =
            two_device_simulator("r131-put-baseline", "2026-06-01T10:00:00Z");

        // Deterministically find three payloads with sha256(l_v1) > sha256(r_1) and sha256(l_v1) > sha256(l_v2).
        let mut candidates: Vec<(String, Vec<u8>)> = (0..16)
            .map(|idx| {
                let payload = format!("binary-asset-payload-{idx}").into_bytes();
                (sha256_hex(&payload), payload)
            })
            .collect();
        candidates.sort_by(|left, right| left.0.cmp(&right.0));
        let l_v2 = candidates[0].1.clone();
        let r_1 = candidates[1].1.clone();
        let l_v1 = candidates[candidates.len() - 1].1.clone();
        assert!(sha256_hex(&l_v1) > sha256_hex(&r_1));
        assert!(sha256_hex(&l_v1) > sha256_hex(&l_v2));

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("asset.bin", b"base-v0")
            .expect("seed asset.bin");
        let _ = simulator.sync_device("vault-a").expect("push base");
        let _ = simulator.sync_device("vault-b").expect("pull base");

        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .write_raw_vault_file_and_reconcile("asset.bin", &r_1)
            .expect("write r_1 on B");
        let _ = simulator.sync_device("vault-b").expect("push r_1");

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("asset.bin", &l_v1)
            .expect("write l_v1 on A");

        let racing_remote = InjectLocalEditOnPutRemote {
            fired: AtomicBool::new(false),
            inner: simulator.remote().device_client("vault-a"),
            next_local_bytes: l_v2.clone(),
            target_file_path: simulator
                .device("vault-a")
                .expect("a")
                .vault_dir()
                .join("asset.bin"),
            target_remote_path: "asset.bin".to_owned(),
        };
        let _ = SyncEngine::new()
            .sync_once(
                simulator.device_mut("vault-a").expect("a").core_mut(),
                &racing_remote,
            )
            .expect("cycle 1");

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .core_mut()
            .reconcile_external_file_change("asset.bin", MutationSource::FileWatcher)
            .expect("reconcile l_v2");
        let cycle2 = simulator.sync_device("vault-a").expect("cycle 2");
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("a")
                .read_vault_file_bytes("asset.bin")
                .expect("read asset.bin after cycle 2"),
            l_v2,
            "newer local edit l_v2 must NOT be reverted to stale l_v1 on cycle 2: {cycle2:?}"
        );
        assert_eq!(
            simulator
                .remote()
                .get_object("asset.bin")
                .expect("remote asset.bin")
                .expect("exists")
                .bytes,
            l_v2,
            "remote asset.bin must advance to l_v2 on cycle 2"
        );
    }

    fn install_external_ignore_bin_plugin(vault_dir: &Path) {
        let plugin_dir = vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("ignore-bin");
        fs::create_dir_all(&plugin_dir).expect("create ignore-bin plugin dir");
        let manifest = "\
NOM 1.0.0

plugin 8iGnOrEbIn 2026-06-01T00:00:00Z {
    plugin_spec 0.5.0
    id ignore-bin
    name \"Ignore bin\"
    version 1.0.0
    description \"Ignores large .bin archives during synchronization.\"
    origin external
    permissions file:read sync:rules

    file_handler fh-bin 2026-06-01T00:00:00Z {
        extensions \".bin\"
        mime_types \"application/octet-stream\"
        priority 100
        mode view
    }

    sync sync-main 2026-06-01T00:00:00Z {
        strategy ignore
        on_conflict keep_both
        watch_external_changes reload
        memory_authority disk_first
    }
}
";
        fs::write(plugin_dir.join("plugin.nom"), manifest).expect("write plugin.nom");
    }

    /// Regression for #132: `sync_once_with_access` must skip files excluded by `sync_strategy ignore`
    /// before hashing them, so oversized (>32 MiB) ignored files never abort vault sync.
    #[test]
    fn sync_once_skips_oversized_files_ignored_by_plugin_sync_strategy() {
        let (_temp, mut simulator) =
            two_device_simulator("r132-ignore-oversized", "2026-06-01T10:00:00Z");
        let vault_dir = simulator
            .device("vault-a")
            .expect("a")
            .vault_dir()
            .to_path_buf();
        install_external_ignore_bin_plugin(&vault_dir);
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .core_mut()
            .set_allow_external_plugins(true)
            .expect("enable external plugins");

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "Note.nom",
                vec![text_block("n1", "Synced note", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create Note.nom");

        // Create a 33 MiB sparse file exceeding MAX_VAULT_BINARY_BYTES (32 MiB).
        let oversized_path = vault_dir.join("ignored.bin");
        let oversized_file = fs::File::create(&oversized_path).expect("create ignored.bin");
        oversized_file
            .set_len(33 * 1024 * 1024)
            .expect("set_len 33 MiB");
        drop(oversized_file);

        let sync_a = simulator.sync_device("vault-a").expect(
            "sync must ignore >32 MiB ignored.bin instead of returning RawTextFileTooLarge",
        );
        assert_eq!(sync_a.pushed, vec!["Note.nom"]);
        assert!(simulator
            .remote()
            .get_object("ignored.bin")
            .expect("check remote")
            .is_none());
    }

    /// Counting remote wrapper measuring total `get_object` invocations during move discovery.
    struct CountingRemote<R> {
        get_count: AtomicUsize,
        inner: R,
    }

    impl<R: SyncRemote> SyncRemote for CountingRemote<R> {
        fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
            self.inner.list_objects()
        }

        fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
            self.get_count.fetch_add(1, Ordering::Relaxed);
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

        fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
            self.inner.head_object(path)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    /// Regression for #133: folder renames must probe each new remote `.nom` path in linear time
    /// without quadratic candidate scans or `2N` redundant downloads on small/matched renames.
    #[test]
    fn folder_rename_move_discovery_is_linear_and_avoids_redundant_downloads() {
        let (_temp, mut simulator) =
            two_device_simulator("r133-folder-rename", "2026-06-01T10:00:00Z");
        let file_count = 40;
        let mut entity_ids = Vec::with_capacity(file_count);
        for index in 0..file_count {
            let created = simulator
                .device_mut("vault-a")
                .expect("a")
                .create_entity(&document_create_request(
                    &format!("a/doc_{index:04}.nom"),
                    vec![text_block(
                        "b1",
                        &format!("Body {index}"),
                        utc("2026-06-01T10:00:00Z"),
                    )],
                ))
                .expect("create doc");
            entity_ids.push(created.file.entity.id);
        }
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // Rename in reversed alphabetical order on vault-b so naive eviction causes 2N GETs!
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        for (index, entity_id) in entity_ids.iter().enumerate() {
            let reversed = file_count - 1 - index;
            let _ = simulator
                .device_mut("vault-b")
                .expect("b")
                .move_entity(entity_id, &format!("b/doc_{reversed:04}.nom"))
                .expect("move on B");
        }
        let _ = simulator.sync_device("vault-b").expect("push moves B");

        let counting = CountingRemote {
            get_count: AtomicUsize::new(0),
            inner: simulator.remote().device_client("vault-a"),
        };
        let sync_a = SyncEngine::new()
            .sync_once(
                simulator.device_mut("vault-a").expect("a").core_mut(),
                &counting,
            )
            .expect("pull reversed folder rename on A");
        assert_eq!(sync_a.moved_local.len(), file_count);
        let total_gets = counting.get_count.load(Ordering::Relaxed);
        assert_eq!(
            total_gets, file_count,
            "reversed rename of {file_count} small docs should require exactly {file_count} GETs, got {total_gets}"
        );
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
    }

    /// Remote wrapper that allows the first `put_object` call and fails the second `put_object`
    /// call with [`RemoteError::Unavailable`].
    struct FailNthPutRemote<R> {
        fail_on_call: usize,
        inner: R,
        put_calls: AtomicUsize,
    }

    impl<R: SyncRemote> SyncRemote for FailNthPutRemote<R> {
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
            let call = self.put_calls.fetch_add(1, Ordering::SeqCst) + 1;
            if call == self.fail_on_call {
                return Err(RemoteError::Unavailable {
                    message: "injected transient PUT failure".to_owned(),
                });
            }
            self.inner.put_object(path, bytes, condition)
        }

        fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
            self.inner.delete_object(path, expected_etag)
        }

        fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
            self.inner.head_object(path)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    /// Regression for #84: `KeepBoth` binary reconciliation must stage the remote version durably
    /// locally before overwriting remote primary, so a transient failure on the second PUT never
    /// loses remote data.
    #[test]
    fn keep_both_primary_put_before_extra_persist_preserves_remote_version_on_second_put_failure() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-84-keep-both-stage", "2026-06-01T10:00:00Z");

        let mut candidates: Vec<(String, Vec<u8>)> = (0..16)
            .map(|index| {
                let payload = format!("binary-keep-both-payload-{index}").into_bytes();
                (sha256_hex(&payload), payload)
            })
            .collect();
        candidates.sort_by(|left, right| left.0.cmp(&right.0));
        let remote_bytes = candidates[0].1.clone();
        let local_bytes = candidates[candidates.len() - 1].1.clone();
        assert!(sha256_hex(&local_bytes) > sha256_hex(&remote_bytes));

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("asset.bin", b"base-v0")
            .expect("seed asset.bin");
        let _ = simulator.sync_device("vault-a").expect("push base");
        let _ = simulator.sync_device("vault-b").expect("pull base");

        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .write_raw_vault_file_and_reconcile("asset.bin", &remote_bytes)
            .expect("write remote version on B");
        let _ = simulator.sync_device("vault-b").expect("push R");

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("asset.bin", &local_bytes)
            .expect("write local version on A");

        let failing_remote = FailNthPutRemote {
            fail_on_call: 2,
            inner: simulator.remote().device_client("vault-a"),
            put_calls: AtomicUsize::new(0),
        };
        let first_attempt = SyncEngine::new().sync_once(
            simulator.device_mut("vault-a").expect("a").core_mut(),
            &failing_remote,
        );
        assert!(
            matches!(
                first_attempt,
                Err(SyncError::Remote(RemoteError::Unavailable { .. }))
            ),
            "expected injected Unavailable error on second PUT, got {first_attempt:?}"
        );

        let _ = simulator
            .sync_device("vault-a")
            .expect("follow-up sync against healthy remote");
        let _ = simulator
            .sync_device("vault-b")
            .expect("converge vault-b after recovery");

        let local_files = simulator
            .device("vault-a")
            .expect("a")
            .core()
            .list_vault_files()
            .expect("list vault-a files");
        let local_preserves_remote = local_files.iter().any(|entry| {
            simulator
                .device("vault-a")
                .expect("a")
                .read_vault_file_bytes(&entry.relative_path)
                .is_ok_and(|bytes| bytes == remote_bytes)
        });
        assert!(
            local_preserves_remote,
            "remote version R must remain preserved locally after transient second PUT failure"
        );

        let remote_objects = simulator.remote().list_objects().expect("list remote");
        let remote_preserves_remote = remote_objects.iter().any(|meta| {
            simulator
                .remote()
                .get_object(&meta.path)
                .expect("get remote object")
                .is_some_and(|obj| obj.bytes == remote_bytes)
        });
        assert!(
            remote_preserves_remote,
            "remote version R must be uploaded on follow-up sync instead of permanently lost"
        );
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
    }

    /// Remote wrapper that fails `put_object` for a specific target path with `PreconditionFailed`.
    struct FailTargetPutRemote<R> {
        fail_path: String,
        inner: R,
    }

    impl<R: SyncRemote> SyncRemote for FailTargetPutRemote<R> {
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
            if path == self.fail_path {
                return Err(RemoteError::PreconditionFailed {
                    actual: None,
                    expected: None,
                    path: path.to_owned(),
                });
            }
            self.inner.put_object(path, bytes, condition)
        }

        fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
            self.inner.delete_object(path, expected_etag)
        }

        fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
            self.inner.head_object(path)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    /// Regression for #86: `handle_local_move_cycle` must persist merged remote edits locally
    /// before overwriting remote swap destinations so a mid-cycle PUT failure never destroys peer edits.
    #[test]
    fn local_move_cycle_second_put_failure_preserves_merged_remote_edit() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-86-local-cycle-put-fail", "2026-06-01T10:00:00Z");

        let doc_a = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "a.nom",
                vec![text_block("a1", "Entity A", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create a.nom");
        let doc_b = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "b.nom",
                vec![text_block("b1", "Entity B", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create b.nom");
        let id_a = doc_a.file.entity.id;
        let id_b = doc_b.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // Locally on vault-a: swap a.nom <-> b.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .move_entity(&id_a, "tmp_swap.nom")
            .expect("a -> tmp");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .move_entity(&id_b, "a.nom")
            .expect("b -> a");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .move_entity(&id_a, "b.nom")
            .expect("tmp -> b");

        // On vault-b: edit b.nom (idB) adding a new remote-only block and sync to remote.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .append_block(
                &id_b,
                NewBlockInput {
                    attributes: BTreeMap::new(),
                    children: vec![BlockMember::Field(quoted_field("body", "Remote edit"))],
                    directive: "text".to_owned(),
                    id: Some("b_remote".to_owned()),
                },
            )
            .expect("add remote edit block to idB");
        let _ = simulator.sync_device("vault-b").expect("push remote edit");

        // Wrap remote: PUT to "b.nom" (1st cycle PUT) succeeds, PUT to "a.nom" (2nd) fails!
        let failing_remote = FailTargetPutRemote {
            fail_path: "a.nom".to_owned(),
            inner: simulator.remote().device_client("vault-a"),
        };
        let cycle1 = SyncEngine::new().sync_once(
            simulator.device_mut("vault-a").expect("a").core_mut(),
            &failing_remote,
        );
        assert!(
            matches!(
                cycle1,
                Err(SyncError::PublishRetriesExhausted { ref relative_path, .. })
                    if relative_path == "a.nom"
            ),
            "expected PublishRetriesExhausted on second cycle PUT, got {cycle1:?}"
        );

        let local_a_after_fail = String::from_utf8(
            simulator
                .device("vault-a")
                .expect("a")
                .read_vault_file_bytes("a.nom")
                .expect("read local a.nom"),
        )
        .expect("utf8");
        assert!(
            local_a_after_fail.contains("Remote edit"),
            "merged remote edit must be saved locally BEFORE destructive remote swap PUTs: {local_a_after_fail}"
        );

        let _ = simulator
            .sync_device("vault-a")
            .expect("follow-up sync vault-a");
        let _ = simulator
            .sync_device("vault-b")
            .expect("follow-up sync vault-b");
        let converged_a = String::from_utf8(
            simulator
                .device("vault-a")
                .expect("a")
                .read_vault_file_bytes("a.nom")
                .expect("read converged a.nom"),
        )
        .expect("utf8");
        assert!(
            converged_a.contains("Remote edit"),
            "remote edit must survive full convergence: {converged_a}"
        );
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
    }

    /// `SyncCoreAccess` wrapper that injects a concurrent local edit on `target_entity_id`
    /// immediately after `watch_entity_a` reaches `watch_path_a` and `watch_entity_b` reaches
    /// `watch_path_b` (right before post-move `apply_sync_write`).
    struct InjectEditAfterSwapMovesAccess<'a> {
        block_body: String,
        block_id: String,
        core: &'a mut CoreApi,
        injected: bool,
        target_entity_id: String,
        watch_entity_a: String,
        watch_entity_b: String,
        watch_path_a: String,
        watch_path_b: String,
    }

    impl SyncCoreAccess for InjectEditAfterSwapMovesAccess<'_> {
        fn with_core<T>(
            &mut self,
            operation: impl FnOnce(&mut CoreApi) -> Result<T, SyncError>,
        ) -> Result<T, SyncError> {
            if !self.injected {
                let a_moved = self
                    .core
                    .get_entity(&self.watch_entity_a)
                    .is_ok_and(|detail| detail.relative_path == self.watch_path_a);
                let b_moved = self
                    .core
                    .get_entity(&self.watch_entity_b)
                    .is_ok_and(|detail| detail.relative_path == self.watch_path_b);
                if a_moved && b_moved {
                    self.injected = true;
                    let revision = self
                        .core
                        .get_entity(&self.target_entity_id)
                        .expect("load target entity")
                        .revision;
                    let _ = self
                        .core
                        .append_block(&AppendBlockRequest {
                            block: NewBlockInput {
                                attributes: BTreeMap::new(),
                                children: vec![BlockMember::Field(quoted_field(
                                    "body",
                                    &self.block_body,
                                ))],
                                directive: "text".to_owned(),
                                id: Some(self.block_id.clone()),
                            },
                            change_group_id: None,
                            dry_run: false,
                            entity_id: self.target_entity_id.clone(),
                            expected_revision: revision,
                        })
                        .expect("inject concurrent local edit before apply_sync_write");
                }
            }
            operation(self.core)
        }
    }

    /// Regression for #87: `handle_remote_move_cycle` must not advance baseline to the new remote
    /// `ETag` when post-move `apply_sync_write` fails with `RevisionConflict`.
    #[test]
    fn move_cycle_post_move_write_occ_preserves_remote_edits_without_advancing_baseline() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-87-cycle-write-occ", "2026-06-01T10:00:00Z");

        let doc_a = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "a.nom",
                vec![text_block("a1", "Entity A", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create a.nom");
        let doc_b = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "b.nom",
                vec![text_block("b1", "Entity B", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create b.nom");
        let id_a = doc_a.file.entity.id;
        let id_b = doc_b.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // On vault-b: swap a.nom <-> b.nom and add remote block to idB (now at a.nom).
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_a, "tmp_swap.nom")
            .expect("a -> tmp");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_b, "a.nom")
            .expect("b -> a");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_a, "b.nom")
            .expect("tmp -> b");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .append_block(
                &id_b,
                NewBlockInput {
                    attributes: BTreeMap::new(),
                    children: vec![BlockMember::Field(quoted_field("body", "Keep remote"))],
                    directive: "text".to_owned(),
                    id: Some("b_remote".to_owned()),
                },
            )
            .expect("add remote block on B");
        let _ = simulator.sync_device("vault-b").expect("push remote swap");

        // Cycle 1 on vault-a: inject concurrent local edit on idB right after swap moves finish.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let remote_a = simulator.remote().device_client("vault-a");
        let mut racing_access = InjectEditAfterSwapMovesAccess {
            block_body: "Keep local".to_owned(),
            block_id: "b_local".to_owned(),
            core: simulator.device_mut("vault-a").expect("a").core_mut(),
            injected: false,
            target_entity_id: id_b.clone(),
            watch_entity_a: id_a.clone(),
            watch_entity_b: id_b.clone(),
            watch_path_a: "b.nom".to_owned(),
            watch_path_b: "a.nom".to_owned(),
        };
        let cycle1 = SyncEngine::new()
            .sync_once_with_access(&mut racing_access, &remote_a)
            .expect("cycle 1");
        assert!(
            cycle1.deferred_local_occ.contains(&"a.nom".to_owned()),
            "expected deferred_local_occ on a.nom: {cycle1:?}"
        );

        // Cycle 2 on vault-a must perform a 3-way merge preserving BOTH local and remote edits.
        let _ = simulator.sync_device("vault-a").expect("cycle 2 vault-a");
        let _ = simulator.sync_device("vault-b").expect("cycle 2 vault-b");
        let final_a = String::from_utf8(
            simulator
                .device("vault-a")
                .expect("a")
                .read_vault_file_bytes("a.nom")
                .expect("read final a.nom"),
        )
        .expect("utf8");
        assert!(
            final_a.contains("Keep local"),
            "concurrent local edit must survive cycle 2: {final_a}"
        );
        assert!(
            final_a.contains("Keep remote"),
            "remote edit must NOT be clobbered after post-move OCC: {final_a}"
        );
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
    }

    /// Regression for #88: `reconcile_entity_moves` Phase 5 must not delete a baseline entry
    /// written at `transfer.base_path` by Phase 3 or Phase 4.
    #[test]
    fn same_dest_transfer_phase5_preserves_baseline_written_at_base_path_by_phase3_or_phase4() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-88-phase5-baseline", "2026-06-01T10:00:00Z");

        let doc_a = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "a.nom",
                vec![text_block("a1", "Entity A", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create a.nom");
        let doc_b = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "b.nom",
                vec![text_block("b1", "Entity B", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create b.nom");
        let id_a = doc_a.file.entity.id;
        let id_b = doc_b.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // Both devices move b.nom (idB) -> c.nom; vault-a also moves a.nom (idA) -> b.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .move_entity(&id_b, "c.nom")
            .expect("vault-a move b -> c");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .move_entity(&id_a, "b.nom")
            .expect("vault-a move a -> b");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_b, "c.nom")
            .expect("vault-b move b -> c");
        let _ = simulator.sync_device("vault-b").expect("sync vault-b");
        let _ = simulator.sync_device("vault-a").expect("sync vault-a");

        let status = simulator
            .device("vault-a")
            .expect("a")
            .core()
            .get_sync_status()
            .expect("sync status");
        assert_eq!(
            status.baseline_entry_count, 2,
            "Phase 5 must preserve idA's new baseline entry at b.nom"
        );

        // Deleting b.nom locally on vault-a must delete it remotely rather than resurrecting it.
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .delete_entity(&id_a)
            .expect("delete idA locally");
        let cycle_del = simulator
            .sync_device("vault-a")
            .expect("sync local deletion");
        assert!(
            cycle_del.deleted_remote.contains(&"b.nom".to_owned()),
            "b.nom deletion must propagate remotely: {cycle_del:?}"
        );
        assert!(
            simulator
                .remote()
                .get_object("b.nom")
                .expect("check remote b.nom")
                .is_none(),
            "b.nom must not remain on remote after local delete"
        );
        assert!(
            simulator
                .device("vault-a")
                .expect("a")
                .core()
                .get_entity(&id_a)
                .is_err(),
            "b.nom must not be resurrected locally"
        );
    }

    /// Remote wrapper whose `list_objects()` advertises a fresh non-prior `ETag` while `get_object()`
    /// returns a rolled-back backup with a prior `ETag`.
    struct StaleGetRollbackRemote<R> {
        inner: R,
        listed_etag: RemoteEtag,
        rolled_back_bytes: Vec<u8>,
        rolled_back_etag: RemoteEtag,
        target_path: String,
    }

    impl<R: SyncRemote> SyncRemote for StaleGetRollbackRemote<R> {
        fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
            let mut objects = self.inner.list_objects()?;
            for meta in &mut objects {
                if meta.path == self.target_path {
                    meta.etag = self.listed_etag.clone();
                }
            }
            Ok(objects)
        }

        fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
            if path == self.target_path {
                return Ok(Some(RemoteObject {
                    bytes: self.rolled_back_bytes.clone(),
                    meta: RemoteObjectMeta {
                        etag: self.rolled_back_etag.clone(),
                        modified_utc: None,
                        path: path.to_owned(),
                        size_bytes: u64::try_from(self.rolled_back_bytes.len()).unwrap_or(u64::MAX),
                    },
                }));
            }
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

        fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
            self.inner.head_object(path)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    /// Regression for #89: `pull_single_sided_remote_update` must enforce the Layer B
    /// `has_prior_etag` rollback check when remote regresses between `list_objects` and `get_object`.
    #[test]
    fn pull_single_sided_remote_update_enforces_layer_b_prior_etag_rollback_check() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-89-pull-prior-etag", "2026-06-01T10:00:00Z");

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("photo.bin", b"version-1")
            .expect("write v1");
        let _ = simulator.sync_device("vault-a").expect("push v1");
        let etag_v1 = simulator
            .remote()
            .get_object("photo.bin")
            .expect("get v1")
            .expect("v1 exists")
            .meta
            .etag;

        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .write_raw_vault_file_and_reconcile("photo.bin", b"version-2")
            .expect("write v2");
        let _ = simulator.sync_device("vault-a").expect("push v2");

        let rolling_back_remote = StaleGetRollbackRemote {
            inner: simulator.remote().device_client("vault-a"),
            listed_etag: RemoteEtag::new("\"e3-fresh-listing\"").expect("fresh etag"),
            rolled_back_bytes: b"version-1".to_vec(),
            rolled_back_etag: etag_v1,
            target_path: "photo.bin".to_owned(),
        };
        let summary = SyncEngine::new()
            .sync_once(
                simulator.device_mut("vault-a").expect("a").core_mut(),
                &rolling_back_remote,
            )
            .expect("sync under rollback");
        assert!(
            summary.conflicts.iter().any(|report| {
                report.kind == ConflictKind::SyncGenerationRollback
                    && report.relative_path == "photo.bin"
            }),
            "expected SyncGenerationRollback conflict on photo.bin: {summary:?}"
        );
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("a")
                .read_vault_file_bytes("photo.bin")
                .expect("read local photo.bin"),
            b"version-2",
            "newer local photo.bin must not be overwritten by rolled-back backup"
        );
    }

    /// `SyncCoreAccess` wrapper that injects a concurrent local edit on `target_entity_id` once
    /// `trigger_entity_id` has moved to `trigger_path`.
    struct InjectEditOnEntityPathAccess<'a> {
        block_body: String,
        block_id: String,
        core: &'a mut CoreApi,
        injected: bool,
        target_entity_id: String,
        trigger_entity_id: String,
        trigger_path: String,
    }

    impl SyncCoreAccess for InjectEditOnEntityPathAccess<'_> {
        fn with_core<T>(
            &mut self,
            operation: impl FnOnce(&mut CoreApi) -> Result<T, SyncError>,
        ) -> Result<T, SyncError> {
            if !self.injected {
                let triggered = self
                    .core
                    .get_entity(&self.trigger_entity_id)
                    .is_ok_and(|detail| detail.relative_path == self.trigger_path);
                if triggered {
                    self.injected = true;
                    let revision = self
                        .core
                        .get_entity(&self.target_entity_id)
                        .expect("load target entity")
                        .revision;
                    let _ = self
                        .core
                        .append_block(&AppendBlockRequest {
                            block: NewBlockInput {
                                attributes: BTreeMap::new(),
                                children: vec![BlockMember::Field(quoted_field(
                                    "body",
                                    &self.block_body,
                                ))],
                                directive: "text".to_owned(),
                                id: Some(self.block_id.clone()),
                            },
                            change_group_id: None,
                            dry_run: false,
                            entity_id: self.target_entity_id.clone(),
                            expected_revision: revision,
                        })
                        .expect("inject concurrent local edit");
                }
            }
            operation(self.core)
        }
    }

    /// Regression for #90: `handle_remote_move_cycle` rollback must unwind already-shifted files
    /// in 3+ cycles before restoring the staged file so no `sync-swap-*` temp file is stranded.
    #[test]
    fn remote_move_3_cycle_occ_failure_unwinds_shifted_members_before_restoring_staged_file() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-90-3cycle-unwind", "2026-06-01T10:00:00Z");

        let doc_a = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "a.nom",
                vec![text_block("a1", "Entity A", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create a.nom");
        let doc_b = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "b.nom",
                vec![text_block("b1", "Entity B", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create b.nom");
        let doc_c = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "c.nom",
                vec![text_block("c1", "Entity C", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create c.nom");
        let id_a = doc_a.file.entity.id;
        let id_b = doc_b.file.entity.id;
        let id_c = doc_c.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // On vault-b: rotate a -> b, b -> c, c -> a and push to remote.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_a, "tmp_rot.nom")
            .expect("a -> tmp");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_c, "a.nom")
            .expect("c -> a");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_b, "c.nom")
            .expect("b -> c");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_a, "b.nom")
            .expect("tmp -> b");
        let _ = simulator.sync_device("vault-b").expect("push 3-cycle");

        // Cycle 1 on vault-a: right after idA -> staging and idC (c.nom -> a.nom) succeed,
        // concurrently edit b.nom (idB) so index=1 (b.nom -> c.nom) hits RevisionConflict.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let remote_a = simulator.remote().device_client("vault-a");
        let mut racing_access = InjectEditOnEntityPathAccess {
            block_body: "Concurrent B edit".to_owned(),
            block_id: "b_local".to_owned(),
            core: simulator.device_mut("vault-a").expect("a").core_mut(),
            injected: false,
            target_entity_id: id_b.clone(),
            trigger_entity_id: id_c.clone(),
            trigger_path: "a.nom".to_owned(),
        };
        let cycle1 = SyncEngine::new()
            .sync_once_with_access(&mut racing_access, &remote_a)
            .expect("cycle 1");
        assert!(
            !cycle1.deferred_local_occ.is_empty(),
            "expected deferred_local_occ on 3-cycle OCC: {cycle1:?}"
        );

        let files_after_rollback = simulator
            .device("vault-a")
            .expect("a")
            .core()
            .list_vault_files()
            .expect("list vault-a files");
        assert!(
            files_after_rollback
                .iter()
                .all(|entry| !entry.relative_path.contains("sync-swap-")),
            "no sync-swap temp file may remain stranded on disk: {files_after_rollback:?}"
        );
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("a")
                .core()
                .get_entity(&id_a)
                .expect("idA")
                .relative_path,
            "a.nom"
        );
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("a")
                .core()
                .get_entity(&id_b)
                .expect("idB")
                .relative_path,
            "b.nom"
        );
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("a")
                .core()
                .get_entity(&id_c)
                .expect("idC")
                .relative_path,
            "c.nom"
        );

        // Follow-up sync must converge the 3-cycle with zero conflicts and keep B's concurrent edit.
        let cycle2 = simulator.sync_device("vault-a").expect("cycle 2 vault-a");
        assert!(
            cycle2.conflicts.is_empty(),
            "follow-up sync must converge with zero conflicts: {cycle2:?}"
        );
        let _ = simulator.sync_device("vault-b").expect("cycle 2 vault-b");
        let final_c = String::from_utf8(
            simulator
                .device("vault-a")
                .expect("a")
                .read_vault_file_bytes("c.nom")
                .expect("read c.nom"),
        )
        .expect("utf8");
        assert!(
            final_c.contains("Concurrent B edit"),
            "concurrent B edit must survive 3-cycle convergence: {final_c}"
        );
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
    }

    /// Remote wrapper that advertises a phantom vanished entry in `list_objects()` that returns
    /// `Ok(None)` when fetched via `get_object()`.
    struct PhantomListEntryRemote<R> {
        inner: R,
        phantom_path: String,
    }

    impl<R: SyncRemote> SyncRemote for PhantomListEntryRemote<R> {
        fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
            let mut objects = self.inner.list_objects()?;
            if !objects.iter().any(|meta| meta.path == self.phantom_path) {
                objects.push(RemoteObjectMeta {
                    etag: RemoteEtag::new("\"phantom-etag\"").expect("phantom etag"),
                    modified_utc: None,
                    path: self.phantom_path.clone(),
                    size_bytes: 42,
                });
            }
            Ok(objects)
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

        fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
            self.inner.head_object(path)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    /// Regression for #91: `handle_local_move` must treat a vanished remote destination as absent
    /// and proceed with `IfNoneMatch` PUT instead of abandoning the move and creating duplicate IDs.
    #[test]
    fn handle_local_move_vanished_remote_dest_proceeds_without_creating_duplicate_entity_id() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-91-vanished-dest", "2026-06-01T10:00:00Z");

        let doc = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "old.nom",
                vec![text_block("b1", "base", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create old.nom");
        let id_a = doc.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // Locally on vault-a: move old.nom -> new.nom and add local block b2.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .move_entity(&id_a, "new.nom")
            .expect("move old -> new");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .append_block(
                &id_a,
                NewBlockInput {
                    attributes: BTreeMap::new(),
                    children: vec![BlockMember::Field(quoted_field("body", "local"))],
                    directive: "text".to_owned(),
                    id: Some("b2".to_owned()),
                },
            )
            .expect("add local b2");

        // On vault-b: edit old.nom (b1 = "remote") and push to remote.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .update_block(&id_a, "b1", body_update_patch("remote"))
            .expect("edit b1 remotely");
        let _ = simulator.sync_device("vault-b").expect("push remote edit");

        // Wrap remote so list_objects() reports a vanished transient entry at "new.nom".
        let phantom_remote = PhantomListEntryRemote {
            inner: simulator.remote().device_client("vault-a"),
            phantom_path: "new.nom".to_owned(),
        };
        let summary = SyncEngine::new()
            .sync_once(
                simulator.device_mut("vault-a").expect("a").core_mut(),
                &phantom_remote,
            )
            .expect("sync with vanished remote dest");
        assert!(
            summary.conflicts.is_empty(),
            "vanished remote destination must not emit false conflicts: {summary:?}"
        );
        assert!(
            simulator
                .remote()
                .get_object("old.nom")
                .expect("check old.nom")
                .is_none(),
            "old.nom must be deleted remotely so duplicate entity IDs are never created"
        );
        let remote_new = simulator
            .remote()
            .get_object("new.nom")
            .expect("check new.nom")
            .expect("new.nom must exist remotely");
        let remote_text = String::from_utf8(remote_new.bytes).expect("utf8");
        assert!(
            remote_text.contains("remote") && remote_text.contains("local"),
            "new.nom must contain both merged edits: {remote_text}"
        );
    }

    /// Regression for #92: Phases 3/4 must not overwrite a Phase 2 divergent `PathConflict`
    /// baseline entry when another entity moves into its old `base_path`.
    #[test]
    fn phase3_move_into_divergent_conflict_base_path_preserves_baseline_without_duplicate_id() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-92-divergent-base", "2026-06-01T10:00:00Z");

        let doc_a = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "a.nom",
                vec![text_block("a1", "Entity A", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create a.nom");
        let doc_b = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "b.nom",
                vec![text_block("b1", "Entity B", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create b.nom");
        let id_a = doc_a.file.entity.id;
        let id_b = doc_b.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // On vault-a: move b.nom (idB) -> d.nom, then move a.nom (idA) -> b.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .move_entity(&id_b, "d.nom")
            .expect("vault-a b -> d");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .move_entity(&id_a, "b.nom")
            .expect("vault-a a -> b");

        // On vault-b: move b.nom (idB) -> c.nom and sync vault-b.
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_b, "c.nom")
            .expect("vault-b b -> c");
        let _ = simulator.sync_device("vault-b").expect("sync vault-b");

        // Cycle 1 on vault-a: PathConflict recorded for idB at "b.nom".
        let cycle1 = simulator.sync_device("vault-a").expect("cycle 1 vault-a");
        assert!(
            cycle1.conflicts.iter().any(|report| {
                report.kind == ConflictKind::PathConflict
                    && report.entity_id.as_deref() == Some(id_b.as_str())
            }),
            "expected PathConflict for idB on cycle 1: {cycle1:?}"
        );

        // Cycle 2 on vault-a (before user resolves PathConflict): must NOT push duplicate idB
        // to "d.nom" and must NOT erase the PathConflict.
        let _ = simulator.sync_device("vault-a").expect("cycle 2 vault-a");
        assert!(
            simulator
                .remote()
                .get_object("d.nom")
                .expect("check remote d.nom")
                .is_none(),
            "remote must not receive duplicate idB at d.nom while PathConflict is unresolved"
        );
        let persisted = simulator
            .device("vault-a")
            .expect("a")
            .core()
            .list_sync_conflicts()
            .expect("list conflicts after cycle 2");
        assert!(
            persisted.iter().any(|report| {
                report.kind == ConflictKind::PathConflict
                    && report.entity_id.as_deref() == Some(id_b.as_str())
            }),
            "PathConflict for idB must remain persisted across cycle 2: {persisted:?}"
        );
    }

    /// Regression for #92 (symmetric Phase 4): remote move into a Phase 2 divergent
    /// `PathConflict`'s `base_path` must not overwrite the conflict baseline or push duplicate IDs.
    #[test]
    fn phase4_remote_move_into_divergent_conflict_base_path_preserves_baseline() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-92-phase4-divergent-base", "2026-06-01T10:00:00Z");

        let doc_a = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "a.nom",
                vec![text_block("a1", "Entity A", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create a.nom");
        let doc_b = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "b.nom",
                vec![text_block("b1", "Entity B", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create b.nom");
        let id_a = doc_a.file.entity.id;
        let id_b = doc_b.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // On vault-a: move b.nom (idB) -> d.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .move_entity(&id_b, "d.nom")
            .expect("vault-a b -> d");

        // On vault-b: move b.nom (idB) -> c.nom, then move a.nom (idA) -> b.nom, and sync.
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_b, "c.nom")
            .expect("vault-b b -> c");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_a, "b.nom")
            .expect("vault-b a -> b");
        let _ = simulator.sync_device("vault-b").expect("sync vault-b");

        let cycle1 = simulator.sync_device("vault-a").expect("cycle 1 vault-a");
        assert!(
            cycle1.conflicts.iter().any(|report| {
                report.kind == ConflictKind::PathConflict
                    && report.entity_id.as_deref() == Some(id_b.as_str())
            }),
            "expected PathConflict for idB on cycle 1: {cycle1:?}"
        );

        let _ = simulator.sync_device("vault-a").expect("cycle 2 vault-a");
        assert!(
            simulator
                .remote()
                .get_object("d.nom")
                .expect("check remote d.nom")
                .is_none(),
            "remote must not receive duplicate idB at d.nom while PathConflict is unresolved"
        );
        let persisted = simulator
            .device("vault-a")
            .expect("a")
            .core()
            .list_sync_conflicts()
            .expect("list conflicts after cycle 2");
        assert!(
            persisted.iter().any(|report| {
                report.kind == ConflictKind::PathConflict
                    && report.entity_id.as_deref() == Some(id_b.as_str())
            }),
            "PathConflict for idB must remain persisted across cycle 2: {persisted:?}"
        );
    }

    /// Remote wrapper setting an `AtomicBool` once `get_object(watch_path)` executes.
    struct NotifyOnGetRemote<R> {
        inner: R,
        seen_get: Arc<AtomicBool>,
        watch_path: String,
    }

    impl<R: SyncRemote> SyncRemote for NotifyOnGetRemote<R> {
        fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
            self.inner.list_objects()
        }

        fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
            let outcome = self.inner.get_object(path);
            if path == self.watch_path {
                self.seen_get.store(true, Ordering::SeqCst);
            }
            outcome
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

        fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
            self.inner.head_object(path)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    /// `SyncCoreAccess` wrapper that renames `entity_id` to `user_dest` off-lock once `trigger`
    /// fires (preserving content revision `H1`).
    struct RenameOnTriggerAccess<'a> {
        core: &'a mut CoreApi,
        entity_id: String,
        injected: bool,
        trigger: Arc<AtomicBool>,
        user_dest: String,
    }

    impl SyncCoreAccess for RenameOnTriggerAccess<'_> {
        fn with_core<T>(
            &mut self,
            operation: impl FnOnce(&mut CoreApi) -> Result<T, SyncError>,
        ) -> Result<T, SyncError> {
            if !self.injected && self.trigger.load(Ordering::SeqCst) {
                self.injected = true;
                let _ = self
                    .core
                    .move_entity(&self.entity_id, &self.user_dest, None)
                    .expect("simulate concurrent off-lock local rename");
            }
            operation(self.core)
        }
    }

    /// Regression for #93: `handle_remote_move` must verify expected source path inside the
    /// `apply_sync_move_entity` lock so a concurrent off-lock local rename defers cleanly to `PathConflict`.
    #[test]
    fn handle_remote_move_does_not_clobber_concurrent_off_lock_local_rename() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-93-off-lock-rename", "2026-06-01T10:00:00Z");

        let doc = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "old.nom",
                vec![text_block("b1", "Body", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create old.nom");
        let id_a = doc.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // On vault-b: move old.nom -> remote_dest.nom and sync vault-b.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_a, "remote_dest.nom")
            .expect("move on B");
        let _ = simulator.sync_device("vault-b").expect("push remote move");

        // Cycle 1 on vault-a: rename old.nom -> user_dest.nom after remote_dest.nom is fetched.
        let trigger = Arc::new(AtomicBool::new(false));
        let notifying_remote = NotifyOnGetRemote {
            inner: simulator.remote().device_client("vault-a"),
            seen_get: Arc::clone(&trigger),
            watch_path: "remote_dest.nom".to_owned(),
        };
        let mut racing_access = RenameOnTriggerAccess {
            core: simulator.device_mut("vault-a").expect("a").core_mut(),
            entity_id: id_a.clone(),
            injected: false,
            trigger,
            user_dest: "user_dest.nom".to_owned(),
        };
        let cycle1 = SyncEngine::new()
            .sync_once_with_access(&mut racing_access, &notifying_remote)
            .expect("cycle 1");
        assert!(
            cycle1.deferred_local_occ.contains(&"old.nom".to_owned()),
            "concurrent off-lock local rename must defer via deferred_local_occ: {cycle1:?}"
        );
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("a")
                .core()
                .get_entity(&id_a)
                .expect("idA exists")
                .relative_path,
            "user_dest.nom",
            "user's concurrent local rename must not be clobbered"
        );

        // Next sync must surface ConflictKind::PathConflict between user_dest.nom and remote_dest.nom.
        let cycle2 = simulator.sync_device("vault-a").expect("cycle 2");
        assert!(
            cycle2
                .conflicts
                .iter()
                .any(|report| report.kind == ConflictKind::PathConflict),
            "expected PathConflict on follow-up sync: {cycle2:?}"
        );
    }

    /// Regression for #94: `pull_single_sided_remote_update` and `handle_remote_move` fast-forward
    /// paths must enforce the `NOM-SYNC-010` `<entity_directive>` check and report `EntityMismatch`.
    #[test]
    fn pull_single_sided_remote_update_rejects_entity_directive_mismatch_per_nom_sync_010() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-94-directive-mismatch", "2026-06-01T10:00:00Z");

        let doc = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "doc.nom",
                vec![text_block("b1", "Original", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create doc.nom");
        let id_a = doc.file.entity.id;
        let doc_move = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "move_src.nom",
                vec![text_block("m1", "Move orig", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create move_src.nom");
        let id_move = doc_move.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");

        // Replace remote doc.nom with same entity_id and newer timestamp, but directive `task`.
        let current_etag = simulator
            .remote()
            .get_object("doc.nom")
            .expect("get remote doc.nom")
            .expect("exists")
            .meta
            .etag;
        let mutated_doc = format!(
            "NOM 1.0.0\n\ntask {id_a} 2026-06-01T10:05:00Z {{\n    text b1 2026-06-01T10:05:00Z {{\n        body \"Changed directive\"\n    }}\n}}\n"
        );
        let _ = simulator
            .remote()
            .put_object(
                "doc.nom",
                mutated_doc.as_bytes(),
                PutCondition::IfMatch(current_etag),
            )
            .expect("overwrite remote doc.nom with task directive");

        // Also simulate remote move of move_src.nom -> move_dst.nom with mutated directive `task`.
        let move_src_etag = simulator
            .remote()
            .get_object("move_src.nom")
            .expect("get move_src.nom")
            .expect("exists")
            .meta
            .etag;
        let mutated_move = format!(
            "NOM 1.0.0\n\ntask {id_move} 2026-06-01T10:05:00Z {{\n    text m1 2026-06-01T10:05:00Z {{\n        body \"Moved with changed directive\"\n    }}\n}}\n"
        );
        let _ = simulator
            .remote()
            .put_object(
                "move_dst.nom",
                mutated_move.as_bytes(),
                PutCondition::IfNoneMatch,
            )
            .expect("put move_dst.nom");
        simulator
            .remote()
            .delete_object("move_src.nom", &move_src_etag)
            .expect("delete move_src.nom");

        let summary = simulator.sync_device("vault-a").expect("sync vault-a");
        assert!(
            summary.conflicts.iter().any(|report| {
                report.kind == ConflictKind::EntityMismatch && report.relative_path == "doc.nom"
            }),
            "pull_single_sided_remote_update must report EntityMismatch on directive change: {summary:?}"
        );
        assert!(
            summary.conflicts.iter().any(|report| {
                report.kind == ConflictKind::EntityMismatch
                    && report.relative_path == "move_src.nom"
            }),
            "handle_remote_move fast-forward must report EntityMismatch on directive change: {summary:?}"
        );
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("a")
                .core()
                .get_entity(&id_a)
                .expect("idA")
                .file
                .entity
                .directive,
            "document",
            "local doc.nom must retain its document directive"
        );
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("a")
                .core()
                .get_entity(&id_move)
                .expect("idMove")
                .file
                .entity
                .directive,
            "document",
            "local move_src.nom must retain its document directive"
        );
    }

    /// Regression for #95: `handle_remote_move` must evict moved source paths from `local_files`
    /// when post-move `apply_sync_write` hits `RevisionConflict`, so the next chain move succeeds.
    #[test]
    fn remote_move_chain_write_occ_evicts_freed_source_from_local_files_snapshot() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-95-chain-write-occ", "2026-06-01T10:00:00Z");

        let doc_a = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "a.nom",
                vec![text_block("a1", "Entity A", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create a.nom");
        let doc_b = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "b.nom",
                vec![text_block("b1", "Entity B", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create b.nom");
        let id_a = doc_a.file.entity.id;
        let id_b = doc_b.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // On vault-b: chain move b.nom -> c.nom (with edit) and a.nom -> b.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_b, "c.nom")
            .expect("b -> c");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .append_block(
                &id_b,
                NewBlockInput {
                    attributes: BTreeMap::new(),
                    children: vec![BlockMember::Field(quoted_field("body", "Remote C edit"))],
                    directive: "text".to_owned(),
                    id: Some("b_remote".to_owned()),
                },
            )
            .expect("edit c.nom on B");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_a, "b.nom")
            .expect("a -> b");
        let _ = simulator.sync_device("vault-b").expect("push remote chain");

        // Cycle 1 on vault-a: right after idB moves from b.nom -> c.nom, inject local edit on idB
        // so apply_sync_write("c.nom") hits RevisionConflict.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let remote_a = simulator.remote().device_client("vault-a");
        let mut racing_access = InjectEditOnEntityPathAccess {
            block_body: "Local C edit".to_owned(),
            block_id: "b_local".to_owned(),
            core: simulator.device_mut("vault-a").expect("a").core_mut(),
            injected: false,
            target_entity_id: id_b.clone(),
            trigger_entity_id: id_b.clone(),
            trigger_path: "c.nom".to_owned(),
        };
        let cycle1 = SyncEngine::new()
            .sync_once_with_access(&mut racing_access, &remote_a)
            .expect("cycle 1");
        assert!(
            cycle1.conflicts.is_empty(),
            "vacant b.nom must not produce bogus PathConflict: {cycle1:?}"
        );
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("a")
                .core()
                .get_entity(&id_a)
                .expect("idA")
                .relative_path,
            "b.nom",
            "a.nom must move cleanly into freed b.nom"
        );

        let cycle2 = simulator.sync_device("vault-a").expect("cycle 2 vault-a");
        assert!(cycle2.conflicts.is_empty(), "cycle 2 clean: {cycle2:?}");
        let _ = simulator.sync_device("vault-b").expect("cycle 2 vault-b");
        let final_c = String::from_utf8(
            simulator
                .device("vault-a")
                .expect("a")
                .read_vault_file_bytes("c.nom")
                .expect("read c.nom"),
        )
        .expect("utf8");
        assert!(
            final_c.contains("Local C edit") && final_c.contains("Remote C edit"),
            "both edits on c.nom must merge cleanly: {final_c}"
        );
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
    }

    /// Regression for #96: `reconcile_entity_moves` Phase 5 must record retired `base_path` in
    /// `cleanly_synced_paths` so resolved `PathConflict` entries are pruned from `conflicts.json`.
    #[test]
    fn same_dest_transfer_convergence_prunes_prior_path_conflict_on_base_path() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-96-prune-path-conflict", "2026-06-01T10:00:00Z");

        let doc = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "old.nom",
                vec![text_block("b1", "Body", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create old.nom");
        let id_a = doc.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // Divergent moves -> PathConflict on old.nom.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .move_entity(&id_a, "dest_a.nom")
            .expect("vault-a old -> dest_a");
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_a, "dest_b.nom")
            .expect("vault-b old -> dest_b");
        let _ = simulator.sync_device("vault-b").expect("push dest_b");
        let cycle1 = simulator.sync_device("vault-a").expect("cycle 1");
        assert!(
            cycle1.conflicts.iter().any(|report| {
                report.kind == ConflictKind::PathConflict && report.relative_path == "old.nom"
            }),
            "expected PathConflict on old.nom: {cycle1:?}"
        );

        // Converge vault-b onto dest_a.nom, then sync vault-a.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .move_entity(&id_a, "dest_a.nom")
            .expect("vault-b dest_b -> dest_a");
        let _ = simulator.sync_device("vault-b").expect("push dest_a");
        let cycle2 = simulator.sync_device("vault-a").expect("cycle 2");
        assert!(
            cycle2.conflicts.is_empty(),
            "cycle 2 must converge cleanly: {cycle2:?}"
        );

        let remaining = simulator
            .device("vault-a")
            .expect("a")
            .core()
            .list_sync_conflicts()
            .expect("list conflicts after convergence");
        assert!(
            remaining.is_empty(),
            "resolved old.nom PathConflict must be pruned from conflicts.json: {remaining:?}"
        );
    }

    /// Regression for #97: duplicate local `<entity_id>` copies on disk must report
    /// `ConflictKind::DuplicateEntityId` instead of polluting remote with duplicate entity IDs.
    #[test]
    fn duplicate_local_entity_id_copy_reports_conflict_without_polluting_remote() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-97-dup-local-id", "2026-06-01T10:00:00Z");

        let doc = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "a.nom",
                vec![text_block("b1", "Original", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create a.nom");
        let id_a = doc.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");

        // Externally copy a.nom -> z.nom on disk (identical entity_id).
        let vault_a_dir = simulator
            .device("vault-a")
            .expect("a")
            .vault_dir()
            .to_path_buf();
        let _ = fs::copy(vault_a_dir.join("a.nom"), vault_a_dir.join("z.nom"))
            .expect("copy a.nom -> z.nom");

        let summary = simulator
            .sync_device("vault-a")
            .expect("sync with dup copy");
        assert!(
            summary.conflicts.iter().any(|report| {
                report.kind == ConflictKind::DuplicateEntityId
                    && report.entity_id.as_deref() == Some(id_a.as_str())
            }),
            "expected DuplicateEntityId conflict for external copy: {summary:?}"
        );

        let remote_objects = simulator.remote().list_objects().expect("list remote");
        let matching_remote_count = remote_objects
            .iter()
            .filter(|meta| {
                simulator
                    .remote()
                    .get_object(&meta.path)
                    .expect("get remote")
                    .and_then(|obj| String::from_utf8(obj.bytes).ok())
                    .and_then(|src| parse_nom_base_str(&src).ok())
                    .is_some_and(|node| node.entity.id == id_a)
            })
            .count();
        assert_eq!(
            matching_remote_count, 1,
            "remote must not be polluted with duplicate entity IDs: {remote_objects:?}"
        );

        // Removing the external duplicate and syncing again must resolve cleanly and prune conflict.
        fs::remove_file(vault_a_dir.join("z.nom")).expect("remove z.nom");
        let recovery = simulator
            .sync_device("vault-a")
            .expect("sync after cleanup");
        assert!(
            recovery.conflicts.is_empty(),
            "clean after removing dup: {recovery:?}"
        );
        assert!(
            simulator
                .device("vault-a")
                .expect("a")
                .core()
                .list_sync_conflicts()
                .expect("list conflicts")
                .is_empty(),
            "DuplicateEntityId conflict must prune after external duplicate is removed"
        );
    }

    /// Regression for #98: when a sync cycle both updates a baseline blob for a clean file and
    /// streams conflict side blobs for another file, end-of-cycle GC must preserve all new blobs.
    #[test]
    fn mixed_cycle_baseline_and_conflict_blobs_survive_end_of_cycle_gc() {
        let (_temp, mut simulator) =
            two_device_simulator("p2-98-mixed-blob-gc", "2026-06-01T10:00:00Z");

        let clean_doc = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "a_clean.nom",
                vec![text_block("c1", "Clean base", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create a_clean.nom");
        let conflict_doc = simulator
            .device_mut("vault-a")
            .expect("a")
            .create_entity(&document_create_request(
                "b_conflict.nom",
                vec![text_block(
                    "k1",
                    "Conflict base",
                    utc("2026-06-01T10:00:00Z"),
                )],
            ))
            .expect("create b_conflict.nom");
        let id_clean = clean_doc.file.entity.id;
        let id_conflict = conflict_doc.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // On vault-b: delete k1 (tombstone) on b_conflict.nom and sync.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .delete_block(&id_conflict, "k1")
            .expect("delete k1 on B");
        let _ = simulator.sync_device("vault-b").expect("push B");

        // On vault-a: edit a_clean.nom (clean push -> writes new baseline blob) AND edit k1 on
        // b_conflict.nom (DeletionConflict -> streams base/local/remote conflict blobs).
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .update_block(&id_clean, "c1", body_update_patch("Clean v2"))
            .expect("edit clean doc");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .update_block(&id_conflict, "k1", body_update_patch("Local live edit"))
            .expect("edit conflict doc");

        let summary = simulator.sync_device("vault-a").expect("mixed cycle");
        assert_eq!(summary.pushed, vec!["a_clean.nom"]);
        assert_eq!(summary.conflicts.len(), 1);
        let conflict_id = summary.conflicts[0].conflict_id.clone();

        // Full conflict side payloads (base, local, remote) must remain intact after GC!
        let detail = simulator
            .device("vault-a")
            .expect("a")
            .core()
            .get_sync_conflict(&conflict_id)
            .expect("get conflict detail");
        assert!(
            detail
                .base
                .text
                .as_deref()
                .is_some_and(|text| text.contains("Conflict base")),
            "base conflict blob must survive GC: {:?}",
            detail.base
        );
        assert!(
            detail
                .remote
                .text
                .as_deref()
                .is_some_and(|text| text.contains("deleted")),
            "remote conflict blob must survive GC: {:?}",
            detail.remote
        );

        // And a_clean.nom's new baseline blob must also survive GC (verified via 3-way merge next cycle).
        let _ = simulator
            .sync_device("vault-b")
            .expect("pull clean v2 on B");
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("b")
            .update_block(&id_clean, "c1", body_update_patch("Clean v3 from B"))
            .expect("edit c1 on B");
        let _ = simulator.sync_device("vault-b").expect("push clean v3");
        let _ = simulator
            .device_mut("vault-a")
            .expect("a")
            .append_block(
                &id_clean,
                NewBlockInput {
                    attributes: BTreeMap::new(),
                    children: vec![BlockMember::Field(quoted_field("body", "Added on A"))],
                    directive: "text".to_owned(),
                    id: Some("c2".to_owned()),
                },
            )
            .expect("add c2 on A");
        let followup = simulator.sync_device("vault-a").expect("merge a_clean.nom");
        assert!(
            followup.merged.contains(&"a_clean.nom".to_owned()),
            "a_clean.nom must 3-way merge using surviving baseline blob: {followup:?}"
        );
        let merged_clean = String::from_utf8(
            simulator
                .device("vault-a")
                .expect("a")
                .read_vault_file_bytes("a_clean.nom")
                .expect("read merged clean"),
        )
        .expect("utf8");
        assert!(
            merged_clean.contains("Clean v3 from B") && merged_clean.contains("Added on A"),
            "3-way merge of a_clean.nom must preserve both sides: {merged_clean}"
        );
    }

    #[test]
    fn local_move_chain_write_occ_preserves_baseline_for_three_way_merge() {
        struct InjectEditWhenRemotePathExistsAccess<'a> {
            block_body: String,
            block_id: String,
            core: &'a mut CoreApi,
            injected: bool,
            remote: &'a stratomicon_core::SimulatedRemote,
            target_entity_id: String,
            trigger_remote_path: String,
        }

        impl SyncCoreAccess for InjectEditWhenRemotePathExistsAccess<'_> {
            fn with_core<T>(
                &mut self,
                operation: impl FnOnce(&mut CoreApi) -> Result<T, SyncError>,
            ) -> Result<T, SyncError> {
                if !self.injected
                    && self
                        .remote
                        .get_object(&self.trigger_remote_path)
                        .expect("check trigger remote path")
                        .is_some()
                {
                    self.injected = true;
                    let revision = self
                        .core
                        .get_entity(&self.target_entity_id)
                        .expect("load target entity")
                        .revision;
                    let _ = self
                        .core
                        .append_block(&AppendBlockRequest {
                            block: NewBlockInput {
                                attributes: BTreeMap::new(),
                                children: vec![BlockMember::Field(quoted_field(
                                    "body",
                                    &self.block_body,
                                ))],
                                directive: "text".to_owned(),
                                id: Some(self.block_id.clone()),
                            },
                            change_group_id: None,
                            dry_run: false,
                            entity_id: self.target_entity_id.clone(),
                            expected_revision: revision,
                        })
                        .expect("inject concurrent local edit");
                }
                operation(self.core)
            }
        }

        let (_temp, mut simulator) =
            two_device_simulator("p3-local-chain-write-occ", "2026-06-01T10:00:00Z");
        let document_a = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "a.nom",
                vec![text_block("a1", "Entity A", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create a.nom");
        let mut create_b = document_create_request(
            "b.nom",
            vec![text_block("b1", "Entity B", utc("2026-06-01T10:00:00Z"))],
        );
        create_b.fields.push(quoted_field("tags", "draft"));
        let document_b = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&create_b)
            .expect("create b.nom");
        let entity_id_a = document_a.file.entity.id;
        let entity_id_b = document_b.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // Device B updates entity field `tags` -> "published" at t1 and pushes to remote.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .set_entity_field(
                &entity_id_b,
                "tags",
                vec![ArgumentToken::QuotedString("published".to_owned())],
            )
            .expect("update tags on B");
        let _ = simulator.sync_device("vault-b").expect("push B");

        // Device A chains b.nom -> c.nom and a.nom -> b.nom at t2 > t1.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .move_entity(&entity_id_b, "c.nom")
            .expect("move b -> c");
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .move_entity(&entity_id_a, "b.nom")
            .expect("move a -> b");

        // Inject a concurrent append_block on c.nom right after remote PUT("c.nom") + DELETE("b.nom")
        // so apply_sync_write("c.nom") in handle_local_move hits CoreError::RevisionConflict.
        let remote_a = simulator.remote().device_client("vault-a");
        let remote_ref = simulator.remote().clone();
        let mut racing_access = InjectEditWhenRemotePathExistsAccess {
            block_body: "Concurrent local block".to_owned(),
            block_id: "b2".to_owned(),
            core: simulator.device_mut("vault-a").expect("vault-a").core_mut(),
            injected: false,
            remote: &remote_ref,
            target_entity_id: entity_id_b,
            trigger_remote_path: "c.nom".to_owned(),
        };
        let cycle_one = SyncEngine::new()
            .sync_once_with_access(&mut racing_access, &remote_a)
            .expect("cycle 1");
        assert!(
            cycle_one.deferred_local_occ.contains(&"c.nom".to_owned()),
            "expected deferred_local_occ for c.nom: {cycle_one:?}"
        );

        // Cycle 2 must 3-way merge c.nom preserving BOTH Device B's `tags "published"` and Device A's b2.
        let _ = simulator.sync_device("vault-a").expect("cycle 2 vault-a");
        let _ = simulator.sync_device("vault-b").expect("cycle 2 vault-b");
        let final_c = String::from_utf8(
            simulator
                .device("vault-a")
                .expect("vault-a")
                .read_vault_file_bytes("c.nom")
                .expect("read c.nom"),
        )
        .expect("utf8");
        assert!(
            final_c.contains("tags \"published\""),
            "remote entity field edit must survive 3-way merge: {final_c}"
        );
        assert!(
            final_c.contains("Concurrent local block"),
            "local block edit must survive 3-way merge: {final_c}"
        );
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
    }

    #[test]
    fn remote_case_only_rename_succeeds_without_false_path_conflict() {
        let (_temp, mut simulator) =
            two_device_simulator("p3-case-only-remote-move", "2026-06-01T10:00:00Z");
        let created = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "notes/plan.nom",
                vec![text_block("b1", "Plan", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create notes/plan.nom");
        let entity_id = created.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");

        // Simulate peer performing a case-only rename notes/plan.nom -> notes/Plan.nom on remote.
        let remote = simulator.remote();
        let existing = remote
            .get_object("notes/plan.nom")
            .expect("get remote")
            .expect("exists");
        let _ = remote
            .put_object("notes/Plan.nom", &existing.bytes, PutCondition::IfNoneMatch)
            .expect("put notes/Plan.nom");
        remote
            .delete_object("notes/plan.nom", &existing.meta.etag)
            .expect("delete notes/plan.nom");

        let summary = simulator.sync_device("vault-a").expect("sync vault-a");
        assert!(
            summary.conflicts.is_empty(),
            "case-only remote rename must not report bogus PathConflict: {summary:?}"
        );
        assert_eq!(summary.moved_local, vec!["notes/Plan.nom"]);
        assert_eq!(
            simulator
                .device("vault-a")
                .expect("vault-a")
                .core()
                .get_entity(&entity_id)
                .expect("entity on vault-a")
                .relative_path,
            "notes/Plan.nom"
        );
    }

    #[test]
    fn binary_file_above_16_mib_syncs_cleanly_between_devices() {
        const PAYLOAD_BYTES: usize = 17 * 1024 * 1024;
        let (_temp, mut simulator) = two_device_simulator("binary-17-mib", "2026-06-01T10:00:00Z");
        let mut payload = vec![0x5A_u8; PAYLOAD_BYTES];
        payload[..8].copy_from_slice(b"STRAT17M");
        payload[PAYLOAD_BYTES - 8..].copy_from_slice(b"END17MIB");
        let expected_hash = sha256_hex(&payload);

        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .write_raw_vault_file_and_reconcile("assets/large.bin", &payload)
            .expect("write 17 MiB binary on vault-a");

        let pushed = simulator
            .sync_device("vault-a")
            .expect("push 17 MiB binary");
        assert_eq!(pushed.pushed, vec!["assets/large.bin"]);
        assert_eq!(pushed.conflicts, Vec::new());

        let pulled = simulator
            .sync_device("vault-b")
            .expect("pull 17 MiB binary");
        assert_eq!(pulled.pulled, vec!["assets/large.bin"]);
        assert_eq!(pulled.conflicts, Vec::new());

        let bytes_b = simulator
            .device("vault-b")
            .expect("vault-b")
            .read_vault_file_bytes("assets/large.bin")
            .expect("read 17 MiB binary on vault-b");
        assert_eq!(bytes_b.len(), PAYLOAD_BYTES);
        assert_eq!(&bytes_b[..8], b"STRAT17M");
        assert_eq!(&bytes_b[PAYLOAD_BYTES - 8..], b"END17MIB");
        assert_eq!(sha256_hex(&bytes_b), expected_hash);
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    #[test]
    fn sync_once_fails_closed_on_corrupt_conflicts_json_without_mutating_local_or_remote() {
        let (_temp, mut simulator) =
            two_device_simulator("corrupt-conflicts-fail-closed", "2026-06-01T10:00:00Z");
        let created = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "Doc.nom",
                vec![text_block("p1", "Baseline", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create Doc.nom");
        let entity_id = created.file.entity.id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        let _ = simulator.advance_all_clocks(Duration::from_mins(2));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(
                &entity_id,
                "p1",
                body_update_patch("Local edit must not push"),
            )
            .expect("edit Doc.nom locally");
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "LocalNew.nom",
                vec![text_block(
                    "p1",
                    "Must not push",
                    utc("2026-06-01T10:02:00Z"),
                )],
            ))
            .expect("create LocalNew.nom");
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .create_entity(&document_create_request(
                "RemoteNew.nom",
                vec![text_block(
                    "p1",
                    "Must not pull",
                    utc("2026-06-01T10:02:00Z"),
                )],
            ))
            .expect("create RemoteNew.nom");
        let _ = simulator
            .sync_device("vault-b")
            .expect("push RemoteNew.nom");

        let conflicts_path = simulator
            .device("vault-a")
            .expect("vault-a")
            .vault_state_dir()
            .join("sync")
            .join("conflicts.json");
        fs::create_dir_all(conflicts_path.parent().expect("sync dir")).expect("mkdir sync dir");
        fs::write(&conflicts_path, b"{not-valid-json").expect("corrupt conflicts.json");

        let remote_before = simulator
            .remote()
            .list_objects()
            .expect("list remote before");
        let remote_client_a = simulator.remote().device_client("vault-a");
        let outcome = SyncEngine::new().sync_once(
            simulator.device_mut("vault-a").expect("vault-a").core_mut(),
            &remote_client_a,
        );
        assert!(
            matches!(outcome, Err(SyncError::InvalidStoreData { .. })),
            "corrupt conflicts.json must fail closed with InvalidStoreData, got {outcome:?}"
        );

        let remote_after = simulator
            .remote()
            .list_objects()
            .expect("list remote after");
        assert_eq!(
            remote_after, remote_before,
            "corrupt conflicts.json must trigger zero remote mutations"
        );
        assert!(
            !simulator
                .device("vault-a")
                .expect("vault-a")
                .vault_dir()
                .join("RemoteNew.nom")
                .exists(),
            "corrupt conflicts.json must trigger zero local pulls"
        );
    }

    enum InjectedPutError {
        Interrupted,
        PreconditionFailed,
    }

    struct FailOnPutCallRemote<R> {
        fail_call: u64,
        inner: R,
        mode: InjectedPutError,
        put_calls: AtomicU64,
    }

    impl<R: SyncRemote> SyncRemote for FailOnPutCallRemote<R> {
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
            let call_index = self.put_calls.fetch_add(1, Ordering::SeqCst) + 1;
            if call_index == self.fail_call {
                return match self.mode {
                    InjectedPutError::Interrupted => Err(RemoteError::InterruptedWrite {
                        bytes_written: 0,
                        path: path.to_owned(),
                    }),
                    InjectedPutError::PreconditionFailed => {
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
                };
            }
            self.inner.put_object(path, bytes, condition)
        }

        fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
            self.inner.delete_object(path, expected_etag)
        }

        fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
            self.inner.head_object(path)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    #[test]
    fn local_two_file_swap_preserves_both_entities_on_mid_swap_412_and_interrupted_write() {
        let (_temp, mut simulator) =
            two_device_simulator("local-swap-412-interrupted", "2026-06-01T10:00:00Z");
        let entity_id_1 = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "a.nom",
                vec![text_block("b1", "Entity One", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create a.nom")
            .file
            .entity
            .id;
        let entity_id_2 = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "b.nom",
                vec![text_block("b1", "Entity Two", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create b.nom")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // Part A: Swap a.nom <-> b.nom locally and inject a transient 412 on destination PUT #2.
        {
            let device_a = simulator.device_mut("vault-a").expect("vault-a");
            let _ = device_a
                .move_entity(&entity_id_1, "tmp.nom")
                .expect("a->tmp");
            let _ = device_a.move_entity(&entity_id_2, "a.nom").expect("b->a");
            let _ = device_a.move_entity(&entity_id_1, "b.nom").expect("tmp->b");
        }
        let retry_remote = FailOnPutCallRemote {
            fail_call: 2,
            inner: simulator.remote().device_client("vault-a"),
            mode: InjectedPutError::PreconditionFailed,
            put_calls: AtomicU64::new(0),
        };
        let summary_412 = SyncEngine::new()
            .sync_once(
                simulator.device_mut("vault-a").expect("vault-a").core_mut(),
                &retry_remote,
            )
            .expect("transient 412 mid-swap must recover via bounded CAS retry");
        assert_eq!(summary_412.conflicts, Vec::new());
        let remote_after_412 = simulator.remote().list_objects().expect("remote after 412");
        let remote_paths_after_412: Vec<String> =
            remote_after_412.into_iter().map(|meta| meta.path).collect();
        assert_eq!(
            remote_paths_after_412,
            vec!["a.nom".to_owned(), "b.nom".to_owned()],
            "staging object must be cleaned up after swap commit"
        );
        let _ = simulator
            .sync_device("vault-b")
            .expect("sync vault-b after swap");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
        assert_eq!(
            simulator
                .device("vault-b")
                .expect("vault-b")
                .get_entity(&entity_id_2)
                .expect("E2 at a.nom")
                .relative_path,
            "a.nom"
        );
        assert_eq!(
            simulator
                .device("vault-b")
                .expect("vault-b")
                .get_entity(&entity_id_1)
                .expect("E1 at b.nom")
                .relative_path,
            "b.nom"
        );

        // Part B: Swap back locally and inject InterruptedWrite on PUT #3 (after PUT #2 overwrote
        // a.nom with E1) so remote staging must keep E2 durably present on remote.
        {
            let device_a = simulator.device_mut("vault-a").expect("vault-a");
            let _ = device_a
                .move_entity(&entity_id_2, "tmp.nom")
                .expect("a->tmp");
            let _ = device_a.move_entity(&entity_id_1, "a.nom").expect("b->a");
            let _ = device_a.move_entity(&entity_id_2, "b.nom").expect("tmp->b");
        }
        let interrupted_remote = FailOnPutCallRemote {
            fail_call: 3,
            inner: simulator.remote().device_client("vault-a"),
            mode: InjectedPutError::Interrupted,
            put_calls: AtomicU64::new(0),
        };
        let interrupted = SyncEngine::new().sync_once(
            simulator.device_mut("vault-a").expect("vault-a").core_mut(),
            &interrupted_remote,
        );
        assert!(
            matches!(
                interrupted,
                Err(SyncError::Remote(RemoteError::InterruptedWrite { .. }))
            ),
            "expected InterruptedWrite on PUT #3, got {interrupted:?}"
        );

        let remote_objects = simulator
            .remote()
            .list_objects()
            .expect("list remote after mid-swap interruption");
        assert_eq!(
            remote_objects.len(),
            3,
            "staging copy must remain on remote after partial swap interruption: {remote_objects:?}"
        );
        let mut remote_entity_ids = BTreeSet::new();
        for meta in &remote_objects {
            let obj = simulator
                .remote()
                .get_object(&meta.path)
                .expect("fetch remote object")
                .expect("object exists");
            let text = String::from_utf8(obj.bytes).expect("utf8 .nom");
            let parsed = parse_nom_base_str(&text).expect("valid .nom");
            remote_entity_ids.insert(parsed.entity.id);
        }
        assert!(
            remote_entity_ids.contains(&entity_id_1),
            "E1 must remain present on remote after mid-swap interruption"
        );
        assert!(
            remote_entity_ids.contains(&entity_id_2),
            "E2 must remain durably preserved via remote staging after mid-swap interruption"
        );
    }

    struct MutateBeforePutCallRemote<R> {
        inner: R,
        payload: Vec<u8>,
        put_calls: AtomicU64,
        remote: SimulatedRemote,
        target_path: String,
        trigger_call: u64,
    }

    impl<R: SyncRemote> SyncRemote for MutateBeforePutCallRemote<R> {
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
            let call_index = self.put_calls.fetch_add(1, Ordering::SeqCst) + 1;
            if call_index == self.trigger_call {
                let _ = self
                    .remote
                    .corrupt_remote_object(&self.target_path, self.payload.clone())?;
            }
            self.inner.put_object(path, bytes, condition)
        }

        fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
            self.inner.delete_object(path, expected_etag)
        }

        fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
            self.inner.head_object(path)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    struct FailPut412ThenGetUnavailableRemote<R> {
        fail_put_call: u64,
        failed_put_triggered: AtomicBool,
        inner: R,
        put_calls: AtomicU64,
    }

    impl<R: SyncRemote> SyncRemote for FailPut412ThenGetUnavailableRemote<R> {
        fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
            self.inner.list_objects()
        }

        fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError> {
            if self.failed_put_triggered.load(Ordering::Acquire) {
                return Err(RemoteError::Unavailable {
                    message: format!("injected fetch failure during 412 retry for {path}"),
                });
            }
            self.inner.get_object(path)
        }

        fn put_object(
            &self,
            path: &str,
            bytes: &[u8],
            condition: PutCondition,
        ) -> Result<RemoteEtag, RemoteError> {
            let call_index = self.put_calls.fetch_add(1, Ordering::SeqCst) + 1;
            if call_index == self.fail_put_call {
                self.failed_put_triggered.store(true, Ordering::Release);
                let expected = match condition {
                    PutCondition::IfMatch(etag) => Some(etag),
                    PutCondition::IfNoneMatch => None,
                };
                return Err(RemoteError::PreconditionFailed {
                    actual: None,
                    expected,
                    path: path.to_owned(),
                });
            }
            self.inner.put_object(path, bytes, condition)
        }

        fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError> {
            self.inner.delete_object(path, expected_etag)
        }

        fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
            self.inner.head_object(path)
        }

        fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
            self.inner.sync_generation()
        }
    }

    #[test]
    fn local_three_file_swap_mid_cycle_conflict_and_rollback_preserve_all_entities_without_corruption(
    ) {
        // Part A: Mid-cycle BlockConflict on the 2nd swap destination PUT (`overwritten_count == 1`)
        // must mark all cycle paths handled so Step 4 does not corrupt/clobber already-swapped files.
        {
            let (_temp, mut simulator) = two_device_simulator(
                "local-three-swap-mid-cycle-conflict",
                "2026-06-01T10:00:00Z",
            );
            let entity_id_a = simulator
                .device_mut("vault-a")
                .expect("vault-a")
                .create_entity(&document_create_request(
                    "a.nom",
                    vec![text_block("b1", "Entity A", utc("2026-06-01T10:00:00Z"))],
                ))
                .expect("create a.nom")
                .file
                .entity
                .id;
            let entity_id_b = simulator
                .device_mut("vault-a")
                .expect("vault-a")
                .create_entity(&document_create_request(
                    "b.nom",
                    vec![text_block("b1", "Entity B", utc("2026-06-01T10:00:00Z"))],
                ))
                .expect("create b.nom")
                .file
                .entity
                .id;
            let entity_id_c = simulator
                .device_mut("vault-a")
                .expect("vault-a")
                .create_entity(&document_create_request(
                    "c.nom",
                    vec![text_block("b1", "Entity C", utc("2026-06-01T10:00:00Z"))],
                ))
                .expect("create c.nom")
                .file
                .entity
                .id;
            let _ = simulator.sync_device("vault-a").expect("push init");
            let _ = simulator.sync_device("vault-b").expect("pull init");

            // Prepare conflicting edit for Entity B on vault-b (without syncing vault-b).
            let _ = simulator.advance_all_clocks(Duration::from_mins(2));
            let _ = simulator
                .device_mut("vault-b")
                .expect("vault-b")
                .update_block(&entity_id_b, "b1", body_update_patch("Remote conflict B"))
                .expect("edit B on vault-b");
            let conflicting_remote_b = simulator
                .device("vault-b")
                .expect("vault-b")
                .read_vault_file_bytes("b.nom")
                .expect("read remote conflicting B bytes");

            // On vault-a, edit Entity B locally and rotate a.nom -> b.nom -> c.nom -> a.nom.
            let _ = simulator.advance_all_clocks(Duration::from_mins(1));
            {
                let device_a = simulator.device_mut("vault-a").expect("vault-a");
                let _ = device_a
                    .update_block(&entity_id_b, "b1", body_update_patch("Local conflict B"))
                    .expect("edit B on vault-a");
                let _ = device_a
                    .move_entity(&entity_id_a, "tmp_swap.nom")
                    .expect("a->tmp");
                let _ = device_a.move_entity(&entity_id_c, "a.nom").expect("c->a");
                let _ = device_a.move_entity(&entity_id_b, "c.nom").expect("b->c");
                let _ = device_a.move_entity(&entity_id_a, "b.nom").expect("tmp->b");
            }

            // PUT #1 stages E1 (`sync-swap-*`); PUT #2 commits E3 to `a.nom` (`overwritten_count == 1`);
            // before PUT #3 (`c.nom`), inject conflicting E2 bytes at `c.nom` so PUT #3 hits 412 -> BlockConflict.
            let conflict_remote = MutateBeforePutCallRemote {
                inner: simulator.remote().device_client("vault-a"),
                payload: conflicting_remote_b,
                put_calls: AtomicU64::new(0),
                remote: simulator.remote().clone(),
                target_path: "c.nom".to_owned(),
                trigger_call: 3,
            };
            let summary = SyncEngine::with_config(SyncEngineConfig {
                escalate_concurrent_block_edits: true,
                ..SyncEngineConfig::default()
            })
            .sync_once(
                simulator.device_mut("vault-a").expect("vault-a").core_mut(),
                &conflict_remote,
            )
            .expect("mid-cycle conflict must abort swap cleanly without error");

            assert_eq!(
                summary.conflicts.len(),
                1,
                "expected exactly one BlockConflict with zero phantom Step-4 conflicts: {summary:?}"
            );
            assert_eq!(
                summary.conflicts[0].kind,
                ConflictKind::BlockContentConflict
            );
            assert!(
                summary.pushed.is_empty() && summary.pulled.is_empty(),
                "handled cycle paths must not be re-processed in Step 4: {summary:?}"
            );
            assert_integrity(&simulator, "vault-a");
            assert_eq!(
                simulator
                    .device("vault-a")
                    .expect("vault-a")
                    .get_entity(&entity_id_a)
                    .expect("E1 on vault-a")
                    .relative_path,
                "b.nom"
            );
            assert_eq!(
                simulator
                    .device("vault-a")
                    .expect("vault-a")
                    .get_entity(&entity_id_b)
                    .expect("E2 on vault-a")
                    .relative_path,
                "c.nom"
            );
            assert_eq!(
                simulator
                    .device("vault-a")
                    .expect("vault-a")
                    .get_entity(&entity_id_c)
                    .expect("E3 on vault-a")
                    .relative_path,
                "a.nom"
            );

            // Because `a.nom` was overwritten by E3, staging must remain on remote to keep E1 durable.
            let remote_objects = simulator
                .remote()
                .list_objects()
                .expect("list remote after mid-cycle conflict");
            assert!(
                remote_objects
                    .iter()
                    .any(|meta| meta.path.contains("sync-swap-")),
                "staging copy must remain on remote when overwritten_count > 0: {remote_objects:?}"
            );
            let mut remote_entity_ids = BTreeSet::new();
            for meta in &remote_objects {
                let object = simulator
                    .remote()
                    .get_object(&meta.path)
                    .expect("fetch remote object")
                    .expect("remote object exists");
                let text = String::from_utf8(object.bytes).expect("utf8 .nom");
                let parsed = parse_nom_base_str(&text).expect("valid .nom");
                remote_entity_ids.insert(parsed.entity.id);
            }
            assert_eq!(
                remote_entity_ids,
                BTreeSet::from([entity_id_a, entity_id_b, entity_id_c]),
                "all 3 entities must stay durably preserved on remote after mid-cycle conflict"
            );
        }

        // Part B: Mid-cycle rollback on the 2nd swap destination PUT (`overwritten_count == 1`)
        // must mark all cycle paths handled and preserve every entity without corruption.
        {
            let (_temp, mut simulator) = two_device_simulator(
                "local-three-swap-mid-cycle-rollback",
                "2026-06-01T10:00:00Z",
            );
            let entity_id_a = simulator
                .device_mut("vault-a")
                .expect("vault-a")
                .create_entity(&document_create_request(
                    "a.nom",
                    vec![text_block("b1", "Entity A", utc("2026-06-01T10:00:00Z"))],
                ))
                .expect("create a.nom")
                .file
                .entity
                .id;
            let entity_id_b = simulator
                .device_mut("vault-a")
                .expect("vault-a")
                .create_entity(&document_create_request(
                    "b.nom",
                    vec![text_block("b1", "Entity B V1", utc("2026-06-01T10:00:00Z"))],
                ))
                .expect("create b.nom")
                .file
                .entity
                .id;
            let entity_id_c = simulator
                .device_mut("vault-a")
                .expect("vault-a")
                .create_entity(&document_create_request(
                    "c.nom",
                    vec![text_block("b1", "Entity C", utc("2026-06-01T10:00:00Z"))],
                ))
                .expect("create c.nom")
                .file
                .entity
                .id;
            let _ = simulator.sync_device("vault-a").expect("push V1");
            let _ = simulator.sync_device("vault-b").expect("pull V1");
            let regressed_b_v1_bytes = simulator
                .remote()
                .get_object("b.nom")
                .expect("fetch V1 B")
                .expect("V1 B exists")
                .bytes;

            // Advance Entity B to V2 and sync cleanly so V1 timestamp is strictly older than baseline.
            let _ = simulator.advance_all_clocks(Duration::from_mins(5));
            let _ = simulator
                .device_mut("vault-a")
                .expect("vault-a")
                .update_block(&entity_id_b, "b1", body_update_patch("Entity B V2"))
                .expect("update B to V2");
            let _ = simulator.sync_device("vault-a").expect("push V2");
            let _ = simulator.sync_device("vault-b").expect("pull V2");

            // Rotate a.nom -> b.nom -> c.nom -> a.nom on vault-a.
            {
                let device_a = simulator.device_mut("vault-a").expect("vault-a");
                let _ = device_a
                    .move_entity(&entity_id_a, "tmp_swap.nom")
                    .expect("a->tmp");
                let _ = device_a.move_entity(&entity_id_c, "a.nom").expect("c->a");
                let _ = device_a.move_entity(&entity_id_b, "c.nom").expect("b->c");
                let _ = device_a.move_entity(&entity_id_a, "b.nom").expect("tmp->b");
            }

            let rollback_remote = MutateBeforePutCallRemote {
                inner: simulator.remote().device_client("vault-a"),
                payload: regressed_b_v1_bytes,
                put_calls: AtomicU64::new(0),
                remote: simulator.remote().clone(),
                target_path: "c.nom".to_owned(),
                trigger_call: 3,
            };
            let summary = SyncEngine::new()
                .sync_once(
                    simulator.device_mut("vault-a").expect("vault-a").core_mut(),
                    &rollback_remote,
                )
                .expect("mid-cycle rollback must record conflict and abort swap cleanly");

            assert_eq!(
                summary.conflicts.len(),
                1,
                "expected exactly one SyncGenerationRollback conflict: {summary:?}"
            );
            assert_eq!(
                summary.conflicts[0].kind,
                ConflictKind::SyncGenerationRollback
            );
            assert!(
                summary.pushed.is_empty() && summary.pulled.is_empty(),
                "handled cycle paths must not trigger extra Step-4 mutations: {summary:?}"
            );
            assert_integrity(&simulator, "vault-a");
            assert_eq!(
                simulator
                    .device("vault-a")
                    .expect("vault-a")
                    .get_entity(&entity_id_b)
                    .expect("E2 preserved at c.nom")
                    .relative_path,
                "c.nom"
            );

            let remote_objects = simulator
                .remote()
                .list_objects()
                .expect("list remote after mid-cycle rollback");
            let mut remote_entity_ids = BTreeSet::new();
            for meta in &remote_objects {
                let object = simulator
                    .remote()
                    .get_object(&meta.path)
                    .expect("fetch remote object")
                    .expect("remote object exists");
                let text = String::from_utf8(object.bytes).expect("utf8 .nom");
                let parsed = parse_nom_base_str(&text).expect("valid .nom");
                remote_entity_ids.insert(parsed.entity.id);
            }
            assert_eq!(
                remote_entity_ids,
                BTreeSet::from([entity_id_a, entity_id_b, entity_id_c]),
                "all 3 entities must stay durably present on remote after mid-cycle rollback"
            );
        }
    }

    #[test]
    fn local_three_file_swap_initial_member_transport_error_cleans_staging_without_leak() {
        let (_temp, mut simulator) = two_device_simulator(
            "local-three-swap-initial-transport-error",
            "2026-06-01T10:00:00Z",
        );
        let entity_id_a = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "a.nom",
                vec![text_block("b1", "Entity A", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create a.nom")
            .file
            .entity
            .id;
        let entity_id_b = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "b.nom",
                vec![text_block("b1", "Entity B", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create b.nom")
            .file
            .entity
            .id;
        let entity_id_c = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "c.nom",
                vec![text_block("b1", "Entity C", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create c.nom")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("vault-a").expect("push init");
        let _ = simulator.sync_device("vault-b").expect("pull init");

        // Rotate a.nom -> b.nom -> c.nom -> a.nom on vault-a.
        {
            let device_a = simulator.device_mut("vault-a").expect("vault-a");
            let _ = device_a
                .move_entity(&entity_id_a, "tmp_swap.nom")
                .expect("a->tmp");
            let _ = device_a.move_entity(&entity_id_c, "a.nom").expect("c->a");
            let _ = device_a.move_entity(&entity_id_b, "c.nom").expect("b->c");
            let _ = device_a.move_entity(&entity_id_a, "b.nom").expect("tmp->b");
        }

        // Part A: Direct transport error on PUT #2 (initial cycle member, overwritten_count == 0)
        // MUST delete the temporary `sync-swap-*` staging object before returning Err.
        let put_fail_remote = FailOnPutCallRemote {
            fail_call: 2,
            inner: simulator.remote().device_client("vault-a"),
            mode: InjectedPutError::Interrupted,
            put_calls: AtomicU64::new(0),
        };
        let put_error = SyncEngine::new().sync_once(
            simulator.device_mut("vault-a").expect("vault-a").core_mut(),
            &put_fail_remote,
        );
        assert!(
            matches!(
                put_error,
                Err(SyncError::Remote(RemoteError::InterruptedWrite { .. }))
            ),
            "expected InterruptedWrite on initial member PUT #2, got {put_error:?}"
        );
        let remote_paths_after_put_error: Vec<String> = simulator
            .remote()
            .list_objects()
            .expect("list remote after PUT #2 error")
            .into_iter()
            .map(|meta| meta.path)
            .collect();
        assert_eq!(
            remote_paths_after_put_error,
            vec!["a.nom".to_owned(), "b.nom".to_owned(), "c.nom".to_owned()],
            "zero sync-swap-* staging files may leak after initial-member PUT transport error"
        );

        // Part B: 412 on PUT #2 followed by transport error on `fetch_remote` (`overwritten_count == 0`)
        // MUST also delete `sync-swap-*` before returning Err.
        let fetch_fail_remote = FailPut412ThenGetUnavailableRemote {
            fail_put_call: 2,
            failed_put_triggered: AtomicBool::new(false),
            inner: simulator.remote().device_client("vault-a"),
            put_calls: AtomicU64::new(0),
        };
        let fetch_error = SyncEngine::new().sync_once(
            simulator.device_mut("vault-a").expect("vault-a").core_mut(),
            &fetch_fail_remote,
        );
        assert!(
            matches!(
                fetch_error,
                Err(SyncError::Remote(RemoteError::Unavailable { .. }))
            ),
            "expected Unavailable from 412-retry fetch_remote, got {fetch_error:?}"
        );
        let remote_paths_after_fetch_error: Vec<String> = simulator
            .remote()
            .list_objects()
            .expect("list remote after 412-retry fetch error")
            .into_iter()
            .map(|meta| meta.path)
            .collect();
        assert_eq!(
            remote_paths_after_fetch_error,
            vec!["a.nom".to_owned(), "b.nom".to_owned(), "c.nom".to_owned()],
            "zero sync-swap-* staging files may leak after initial-member 412-retry fetch error"
        );

        // Follow-up clean sync must execute the 3-file swap cleanly and converge both vaults.
        let converged = simulator
            .sync_device("vault-a")
            .expect("follow-up clean 3-file swap");
        assert_eq!(converged.conflicts, Vec::new());
        let _ = simulator
            .sync_device("vault-b")
            .expect("vault-b pulls converged 3-file swap");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
        let final_remote_paths: Vec<String> = simulator
            .remote()
            .list_objects()
            .expect("final remote listing")
            .into_iter()
            .map(|meta| meta.path)
            .collect();
        assert_eq!(
            final_remote_paths,
            vec!["a.nom".to_owned(), "b.nom".to_owned(), "c.nom".to_owned()],
            "final remote listing must contain zero leaked staging files"
        );
    }

    #[test]
    fn anchored_rollback_retains_remote_path_and_remote_bytes_after_prior_probe() {
        let (_temp, mut simulator) =
            two_device_simulator("anchored-rollback-retains-remote", "2026-06-01T10:00:00Z");
        let entity_id_1 = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "ZzzAnchor.nom",
                vec![text_block("p1", "Anchor V1", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create ZzzAnchor.nom")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("vault-a").expect("push V1");
        let _ = simulator.sync_device("vault-b").expect("pull V1");
        let snapshot_v1 = simulator
            .capture_remote_snapshot()
            .expect("capture remote snapshot V1");

        let _ = simulator.advance_all_clocks(Duration::from_mins(2));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "AaaProbe.nom",
                vec![text_block(
                    "p1",
                    "Added after V1",
                    utc("2026-06-01T10:02:00Z"),
                )],
            ))
            .expect("create AaaProbe.nom");
        let _ = simulator.sync_device("vault-a").expect("push AaaProbe");
        let _ = simulator.sync_device("vault-b").expect("pull AaaProbe");

        let _ = simulator.advance_all_clocks(Duration::from_mins(2));
        {
            let device_b = simulator.device_mut("vault-b").expect("vault-b");
            let _ = device_b
                .move_entity(&entity_id_1, "RemoteZzz.nom")
                .expect("move on vault-b");
            let _ = device_b
                .update_block(&entity_id_1, "p1", body_update_patch("Anchor Remote V2"))
                .expect("edit on vault-b");
        }
        let _ = simulator.sync_device("vault-b").expect("push RemoteZzz");

        {
            let device_a = simulator.device_mut("vault-a").expect("vault-a");
            let _ = device_a
                .move_entity(&entity_id_1, "LocalZzz.nom")
                .expect("move on vault-a");
            let _ = device_a
                .update_block(&entity_id_1, "p1", body_update_patch("Anchor Local V2"))
                .expect("edit on vault-a");
        }
        let divergent = simulator
            .sync_device("vault-a")
            .expect("detect PathConflict");
        let div_conflict = divergent
            .conflicts
            .iter()
            .find(|report| report.kind == ConflictKind::PathConflict)
            .expect("PathConflict conflict")
            .clone();

        let div_detail = simulator
            .device("vault-a")
            .expect("vault-a")
            .core()
            .get_sync_conflict(&div_conflict.conflict_id)
            .expect("get DivergentMove detail");
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: div_conflict.conflict_id,
                expected_revision: div_detail.current_local_revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("resolve DivergentMove with KeepLocal to create anchored baseline");

        // Roll remote back to V1: AaaProbe.nom and RemoteZzz.nom vanish while ZzzAnchor.nom returns.
        simulator
            .restore_remote_snapshot(&snapshot_v1)
            .expect("restore V1 snapshot");

        let rollback_summary = simulator
            .sync_device("vault-a")
            .expect("sync vault-a under rollback");
        let anchor_conflict = rollback_summary
            .conflicts
            .iter()
            .find(|report| {
                report.kind == ConflictKind::SyncGenerationRollback
                    && report.entity_id.as_deref() == Some(entity_id_1.as_str())
            })
            .expect("anchored SyncGenerationRollback conflict must be recorded");
        assert_eq!(
            anchor_conflict.remote_path.as_deref(),
            Some("ZzzAnchor.nom"),
            "anchored rollback must retain remote_path after prior probe: {anchor_conflict:?}"
        );
        assert!(
            anchor_conflict.remote_revision.is_some(),
            "anchored rollback must retain remote_revision: {anchor_conflict:?}"
        );

        let rollback_detail = simulator
            .device("vault-a")
            .expect("vault-a")
            .core()
            .get_sync_conflict(&anchor_conflict.conflict_id)
            .expect("load anchored rollback conflict detail");
        assert!(
            rollback_detail.remote.exists,
            "anchored rollback detail must expose remote bytes"
        );
        assert!(
            rollback_detail
                .remote
                .text
                .as_deref()
                .is_some_and(|text| text.contains("Anchor V1")),
            "anchored rollback remote blob must contain V1 content: {:?}",
            rollback_detail.remote.text
        );
        assert_eq!(
            block_body_text(
                &simulator
                    .device("vault-a")
                    .expect("vault-a")
                    .get_entity(&entity_id_1)
                    .expect("LocalZzz preserved")
                    .file
                    .entity
                    .blocks[0]
            ),
            Some("Anchor Local V2")
        );
    }

    #[test]
    fn same_cycle_duplicate_remote_entity_id_retains_local_revision_and_blob() {
        let (_temp, mut simulator) =
            two_device_simulator("same-cycle-dup-remote-id", "2026-06-01T10:00:00Z");
        let entity_id = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "a.nom",
                vec![text_block("p1", "Original A", utc("2026-06-01T10:00:00Z"))],
            ))
            .expect("create a.nom")
            .file
            .entity
            .id;
        let _ = simulator.sync_device("vault-a").expect("push a.nom");

        // Place a second remote file carrying the same entity ID so fresh vault-b pulls `a.nom`
        // and detects `b.nom` as a DuplicateEntityId conflict within the very same sync cycle.
        let remote_a = simulator
            .remote()
            .get_object("a.nom")
            .expect("get remote a.nom")
            .expect("a.nom exists");
        let dup_text = String::from_utf8(remote_a.bytes)
            .expect("utf8 a.nom")
            .replace("Original A", "Duplicate B");
        let _ = simulator
            .remote()
            .put_object("b.nom", dup_text.as_bytes(), PutCondition::IfNoneMatch)
            .expect("put duplicate b.nom on remote");

        let summary_b = simulator
            .sync_device("vault-b")
            .expect("sync fresh vault-b");
        assert!(summary_b.pulled.contains(&"a.nom".to_owned()));
        let dup_conflict = summary_b
            .conflicts
            .iter()
            .find(|report| {
                report.kind == ConflictKind::DuplicateEntityId && report.relative_path == "b.nom"
            })
            .expect("DuplicateEntityId conflict for b.nom");
        assert_eq!(dup_conflict.entity_id.as_deref(), Some(entity_id.as_str()));
        assert_eq!(dup_conflict.local_path.as_deref(), Some("a.nom"));
        assert!(
            dup_conflict.local_revision.is_some(),
            "same-cycle DuplicateEntityId must capture local_revision from newly pulled a.nom: {dup_conflict:?}"
        );

        let detail = simulator
            .device("vault-b")
            .expect("vault-b")
            .core()
            .get_sync_conflict(&dup_conflict.conflict_id)
            .expect("get duplicate conflict detail");
        assert!(detail.local.exists);
        assert!(
            detail
                .local
                .text
                .as_deref()
                .is_some_and(|text| text.contains("Original A")),
            "local blob must contain pulled a.nom content: {:?}",
            detail.local.text
        );
        assert!(
            detail
                .remote
                .text
                .as_deref()
                .is_some_and(|text| text.contains("Duplicate B")),
            "remote blob must contain conflicting b.nom content: {:?}",
            detail.remote.text
        );
    }

    #[test]
    fn large_folder_move_and_overlapping_chain_converge_in_topological_order() {
        const FOLDER_FILES: usize = 60;
        const CHAIN_FILES: usize = 20;
        const TOTAL_FILES: usize = FOLDER_FILES + CHAIN_FILES;

        let (_temp, mut simulator) =
            two_device_simulator("large-folder-and-chain", "2026-06-01T10:00:00Z");
        let mut folder_ids = Vec::with_capacity(FOLDER_FILES);
        for index in 0..FOLDER_FILES {
            let id = simulator
                .device_mut("vault-a")
                .expect("vault-a")
                .create_entity(&document_create_request(
                    &format!("folder-a/item-{index:02}.nom"),
                    vec![text_block(
                        "p1",
                        &format!("Folder item {index}"),
                        utc("2026-06-01T10:00:00Z"),
                    )],
                ))
                .expect("create folder item")
                .file
                .entity
                .id;
            folder_ids.push(id);
        }
        let mut chain_ids = Vec::with_capacity(CHAIN_FILES);
        for index in 0..CHAIN_FILES {
            let id = simulator
                .device_mut("vault-a")
                .expect("vault-a")
                .create_entity(&document_create_request(
                    &format!("chain/n{index:02}.nom"),
                    vec![text_block(
                        "p1",
                        &format!("Chain node {index}"),
                        utc("2026-06-01T10:00:00Z"),
                    )],
                ))
                .expect("create chain node")
                .file
                .entity
                .id;
            chain_ids.push(id);
        }
        let _ = simulator.sync_device("vault-a").expect("push initial 80");
        let _ = simulator.sync_device("vault-b").expect("pull initial 80");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // Part A: Local folder move + overlapping forward chain shift on vault-a.
        {
            let device_a = simulator.device_mut("vault-a").expect("vault-a");
            let _ = device_a
                .core_mut()
                .move_folder("folder-a", "folder-b")
                .expect("move folder-a -> folder-b");
            for index in (0..CHAIN_FILES).rev() {
                let _ = device_a
                    .move_entity(&chain_ids[index], &format!("chain/n{:02}.nom", index + 1))
                    .expect("shift chain forward");
            }
        }
        let push_moves = simulator
            .sync_device("vault-a")
            .expect("push 80 local moves");
        assert_eq!(push_moves.conflicts, Vec::new());
        assert_eq!(push_moves.moved_remote.len(), TOTAL_FILES);

        let pull_moves = simulator
            .sync_device("vault-b")
            .expect("pull 80 remote moves");
        assert_eq!(pull_moves.conflicts, Vec::new());
        assert_eq!(pull_moves.moved_local.len(), TOTAL_FILES);
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
        for (index, id) in folder_ids.iter().enumerate() {
            assert_eq!(
                simulator
                    .device("vault-b")
                    .expect("vault-b")
                    .get_entity(id)
                    .expect("folder entity on B")
                    .relative_path,
                format!("folder-b/item-{index:02}.nom")
            );
        }
        for (index, id) in chain_ids.iter().enumerate() {
            assert_eq!(
                simulator
                    .device("vault-b")
                    .expect("vault-b")
                    .get_entity(id)
                    .expect("chain entity on B")
                    .relative_path,
                format!("chain/n{:02}.nom", index + 1)
            );
        }

        // Part B: Reverse direction from vault-b back to vault-a (folder-b -> folder-c + chain shift down).
        {
            let device_b = simulator.device_mut("vault-b").expect("vault-b");
            let _ = device_b
                .core_mut()
                .move_folder("folder-b", "folder-c")
                .expect("move folder-b -> folder-c");
            for (index, chain_id) in chain_ids.iter().enumerate() {
                let _ = device_b
                    .move_entity(chain_id, &format!("chain/n{index:02}.nom"))
                    .expect("shift chain backward");
            }
        }
        let push_b = simulator
            .sync_device("vault-b")
            .expect("push 80 moves from vault-b");
        assert_eq!(push_b.conflicts, Vec::new());
        assert_eq!(push_b.moved_remote.len(), TOTAL_FILES);

        let pull_a = simulator
            .sync_device("vault-a")
            .expect("pull 80 moves on vault-a");
        assert_eq!(pull_a.conflicts, Vec::new());
        assert_eq!(pull_a.moved_local.len(), TOTAL_FILES);
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
        for (index, id) in folder_ids.iter().enumerate() {
            assert_eq!(
                simulator
                    .device("vault-a")
                    .expect("vault-a")
                    .get_entity(id)
                    .expect("folder entity on A")
                    .relative_path,
                format!("folder-c/item-{index:02}.nom")
            );
        }
        for (index, id) in chain_ids.iter().enumerate() {
            assert_eq!(
                simulator
                    .device("vault-a")
                    .expect("vault-a")
                    .get_entity(id)
                    .expect("chain entity on A")
                    .relative_path,
                format!("chain/n{index:02}.nom")
            );
        }
    }
}
