// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! External integration tests verifying [`CoreApi`] vault session, known-vault registry,
//! directory initialization, and vault v1 folder/metadata mutations.

#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};

#[cfg(unix)]
use stratomicon_core::VaultFileFilter;
use stratomicon_core::{
    CoreApi, CoreError, CoreEvent, CoreVaultPhase, CreateEntityRequest, EntityFilter, EntityNode,
    EventReplay, FileNode, HistoryListRequest, IndexHealthStatus, NomUtcTimestamp, PluginError,
    Revision, RuntimeHealth, RuntimeMode, RuntimeStatus, SettingsBucket, SettingsScope,
    SettingsValue, SettingsWriteOptions, SimulatedClock, SimulatedRemote, SyncEngine,
    VaultMutationResult, LOCAL_SETTINGS_FILE_NAME, VAULT_SHARED_SETTINGS_FILE_NAME,
    WORKSPACE_STATE_FILE_NAME,
};

use crate::common;

fn seed_vault_v1_workspace(
    label: &str,
) -> Result<(PathBuf, PathBuf, CoreApi), Box<dyn std::error::Error>> {
    let workspace = common::unique_temp_vault(label);
    let settings_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let vault_plugins_dir = vault_dir.join(".stratomicon").join("plugins");
    fs::create_dir_all(vault_dir.join("notes"))?;
    fs::create_dir_all(vault_dir.join("archive"))?;
    fs::create_dir_all(&vault_plugins_dir)?;
    fs::write(
        vault_dir.join("notes").join("report.pdf"),
        b"%PDF-1.7\nbody",
    )?;
    fs::write(vault_dir.join("notes").join("scratch.txt"), "hello world")?;

    let writer_ext = vault_plugins_dir.join("ext-writer");
    let reader_ext = vault_plugins_dir.join("ext-reader");
    fs::create_dir_all(&writer_ext)?;
    fs::create_dir_all(&reader_ext)?;
    fs::write(
        writer_ext.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 8eXtWrIt01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-writer\n    name \"Ext Writer\"\n    version 0.1.0\n    origin external\n    permissions file:write\n}\n",
    )?;
    fs::write(
        reader_ext.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 8eXtReAd01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-reader\n    name \"Ext Reader\"\n    version 0.1.0\n    origin external\n    permissions file:read\n}\n",
    )?;

    let core_plugins_dir = common::repo_core_plugins_dir();

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_settings_path(&settings_file)?;
    core.configure_core_plugins_dir(&core_plugins_dir)?;
    let vault_str = vault_dir.to_str().ok_or("vault path must be valid utf8")?;
    let _ = core.open_vault(vault_str, true)?;

    Ok((workspace, vault_dir, core))
}

fn verify_rename_and_move_active_vault(
    core: &mut CoreApi,
    vault_id: &str,
    collections_dir: &Path,
    archive_dir: &Path,
) -> Result<VaultMutationResult, Box<dyn std::error::Error>> {
    let renamed = core.rename_vault(vault_id, "EnkiRenamed")?;
    assert!(renamed.active_vault_changed);
    assert_eq!(renamed.vault.id, vault_id);
    assert_eq!(renamed.vault.name, "EnkiRenamed");
    assert!(!collections_dir.join("Enki").exists());
    assert!(collections_dir.join("EnkiRenamed").is_dir());
    assert_eq!(
        core.resolve_vault_directory_path(vault_id)?,
        collections_dir.join("EnkiRenamed")
    );

    let renamed_path_str = collections_dir
        .join("EnkiRenamed")
        .to_string_lossy()
        .into_owned();
    assert!(matches!(
        core.move_vault(vault_id, &renamed_path_str),
        Err(CoreError::VaultMoveIntoSelf)
    ));
    let archive_path_str = archive_dir.to_string_lossy().into_owned();
    let moved = core.move_vault(vault_id, &archive_path_str)?;
    assert!(moved.active_vault_changed);
    assert_eq!(moved.vault.id, vault_id);
    assert_eq!(moved.vault.name, "EnkiRenamed");
    assert!(!collections_dir.join("EnkiRenamed").exists());
    assert!(archive_dir.join("EnkiRenamed").is_dir());
    Ok(moved)
}

fn verify_vault_v1_folder_move_and_delete(
    core: &mut CoreApi,
    vault_dir: &Path,
    copied_entity_id: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    assert!(matches!(
        core.plugin_move_folder("ext-writer", "notes", "notes/nested"),
        Err(CoreError::FolderMoveIntoSelf)
    ));
    let moved_folder = core.plugin_move_folder("ext-writer", "notes", "archive/moved-notes")?;
    assert_eq!(moved_folder.old_relative_path, "notes");
    assert_eq!(moved_folder.new_relative_path, "archive/moved-notes");
    assert_eq!(moved_folder.moved_entity_count, 1);
    assert_eq!(
        core.get_entity(copied_entity_id)?.relative_path,
        "archive/moved-notes/copied-doc.nom"
    );

    assert!(matches!(
        core.plugin_delete_folder("ext-writer", "archive/moved-notes", false),
        Err(CoreError::FolderNotEmpty)
    ));
    let deleted_folder = core.plugin_delete_folder("ext-writer", "archive/moved-notes", true)?;
    assert_eq!(deleted_folder.relative_path, "archive/moved-notes");
    assert_eq!(deleted_folder.deleted_entity_count, 1);
    assert!(!vault_dir.join("archive").join("moved-notes").exists());
    assert!(matches!(
        core.get_entity(copied_entity_id),
        Err(CoreError::EntityNotFound)
    ));

    let deleted_empty = core.plugin_delete_folder("ext-writer", "archive", false)?;
    assert_eq!(deleted_empty.deleted_entity_count, 0);
    assert!(!vault_dir.join("archive").exists());
    Ok(())
}

#[test]
fn core_api_rejects_vault_operations_until_vault_is_open() {
    let mut core = CoreApi::new(RuntimeMode::LocalVault);

    let status = core.get_runtime_status();
    assert_eq!(
        status,
        RuntimeStatus {
            application_name: "Stratomicon",
            core_version: env!("CARGO_PKG_VERSION"),
            event_seq: 0,
            external_plugin_errors: Vec::new(),
            external_plugins_path: None,
            health: RuntimeHealth::Ready,
            index_health: None,
            mode: RuntimeMode::LocalVault,
            vault_epoch: 0,
            vault_path: None,
            vault_state: CoreVaultPhase::Closed,
        }
    );

    assert!(matches!(
        core.list_entities(&EntityFilter::default()),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        core.get_entity("4wElC0mE1a"),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        core.create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".into(),
            fields: Vec::new(),
            relative_path: None,
            title: "Blocked".into(),
        }),
        Err(CoreError::VaultNotOpen)
    ));
    let dummy_revision = Revision::from_bytes(b"");
    assert!(matches!(
        core.save_entity(
            &FileNode {
                deleted: Vec::new(),
                entity: EntityNode {
                    attributes: std::collections::BTreeMap::new(),
                    blocks: Vec::new(),
                    directive: "document".into(),
                    fields: Vec::new(),
                    id: "4wElC0mE1a".into(),
                    modified: NomUtcTimestamp::now(),
                    span: None,
                },
                nom_version: "1.0.0".into(),
            },
            dummy_revision.as_str(),
        ),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        core.save_raw_nom(
            "4wElC0mE1a",
            "NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-06T12:00:00Z {\n}\n",
            dummy_revision.as_str(),
        ),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        core.move_entity("4wElC0mE1a", "notes/moved.nom", None),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        core.delete_entity("4wElC0mE1a", None),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        core.create_folder("inbox"),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(core.list_folders(), Err(CoreError::VaultNotOpen)));
    assert!(matches!(core.rebuild_index(), Err(CoreError::VaultNotOpen)));
}

#[test]
fn core_api_keeps_session_and_open_vault_synchronized_on_path_changes_and_errors() {
    let vault_one = common::unique_temp_vault("sync-one");
    let vault_two = common::unique_temp_vault("sync-two");
    let vault_one_str = vault_one.to_str().expect("utf8 path");
    let vault_two_str = vault_two.to_str().expect("utf8 path");
    let mut core = common::core_with_app_plugins();

    assert!(matches!(
        core.set_vault_path("   "),
        Err(CoreError::EmptyVaultPath)
    ));
    assert!(matches!(
        core.set_vault_path("/tmp/../escape"),
        Err(CoreError::InvalidVaultPathSegment)
    ));
    assert!(core.get_runtime_status().vault_path.is_none());

    let snapshot = core
        .open_vault(vault_one_str, true)
        .expect("opening first vault must succeed");
    assert_eq!(
        core.get_runtime_status().vault_path.as_deref(),
        Some(snapshot.vault_path.as_str())
    );

    // Invalid open_vault must not disturb the currently active vault or session path.
    assert!(matches!(
        core.open_vault("/tmp/../escape", true),
        Err(CoreError::InvalidVaultPathSegment)
    ));
    assert_eq!(
        core.get_runtime_status().vault_path.as_deref(),
        Some(snapshot.vault_path.as_str())
    );
    assert!(
        core.get_entity("4wElC0mE1a").is_ok(),
        "active vault must remain open after failed open_vault"
    );

    // Setting the same normalized path preserves the active open vault.
    let same_path_with_slash = format!("{vault_one_str}/");
    let unchanged_status = core
        .set_vault_path(&same_path_with_slash)
        .expect("setting same normalized path must succeed");
    assert_eq!(
        unchanged_status.vault_path.as_deref(),
        Some(snapshot.vault_path.as_str())
    );
    assert!(
        core.get_entity("4wElC0mE1a").is_ok(),
        "active vault must stay open when configured path matches"
    );

    // Setting a different path detaches the old vault so calls cannot silently hit stale files.
    let switched_status = core
        .set_vault_path(vault_two_str)
        .expect("setting second vault path must succeed");
    let expected_vault_two = vault_two_str.replace('\\', "/");
    assert_eq!(
        switched_status.vault_path.as_deref(),
        Some(expected_vault_two.trim_end_matches('/'))
    );
    assert!(matches!(
        core.list_entities(&EntityFilter::default()),
        Err(CoreError::VaultNotOpen)
    ));

    let _ = fs::remove_dir_all(&vault_one);
    let _ = fs::remove_dir_all(&vault_two);
}

