// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! External integration tests verifying [`CoreApi`] vault session, known-vault registry,
//! directory initialization, and vault v1 folder/metadata mutations.

#![forbid(unsafe_code)]

use crate::common;

use std::fs;
use std::path::{Path, PathBuf};

use stratomicon_core::{
    ConfigScope, CoreApi, CoreError, CoreVaultPhase, CreateEntityRequest, EntityFilter, EntityNode,
    FileNode, NomUtcTimestamp, PluginError, Revision, RuntimeHealth, RuntimeMode, RuntimeStatus,
    VaultMutationResult,
};

fn seed_vault_v1_workspace(
    label: &str,
) -> Result<(PathBuf, PathBuf, CoreApi), Box<dyn std::error::Error>> {
    let workspace = common::unique_temp_vault(label);
    let config_file = workspace.join("config.nom");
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
        "NOM 1.0.0\n\nplugin 8eXtWrIt01 2026-12-06T00:00:00Z {\n    plugin_spec 0.4.0\n    id ext-writer\n    name \"Ext Writer\"\n    version 0.1.0\n    origin external\n    permissions file:write\n}\n",
    )?;
    fs::write(
        reader_ext.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 8eXtReAd01 2026-12-06T00:00:00Z {\n    plugin_spec 0.4.0\n    id ext-reader\n    name \"Ext Reader\"\n    version 0.1.0\n    origin external\n    permissions file:read\n}\n",
    )?;

    let core_plugins_dir = common::repo_core_plugins_dir();

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_config_path(&config_file)?;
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
    let config_file = workspace.join("app-data").join("config.nom");
    let collections_dir = workspace.join("collections");
    let archive_dir = workspace.join("archive");
    let existing_dir = collections_dir.join("ExistingFolder");
    fs::create_dir_all(&existing_dir).expect("existing folder must create");
    fs::create_dir_all(&archive_dir).expect("archive folder must create");
    fs::write(existing_dir.join("notes.txt"), "Existing content").expect("seed raw text");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let initial_config = core
        .configure_config_path(&config_file)
        .expect("config.nom must initialize");
    assert_eq!(
        initial_config
            .document
            .get_str(&ConfigScope::module("global").expect("scope"), "language"),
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
        .configure_config_path(&config_file)
        .expect("reloading config.nom must succeed");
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
    let config_file = workspace.join("device-config.nom");
    let parent_dir = workspace.join("vaults");
    fs::create_dir_all(&parent_dir).expect("create vaults parent directory");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_config_path(&config_file)
        .expect("configure device config.nom");

    let created = core
        .create_vault(
            parent_dir.to_str().expect("utf8 parent path"),
            "FreshVault",
            false,
        )
        .expect("create new empty vault");
    let created_root = PathBuf::from(&created.vault.path);
    assert!(
        created_root.join(".stratomicon").is_dir(),
        "create_vault must initialize .stratomicon"
    );
    assert!(
        created_root.join(".stratomicon").join("plugins").is_dir(),
        "create_vault must initialize .stratomicon/plugins"
    );
    assert!(
        created_root
            .join(".stratomicon")
            .join("index.sqlite3")
            .is_file(),
        "create_vault must initialize disposable SQLite index"
    );
    assert!(
        !created_root
            .join(".stratomicon")
            .join("config.nom")
            .exists(),
        "create_vault must not fabricate an empty optional vault_shared config.nom"
    );

    let existing_folder = parent_dir.join("ExistingFolder");
    fs::create_dir_all(&existing_folder).expect("create existing folder");
    let opened = core
        .open_existing_vault(existing_folder.to_str().expect("utf8 existing folder"))
        .expect("open existing folder as vault");
    let opened_root = PathBuf::from(&opened.vault_path);
    assert!(
        opened_root.join(".stratomicon").join("plugins").is_dir(),
        "open_existing_vault must initialize .stratomicon/plugins"
    );
    assert!(
        !opened_root.join(".stratomicon").join("config.nom").exists(),
        "open_existing_vault must not fabricate an empty optional vault_shared config.nom"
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
            "pdf",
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

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn open_vault_never_promotes_vault_shared_config_to_device_tier() {
    let vault_dir = common::unique_temp_vault("vault-shared-no-device-promo");
    let shared_config_path = vault_dir.join(".stratomicon").join("config.nom");
    fs::create_dir_all(shared_config_path.parent().expect("parent")).expect("create .stratomicon");
    let shared_raw = concat!(
        "NOM 1.0.0\n\n",
        "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
        "    config_spec 0.8.0\n",
        "    tier vault_shared\n\n",
        "    plugins 3xN9rT 2026-12-06T12:00:00Z {\n",
        "        allow_external true\n",
        "    }\n",
        "}\n",
    );
    fs::write(&shared_config_path, shared_raw).expect("write vault_shared config.nom");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("opening vault containing tier vault_shared config.nom must succeed");
    assert_eq!(
        core.config_document()
            .get_module_bool("plugins", "allow_external"),
        Some(false),
        "tier vault_shared must never acquire device-tier privileges"
    );
    assert_eq!(
        fs::read_to_string(&shared_config_path).expect("read untouched vault_shared"),
        shared_raw,
        "tier vault_shared config.nom must not be overwritten with device-tier vaults block"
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
    let meta_dir = vault_dir.join(".stratomicon");
    for entry in fs::read_dir(&meta_dir).expect("read .stratomicon") {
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
