// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic local synchronization simulator stress-test suite covering all 11 critical
//! multi-device synchronization scenarios against `NOM Sync 1.0.0`, `CoreApi`, `MutationCoordinator`,
//! `SQLite` `IndexHealthStatus`, `SyncRemote`, and `SimulatedRemote`.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    use stratomicon_core::{
        ArgumentToken, BlockMember, BlockNode, BlockUpdatePatch, CoreError, CreateEntityRequest,
        DeviceConfig, FieldNode, IndexHealthStatus, NewBlockInput, NomBaseErrorCode,
        NomUtcTimestamp, ReadFailureMode, RemoteError, RemoteOperationRecord, SimulatorError,
        SyncConflictKind, SyncRemote, SyncSimulator, WriteFailureMode,
        MILESTONE_FUTURE_VAULT_SYNC_SPEC, MILESTONE_STEP_18_MERGE_ENGINE,
    };

    static SIM_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn repo_core_plugins_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
    }

    /// RAII temporary workspace directory using a deterministic process-local sequence (zero wall-clock).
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

    /// Scenario 01: Concurrent edits to the same block on Vault A and Vault B.
    ///
    /// Directly verifies `NOM-SYNC-003`/`005` strict timestamp isolation and CAS push, and asserts the
    /// Step 18 Merge Engine handoff (`ConcurrentBlockEdit` -> `NOM-SYNC-013`).
    #[test]
    fn scenario_01_concurrent_same_block_edit_preserves_isolation_and_flags_step_18_merge() {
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

        // Advance 60s -> Vault A edits `intro`.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(&entity_id, "intro", body_update_patch("Edit from Vault A"))
            .expect("update intro on vault-a");

        // Advance 60s -> Vault B concurrently edits the same `intro` block before syncing.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(&entity_id, "intro", body_update_patch("Edit from Vault B"))
            .expect("update intro on vault-b");

        // Verify NOM-SYNC-003/005 strict isolation on both vaults before sync.
        let detail_a = simulator
            .device("vault-a")
            .expect("vault-a")
            .get_entity(&entity_id)
            .expect("load A");
        let detail_b = simulator
            .device("vault-b")
            .expect("vault-b")
            .get_entity(&entity_id)
            .expect("load B");
        assert_eq!(detail_a.file.entity.modified, utc("2026-06-01T10:00:00Z"));
        assert_eq!(
            detail_a.file.entity.blocks[0].modified,
            Some(utc("2026-06-01T10:01:00Z"))
        );
        assert_eq!(
            detail_a.file.entity.blocks[1].modified,
            Some(utc("2026-06-01T10:00:00Z"))
        );
        assert_eq!(detail_b.file.entity.modified, utc("2026-06-01T10:00:00Z"));
        assert_eq!(
            detail_b.file.entity.blocks[0].modified,
            Some(utc("2026-06-01T10:02:00Z"))
        );

        // Vault A pushes first cleanly; Vault B detects concurrent block edit and withholds overwrite.
        let push_a2 = simulator.sync_device("vault-a").expect("vault-a push edit");
        assert_eq!(push_a2.pushed, vec!["Notes/Roadmap.nom"]);

        let sync_b = simulator
            .sync_device("vault-b")
            .expect("vault-b sync detects conflict");
        assert!(sync_b.has_unresolved_conflicts());
        assert!(
            sync_b.handoffs.iter().any(|handoff| {
                handoff.owner_milestone == MILESTONE_STEP_18_MERGE_ENGINE
                    && handoff.spec_reference.contains("NOM-SYNC-013")
                    && matches!(
                        &handoff.conflict,
                        SyncConflictKind::ConcurrentBlockEdit {
                            block_id,
                            entity_id: conflict_entity,
                            relative_path,
                        } if block_id == "intro"
                            && conflict_entity == &entity_id
                            && relative_path == "Notes/Roadmap.nom"
                    )
            }),
            "expected Step 18 ConcurrentBlockEdit handoff, got: {:?}",
            sync_b.handoffs
        );

        // Neither vault lost local edits or degraded SQLite.
        let after_b = simulator
            .device("vault-b")
            .expect("vault-b")
            .get_entity(&entity_id)
            .expect("vault-b entity intact");
        assert_eq!(
            block_body_text(&after_b.file.entity.blocks[0]),
            Some("Edit from Vault B")
        );
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    /// Scenario 02: Concurrent delete (with tombstone) on Vault A and edit on Vault B for the same block.
    ///
    /// Directly verifies `NOM-SYNC-007` tombstone creation and `NOM-SYNC-011` `DeletionConflict` screening.
    #[test]
    fn scenario_02_concurrent_delete_and_edit_same_block_raises_nom_sync_011_deletion_conflict() {
        let (_temp, mut simulator) = two_device_simulator("s02", "2026-06-01T10:00:00Z");
        let created = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "Spec.nom",
                vec![
                    text_block("intro", "Original intro", utc("2026-06-01T10:00:00Z")),
                    text_block("notes", "Keep me", utc("2026-06-01T10:00:00Z")),
                ],
            ))
            .expect("create entity");
        let entity_id = created.file.entity.id.clone();

        let _ = simulator.sync_device("vault-a").expect("push initial");
        let _ = simulator.sync_device("vault-b").expect("pull initial");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // Vault A deletes `intro` at 10:02:00Z (records NOM-SYNC-007 tombstone).
        let _ = simulator.advance_all_clocks(Duration::from_mins(2));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .delete_block(&entity_id, "intro")
            .expect("delete intro on vault-a");

        let detail_a = simulator
            .device("vault-a")
            .expect("vault-a")
            .get_entity(&entity_id)
            .expect("load vault-a");
        assert_eq!(detail_a.file.entity.modified, utc("2026-06-01T10:02:00Z"));
        assert_eq!(detail_a.file.deleted.len(), 1);
        assert_eq!(detail_a.file.deleted[0].block_id, "intro");
        assert_eq!(
            detail_a.file.deleted[0].deleted_at,
            utc("2026-06-01T10:02:00Z")
        );

        // Vault B concurrently edits `intro` at 10:05:00Z.
        let _ = simulator.advance_all_clocks(Duration::from_mins(3));
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(&entity_id, "intro", body_update_patch("Important B edit"))
            .expect("edit intro on vault-b");

        let _ = simulator.sync_device("vault-a").expect("push deletion");
        let sync_b = simulator
            .sync_device("vault-b")
            .expect("sync vault-b detects deletion conflict");
        assert!(
            sync_b.handoffs.iter().any(|handoff| {
                handoff.owner_milestone == MILESTONE_STEP_18_MERGE_ENGINE
                    && handoff.spec_reference == "NOM-SYNC-011"
                    && matches!(
                        &handoff.conflict,
                        SyncConflictKind::DeletionConflict {
                            block_ids,
                            entity_id: conflict_entity,
                            relative_path,
                        } if block_ids == &vec!["intro".to_owned()]
                            && conflict_entity == &entity_id
                            && relative_path == "Spec.nom"
                    )
            }),
            "expected NOM-SYNC-011 DeletionConflict for ['intro'], got: {:?}",
            sync_b.handoffs
        );

        // Vault B's live edit MUST remain intact until explicit Keep/Delete resolution in Step 18.
        let after_b = simulator
            .device("vault-b")
            .expect("vault-b")
            .get_entity(&entity_id)
            .expect("vault-b intact");
        assert_eq!(after_b.file.entity.blocks.len(), 2);
        assert_eq!(
            block_body_text(&after_b.file.entity.blocks[0]),
            Some("Important B edit")
        );
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    /// Scenario 03: Moving and renaming the same entity on one device (converges) and concurrently on
    /// two devices (flags `EntityPathDivergence` without duplicating IDs or corrupting `SQLite`).
    #[test]
    fn scenario_03_move_and_rename_same_entity_handles_single_sided_and_flags_path_divergence() {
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
        assert_eq!(push_move.pushed, vec!["Archive/Plan-v1.nom"]);
        assert_eq!(push_move.deleted_remote, vec!["Notes/Plan.nom"]);

        let pull_move = simulator.sync_device("vault-b").expect("pull move");
        assert_eq!(pull_move.pulled, vec!["Archive/Plan-v1.nom"]);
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

        // Part B: Concurrent move/rename of the same entity_id to distinct paths on A and B.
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
            .expect("sync B detects path divergence");
        assert!(
            sync_b.conflicts.iter().any(|conflict| matches!(
                conflict,
                SyncConflictKind::EntityPathDivergence {
                    entity_id: conflict_entity,
                    local_path,
                    remote_path,
                } if conflict_entity == &entity_id
                    && local_path == "TeamB/Plan-B.nom"
                    && remote_path == "TeamA/Plan-A.nom"
            )),
            "expected EntityPathDivergence, got: {:?}",
            sync_b.conflicts
        );
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    /// Scenario 04: Clock skew across 3 devices (Vault B 2h behind, Vault C 2h ahead of Vault A).
    ///
    /// Directly verifies `NOM-SYNC-005` monotonic `+1s` advancement, `NOM-SYNC-007` monotonic tombstone
    /// timestamp, `NOM-SYNC-008` negative-difference safety, and full 3-vault convergence.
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

        assert_eq!(
            simulator.device("vault-b").expect("b").clock().now_utc(),
            utc("2026-06-01T08:00:00Z")
        );
        assert_eq!(
            simulator.device("vault-c").expect("c").clock().now_utc(),
            utc("2026-06-01T12:00:00Z")
        );

        let created = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "Skewed.nom",
                vec![
                    text_block("alpha", "Initial alpha", utc("2026-06-01T10:00:00Z")),
                    text_block("beta", "Initial beta", utc("2026-06-01T10:00:00Z")),
                ],
            ))
            .expect("create entity on vault-a");
        let entity_id = created.file.entity.id.clone();

        let _ = simulator.sync_device("vault-a").expect("push A");
        let _ = simulator.sync_device("vault-b").expect("pull B");
        let _ = simulator.sync_device("vault-c").expect("pull C");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
        assert_vaults_converged(&simulator, "vault-a", "vault-c");

        // Vault B's local clock reads 08:00:00Z (2h behind 10:00:00Z).
        // Editing `alpha` MUST advance alpha.modified monotonically to 10:00:01Z (NOM-SYNC-005).
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(
                &entity_id,
                "alpha",
                body_update_patch("Updated by skewed B"),
            )
            .expect("edit alpha on skewed vault-b");

        let after_edit = simulator
            .device("vault-b")
            .expect("vault-b")
            .get_entity(&entity_id)
            .expect("load after skewed edit");
        assert_eq!(after_edit.file.entity.modified, utc("2026-06-01T10:00:00Z"));
        assert_eq!(
            after_edit.file.entity.blocks[0].modified,
            Some(utc("2026-06-01T10:00:01Z"))
        );

        // Deleting `beta` on skewed Vault B MUST stamp deleted_at = 10:00:01Z (NOM-SYNC-007 #3).
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .delete_block(&entity_id, "beta")
            .expect("delete beta on skewed vault-b");

        // A subsequent save on Vault B while now_utc (08:00:00Z) < deleted_at (10:00:01Z) MUST keep
        // the tombstone active rather than expiring it early due to negative difference (NOM-SYNC-008 #2).
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(
                &entity_id,
                "alpha",
                body_update_patch("Second edit by skewed B"),
            )
            .expect("second edit on skewed vault-b");

        let after_second_save = simulator
            .device("vault-b")
            .expect("vault-b")
            .get_entity(&entity_id)
            .expect("load after second skewed edit");
        assert_eq!(
            after_second_save.file.entity.blocks[0].modified,
            Some(utc("2026-06-01T10:00:02Z"))
        );
        assert_eq!(after_second_save.file.deleted.len(), 1);
        assert_eq!(after_second_save.file.deleted[0].block_id, "beta");
        assert_eq!(
            after_second_save.file.deleted[0].deleted_at,
            utc("2026-06-01T10:00:01Z")
        );

        // Propagate from B -> Remote -> A & C; all three vaults converge byte-for-byte.
        let _ = simulator.sync_device("vault-b").expect("push B");
        let _ = simulator.sync_device("vault-a").expect("pull A");
        let _ = simulator.sync_device("vault-c").expect("pull C");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");
        assert_vaults_converged(&simulator, "vault-b", "vault-c");
    }

    /// Scenario 05: Multi-week (35+ day) offline operation across Vault A and Vault B with numerous
    /// edits, creations, tombstone expiry pruning, and one concurrently modified shared document.
    #[test]
    fn scenario_05_multi_week_offline_sync_converges_disjoint_work_prunes_tombstones_and_isolates_conflicts(
    ) {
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
                vec![text_block(
                    "s1",
                    "Initial shared",
                    utc("2026-01-01T10:00:00Z"),
                )],
            ))
            .expect("create Shared");

        let _ = simulator.sync_device("vault-a").expect("initial push");
        let _ = simulator.sync_device("vault-b").expect("initial pull");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // Take both devices offline for 35+ days.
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

        // Day 1 offline mutations.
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
                body_update_patch("Offline A edit"),
            )
            .expect("edit Shared on A");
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
                body_update_patch("Offline B edit"),
            )
            .expect("edit Shared on B");
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .create_entity(&document_create_request(
                "OfflineB.nom",
                vec![text_block(
                    "ob1",
                    "Created offline on B",
                    utc("2026-01-02T10:00:00Z"),
                )],
            ))
            .expect("create OfflineB");

        // Advance 35 more days (past default 30-day tombstone retention window).
        let _ = simulator.advance_all_clocks_days(35);

        // Editing `keep` in DocA on Day 36 prunes the expired Day-1 tombstone without advancing Entity.modified.
        let doc_a_before_prune = simulator
            .device("vault-a")
            .expect("vault-a")
            .get_entity(&doc_a.file.entity.id)
            .expect("DocA before prune");
        assert_eq!(doc_a_before_prune.file.deleted.len(), 1);
        let entity_modified_before_prune = doc_a_before_prune.file.entity.modified;

        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(
                &doc_a.file.entity.id,
                "keep",
                body_update_patch("Keep A v2"),
            )
            .expect("save DocA triggers expiry pruning");
        let doc_a_after_prune = simulator
            .device("vault-a")
            .expect("vault-a")
            .get_entity(&doc_a.file.entity.id)
            .expect("DocA after prune");
        assert!(doc_a_after_prune.file.deleted.is_empty());
        assert_eq!(
            doc_a_after_prune.file.entity.modified,
            entity_modified_before_prune
        );

        // Reconnect after 36 days offline.
        simulator
            .set_device_offline("vault-a", false)
            .expect("vault-a online");
        simulator
            .set_device_offline("vault-b", false)
            .expect("vault-b online");

        let vault_a_first_sync = simulator.sync_device("vault-a").expect("A reconnect sync");
        assert!(vault_a_first_sync.pushed.contains(&"DocA.nom".to_owned()));
        assert!(vault_a_first_sync
            .pushed
            .contains(&"OfflineA.nom".to_owned()));
        assert!(vault_a_first_sync.pushed.contains(&"Shared.nom".to_owned()));

        let vault_b_reconnect_sync = simulator.sync_device("vault-b").expect("B reconnect sync");
        assert!(vault_b_reconnect_sync
            .pulled
            .contains(&"DocA.nom".to_owned()));
        assert!(vault_b_reconnect_sync
            .pulled
            .contains(&"OfflineA.nom".to_owned()));
        assert!(vault_b_reconnect_sync
            .pushed
            .contains(&"DocB.nom".to_owned()));
        assert!(vault_b_reconnect_sync
            .pushed
            .contains(&"OfflineB.nom".to_owned()));
        assert!(vault_b_reconnect_sync
            .conflicts
            .iter()
            .any(|conflict| matches!(
                conflict,
                SyncConflictKind::ConcurrentBlockEdit {
                    relative_path,
                    block_id,
                    ..
                } if relative_path == "Shared.nom" && block_id == "s1"
            )));

        let vault_a_pull_sync = simulator
            .sync_device("vault-a")
            .expect("A pulls B disjoint work");
        assert!(vault_a_pull_sync.pulled.contains(&"DocB.nom".to_owned()));
        assert!(vault_a_pull_sync
            .pulled
            .contains(&"OfflineB.nom".to_owned()));

        // All four disjoint documents converged byte-for-byte after 36 days offline.
        for path in ["DocA.nom", "DocB.nom", "OfflineA.nom", "OfflineB.nom"] {
            let bytes_a = simulator
                .device("vault-a")
                .expect("vault-a")
                .read_vault_file_bytes(path)
                .expect("read A");
            let bytes_b = simulator
                .device("vault-b")
                .expect("vault-b")
                .read_vault_file_bytes(path)
                .expect("read B");
            assert_eq!(bytes_a, bytes_b, "disjoint file '{path}' must converge");
        }
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    /// Scenario 06: Interrupted uploads, CAS precondition races, truncated downloads, and non-atomic
    /// partial remote commits recover cleanly on retry without corrupting local state.
    #[test]
    fn scenario_06_interrupted_writes_and_downloads_recover_cleanly_on_retry() {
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
        assert!(simulator
            .remote()
            .list_objects()
            .expect("remote list")
            .is_empty());

        let retry_push = simulator.sync_device("vault-a").expect("retry push");
        assert_eq!(retry_push.pushed, vec!["Resilient.nom"]);
        let _ = simulator.sync_device("vault-b").expect("pull v1");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // 2. PreconditionFailed interrupts v2 push; baseline remains at v1 and retry succeeds.
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(&entity_id, "p1", body_update_patch("Version 2"))
            .expect("update to v2");
        simulator
            .remote()
            .inject_next_write_failure_for_device("vault-a", WriteFailureMode::PreconditionFailed)
            .expect("inject CAS failure");
        assert!(matches!(
            simulator.sync_device("vault-a"),
            Err(SimulatorError::Remote(
                RemoteError::PreconditionFailed { .. }
            ))
        ));
        let retry_v2 = simulator.sync_device("vault-a").expect("retry v2 push");
        assert_eq!(retry_v2.pushed, vec!["Resilient.nom"]);

        // 3. TruncatedDownload interrupts Vault B pull; intact local v1 is preserved and retry converges.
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
        assert!(truncated_sync.conflicts.iter().any(|conflict| matches!(
        conflict,
        SyncConflictKind::CorruptRemoteFile { relative_path, .. } if relative_path == "Resilient.nom"
    )));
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
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // 4. Non-atomic server TruncatedCommit leaves torn bytes on remote; Vault B preserves v2.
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
        assert!(b_after_torn.conflicts.iter().any(|conflict| matches!(
        conflict,
        SyncConflictKind::CorruptRemoteFile { relative_path, .. } if relative_path == "Resilient.nom"
    )));
        assert_eq!(
            block_body_text(
                &simulator
                    .device("vault-b")
                    .expect("vault-b")
                    .get_entity(&entity_id)
                    .expect("v2 still intact on B")
                    .file
                    .entity
                    .blocks[0]
            ),
            Some("Version 2")
        );
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    /// Scenario 07: Corrupt or non-UTF-8 `.nom` files on remote never silently overwrite intact local data.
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

        // Corrupt both objects on the remote store.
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
        assert!(sync_b.pulled.is_empty());
        assert_eq!(sync_b.conflicts.len(), 2);
        assert!(sync_b
            .conflicts
            .iter()
            .all(|conflict| matches!(conflict, SyncConflictKind::CorruptRemoteFile { .. })));

        // Local bytes and SQLite entities remain completely untouched.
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

    /// Scenario 08: Intra-file duplicate `<block_id>` / active tombstone reuse is rejected by `CoreApi`,
    /// and cross-file duplicate `<entity_id>` across two distinct paths is caught before corrupting `SQLite`.
    #[test]
    fn scenario_08_duplicate_entity_and_block_ids_prevent_corruption_and_flag_handoff() {
        let (_temp, mut simulator) = two_device_simulator("s08", "2026-06-01T10:00:00Z");

        // Part A: Intra-file duplicate block_id and active tombstone reuse rejected cleanly (NOM-ID-002 / NOM-SYNC-008 #5).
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

        // Part B: Cross-file duplicate entity_id across Vault A (`Alpha.nom`) and Vault B (`Beta.nom`).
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
        assert!(
            sync_b.conflicts.iter().any(|conflict| matches!(
                conflict,
                SyncConflictKind::DuplicateEntityId {
                    entity_id,
                    local_path,
                    remote_path,
                } if entity_id == colliding_id
                    && local_path == "Beta.nom"
                    && remote_path == "Alpha.nom"
            )),
            "expected DuplicateEntityId conflict, got: {:?}",
            sync_b.conflicts
        );
        assert!(
            !simulator
                .device("vault-b")
                .expect("vault-b")
                .vault_dir()
                .join("Alpha.nom")
                .exists(),
            "colliding remote file must not be written into vault-b before arbitration"
        );
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    /// Scenario 09: Restoring an outdated server backup snapshot must not silently overwrite newer
    /// local state or delete post-backup files (flags provisional rollback handoff for TDF vault spec).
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

        // Capture server backup at v1.
        let backup_v1 = simulator
            .capture_remote_snapshot()
            .expect("capture remote backup v1");

        // Advance clocks and publish v2 + a new post-backup file to remote, synced to Vault B.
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

        // Restore outdated server backup snapshot v1!
        simulator
            .restore_remote_snapshot(&backup_v1)
            .expect("restore outdated remote backup");

        let sync_b = simulator
            .sync_device("vault-b")
            .expect("sync B detects remote rollback");
        assert!(sync_b.pulled.is_empty());
        assert!(sync_b.deleted_local.is_empty());
        assert!(
            sync_b.handoffs.iter().any(|handoff| {
                handoff.owner_milestone == MILESTONE_FUTURE_VAULT_SYNC_SPEC
                    && matches!(
                        &handoff.conflict,
                        SyncConflictKind::RemoteRollbackSuspected { relative_path, .. }
                            if relative_path == "Journal.nom"
                    )
            }),
            "expected rollback protection on Journal.nom, got: {:?}",
            sync_b.handoffs
        );
        assert!(
            sync_b.handoffs.iter().any(|handoff| {
                handoff.owner_milestone == MILESTONE_FUTURE_VAULT_SYNC_SPEC
                    && matches!(
                        &handoff.conflict,
                        SyncConflictKind::RemoteRollbackSuspected {
                            relative_path,
                            observed_etag: None,
                            ..
                        } if relative_path == "PostBackup.nom"
                    )
            }),
            "expected rollback protection on PostBackup.nom, got: {:?}",
            sync_b.handoffs
        );

        // Verify Vault B kept newer v2 content and PostBackup.nom completely intact.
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
        assert_integrity(&simulator, "vault-b");
    }

    /// Scenario 10: Different plugin sets across Vault A (with `mermaid` plugin) and Vault B (without
    /// `mermaid` plugin) preserve unknown block types losslessly through pull, sibling edits, and push
    /// (`NOM-SYNC-017` #1 graceful degradation).
    #[test]
    fn scenario_10_plugin_version_differences_preserve_unknown_blocks_losslessly() {
        let temp = TempSimDir::new("s10");
        let mut simulator =
            SyncSimulator::new(temp.path(), utc("2026-06-01T10:00:00Z")).expect("create simulator");
        let plugins_dir = repo_core_plugins_dir();

        // Vault A has `mermaid` loaded; Vault B excludes `mermaid` so `mermaid_diagram` is unknown.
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

        // Vault B (lacking `mermaid` and `future_kanban` rulesets) edits ONLY the `intro` block.
        let _ = simulator.advance_all_clocks(Duration::from_mins(5));
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(
                &entity_id,
                "intro",
                body_update_patch("Edited on B without mermaid plugin"),
            )
            .expect("vault-b must edit sibling block without stripping unknown blocks");

        let _ = simulator.sync_device("vault-b").expect("push B edit");
        let _ = simulator.sync_device("vault-a").expect("pull B edit on A");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // Verify both unknown blocks survived byte-for-byte with original timestamps intact.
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
        assert_eq!(
            final_a.file.entity.blocks[0].modified,
            Some(utc("2026-06-01T10:05:00Z"))
        );
        assert_eq!(final_a.file.entity.blocks[1].directive, "mermaid_diagram");
        assert_eq!(
            final_a.file.entity.blocks[1].modified,
            Some(utc("2026-06-01T10:00:00Z"))
        );
        assert_eq!(
            block_body_text(&final_a.file.entity.blocks[1]),
            Some("flowchart TD\n    A --> B")
        );
        assert_eq!(final_a.file.entity.blocks[2].directive, "future_kanban");
        assert_eq!(
            final_a.file.entity.blocks[2].modified,
            Some(utc("2026-06-01T10:00:00Z"))
        );

        // Also verify live plugin toggle on Vault A preserves unknown block during disable/re-enable.
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .set_plugin_enabled("mermaid", false)
            .expect("disable mermaid on vault-a");
        let _ = simulator.advance_all_clocks(Duration::from_mins(1));
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(
                &entity_id,
                "intro",
                body_update_patch("Edited while mermaid disabled"),
            )
            .expect("save while mermaid disabled");
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .set_plugin_enabled("mermaid", true)
            .expect("re-enable mermaid on vault-a");
        let reloaded = simulator
            .device("vault-a")
            .expect("vault-a")
            .get_entity(&entity_id)
            .expect("reload after re-enable");
        assert_eq!(reloaded.file.entity.blocks.len(), 3);
        assert_eq!(reloaded.file.entity.blocks[1].directive, "mermaid_diagram");
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    /// Scenario 11: Expired tombstones (`now_utc - deleted_at >= retention_days * 86_400`) prune cleanly
    /// on save (`NOM-SYNC-008` #3) and surface explicit `ExpiredTombstoneResurrection` Step 18 contracts
    /// both before and after save-time pruning (`NOM-SYNC-008` #4 / `NOM-SYNC-011`).
    #[test]
    fn scenario_11_expired_tombstones_prune_on_save_and_contract_post_expiry_readdition() {
        let (_temp, mut simulator) = two_device_simulator("s11", "2026-01-01T00:00:00Z");
        simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .set_tombstone_retention_days(30)
            .expect("set retention 30 on A");
        simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .set_tombstone_retention_days(30)
            .expect("set retention 30 on B");

        let created = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .create_entity(&document_create_request(
                "ArchiveDoc.nom",
                vec![
                    text_block("keep_blk", "Still here", utc("2026-01-01T00:00:00Z")),
                    text_block("old_blk", "Will be deleted", utc("2026-01-01T00:00:00Z")),
                ],
            ))
            .expect("create ArchiveDoc");
        let entity_id = created.file.entity.id.clone();

        let _ = simulator.sync_device("vault-a").expect("push initial");
        let _ = simulator.sync_device("vault-b").expect("pull initial");
        assert_vaults_converged(&simulator, "vault-a", "vault-b");

        // Vault B goes offline for more than 30 days.
        simulator
            .set_device_offline("vault-b", true)
            .expect("vault-b offline");

        // Day 1: Vault A deletes `old_blk` and pushes tombstone to remote.
        let _ = simulator.advance_all_clocks_days(1);
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .delete_block(&entity_id, "old_blk")
            .expect("delete old_blk on A");
        let a_deleted = simulator
            .device("vault-a")
            .expect("vault-a")
            .get_entity(&entity_id)
            .expect("load A after delete");
        assert_eq!(a_deleted.file.deleted.len(), 1);
        assert_eq!(a_deleted.file.deleted[0].block_id, "old_blk");
        assert_eq!(
            a_deleted.file.deleted[0].deleted_at,
            utc("2026-01-02T00:00:00Z")
        );
        let _ = simulator.sync_device("vault-a").expect("push tombstone");

        // Advance 30 full days to 2026-02-01T00:00:00Z (exact NOM-SYNC-008 expiry boundary).
        let _ = simulator.advance_all_clocks_days(30);
        assert_eq!(
            simulator.master_clock().now_utc(),
            utc("2026-02-01T00:00:00Z")
        );

        // Offline Vault B edits `keep_blk` while still retaining live `old_blk`, then comes online.
        let _ = simulator
            .device_mut("vault-b")
            .expect("vault-b")
            .update_block(
                &entity_id,
                "keep_blk",
                body_update_patch("Offline B edit after 30d"),
            )
            .expect("edit keep_blk on offline B");
        simulator
            .set_device_offline("vault-b", false)
            .expect("vault-b online");

        // Variant A: Remote still contains the now-expired tombstone (`deleted_at: Some(...)`).
        let sync_b_unpruned = simulator
            .sync_device("vault-b")
            .expect("sync B against expired unpruned tombstone");
        assert!(
            sync_b_unpruned.handoffs.iter().any(|handoff| {
                handoff.owner_milestone == MILESTONE_STEP_18_MERGE_ENGINE
                    && handoff.spec_reference == "NOM-SYNC-008 #4 / NOM-SYNC-011"
                    && matches!(
                        &handoff.conflict,
                        SyncConflictKind::ExpiredTombstoneResurrection {
                            block_id,
                            deleted_at: Some(ts),
                            retention_days: 30,
                            ..
                        } if block_id == "old_blk" && *ts == utc("2026-01-02T00:00:00Z")
                    )
            }),
            "expected ExpiredTombstoneResurrection (unpruned), got: {:?}",
            sync_b_unpruned.handoffs
        );

        // Variant B: Vault A saves an edit to `keep_blk`, pruning the expired tombstone cleanly without
        // advancing Entity.modified (`NOM-SYNC-008` #3), and pushes the pruned file to remote.
        let entity_mod_before_prune = a_deleted.file.entity.modified;
        let _ = simulator
            .device_mut("vault-a")
            .expect("vault-a")
            .update_block(
                &entity_id,
                "keep_blk",
                body_update_patch("Vault A edit triggering save-time prune"),
            )
            .expect("save on A prunes expired tombstone");
        let a_pruned = simulator
            .device("vault-a")
            .expect("vault-a")
            .get_entity(&entity_id)
            .expect("load pruned A");
        assert!(a_pruned.file.deleted.is_empty());
        assert_eq!(a_pruned.file.entity.modified, entity_mod_before_prune);
        let _ = simulator.sync_device("vault-a").expect("push pruned A");

        // Vault B syncs against the pruned remote: Step 18 MUST NOT synthesize a tombstone from B.
        let sync_b_pruned = simulator
            .sync_device("vault-b")
            .expect("sync B against pruned remote");
        assert!(
            sync_b_pruned.handoffs.iter().any(|handoff| {
                handoff.owner_milestone == MILESTONE_STEP_18_MERGE_ENGINE
                    && handoff.spec_reference == "NOM-SYNC-008 #4 / NOM-SYNC-011"
                    && matches!(
                        &handoff.conflict,
                        SyncConflictKind::ExpiredTombstoneResurrection {
                            block_id,
                            deleted_at: None,
                            retention_days: 30,
                            ..
                        } if block_id == "old_blk"
                    )
            }),
            "expected ExpiredTombstoneResurrection (post-prune), got: {:?}",
            sync_b_pruned.handoffs
        );
        assert_integrity(&simulator, "vault-a");
        assert_integrity(&simulator, "vault-b");
    }

    /// Verifies 100% determinism across two independent simulator runs: identical canonical `.nom`
    /// bytes, identical strong `RemoteEtag`s, and identical `RemoteOperationRecord` audit logs.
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
}
