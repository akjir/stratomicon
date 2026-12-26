// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Core integration tests for local device-only version history under
//! `<vault_root>/.stratomicon/history/`:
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
        AppendBlockRequest, ArgumentToken, BeginChangeGroupRequest, BlockMember, ConfigScope,
        ConfigValue, CoreApi, CoreError, CreateEntityRequest, EntityFilter, FieldNode,
        HistoryDocumentTarget, HistoryListRequest, HistoryOrigin, HistoryRestoreRequest,
        MutationSource, NewBlockInput, OpenedVaultFile,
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

    fn count_blob_files(vault_root: &Path) -> usize {
        let blobs_dir = vault_root
            .join(".stratomicon")
            .join("history")
            .join("blobs");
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
        assert_eq!(empty_list.total_count, 0);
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
        let (vault, mut core) = open_test_core("retention-pruning");
        let history_scope = ConfigScope::module("history").expect("history scope");

        // Cap per-document versions to 2.
        let _ = core
            .set_config_option(
                history_scope.clone(),
                "max_entries_per_document",
                ConfigValue::Integer(2),
            )
            .expect("set max_entries_per_document");

        let created = core
            .create_entity(&CreateEntityRequest {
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
            count_blob_files(vault.root()),
            2,
            "orphan blobs must be deleted"
        );

        // Now set a tight vault-wide max_total_bytes that fits only the next snapshot (not 2 snapshots).
        let current_doc = core.get_entity(&entity_id).expect("read current entity");
        let budget_bytes = u64::try_from(current_doc.raw_nom.len()).expect("fit u64") + 50;
        let _ = core
            .set_config_option(
                history_scope,
                "max_total_bytes",
                ConfigValue::Integer(i64::try_from(budget_bytes).expect("fit i64")),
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
            count_blob_files(vault.root()),
            1,
            "orphan blobs after byte budget prune must be removed"
        );
    }

    #[test]
    fn opt_out_excluded_paths_purge_and_vault_isolation_work_without_leakage() {
        let (vault, mut core) = open_test_core("privacy-isolation");
        let history_scope = ConfigScope::module("history").expect("history scope");

        // 1. Excluded paths must never record history.
        let _ = core
            .set_config_option(
                history_scope.clone(),
                "excluded_paths",
                ConfigValue::StringList(vec!["private/".to_owned(), "*.secret.txt".to_owned()]),
            )
            .expect("set excluded_paths");

        let secret_doc = core
            .create_entity(&CreateEntityRequest {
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

        // 2. Isolation: .stratomicon/history/ never appears in list_entities, list_vault_files, list_folders, or rebuild_index.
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
        assert_eq!(count_blob_files(vault.root()), 1);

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
        assert!(!vault.root().join(".stratomicon").join("history").exists());

        // 5. Disabled history (enabled = false) writes zero history files.
        let _ = core
            .set_config_option(history_scope, "enabled", ConfigValue::Bool(false))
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
        let (vault, mut core) = open_test_core("fault-isolation");
        let logging_scope = ConfigScope::module("logging").expect("logging scope");
        let _ = core
            .set_config_option(logging_scope, "enabled", ConfigValue::Bool(true))
            .expect("enable logging");

        let created = core
            .create_entity(&CreateEntityRequest {
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: doc_spec_fields(),
                relative_path: None,
                title: "Resilient".to_owned(),
            })
            .expect("create entity");
        let entity_id = created.file.entity.id.clone();

        // Sabotage `.stratomicon/history` by placing a regular file at the directory path.
        let history_path = vault.root().join(".stratomicon").join("history");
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
}
