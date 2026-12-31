// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end multi-device synchronization tests for Phase 0 synced vault settings
//! (`.stratomicon/settings.nom` and `.stratomicon/settings/plugins/<plugin_id>.nom`,
//! `STRAT-CONFIG-015`) over [`SyncSimulator`] and [`SyncEngine`].

#![forbid(unsafe_code)]

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::Duration;

    use stratomicon_core::{
        shared_plugin_settings_remote_path, ArgumentToken, BlockMember, BlockNode, ConflictKind,
        CreateEntityRequest, DeviceConfig, FieldNode, NomUtcTimestamp, PutCondition, RemoteError,
        ResolveSyncConflictRequest, SettingsBucket, SettingsReadView, SettingsScope, SettingsValue,
        SettingsWriteOptions, SyncConflictResolutionStrategy, SyncRemote, SyncSimulator,
        SHARED_VAULT_SETTINGS_REMOTE_PATH,
    };

    static SETTINGS_SYNC_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let seq = SETTINGS_SYNC_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "stratomicon-settings-sync-{label}-{}-{seq}",
                process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).expect("create temp test dir");
            Self { path }
        }

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn utc(raw: &str) -> NomUtcTimestamp {
        NomUtcTimestamp::parse_strict(raw).expect("valid utc")
    }

    fn repo_core_plugins_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("plugins")
            .join("core")
    }

    fn new_two_device_simulator(root: &Path, initial: &str) -> SyncSimulator {
        let mut simulator = SyncSimulator::new(root, utc(initial)).expect("create simulator");
        for id in ["dev-a", "dev-b"] {
            let _ = simulator
                .add_device(DeviceConfig::new(id).with_core_plugins_dir(repo_core_plugins_dir()))
                .expect("add device");
        }
        simulator
    }

    fn doc_request(
        relative_path: &str,
        body: &str,
        modified: NomUtcTimestamp,
    ) -> CreateEntityRequest {
        CreateEntityRequest {
            attributes: BTreeMap::new(),
            blocks: vec![BlockNode {
                attributes: BTreeMap::new(),
                children: vec![BlockMember::Field(FieldNode {
                    argument_spans: Vec::new(),
                    arguments: vec![ArgumentToken::QuotedString(body.to_owned())],
                    name: "body".to_owned(),
                    span: None,
                })],
                directive: "text".to_owned(),
                id: "blk01".to_owned(),
                modified: Some(modified),
                span: None,
            }],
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

    #[test]
    fn concurrent_offline_first_create_merges_without_entity_mismatch_and_converges() {
        let temp = TempDirGuard::new("offline-first-create");
        let mut sim = new_two_device_simulator(temp.path(), "2026-12-30T10:00:00Z");

        let editor = SettingsScope::global("editor").expect("editor");
        let global = SettingsScope::global("global").expect("global");
        let docs = SettingsScope::plugin("app-docs").expect("app-docs");

        // Device A writes editor.tab_width = 2 and global.theme = "light" offline.
        let _ = sim
            .device_mut("dev-a")
            .expect("dev-a")
            .core_mut()
            .settings_set(
                &editor,
                "tab_width",
                SettingsValue::Int(2),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("dev-a tab_width");
        let _ = sim
            .device_mut("dev-a")
            .expect("dev-a")
            .core_mut()
            .settings_set(
                &global,
                "theme",
                SettingsValue::String("light".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("dev-a theme");

        // Device B writes editor.word_wrap = true and app-docs bookmark offline.
        let mut bm = BTreeMap::new();
        let mut item = BTreeMap::new();
        item.insert(
            "label".to_owned(),
            SettingsValue::String("Inbox".to_owned()),
        );
        bm.insert("bm_inbox".to_owned(), SettingsValue::Record(item));
        let _ = sim
            .device_mut("dev-b")
            .expect("dev-b")
            .core_mut()
            .settings_set(
                &editor,
                "word_wrap",
                SettingsValue::Bool(true),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("dev-b word_wrap");
        let _ = sim
            .device_mut("dev-b")
            .expect("dev-b")
            .core_mut()
            .plugin_settings_set(
                "app-docs",
                &docs,
                "bookmarks",
                SettingsValue::Record(bm),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("dev-b bookmark");

        let docs_remote_path = shared_plugin_settings_remote_path("app-docs");

        // Sync A -> B -> A.
        let alpha_initial_sync = sim.sync_device("dev-a").expect("sync a1");
        assert!(alpha_initial_sync
            .pushed
            .contains(&SHARED_VAULT_SETTINGS_REMOTE_PATH.to_owned()));
        assert!(!alpha_initial_sync.has_unresolved_conflicts());

        let beta_merge_sync = sim.sync_device("dev-b").expect("sync b1");
        assert!(beta_merge_sync
            .merged
            .contains(&SHARED_VAULT_SETTINGS_REMOTE_PATH.to_owned()));
        assert!(beta_merge_sync.pushed.contains(&docs_remote_path));
        assert!(!beta_merge_sync.has_unresolved_conflicts());

        let alpha_pull_sync = sim.sync_device("dev-a").expect("sync a2");
        assert!(alpha_pull_sync
            .pulled
            .contains(&SHARED_VAULT_SETTINGS_REMOTE_PATH.to_owned()));
        assert!(alpha_pull_sync.pulled.contains(&docs_remote_path));
        assert!(!alpha_pull_sync.has_unresolved_conflicts());

        for rel in [SHARED_VAULT_SETTINGS_REMOTE_PATH, docs_remote_path.as_str()] {
            let bytes_a = fs::read(sim.device("dev-a").expect("dev-a").vault_dir().join(rel))
                .expect("read a");
            let bytes_b = fs::read(sim.device("dev-b").expect("dev-b").vault_dir().join(rel))
                .expect("read b");
            assert_eq!(bytes_a, bytes_b, "converged bytes mismatch for {rel}");
        }

        for id in ["dev-a", "dev-b"] {
            let doc = sim.device(id).expect(id).core().settings_document();
            assert_eq!(doc.get_global_i64("editor", "tab_width"), Some(2));
            assert_eq!(doc.get_global_bool("editor", "word_wrap"), Some(true));
            assert_eq!(doc.get_global_str("global", "theme"), Some("light"));
            assert!(doc.get(&docs, "bookmarks").is_some());
        }
        let _ = sim
            .verify_vaults_converged("dev-a", "dev-b")
            .expect("converged");
    }

    #[test]
    fn concurrent_record_edits_and_empty_scope_resets_converge_without_deletion_conflict() {
        let temp = TempDirGuard::new("record-and-empty-scope");
        let mut sim = new_two_device_simulator(temp.path(), "2026-12-30T11:00:00Z");

        let editor = SettingsScope::global("editor").expect("editor");
        let docs = SettingsScope::plugin("app-docs").expect("app-docs");

        // Seed baseline on Device A and sync to Device B.
        let mut base_bm = BTreeMap::new();
        let mut keep_entry = BTreeMap::new();
        keep_entry.insert("group".to_owned(), SettingsValue::String("Work".to_owned()));
        keep_entry.insert("label".to_owned(), SettingsValue::String("Home".to_owned()));
        base_bm.insert("b_keep".to_owned(), SettingsValue::Record(keep_entry));
        let mut drop_entry = BTreeMap::new();
        drop_entry.insert("label".to_owned(), SettingsValue::String("Old".to_owned()));
        base_bm.insert("b_drop".to_owned(), SettingsValue::Record(drop_entry));

        let _ = sim
            .device_mut("dev-a")
            .expect("dev-a")
            .core_mut()
            .plugin_settings_set(
                "app-docs",
                &docs,
                "bookmarks",
                SettingsValue::Record(base_bm.clone()),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("seed bookmarks");
        let _ = sim
            .device_mut("dev-a")
            .expect("dev-a")
            .core_mut()
            .settings_set(
                &editor,
                "tab_width",
                SettingsValue::Int(4),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("seed editor");

        let _ = sim.sync_device("dev-a").expect("sync seed a");
        let _ = sim.sync_device("dev-b").expect("sync seed b");

        // Advance clock; Device A updates b_keep.label, drops b_drop, adds b_a, and clears editor scope.
        let _ = sim.advance_all_clocks(Duration::from_mins(5));
        let mut bm_a = base_bm.clone();
        bm_a.remove("b_drop");
        if let Some(SettingsValue::Record(ref mut entry)) = bm_a.get_mut("b_keep") {
            entry.insert(
                "label".to_owned(),
                SettingsValue::String("Home A".to_owned()),
            );
        }
        let mut new_a = BTreeMap::new();
        new_a.insert(
            "label".to_owned(),
            SettingsValue::String("Added A".to_owned()),
        );
        bm_a.insert("b_a".to_owned(), SettingsValue::Record(new_a));
        let _ = sim
            .device_mut("dev-a")
            .expect("dev-a")
            .core_mut()
            .plugin_settings_set(
                "app-docs",
                &docs,
                "bookmarks",
                SettingsValue::Record(bm_a),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("edit bm a");
        let _ = sim
            .device_mut("dev-a")
            .expect("dev-a")
            .core_mut()
            .settings_reset_scope(
                &editor,
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("reset editor scope on a");

        // Device B concurrently updates b_keep.group, adds b_b, and adds editor.word_wrap = true.
        let mut bm_b = base_bm;
        if let Some(SettingsValue::Record(ref mut entry)) = bm_b.get_mut("b_keep") {
            entry.insert(
                "group".to_owned(),
                SettingsValue::String("Pinned".to_owned()),
            );
        }
        let mut new_b = BTreeMap::new();
        new_b.insert(
            "label".to_owned(),
            SettingsValue::String("Added B".to_owned()),
        );
        bm_b.insert("b_b".to_owned(), SettingsValue::Record(new_b));
        let _ = sim
            .device_mut("dev-b")
            .expect("dev-b")
            .core_mut()
            .plugin_settings_set(
                "app-docs",
                &docs,
                "bookmarks",
                SettingsValue::Record(bm_b),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("edit bm b");
        let _ = sim
            .device_mut("dev-b")
            .expect("dev-b")
            .core_mut()
            .settings_set(
                &editor,
                "word_wrap",
                SettingsValue::Bool(true),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("edit editor b");

        // Sync A -> B -> A: zero DeletionConflict, nested record keys merged, b_drop stays deleted.
        let _ = sim.sync_device("dev-a").expect("sync a");
        let b_res = sim.sync_device("dev-b").expect("sync b");
        assert!(
            !b_res.has_unresolved_conflicts(),
            "no DeletionConflict allowed: {b_res:?}"
        );
        let _ = sim.sync_device("dev-a").expect("sync a final");

        for id in ["dev-a", "dev-b"] {
            let doc = sim.device(id).expect(id).core().settings_document();
            let bookmarks = match doc.get(&docs, "bookmarks") {
                Some(SettingsValue::Record(map)) => Some(map),
                _ => None,
            }
            .expect("expected merged bookmarks");
            assert!(
                !bookmarks.contains_key("b_drop"),
                "b_drop deletion must persist on {id}"
            );
            assert!(bookmarks.contains_key("b_a"), "b_a must survive on {id}");
            assert!(bookmarks.contains_key("b_b"), "b_b must survive on {id}");
            let keep = match bookmarks.get("b_keep") {
                Some(SettingsValue::Record(map)) => Some(map),
                _ => None,
            }
            .expect("expected b_keep");
            assert_eq!(
                keep.get("label"),
                Some(&SettingsValue::String("Home A".to_owned()))
            );
            assert_eq!(
                keep.get("group"),
                Some(&SettingsValue::String("Pinned".to_owned()))
            );
            assert_eq!(doc.get_global_bool("editor", "word_wrap"), Some(true));
        }
    }

    #[test]
    fn phase0_propagates_excluded_paths_and_retention_days_before_phase1_in_same_sync_cycle() {
        let temp = TempDirGuard::new("phase0-to-phase1-propagation");
        let mut sim = new_two_device_simulator(temp.path(), "2026-12-30T12:00:00Z");

        let core_scope = SettingsScope::global("core").expect("core");
        let sync_scope = SettingsScope::global("sync").expect("sync");

        // Device A configures vault_shared excluded_paths = ["private/**"] and retention_days = 7,
        // and creates a public note.
        let _ = sim
            .device_mut("dev-a")
            .expect("dev-a")
            .core_mut()
            .settings_set(
                &core_scope,
                "excluded_paths",
                SettingsValue::StringList(vec!["private/**".to_owned()]),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("set excluded_paths");
        let _ = sim
            .device_mut("dev-a")
            .expect("dev-a")
            .core_mut()
            .settings_set(
                &sync_scope,
                "tombstone_retention_days",
                SettingsValue::Int(7),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("set retention_days");
        let _ = sim
            .device_mut("dev-a")
            .expect("dev-a")
            .create_entity(&doc_request(
                "public/welcome.nom",
                "Hello public",
                utc("2026-12-30T12:00:00Z"),
            ))
            .expect("create public note");

        let _ = sim.sync_device("dev-a").expect("dev-a initial sync");

        // Device B locally creates `private/local-secret.nom` BEFORE ever syncing!
        let _ = sim
            .device_mut("dev-b")
            .expect("dev-b")
            .create_entity(&doc_request(
                "private/local-secret.nom",
                "Never upload me",
                utc("2026-12-30T12:00:00Z"),
            ))
            .expect("create local private note on b");

        // On Device B's VERY FIRST sync, Phase 0 pulls `core.excluded_paths = ["private/**"]`
        // BEFORE Phase 1 runs, so `private/local-secret.nom` is NEVER uploaded to remote!
        let b_sync = sim.sync_device("dev-b").expect("dev-b first sync");
        assert!(b_sync
            .pulled
            .contains(&SHARED_VAULT_SETTINGS_REMOTE_PATH.to_owned()));
        assert!(b_sync.pulled.contains(&"public/welcome.nom".to_owned()));
        assert!(
            !b_sync.pushed.contains(&"private/local-secret.nom".to_owned()),
            "Phase 0 excluded_paths must block uploading private/local-secret.nom in the SAME sync cycle"
        );
        assert_eq!(
            sim.remote()
                .get_object("private/local-secret.nom")
                .expect("check remote"),
            None,
            "excluded file must never reach remote"
        );
        assert_eq!(
            sim.device("dev-b")
                .expect("dev-b")
                .core()
                .settings_document()
                .tombstone_retention_days(),
            7
        );
        assert_eq!(
            sim.device("dev-b")
                .expect("dev-b")
                .core()
                .settings_document()
                .vault_excluded_paths(),
            vec!["private/**".to_owned()]
        );
    }

    #[test]
    fn phase0_strips_forged_privilege_scopes_and_handles_corrupt_or_rolled_back_remotes() {
        let temp = TempDirGuard::new("security-and-rollback");
        let mut sim = new_two_device_simulator(temp.path(), "2026-12-30T13:00:00Z");

        // 1. Seed a hostile remote `.stratomicon/settings.nom` attempting server + plugins escalation.
        let hostile_nom = concat!(
            "NOM 1.0.0\n\n",
            "settings VaultCfg01 2026-12-30T13:00:00Z {\n",
            "    settings_spec 1.0.0\n",
            "    tier vault_shared\n\n",
            "    editor g-editor 2026-12-30T13:00:00Z {\n",
            "        tab_width 2\n",
            "    }\n\n",
            "    plugins g-plugins 2026-12-30T13:00:00Z {\n",
            "        allow_external true\n",
            "    }\n\n",
            "    server g-server 2026-12-30T13:00:00Z {\n",
            "        allow_remote_vault_switch true\n",
            "        auto_start true\n",
            "    }\n",
            "}\n"
        );
        let _ = sim
            .remote()
            .put_object(
                SHARED_VAULT_SETTINGS_REMOTE_PATH,
                hostile_nom.as_bytes(),
                PutCondition::IfNoneMatch,
            )
            .expect("seed hostile remote shared settings");

        let pull_a = sim.sync_device("dev-a").expect("dev-a pulls and strips");
        assert!(pull_a
            .pulled
            .contains(&SHARED_VAULT_SETTINGS_REMOTE_PATH.to_owned()));
        let doc_a = sim
            .device("dev-a")
            .expect("dev-a")
            .core()
            .settings_document();
        assert_eq!(doc_a.get_global_i64("editor", "tab_width"), Some(2));
        assert_eq!(
            doc_a.get_global_bool("plugins", "allow_external"),
            Some(false)
        );
        assert_eq!(doc_a.get_global_bool("server", "auto_start"), Some(false));
        assert_eq!(
            doc_a.get_global_bool("server", "allow_remote_vault_switch"),
            Some(false)
        );
        let local_a_text = fs::read_to_string(
            sim.device("dev-a")
                .expect("dev-a")
                .vault_dir()
                .join(SHARED_VAULT_SETTINGS_REMOTE_PATH),
        )
        .expect("read stripped local shared settings");
        assert!(
            !local_a_text.contains("g-server"),
            "disallowed server block must be stripped on disk"
        );
        assert!(
            !local_a_text.contains("g-plugins"),
            "disallowed plugins block must be stripped on disk"
        );

        // 2. Capture remote snapshot, advance setting, then restore backup -> SyncGenerationRollback!
        let _ = sim.advance_all_clocks(Duration::from_mins(2));
        let editor = SettingsScope::global("editor").expect("editor");
        let _ = sim
            .device_mut("dev-a")
            .expect("dev-a")
            .core_mut()
            .settings_set(
                &editor,
                "tab_width",
                SettingsValue::Int(6),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("dev-a set tab_width=6");
        let _ = sim.sync_device("dev-a").expect("push clean v1");
        let backup = sim.capture_remote_snapshot().expect("capture backup");

        let _ = sim.advance_all_clocks(Duration::from_mins(2));
        let _ = sim
            .device_mut("dev-a")
            .expect("dev-a")
            .core_mut()
            .settings_set(
                &editor,
                "tab_width",
                SettingsValue::Int(8),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("dev-a set tab_width=8");
        let _ = sim.sync_device("dev-a").expect("push v2");

        sim.restore_remote_snapshot(&backup)
            .expect("restore old backup");
        let rollback_sync = sim.sync_device("dev-a").expect("sync detects rollback");
        assert!(
            rollback_sync.conflicts.iter().any(|c| {
                c.kind == ConflictKind::SyncGenerationRollback
                    && c.relative_path == SHARED_VAULT_SETTINGS_REMOTE_PATH
            }),
            "expected SyncGenerationRollback conflict on .stratomicon/settings.nom: {rollback_sync:?}"
        );
        assert_eq!(
            sim.device("dev-a")
                .expect("dev-a")
                .core()
                .settings_document()
                .get_global_i64("editor", "tab_width"),
            Some(8),
            "newer local synced setting must be preserved during rollback"
        );

        // Resolving the rollback conflict via KeepLocal works cleanly via SettingsStore (no FileStore failure).
        let conflict_id = rollback_sync
            .conflicts
            .iter()
            .find(|c| c.relative_path == SHARED_VAULT_SETTINGS_REMOTE_PATH)
            .expect("rollback conflict")
            .conflict_id
            .clone();
        let detail = sim
            .device("dev-a")
            .expect("dev-a")
            .core()
            .get_sync_conflict(&conflict_id)
            .expect("conflict detail");
        let resolved = sim
            .device_mut("dev-a")
            .expect("dev-a")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id,
                expected_revision: detail.local.revision,
                merged_content: None,
                strategy: SyncConflictResolutionStrategy::KeepLocal,
            })
            .expect("KeepLocal resolution on .stratomicon/settings.nom must succeed");
        assert_eq!(resolved.relative_path, SHARED_VAULT_SETTINGS_REMOTE_PATH);

        // 3. Corrupt remote `.stratomicon/settings.nom` records CorruptRemoteFile without clobbering local;
        //    KeepBoth is rejected for singleton settings, while ApplyManualMerge routes through SettingsStore
        //    and strips disallowed privileged scopes.
        let _ = sim
            .remote()
            .corrupt_remote_object(SHARED_VAULT_SETTINGS_REMOTE_PATH, b"NOT NOM {{{".to_vec())
            .expect("inject corrupt remote settings");
        let corrupt_sync = sim
            .sync_device("dev-b")
            .expect("dev-b detects corrupt remote");
        assert!(
            corrupt_sync.conflicts.iter().any(|c| {
                c.kind == ConflictKind::CorruptRemoteFile
                    && c.relative_path == SHARED_VAULT_SETTINGS_REMOTE_PATH
            }),
            "corrupt remote .stratomicon/settings.nom must record CorruptRemoteFile"
        );
        let corrupt_conflict_id = corrupt_sync
            .conflicts
            .iter()
            .find(|c| c.relative_path == SHARED_VAULT_SETTINGS_REMOTE_PATH)
            .expect("corrupt conflict")
            .conflict_id
            .clone();
        let corrupt_detail = sim
            .device("dev-b")
            .expect("dev-b")
            .core()
            .get_sync_conflict(&corrupt_conflict_id)
            .expect("corrupt conflict detail");
        assert!(
            sim.device_mut("dev-b")
                .expect("dev-b")
                .core_mut()
                .resolve_sync_conflict(&ResolveSyncConflictRequest {
                    block_resolutions: None,
                    conflict_id: corrupt_conflict_id.clone(),
                    expected_revision: corrupt_detail.local.revision.clone(),
                    merged_content: None,
                    strategy: SyncConflictResolutionStrategy::KeepBoth,
                })
                .is_err(),
            "KeepBoth must be rejected for singleton .stratomicon/settings.nom"
        );
        let manual_nom = concat!(
            "NOM 1.0.0\n\n",
            "settings VaultCfg01 2026-12-30T14:00:00Z {\n",
            "    settings_spec 1.0.0\n",
            "    tier vault_shared\n\n",
            "    editor g-editor 2026-12-30T14:00:00Z {\n",
            "        tab_width 3\n",
            "    }\n\n",
            "    server g-server 2026-12-30T14:00:00Z {\n",
            "        auto_start true\n",
            "    }\n",
            "}\n"
        );
        let manual_resolved = sim
            .device_mut("dev-b")
            .expect("dev-b")
            .core_mut()
            .resolve_sync_conflict(&ResolveSyncConflictRequest {
                block_resolutions: None,
                conflict_id: corrupt_conflict_id,
                expected_revision: corrupt_detail.local.revision,
                merged_content: Some(manual_nom.to_owned()),
                strategy: SyncConflictResolutionStrategy::ApplyManualMerge,
            })
            .expect("ApplyManualMerge on .stratomicon/settings.nom must succeed via SettingsStore");
        assert_eq!(
            manual_resolved.relative_path,
            SHARED_VAULT_SETTINGS_REMOTE_PATH
        );
        let doc_b = sim
            .device("dev-b")
            .expect("dev-b")
            .core()
            .settings_document();
        assert_eq!(doc_b.get_global_i64("editor", "tab_width"), Some(3));
        assert_eq!(
            doc_b.get_global_bool("server", "auto_start"),
            Some(false),
            "ApplyManualMerge must strip disallowed server scope"
        );
    }

    #[test]
    fn large_bookmarks_and_graph_preset_records_roundtrip_and_merge_across_devices() {
        let dir = TempDirGuard::new("large-records");
        let mut sim = new_two_device_simulator(dir.path(), "2026-12-30T15:00:00Z");

        let docs_scope = SettingsScope::plugin("app-docs").expect("app-docs scope");
        let graph_scope = SettingsScope::plugin("app-graph").expect("app-graph scope");

        // Build 127 bookmarks + 15 graph presets (with nested color groups) on dev-a so the
        // nested sub-block count exceeds 128 while staying within MAX_SYNCED_TOTAL_BLOCKS (1024).
        let mut initial_bookmarks = BTreeMap::new();
        for index in 0..127 {
            let mut item = BTreeMap::new();
            item.insert(
                "kind".to_owned(),
                SettingsValue::String("entity".to_owned()),
            );
            item.insert(
                "target".to_owned(),
                SettingsValue::String(format!("BmEnt{index:05}")),
            );
            initial_bookmarks.insert(format!("e_BmEnt{index:05}"), SettingsValue::Record(item));
        }
        let mut initial_groups = BTreeMap::new();
        initial_groups.insert(
            "g_0000000000000001".to_owned(),
            SettingsValue::String("Work".to_owned()),
        );

        let mut initial_presets = BTreeMap::new();
        for preset_idx in 0..15 {
            let mut groups = BTreeMap::new();
            for rule_idx in 0..10 {
                let mut rule = BTreeMap::new();
                rule.insert(
                    "color".to_owned(),
                    SettingsValue::String(format!("slot-{}", (rule_idx % 9) + 1)),
                );
                rule.insert("kind".to_owned(), SettingsValue::String("tag".to_owned()));
                rule.insert("order".to_owned(), SettingsValue::Int(rule_idx));
                rule.insert(
                    "value".to_owned(),
                    SettingsValue::String(format!("tag-{rule_idx}")),
                );
                rule.insert("visible".to_owned(), SettingsValue::Bool(true));
                groups.insert(format!("r_rule_{rule_idx}"), SettingsValue::Record(rule));
            }
            let mut preset = BTreeMap::new();
            preset.insert(
                "color_by".to_owned(),
                SettingsValue::String("custom".to_owned()),
            );
            preset.insert("groups".to_owned(), SettingsValue::Record(groups));
            preset.insert(
                "name".to_owned(),
                SettingsValue::String(format!("Preset {preset_idx}")),
            );
            preset.insert("order".to_owned(), SettingsValue::Int(preset_idx));
            initial_presets.insert(
                format!("preset_{preset_idx:02}"),
                SettingsValue::Record(preset),
            );
        }

        let seed_core = sim.device_mut("dev-a").expect("dev-a").core_mut();
        let seed_epoch = seed_core.vault_epoch();
        seed_core
            .settings_set_batch(
                &docs_scope,
                &[
                    (
                        "bookmarks".to_owned(),
                        Some(SettingsValue::Record(initial_bookmarks.clone())),
                    ),
                    (
                        "bookmark_groups".to_owned(),
                        Some(SettingsValue::Record(initial_groups)),
                    ),
                ],
                SettingsWriteOptions::new(SettingsBucket::VaultShared)
                    .with_expected_vault_epoch(seed_epoch),
            )
            .expect("write 127 bookmarks into vault_shared");
        seed_core
            .settings_set(
                &graph_scope,
                "presets",
                SettingsValue::Record(initial_presets.clone()),
                SettingsWriteOptions::new(SettingsBucket::VaultShared)
                    .with_expected_vault_epoch(seed_epoch),
            )
            .expect("write 15x10 nested graph presets into vault_shared");

        sim.sync_device("dev-a").expect("push initial records");
        sim.sync_device("dev-b").expect("pull initial records");

        // Concurrently add bookmark #128 on dev-a and preset #16 on dev-b, then merge cleanly.
        let mut expanded_bookmarks = initial_bookmarks;
        let mut extra_bookmark = BTreeMap::new();
        extra_bookmark.insert(
            "kind".to_owned(),
            SettingsValue::String("entity".to_owned()),
        );
        extra_bookmark.insert(
            "target".to_owned(),
            SettingsValue::String("BmEnt00127".to_owned()),
        );
        expanded_bookmarks.insert(
            "e_BmEnt00127".to_owned(),
            SettingsValue::Record(extra_bookmark),
        );

        let writer_first = sim.device_mut("dev-a").expect("dev-a").core_mut();
        let epoch_first = writer_first.vault_epoch();
        writer_first
            .settings_set(
                &docs_scope,
                "bookmarks",
                SettingsValue::Record(expanded_bookmarks),
                SettingsWriteOptions::new(SettingsBucket::VaultShared)
                    .with_expected_vault_epoch(epoch_first),
            )
            .expect("dev-a adds 128th bookmark");

        let mut expanded_presets = initial_presets;
        let mut extra_preset = BTreeMap::new();
        extra_preset.insert(
            "color_by".to_owned(),
            SettingsValue::String("tag".to_owned()),
        );
        extra_preset.insert(
            "name".to_owned(),
            SettingsValue::String("Preset 15".to_owned()),
        );
        extra_preset.insert("order".to_owned(), SettingsValue::Int(15));
        expanded_presets.insert("preset_15".to_owned(), SettingsValue::Record(extra_preset));

        let writer_second = sim.device_mut("dev-b").expect("dev-b").core_mut();
        let epoch_second = writer_second.vault_epoch();
        writer_second
            .settings_set(
                &graph_scope,
                "presets",
                SettingsValue::Record(expanded_presets),
                SettingsWriteOptions::new(SettingsBucket::VaultShared)
                    .with_expected_vault_epoch(epoch_second),
            )
            .expect("dev-b adds 16th preset");

        sim.sync_device("dev-a")
            .expect("dev-a pushes 128th bookmark");
        let merge_summary = sim
            .sync_device("dev-b")
            .expect("dev-b merges 128 bookmarks + 16 presets without conflict");
        assert!(
            merge_summary.conflicts.is_empty(),
            "expected conflict-free SettingsBlockMerger convergence, got: {:?}",
            merge_summary.conflicts
        );
        sim.sync_device("dev-a").expect("dev-a pulls merged result");

        for device_name in ["dev-a", "dev-b"] {
            let core = sim.device(device_name).expect(device_name).core();
            let bookmarks_read = core
                .settings_get(
                    &docs_scope,
                    Some("bookmarks"),
                    SettingsReadView::Bucket(SettingsBucket::VaultShared),
                )
                .expect("read synced bookmarks");
            match bookmarks_read.value {
                Some(SettingsValue::Record(bookmarks_map)) => {
                    assert_eq!(bookmarks_map.len(), 128);
                    assert!(bookmarks_map.contains_key("e_BmEnt00127"));
                }
                other => assert!(
                    matches!(other, Some(SettingsValue::Record(_))),
                    "{device_name}: expected Record for bookmarks"
                ),
            }

            let presets_read = core
                .settings_get(
                    &graph_scope,
                    Some("presets"),
                    SettingsReadView::Bucket(SettingsBucket::VaultShared),
                )
                .expect("read synced presets");
            match presets_read.value {
                Some(SettingsValue::Record(presets_map)) => {
                    assert_eq!(presets_map.len(), 16);
                    assert!(presets_map.contains_key("preset_15"));
                }
                other => assert!(
                    matches!(other, Some(SettingsValue::Record(_))),
                    "{device_name}: expected Record for presets"
                ),
            }
        }
    }

    #[test]
    fn phase0_merges_concurrent_per_plugin_settings_files_and_rejects_legacy_remote_paths() {
        let dir = TempDirGuard::new("per-plugin-first-create");
        let mut sim = new_two_device_simulator(dir.path(), "2026-12-30T16:00:00Z");

        let docs_scope = SettingsScope::plugin("app-docs").expect("app-docs");
        let docs_remote_path = shared_plugin_settings_remote_path("app-docs");

        // Reject legacy .stratomicon/config.nom and non-settings .stratomicon/plugins/* on remote.
        for forbidden in [
            ".stratomicon/config.nom",
            ".stratomicon/plugins/ext/plugin.nom",
            ".stratomicon/settings/plugins/core.nom",
        ] {
            assert!(
                matches!(
                    sim.remote()
                        .put_object(forbidden, b"NOM 1.0.0\n", PutCondition::IfNoneMatch),
                    Err(RemoteError::InvalidPath { .. })
                ),
                "remote must reject `{forbidden}`"
            );
        }

        // Device A and Device B BOTH create `.stratomicon/settings/plugins/app-docs.nom` offline
        // with disjoint keys (same deterministic plugin entity ID -> zero EntityIdMismatch).
        let _ = sim
            .device_mut("dev-a")
            .expect("dev-a")
            .core_mut()
            .plugin_settings_set(
                "app-docs",
                &docs_scope,
                "outline_open",
                SettingsValue::Bool(true),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("dev-a outline_open");
        let _ = sim
            .device_mut("dev-b")
            .expect("dev-b")
            .core_mut()
            .plugin_settings_set(
                "app-docs",
                &docs_scope,
                "sort_order",
                SettingsValue::String("modified".to_owned()),
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            )
            .expect("dev-b sort_order");

        let a1 = sim
            .sync_device("dev-a")
            .expect("dev-a push plugin settings");
        assert!(a1.pushed.contains(&docs_remote_path));
        assert!(!a1.has_unresolved_conflicts());

        let b1 = sim
            .sync_device("dev-b")
            .expect("dev-b merge plugin settings");
        assert!(b1.merged.contains(&docs_remote_path));
        assert!(!b1.has_unresolved_conflicts());

        let a2 = sim
            .sync_device("dev-a")
            .expect("dev-a pull merged plugin settings");
        assert!(a2.pulled.contains(&docs_remote_path));
        assert!(!a2.has_unresolved_conflicts());

        for device_id in ["dev-a", "dev-b"] {
            let doc = sim
                .device(device_id)
                .expect(device_id)
                .core()
                .settings_document();
            assert_eq!(
                doc.get(&docs_scope, "outline_open"),
                Some(&SettingsValue::Bool(true))
            );
            assert_eq!(
                doc.get(&docs_scope, "sort_order"),
                Some(&SettingsValue::String("modified".to_owned()))
            );
        }
        let bytes_a = fs::read(
            sim.device("dev-a")
                .expect("dev-a")
                .vault_dir()
                .join(&docs_remote_path),
        )
        .expect("read dev-a app-docs.nom");
        let bytes_b = fs::read(
            sim.device("dev-b")
                .expect("dev-b")
                .vault_dir()
                .join(&docs_remote_path),
        )
        .expect("read dev-b app-docs.nom");
        assert_eq!(bytes_a, bytes_b);
    }
}
