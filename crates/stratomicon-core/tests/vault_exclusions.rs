// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end integration tests for vault-level path exclusion rules (`core.excluded_paths`)
//! across unified settings tiers, `FileStore`, `SQLite` indexing, reconciliation, local version
//! history, and `WebDAV` synchronization.

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};

    use stratomicon_core::{
        CoreApi, CoreError, CoreEvent, CreateEntityRequest, EntityFilter, EventReplay,
        ExternalFileReconcileOutcome, HistoryDocumentTarget, HistoryListRequest,
        HistoryRestoreRequest, IndexHealthStatus, MutationSource, OpenedVaultFile, PutCondition,
        QueryFilter, ResolveSyncConflictRequest, SettingsBucket, SettingsReadView, SettingsScope,
        SettingsValue, SettingsWriteOptions, SyncConflictResolutionStrategy, SyncEngine,
        SyncRemote, SyncStrategy, VaultFileFilter, VaultQuery, WebDavAuth, WebDavConfig,
        WebDavRemote, LOCAL_SETTINGS_FILE_NAME, VAULT_SHARED_SETTINGS_FILE_NAME,
    };
    use stratomicon_library::nom_base::{ArgumentToken, FieldNode};

    use crate::common::{core_with_app_plugins, unique_temp_vault};
    use crate::webdav_server::TestWebDavServer;

    /// RAII temporary workspace directory removed automatically on drop.
    struct TempWorkspace {
        root: PathBuf,
    }

    impl TempWorkspace {
        fn new(label: &str) -> Self {
            let root = unique_temp_vault(label);
            fs::create_dir_all(&root).expect("create temp workspace");
            Self { root }
        }

        fn join(&self, segment: &str) -> PathBuf {
            self.root.join(segment)
        }
    }

    impl Drop for TempWorkspace {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn core_scope() -> SettingsScope {
        SettingsScope::global("core").expect("valid core scope")
    }

    fn set_excluded_paths(core: &mut CoreApi, patterns: &[&str]) {
        let values = patterns.iter().map(|item| (*item).to_owned()).collect();
        core.settings_set(
            &core_scope(),
            "excluded_paths",
            SettingsValue::StringList(values),
            SettingsWriteOptions::new(SettingsBucket::VaultLocal),
        )
        .expect("persist core.excluded_paths");
    }

    fn seed_nom_file(root: &Path, relative_path: &str, entity_id: &str, text: &str) {
        let full_path = root.join(relative_path);
        if let Some(parent) = full_path.parent() {
            fs::create_dir_all(parent).expect("create parent dirs");
        }
        let body = format!(
            "NOM 1.0.0\n\ndocument {entity_id} 2026-12-01T10:00:00Z {{\n    text b10001 2026-12-01T10:00:00Z {{\n        content \"{text}\"\n    }}\n}}\n"
        );
        fs::write(&full_path, body).expect("write seeded .nom file");
    }

    fn seed_text_file(root: &Path, relative_path: &str, content: &str) {
        let full_path = root.join(relative_path);
        if let Some(parent) = full_path.parent() {
            fs::create_dir_all(parent).expect("create parent dirs");
        }
        fs::write(&full_path, content).expect("write seeded text file");
    }

    #[test]
    fn config_excluded_paths_defaults_per_vault_scoping_and_validation() {
        let workspace = TempWorkspace::new("config-tiers");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let vault_one = workspace.join("vault-one");
        let vault_two = workspace.join("vault-two");
        fs::create_dir_all(&vault_one).expect("create vault one");
        fs::create_dir_all(&vault_two).expect("create vault two");

        let mut core = core_with_app_plugins();
        core.configure_settings_path(&settings_path)
            .expect("attach device settings.json");
        assert_eq!(
            core.settings_get(
                &core_scope(),
                Some("excluded_paths"),
                SettingsReadView::Effective,
            )
            .expect("read default excluded_paths")
            .value,
            Some(SettingsValue::StringList(Vec::new()))
        );

        let _ = core
            .open_vault(vault_one.to_str().expect("utf8"), false)
            .expect("open vault one");
        set_excluded_paths(&mut core, &["Agents/", "AGENTS.md", "Notizen/"]);

        // Stored per-vault in vault_local, not leaking into device settings.json or vault two.
        assert_eq!(core.device_vault_excluded_paths(), Vec::<String>::new());
        assert_eq!(
            core.settings_get(
                &core_scope(),
                Some("excluded_paths"),
                SettingsReadView::Effective,
            )
            .expect("read vault one exclusions")
            .value,
            Some(SettingsValue::StringList(vec![
                "Agents/".to_owned(),
                "AGENTS.md".to_owned(),
                "Notizen/".to_owned(),
            ]))
        );

        let _ = core
            .open_vault(vault_two.to_str().expect("utf8"), false)
            .expect("open vault two");
        assert_eq!(
            core.settings_get(
                &core_scope(),
                Some("excluded_paths"),
                SettingsReadView::Effective,
            )
            .expect("read vault two exclusions")
            .value,
            Some(SettingsValue::StringList(Vec::new()))
        );

        // Re-opening vault one restores its vault_local exclusions.
        let _ = core
            .open_vault(vault_one.to_str().expect("utf8"), false)
            .expect("reopen vault one");
        assert_eq!(
            core.settings_get(
                &core_scope(),
                Some("excluded_paths"),
                SettingsReadView::Effective,
            )
            .expect("restored vault one exclusions")
            .value,
            Some(SettingsValue::StringList(vec![
                "Agents/".to_owned(),
                "AGENTS.md".to_owned(),
                "Notizen/".to_owned(),
            ]))
        );

        // Strict typing rejects bare String and preserves single-item StringList bijectively.
        assert!(matches!(
            core.settings_set(
                &core_scope(),
                "excluded_paths",
                SettingsValue::String("Private/".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            ),
            Err(CoreError::ConfigInvalidValue { .. })
        ));
        core.settings_set(
            &core_scope(),
            "excluded_paths",
            SettingsValue::StringList(vec!["Private/".to_owned()]),
            SettingsWriteOptions::new(SettingsBucket::VaultLocal),
        )
        .expect("single-item pattern list");
        assert_eq!(
            core.settings_get(
                &core_scope(),
                Some("excluded_paths"),
                SettingsReadView::Effective,
            )
            .expect("read single-item pattern list")
            .value,
            Some(SettingsValue::StringList(vec!["Private/".to_owned()]))
        );

        // Invalid patterns and count limits are rejected cleanly.
        for bad in ["", "   ", "../escape", "dir\0bad", "line1\nline2"] {
            let err = core
                .settings_set(
                    &core_scope(),
                    "excluded_paths",
                    SettingsValue::StringList(vec![bad.to_owned()]),
                    SettingsWriteOptions::new(SettingsBucket::VaultLocal),
                )
                .expect_err("invalid pattern must fail");
            assert!(
                matches!(
                    err,
                    CoreError::ConfigInvalidValue { .. } | CoreError::ConfigControlCharacter { .. }
                ),
                "expected ConfigInvalidValue or ConfigControlCharacter for `{bad:?}`, got {err:?}"
            );
        }
        let oversized = "a".repeat(513);
        assert!(matches!(
            core.settings_set(
                &core_scope(),
                "excluded_paths",
                SettingsValue::StringList(vec![oversized]),
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            ),
            Err(CoreError::ConfigInvalidValue { .. })
        ));
        let too_many: Vec<String> = (0..65).map(|idx| format!("dir-{idx}/")).collect();
        assert!(matches!(
            core.settings_set(
                &core_scope(),
                "excluded_paths",
                SettingsValue::StringList(too_many),
                SettingsWriteOptions::new(SettingsBucket::VaultLocal),
            ),
            Err(CoreError::ConfigInvalidValue { .. } | CoreError::ConfigValueTooLarge { .. })
        ));

        // Standalone mode honors vault_shared `.stratomicon/settings.nom`.
        let shared_vault = workspace.join("vault-shared");
        let meta_dir = shared_vault.join(".stratomicon");
        fs::create_dir_all(&meta_dir).expect("create .stratomicon");
        fs::write(
            meta_dir.join(VAULT_SHARED_SETTINGS_FILE_NAME),
            concat!(
                "NOM 1.0.0\n\n",
                "settings VaultCfg01 2026-12-06T12:00:00Z {\n",
                "    settings_spec 1.0.0\n",
                "    tier vault_shared\n\n",
                "    core g-core 2026-12-06T12:00:00Z {\n",
                "        list excluded_paths {\n",
                "            values \"Notizen/\" \"AGENTS.md\"\n",
                "        }\n",
                "    }\n",
                "}\n",
            ),
        )
        .expect("write vault_shared settings.nom");
        seed_nom_file(&shared_vault, "Public.nom", "4pubShared", "Public text");
        seed_nom_file(
            &shared_vault,
            "Notizen/Private.nom",
            "4prvShared",
            "Private text",
        );
        seed_text_file(&shared_vault, "AGENTS.md", "Agent rules");

        let mut standalone = core_with_app_plugins();
        let _ = standalone
            .open_vault(shared_vault.to_str().expect("utf8"), false)
            .expect("open shared vault");
        let visible_paths: Vec<String> = standalone
            .list_vault_files()
            .expect("list files")
            .into_iter()
            .map(|entry| entry.relative_path)
            .collect();
        assert_eq!(visible_paths, vec!["Public.nom".to_owned()]);
    }

    #[test]
    fn filestore_blocks_discovery_direct_access_oracles_and_folder_escapes() {
        let workspace = TempWorkspace::new("filestore-guards");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let vault_root = workspace.join("vault");
        fs::create_dir_all(&vault_root).expect("create vault");

        seed_nom_file(&vault_root, "Public.nom", "4pubEnt001", "Visible note");
        seed_nom_file(
            &vault_root,
            "Notizen/Diary.nom",
            "4prvEnt001",
            "Secret diary",
        );
        seed_text_file(&vault_root, "AGENTS.md", "Private agent instructions");
        seed_text_file(&vault_root, "Agents/prompt.md", "Prompt body");
        seed_nom_file(
            &vault_root,
            "docs/public.nom",
            "4docPub001",
            "Docs visible note",
        );
        seed_nom_file(
            &vault_root,
            "docs/private/secret.nom",
            "4docPrv001",
            "Docs hidden note",
        );
        seed_text_file(&vault_root, "plain/readme.txt", "Plain file");

        let mut core = core_with_app_plugins();
        core.configure_settings_path(&settings_path)
            .expect("configure settings");
        let _ = core
            .open_vault(vault_root.to_str().expect("utf8"), false)
            .expect("open vault");
        let agents_revision = match core
            .open_vault_file("AGENTS.md", None)
            .expect("open AGENTS.md before exclusion")
        {
            OpenedVaultFile::RawText { revision, .. } => Some(revision),
            _ => None,
        }
        .expect("expected RawText for AGENTS.md");
        set_excluded_paths(
            &mut core,
            &["Agents/", "AGENTS.md", "Notizen/", "docs/private/"],
        );

        let files: Vec<String> = core
            .list_vault_files()
            .expect("list_vault_files")
            .into_iter()
            .map(|entry| entry.relative_path)
            .collect();
        assert_eq!(
            files,
            vec![
                "Public.nom".to_owned(),
                "docs/public.nom".to_owned(),
                "plain/readme.txt".to_owned(),
            ]
        );

        let folders = core.list_folders().expect("list_folders");
        assert_eq!(folders, vec!["docs".to_owned(), "plain".to_owned()]);

        // Paged file listing rejects excluded folder prefixes directly.
        assert!(matches!(
            core.list_vault_files_page(&VaultFileFilter {
                folder_prefix: Some("Notizen".to_owned()),
                ..VaultFileFilter::default()
            }),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.list_vault_files_page(&VaultFileFilter {
                folder_prefix: Some("docs/private".to_owned()),
                ..VaultFileFilter::default()
            }),
            Err(CoreError::PathExcluded)
        ));

        // Direct reads, writes, copies, moves, deletes, validation, and binary preflight fail closed.
        assert!(matches!(
            core.open_vault_file("Notizen/Diary.nom", None),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.open_vault_file("AGENTS.md", None),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.read_vault_file_bytes("Agents/prompt.md"),
            Err(CoreError::PathExcluded)
        ));
        // Zero existence oracle: non-existent path inside excluded directory returns PathExcluded, not FileNotFound.
        assert!(matches!(
            core.open_vault_file("Notizen/does-not-exist.nom", None),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.read_vault_file_bytes("Notizen/does-not-exist.txt"),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: Vec::new(),
                relative_path: Some("Notizen/Blocked.nom".to_owned()),
                title: "Blocked".to_owned(),
            }),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.create_raw_text_file("Notizen/new.md", "blocked"),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.save_raw_text_file("AGENTS.md", "tamper", &agents_revision),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.copy_vault_file("Notizen/Diary.nom", "PublicCopy.nom"),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.copy_vault_file("Public.nom", "Notizen/Copy.nom"),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.move_vault_file("Public.nom", "Notizen/Moved.nom", None),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.delete_vault_file("AGENTS.md", None),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.validate_raw_nom(Some("Notizen/Diary.nom"), "NOM 1.0.0\n"),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.preflight_binary_vault_file("Notizen/image.png"),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.create_folder("Notizen/sub"),
            Err(CoreError::PathExcluded)
        ));

        // Folder-escape and recursive-delete protection: parent `docs` contains excluded `docs/private/`.
        assert!(matches!(
            core.rename_folder("docs", "public_docs"),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.delete_folder("docs", true),
            Err(CoreError::PathExcluded)
        ));
        // Moving an un-excluded folder into an excluded target prefix is blocked.
        assert!(matches!(
            core.move_folder("plain", "Notizen/plain"),
            Err(CoreError::PathExcluded)
        ));
        // Excluded files on disk remain completely untouched.
        assert!(vault_root.join("docs/private/secret.nom").is_file());
        assert!(vault_root.join("AGENTS.md").is_file());
    }

    #[test]
    fn sqlite_index_live_updates_rebuilds_and_reconciliation_honor_exclusions() {
        let workspace = TempWorkspace::new("sqlite-index");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let vault_root = workspace.join("vault");
        fs::create_dir_all(&vault_root).expect("create vault");

        seed_nom_file(&vault_root, "Public.nom", "4idxPub001", "Shared keyword");
        seed_nom_file(
            &vault_root,
            "Notizen/Secret.nom",
            "4idxPrv001",
            "UniqueSecretToken",
        );

        let mut core = core_with_app_plugins();
        core.configure_settings_path(&settings_path)
            .expect("configure settings");
        let _ = core
            .open_vault(vault_root.to_str().expect("utf8"), false)
            .expect("open vault");
        assert_eq!(
            core.list_entities(&EntityFilter::default())
                .expect("initial entities")
                .len(),
            2
        );

        let event_cursor = core.current_event_seq();
        set_excluded_paths(&mut core, &["Notizen/"]);

        // Newly excluded entity disappears from SQLite and FTS5 immediately and emits IndexRebuilt.
        let events = match core.events_since(event_cursor) {
            EventReplay::Events(events) => Some(events),
            EventReplay::ResyncRequired { .. } => None,
        }
        .expect("expected replayed events after exclusion update");
        assert!(
            events
                .iter()
                .any(|env| matches!(env.event, CoreEvent::IndexRebuilt { .. })),
            "changing core.excluded_paths must emit IndexRebuilt"
        );
        let entities = core
            .list_entities(&EntityFilter::default())
            .expect("filtered entities");
        assert_eq!(entities.len(), 1);
        assert_eq!(entities[0].id, "4idxPub001");
        assert!(matches!(
            core.get_entity("4idxPrv001"),
            Err(CoreError::EntityNotFound)
        ));
        let fts_hits = core
            .list_entities(&EntityFilter {
                search_query: Some("UniqueSecretToken".to_owned()),
                ..EntityFilter::default()
            })
            .expect("fts query");
        assert_eq!(fts_hits.len(), 0);
        let query_hits = core
            .query_vault(&VaultQuery {
                filter: Some(QueryFilter::PathPrefix {
                    prefix: "Notizen".to_owned(),
                }),
                ..VaultQuery::default()
            })
            .expect("query_vault");
        assert_eq!(query_hits.items.len(), 0);

        // Off-lock rebuild and concurrent exclusion update trigger catch-up sync at commit time.
        let prepared = core
            .prepare_index_rebuild()
            .expect("prepare off-lock rebuild");
        let built = prepared.build_staging().expect("build off-lock staging");
        set_excluded_paths(&mut core, &["Notizen/", "Public.nom"]);
        let committed = core
            .commit_index_rebuild(built)
            .expect("commit off-lock rebuild");
        assert_eq!(committed.index_status, IndexHealthStatus::Current);
        assert_eq!(
            core.list_entities(&EntityFilter::default())
                .expect("entities after concurrent exclusion update")
                .len(),
            0
        );

        // Un-excluding re-indexes previously hidden files immediately.
        set_excluded_paths(&mut core, &["Notizen/"]);
        assert_eq!(
            core.list_entities(&EntityFilter::default())
                .expect("restored public entity")
                .len(),
            1
        );

        // External file reconciliation for an excluded path stays silent and never indexes it.
        let seq_before_reconcile = core.current_event_seq();
        let outcome = core
            .reconcile_external_file_change("Notizen/Secret.nom", MutationSource::FileWatcher)
            .expect("reconcile excluded file");
        assert_eq!(outcome, ExternalFileReconcileOutcome::Unchanged);
        let reconcile_events = match core.events_since(seq_before_reconcile) {
            EventReplay::Events(reconcile_events) => Some(reconcile_events),
            EventReplay::ResyncRequired { .. } => None,
        }
        .expect("unexpected resync after silent reconcile");
        assert_eq!(reconcile_events.len(), 0);
        assert!(matches!(
            core.get_entity("4idxPrv001"),
            Err(CoreError::EntityNotFound)
        ));
    }

    #[test]
    fn history_hides_and_blocks_newly_excluded_paths() {
        let workspace = TempWorkspace::new("history-exclusions");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let vault_root = workspace.join("vault");
        fs::create_dir_all(&vault_root).expect("create vault");

        let mut core = core_with_app_plugins();
        core.configure_settings_path(&settings_path)
            .expect("configure settings");
        let _ = core
            .open_vault(vault_root.to_str().expect("utf8"), false)
            .expect("open vault");

        // Create and save both a public and private file BEFORE adding exclusion so snapshots exist.
        let public_created = core
            .create_raw_text_file("Public.md", "v1 public")
            .expect("create public");
        let _ = core
            .save_raw_text_file("Public.md", "v2 public", &public_created.revision)
            .expect("update public");
        let _ = core.create_folder("Notizen").expect("create Notizen");
        let secret_created = core
            .create_raw_text_file("Notizen/Secret.md", "v1 secret")
            .expect("create secret");
        let _ = core
            .save_raw_text_file("Notizen/Secret.md", "v2 secret", &secret_created.revision)
            .expect("update secret");
        let secret_doc = core
            .create_entity(&CreateEntityRequest {
                attributes: std::collections::BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: vec![FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::BareWord("0.1.0".to_owned())],
                    name: "doc_spec".to_owned(),
                    span: None,
                }],
                relative_path: Some("Notizen/SecretDoc.nom".to_owned()),
                title: "Secret doc".to_owned(),
            })
            .expect("create secret doc");
        let updated_raw = format!(
            "NOM 1.0.0\n\ndocument {} 2026-12-01T10:00:01Z {{\n    doc_spec 0.1.0\n    text b10002 2026-12-01T10:00:01Z {{\n        content \"Secret body\"\n    }}\n}}\n",
            secret_doc.file.entity.id,
        );
        let _ = core
            .save_raw_nom(
                &secret_doc.file.entity.id,
                &updated_raw,
                &secret_doc.revision,
            )
            .expect("update secret doc");

        let before = core
            .list_document_history(&HistoryListRequest {
                limit: Some(50),
                ..HistoryListRequest::default()
            })
            .expect("list history before exclusion");
        let secret_entry = before
            .entries
            .iter()
            .find(|entry| entry.path == "Notizen/Secret.md")
            .expect("secret snapshot exists before exclusion")
            .clone();
        let public_entry = before
            .entries
            .iter()
            .find(|entry| entry.path == "Public.md")
            .expect("public snapshot exists before exclusion")
            .clone();

        set_excluded_paths(&mut core, &["Notizen/"]);

        let after = core
            .list_document_history(&HistoryListRequest {
                limit: Some(50),
                ..HistoryListRequest::default()
            })
            .expect("list history after exclusion");
        assert!(after
            .entries
            .iter()
            .all(|entry| !entry.path.starts_with("Notizen/")));
        assert_eq!(after.total_count, 1);
        assert_eq!(after.total_bytes, public_entry.byte_size);

        assert!(matches!(
            core.list_document_history(&HistoryListRequest {
                limit: Some(50),
                relative_path: Some("Notizen/Secret.md".to_owned()),
                ..HistoryListRequest::default()
            }),
            Err(CoreError::PathExcluded)
        ));
        assert!(matches!(
            core.get_history_snapshot(&secret_entry.entry_id),
            Err(CoreError::HistoryEntryNotFound)
        ));
        assert!(matches!(
            core.restore_document_version(&HistoryRestoreRequest {
                entry_id: secret_entry.entry_id.clone(),
                expected_revision: None,
            }),
            Err(CoreError::HistoryEntryNotFound)
        ));
        assert!(matches!(
            core.purge_document_history(&HistoryDocumentTarget {
                entity_id: None,
                relative_path: Some("Notizen/Secret.md".to_owned()),
            }),
            Err(CoreError::PathExcluded)
        ));
        let entity_purge = core
            .purge_document_history(&HistoryDocumentTarget {
                entity_id: Some(secret_doc.file.entity.id.clone()),
                relative_path: None,
            })
            .expect("purge by excluded entity_id must not leak or delete excluded history");
        assert_eq!(entity_purge.deleted_entries, 0);

        // Removing exclusions confirms preserved excluded history was untouched.
        set_excluded_paths(&mut core, &[]);
        let restored_list = core
            .list_document_history(&HistoryListRequest {
                limit: Some(50),
                ..HistoryListRequest::default()
            })
            .expect("list history after clearing exclusions");
        assert!(restored_list
            .entries
            .iter()
            .any(|entry| entry.path == "Notizen/SecretDoc.nom"));
    }

    #[test]
    fn webdav_sync_ignores_excluded_paths_without_deleting_remote_and_hides_conflicts() {
        let workspace = TempWorkspace::new("webdav-exclusions");
        let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
        let vault_root = workspace.join("vault");
        fs::create_dir_all(&vault_root).expect("create vault");

        seed_nom_file(&vault_root, "Public.nom", "4synPub001", "Public synced");
        seed_nom_file(
            &vault_root,
            "Notizen/SyncedBefore.nom",
            "4synPrv001",
            "Synced before exclusion",
        );

        let server = TestWebDavServer::start();
        let remote = WebDavRemote::new(
            WebDavConfig {
                allow_insecure_local_http: true,
                endpoint_url: server.endpoint_url().to_owned(),
                ..WebDavConfig::default()
            },
            WebDavAuth::None,
        )
        .expect("construct loopback WebDAV remote");

        let mut core = core_with_app_plugins();
        core.configure_settings_path(&settings_path)
            .expect("configure settings");
        let _ = core
            .open_vault(vault_root.to_str().expect("utf8"), false)
            .expect("open vault");
        let engine = SyncEngine::new();

        // Cycle 1: before exclusions, both Public.nom and Notizen/SyncedBefore.nom sync to remote.
        let summary_one = engine
            .sync_once(&mut core, &remote)
            .expect("initial sync before exclusion");
        assert!(summary_one.pushed.contains(&"Public.nom".to_owned()));
        assert!(summary_one
            .pushed
            .contains(&"Notizen/SyncedBefore.nom".to_owned()));

        // Create a real conflict on Notizen/SyncedBefore.nom BEFORE excluding Notizen/.
        let current_remote_etag = remote
            .list_objects()
            .expect("list remote")
            .into_iter()
            .find(|meta| meta.path == "Notizen/SyncedBefore.nom")
            .expect("synced remote object")
            .etag;
        let remote_conflicting = "NOM 1.0.0\n\ndocument 4synPrv001 2026-12-02T10:00:00Z {\n    text b10001 2026-12-02T10:00:00Z {\n        content \"Remote conflicting version\"\n    }\n}\n";
        let _ = remote
            .put_object(
                "Notizen/SyncedBefore.nom",
                remote_conflicting.as_bytes(),
                PutCondition::IfMatch(current_remote_etag),
            )
            .expect("update remote private file");
        // Local divergent edit + incompatible entity ID triggers EntityMismatch conflict.
        seed_nom_file(
            &vault_root,
            "Notizen/SyncedBefore.nom",
            "4synPrv999",
            "Local divergent ID",
        );
        let _ = core.rebuild_index().expect("rebuild index");
        let conflict_cycle = engine
            .sync_once(&mut core, &remote)
            .expect("sync to produce conflict before exclusion");
        assert_ne!(conflict_cycle.conflicts.len(), 0);
        let excluded_conflict_id = conflict_cycle.conflicts[0].conflict_id.clone();

        // Now enable exclusions covering Notizen/ and AGENTS.md, then seed both remote-only and
        // local-only excluded files to verify neither direction syncs.
        seed_nom_file(
            &vault_root,
            "Notizen/LocalNew.nom",
            "4synLoc001",
            "Never pushed",
        );
        seed_text_file(&vault_root, "AGENTS.md", "local agents");
        let _ = remote
            .put_object(
                "Notizen/RemoteOnly.nom",
                b"NOM 1.0.0\n\ndocument 4synRem001 2026-12-02T10:00:00Z {\n}\n",
                PutCondition::IfNoneMatch,
            )
            .expect("seed remote excluded file");
        let _ = remote
            .put_object("AGENTS.md", b"remote agents", PutCondition::IfNoneMatch)
            .expect("seed remote AGENTS.md");
        set_excluded_paths(&mut core, &["Notizen/", "AGENTS.md"]);

        assert_eq!(
            core.get_sync_rules_for("Notizen/LocalNew.nom")
                .expect("sync rules for excluded .nom")
                .rules
                .strategy,
            SyncStrategy::Ignore
        );
        assert_eq!(
            core.get_sync_rules_for("AGENTS.md")
                .expect("sync rules for excluded text")
                .rules
                .strategy,
            SyncStrategy::Ignore
        );

        // Pre-existing conflict on excluded path is hidden from list/status and blocked on get/resolve/clear.
        assert_eq!(core.list_sync_conflicts().expect("list conflicts").len(), 0);
        let status = core.get_sync_status().expect("sync status");
        assert_eq!(status.unresolved_conflict_count, 0);
        assert_eq!(status.baseline_entry_count, 1);
        assert!(matches!(
            core.get_sync_conflict(&excluded_conflict_id),
            Err(CoreError::SyncConflictNotFound)
        ));
        assert!(matches!(
            core.resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: excluded_conflict_id.clone(),
                expected_revision: None,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            }),
            Err(CoreError::SyncConflictNotFound)
        ));
        assert!(!core
            .clear_sync_conflict(&excluded_conflict_id)
            .expect("clear hidden conflict returns false"));

        // Cycle 2: sync runs cleanly, never pushes Notizen/LocalNew.nom, never pulls Notizen/RemoteOnly.nom,
        // and NEVER deletes previously synced Notizen/SyncedBefore.nom from the remote server!
        let summary_two = engine
            .sync_once(&mut core, &remote)
            .expect("sync with exclusions active");
        assert_eq!(summary_two.pushed.len(), 0);
        assert_eq!(summary_two.pulled.len(), 0);
        assert_eq!(summary_two.deleted_remote.len(), 0);
        assert_eq!(summary_two.conflicts.len(), 0);

        let remote_paths: Vec<String> = remote
            .list_objects()
            .expect("list remote objects")
            .into_iter()
            .map(|meta| meta.path)
            .collect();
        assert!(
            remote_paths.contains(&"Notizen/SyncedBefore.nom".to_owned()),
            "excluding a previously synced folder must never delete remote WebDAV files"
        );
        assert!(
            !remote_paths.contains(&"Notizen/LocalNew.nom".to_owned()),
            "newly created excluded local file must never be pushed"
        );
        assert!(
            !vault_root.join("Notizen/RemoteOnly.nom").exists(),
            "remote file matching local exclusion must never be pulled"
        );
    }
}