#[test]
fn core_api_manages_known_vaults_create_open_rename_move_remove_and_persistence() {
    let workspace = common::unique_temp_vault("vault-registry");
    let settings_file = workspace.join("app-data").join(LOCAL_SETTINGS_FILE_NAME);
    let collections_dir = workspace.join("collections");
    let archive_dir = workspace.join("archive");
    let existing_dir = collections_dir.join("ExistingFolder");
    fs::create_dir_all(&existing_dir).expect("existing folder must create");
    fs::create_dir_all(&archive_dir).expect("archive folder must create");
    fs::write(existing_dir.join("notes.txt"), "Existing content").expect("seed raw text");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let initial_settings = core
        .configure_settings_path(&settings_file)
        .expect("settings.json must initialize");
    assert_eq!(
        initial_settings
            .effective
            .get_global_str("global", "language"),
        Some("en")
    );
    assert!(core.preferred_startup_vault_path().is_none());

    // 1. Open existing folder as vault without seeding starter .nom files.
    let opened_existing = core
        .open_existing_vault(existing_dir.to_str().expect("utf8 path"))
        .expect("opening existing directory must succeed");
    assert_eq!(opened_existing.stats.entity_count, 0);
    assert!(existing_dir.join("notes.txt").is_file());
    assert!(matches!(
        core.open_existing_vault(
            collections_dir
                .join("DoesNotExist")
                .to_str()
                .expect("utf8 path")
        ),
        Err(CoreError::VaultNotFound)
    ));

    let registry_after_open = core.list_vaults();
    assert_eq!(registry_after_open.vaults.len(), 1);
    let existing_entry = registry_after_open.vaults[0].clone();
    assert_eq!(existing_entry.name, "ExistingFolder");
    assert_eq!(existing_entry.id.len(), 10);
    assert!(existing_entry.id.bytes().all(|b| b.is_ascii_alphanumeric()));
    assert_eq!(
        registry_after_open.active_vault_id.as_deref(),
        Some(existing_entry.id.as_str())
    );

    // 2. Create a new vault under collections_dir.
    let created = core
        .create_vault(collections_dir.to_str().expect("utf8 path"), "Enki", false)
        .expect("create_vault must succeed");
    assert!(created.active_vault_changed);
    assert_eq!(created.vault.name, "Enki");
    assert!(collections_dir.join("Enki").is_dir());
    assert_eq!(created.registry.vaults.len(), 2);
    let enki_id = created.vault.id.clone();

    // Duplicate create and invalid vault names must fail cleanly.
    assert!(matches!(
        core.create_vault(collections_dir.to_str().expect("utf8 path"), "Enki", false),
        Err(CoreError::TargetPathExists)
    ));
    for bad_name in ["", "   ", ".", "..", ".hidden", "a/b", "a\\b", "bad:name"] {
        assert!(
            matches!(
                core.create_vault(
                    collections_dir.to_str().expect("utf8 path"),
                    bad_name,
                    false
                ),
                Err(CoreError::InvalidVaultName)
            ),
            "expected InvalidVaultName for `{bad_name}`"
        );
    }

    // 3. Rename and move active vault preserving stable vault ID.
    let moved =
        verify_rename_and_move_active_vault(&mut core, &enki_id, &collections_dir, &archive_dir)
            .expect("rename and move verification must succeed");

    // 5. Persistence across fresh CoreApi instance restores known vaults and startup path.
    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded
        .configure_settings_path(&settings_file)
        .expect("reloading settings.json must succeed");
    let reloaded_registry = reloaded.list_vaults();
    assert_eq!(reloaded_registry.vaults.len(), 2);
    assert_eq!(
        reloaded_registry.active_vault_id.as_deref(),
        Some(enki_id.as_str())
    );
    assert_eq!(
        reloaded.preferred_startup_vault_path().as_deref(),
        Some(moved.vault.path.as_str())
    );

    // 6. Remove from list deletes only the registry entry and never deletes disk files.
    let after_remove = core
        .remove_vault_from_list(&existing_entry.id)
        .expect("removing vault from list must succeed");
    assert_eq!(after_remove.vaults.len(), 1);
    assert!(
        existing_dir.is_dir(),
        "removing from list must not delete files"
    );
    assert!(matches!(
        core.remove_vault_from_list("vlt-doesnotexist"),
        Err(CoreError::VaultNotFound)
    ));

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn create_vault_and_open_existing_vault_initialize_plugins_directory_without_empty_vault_config() {
    let workspace = common::unique_temp_vault("vault-scaffold-dirs");
    let settings_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let parent_dir = workspace.join("vaults");
    fs::create_dir_all(&parent_dir).expect("create vaults parent directory");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("configure device settings.json");

    let created = core
        .create_vault(
            parent_dir.to_str().expect("utf8 parent path"),
            "FreshVault",
            false,
        )
        .expect("create new empty vault");
    let created_root = PathBuf::from(&created.vault.path);
    let created_state_dir = workspace.join("vaults").join(&created.vault.id);
    assert!(
        created_root.join(".stratomicon").is_dir(),
        "create_vault must initialize .stratomicon"
    );
    assert!(
        created_root.join(".stratomicon").join("plugins").is_dir(),
        "create_vault must initialize .stratomicon/plugins"
    );
    assert!(
        !created_root
            .join(".stratomicon")
            .join("index.sqlite3")
            .exists(),
        "create_vault must not place SQLite index inside <vault_root>/.stratomicon/"
    );
    assert!(
        created_state_dir.join("db").join("index.sqlite3").is_file(),
        "create_vault must initialize disposable SQLite index under <app_local_data_dir>/vaults/<vault_id>/db/"
    );
    assert!(
        !created_state_dir.join("index.sqlite3").exists(),
        "create_vault must not place SQLite index directly under <app_local_data_dir>/vaults/<vault_id>/"
    );
    assert!(
        !created_root
            .join(".stratomicon")
            .join(VAULT_SHARED_SETTINGS_FILE_NAME)
            .exists(),
        "create_vault must not fabricate an empty optional vault_shared settings.nom"
    );

    let existing_folder = parent_dir.join("ExistingFolder");
    fs::create_dir_all(&existing_folder).expect("create existing folder");
    let opened = core
        .open_existing_vault(existing_folder.to_str().expect("utf8 existing folder"))
        .expect("open existing folder as vault");
    let opened_root = PathBuf::from(&opened.vault_path);
    let opened_id = core
        .list_vaults()
        .active_vault_id
        .expect("opened vault must have registered vault_id");
    assert!(
        opened_root.join(".stratomicon").join("plugins").is_dir(),
        "open_existing_vault must initialize .stratomicon/plugins"
    );
    assert!(
        !opened_root
            .join(".stratomicon")
            .join("index.sqlite3")
            .exists(),
        "open_existing_vault must not place SQLite index inside <vault_root>/.stratomicon/"
    );
    assert!(
        workspace
            .join("vaults")
            .join(&opened_id)
            .join("db")
            .join("index.sqlite3")
            .is_file(),
        "open_existing_vault must place disposable SQLite index under <app_local_data_dir>/vaults/<vault_id>/db/"
    );
    assert!(
        !workspace
            .join("vaults")
            .join(&opened_id)
            .join("index.sqlite3")
            .exists(),
        "open_existing_vault must not place SQLite index directly under <app_local_data_dir>/vaults/<vault_id>/"
    );
    assert!(
        !opened_root
            .join(".stratomicon")
            .join(VAULT_SHARED_SETTINGS_FILE_NAME)
            .exists(),
        "open_existing_vault must not fabricate an empty optional vault_shared settings.nom"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn vault_v1_metadata_and_plugin_copy_delete_move_mutations_enforce_file_write_and_index_sync() {
    let (workspace, vault_dir, mut core) =
        seed_vault_v1_workspace("vault-v1-mutations").expect("seed workspace");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");

    let files = core.list_vault_files().expect("list vault files");
    let pdf_entry = files
        .iter()
        .find(|entry| entry.relative_path == "notes/report.pdf")
        .expect("report.pdf must be listed");
    assert_eq!(pdf_entry.mime_type, "application/pdf");
    assert!(!pdf_entry.is_hidden);
    assert!(pdf_entry.modified_at_ms.is_some());

    let first_nom = files
        .iter()
        .find(|entry| entry.is_nom && entry.entity_id.is_some())
        .expect("seeded .nom entity must be listed");
    let original_nom_path = first_nom.relative_path.clone();
    let original_entity_id = first_nom.entity_id.clone().expect("seeded .nom entity id");

    assert!(matches!(
        core.plugin_copy_vault_file("ext-reader", "notes/report.pdf", "archive/report-copy.pdf"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));
    assert!(matches!(
        core.plugin_delete_vault_file("ext-reader", "notes/scratch.txt", None),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));
    assert!(matches!(
        core.plugin_delete_folder("ext-reader", "archive", false),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));
    assert!(matches!(
        core.plugin_move_folder("ext-reader", "notes", "archive/notes"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));

    let copied_pdf = core
        .plugin_copy_vault_file("ext-writer", "notes/report.pdf", "archive/report-copy.pdf")
        .expect("file:write plugin must copy binary vault file");
    assert_eq!(copied_pdf.relative_path, "archive/report-copy.pdf");
    assert_eq!(copied_pdf.mime_type, "application/pdf");
    assert!(vault_dir.join("notes").join("report.pdf").is_file());
    assert!(vault_dir.join("archive").join("report-copy.pdf").is_file());

    let copied_nom = core
        .plugin_copy_vault_file("ext-writer", &original_nom_path, "notes/copied-doc.nom")
        .expect("file:write plugin must copy .nom file with fresh entity id");
    let copied_entity_id = copied_nom
        .entity_id
        .clone()
        .expect("copied .nom file must have an entity id");
    assert_ne!(copied_entity_id, original_entity_id);
    assert_eq!(
        core.get_entity(&copied_entity_id)
            .expect("copied entity must be indexed")
            .relative_path,
        "notes/copied-doc.nom"
    );
    assert!(matches!(
        core.plugin_copy_vault_file("ext-writer", "notes/report.pdf", "archive/report-copy.pdf"),
        Err(CoreError::TargetPathExists)
    ));

    let _ = core
        .plugin_delete_vault_file("ext-writer", "archive/report-copy.pdf", None)
        .expect("delete non-.nom file");
    assert!(!vault_dir.join("archive").join("report-copy.pdf").exists());

    verify_vault_v1_folder_move_and_delete(&mut core, &vault_dir, &copied_entity_id)
        .expect("folder move and delete verification must succeed");
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn large_vault_over_200_entities_never_truncates_list_vault_files_or_snapshot() {
    let vault_dir = common::unique_temp_vault("large-vault-206");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    fs::create_dir_all(vault_dir.join("notes")).expect("create notes directory");

    let total_entities: usize = 206;
    for index in 0..total_entities {
        let entity_id = format!("4lRgVt{index:04}");
        let file_path = vault_dir.join("notes").join(format!("Note {index:03}.nom"));
        let source = format!(
            "NOM 1.0.0\n\nrecord {entity_id} 2026-12-06T12:00:00Z {{\n    tags \"batch\" \"n{index:03}\"\n}}\n"
        );
        fs::write(&file_path, source).expect("write seeded entity");
    }

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let snapshot = core
        .open_vault(vault_str, false)
        .expect("large vault must open");

    assert_eq!(
        snapshot.stats.entity_count, total_entities,
        "index stats must count every entity"
    );
    assert_eq!(
        snapshot.entities.len(),
        total_entities,
        "VaultSnapshot.entities must not truncate vaults above 200 entities"
    );
    assert!(
        snapshot
            .entities
            .iter()
            .all(|summary| !summary.fields.is_empty()),
        "batched entity_fields attachment must populate fields across all >200 entities"
    );

    let snapshot_nom_files: Vec<_> = snapshot.files.iter().filter(|entry| entry.is_nom).collect();
    assert_eq!(snapshot_nom_files.len(), total_entities);
    assert!(
        snapshot_nom_files
            .iter()
            .all(|entry| entry.entity_id.is_some()
                && entry.entity_directive.as_deref() == Some("record")),
        "VaultSnapshot.files must attach entity_id and entity_directive on all >200 .nom files"
    );

    let listed_files = core.list_vault_files().expect("list_vault_files");
    let listed_nom_files: Vec<_> = listed_files.iter().filter(|entry| entry.is_nom).collect();
    assert_eq!(listed_nom_files.len(), total_entities);
    assert!(
        listed_nom_files
            .iter()
            .all(|entry| entry.entity_id.is_some()
                && entry.entity_directive.as_deref() == Some("record")),
        "list_vault_files must attach entity_id on every >200 .nom file"
    );

    let bounded_search = core
        .list_entities(&EntityFilter::default())
        .expect("default list_entities must stay bounded");
    assert_eq!(
        bounded_search.len(),
        stratomicon_core::MAX_SEARCH_RESULTS,
        "list_entities with default filter must remain clamped to MAX_SEARCH_RESULTS"
    );

    let rebuilt_stats = core.rebuild_index().expect("rebuild large vault index");
    assert_eq!(rebuilt_stats.entity_count, total_entities);

    let post_rebuild_snapshot = core
        .get_vault_snapshot()
        .expect("CoreApi::get_vault_snapshot after rebuild");
    assert_eq!(
        post_rebuild_snapshot.entities.len(),
        total_entities,
        "CoreApi::get_vault_snapshot must not truncate vaults above 200 entities after rebuild"
    );
    assert_eq!(
        post_rebuild_snapshot.stats, rebuilt_stats,
        "list_all_entities_with_stats must match rebuild_index stats identically"
    );
    assert!(
        post_rebuild_snapshot
            .entities
            .iter()
            .all(|summary| !summary.fields.is_empty()),
        "CoreApi::get_vault_snapshot must attach fields across all >200 entities"
    );

    let read_handle = core.read_handle();
    let parallel_snapshot = read_handle
        .get_vault_snapshot()
        .expect("CoreReadHandle::get_vault_snapshot after rebuild");
    assert_eq!(
        parallel_snapshot.entities.len(),
        total_entities,
        "CoreReadHandle::get_vault_snapshot must not truncate vaults above 200 entities"
    );
    assert_eq!(
        parallel_snapshot.stats, rebuilt_stats,
        "CoreReadHandle::get_vault_snapshot stats must match rebuild_index stats identically"
    );
    assert_eq!(
        parallel_snapshot
            .files
            .iter()
            .filter(|entry| entry.is_nom)
            .count(),
        total_entities
    );

    assert!(core.close_vault(), "open vault must close cleanly");
    assert!(matches!(
        core.get_vault_snapshot(),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        read_handle.get_vault_snapshot(),
        Err(CoreError::VaultNotOpen)
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn incremental_vault_open_syncs_unchanged_added_modified_and_deleted_entities() {
    let vault_dir = common::unique_temp_vault("incremental-open-sync");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    let keep_path = vault_dir.join("Keep.nom");
    let edit_path = vault_dir.join("Edit.nom");
    let drop_path = vault_dir.join("Drop.nom");
    let add_path = vault_dir.join("Added.nom");

    fs::write(
        &keep_path,
        "NOM 1.0.0\n\nrecord 4kEeP00001 2026-12-06T12:00:00Z {\n    state stable\n}\n",
    )
    .expect("write keep");
    fs::write(
        &edit_path,
        "NOM 1.0.0\n\nrecord 5eDiT00002 2026-12-06T12:00:00Z {\n    state draft\n}\n",
    )
    .expect("write edit");
    fs::write(
        &drop_path,
        "NOM 1.0.0\n\nrecord 6dRoP00003 2026-12-06T12:00:00Z {\n    state obsolete\n}\n",
    )
    .expect("write drop");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let first = core.open_vault(vault_str, false).expect("initial open");
    assert_eq!(first.stats.entity_count, 3);
    assert!(core.close_vault());

    // Mutate vault externally while closed: keep one untouched, edit one, delete one, add one.
    fs::write(
        &edit_path,
        "NOM 1.0.0\n\nrecord 5eDiT00002 2026-12-06T12:05:00Z {\n    state published\n    note \"Links [[4kEeP00001|Keep]]\"\n}\n",
    )
    .expect("modify edit");
    fs::remove_file(&drop_path).expect("delete drop");
    fs::write(
        &add_path,
        "NOM 1.0.0\n\nrecord 7aDdE00004 2026-12-06T12:10:00Z {\n    state fresh\n}\n",
    )
    .expect("write added");

    let reopened = core
        .open_vault(vault_str, false)
        .expect("incremental reopen");
    assert_eq!(reopened.stats.entity_count, 3);
    assert_eq!(reopened.stats.link_count, 1);
    assert!(core.get_entity("6dRoP00003").is_err());
    assert_eq!(
        core.get_entity("7aDdE00004")
            .expect("added entity indexed")
            .relative_path,
        "Added.nom"
    );
    let keep_detail = core.get_entity("4kEeP00001").expect("keep entity");
    assert_eq!(
        keep_detail.backlinks.len(),
        1,
        "modified file link must create backlink on unchanged entity"
    );

    let published = core
        .list_entities(&EntityFilter {
            entity_field_name: Some("state".to_owned()),
            entity_field_value: Some("PUBLISHED".to_owned()),
            ..EntityFilter::default()
        })
        .expect("case-insensitive field lookup");
    assert_eq!(published.len(), 1);
    assert_eq!(published[0].id, "5eDiT00002");

    // Reopen again with zero filesystem changes (fast path).
    assert!(core.close_vault());
    let unchanged_reopen = core.open_vault(vault_str, false).expect("unchanged reopen");
    assert_eq!(unchanged_reopen.stats, reopened.stats);

    // Full rebuild must match incremental state identically.
    let rebuilt_stats = core.rebuild_index().expect("atomic rebuild_index");
    assert_eq!(rebuilt_stats, reopened.stats);

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn core_api_trim_memory_clears_wasm_cache_and_trims_open_index() {
    let vault_dir = common::unique_temp_vault("trim-memory");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::write(
        vault_dir.join("doc.pdf"),
        "%PDF-1.7\n1 0 obj << /Type /Page >> endobj\ntrailer\n%%EOF\n",
    )
    .expect("write pdf");

    let mut core = common::core_with_app_plugins();
    let closed_trim = core
        .trim_memory()
        .expect("trim_memory without open vault must succeed");
    assert_eq!(closed_trim.cleared_wasm_modules, 0);
    assert!(!closed_trim.trimmed_index);

    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
    let _ = core
        .invoke_plugin_command(
            "app-pdf",
            "inspect_pdf",
            &serde_json::json!({ "relativePath": "doc.pdf" }),
        )
        .expect("populate compiled wasm cache");

    let active_trim = core
        .trim_memory()
        .expect("trim_memory with open vault and warm wasm cache must succeed");
    assert_eq!(active_trim.cleared_wasm_modules, 1);
    assert!(active_trim.trimmed_index);

    let second_trim = core
        .trim_memory()
        .expect("second trim_memory must report zero cached modules");
    assert_eq!(second_trim.cleared_wasm_modules, 0);
    assert!(second_trim.trimmed_index);

    // Create an entity to populate the WAL, then confirm close_vault checkpoints and truncates it.
    let _ = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "note".into(),
            fields: Vec::new(),
            relative_path: None,
            title: "CloseWal".into(),
        })
        .expect("create entity");
    let wal_path = core
        .active_vault_db_dir()
        .expect("open vault must expose active_vault_db_dir")
        .join("index.sqlite3-wal");
    assert!(
        fs::metadata(&wal_path).map_or(0, |meta| meta.len()) > 0,
        "WAL file should be populated after entity mutation"
    );

    assert!(core.close_vault(), "close_vault must report closed vault");
    let wal_after_close = fs::metadata(&wal_path).map_or(0, |meta| meta.len());
    assert_eq!(
        wal_after_close, 0,
        "close_vault must checkpoint and truncate the WAL file on disk"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn open_vault_never_promotes_vault_shared_config_to_device_tier() {
    let vault_dir = common::unique_temp_vault("vault-shared-no-device-promo");
    let shared_config_path = vault_dir
        .join(".stratomicon")
        .join(VAULT_SHARED_SETTINGS_FILE_NAME);
    fs::create_dir_all(shared_config_path.parent().expect("parent")).expect("create .stratomicon");
    let shared_raw = concat!(
        "NOM 1.0.0\n\n",
        "settings VaultCfg01 2026-12-06T12:00:00Z {\n",
        "    settings_spec 1.0.0\n",
        "    tier vault_shared\n\n",
        "    plugins g-plugins 2026-12-06T12:00:00Z {\n",
        "        allow_external true\n",
        "    }\n",
        "}\n",
    );
    fs::write(&shared_config_path, shared_raw).expect("write vault_shared settings.nom");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("opening vault containing tier vault_shared settings.nom must succeed");
    assert_eq!(
        core.settings_document()
            .get_global_bool("plugins", "allow_external"),
        Some(false),
        "tier vault_shared must never acquire device-tier privileges"
    );
    assert_eq!(
        fs::read_to_string(&shared_config_path).expect("read untouched vault_shared"),
        shared_raw,
        "tier vault_shared settings.nom must not be overwritten with device-tier vaults block"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn corrupt_staging_rebuild_swap_restores_live_index_cleanly() {
    let vault_dir = common::unique_temp_vault("staging-swap-rollback");
    let mut core = common::core_with_app_plugins();
    let initial = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("open starter vault");
    assert!(initial.stats.entity_count >= 1);

    let prepared = core.prepare_index_rebuild().expect("prepare rebuild");
    let built = prepared.build_staging().expect("build staging");
    // Delete the staging database file before commit to force swap failure.
    let db_dir = core
        .active_vault_db_dir()
        .expect("open vault must expose active_vault_db_dir");
    for entry in fs::read_dir(&db_dir).expect("read active vault db dir") {
        let entry = entry.expect("dir entry");
        let name = entry.file_name();
        if name
            .to_str()
            .is_some_and(|s| s.starts_with("rebuild-staging-"))
        {
            fs::remove_file(entry.path()).expect("remove staging file");
        }
    }

    assert!(
        core.commit_index_rebuild(built).is_err(),
        "missing staging file must fail commit"
    );
    // Live index must be cleanly restored and still serve all previously indexed entities!
    assert_eq!(
        core.get_entity("4wElC0mE1a")
            .expect("live index must remain restored after failed swap")
            .file
            .entity
            .id,
        "4wElC0mE1a"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn set_vault_path_invalid_unc_verbatim_preserves_open_vault() {
    let vault_dir = common::unique_temp_vault("unc-verbatim-atomic");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let mut core = common::core_with_app_plugins();
    let snapshot = core.open_vault(vault_str, true).expect("open vault");
    let epoch_before = core.vault_epoch();

    assert!(matches!(
        core.set_vault_path(r"\\?\UNC\?\Volume{1234}\vault"),
        Err(CoreError::InvalidVaultPathSegment)
    ));
    assert_eq!(core.vault_phase(), CoreVaultPhase::Open);
    assert_eq!(core.vault_epoch(), epoch_before);
    assert_eq!(
        core.get_runtime_status().vault_path.as_deref(),
        Some(snapshot.vault_path.as_str())
    );
    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn core_api_set_vault_path_rejects_windows_drive_relative_traversal() {
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    assert!(matches!(
        core.set_vault_path("C:../secret"),
        Err(CoreError::InvalidVaultPathSegment)
    ));
    assert_eq!(core.vault_phase(), CoreVaultPhase::Closed);
    assert!(core.get_runtime_status().vault_path.is_none());
}

#[cfg(unix)]
#[test]
fn resolve_contained_file_rejects_intermediate_symlink_into_internal_metadata_and_avoids_oracle() {
    use std::os::unix::fs::symlink;

    let workspace = common::unique_temp_vault("resolve-file-intermediate-symlink");
    let vault_dir = workspace.join("vault");
    let outside_dir = workspace.join("outside");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::create_dir_all(&outside_dir).expect("create outside dir");
    fs::write(outside_dir.join("present.txt"), "secret").expect("write outside file");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
    symlink(vault_dir.join(".stratomicon"), vault_dir.join("alias")).expect("symlink internal");
    symlink(&outside_dir, vault_dir.join("escape_dir")).expect("symlink outside");

    assert!(matches!(
        core.open_vault_file("alias/config.nom", None),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.delete_vault_file("alias/config.nom", None),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.open_vault_file("escape_dir/missing.txt", None),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.open_vault_file("escape_dir/present.txt", None),
        Err(CoreError::InvalidRelativeVaultPath)
    ));

    let _ = fs::remove_dir_all(&workspace);
}

#[cfg(unix)]
#[test]
fn discover_files_scoped_rejects_intermediate_symlink_into_stratomicon_and_avoids_oracle() {
    use std::os::unix::fs::symlink;

    let workspace = common::unique_temp_vault("discover-scoped-symlink");
    let vault_dir = workspace.join("vault");
    let outside_dir = workspace.join("outside");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::create_dir_all(outside_dir.join("present_dir")).expect("create outside subdir");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
    fs::write(
        vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("secret.txt"),
        "hidden",
    )
    .expect("write hidden secret");
    symlink(vault_dir.join(".stratomicon"), vault_dir.join("alias")).expect("symlink internal");
    symlink(&outside_dir, vault_dir.join("escape_dir")).expect("symlink outside");

    let hidden = core.list_vault_files_page(&VaultFileFilter {
        folder_prefix: Some("alias/plugins".to_owned()),
        ..Default::default()
    });
    assert!(matches!(hidden, Err(CoreError::InvalidRelativeFolderPath)));

    let probe = core.list_vault_files_page(&VaultFileFilter {
        folder_prefix: Some("escape_dir/missing_dir".to_owned()),
        ..Default::default()
    });
    assert!(matches!(probe, Err(CoreError::InvalidRelativeFolderPath)));

    let _ = fs::remove_dir_all(&workspace);
}

#[cfg(unix)]
#[test]
fn open_vault_with_seed_rejects_symlinked_seed_subdirectory() {
    use std::os::unix::fs::symlink;

    let workspace = common::unique_temp_vault("seed-symlink-escape");
    let vault_dir = workspace.join("vault");
    let outside_dir = workspace.join("outside");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::create_dir_all(&outside_dir).expect("create outside dir");
    let victim = outside_dir.join("Core architecture.nom");
    fs::write(&victim, "original outside content").expect("write victim");
    symlink(&outside_dir, vault_dir.join("projects")).expect("symlink projects");

    let mut core = common::core_with_app_plugins();
    let result = core.open_vault(vault_dir.to_str().expect("utf8 path"), true);
    assert!(result.is_err());
    assert_eq!(
        fs::read_to_string(&victim).expect("read victim"),
        "original outside content"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[cfg(unix)]
#[test]
fn rename_folder_rejects_case_colliding_sibling_symlink_pointing_to_source() {
    use std::os::unix::fs::symlink;

    let vault_dir = common::unique_temp_vault("sibling-symlink-to-source");
    fs::create_dir_all(vault_dir.join("a")).expect("create folder a");
    symlink(vault_dir.join("a"), vault_dir.join("b")).expect("create symlink b -> a");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    assert!(matches!(
        core.rename_folder("a", "B"),
        Err(CoreError::InvalidRelativeFolderPath)
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[cfg(unix)]
#[test]
fn discovery_skips_posix_filenames_with_backslashes_or_outer_whitespace() {
    let vault_dir = common::unique_temp_vault("posix-backslash-space-discovery");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::write(vault_dir.join("notes\\phantom.txt"), "backslash").expect("write backslash file");
    fs::write(vault_dir.join("dup.txt "), "trailing space").expect("write spaced file");
    fs::write(vault_dir.join("dup.txt"), "real").expect("write real file");
    fs::create_dir_all(vault_dir.join(" spaced ")).expect("create spaced folder");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let snapshot = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let paths: Vec<&str> = snapshot
        .files
        .iter()
        .map(|entry| entry.relative_path.as_str())
        .collect();
    assert_eq!(paths, vec!["dup.txt"]);
    assert_eq!(snapshot.folders, Vec::<String>::new());

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn rename_vault_to_deleted_registered_vault_path_preserves_unique_paths_and_active_id() {
    let parent = common::unique_temp_vault("registry-dup-path-rename");
    let beta_dir = parent.join("Beta");
    let alpha_dir = parent.join("Alpha");
    fs::create_dir_all(&beta_dir).expect("create beta dir");
    fs::create_dir_all(&alpha_dir).expect("create alpha dir");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let settings_path = parent.join(LOCAL_SETTINGS_FILE_NAME);
    let _ = core
        .configure_settings_path(&settings_path)
        .expect("configure settings path");

    let _ = core
        .open_vault(beta_dir.to_str().expect("utf8 beta"), false)
        .expect("open beta");
    let _ = core
        .open_vault(alpha_dir.to_str().expect("utf8 alpha"), false)
        .expect("open alpha");
    let before = core.list_vaults();
    let id_alpha = before.active_vault_id.expect("alpha active id");

    fs::remove_dir_all(&beta_dir).expect("remove beta externally");

    let renamed = core.rename_vault(&id_alpha, "Beta").expect("rename alpha");
    assert_eq!(renamed.registry.vaults.len(), 1);
    assert_eq!(
        renamed.registry.active_vault_id.as_deref(),
        Some(id_alpha.as_str())
    );

    let _ = fs::remove_dir_all(&parent);
}

#[test]
fn rename_and_move_vault_reject_bare_windows_drive_root_entries() {
    let workspace = common::unique_temp_vault("bare-drive-root-vault");
    let destination_dir = workspace.join("dest");
    fs::create_dir_all(&destination_dir).expect("create destination dir");
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let device_json = serde_json::json!({
        "schemaVersion": 1,
        "tier": "device",
        "updatedUtc": "2026-12-06T12:00:00Z",
        "global": {
            "vaults": {
                "entries": [
                    {
                        "id": "8dRvRoOt01",
                        "name": "C:/",
                        "path": "C:/"
                    }
                ]
            }
        },
        "plugins": {}
    });
    fs::write(
        &settings_path,
        serde_json::to_string_pretty(&device_json).expect("encode device settings"),
    )
    .expect("write device settings");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_path)
        .expect("load device settings");
    let registry = core.list_vaults();
    assert_eq!(registry.vaults.len(), 1);
    assert_eq!(registry.vaults[0].name, "C:/");
    assert_eq!(registry.vaults[0].parent_path, "");

    assert!(matches!(
        core.rename_vault("8dRvRoOt01", "NewName"),
        Err(CoreError::InvalidVaultName)
    ));
    assert!(matches!(
        core.move_vault(
            "8dRvRoOt01",
            destination_dir.to_str().expect("utf8 dest path")
        ),
        Err(CoreError::InvalidVaultName)
    ));

    let _ = fs::remove_dir_all(&workspace);
}

fn write_test_external_plugin_with_ruleset(
    plugin_dir: &Path,
    plugin_id: &str,
    entity_directive: &str,
) -> std::io::Result<()> {
    fs::create_dir_all(plugin_dir)?;
    fs::write(
        plugin_dir.join("plugin.nom"),
        format!(
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 7eXtRuLe01 2026-12-23T00:00:00Z {{\n",
                "    plugin_spec 0.5.0\n",
                "    id {plugin_id}\n",
                "    name \"External ruleset plugin\"\n",
                "    version 0.1.0\n",
                "    origin external\n\n",
                "    ruleset_file rs-main 2026-12-23T00:00:00Z {{\n",
                "        path \"rules.nom\"\n",
                "    }}\n",
                "}}\n",
            ),
            plugin_id = plugin_id
        ),
    )?;
    fs::write(
        plugin_dir.join("rules.nom"),
        format!(
            concat!(
                "NOM 1.0.0\n\n",
                "ruleset 7rUlEsEt01 2026-12-23T00:00:00Z {{\n",
                "    ruleset_spec 0.5.0\n",
                "    version 0.1.0\n",
                "    namespace {plugin_id}\n\n",
                "    entity_rule er-main 2026-12-23T00:00:00Z {{\n",
                "        directive {entity_directive}\n",
                "        blocks open\n",
                "    }}\n",
                "}}\n",
            ),
            plugin_id = plugin_id,
            entity_directive = entity_directive
        ),
    )?;
    Ok(())
}

#[cfg(unix)]
#[test]
fn failed_open_vault_on_snapshot_error_rolls_back_external_plugins_rulesets_and_vault_local() {
    use std::os::unix::fs::PermissionsExt;

    let workspace = common::unique_temp_vault("rollback-snapshot-leak");
    let config_dir = workspace.join("app-state");
    let settings_file = config_dir.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let ext_plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("ext-leak");
    write_test_external_plugin_with_ruleset(&ext_plugin_dir, "ext-leak", "ext-leak_note")
        .expect("write ext-leak plugin");

    // First open once cleanly to obtain the registered vault_id and plant a vault_local override.
    let mut setup = CoreApi::new(RuntimeMode::LocalVault);
    let _ = setup
        .configure_settings_path(&settings_file)
        .expect("configure settings");
    let _ = setup
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("initial open");
    let _ = setup
        .settings_set(
            &SettingsScope::global("history").expect("history scope"),
            "enabled",
            SettingsValue::Bool(false),
            SettingsWriteOptions::new(SettingsBucket::VaultLocal),
        )
        .expect("write vault_local history override");
    assert!(setup.close_vault());

    let locked_dir = vault_dir.join("locked");
    fs::create_dir_all(&locked_dir).expect("create locked dir");
    fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o000))
        .expect("remove permissions on locked dir");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("configure settings");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");

    let open_result = core.open_vault(vault_dir.to_str().expect("utf8 path"), false);
    assert!(
        open_result.is_err(),
        "open_vault must fail when QueryService::snapshot hits unreadable locked/"
    );
    assert_eq!(core.vault_phase(), CoreVaultPhase::Closed);
    assert!(!core.close_vault());
    assert!(
        core.list_plugins()
            .iter()
            .all(|entry| entry.id != "ext-leak"),
        "failed vault open must not leave external plugins loaded"
    );
    assert!(
        core.read_handle().ruleset_registry().is_empty(),
        "failed vault open must not leave external rulesets published on CoreReadHandle"
    );
    assert_eq!(
        core.settings_document()
            .get_global_bool("history", "enabled"),
        Some(true),
        "failed vault open must detach vault_local settings overrides"
    );

    let _ = fs::set_permissions(&locked_dir, fs::Permissions::from_mode(0o755));
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn failed_open_vault_on_seed_read_error_rolls_back_external_plugins_rulesets_and_vault_local() {
    let workspace = common::unique_temp_vault("rollback-seed-leak");
    let config_dir = workspace.join("app-state");
    let settings_file = config_dir.join(LOCAL_SETTINGS_FILE_NAME);
    let core_dir = workspace.join("core-plugins");
    let seed_plugin_dir = core_dir.join("seed-core");
    fs::create_dir_all(seed_plugin_dir.join("seeds")).expect("create seeds dir");
    let seed_file = seed_plugin_dir.join("seeds").join("Welcome.nom");
    fs::write(
        &seed_file,
        "NOM 1.0.0\n\nrecord 4sEeDwEl01 2026-12-23T00:00:00Z {\n}\n",
    )
    .expect("write seed file");
    fs::write(
        seed_plugin_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7sEeDcOr01 2026-12-23T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id seed-core\n",
            "    name \"Seed core\"\n",
            "    version 0.1.0\n",
            "    origin core\n\n",
            "    vault_seed seed-welcome 2026-12-23T00:00:00Z {\n",
            "        source \"seeds/Welcome.nom\"\n",
            "        target \"Welcome.nom\"\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write core plugin manifest");

    let vault_dir = workspace.join("vault");
    let ext_plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("ext-seed-leak");
    write_test_external_plugin_with_ruleset(&ext_plugin_dir, "ext-seed-leak", "ext-seed-leak_note")
        .expect("write ext-seed-leak plugin");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("configure settings");
    let _ = core
        .configure_core_plugins_dir(&core_dir)
        .expect("load core plugin with seed");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("register vault");
    let _ = core
        .settings_set(
            &SettingsScope::global("history").expect("history scope"),
            "enabled",
            SettingsValue::Bool(false),
            SettingsWriteOptions::new(SettingsBucket::VaultLocal),
        )
        .expect("write vault_local history override");
    assert!(core.close_vault());
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");

    // Delete the declared Core seed file so read_active_core_vault_seeds fails during open_vault.
    fs::remove_file(&seed_file).expect("remove seed file");

    let open_result = core.open_vault(vault_dir.to_str().expect("utf8 path"), true);
    assert!(
        matches!(
            open_result,
            Err(CoreError::Plugin(PluginError::SeedFileNotFound { .. }))
        ),
        "expected SeedFileNotFound when declared Core seed vanished, got {open_result:?}"
    );
    assert_eq!(core.vault_phase(), CoreVaultPhase::Closed);
    assert!(
        core.list_plugins()
            .iter()
            .all(|entry| entry.id != "ext-seed-leak"),
        "seed-read open failure must roll back external plugins"
    );
    assert!(
        core.read_handle().ruleset_registry().is_empty(),
        "seed-read open failure must clear leaked external rulesets from CoreReadHandle"
    );
    assert_eq!(
        core.settings_document()
            .get_global_bool("history", "enabled"),
        Some(true),
        "seed-read open failure must detach vault_local settings overrides"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn remove_active_vault_from_list_resyncs_plugin_trust_policy_and_rulesets_after_detaching_vault_local(
) {
    let workspace = common::unique_temp_vault("remove-active-vault-policy");
    let config_dir = workspace.join("app-state");
    let settings_file = config_dir.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault-a");
    let ext_plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("ext-demo");
    write_test_external_plugin_with_ruleset(&ext_plugin_dir, "ext-demo", "ext-demo::item")
        .expect("write ext-demo plugin");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("configure settings");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("initial open");
    let vault_id = core
        .list_vaults()
        .active_vault_id
        .expect("registered vault id");
    assert!(core.close_vault());

    let local_dir = config_dir.join("vaults").join(&vault_id);
    fs::create_dir_all(&local_dir).expect("create vault_local dir");
    let local_json = serde_json::json!({
        "schemaVersion": 1,
        "tier": "vault_local",
        "vaultId": vault_id,
        "updatedUtc": "2026-12-23T00:00:00Z",
        "global": {
            "plugins": {
                "allow_external": true
            }
        },
        "plugins": {}
    });
    fs::write(
        local_dir.join(LOCAL_SETTINGS_FILE_NAME),
        serde_json::to_string_pretty(&local_json).expect("encode vault_local settings"),
    )
    .expect("write vault_local settings");

    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("reopen vault");
    assert!(
        core.list_plugins()
            .iter()
            .any(|entry| entry.id == "ext-demo" && entry.active),
        "ext-demo must activate via vault_local allow_external"
    );
    assert!(
        core.read_handle()
            .ruleset_registry()
            .entity_rule("ext-demo::item")
            .is_some(),
        "ext-demo ruleset must be active on CoreReadHandle before removal"
    );

    let seq_before = core.get_runtime_status().event_seq;
    let _ = core
        .remove_vault_from_list(&vault_id)
        .expect("remove active vault from list");
    assert_eq!(
        core.settings_document()
            .get_global_bool("plugins", "allow_external"),
        Some(false)
    );
    assert!(
        core.list_plugins()
            .iter()
            .all(|entry| entry.id != "ext-demo" || !entry.active),
        "external plugin enabled only by detached vault_local must be deactivated"
    );
    assert!(
        core.read_handle()
            .ruleset_registry()
            .entity_rule("ext-demo::item")
            .is_none(),
        "external ruleset enabled only by detached vault_local must be removed from CoreReadHandle"
    );
    let emitted_plugins_changed = match core.events_since(seq_before) {
        EventReplay::Events(envelopes) => envelopes
            .iter()
            .any(|envelope| matches!(envelope.event, CoreEvent::PluginsChanged)),
        EventReplay::ResyncRequired { .. } => false,
    };
    assert!(
        emitted_plugins_changed,
        "remove_vault_from_list must emit CoreEvent::PluginsChanged when detaching vault_local changes plugin policy"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[cfg(unix)]
#[test]
fn vault_local_resolution_and_cleanup_reject_symlinked_vaults_and_vault_id_dirs() {
    use std::os::unix::fs::symlink;

    let workspace = common::unique_temp_vault("symlink-vault-local-cleanup");
    let state_dir = workspace.join("app-state");
    let settings_file = state_dir.join(LOCAL_SETTINGS_FILE_NAME);
    let victim_dir = workspace.join("victim");
    let vault_dir = workspace.join("vault-a");
    fs::create_dir_all(&victim_dir).expect("create victim dir");
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    // Register vault_a to obtain its stable vault_id.
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("configure settings path");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
    let vault_id = core
        .list_vaults()
        .active_vault_id
        .expect("registered vault id");
    assert!(core.close_vault());

    // Write valid vault_local settings.json and state/workspace.json inside external victim_dir.
    let victim_settings = victim_dir.join(LOCAL_SETTINGS_FILE_NAME);
    let victim_state_dir = victim_dir.join("state");
    fs::create_dir_all(&victim_state_dir).expect("create victim state dir");
    let victim_workspace = victim_state_dir.join(WORKSPACE_STATE_FILE_NAME);
    let victim_settings_contents = serde_json::to_string_pretty(&serde_json::json!({
        "schemaVersion": 1,
        "tier": "vault_local",
        "vaultId": vault_id,
        "updatedUtc": "2026-12-23T00:00:00Z",
        "global": {
            "plugins": {
                "allow_external": true
            }
        },
        "plugins": {}
    }))
    .expect("encode victim settings");
    fs::write(&victim_settings, &victim_settings_contents).expect("write victim settings");
    fs::write(&victim_workspace, "{\"victim\":true}").expect("write victim workspace");

    // Case 1: Symlinked `<state_dir>/vaults/<vault_id>` -> `victim_dir`.
    let local_vaults_root = state_dir.join("vaults");
    fs::create_dir_all(&local_vaults_root).expect("create vaults dir");
    let vault_id_dir = local_vaults_root.join(&vault_id);
    if vault_id_dir.exists() {
        fs::remove_dir_all(&vault_id_dir)
            .expect("remove initial vault_id state dir before symlink attack");
    }
    symlink(&victim_dir, &vault_id_dir).expect("symlink vault_id dir");

    let reopened = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("reopen vault with symlinked vault_id dir");
    assert_eq!(
        reopened.index_health.status,
        IndexHealthStatus::Degraded,
        "symlinked <vault_id> state dir must enter Degraded instead of falling back to .stratomicon"
    );
    assert!(
        !vault_dir
            .join(".stratomicon")
            .join("index.sqlite3")
            .exists(),
        "symlinked <vault_id> state dir must never fall back to <vault_root>/.stratomicon/index.sqlite3"
    );
    assert!(
        !victim_dir.join("index.sqlite3").exists(),
        "symlinked <vault_id> state dir must never create index.sqlite3 inside victim_dir"
    );
    assert!(
        !victim_dir.join("db").join("index.sqlite3").exists(),
        "symlinked <vault_id> state dir must never create db/index.sqlite3 inside victim_dir"
    );
    assert!(
        core.get_sync_status().is_err(),
        "sync store must fail closed when <vault_id> state dir is symlinked"
    );
    assert!(
        !victim_dir.join("sync").exists(),
        "sync store must never write into symlinked victim_dir"
    );
    assert_eq!(
        core.settings_document()
            .get_global_bool("plugins", "allow_external"),
        Some(false),
        "must not read vault_local settings through symlinked <vault_id> directory"
    );
    assert!(
        core.settings_set(
            &SettingsScope::global("history").expect("history scope"),
            "enabled",
            SettingsValue::Bool(false),
            SettingsWriteOptions::new(SettingsBucket::VaultLocal),
        )
        .is_err(),
        "must refuse writing vault_local settings through symlinked <vault_id> directory"
    );
    assert_eq!(
        fs::read_to_string(&victim_settings).expect("read victim settings"),
        victim_settings_contents,
        "must not overwrite external settings.json through symlinked <vault_id> directory"
    );

    let _ = core
        .remove_vault_from_list(&vault_id)
        .expect("remove vault from list");
    assert!(
        victim_settings.exists(),
        "must not delete external settings.json through symlinked <vault_id> directory"
    );
    assert!(
        victim_workspace.exists(),
        "must not delete external state/workspace.json through symlinked <vault_id> directory"
    );

    // Case 2: Symlinked `<state_dir>/vaults` -> external parent containing `<vault_id>`.
    assert!(core.close_vault());
    fs::remove_dir_all(&local_vaults_root).expect("remove vaults dir");
    let external_vaults_root = workspace.join("external-vaults-root");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("re-register vault");
    let vault_id_2 = core
        .list_vaults()
        .active_vault_id
        .expect("re-registered vault id");
    assert!(core.close_vault());

    let external_local_dir = external_vaults_root.join(&vault_id_2);
    let external_state_dir = external_local_dir.join("state");
    fs::create_dir_all(&external_state_dir).expect("create external local state dir");
    let external_settings = external_local_dir.join(LOCAL_SETTINGS_FILE_NAME);
    let external_workspace = external_state_dir.join(WORKSPACE_STATE_FILE_NAME);
    fs::write(&external_settings, "external settings").expect("write external settings");
    fs::write(&external_workspace, "external workspace").expect("write external workspace");
    if local_vaults_root.exists() {
        fs::remove_dir_all(&local_vaults_root)
            .expect("remove re-created vaults dir before symlink attack");
    }
    symlink(&external_vaults_root, &local_vaults_root).expect("symlink vaults dir");

    let _ = core
        .remove_vault_from_list(&vault_id_2)
        .expect("remove vault with symlinked vaults dir");
    assert!(
        external_settings.exists(),
        "must not delete external settings.json through symlinked vaults/ directory"
    );
    assert!(
        external_workspace.exists(),
        "must not delete external state/workspace.json through symlinked vaults/ directory"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[cfg(unix)]
#[test]
fn move_create_and_rename_vault_reject_symlinks_and_dangling_symlinks_without_closing_active_vault()
{
    use std::os::unix::fs::symlink;

    let workspace = common::unique_temp_vault("vault-symlink-guards");
    let settings_file = workspace.join("app").join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault-a");
    fs::create_dir_all(vault_dir.join("sub")).expect("create vault dir");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("configure settings");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
    let vault_id = core
        .list_vaults()
        .active_vault_id
        .expect("registered vault id");
    let epoch_before = core.vault_epoch();

    // 1a. Symlinked destination parent pointing directly to the vault itself.
    let alias_self = workspace.join("alias-to-vault");
    symlink(&vault_dir, &alias_self).expect("symlink to vault");
    let move_self = core.move_vault(&vault_id, alias_self.to_str().expect("utf8 alias"));
    assert!(
        matches!(move_self, Err(CoreError::VaultMoveIntoSelf)),
        "expected VaultMoveIntoSelf for symlinked destination pointing to vault, got {move_self:?}"
    );
    assert_eq!(core.vault_phase(), CoreVaultPhase::Open);
    assert_eq!(core.vault_epoch(), epoch_before);

    // 1b. Symlinked destination parent pointing to a subdirectory inside the vault.
    let alias_sub = workspace.join("alias-to-vault-sub");
    symlink(vault_dir.join("sub"), &alias_sub).expect("symlink to vault/sub");
    let move_sub = core.move_vault(&vault_id, alias_sub.to_str().expect("utf8 alias sub"));
    assert!(
        matches!(move_sub, Err(CoreError::VaultMoveIntoSelf)),
        "expected VaultMoveIntoSelf for symlinked destination pointing inside vault, got {move_sub:?}"
    );
    assert_eq!(core.vault_phase(), CoreVaultPhase::Open);
    assert_eq!(core.vault_epoch(), epoch_before);

    // 2. Dangling symlink at create_vault target path.
    let dangling_create = workspace.join("dangling-vault");
    symlink(
        workspace.join("nonexistent-create-target"),
        &dangling_create,
    )
    .expect("create dangling symlink");
    let create_res = core.create_vault(
        workspace.to_str().expect("utf8 parent"),
        "dangling-vault",
        false,
    );
    assert!(
        matches!(create_res, Err(CoreError::TargetPathExists)),
        "expected TargetPathExists for dangling symlink in create_vault, got {create_res:?}"
    );
    assert_eq!(core.vault_phase(), CoreVaultPhase::Open);
    assert_eq!(core.vault_epoch(), epoch_before);

    // 3. Dangling symlink at rename_vault / relocate_registered_vault target path.
    let dangling_rename = workspace.join("dangling-rename");
    symlink(
        workspace.join("nonexistent-rename-target"),
        &dangling_rename,
    )
    .expect("create dangling rename symlink");
    let rename_res = core.rename_vault(&vault_id, "dangling-rename");
    assert!(
        matches!(rename_res, Err(CoreError::TargetPathExists)),
        "expected TargetPathExists for dangling symlink in rename_vault, got {rename_res:?}"
    );
    assert_eq!(core.vault_phase(), CoreVaultPhase::Open);
    assert_eq!(core.vault_epoch(), epoch_before);

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn open_vault_and_set_vault_path_reject_whitespace_trailing_slash_escape() {
    let parent_directory = common::unique_temp_vault("whitespace-escape");
    fs::create_dir_all(&parent_directory).expect("create parent directory");
    fs::write(parent_directory.join("parent-secret.txt"), "confidential")
        .expect("seed parent file");

    let valid_vault = parent_directory.join("real-vault");
    fs::create_dir_all(&valid_vault).expect("create real vault");
    let settings_file = parent_directory.join(LOCAL_SETTINGS_FILE_NAME);

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("configure settings");
    let _ = core
        .open_vault(valid_vault.to_str().expect("utf8 vault path"), false)
        .expect("open valid vault");
    let epoch_before = core.vault_epoch();
    let mut parent_entries_before: Vec<String> = fs::read_dir(&parent_directory)
        .expect("read parent directory before rejected attempts")
        .map(|entry| {
            entry
                .expect("parent dir entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    parent_entries_before.sort();

    let set_result = core.set_vault_path("/   /");
    assert!(
        matches!(set_result, Err(CoreError::InvalidVaultPathSegment)),
        "set_vault_path must reject whitespace-only segment: {set_result:?}"
    );
    assert_eq!(
        core.vault_phase(),
        CoreVaultPhase::Open,
        "rejected set_vault_path must leave currently open vault intact"
    );
    assert_eq!(core.vault_epoch(), epoch_before);

    let escape_path = format!("{}/   /", parent_directory.display());
    let open_escape_result = core.open_vault(&escape_path, false);
    assert!(
        matches!(open_escape_result, Err(CoreError::InvalidVaultPathSegment)),
        "whitespace-only trailing-slash path must be rejected instead of mounting parent: {open_escape_result:?}"
    );
    assert_eq!(
        core.vault_phase(),
        CoreVaultPhase::Open,
        "rejected open_vault must not close the currently open vault"
    );
    assert!(
        !parent_directory.join(".stratomicon").exists(),
        "parent directory must never be initialized as a vault"
    );

    let traversal_smuggle_path = format!("{}/.. /", parent_directory.display());
    let smuggle_result = core.open_vault(&traversal_smuggle_path, false);
    assert!(
        matches!(smuggle_result, Err(CoreError::InvalidVaultPathSegment)),
        "trailing-space parent traversal segment must be rejected: {smuggle_result:?}"
    );
    assert_eq!(core.vault_phase(), CoreVaultPhase::Open);
    let mut parent_entries: Vec<String> = fs::read_dir(&parent_directory)
        .expect("read parent directory")
        .map(|entry| {
            entry
                .expect("parent dir entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    parent_entries.sort();
    assert_eq!(
        parent_entries, parent_entries_before,
        "rejected open_vault must not create any entry inside parent_directory"
    );
    assert_eq!(
        parent_entries,
        vec![
            "parent-secret.txt".to_owned(),
            "real-vault".to_owned(),
            LOCAL_SETTINGS_FILE_NAME.to_owned(),
            "vaults".to_owned(),
        ],
        "only the configured device vaults state dir should exist alongside the original parent entries"
    );

    let _ = fs::remove_dir_all(&parent_directory);
}

#[cfg(unix)]
#[test]
fn delete_and_move_vault_file_must_not_act_on_different_hard_linked_entity() {
    let workspace = common::unique_temp_vault("hard-link-delete-move");
    let settings_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_settings_path(&settings_file)
        .expect("configure settings path");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault path"), false)
        .expect("open vault");

    let created = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".into(),
            fields: Vec::new(),
            relative_path: Some("alpha.nom".into()),
            title: "Alpha".into(),
        })
        .expect("create alpha entity");
    let entity_id = created.file.entity.id.clone();

    let alpha_path = vault_dir.join("alpha.nom");
    let beta_path = vault_dir.join("beta.nom");
    fs::hard_link(&alpha_path, &beta_path).expect("create hard link beta.nom");

    core.delete_vault_file("beta.nom", None)
        .expect("delete beta.nom hard link");
    assert!(
        alpha_path.exists(),
        "deleting hard link beta.nom must never delete indexed alpha.nom"
    );
    assert!(
        !beta_path.exists(),
        "deleting hard link beta.nom must remove beta.nom from disk"
    );
    assert_eq!(
        core.get_entity(&entity_id)
            .expect("alpha entity must remain indexed")
            .relative_path,
        "alpha.nom"
    );

    let gamma_link = vault_dir.join("gamma_link.nom");
    let moved_link = vault_dir.join("moved_link.nom");
    fs::hard_link(&alpha_path, &gamma_link).expect("create hard link gamma_link.nom");
    let moved = core
        .move_vault_file("gamma_link.nom", "moved_link.nom", None)
        .expect("move hard link gamma_link.nom");
    assert_eq!(moved.old_relative_path, "gamma_link.nom");
    assert_eq!(moved.new_relative_path, "moved_link.nom");
    assert!(
        alpha_path.exists(),
        "moving hard link gamma_link.nom must keep alpha.nom intact"
    );
    assert!(!gamma_link.exists());
    assert!(moved_link.exists());
    assert_eq!(
        core.get_entity(&entity_id)
            .expect("alpha entity must remain indexed at alpha.nom after moving hard link")
            .relative_path,
        "alpha.nom"
    );

    let upper_alpha = vault_dir.join("Alpha.nom");
    fs::hard_link(&alpha_path, &upper_alpha).expect("create case-differing hard link Alpha.nom");
    core.delete_vault_file("Alpha.nom", None)
        .expect("delete case-differing hard link Alpha.nom");
    assert!(
        alpha_path.exists(),
        "deleting case-differing hard link Alpha.nom must keep alpha.nom intact"
    );
    assert!(!upper_alpha.exists());
    assert_eq!(
        core.get_entity(&entity_id)
            .expect("alpha entity must remain indexed after deleting Alpha.nom")
            .relative_path,
        "alpha.nom"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn rename_vault_must_not_move_directory_out_from_under_open_nested_vault() {
    let workspace = common::unique_temp_vault("relocate-open-ancestor");
    let settings_file = workspace.join("app").join(LOCAL_SETTINGS_FILE_NAME);
    let outer_dir = workspace.join("outer");
    let nested_dir = outer_dir.join("nested");
    fs::create_dir_all(&nested_dir).expect("create outer/nested");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("configure settings");
    let _ = core
        .open_vault(outer_dir.to_str().expect("utf8 outer"), false)
        .expect("open outer");
    let outer_id = core.list_vaults().active_vault_id.expect("outer id");

    let _ = core
        .open_vault(nested_dir.to_str().expect("utf8 nested"), false)
        .expect("open nested");
    let nested_id = core.list_vaults().active_vault_id.expect("nested id");
    fs::write(
        nested_dir.join("Doc.nom"),
        "NOM 1.0.0\n\nrecord 4nEsTeD001 2026-12-23T00:00:00Z {\n}\n",
    )
    .expect("write Doc.nom");
    let _ = core.rebuild_index().expect("index Doc.nom");

    let result = core.rename_vault(&outer_id, "outer-renamed");
    if let Ok(mutated) = result {
        assert!(
            mutated.active_vault_changed,
            "relocating ancestor of active nested vault must report active_vault_changed"
        );
        assert_eq!(core.vault_phase(), CoreVaultPhase::Open);
        let files = core
            .list_vault_files()
            .expect("open nested vault must remain readable after ancestor rename");
        assert!(files.iter().any(|entry| entry.relative_path == "Doc.nom"));
        let reader_files = core
            .read_handle()
            .list_vault_files()
            .expect("read handle must remain readable after ancestor rename");
        assert!(reader_files
            .iter()
            .any(|entry| entry.relative_path == "Doc.nom"));
        let registry = core.list_vaults();
        assert_eq!(
            registry.active_vault_id.as_deref(),
            Some(nested_id.as_str()),
            "nested vault ID must remain active after ancestor rename"
        );
        assert!(
            registry
                .vaults
                .iter()
                .any(|entry| entry.id == nested_id && entry.path.ends_with("outer-renamed/nested")),
            "nested vault registry entry must remap to outer-renamed/nested: {:?}",
            registry.vaults
        );
    }
    let _ = fs::remove_dir_all(&workspace);
}

#[cfg(unix)]
#[test]
fn rename_vault_must_not_move_directory_out_from_under_symlink_aliased_vault() {
    use std::os::unix::fs::symlink;

    let workspace = common::unique_temp_vault("relocate-symlink-aliased");
    let settings_file = workspace.join("app").join(LOCAL_SETTINGS_FILE_NAME);
    let real_dir = workspace.join("vault-real");
    let alias_dir = workspace.join("vault-alias");
    fs::create_dir_all(&real_dir).expect("create vault-real");
    symlink(&real_dir, &alias_dir).expect("create vault-alias symlink");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("configure settings");
    let _ = core
        .open_vault(real_dir.to_str().expect("utf8 real"), false)
        .expect("open real");
    let real_id = core.list_vaults().active_vault_id.expect("real id");

    let _ = core
        .open_vault(alias_dir.to_str().expect("utf8 alias"), false)
        .expect("open alias");
    fs::write(
        real_dir.join("Real.nom"),
        "NOM 1.0.0\n\nrecord 4rEaLdOc01 2026-12-23T00:00:00Z {\n}\n",
    )
    .expect("write Real.nom");
    let _ = core.rebuild_index().expect("index Real.nom");

    let result = core.rename_vault(&real_id, "vault-real-renamed");
    if result.is_ok() && core.vault_phase() == CoreVaultPhase::Open {
        let files = core
            .list_vault_files()
            .expect("open symlink-aliased vault must remain readable after real target rename");
        assert!(files.iter().any(|entry| entry.relative_path == "Real.nom"));
    }
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn failed_open_vault_does_not_register_or_activate_broken_vault_in_config() {
    let workspace = common::unique_temp_vault("failed-open-registry-poison");
    let settings_file = workspace.join("app-state").join(LOCAL_SETTINGS_FILE_NAME);
    let core_dir = workspace.join("core-plugins");
    let seed_plugin = core_dir.join("seed-core");
    fs::create_dir_all(seed_plugin.join("seeds")).expect("create seeds dir");
    let seed_file = seed_plugin.join("seeds").join("Welcome.nom");
    fs::write(
        &seed_file,
        "NOM 1.0.0\n\nrecord 4sEeDwEl01 2026-12-23T00:00:00Z {\n}\n",
    )
    .expect("write seed file");
    fs::write(
        seed_plugin.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7sEeDcOr01 2026-12-23T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id seed-core\n",
            "    name \"Seed core\"\n",
            "    version 0.1.0\n",
            "    origin core\n\n",
            "    vault_seed seed-welcome 2026-12-23T00:00:00Z {\n",
            "        source \"seeds/Welcome.nom\"\n",
            "        target \"Welcome.nom\"\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write seed plugin manifest");

    let good_vault = workspace.join("vault-good");
    let bad_vault = workspace.join("vault-bad");
    fs::create_dir_all(&good_vault).expect("create good vault");
    fs::create_dir_all(&bad_vault).expect("create bad vault");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("configure settings");
    let _ = core
        .configure_core_plugins_dir(&core_dir)
        .expect("configure core plugins");
    let good_vault_str = good_vault.to_str().expect("utf8 good vault");
    let _ = core
        .open_vault(good_vault_str, false)
        .expect("open good vault");
    let good_id = core.list_vaults().active_vault_id.expect("good vault id");
    assert!(core.close_vault());

    // Force mount_vault_subsystems to fail via missing Core seed file.
    fs::remove_file(&seed_file).expect("remove seed file");
    assert!(core
        .open_vault(bad_vault.to_str().expect("utf8 bad vault"), true)
        .is_err());

    let registry = core.list_vaults();
    assert_eq!(
        registry.vaults.len(),
        1,
        "failed vault open must not append broken vault to registry"
    );
    assert_eq!(
        registry.active_vault_id.as_deref(),
        Some(good_id.as_str()),
        "failed vault open must not overwrite previous active_vault_id"
    );
    let normalized_good = good_vault_str.replace('\\', "/");
    assert_eq!(
        core.preferred_startup_vault_path().as_deref(),
        Some(normalized_good.as_str()),
        "failed vault open must not poison preferred_startup_vault_path"
    );
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn create_vault_at_max_known_vaults_keeps_active_vault_open_and_leaves_no_orphan_dir() {
    let workspace = common::unique_temp_vault("create-vault-limit-orphan");
    let settings_file = workspace.join("app-state").join(LOCAL_SETTINGS_FILE_NAME);
    let active_vault = workspace.join("vault-00");
    fs::create_dir_all(&active_vault).expect("create vault-00");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("configure settings");
    for index in 0..64usize {
        let vault_path = workspace.join(format!("vault-{index:02}"));
        fs::create_dir_all(&vault_path).expect("create numbered vault");
        let _ = core
            .open_vault(vault_path.to_str().expect("utf8 vault"), false)
            .expect("register numbered vault");
    }
    let _ = core
        .open_vault(active_vault.to_str().expect("utf8 active"), false)
        .expect("reopen vault-00");
    let epoch_before = core.vault_epoch();

    let result = core.create_vault(workspace.to_str().expect("utf8 parent"), "vault-64", false);
    assert!(
        matches!(
            result,
            Err(CoreError::VaultLimitExceeded { max_vaults: 64 })
        ),
        "expected VaultLimitExceeded at 64 vaults, got {result:?}"
    );
    assert_eq!(
        core.vault_phase(),
        CoreVaultPhase::Open,
        "failed create_vault due to VaultLimitExceeded must not close active healthy vault"
    );
    assert_eq!(core.vault_epoch(), epoch_before);
    assert!(
        !workspace.join("vault-64").exists(),
        "failed create_vault due to VaultLimitExceeded must not leave orphaned directory on disk"
    );
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn stale_overlapping_fail_index_rebuild_must_not_degrade_committed_current_index() {
    let vault_dir = common::unique_temp_vault("overlapping-rebuild-stale-fail");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::write(
        vault_dir.join("Alpha.nom"),
        "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
    )
    .expect("write Alpha.nom");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");

    let prepared_first = core.begin_index_rebuild().expect("begin rebuild A");
    let prepared_second = core.begin_index_rebuild().expect("begin rebuild B");

    let built_first = prepared_first.build_staging().expect("build staging A");
    let _ = core
        .commit_index_rebuild(built_first)
        .expect("commit rebuild A");
    assert_eq!(
        core.get_index_health().expect("health").status,
        IndexHealthStatus::Current
    );

    // Stale overlapping Rebuild B fails off-lock for the same vault_epoch.
    core.fail_index_rebuild(
        prepared_second.vault_epoch(),
        &CoreError::IndexFailure(Box::new(std::io::Error::other(
            "stale concurrent rebuild failed",
        ))),
    );

    assert_eq!(
        core.get_index_health()
            .expect("health after stale fail")
            .status,
        IndexHealthStatus::Current,
        "stale overlapping fail_index_rebuild must not degrade newly committed Current index"
    );
    assert_eq!(
        core.list_entities(&EntityFilter::default())
            .expect("index queries must remain healthy")
            .len(),
        1
    );
    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn overlapping_rebuild_swap_failure_keeps_rebuilding_while_peer_in_flight() {
    let vault_dir = common::unique_temp_vault("overlapping-rebuild-swap-fail");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::write(
        vault_dir.join("Alpha.nom"),
        "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
    )
    .expect("write Alpha.nom");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");

    let prepared_first = core.begin_index_rebuild().expect("begin rebuild A");
    let prepared_second = core.begin_index_rebuild().expect("begin rebuild B");

    let built_first = prepared_first.build_staging().expect("build staging A");
    // Delete rebuild A's staging file so commit_index_rebuild fails during swap while B is in flight.
    let db_dir = core
        .active_vault_db_dir()
        .expect("open vault must expose active_vault_db_dir");
    for entry in fs::read_dir(&db_dir).expect("read active vault db dir") {
        let path = entry.expect("dir entry").path();
        if path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("rebuild-staging-"))
        {
            fs::remove_file(path).expect("remove staging file");
        }
    }
    assert!(core.commit_index_rebuild(built_first).is_err());
    assert_eq!(
        core.get_index_health()
            .expect("health while B in flight")
            .status,
        IndexHealthStatus::Rebuilding,
        "failed swap for rebuild A must keep Rebuilding status while rebuild B is still in flight"
    );

    let built_second = prepared_second.build_staging().expect("build staging B");
    let _ = core
        .commit_index_rebuild(built_second)
        .expect("commit rebuild B");
    assert_eq!(
        core.get_index_health()
            .expect("health after B commits")
            .status,
        IndexHealthStatus::Current
    );
    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn stale_rebuild_below_committed_watermark_is_discarded_even_when_content_changed() {
    let vault_dir = common::unique_temp_vault("stale-rebuild-watermark-catchup");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::write(
        vault_dir.join("Alpha.nom"),
        "NOM 1.0.0\n\nrecord 4aLpHa0001 2026-12-23T09:00:00Z {\n}\n",
    )
    .expect("write Alpha.nom");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");

    // Start rebuild A before a new entity is created so rebuild A has a stale content_revision.
    let prepared_a = core.begin_index_rebuild().expect("begin rebuild A");
    let built_a = prepared_a.build_staging().expect("build staging A");

    let _ = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "record".to_owned(),
            fields: Vec::new(),
            relative_path: Some("Beta.nom".to_owned()),
            title: "Beta".to_owned(),
        })
        .expect("create Beta.nom advancing content_revision");

    // Start and commit rebuild B (advancing committed_rebuild_watermark past A and marking Current).
    let prepared_b = core.begin_index_rebuild().expect("begin rebuild B");
    let built_b = prepared_b.build_staging().expect("build staging B");
    let stats_b = core
        .commit_index_rebuild(built_b)
        .expect("commit rebuild B");
    assert_eq!(stats_b.entity_count, 2);
    assert_eq!(
        core.get_index_health().expect("health").status,
        IndexHealthStatus::Current
    );

    let seq_after_b = core.current_event_seq();

    // Committing stale rebuild A must discard it unconditionally instead of swapping or syncing.
    let stats_after_stale = core
        .commit_index_rebuild(built_a)
        .expect("stale rebuild A must return current stats cleanly");
    assert_eq!(stats_after_stale.entity_count, 2);
    assert_eq!(
        core.get_index_health()
            .expect("health after stale A")
            .status,
        IndexHealthStatus::Current
    );
    match core.events_since(seq_after_b) {
        EventReplay::Events(events) => {
            assert!(
                !events
                    .iter()
                    .any(|envelope| matches!(envelope.event, CoreEvent::IndexRebuilt { .. })),
                "discarded stale rebuild must not emit a duplicate IndexRebuilt event: {events:?}"
            );
        }
        EventReplay::ResyncRequired { reason, .. } => {
            assert_eq!(reason, "", "unexpected resync required");
        }
    }

    // Staging file from discarded rebuild A must have been cleaned up on drop.
    let db_dir = core
        .active_vault_db_dir()
        .expect("open vault must expose active_vault_db_dir");
    let remaining_staging = fs::read_dir(&db_dir)
        .expect("read active vault db dir")
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.starts_with("rebuild-staging-"))
        })
        .count();
    assert_eq!(
        remaining_staging, 0,
        "discarded rebuild A staging files must be cleaned up on drop"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn rename_and_move_active_vault_preserve_vault_shared_config_options() {
    let workspace = common::unique_temp_vault("rename-preserves-vault-shared");
    let vault_dir = workspace.join("vault-a");
    let archive_dir = workspace.join("archive");
    let shared_config = vault_dir
        .join(".stratomicon")
        .join(VAULT_SHARED_SETTINGS_FILE_NAME);
    fs::create_dir_all(shared_config.parent().expect("shared config parent"))
        .expect("create shared config dir");
    fs::create_dir_all(&archive_dir).expect("create archive dir");
    fs::write(
        &shared_config,
        concat!(
            "NOM 1.0.0\n\n",
            "settings VaultCfg01 2026-12-06T12:00:00Z {\n",
            "    settings_spec 1.0.0\n",
            "    tier vault_shared\n\n",
            "    editor g-editor 2026-12-06T12:00:00Z {\n",
            "        tab_width 2\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write vault_shared settings.nom");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault-a");
    assert_eq!(
        core.settings_document()
            .get_global_i64("editor", "tab_width"),
        Some(2)
    );

    let vault_id = core.list_vaults().active_vault_id.expect("vault id");
    let _ = core
        .rename_vault(&vault_id, "vault-b")
        .expect("rename active vault");
    assert_eq!(
        core.settings_document()
            .get_global_i64("editor", "tab_width"),
        Some(2),
        "vault_shared editor.tab_width must remain loaded after renaming the active vault"
    );

    let _ = core
        .move_vault(&vault_id, archive_dir.to_str().expect("utf8 archive"))
        .expect("move active vault");
    assert_eq!(
        core.settings_document()
            .get_global_i64("editor", "tab_width"),
        Some(2),
        "vault_shared editor.tab_width must remain loaded after moving the active vault"
    );
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn remove_vault_from_list_clears_sync_credentials_and_stale_active_sync_error() {
    use std::sync::Arc;
    use stratomicon_core::{
        ConfigureWebDavSyncRequest, InMemoryCredentialStore, LogLevel, SyncCredentialProvider,
        SyncError, WebDavAuth, WebDavSyncMode,
    };

    // Part A: Removing the active vault clears its credentials and stale sync_last_error.
    {
        let workspace = common::unique_temp_vault("remove-vault-clears-active-creds");
        let settings_file = workspace.join("app-state").join(LOCAL_SETTINGS_FILE_NAME);
        let vault_dir = workspace.join("vault-a");
        fs::create_dir_all(&vault_dir).expect("create vault dir");

        let credentials = Arc::new(InMemoryCredentialStore::new());
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        core.set_sync_credential_provider(
            Arc::clone(&credentials) as Arc<dyn SyncCredentialProvider>
        );
        let _ = core
            .configure_settings_path(&settings_file)
            .expect("configure settings");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");
        let vault_id = core
            .list_vaults()
            .active_vault_id
            .expect("registered vault id");

        let _ = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: true,
                base_path: "vault".to_owned(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: Some("SuperSecretPass!99".to_owned()),
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "http://127.0.0.1:8080/dav".to_owned(),
                username: "alice".to_owned(),
            })
            .expect("configure webdav sync");
        assert!(credentials
            .has_credentials(&vault_id)
            .expect("check creds before remove"));

        let prepared = core.prepare_sync_run("manual").expect("prepare sync");
        core.commit_sync_run_failure(
            &prepared,
            &CoreError::SyncRemoteUnavailable {
                detail: "remote offline".to_owned(),
            },
        );
        assert!(core
            .get_sync_status()
            .expect("sync status before remove")
            .last_error
            .is_some());

        // Missing vault_id must fail without disturbing active credentials or sync_last_error.
        let missing_result = core.remove_vault_from_list("missing001");
        assert!(matches!(missing_result, Err(CoreError::VaultNotFound)));
        assert!(credentials
            .has_credentials(&vault_id)
            .expect("creds preserved on VaultNotFound"));
        assert!(core
            .get_sync_status()
            .expect("status preserved on VaultNotFound")
            .last_error
            .is_some());

        let _ = core
            .remove_vault_from_list(&vault_id)
            .expect("remove active vault from list");

        assert!(
            !credentials
                .has_credentials(&vault_id)
                .expect("check creds after remove"),
            "remove_vault_from_list must purge stored WebDAV credentials for removed vault_id"
        );
        assert_eq!(
            core.get_sync_status()
                .expect("sync status after remove")
                .last_error,
            None,
            "remove_vault_from_list on the active vault must clear stale sync_last_error"
        );
        let _ = fs::remove_dir_all(&workspace);
    }

    // Part B: Removing an INACTIVE vault clears its stored credentials without disturbing the open vault.
    {
        let workspace = common::unique_temp_vault("remove-inactive-vault-clears-creds");
        let settings_file = workspace.join("app-state").join(LOCAL_SETTINGS_FILE_NAME);
        let inactive_vault_dir = workspace.join("vault-a");
        let active_vault_dir = workspace.join("vault-b");
        fs::create_dir_all(&inactive_vault_dir).expect("create vault-a");
        fs::create_dir_all(&active_vault_dir).expect("create vault-b");

        let credentials = Arc::new(InMemoryCredentialStore::new());
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        core.set_sync_credential_provider(
            Arc::clone(&credentials) as Arc<dyn SyncCredentialProvider>
        );
        let _ = core
            .configure_settings_path(&settings_file)
            .expect("configure settings");

        let _ = core
            .open_vault(inactive_vault_dir.to_str().expect("utf8 vault-a"), false)
            .expect("open vault-a");
        let inactive_vault_id = core.list_vaults().active_vault_id.expect("vault-a id");
        let _ = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: true,
                base_path: "vault-a".to_owned(),
                bearer_token: Some("secret-token-vault-a".to_owned()),
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "http://127.0.0.1:8081/dav".to_owned(),
                username: String::new(),
            })
            .expect("configure vault-a sync");

        let _ = core
            .open_vault(active_vault_dir.to_str().expect("utf8 vault-b"), false)
            .expect("open vault-b");
        let active_vault_id = core.list_vaults().active_vault_id.expect("vault-b id");
        let _ = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: true,
                base_path: "vault-b".to_owned(),
                bearer_token: Some("secret-token-vault-b".to_owned()),
                clear_credentials: false,
                enabled: true,
                password: None,
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "http://127.0.0.1:8082/dav".to_owned(),
                username: String::new(),
            })
            .expect("configure vault-b sync");
        let prepared_active = core.prepare_sync_run("manual").expect("prepare sync b");
        core.commit_sync_run_failure(
            &prepared_active,
            &CoreError::SyncRemoteUnavailable {
                detail: "vault b offline".to_owned(),
            },
        );

        let _ = core
            .remove_vault_from_list(&inactive_vault_id)
            .expect("remove inactive vault-a");

        assert!(
            !credentials
                .has_credentials(&inactive_vault_id)
                .expect("check vault-a creds"),
            "removing an inactive vault must purge its stored credentials"
        );
        assert!(
            credentials
                .has_credentials(&active_vault_id)
                .expect("check vault-b creds"),
            "removing an inactive vault must preserve the open vault's credentials"
        );
        assert!(
            core.get_sync_status()
                .expect("status for active vault-b")
                .last_error
                .is_some(),
            "removing an inactive vault must not clear the open vault's sync_last_error"
        );
        let _ = fs::remove_dir_all(&workspace);
    }

    // Part C: Removing active vault with same-origin device-tier config still clears vault_id creds,
    // and failing credential clear logs a sanitized warning without failing removal.
    {
        struct FailingClearCredentialStore {
            inner: InMemoryCredentialStore,
        }
        impl SyncCredentialProvider for FailingClearCredentialStore {
            fn clear(&self, _vault_key: &str) -> Result<bool, SyncError> {
                Err(SyncError::Io(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "keyring locked with SuperSecretPass!99",
                )))
            }

            fn has_credentials(&self, vault_key: &str) -> Result<bool, SyncError> {
                self.inner.has_credentials(vault_key)
            }

            fn resolve(
                &self,
                vault_key: &str,
                configured_username: Option<&str>,
            ) -> Result<Option<WebDavAuth>, SyncError> {
                self.inner.resolve(vault_key, configured_username)
            }

            fn store(&self, vault_key: &str, auth: WebDavAuth) -> Result<(), SyncError> {
                self.inner.store(vault_key, auth)
            }
        }

        let workspace = common::unique_temp_vault("remove-vault-clear-fail-and-device-tier");
        let settings_file = workspace.join("app-state").join(LOCAL_SETTINGS_FILE_NAME);
        let first_vault_dir = workspace.join("vault-a");
        let second_vault_dir = workspace.join("vault-b");
        fs::create_dir_all(&first_vault_dir).expect("create vault-a");
        fs::create_dir_all(&second_vault_dir).expect("create vault-b");
        fs::create_dir_all(settings_file.parent().expect("state dir")).expect("create state dir");
        let device_json = serde_json::json!({
            "schemaVersion": 1,
            "tier": "device",
            "updatedUtc": "2026-12-06T12:00:00Z",
            "global": {
                "logging": {
                    "enabled": true
                },
                "sync": {
                    "webdav_url": "https://trusted.example/dav"
                }
            },
            "plugins": {}
        });
        fs::write(
            &settings_file,
            serde_json::to_string_pretty(&device_json).expect("encode device settings"),
        )
        .expect("write device settings");

        let memory_store = Arc::new(InMemoryCredentialStore::new());
        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        core.set_sync_credential_provider(
            Arc::clone(&memory_store) as Arc<dyn SyncCredentialProvider>
        );
        let _ = core
            .configure_settings_path(&settings_file)
            .expect("configure settings");
        let _ = core
            .open_vault(first_vault_dir.to_str().expect("utf8 vault-a"), false)
            .expect("open vault-a");
        let first_vault_id = core.list_vaults().active_vault_id.expect("vault-a id");
        let _ = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: String::new(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: Some("SameOriginSecret!1".to_owned()),
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://trusted.example/dav".to_owned(),
                username: "alice".to_owned(),
            })
            .expect("configure vault-a same origin as device config");
        let _ = core
            .remove_vault_from_list(&first_vault_id)
            .expect("remove vault-a with same-origin device config");
        assert!(
            !memory_store
                .has_credentials(&first_vault_id)
                .expect("check vault-a creds"),
            "removing active vault must purge vault_id credentials even when device-tier URL shares origin"
        );

        let failing_store = Arc::new(FailingClearCredentialStore {
            inner: InMemoryCredentialStore::new(),
        });
        core.set_sync_credential_provider(
            Arc::clone(&failing_store) as Arc<dyn SyncCredentialProvider>
        );
        let _ = core
            .open_vault(second_vault_dir.to_str().expect("utf8 vault-b"), false)
            .expect("open vault-b");
        let second_vault_id = core.list_vaults().active_vault_id.expect("vault-b id");
        let _ = core
            .configure_webdav_sync(&ConfigureWebDavSyncRequest {
                allow_insecure_local_http: false,
                base_path: String::new(),
                bearer_token: None,
                clear_credentials: false,
                enabled: true,
                password: Some("SuperSecretPass!99".to_owned()),
                sync_interval_seconds: 300,
                sync_mode: WebDavSyncMode::Manual,
                url: "https://trusted.example/dav".to_owned(),
                username: "alice".to_owned(),
            })
            .expect("configure vault-b");
        let _ = core
            .remove_vault_from_list(&second_vault_id)
            .expect("remove vault-b succeeds best-effort even when clear fails");
        let log_snapshot = core.get_log_snapshot();
        let warning = log_snapshot
            .lines
            .iter()
            .find(|entry| entry.event.as_deref() == Some("sync.credentials.cleanup_failed"))
            .expect("failed credential cleanup must log sync.credentials.cleanup_failed warning");
        assert_eq!(warning.level, Some(LogLevel::Warn));
        assert_eq!(
            warning.fields.get("vault_id").map(String::as_str),
            Some(second_vault_id.as_str())
        );
        assert!(warning.fields.contains_key("error_code"));
        assert!(
            !warning.text.contains("SuperSecretPass!99"),
            "credential cleanup warning must never leak secrets"
        );
        let _ = fs::remove_dir_all(&workspace);
    }
}

#[test]
fn list_entities_supports_case_insensitive_hierarchical_entity_field_prefix_matching() {
    let vault_dir = common::unique_temp_vault("entity-field-prefix");
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    let doc_root = concat!(
        "NOM 1.0.0\n\n",
        "document 4tAgRoOt01 2026-12-27T12:00:00Z {\n",
        "    doc_spec 0.1.0\n",
        "    tags \"work\"\n",
        "}\n",
    );
    let doc_nested = concat!(
        "NOM 1.0.0\n\n",
        "document 5tAgNeSt02 2026-12-27T12:00:00Z {\n",
        "    doc_spec 0.1.0\n",
        "    tags \"Work/Backend/Rust\"\n",
        "}\n",
    );
    let doc_sibling = concat!(
        "NOM 1.0.0\n\n",
        "document 6tAgSiBl03 2026-12-27T12:00:00Z {\n",
        "    doc_spec 0.1.0\n",
        "    tags \"workshop\" \"work-item\"\n",
        "}\n",
    );
    let doc_unicode = concat!(
        "NOM 1.0.0\n\n",
        "document 7tAgUnIc04 2026-12-27T12:00:00Z {\n",
        "    doc_spec 0.1.0\n",
        "    tags \"Übung/Kapitel1\"\n",
        "}\n",
    );
    fs::write(vault_dir.join("Root.nom"), doc_root).expect("write root doc");
    fs::write(vault_dir.join("Nested.nom"), doc_nested).expect("write nested doc");
    fs::write(vault_dir.join("Sibling.nom"), doc_sibling).expect("write sibling doc");
    fs::write(vault_dir.join("Unicode.nom"), doc_unicode).expect("write unicode doc");

    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let work_matches = core
        .list_entities(&EntityFilter {
            entity_field_name: Some("tags".to_owned()),
            entity_field_prefix: Some("work/".to_owned()),
            ..EntityFilter::default()
        })
        .expect("prefix query for work");
    let work_ids: Vec<&str> = work_matches.iter().map(|entry| entry.id.as_str()).collect();
    assert_eq!(
        work_ids,
        vec!["5tAgNeSt02", "4tAgRoOt01"],
        "entity_field_prefix must match exact tag and slash-descendants without matching workshop or work-item"
    );

    let backend_matches = core
        .list_entities(&EntityFilter {
            entity_field_name: Some("tags".to_owned()),
            entity_field_prefix: Some("work/backend".to_owned()),
            ..EntityFilter::default()
        })
        .expect("prefix query for work/backend");
    assert_eq!(backend_matches.len(), 1);
    assert_eq!(backend_matches[0].id, "5tAgNeSt02");

    let unicode_matches = core
        .list_entities(&EntityFilter {
            entity_field_name: Some("tags".to_owned()),
            entity_field_prefix: Some("übung".to_owned()),
            ..EntityFilter::default()
        })
        .expect("unicode case-insensitive prefix query");
    assert_eq!(unicode_matches.len(), 1);
    assert_eq!(unicode_matches[0].id, "7tAgUnIc04");

    assert!(
        matches!(
            core.list_entities(&EntityFilter {
                entity_field_name: Some("tags".to_owned()),
                entity_field_prefix: Some("bad\0tag".to_owned()),
                ..EntityFilter::default()
            }),
            Err(CoreError::InvalidQuery { .. })
        ),
        "NUL bytes in entity_field_prefix must be rejected"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn configured_app_data_dir_isolates_index_history_and_sync_out_of_vault_and_survives_relocation() {
    let workspace = common::unique_temp_vault("onedrive-state-isolation");
    let app_data_dir = workspace.join("app-local-data");
    let settings_file = app_data_dir.join(LOCAL_SETTINGS_FILE_NAME);
    let vaults_parent = workspace.join("OneDrive");
    let moved_parent = workspace.join("OneDriveMoved");
    fs::create_dir_all(&vaults_parent).expect("create OneDrive parent");
    fs::create_dir_all(&moved_parent).expect("create moved parent");

    let mut core = common::core_with_app_plugins();
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("configure app local data settings.json");

    let created = core
        .create_vault(
            vaults_parent.to_str().expect("utf8 parent"),
            "SharedVault",
            false,
        )
        .expect("create vault");
    let vault_id = created.vault.id.clone();
    let vault_root = PathBuf::from(&created.vault.path);
    let state_dir = app_data_dir.join("vaults").join(&vault_id);

    let entity = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".to_owned(),
            fields: vec![stratomicon_core::FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![stratomicon_core::ArgumentToken::BareWord(
                    "0.1.0".to_owned(),
                )],
                name: "doc_spec".to_owned(),
                span: None,
            }],
            relative_path: Some("Notes/Alpha.nom".to_owned()),
            title: String::new(),
        })
        .expect("create document");
    let entity_id = entity.file.entity.id.clone();
    let updated_raw = format!(
        "NOM 1.0.0\n\ndocument {entity_id} 2026-12-30T12:00:00Z {{\n    doc_spec 0.1.0\n    tags \"v2\"\n}}\n"
    );
    let _ = core
        .save_raw_nom(&entity_id, &updated_raw, &entity.revision)
        .expect("save updated document to trigger history capture");

    // Trigger a full off-lock staging rebuild to confirm staging & swap stay in state_dir.
    let prepared = core.prepare_index_rebuild().expect("prepare rebuild");
    let built = prepared.build_staging().expect("build staging");
    let _ = core
        .commit_index_rebuild(built)
        .expect("commit staging rebuild");

    // Run one sync cycle against SimulatedRemote so sync/ baseline + blobs are written.
    let clock = std::sync::Arc::new(SimulatedClock::new(
        NomUtcTimestamp::parse_strict("2026-12-30T12:05:00Z").expect("utc"),
    ));
    let remote = SimulatedRemote::new(clock);
    let device_remote = remote.device_client("desktop".to_owned());
    let sync_engine = SyncEngine::new();
    let _ = sync_engine
        .sync_once(&mut core, &device_remote)
        .expect("sync once");

    // Persist disposable workspace state so state/workspace.json isolation is also verified.
    assert!(core
        .save_shell_workspace_state(
            1,
            serde_json::json!({ "activeViewportId": "nom-workspace" }),
            None,
        )
        .expect("save shell workspace state"));

    // Verify ALL device-local runtime artifacts live strictly under <app_local_data_dir>/vaults/<vault_id>/.
    assert!(
        state_dir.join("db").join("index.sqlite3").is_file(),
        "index.sqlite3 must reside under <app_local_data_dir>/vaults/<vault_id>/db/"
    );
    assert!(
        !state_dir.join("index.sqlite3").exists(),
        "index.sqlite3 must not reside directly under <app_local_data_dir>/vaults/<vault_id>/"
    );
    assert!(
        state_dir
            .join("state")
            .join(WORKSPACE_STATE_FILE_NAME)
            .is_file(),
        "state/workspace.json must reside under <app_local_data_dir>/vaults/<vault_id>/state/"
    );
    assert!(
        state_dir.join("history").join("manifest.json").is_file(),
        "history/manifest.json must reside under <app_local_data_dir>/vaults/<vault_id>/"
    );
    assert!(
        state_dir.join("sync").join("baseline.json").is_file(),
        "sync/baseline.json must reside under <app_local_data_dir>/vaults/<vault_id>/"
    );

    // Verify ZERO SQLite, WAL/SHM, recovery ledger, history, or sync artifacts exist inside <vault_root>/.stratomicon/.
    let dot_stratomicon = vault_root.join(".stratomicon");
    let entries: Vec<String> = fs::read_dir(&dot_stratomicon)
        .expect("read .stratomicon")
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().to_str().map(str::to_owned))
        .collect();
    assert_eq!(
        entries,
        vec!["plugins".to_owned()],
        "<vault_root>/.stratomicon must contain only plugins/ (zero SQLite/WAL/history/sync), got {entries:?}"
    );

    // Rename and move the vault: stable vault_id preserves index, history, and sync baselines!
    let renamed = core
        .rename_vault(&vault_id, "RenamedVault")
        .expect("rename vault");
    assert_eq!(renamed.vault.id, vault_id);
    let moved = core
        .move_vault(&vault_id, moved_parent.to_str().expect("utf8 moved parent"))
        .expect("move vault");
    assert_eq!(moved.vault.id, vault_id);
    let moved_root = PathBuf::from(&moved.vault.path);
    assert!(
        !moved_root
            .join(".stratomicon")
            .join("index.sqlite3")
            .exists(),
        "moved vault must never create index.sqlite3 inside .stratomicon"
    );
    assert_eq!(
        core.list_document_history(&HistoryListRequest {
            change_group_id: None,
            entity_id: Some(entity_id.clone()),
            limit: Some(10),
            relative_path: None,
        })
        .expect("list preserved history")
        .entries
        .len(),
        1,
        "local history snapshots must survive vault rename and move"
    );
    assert_eq!(
        core.get_sync_status()
            .expect("sync status after move")
            .baseline_entry_count,
        1,
        "sync baseline must survive vault rename and move"
    );

    // Removing the active vault from list defers runtime file cleanup until close_vault (Windows-safe).
    let _ = core
        .remove_vault_from_list(&vault_id)
        .expect("remove active vault from list");
    assert!(
        state_dir.join("db").join("index.sqlite3").is_file(),
        "active vault db/index.sqlite3 must stay intact while still open"
    );
    assert!(core.close_vault(), "close removed active vault");
    assert!(
        !state_dir.exists(),
        "closing a removed vault must clean up <app_local_data_dir>/vaults/<vault_id>/"
    );

    // Removing an inactive vault cleans up <app_local_data_dir>/vaults/<vault_id>/ immediately.
    let reopened = core
        .open_existing_vault(moved_root.to_str().expect("utf8 moved root"))
        .expect("reopen moved vault");
    assert_eq!(reopened.stats.entity_count, 1);
    let second_id = core
        .list_vaults()
        .active_vault_id
        .expect("second registered vault id");
    let second_state_dir = app_data_dir.join("vaults").join(&second_id);
    assert!(second_state_dir.join("db").join("index.sqlite3").is_file());
    assert!(core.close_vault());
    let _ = core
        .remove_vault_from_list(&second_id)
        .expect("remove inactive vault");
    assert!(
        !second_state_dir.exists(),
        "removing an inactive vault must immediately clean up its device-local state directory"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn configure_local_data_dir_without_config_path_persists_deterministic_state_outside_vault() {
    let workspace = common::unique_temp_vault("standalone-local-data-dir");
    let local_data_dir = workspace.join("local-data");
    let vault_dir = workspace.join("CloudVault");
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    let mut first_core = common::core_with_app_plugins();
    assert!(
        matches!(
            first_core.configure_local_data_dir(Path::new("../escape")),
            Err(CoreError::InvalidVaultPathSegment)
        ),
        "traversal local_data_dir must be rejected"
    );
    first_core
        .configure_local_data_dir(&local_data_dir)
        .expect("configure local data dir");
    let _ = first_core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
    let created = first_core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".to_owned(),
            fields: vec![stratomicon_core::FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![stratomicon_core::ArgumentToken::BareWord(
                    "0.1.0".to_owned(),
                )],
                name: "doc_spec".to_owned(),
                span: None,
            }],
            relative_path: Some("Note.nom".to_owned()),
            title: String::new(),
        })
        .expect("create doc");
    let _ = first_core
        .save_raw_nom(
            &created.file.entity.id,
            &format!(
                "NOM 1.0.0\n\ndocument {} 2026-12-30T12:10:00Z {{\n    doc_spec 0.1.0\n    tags \"persisted\"\n}}\n",
                created.file.entity.id
            ),
            &created.revision,
        )
        .expect("save doc to write history");
    assert!(first_core.close_vault());

    assert!(
        !vault_dir
            .join(".stratomicon")
            .join("index.sqlite3")
            .exists()
            && !vault_dir.join(".stratomicon").join("history").exists()
            && !vault_dir.join(".stratomicon").join("sync").exists(),
        "standalone local_data_dir must keep all runtime state out of <vault_root>/.stratomicon/"
    );

    // Reopening in a brand-new CoreApi instance without config.nom resolves the exact same path-<hash> directory.
    let mut second_core = common::core_with_app_plugins();
    second_core
        .configure_local_data_dir(&local_data_dir)
        .expect("configure same local data dir");
    let _ = second_core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("reopen vault");
    let history = second_core
        .list_document_history(&HistoryListRequest {
            change_group_id: None,
            entity_id: Some(created.file.entity.id),
            limit: Some(10),
            relative_path: None,
        })
        .expect("list history after restart");
    assert_eq!(
        history.entries.len(),
        1,
        "deterministic path-<hash> state directory must preserve local history across config-less restarts"
    );
    let vault_state_dirs: Vec<String> = fs::read_dir(local_data_dir.join("vaults"))
        .expect("read vaults dir")
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().to_str().map(str::to_owned))
        .collect();
    assert_eq!(
        vault_state_dirs.len(),
        1,
        "reopening must reuse the exact same path-<hash> state directory without leaking duplicates"
    );
    assert!(vault_state_dirs[0].starts_with("path-"));

    let _ = fs::remove_dir_all(&workspace);
}

#[cfg(unix)]
#[test]
fn configure_local_data_dir_rejects_symlink_dangling_symlink_and_regular_file() {
    use std::os::unix::fs::symlink;

    let workspace = common::unique_temp_vault("local-data-dir-symlink-reject");
    let target_dir = workspace.join("victim-dir");
    let regular_file = workspace.join("not-a-dir.txt");
    let dir_symlink = workspace.join("linked-data");
    let trailing_slash_symlink = format!("{}/", dir_symlink.display());
    let dangling_symlink = workspace.join("dangling-data");
    fs::create_dir_all(&target_dir).expect("create victim dir");
    fs::write(&regular_file, "file").expect("create regular file");
    symlink(&target_dir, &dir_symlink).expect("symlink dir");
    symlink(workspace.join("missing-target"), &dangling_symlink).expect("symlink dangling");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    assert!(matches!(
        core.configure_local_data_dir(&regular_file),
        Err(CoreError::InvalidVaultPathSegment)
    ));
    assert!(matches!(
        core.configure_local_data_dir(&dir_symlink),
        Err(CoreError::InvalidVaultPathSegment)
    ));
    assert!(matches!(
        core.configure_local_data_dir(Path::new(&trailing_slash_symlink)),
        Err(CoreError::InvalidVaultPathSegment)
    ));
    assert!(matches!(
        core.configure_local_data_dir(&dangling_symlink),
        Err(CoreError::InvalidVaultPathSegment)
    ));

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn explicit_storage_roots_survive_settings_attach_and_clean_all_four_local_roots_on_vault_remove() {
    use stratomicon_core::StorageRoots;

    let workspace = common::unique_temp_vault("explicit-storage-roots-lifecycle");
    let app_data = workspace.join("xdg-data");
    let cache_dir = workspace.join("xdg-cache");
    let temp_dir = workspace.join("xdg-runtime");
    let thumbs_dir = cache_dir.join("thumbnails");
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let roots = StorageRoots::new(
        app_data.clone(),
        cache_dir.clone(),
        temp_dir.clone(),
        thumbs_dir.clone(),
    )
    .expect("construct explicit storage roots");
    core.configure_storage_roots(roots.clone())
        .expect("configure explicit storage roots");
    let _ = core
        .configure_settings_path(&app_data.join("settings.json"))
        .expect("configure settings path after storage roots");
    assert_eq!(
        core.storage_roots(),
        &roots,
        "configure_settings_path must preserve explicit OS-separated cache, temp, and thumbnail roots"
    );

    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault path"), false)
        .expect("open vault");
    let vault_id = core
        .list_vaults()
        .active_vault_id
        .expect("registered vault id");
    assert!(
        app_data
            .join("vaults")
            .join(&vault_id)
            .join("db")
            .join("index.sqlite3")
            .is_file(),
        "index.sqlite3 must live under LOCAL_APP_DATA/vaults/<id>/db/"
    );
    assert!(
        !vault_dir
            .join(".stratomicon")
            .join("index.sqlite3")
            .exists(),
        "index.sqlite3 must never live inside <vault>/.stratomicon/"
    );

    let vault_cache = cache_dir.join("vaults").join(&vault_id);
    let vault_temp = temp_dir.join("session-a").join("vaults").join(&vault_id);
    let vault_thumbs = thumbs_dir.join("vaults").join(&vault_id);
    fs::create_dir_all(&vault_cache).expect("seed vault cache dir");
    fs::create_dir_all(&vault_temp).expect("seed vault temp dir");
    fs::create_dir_all(&vault_thumbs).expect("seed vault thumb dir");
    fs::write(vault_cache.join("entry.bin"), b"cache").expect("write cache entry");
    fs::write(vault_temp.join("scratch.bin"), b"temp").expect("write temp entry");
    fs::write(vault_thumbs.join("aa").with_extension("png"), b"png").expect("write thumb");

    let _ = core.close_vault();
    let _ = core
        .remove_vault_from_list(&vault_id)
        .expect("remove vault from list");

    assert!(
        !app_data.join("vaults").join(&vault_id).exists(),
        "remove_vault_from_list must remove LOCAL_APP_DATA/vaults/<id>"
    );
    assert!(
        !vault_cache.exists(),
        "remove_vault_from_list must remove LOCAL_CACHE/vaults/<id>"
    );
    assert!(
        !vault_temp.exists(),
        "remove_vault_from_list must remove LOCAL_TEMP/*/vaults/<id>"
    );
    assert!(
        !vault_thumbs.exists(),
        "remove_vault_from_list must remove LOCAL_THUMBNAILS/vaults/<id>"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn dropping_core_after_removing_active_vault_cleans_deferred_state_and_fallback_cache_keys() {
    use stratomicon_core::{CacheScope, StorageRoots};

    let workspace = common::unique_temp_vault("drop-pending-removed-vault");
    let app_data = workspace.join("app-data");
    let cache_dir = workspace.join("cache");
    let temp_dir = workspace.join("temp");
    let thumbs_dir = workspace.join("thumbs");
    let vault_dir = workspace.join("active-vault");
    fs::create_dir_all(&vault_dir).expect("create active vault dir");

    let roots = StorageRoots::new(
        app_data.clone(),
        cache_dir.clone(),
        temp_dir.clone(),
        thumbs_dir.clone(),
    )
    .expect("construct roots");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_storage_roots(roots)
        .expect("configure storage roots");
    let _ = core
        .configure_settings_path(&app_data.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault path"), false)
        .expect("open active vault");
    let vault_id = core
        .list_vaults()
        .active_vault_id
        .expect("registered active vault id");
    let state_dir = app_data.join("vaults").join(&vault_id);
    assert!(
        state_dir.join("db").join("index.sqlite3").is_file(),
        "active vault db must exist before removal"
    );

    // Remove the vault from the registry while it is STILL open.
    let _ = core
        .remove_vault_from_list(&vault_id)
        .expect("remove active vault from list");
    assert!(
        state_dir.join("db").join("index.sqlite3").is_file(),
        "active vault db must stay intact while open"
    );

    // Subsequent cache write while still open lands under deterministic path-<16-hex> fallback key.
    let fallback_key = core
        .active_vault_cache_key()
        .expect("fallback cache key while removed vault remains open");
    assert!(
        fallback_key.starts_with("path-"),
        "detached open vault must resolve path-<16-hex> fallback cache key, got `{fallback_key}`"
    );
    let _ = core
        .core_cache_put(
            "indexer",
            CacheScope::Persistent,
            "late-write",
            None,
            b"late",
        )
        .expect("write late persistent entry under fallback key");
    let fallback_cache_dir = cache_dir.join("vaults").join(&fallback_key);
    let fallback_thumbs_dir = thumbs_dir.join("vaults").join(&fallback_key);
    fs::create_dir_all(&fallback_thumbs_dir).expect("seed fallback thumbnail dir");
    fs::write(fallback_thumbs_dir.join("sample.png"), b"png").expect("seed fallback thumb");
    assert!(
        fallback_cache_dir.is_dir(),
        "fallback persistent cache dir must exist before drop"
    );

    // Dropping CoreApi without calling close_vault() must close SQLite first, then clean up BOTH
    // pending_removed_vault state_dir and fallback path-<16-hex> cache/thumbnail partitions.
    drop(core);
    assert!(
        !state_dir.exists(),
        "VaultSession::drop must clean up deferred removed vault state_dir"
    );
    assert!(
        !fallback_cache_dir.exists(),
        "VaultSession::drop must purge fallback path-<16-hex> persistent cache dir"
    );
    assert!(
        !fallback_thumbs_dir.exists(),
        "VaultSession::drop must purge fallback path-<16-hex> thumbnail dir"
    );

    let _ = fs::remove_dir_all(&workspace);
}
