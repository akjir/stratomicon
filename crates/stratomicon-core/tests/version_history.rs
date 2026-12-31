// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Core integration tests for local device-only version history under
//! `LOCAL_APP_DATA/vaults/<id>/history/`:
//! - Pre-write snapshot capture across structured edits, block patches with `change_group_id`,
//!   raw `.nom` saves, raw text saves, and entity/file deletions.
//! - OCC-protected `restore_document_version` (existing files, deleted files, `RevisionConflict`,
//!   index update, reversible `origin = Restore` backup capture).
//! - Deterministic retention pruning (`max_entries_per_document`, `max_total_bytes`, orphan blob cleanup).
//! - Fault isolation when history storage fails (committed `.nom` file stays intact, warning logged).
//! - Privacy controls (`enabled = false`, `excluded_paths`, `purge_document_history`, `purge_vault_history`).
//! - Complete isolation from `list_entities`, `list_vault_files`, `list_folders`, and `rebuild_index`.

#![forbid(unsafe_code)]

use crate::common;

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};

    use stratomicon_core::{
        AppendBlockRequest, ArgumentToken, BeginChangeGroupRequest, BlockMember, CoreApi,
        CoreError, CreateEntityRequest, EntityFilter, FieldNode, HistoryDocumentTarget,
        HistoryListRequest, HistoryOrigin, HistoryRestoreRequest, IndexHealthStatus,
        MutationSource, NewBlockInput, OpenedVaultFile, RawNomSaveResult, SettingsBucket,
        SettingsScope, SettingsValue, SettingsWriteOptions,
    };

    use super::common::{core_with_app_plugins, unique_temp_vault};

    struct TempVaultGuard {
        root: PathBuf,
    }

    impl TempVaultGuard {
        fn new(label: &str) -> Self {
            let root = unique_temp_vault(label);
            fs::create_dir_all(&root).expect("create temp vault dir");
            Self { root }
        }

        fn path_str(&self) -> &str {
            self.root.to_str().expect("utf8 vault path")
        }

        fn root(&self) -> &Path {
            &self.root
        }
    }

    impl Drop for TempVaultGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn doc_spec_fields() -> Vec<FieldNode> {
        vec![FieldNode {
            argument_spans: Vec::new(),
            arguments: vec![ArgumentToken::BareWord("0.1.0".to_owned())],
            name: "doc_spec".to_owned(),
            span: None,
        }]
    }

    fn new_text_block(text: &str) -> NewBlockInput {
        NewBlockInput {
            attributes: std::collections::BTreeMap::new(),
            children: vec![BlockMember::Field(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::QuotedString(text.to_owned())],
                name: "body".to_owned(),
                span: None,
            })],
            directive: "text".to_owned(),
            id: None,
        }
    }

    fn count_blob_files(state_dir: &Path) -> usize {
        let blobs_dir = state_dir.join("history").join("blobs");
        let Ok(entries) = fs::read_dir(blobs_dir) else {
            return 0;
        };
        entries
            .filter_map(Result::ok)
            .filter(|entry| entry.path().extension().and_then(|ext| ext.to_str()) == Some("blob"))
            .count()
    }

    fn open_test_core(label: &str) -> (TempVaultGuard, CoreApi) {
        let vault = TempVaultGuard::new(label);
        let mut core = core_with_app_plugins();
        let _ = core
            .open_vault(vault.path_str(), false)
            .expect("open test vault");
        (vault, core)
    }

    #[test]
    fn captures_pre_write_snapshots_with_origin_and_change_group_and_skips_dry_run() {
        let (vault, mut core) = open_test_core("capture-meta");

        let created = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: None,
                title: "Alpha".to_owned(),
            })
            .expect("create entity");
        let entity_id = created.file.entity.id.clone();
        let initial_raw = created.raw_nom.clone();
        let initial_rev = created.revision.clone();

        // Dry-run block edit must not write any history entry.
        let dry_group = core
            .begin_change_group(&BeginChangeGroupRequest {
                description: Some("preview only".to_owned()),
                dry_run: true,
                origin: Some("mcp".to_owned()),
                planned_count: Some(1),
                title: "Dry run".to_owned(),
            })
            .expect("begin dry group");
        let _ = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("Preview block"),
                change_group_id: Some(dry_group.change_group_id),
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: initial_rev.clone(),
            })
            .expect("dry-run append");
        let empty_list = core
            .list_document_history(&HistoryListRequest {
                entity_id: Some(entity_id.clone()),
                ..HistoryListRequest::default()
            })
            .expect("list empty history");
        let state_dir = core
            .active_vault_runtime_state_dir()
            .expect("active vault runtime state dir");
        assert_eq!(empty_list.total_count, 0);
        assert!(!state_dir.join("history").exists());
        assert!(!vault.root().join(".stratomicon").join("history").exists());

        // Live MCP block edit inside a change group captures exact pre-write bytes + change_group_id.
        let (live_group_id, appended) = core.with_mutation_source(MutationSource::Mcp, |api| {
            let live_group = api
                .begin_change_group(&BeginChangeGroupRequest {
                    description: None,
                    dry_run: false,
                    origin: Some("mcp:agent".to_owned()),
                    planned_count: Some(1),
                    title: "Agent update".to_owned(),
                })
                .expect("begin live group");
            let appended = api
                .append_block(&AppendBlockRequest {
                    block: new_text_block("Added by MCP"),
                    change_group_id: Some(live_group.change_group_id.clone()),
                    dry_run: false,
                    entity_id: entity_id.clone(),
                    expected_revision: initial_rev.clone(),
                })
                .expect("append block");
            let _ = api
                .finish_change_group(&live_group.change_group_id)
                .expect("finish live group");
            (live_group.change_group_id, appended)
        });

        // Structured save by user captures post-append bytes.
        let (second_raw, saved, raw_saved) = core.with_mutation_source(MutationSource::Ui, |api| {
            let mut loaded = api.get_entity(&entity_id).expect("reload entity");
            let second_raw = loaded.raw_nom.clone();
            loaded.file.entity.fields.push(FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![ArgumentToken::BareWord("reviewed".to_owned())],
                name: "status".to_owned(),
                span: None,
            });
            let saved = api
                .save_entity(&loaded.file, &appended.revision)
                .expect("save entity");

            // Raw .nom save and entity delete also capture history.
            let updated_raw = saved.raw_nom.replace("Added by MCP", "Edited raw");
            let raw_saved = api
                .save_raw_nom(&entity_id, &updated_raw, &saved.revision)
                .expect("save raw nom");
            let _ = api
                .delete_entity(&entity_id, Some(&raw_saved.revision))
                .expect("delete entity");
            (second_raw, saved, raw_saved)
        });

        let history = core
            .list_document_history(&HistoryListRequest {
                entity_id: Some(entity_id),
                ..HistoryListRequest::default()
            })
            .expect("list history");
        assert_eq!(history.total_count, 4);
        assert!(history.enabled);

        // Newest entry is the deletion (resulting_revision == None).
        assert_eq!(history.entries[0].operation, "delete_entity");
        assert_eq!(history.entries[0].resulting_revision, None);
        assert_eq!(history.entries[0].previous_revision, raw_saved.revision);
        assert_eq!(history.entries[0].origin, HistoryOrigin::User);

        // Raw save entry.
        assert_eq!(history.entries[1].operation, "save_raw_nom");
        assert_eq!(history.entries[1].previous_revision, saved.revision);
        assert_eq!(
            history.entries[1].resulting_revision.as_deref(),
            Some(raw_saved.revision.as_str())
        );

        // Structured save entry.
        assert_eq!(history.entries[2].operation, "save_entity");
        assert_eq!(history.entries[2].previous_revision, appended.revision);
        let second_snapshot = core
            .get_history_snapshot(&history.entries[2].entry_id)
            .expect("get second snapshot");
        assert_eq!(second_snapshot.content_utf8(), Some(second_raw.as_str()));

        // Oldest entry is the MCP block append linked to change_group_id.
        assert_eq!(history.entries[3].operation, "append_block");
        assert_eq!(history.entries[3].origin, HistoryOrigin::Mcp);
        assert_eq!(
            history.entries[3].change_group_id.as_deref(),
            Some(live_group_id.as_str())
        );
        assert_eq!(history.entries[3].previous_revision, initial_rev);
        assert_eq!(
            history.entries[3].resulting_revision.as_deref(),
            Some(appended.revision.as_str())
        );
        let initial_snapshot = core
            .get_history_snapshot(&history.entries[3].entry_id)
            .expect("get initial snapshot");
        assert_eq!(initial_snapshot.content_utf8(), Some(initial_raw.as_str()));

        // Filtering by change_group_id returns strictly that group's captured snapshot.
        let by_group = core
            .list_document_history(&HistoryListRequest {
                change_group_id: Some(live_group_id),
                ..HistoryListRequest::default()
            })
            .expect("list by change group");
        assert_eq!(by_group.total_count, 1);
        assert_eq!(by_group.entries[0].entry_id, history.entries[3].entry_id);
    }

    #[test]
    fn restore_enforces_occ_recreates_deleted_entities_updates_index_and_records_restore_backup() {
        let (vault, mut core) = open_test_core("restore-occ");

        let created = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: None,
                title: "Plan".to_owned(),
            })
            .expect("create entity");
        let entity_id = created.file.entity.id.clone();
        let original_raw = created.raw_nom.clone();
        let original_rev = created.revision.clone();

        let v2 = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("Second revision content"),
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: original_rev.clone(),
            })
            .expect("append v2");

        let history_before = core
            .list_document_history(&HistoryListRequest {
                entity_id: Some(entity_id.clone()),
                ..HistoryListRequest::default()
            })
            .expect("list history");
        let v1_entry_id = history_before.entries[0].entry_id.clone();

        // Missing expected_revision on an existing file MUST fail with RevisionConflict.
        let missing_occ = core.restore_document_version(&HistoryRestoreRequest {
            entry_id: v1_entry_id.clone(),
            expected_revision: None,
        });
        assert!(
            matches!(missing_occ, Err(CoreError::RevisionConflict { .. })),
            "existing file restore without expected_revision must fail with RevisionConflict"
        );

        // Stale expected_revision MUST fail with RevisionConflict without mutating disk.
        let stale_occ = core.restore_document_version(&HistoryRestoreRequest {
            entry_id: v1_entry_id.clone(),
            expected_revision: Some(original_rev.clone()),
        });
        assert!(
            matches!(stale_occ, Err(CoreError::RevisionConflict { .. })),
            "stale expected_revision must fail with RevisionConflict"
        );

        // Valid OCC restore restores exact v1 content, updates SQLite index, and records Restore backup.
        let restored = core
            .restore_document_version(&HistoryRestoreRequest {
                entry_id: v1_entry_id,
                expected_revision: Some(v2.revision.clone()),
            })
            .expect("restore v1 with matching expected_revision");
        assert_eq!(restored.revision, original_rev);
        assert_eq!(
            restored.previous_revision.as_deref(),
            Some(v2.revision.as_str())
        );
        assert_eq!(restored.entity_id.as_deref(), Some(entity_id.as_str()));
        let backup_entry_id = restored
            .backup_entry_id
            .clone()
            .expect("restore over existing file must create reversible backup entry");

        let reloaded = core.get_entity(&entity_id).expect("reload restored entity");
        assert_eq!(reloaded.raw_nom, original_raw);
        assert_eq!(reloaded.file.entity.blocks.len(), 0);

        // Verify backup entry has origin = Restore and allows undoing the restore back to v2.
        let backup_snap = core
            .get_history_snapshot(&backup_entry_id)
            .expect("read restore backup snapshot");
        assert_eq!(backup_snap.entry.origin, HistoryOrigin::Restore);
        assert_eq!(backup_snap.entry.previous_revision, v2.revision);
        let undone = core
            .restore_document_version(&HistoryRestoreRequest {
                entry_id: backup_entry_id,
                expected_revision: Some(restored.revision),
            })
            .expect("undo restore back to v2");
        assert_eq!(undone.revision, v2.revision);
        let after_undo = core.get_entity(&entity_id).expect("reload after undo");
        assert_eq!(after_undo.file.entity.blocks.len(), 1);

        // Delete entity, then restore deleted entity with expected_revision = None.
        let _ = core
            .delete_entity(&entity_id, Some(&undone.revision))
            .expect("delete entity");
        assert!(matches!(
            core.get_entity(&entity_id),
            Err(CoreError::EntityNotFound)
        ));
        let after_delete = core
            .list_document_history(&HistoryListRequest {
                entity_id: Some(entity_id.clone()),
                ..HistoryListRequest::default()
            })
            .expect("list history after delete");
        let deleted_entry_id = after_delete.entries[0].entry_id.clone();

        // Supplying Some(expected_revision) for a deleted file rejects with RevisionConflict.
        let wrong_deleted_occ = core.restore_document_version(&HistoryRestoreRequest {
            entry_id: deleted_entry_id.clone(),
            expected_revision: Some(v2.revision.clone()),
        });
        assert!(matches!(
            wrong_deleted_occ,
            Err(CoreError::RevisionConflict { .. })
        ));

        // Restoring deleted file with None recreates file and re-indexes entity.
        let recreated = core
            .restore_document_version(&HistoryRestoreRequest {
                entry_id: deleted_entry_id,
                expected_revision: None,
            })
            .expect("recreate deleted entity from history");
        assert_eq!(recreated.previous_revision, None);
        assert_eq!(recreated.backup_entry_id, None);
        assert_eq!(recreated.revision, v2.revision);
        let recreated_entity = core
            .get_entity(&entity_id)
            .expect("recreated entity must be indexed");
        assert_eq!(recreated_entity.file.entity.blocks.len(), 1);

        // Verify raw text file capture + restore too.
        fs::write(vault.root().join("notes.txt"), "initial text\n").expect("write raw text");
        let opened = core
            .open_vault_file("notes.txt", None)
            .expect("open raw text");
        let text_rev1 = match opened {
            OpenedVaultFile::RawText { revision, .. } => revision,
            other => {
                assert!(
                    matches!(other, OpenedVaultFile::RawText { .. }),
                    "expected RawText, got {other:?}"
                );
                String::new()
            }
        };
        let text_v2 = core
            .save_raw_text_file("notes.txt", "updated text\n", &text_rev1)
            .expect("save raw text");
        let text_history = core
            .list_document_history(&HistoryListRequest {
                relative_path: Some("notes.txt".to_owned()),
                ..HistoryListRequest::default()
            })
            .expect("list raw text history");
        assert_eq!(text_history.total_count, 1);
        let restored_text = core
            .restore_document_version(&HistoryRestoreRequest {
                entry_id: text_history.entries[0].entry_id.clone(),
                expected_revision: Some(text_v2.revision),
            })
            .expect("restore raw text");
        assert_eq!(restored_text.revision, text_rev1);
        assert_eq!(
            fs::read_to_string(vault.root().join("notes.txt")).expect("read restored text"),
            "initial text\n"
        );
    }

    #[test]
    fn retention_limits_prune_oldest_entries_and_clean_orphan_blobs() {
        let (_vault, mut core) = open_test_core("retention-pruning");
        let state_dir = core
            .active_vault_runtime_state_dir()
            .expect("active vault runtime state dir");
        let history_scope = SettingsScope::global("history").expect("history scope");

        // Cap per-document versions to 2.
        let _ = core
            .settings_set(
                &history_scope,
                "max_entries_per_document",
                SettingsValue::Int(2),
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            )
            .expect("set max_entries_per_document");

        let created = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: None,
                title: "Pruned".to_owned(),
            })
            .expect("create entity");
        let entity_id = created.file.entity.id.clone();
        let mut current_rev = created.revision;

        for step in 1..=4 {
            let next = core
                .append_block(&AppendBlockRequest {
                    block: new_text_block(&format!("Step {step} payload")),
                    change_group_id: None,
                    dry_run: false,
                    entity_id: entity_id.clone(),
                    expected_revision: current_rev,
                })
                .expect("append step");
            current_rev = next.revision;
        }

        let list = core
            .list_document_history(&HistoryListRequest {
                entity_id: Some(entity_id.clone()),
                ..HistoryListRequest::default()
            })
            .expect("list pruned history");
        assert_eq!(
            list.total_count, 2,
            "must retain at most 2 entries per document"
        );
        assert_eq!(
            count_blob_files(&state_dir),
            2,
            "orphan blobs must be deleted"
        );

        // Now set a tight vault-wide max_total_bytes that fits only the next snapshot (not 2 snapshots).
        let current_doc = core.get_entity(&entity_id).expect("read current entity");
        let budget_bytes = u64::try_from(current_doc.raw_nom.len()).expect("fit u64") + 50;
        let _ = core
            .settings_set(
                &history_scope,
                "max_total_bytes",
                SettingsValue::Int(i64::try_from(budget_bytes).expect("fit i64")),
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            )
            .expect("set max_total_bytes");

        let _ = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("Step 5 triggers byte budget pruning"),
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: current_rev,
            })
            .expect("append step 5");

        let after_budget = core
            .list_document_history(&HistoryListRequest {
                entity_id: Some(entity_id),
                ..HistoryListRequest::default()
            })
            .expect("list after byte budget");
        assert_eq!(
            after_budget.total_count, 1,
            "global byte budget must evict older entries"
        );
        assert!(after_budget.total_bytes <= budget_bytes);
        assert_eq!(
            count_blob_files(&state_dir),
            1,
            "orphan blobs after byte budget prune must be removed"
        );
    }

    #[test]
    fn opt_out_excluded_paths_purge_and_vault_isolation_work_without_leakage() {
        let (vault, mut core) = open_test_core("privacy-isolation");
        let state_dir = core
            .active_vault_runtime_state_dir()
            .expect("active vault runtime state dir");
        let history_scope = SettingsScope::global("history").expect("history scope");

        // 1. Excluded paths must never record history.
        let _ = core
            .settings_set(
                &history_scope,
                "excluded_paths",
                SettingsValue::StringList(vec!["private/".to_owned(), "*.secret.txt".to_owned()]),
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            )
            .expect("set excluded_paths");

        let secret_doc = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: Some("private/Credentials.nom".to_owned()),
                title: "Credentials".to_owned(),
            })
            .expect("create private entity");
        let _ = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("Sensitive content"),
                change_group_id: None,
                dry_run: false,
                entity_id: secret_doc.file.entity.id.clone(),
                expected_revision: secret_doc.revision,
            })
            .expect("edit excluded entity");

        let public_a = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: None,
                title: "PublicA".to_owned(),
            })
            .expect("create PublicA");
        let public_a_v2 = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("Public A edit"),
                change_group_id: None,
                dry_run: false,
                entity_id: public_a.file.entity.id.clone(),
                expected_revision: public_a.revision,
            })
            .expect("edit PublicA");

        let public_b = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: None,
                title: "PublicB".to_owned(),
            })
            .expect("create PublicB");
        let _ = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("Public B edit"),
                change_group_id: None,
                dry_run: false,
                entity_id: public_b.file.entity.id.clone(),
                expected_revision: public_b.revision,
            })
            .expect("edit PublicB");

        let secret_hist = core
            .list_document_history(&HistoryListRequest {
                entity_id: Some(secret_doc.file.entity.id),
                ..HistoryListRequest::default()
            })
            .expect("list secret history");
        assert_eq!(
            secret_hist.total_count, 0,
            "excluded path must record zero history"
        );

        // 2. Isolation: local history never leaks into <vault>/.stratomicon/ or list_entities,
        //    list_vault_files, list_folders, or rebuild_index.
        assert!(!vault.root().join(".stratomicon").join("history").exists());
        let files_before = core.list_vault_files().expect("list vault files");
        assert!(files_before
            .iter()
            .all(|entry| !entry.relative_path.contains(".stratomicon")));
        let folders = core.list_folders().expect("list folders");
        assert!(folders
            .iter()
            .all(|folder| !folder.contains(".stratomicon")));
        let rebuilt = core.rebuild_index().expect("rebuild index");
        assert_eq!(rebuilt.entity_count, 3);
        let entities = core
            .list_entities(&EntityFilter::default())
            .expect("list entities");
        assert_eq!(entities.len(), 3);
        assert!(entities
            .iter()
            .all(|entity| !entity.relative_path.contains(".stratomicon")));

        // 3. purge_document_history deletes only PublicA's history and blobs while preserving PublicB.
        let doc_purge = core
            .purge_document_history(&HistoryDocumentTarget {
                entity_id: Some(public_a.file.entity.id.clone()),
                relative_path: None,
            })
            .expect("purge PublicA history");
        assert_eq!(doc_purge.deleted_entries, 1);
        assert_eq!(doc_purge.deleted_blobs, 1);
        assert!(doc_purge.reclaimed_bytes > 0);
        assert_eq!(count_blob_files(&state_dir), 1);

        let remaining = core
            .list_document_history(&HistoryListRequest::default())
            .expect("list remaining");
        assert_eq!(remaining.total_count, 1);
        assert_eq!(
            remaining.entries[0].entity_id.as_deref(),
            Some(public_b.file.entity.id.as_str())
        );

        // 4. purge_vault_history removes everything cleanly.
        let vault_purge = core.purge_vault_history().expect("purge vault history");
        assert_eq!(vault_purge.deleted_entries, 1);
        assert_eq!(vault_purge.deleted_blobs, 1);
        assert!(!state_dir.join("history").exists());
        assert!(!vault.root().join(".stratomicon").join("history").exists());

        // 5. Disabled history (enabled = false) writes zero history files.
        let _ = core
            .settings_set(
                &history_scope,
                "enabled",
                SettingsValue::Bool(false),
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            )
            .expect("disable history");
        let _ = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("Edit while disabled"),
                change_group_id: None,
                dry_run: false,
                entity_id: public_a.file.entity.id,
                expected_revision: public_a_v2.revision,
            })
            .expect("edit while disabled");
        assert!(
            !state_dir.join("history").exists(),
            "disabled history must not create local history directory"
        );
        assert!(
            !vault.root().join(".stratomicon").join("history").exists(),
            "disabled history must not create .stratomicon/history"
        );
        let disabled_list = core
            .list_document_history(&HistoryListRequest::default())
            .expect("list disabled");
        assert!(!disabled_list.enabled);
        assert_eq!(disabled_list.total_count, 0);
    }

    #[test]
    fn history_write_failure_never_blocks_or_corrupts_committed_nom_write() {
        let (_vault, mut core) = open_test_core("fault-isolation");
        let state_dir = core
            .active_vault_runtime_state_dir()
            .expect("active vault runtime state dir");
        let logging_scope = SettingsScope::global("logging").expect("logging scope");
        let _ = core
            .settings_set(
                &logging_scope,
                "enabled",
                SettingsValue::Bool(true),
                SettingsWriteOptions::new(SettingsBucket::Device),
            )
            .expect("enable logging");

        let created = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: None,
                title: "Resilient".to_owned(),
            })
            .expect("create entity");
        let entity_id = created.file.entity.id.clone();

        // Sabotage `<state_dir>/history` by placing a regular file at the directory path.
        let history_path = state_dir.join("history");
        fs::create_dir_all(&state_dir).expect("ensure runtime state dir");
        fs::write(&history_path, b"not-a-directory").expect("block history dir");

        let updated = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("Must still commit cleanly"),
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: created.revision,
            })
            .expect("mutation must succeed even when history storage fails");
        let reloaded = core
            .get_entity(&entity_id)
            .expect("reload committed entity");
        assert_eq!(reloaded.revision, updated.revision);
        assert_eq!(reloaded.file.entity.blocks.len(), 1);

        let logs = core.get_log_snapshot();
        assert!(
            logs.lines
                .iter()
                .any(|entry| entry.text.contains("history.capture_failed")),
            "history failure must be logged cleanly in LogStore"
        );
    }

    #[test]
    fn purge_vault_history_recovers_corrupt_manifest_without_leaking_orphan_blobs() {
        let (_vault, mut core) = open_test_core("corrupt-manifest-recovery");
        let state_dir = core
            .active_vault_runtime_state_dir()
            .expect("active vault runtime state dir");

        let created = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: None,
                title: "Recoverable".to_owned(),
            })
            .expect("create entity");
        let entity_id = created.file.entity.id.clone();

        let step_one = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("First edit"),
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: created.revision,
            })
            .expect("append step one");
        assert_eq!(count_blob_files(&state_dir), 1);

        // Corrupt manifest.json as a regular file.
        let manifest_path = state_dir.join("history").join("manifest.json");
        fs::write(&manifest_path, "{corrupt").expect("corrupt manifest");

        // Subsequent edit succeeds (fault isolation) without leaking a second orphan blob.
        let step_two = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("Second edit during corrupt manifest"),
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: step_one.revision,
            })
            .expect("mutation must succeed while history manifest is corrupt");
        assert_eq!(
            count_blob_files(&state_dir),
            1,
            "failed history capture on corrupt manifest must not leak a new orphan blob"
        );

        // purge_vault_history wipes the corrupt manifest and existing blobs cleanly.
        let purged = core
            .purge_vault_history()
            .expect("purge_vault_history must recover from corrupt manifest");
        assert_eq!(purged.deleted_blobs, 1);
        assert_eq!(purged.deleted_entries, 0);
        assert!(!state_dir.join("history").exists());

        // Subsequent edits resume capturing history normally.
        let _ = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("Third edit after recovery"),
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: step_two.revision,
            })
            .expect("append after recovery");
        let listed = core
            .list_document_history(&HistoryListRequest {
                entity_id: Some(entity_id),
                ..HistoryListRequest::default()
            })
            .expect("list history after recovery");
        assert_eq!(listed.total_count, 1);
    }

    #[cfg(unix)]
    #[test]
    fn open_vault_rejects_symlinked_dot_stratomicon_without_touching_external_history() {
        use std::os::unix::fs::symlink;

        let outside = TempVaultGuard::new("external-history-target");
        let mut outside_core = core_with_app_plugins();
        let _ = outside_core
            .open_vault(outside.path_str(), false)
            .expect("open outside vault");
        let outside_state_dir = outside_core
            .active_vault_runtime_state_dir()
            .expect("outside runtime state dir");
        let created = outside_core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: None,
                title: "ExternalSecret".to_owned(),
            })
            .expect("create external entity");
        let _ = outside_core
            .append_block(&AppendBlockRequest {
                block: new_text_block("External change"),
                change_group_id: None,
                dry_run: false,
                entity_id: created.file.entity.id,
                expected_revision: created.revision,
            })
            .expect("seed external history");
        assert_eq!(count_blob_files(&outside_state_dir), 1);

        // 1. Symlinked `<vault>/.stratomicon` must be rejected by open_vault.
        let malicious_vault = TempVaultGuard::new("vault-with-symlink-metadata");
        symlink(
            outside.root().join(".stratomicon"),
            malicious_vault.root().join(".stratomicon"),
        )
        .expect("symlink .stratomicon");

        let mut core = core_with_app_plugins();
        let open_result = core.open_vault(malicious_vault.path_str(), false);
        assert!(
            matches!(
                open_result,
                Err(CoreError::Io(ref error)) if error.kind() == std::io::ErrorKind::InvalidInput
            ),
            "open_vault must reject symlinked .stratomicon directory"
        );
        assert_eq!(
            count_blob_files(&outside_state_dir),
            1,
            "external history blobs must remain untouched"
        );

        // 2. Symlinked `<local_app_data>/vaults/<id>/history` must be rejected on read/purge/capture
        //    without touching external history blobs.
        let victim_vault = TempVaultGuard::new("vault-with-symlink-history");
        let mut victim_core = core_with_app_plugins();
        let _ = victim_core
            .open_vault(victim_vault.path_str(), false)
            .expect("open victim vault");
        let victim_state_dir = victim_core
            .active_vault_runtime_state_dir()
            .expect("victim runtime state dir");
        let victim_history_link = victim_state_dir.join("history");
        symlink(outside_state_dir.join("history"), &victim_history_link)
            .expect("symlink local history dir");

        let list_result = victim_core.list_document_history(&HistoryListRequest::default());
        assert!(
            matches!(
                list_result,
                Err(CoreError::Io(ref error)) if error.kind() == std::io::ErrorKind::InvalidInput
            ),
            "list_document_history must reject symlinked history dir, got {list_result:?}"
        );
        let purge_result = victim_core.purge_vault_history();
        assert!(
            matches!(
                purge_result,
                Err(CoreError::Io(ref error)) if error.kind() == std::io::ErrorKind::InvalidInput
            ),
            "purge_vault_history must reject symlinked history dir, got {purge_result:?}"
        );
        let victim_doc = victim_core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: None,
                title: "VictimNote".to_owned(),
            })
            .expect("create victim entity");
        let _ = victim_core
            .append_block(&AppendBlockRequest {
                block: new_text_block("Edit under symlinked history"),
                change_group_id: None,
                dry_run: false,
                entity_id: victim_doc.file.entity.id,
                expected_revision: victim_doc.revision,
            })
            .expect("fault-isolated write must commit without touching external history");
        assert_eq!(
            count_blob_files(&outside_state_dir),
            1,
            "external history blobs must remain untouched after symlinked history operations"
        );
        fs::remove_file(&victim_history_link).expect("remove history symlink");

        // 3. Symlinked `<local_app_data>/vaults/<id>` itself must degrade the index on reopen and
        //    reject history read/purge without touching external history blobs.
        let _ = victim_core.close_vault();
        fs::remove_dir_all(&victim_state_dir).expect("remove victim state dir");
        symlink(&outside_state_dir, &victim_state_dir).expect("symlink vault runtime state dir");
        let reopened = victim_core
            .open_vault(victim_vault.path_str(), false)
            .expect("open vault with symlinked runtime state dir degrades safely");
        assert_eq!(reopened.index_health.status, IndexHealthStatus::Degraded);
        let state_list_result = victim_core.list_document_history(&HistoryListRequest::default());
        assert!(
            matches!(
                state_list_result,
                Err(CoreError::Io(ref error)) if error.kind() == std::io::ErrorKind::InvalidInput
            ),
            "list_document_history must reject symlinked vault state dir, got {state_list_result:?}"
        );
        let state_purge_result = victim_core.purge_vault_history();
        assert!(
            matches!(
                state_purge_result,
                Err(CoreError::Io(ref error)) if error.kind() == std::io::ErrorKind::InvalidInput
            ),
            "purge_vault_history must reject symlinked vault state dir, got {state_purge_result:?}"
        );
        assert_eq!(
            count_blob_files(&outside_state_dir),
            1,
            "external history blobs must remain untouched after symlinked vault state operations"
        );
        let _ = victim_core.close_vault();
        fs::remove_file(&victim_state_dir).expect("remove vault state symlink");
    }

    #[test]
    fn restore_document_version_rejects_duplicate_entity_id_and_returns_none_entity_id_for_invalid_nom(
    ) {
        let (vault, mut core) = open_test_core("restore-duplicate-id");

        let entity_a = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: Some("notes/a.nom".to_owned()),
                title: "a".to_owned(),
            })
            .expect("create notes/a.nom");
        let entity_b = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: Some("notes/b.nom".to_owned()),
                title: "b".to_owned(),
            })
            .expect("create notes/b.nom");
        let raw_b = entity_b.raw_nom.clone();

        // Save duplicate ID into notes/a.nom (syntax-tolerant raw save returns Invalid).
        let duplicate_save = core
            .save_raw_nom_file("notes/a.nom", &raw_b, &entity_a.revision)
            .expect("raw save duplicate id");
        let rev_a2 = match duplicate_save {
            RawNomSaveResult::Invalid {
                diagnostic,
                revision,
                ..
            } => {
                assert_eq!(diagnostic.code, "duplicate_entity_id");
                Some(revision)
            }
            RawNomSaveResult::Valid { .. } => None,
        }
        .expect("expected Invalid duplicate_entity_id save");

        // Now save a fresh unique entity E3 at notes/a.nom, capturing raw_b in history.
        let raw_e3 =
            "NOM 1.0.0\n\ndocument 3uNiQuE003 2026-12-06T00:00:05Z {\n    doc_spec 0.1.0\n}\n";
        let valid_save = core
            .save_raw_nom_file("notes/a.nom", raw_e3, &rev_a2)
            .expect("raw save valid E3");
        let rev_a3 = match valid_save {
            RawNomSaveResult::Valid { detail } => Some(detail.revision),
            RawNomSaveResult::Invalid { .. } => None,
        }
        .expect("expected Valid save for E3");

        let listed = core
            .list_document_history(&HistoryListRequest {
                change_group_id: None,
                entity_id: None,
                limit: Some(10),
                relative_path: Some("notes/a.nom".to_owned()),
            })
            .expect("list history for notes/a.nom");
        let duplicate_entry = listed
            .entries
            .iter()
            .find(|entry| entry.previous_revision == rev_a2)
            .expect("snapshot containing duplicate raw_b");

        let restore_dup = core.restore_document_version(&HistoryRestoreRequest {
            entry_id: duplicate_entry.entry_id.clone(),
            expected_revision: Some(rev_a3.clone()),
        });
        assert!(
            matches!(restore_dup, Err(CoreError::DuplicateEntityId)),
            "restoring a snapshot whose entity ID collides with another live entity must return DuplicateEntityId, got {restore_dup:?}"
        );
        assert_eq!(
            core.get_entity("3uNiQuE003")
                .expect("live entity E3 must remain indexed")
                .relative_path,
            "notes/a.nom"
        );
        assert!(fs::read_to_string(vault.root().join("notes/a.nom"))
            .expect("read a.nom")
            .contains("3uNiQuE003"));

        // Genuinely syntax-invalid .nom snapshot must restore with entity_id == None.
        let broken_save = core
            .save_raw_nom_file("notes/a.nom", "BROKEN SYNTAX\n", &rev_a3)
            .expect("save broken nom");
        let rev_broken = match broken_save {
            RawNomSaveResult::Invalid { revision, .. } => Some(revision),
            RawNomSaveResult::Valid { .. } => None,
        }
        .expect("expected Invalid broken save");
        let fixed_save = core
            .save_raw_nom_file("notes/a.nom", raw_e3, &rev_broken)
            .expect("save fixed E3");
        let rev_fixed = match fixed_save {
            RawNomSaveResult::Valid { detail } => Some(detail.revision),
            RawNomSaveResult::Invalid { .. } => None,
        }
        .expect("expected Valid fixed save");
        let listed_after_broken = core
            .list_document_history(&HistoryListRequest {
                change_group_id: None,
                entity_id: None,
                limit: Some(10),
                relative_path: Some("notes/a.nom".to_owned()),
            })
            .expect("list history after broken");
        let broken_entry = listed_after_broken
            .entries
            .iter()
            .find(|entry| entry.previous_revision == rev_broken)
            .expect("snapshot containing broken nom");

        let restored_invalid = core
            .restore_document_version(&HistoryRestoreRequest {
                entry_id: broken_entry.entry_id.clone(),
                expected_revision: Some(rev_fixed),
            })
            .expect("restoring syntax-invalid snapshot must succeed");
        assert_eq!(
            restored_invalid.entity_id, None,
            "restoring syntax-invalid .nom must report entity_id = None"
        );
        assert!(matches!(
            core.get_entity("3uNiQuE003"),
            Err(CoreError::EntityNotFound)
        ));
    }

    #[test]
    fn restore_document_version_propagates_index_degraded_without_recreating_stale_pre_move_path() {
        let vault = TempVaultGuard::new("restore-degraded-moved");
        let local_data = TempVaultGuard::new("restore-degraded-moved-data");
        let mut core = core_with_app_plugins();
        core.configure_local_data_dir(local_data.root())
            .expect("configure local data dir");
        let _ = core
            .open_vault(vault.path_str(), false)
            .expect("open test vault");

        let created = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: Some("notes/old.nom".to_owned()),
                title: "old".to_owned(),
            })
            .expect("create old.nom");
        let entity_id = created.file.entity.id.clone();

        let _ = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("Second revision"),
                change_group_id: None,
                dry_run: false,
                entity_id: entity_id.clone(),
                expected_revision: created.revision,
            })
            .expect("append block to capture history");

        let history = core
            .list_document_history(&HistoryListRequest {
                change_group_id: None,
                entity_id: Some(entity_id.clone()),
                limit: Some(10),
                relative_path: None,
            })
            .expect("list history");
        let entry_id = history.entries[0].entry_id.clone();

        let _ = core
            .move_entity(&entity_id, "notes/new.nom", None)
            .expect("move entity to new path");
        assert!(!vault.root().join("notes/old.nom").exists());
        assert!(vault.root().join("notes/new.nom").is_file());

        // Close vault and block index.sqlite3 with a directory so reopen enters Degraded deterministically.
        let db_path = core
            .active_vault_db_dir()
            .expect("active vault db dir before close")
            .join("index.sqlite3");
        let _ = core.close_vault();
        let _ = fs::remove_file(&db_path);
        let _ = fs::remove_file(db_path.with_extension("sqlite3-wal"));
        let _ = fs::remove_file(db_path.with_extension("sqlite3-shm"));
        fs::create_dir_all(db_path.join("blocker")).expect("create sqlite blocker dir");

        let mut degraded_core = core_with_app_plugins();
        degraded_core
            .configure_local_data_dir(local_data.root())
            .expect("configure degraded local data dir");
        let snapshot = degraded_core
            .open_vault(vault.path_str(), false)
            .expect("open in degraded mode");
        assert_eq!(snapshot.index_health.status, IndexHealthStatus::Degraded);

        let restore_result = degraded_core.restore_document_version(&HistoryRestoreRequest {
            entry_id,
            expected_revision: None,
        });
        assert!(
            matches!(restore_result, Err(CoreError::IndexDegraded)),
            "entity history restore in Degraded mode must return IndexDegraded, got {restore_result:?}"
        );
        assert!(
            !vault.root().join("notes/old.nom").exists(),
            "degraded restore must not recreate duplicate entity at stale pre-move path"
        );
    }

    #[test]
    fn purge_document_history_by_entity_id_preserves_other_entity_history_at_reused_path() {
        let (_vault, mut core) = open_test_core("purge-reused-path");

        // 1. Create and edit entity E1 at notes/shared.nom -> captures H1 (entity_id=E1, path="notes/shared.nom").
        let entity_one = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: Some("notes/shared.nom".to_owned()),
                title: "shared".to_owned(),
            })
            .expect("create E1");
        let entity_one_v2 = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("E1 edit"),
                change_group_id: None,
                dry_run: false,
                entity_id: entity_one.file.entity.id.clone(),
                expected_revision: entity_one.revision,
            })
            .expect("edit E1");

        // 2. Move E1 to archive/e1.nom so notes/shared.nom can be reused by E2.
        let _ = core
            .move_entity(
                &entity_one.file.entity.id,
                "archive/e1.nom",
                Some(&entity_one_v2.revision),
            )
            .expect("move E1");

        // 3. Create and edit distinct entity E2 at notes/shared.nom -> captures H2 (entity_id=E2, path="notes/shared.nom").
        let entity_two = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: Some("notes/shared.nom".to_owned()),
                title: "shared".to_owned(),
            })
            .expect("create E2");
        let _ = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("E2 edit"),
                change_group_id: None,
                dry_run: false,
                entity_id: entity_two.file.entity.id.clone(),
                expected_revision: entity_two.revision,
            })
            .expect("edit E2");

        // Listing by both entity_id=E2 and relative_path="notes/shared.nom" must NOT leak E1's snapshot.
        let listed_two = core
            .list_document_history(&HistoryListRequest {
                entity_id: Some(entity_two.file.entity.id.clone()),
                relative_path: Some("notes/shared.nom".to_owned()),
                ..HistoryListRequest::default()
            })
            .expect("list E2 by entity_id and path");
        assert_eq!(
            listed_two.total_count, 1,
            "listing E2 by entity_id+path must not include E1's snapshot at reused path"
        );
        assert_eq!(
            listed_two.entries[0].entity_id.as_deref(),
            Some(entity_two.file.entity.id.as_str())
        );

        // 4. Purge ONLY E2 by entity_id -> E1's snapshot and blob must remain intact.
        let purged = core
            .purge_document_history(&HistoryDocumentTarget {
                entity_id: Some(entity_two.file.entity.id.clone()),
                relative_path: None,
            })
            .expect("purge E2 history");
        assert_eq!(
            purged.deleted_entries, 1,
            "purging E2 must only delete E2's snapshot, not E1's snapshot at reused path"
        );
        let entity_one_history = core
            .list_document_history(&HistoryListRequest {
                entity_id: Some(entity_one.file.entity.id.clone()),
                ..HistoryListRequest::default()
            })
            .expect("list E1 history after E2 purge");
        assert_eq!(
            entity_one_history.total_count, 1,
            "E1 history entry must survive purging E2 at reused path"
        );
        let snapshot_one = core
            .get_history_snapshot(&entity_one_history.entries[0].entry_id)
            .expect("E1 snapshot blob must still be readable");
        assert_eq!(
            snapshot_one.entry.entity_id.as_deref(),
            Some(entity_one.file.entity.id.as_str())
        );

        // 5. Same invariant when E3 was deleted (leaving a deletion-recovery snapshot at notes/deleted.nom)
        //    and E4 reuses notes/deleted.nom before E4's history is purged.
        let entity_three = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: Some("notes/deleted.nom".to_owned()),
                title: "deleted".to_owned(),
            })
            .expect("create E3");
        let _ = core
            .delete_entity(&entity_three.file.entity.id, Some(&entity_three.revision))
            .expect("delete E3");
        let entity_four = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: Some("notes/deleted.nom".to_owned()),
                title: "deleted".to_owned(),
            })
            .expect("create E4");
        let _ = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("E4 edit"),
                change_group_id: None,
                dry_run: false,
                entity_id: entity_four.file.entity.id.clone(),
                expected_revision: entity_four.revision,
            })
            .expect("edit E4");

        let purged_four = core
            .purge_document_history(&HistoryDocumentTarget {
                entity_id: Some(entity_four.file.entity.id),
                relative_path: None,
            })
            .expect("purge E4 history");
        assert_eq!(purged_four.deleted_entries, 1);
        let entity_three_history = core
            .list_document_history(&HistoryListRequest {
                entity_id: Some(entity_three.file.entity.id),
                ..HistoryListRequest::default()
            })
            .expect("list E3 recovery history");
        assert_eq!(
            entity_three_history.total_count, 1,
            "deleted E3 recovery snapshot must survive purging E4 at reused path"
        );
    }

    #[test]
    fn restore_valid_nom_snapshot_with_none_metadata_entity_id_rejects_index_degraded() {
        let vault = TempVaultGuard::new("restore-degraded-none-entity-id");
        let local_data = TempVaultGuard::new("restore-degraded-none-entity-id-data");
        let mut core = core_with_app_plugins();
        core.configure_local_data_dir(local_data.root())
            .expect("configure local data dir");
        let _ = core
            .open_vault(vault.path_str(), false)
            .expect("open test vault");
        let created = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: Some("notes/old.nom".to_owned()),
                title: "old".to_owned(),
            })
            .expect("create notes/old.nom");
        let entity_id = created.file.entity.id.clone();
        let database_path = core
            .active_vault_db_dir()
            .expect("active vault db dir before close")
            .join("index.sqlite3");
        let _ = core.close_vault();

        // Force Degraded mode by blocking index.sqlite3 with a directory.
        let _ = fs::remove_file(&database_path);
        let _ = fs::remove_file(database_path.with_extension("sqlite3-wal"));
        let _ = fs::remove_file(database_path.with_extension("sqlite3-shm"));
        fs::create_dir_all(database_path.join("blocker")).expect("create sqlite blocker dir");

        let mut degraded = core_with_app_plugins();
        degraded
            .configure_local_data_dir(local_data.root())
            .expect("configure degraded local data dir");
        let snapshot = degraded
            .open_vault(vault.path_str(), false)
            .expect("open degraded");
        assert_eq!(snapshot.index_health.status, IndexHealthStatus::Degraded);

        // 1. Raw invalid save while Degraded followed by move while Degraded.
        let broken = degraded
            .save_raw_nom_file("notes/old.nom", "BROKEN\n", &created.revision)
            .expect("save broken while degraded");
        let revision_broken = match broken {
            RawNomSaveResult::Invalid { revision, .. } => Some(revision),
            RawNomSaveResult::Valid { .. } => None,
        }
        .expect("expected Invalid raw save");
        let _ = degraded
            .save_raw_nom_file("notes/old.nom", &created.raw_nom, &revision_broken)
            .expect("restore valid raw while degraded");

        // Also capture a snapshot via delete_vault_file while Degraded (which stores entity_id = None),
        // then recreate at notes/new.nom.
        let _ = degraded
            .move_vault_file("notes/old.nom", "notes/new.nom", None)
            .expect("move file while degraded");
        assert!(!vault.root().join("notes/old.nom").exists());
        assert!(vault.root().join("notes/new.nom").is_file());

        let listed = degraded
            .list_document_history(&HistoryListRequest {
                change_group_id: None,
                entity_id: None,
                limit: Some(10),
                relative_path: Some("notes/old.nom".to_owned()),
            })
            .expect("list history");
        let captured_entry = listed
            .entries
            .iter()
            .find(|entry| entry.previous_revision == created.revision)
            .expect("captured valid E1 snapshot");

        let result = degraded.restore_document_version(&HistoryRestoreRequest {
            entry_id: captured_entry.entry_id.clone(),
            expected_revision: None,
        });
        assert!(
            matches!(result, Err(CoreError::IndexDegraded)),
            "valid .nom restore in Degraded mode must return IndexDegraded, got {result:?}"
        );
        assert!(
            !vault.root().join("notes/old.nom").exists(),
            "must not recreate duplicate entity at stale pre-move path"
        );

        // 2. Also verify a snapshot whose persisted metadata truly has entity_id == None
        //    (captured via delete_vault_file while Degraded): must reject IndexDegraded while degraded
        //    and restore at the live moved path after repair.
        let _ = degraded
            .delete_vault_file("notes/new.nom", None)
            .expect("delete notes/new.nom while degraded");
        let deleted_list = degraded
            .list_document_history(&HistoryListRequest {
                change_group_id: None,
                entity_id: None,
                limit: Some(10),
                relative_path: Some("notes/new.nom".to_owned()),
            })
            .expect("list deleted history");
        let none_id_entry = deleted_list
            .entries
            .iter()
            .find(|entry| entry.entity_id.is_none() && entry.previous_revision == created.revision)
            .expect("delete_vault_file in degraded mode captures entity_id = None");
        let moved_raw = format!(
            "NOM 1.0.0\n\ndocument {entity_id} 2026-12-06T00:00:09Z {{\n    doc_spec 0.1.0\n}}\n"
        );
        fs::write(vault.root().join("notes/final.nom"), &moved_raw).expect("write notes/final.nom");

        let degraded_none_restore = degraded.restore_document_version(&HistoryRestoreRequest {
            entry_id: none_id_entry.entry_id.clone(),
            expected_revision: None,
        });
        assert!(
            matches!(degraded_none_restore, Err(CoreError::IndexDegraded)),
            "valid .nom snapshot with metadata entity_id == None must return IndexDegraded, got {degraded_none_restore:?}"
        );
        assert!(!vault.root().join("notes/new.nom").exists());

        // Repair index -> restoring none_id_entry must target live moved path notes/final.nom.
        fs::remove_dir_all(&database_path).expect("remove sqlite blocker");
        let _ = degraded.repair_index(true).expect("repair index");
        let final_entity = degraded
            .get_entity(&entity_id)
            .expect("get entity at final path");
        assert_eq!(final_entity.relative_path, "notes/final.nom");
        let restored_at_live = degraded
            .restore_document_version(&HistoryRestoreRequest {
                entry_id: none_id_entry.entry_id.clone(),
                expected_revision: Some(final_entity.revision),
            })
            .expect("restore none-entity-id snapshot onto live moved path");
        assert_eq!(restored_at_live.relative_path, "notes/final.nom");
        assert!(!vault.root().join("notes/new.nom").exists());
    }

    #[test]
    fn restore_document_version_does_not_overwrite_unrelated_live_entity_from_unindexed_duplicate_snapshot(
    ) {
        let (_vault, mut core) = open_test_core("history-duplicate-hijack");

        // 1. Create live indexed document notes/b.nom (entity E_b, v1).
        let entity_b_v1 = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: Some("notes/b.nom".to_owned()),
                title: "b".to_owned(),
            })
            .expect("create notes/b.nom");
        let entity_b_id = entity_b_v1.file.entity.id.clone();
        let raw_b_v1 = entity_b_v1.raw_nom.clone();
        let revision_b_v1 = entity_b_v1.revision.clone();

        // 2. Create notes/a.nom, overwrite it with duplicate raw_b_v1 (unindexed), then overwrite
        //    notes/a.nom with invalid syntax so HistoryStore records a snapshot for notes/a.nom
        //    with entity_id == None and bytes == raw_b_v1.
        let entity_a = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: Some("notes/a.nom".to_owned()),
                title: "a".to_owned(),
            })
            .expect("create notes/a.nom");
        let duplicate_save_first = core
            .save_raw_nom_file("notes/a.nom", &raw_b_v1, &entity_a.revision)
            .expect("save duplicate raw_b_v1 at notes/a.nom");
        let revision_a_duplicate_first = match duplicate_save_first {
            RawNomSaveResult::Invalid { revision, .. } => Some(revision),
            RawNomSaveResult::Valid { .. } => None,
        }
        .expect("expected Invalid duplicate_entity_id");

        let broken_save = core
            .save_raw_nom_file(
                "notes/a.nom",
                "BROKEN SYNTAX\n",
                &revision_a_duplicate_first,
            )
            .expect("save broken syntax at notes/a.nom");
        let revision_a_broken = match broken_save {
            RawNomSaveResult::Invalid { revision, .. } => Some(revision),
            RawNomSaveResult::Valid { .. } => None,
        }
        .expect("expected Invalid broken syntax");

        let listed = core
            .list_document_history(&HistoryListRequest {
                change_group_id: None,
                entity_id: None,
                limit: Some(10),
                relative_path: Some("notes/a.nom".to_owned()),
            })
            .expect("list history for notes/a.nom");
        let duplicate_snapshot = listed
            .entries
            .iter()
            .find(|entry| entry.previous_revision == revision_b_v1 && entry.entity_id.is_none())
            .expect("duplicate snapshot at notes/a.nom has entity_id == None")
            .clone();

        // 3. Advance notes/b.nom (E_b) to v2 with new content.
        let entity_b_v2 = core
            .append_block(&AppendBlockRequest {
                block: new_text_block("Important B v2"),
                change_group_id: None,
                dry_run: false,
                entity_id: entity_b_id.clone(),
                expected_revision: revision_b_v1,
            })
            .expect("update notes/b.nom to v2");
        let revision_b_v2 = entity_b_v2.revision.clone();

        // 3b. While notes/a.nom holds BROKEN SYNTAX, restoring duplicate_snapshot with notes/a.nom's
        //     revision must reject with DuplicateEntityId (never leak notes/b.nom in RevisionConflict).
        let broken_restore = core.restore_document_version(&HistoryRestoreRequest {
            entry_id: duplicate_snapshot.entry_id.clone(),
            expected_revision: Some(revision_a_broken.clone()),
        });
        assert!(
            matches!(broken_restore, Err(CoreError::DuplicateEntityId)),
            "expected DuplicateEntityId while notes/a.nom holds broken syntax, got {broken_restore:?}"
        );

        // 4. Write notes/b.nom's v2 text into notes/a.nom so notes/a.nom is a live file at rev_b2.
        let entity_b_v2_detail = core
            .get_entity(&entity_b_id)
            .expect("read notes/b.nom v2 raw_nom");
        let duplicate_save_second = core
            .save_raw_nom_file(
                "notes/a.nom",
                &entity_b_v2_detail.raw_nom,
                &revision_a_broken,
            )
            .expect("save duplicate raw_b_v2 at notes/a.nom");
        let revision_a_duplicate_second = match duplicate_save_second {
            RawNomSaveResult::Invalid { revision, .. } => Some(revision),
            RawNomSaveResult::Valid { .. } => None,
        }
        .expect("expected Invalid duplicate_entity_id");
        assert_eq!(revision_a_duplicate_second, revision_b_v2);

        // 5. Restoring notes/a.nom's duplicate snapshot with notes/a.nom's live revision MUST reject
        //    with DuplicateEntityId and MUST NOT overwrite notes/b.nom.
        let result = core.restore_document_version(&HistoryRestoreRequest {
            entry_id: duplicate_snapshot.entry_id.clone(),
            expected_revision: Some(revision_a_duplicate_second),
        });
        assert!(
            matches!(result, Err(CoreError::DuplicateEntityId)),
            "expected DuplicateEntityId, got {result:?}"
        );
        let live_b = core
            .get_entity(&entity_b_id)
            .expect("notes/b.nom still live");
        assert!(
            live_b.raw_nom.contains("Important B v2"),
            "notes/b.nom v2 content was clobbered by notes/a.nom history restore: {}",
            live_b.raw_nom
        );

        // 6. Deleting notes/a.nom and attempting to recreate it with expected_revision = None must
        //    also return DuplicateEntityId instead of leaking notes/b.nom's path and revision.
        let _ = core
            .delete_vault_file("notes/a.nom", None)
            .expect("delete notes/a.nom");
        let recreate_result = core.restore_document_version(&HistoryRestoreRequest {
            entry_id: duplicate_snapshot.entry_id,
            expected_revision: None,
        });
        assert!(
            matches!(recreate_result, Err(CoreError::DuplicateEntityId)),
            "expected DuplicateEntityId on deleted duplicate recreate, got {recreate_result:?}"
        );
        let live_b_after = core
            .get_entity(&entity_b_id)
            .expect("notes/b.nom still live after recreate attempt");
        assert!(live_b_after.raw_nom.contains("Important B v2"));
    }
}
