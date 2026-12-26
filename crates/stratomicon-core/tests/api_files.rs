// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! External integration tests verifying [`CoreApi`] file dispatch, file-handling preferences,
//! safe vault file/folder moves and renames, and plugin-scoped file/sync permissions.

#![forbid(unsafe_code)]

use crate::common;

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use stratomicon_core::{
    ConfigScope, ConfigValue, ConflictResolutionPolicy, CoreApi, CoreError, CoreEvent,
    ExternalFileReconcileOutcome, FileDispatchResult, FileHandlerPreferenceEntry, MutationSource,
    OpenedVaultFile, PluginError, Revision, RuntimeMode, SyncStrategy,
};

fn assert_invalid_move_targets_rejected(core: &mut CoreApi) {
    assert!(matches!(
        core.move_vault_file(
            "archive/Welcome Renamed.nom",
            "archive/Welcome Renamed.txt",
            None
        ),
        Err(CoreError::InvalidRelativeNomPath)
    ));
    assert!(matches!(
        core.move_vault_file("scratch.txt", "scratch.nom", None),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.move_vault_file("scratch.txt", "archive/summary.pdf", None),
        Err(CoreError::TargetPathExists)
    ));
    assert!(matches!(
        core.move_vault_file("scratch.txt", "../escape.txt", None),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.move_vault_file("scratch.txt", ".stratomicon/secret.txt", None),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.move_vault_file("missing.txt", "archive/missing.txt", None),
        Err(CoreError::FileNotFound)
    ));
}

fn assert_move_permission_boundaries(core: &mut CoreApi) -> Result<(), Box<dyn std::error::Error>> {
    for denied_plugin in ["pdf", "app-log"] {
        assert!(
            matches!(
                core.plugin_move_vault_file(
                    denied_plugin,
                    "notes/scratch.txt",
                    "archive/scratch.txt",
                    None,
                ),
                Err(CoreError::Plugin(PluginError::PermissionDenied {
                    permission: "file:write"
                }))
            ),
            "plugin `{denied_plugin}` without file:write must be denied"
        );
    }

    assert!(matches!(
        core.plugin_move_vault_file(
            "missing-plugin",
            "notes/scratch.txt",
            "archive/scratch.txt",
            None,
        ),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.plugin_move_vault_file(
            "ext-writer",
            "notes/scratch.txt",
            "archive/scratch.txt",
            None,
        ),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));

    let _ = core.set_allow_external_plugins(true)?;
    assert!(matches!(
        core.plugin_move_vault_file(
            "ext-reader",
            "notes/scratch.txt",
            "archive/scratch.txt",
            None,
        ),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));
    let moved_by_ext =
        core.plugin_move_vault_file("ext-writer", "notes/scratch.txt", "scratch.txt", None)?;
    assert_eq!(moved_by_ext.new_relative_path, "scratch.txt");
    Ok(())
}

fn copy_directory_tree(source: &Path, destination: &Path) -> std::io::Result<()> {
    fs::create_dir_all(destination)?;
    for entry_result in fs::read_dir(source)? {
        let entry = entry_result?;
        let source_path = entry.path();
        let target_path = destination.join(entry.file_name());
        if source_path.is_dir() {
            copy_directory_tree(&source_path, &target_path)?;
        } else if source_path.is_file() {
            fs::copy(&source_path, &target_path)?;
        }
    }
    Ok(())
}

fn seed_move_permission_workspace(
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

fn seed_sample_non_nom_files(vault_root: &Path) -> std::io::Result<()> {
    let docs_dir = vault_root.join("docs");
    fs::create_dir_all(&docs_dir)?;
    let sample_pdf = concat!(
        "%PDF-1.7\n",
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
        "3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n",
        "trailer << /Root 1 0 R >>\n",
        "%%EOF\n"
    );
    fs::write(docs_dir.join("manual.pdf"), sample_pdf)?;
    fs::write(vault_root.join("notes.txt"), "Initial raw text\n")?;
    fs::write(vault_root.join("blob.bin"), b"\x00\x01\x02BIN")?;
    Ok(())
}

fn setup_plugin_permissions_vault(label: &str) -> Result<(PathBuf, CoreApi), String> {
    let vault_dir = common::unique_temp_vault(label);
    let config_file = vault_dir.join("config.nom");
    let core_plugins = common::repo_core_plugins_dir();
    let mock_external_src = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("examples")
        .join("mock-external");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_config_path(&config_file)
        .map_err(|error| format!("config path: {error}"))?;
    core.configure_core_plugins_dir(&core_plugins)
        .map_err(|error| format!("core plugins: {error}"))?;
    let vault_path_str = vault_dir
        .to_str()
        .ok_or_else(|| String::from("non-utf8 vault path"))?;
    let _ = core
        .open_vault(vault_path_str, true)
        .map_err(|error| format!("open vault: {error}"))?;

    fs::write(vault_dir.join("notes.txt"), "hello world")
        .map_err(|error| format!("write notes.txt: {error}"))?;
    let vault_external_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("mock-external");
    copy_directory_tree(&mock_external_src, &vault_external_dir)
        .map_err(|error| format!("copy mock-external: {error}"))?;
    core.set_allow_external_plugins(true)
        .map_err(|error| format!("allow external plugins: {error}"))?;
    Ok((vault_dir, core))
}

fn verify_binary_folder_and_extension_metadata(
    core: &CoreApi,
) -> Result<(), Box<dyn std::error::Error>> {
    assert!(matches!(
        core.open_vault_file("notes/daily/friday/archive.bin", None)?,
        OpenedVaultFile::BinaryUnsupported {
            extension: Some(ref ext),
            ref folder_path,
            is_known_extension: true,
            ..
        } if ext == ".bin" && folder_path == "notes/daily/friday"
    ));
    assert!(matches!(
        core.open_vault_file("root.zip", None)?,
        OpenedVaultFile::BinaryUnsupported {
            extension: Some(ref ext),
            ref folder_path,
            is_known_extension: true,
            ..
        } if ext == ".zip" && folder_path.is_empty()
    ));
    assert!(matches!(
        core.open_vault_file("notes/daily/friday/mystery.unknownext", None)?,
        OpenedVaultFile::BinaryUnsupported {
            extension: Some(ref ext),
            ref folder_path,
            is_known_extension: false,
            ..
        } if ext == ".unknownext" && folder_path == "notes/daily/friday"
    ));
    assert!(matches!(
        core.open_vault_file("notes/daily/friday/noext", None)?,
        OpenedVaultFile::BinaryUnsupported {
            extension: None,
            ref folder_path,
            is_known_extension: false,
            ..
        } if folder_path == "notes/daily/friday"
    ));
    Ok(())
}

fn verify_file_handling_reload_and_plugin_disable(
    config_file: &Path,
    core_plugins_dir: &Path,
    vault_dir: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded.configure_config_path(config_file)?;
    let _ = reloaded.configure_core_plugins_dir(core_plugins_dir)?;
    let vault_str = vault_dir
        .to_str()
        .ok_or_else(|| std::io::Error::other("non-utf8 path"))?;
    let _ = reloaded.open_vault(vault_str, false)?;

    let reloaded_zip = reloaded
        .list_file_handlers()
        .into_iter()
        .find(|entry| entry.extension == ".zip")
        .ok_or_else(|| std::io::Error::other("missing .zip entry"))?;
    assert_eq!(reloaded_zip.configured_handler.as_deref(), Some("external"));
    assert_eq!(reloaded_zip.effective_handler, "external");
    assert!(matches!(
        reloaded.open_vault_file("root.zip", None)?,
        OpenedVaultFile::ExternalOpen {
            ref folder_path,
            ..
        } if folder_path.is_empty()
    ));

    let _ = reloaded.set_plugin_enabled("pdf", false)?;
    let pdf_after_disable = reloaded
        .list_file_handlers()
        .into_iter()
        .find(|entry| entry.extension == ".pdf")
        .ok_or_else(|| std::io::Error::other("missing .pdf entry"))?;
    assert_eq!(pdf_after_disable.available_plugins, Vec::new());
    assert_eq!(pdf_after_disable.default_plugin_id, None);
    assert_eq!(pdf_after_disable.effective_handler, "none");
    Ok(())
}

fn verify_pdf_override_transitions(core: &mut CoreApi) -> Result<(), Box<dyn std::error::Error>> {
    let after_external = core.set_file_handler(".pdf", "external")?;
    let pdf_external = after_external
        .iter()
        .find(|entry| entry.extension == ".pdf")
        .ok_or_else(|| std::io::Error::other("missing .pdf entry"))?;
    assert_eq!(pdf_external.configured_handler.as_deref(), Some("external"));
    assert_eq!(pdf_external.effective_handler, "external");
    assert!(matches!(
        core.open_vault_file("notes/daily/friday/spec.pdf", None)?,
        OpenedVaultFile::ExternalOpen {
            extension: Some(ref extension),
            ref file_name,
            ref folder_path,
            ref sync_rules,
            ..
        } if extension == ".pdf"
            && file_name == "spec.pdf"
            && folder_path == "notes/daily/friday"
            && sync_rules.plugin_id.as_deref() == Some("pdf")
    ));

    let _ = core.set_file_handler(".pdf", "none")?;
    assert!(matches!(
        core.open_vault_file("notes/daily/friday/spec.pdf", None)?,
        OpenedVaultFile::BinaryUnsupported {
            extension: Some(ref extension),
            ref folder_path,
            is_known_extension: true,
            ..
        } if extension == ".pdf" && folder_path == "notes/daily/friday"
    ));

    let after_auto = core.set_file_handler(".pdf", "auto")?;
    let pdf_auto = after_auto
        .iter()
        .find(|entry| entry.extension == ".pdf")
        .ok_or_else(|| std::io::Error::other("missing .pdf entry"))?;
    assert_eq!(pdf_auto.configured_handler, None);
    assert_eq!(pdf_auto.effective_handler, "plugin:pdf");
    assert!(matches!(
        core.open_vault_file("notes/daily/friday/spec.pdf", None)?,
        OpenedVaultFile::PluginHandled { .. }
    ));
    Ok(())
}

#[test]
fn core_api_dispatches_all_file_types_saves_raw_text_and_executes_core_pdf_wasm() {
    let temp_vault = common::unique_temp_vault("plugins-dispatch");
    let core_plugins_dir = common::repo_core_plugins_dir();

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let loaded = core
        .configure_core_plugins_dir(&core_plugins_dir)
        .expect("core plugins directory must load");
    assert!(loaded >= 1);

    let _ = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), true)
        .expect("vault must open");
    seed_sample_non_nom_files(&temp_vault).expect("sample non-.nom files must seed");

    let snapshot = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), false)
        .expect("vault reopen must list non-.nom files");
    assert!(snapshot
        .files
        .iter()
        .any(|entry| entry.relative_path == "docs/manual.pdf" && !entry.is_nom));
    assert!(snapshot
        .files
        .iter()
        .any(|entry| entry.relative_path == "notes.txt" && !entry.is_nom));

    // 1. Native .nom dispatch
    assert!(matches!(
        core.open_vault_file("Welcome to Stratomicon.nom", None)
            .expect("opening .nom must succeed"),
        OpenedVaultFile::NomEntity { .. }
    ));

    // 2. PluginHandled (.pdf) + end-to-end host-fed WASM command execution
    assert!(matches!(
        core.open_vault_file("docs/manual.pdf", Some("application/pdf"))
            .expect("opening .pdf must succeed"),
        OpenedVaultFile::PluginHandled {
            dispatch: FileDispatchResult::PluginHandled { ref plugin_id, wasm_enabled: true, .. },
            ..
        } if plugin_id == "pdf"
    ));

    let pdf_sync = core
        .get_sync_rules_for("docs/manual.pdf")
        .expect("sync rules lookup must succeed");
    assert_eq!(pdf_sync.rules.strategy, SyncStrategy::BinaryAtomic);
    assert_eq!(
        pdf_sync.rules.on_conflict,
        ConflictResolutionPolicy::KeepBoth
    );

    let metadata = core
        .invoke_plugin_command(
            "pdf",
            "inspect_pdf",
            &serde_json::json!({ "relativePath": "docs/manual.pdf" }),
        )
        .expect("host-fed WASM PDF inspection must succeed through CoreApi");
    assert_eq!(metadata["isValidPdf"], serde_json::json!(true));
    assert_eq!(metadata["pdfVersion"], serde_json::json!("1.7"));
    assert_eq!(metadata["estimatedPageCount"], serde_json::json!(1));

    // 3. RawText dispatch and as-is persistence
    let notes_rev = match core
        .open_vault_file("notes.txt", None)
        .expect("opening .txt must succeed")
    {
        OpenedVaultFile::RawText {
            content, revision, ..
        } => {
            assert_eq!(content, "Initial raw text\n");
            Some(revision)
        }
        _ => None,
    }
    .expect("expected RawText");
    let saved_txt = core
        .save_raw_text_file("notes.txt", "Updated raw text\nLine 2", &notes_rev)
        .expect("saving raw text must succeed");
    assert_eq!(saved_txt.content, "Updated raw text\nLine 2");
    assert_ne!(saved_txt.revision, notes_rev);
    assert!(matches!(
        core.save_raw_text_file("Welcome to Stratomicon.nom", "overwrite", &notes_rev),
        Err(CoreError::InvalidRawTextPath)
    ));

    // 4. BinaryUnsupported dispatch
    assert!(matches!(
        core.open_vault_file("blob.bin", None)
            .expect("opening .bin must succeed"),
        OpenedVaultFile::BinaryUnsupported { size_bytes: 6, .. }
    ));

    let _ = fs::remove_dir_all(&temp_vault);
}

#[test]
fn file_handling_preferences_route_plugins_external_none_auto_and_persist_across_reload() {
    let workspace = common::unique_temp_vault("file-handling");
    let config_file = workspace.join("config.nom");
    let vault_dir = workspace.join("vault");
    let nested_dir = vault_dir.join("notes").join("daily").join("friday");
    fs::create_dir_all(&nested_dir).expect("nested vault directory must create");
    fs::write(nested_dir.join("spec.pdf"), b"%PDF-1.7\n%%EOF").expect("write pdf");
    fs::write(nested_dir.join("archive.bin"), b"\0BINDATA").expect("write bin");
    fs::write(nested_dir.join("mystery.unknownext"), b"\0MYSTERY").expect("write unknown");
    fs::write(nested_dir.join("noext"), b"\0NOEXT").expect("write noext");
    fs::write(vault_dir.join("root.zip"), b"PK\x03\x04ZIP").expect("write root zip");

    let core_plugins_dir = common::repo_core_plugins_dir();
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_config_path(&config_file)
        .expect("config.nom must initialize");
    core.configure_core_plugins_dir(&core_plugins_dir)
        .expect("core plugins must load");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("vault must open");

    let observed_events = Arc::new(Mutex::new(Vec::new()));
    let capture = Arc::clone(&observed_events);
    let _ = core
        .subscribe_events(Arc::new(move |envelope| {
            capture
                .lock()
                .expect("event lock")
                .push(envelope.event.clone());
        }))
        .expect("subscribe events");

    let initial_handlers = core.list_file_handlers();
    let pdf_entry: &FileHandlerPreferenceEntry = initial_handlers
        .iter()
        .find(|entry| entry.extension == ".pdf")
        .expect(".pdf must appear in file handlers");
    assert!(pdf_entry.is_binary);
    assert_eq!(pdf_entry.configured_handler, None);
    assert_eq!(pdf_entry.default_plugin_id.as_deref(), Some("pdf"));
    assert_eq!(pdf_entry.effective_handler, "plugin:pdf");
    assert_eq!(pdf_entry.available_plugins.len(), 1);
    assert_eq!(pdf_entry.available_plugins[0].handler_id, "plugin:pdf");

    verify_binary_folder_and_extension_metadata(&core).expect("verify binary metadata");

    // Override .pdf -> external, none, and auto transitions.
    verify_pdf_override_transitions(&mut core).expect("verify pdf overrides");
    assert!(observed_events
        .lock()
        .expect("events")
        .iter()
        .any(|event| matches!(
            event,
            CoreEvent::ConfigChanged { scope, keys }
                if scope == &ConfigScope::Module("file-handling".to_owned())
                    && keys.iter().any(|key| key == "pdf")
        )));

    // Persist .zip -> external and verify reload from config.nom.
    let _ = core
        .set_file_handler(".zip", "external")
        .expect("setting .zip to external must succeed");
    verify_file_handling_reload_and_plugin_disable(&config_file, &core_plugins_dir, &vault_dir)
        .expect("verify file handling reload");

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn file_handling_rejects_nom_unknown_extensions_and_invalid_handlers_and_preserves_nom_routing() {
    let workspace = common::unique_temp_vault("file-handling-guards");
    let config_file = workspace.join("config.nom");
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(&vault_dir).expect("vault dir");
    fs::write(vault_dir.join("mystery.unknownext"), b"\0MYSTERY").expect("write unknown");

    let mut core = common::core_with_app_plugins();
    core.configure_config_path(&config_file)
        .expect("config.nom init");
    let snapshot = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("vault open");

    for bad_extension in [".nom", "nom", ".NOM", ".unknownext", "", "a/b"] {
        assert!(
            matches!(
                core.set_file_handler(bad_extension, "external"),
                Err(CoreError::UnsupportedFileHandlerExtension)
            ),
            "expected UnsupportedFileHandlerExtension for `{bad_extension}`"
        );
    }

    for bad_handler in ["bogus", "plugin:", "plugin:missing", "plugin:app-docs"] {
        assert!(
            matches!(
                core.set_file_handler(".pdf", bad_handler),
                Err(CoreError::InvalidFileHandlerSelection)
            ),
            "expected InvalidFileHandlerSelection for `{bad_handler}`"
        );
    }

    // Even if config.nom is hand-edited with section "file_handling" overrides for nom or unknownext,
    // open_vault_file must still open .nom natively and ignore unknown extensions.
    let scope = ConfigScope::module("file_handling").expect("file_handling scope");
    let _ = core
        .set_config_option(scope.clone(), "nom", ConfigValue::String("external".into()))
        .expect("hand-edited nom option");
    let _ = core
        .set_config_option(scope, "unknownext", ConfigValue::String("external".into()))
        .expect("hand-edited unknownext option");

    let first_nom_path = &snapshot.entities[0].relative_path;
    assert!(matches!(
        core.open_vault_file(first_nom_path, None)
            .expect(".nom must always open natively"),
        OpenedVaultFile::NomEntity { .. }
    ));
    assert!(matches!(
        core.open_vault_file("mystery.unknownext", None)
            .expect("unknown extension must ignore config override"),
        OpenedVaultFile::BinaryUnsupported {
            is_known_extension: false,
            ..
        }
    ));

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn move_vault_file_moves_nom_and_non_nom_files_safely_and_enforces_file_write_permission() {
    let (workspace, vault_dir, mut core) =
        seed_move_permission_workspace("move-vault-file-perms").expect("seed workspace");

    let moved_nom = core
        .plugin_move_vault_file(
            "app-docs",
            "Welcome to Stratomicon.nom",
            "archive/Welcome Renamed.nom",
            None,
        )
        .expect("app-base must be allowed to move .nom file");
    assert!(moved_nom.is_nom);
    assert_eq!(moved_nom.entity_id.as_deref(), Some("4wElC0mE1a"));
    assert_eq!(moved_nom.old_relative_path, "Welcome to Stratomicon.nom");
    assert_eq!(moved_nom.new_relative_path, "archive/Welcome Renamed.nom");
    assert_eq!(moved_nom.file_name, "Welcome Renamed.nom");
    assert_eq!(
        moved_nom
            .entity
            .as_ref()
            .expect("nom move must return detail")
            .title,
        "Welcome Renamed"
    );
    assert!(vault_dir.join("archive/Welcome Renamed.nom").is_file());
    assert!(!vault_dir.join("Welcome to Stratomicon.nom").exists());

    let moved_pdf = core
        .plugin_move_vault_file("app-docs", "notes/report.pdf", "archive/summary.pdf", None)
        .expect("app-base must be allowed to move non-.nom file");
    assert!(!moved_pdf.is_nom);
    assert_eq!(moved_pdf.entity_id, None);
    assert!(moved_pdf.entity.is_none());
    assert_eq!(moved_pdf.old_relative_path, "notes/report.pdf");
    assert_eq!(moved_pdf.new_relative_path, "archive/summary.pdf");
    assert_eq!(moved_pdf.file_name, "summary.pdf");
    assert!(vault_dir.join("archive/summary.pdf").is_file());
    assert!(!vault_dir.join("notes/report.pdf").exists());

    let noop_pdf = core
        .move_vault_file("archive/summary.pdf", "archive/summary.pdf", None)
        .expect("no-op move must succeed");
    assert_eq!(noop_pdf.new_relative_path, "archive/summary.pdf");

    assert_move_permission_boundaries(&mut core).expect("permission boundaries");
    assert_invalid_move_targets_rejected(&mut core);

    let _ = fs::remove_dir_all(&workspace);
}

#[cfg(unix)]
#[test]
fn move_vault_file_rejects_symlinks_for_source_and_target_directories() {
    use std::os::unix::fs::symlink;

    let workspace = common::unique_temp_vault("move-vault-file-symlink");
    let vault_dir = workspace.join("vault");
    let outside_dir = workspace.join("outside");
    fs::create_dir_all(&vault_dir).expect("vault dir");
    fs::create_dir_all(&outside_dir).expect("outside dir");
    let outside_file = outside_dir.join("secret.txt");
    fs::write(&outside_file, "outside secret").expect("outside file");
    fs::write(vault_dir.join("inside.txt"), "inside body").expect("inside file");

    symlink(&outside_file, vault_dir.join("linked.txt")).expect("create file symlink");
    symlink(&outside_dir, vault_dir.join("linked_dir")).expect("create dir symlink");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("open vault");

    assert!(matches!(
        core.move_vault_file("linked.txt", "renamed.txt", None),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.move_vault_file("inside.txt", "linked_dir/escaped.txt", None),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(vault_dir.join("inside.txt").is_file());
    assert!(!outside_dir.join("escaped.txt").exists());

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn rename_folder_enforces_vault_state_plugin_file_write_permission_and_collisions() {
    let mut closed_core = CoreApi::new(RuntimeMode::LocalVault);
    assert!(matches!(
        closed_core.rename_folder("notes", "renamed"),
        Err(CoreError::VaultNotOpen)
    ));

    let (workspace, vault_dir, mut core) =
        seed_move_permission_workspace("rename-folder-perms").expect("seed workspace");
    fs::write(vault_dir.join("README"), "root readme").expect("seed README file");

    let renamed_by_app_base = core
        .plugin_rename_folder("app-docs", "notes", "journal")
        .expect("app-base with file:write must rename folder");
    assert_eq!(renamed_by_app_base.old_relative_path, "notes");
    assert_eq!(renamed_by_app_base.new_relative_path, "journal");
    assert!(renamed_by_app_base.folders.contains(&"journal".to_owned()));
    assert!(vault_dir.join("journal/scratch.txt").is_file());
    assert!(!vault_dir.join("notes").exists());

    for denied_plugin in ["pdf", "app-log"] {
        assert!(
            matches!(
                core.plugin_rename_folder(denied_plugin, "journal", "notes"),
                Err(CoreError::Plugin(PluginError::PermissionDenied {
                    permission: "file:write"
                }))
            ),
            "plugin `{denied_plugin}` without file:write must be denied"
        );
    }
    assert!(matches!(
        core.plugin_rename_folder("missing-plugin", "journal", "notes"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.plugin_rename_folder("ext-writer", "journal", "notes"),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));

    let _ = core
        .set_allow_external_plugins(true)
        .expect("allow external plugins");
    assert!(matches!(
        core.plugin_rename_folder("ext-reader", "journal", "notes"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));

    assert!(matches!(
        core.plugin_rename_folder("app-docs", "journal", "archive"),
        Err(CoreError::FolderAlreadyExists)
    ));
    assert!(matches!(
        core.plugin_rename_folder("app-docs", "journal", "README"),
        Err(CoreError::TargetPathIsFile)
    ));

    let renamed_by_ext = core
        .plugin_rename_folder("ext-writer", "journal", "entries")
        .expect("enabled ext-writer with file:write must rename folder");
    assert_eq!(renamed_by_ext.new_relative_path, "entries");
    assert!(vault_dir.join("entries/scratch.txt").is_file());

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn plugin_scoped_file_and_sync_apis_enforce_manifest_permissions() {
    let (vault_dir, mut core) =
        setup_plugin_permissions_vault("plugin-scoped-files").expect("setup vault");

    assert!(core
        .plugin_read_vault_file_base64("pdf", "notes.txt")
        .is_ok());
    assert!(matches!(
        core.plugin_read_vault_file_base64("mock-external", "notes.txt"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:read"
        }))
    ));

    let initial_notes_rev = Revision::from_bytes(b"hello world");
    let saved_notes = core
        .plugin_save_raw_text_file(
            "app-docs",
            "notes.txt",
            "updated",
            initial_notes_rev.as_str(),
        )
        .expect("app-base with file:write must save raw text");
    assert!(matches!(
        core.plugin_save_raw_text_file("pdf", "notes.txt", "blocked", &saved_notes.revision),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));
    assert!(matches!(
        core.plugin_save_raw_text_file(
            "mock-external",
            "notes.txt",
            "blocked",
            &saved_notes.revision
        ),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "file:write"
        }))
    ));

    assert!(core.plugin_get_sync_rules_for("pdf", "notes.txt").is_ok());
    assert!(matches!(
        core.plugin_get_sync_rules_for("app-docs", "notes.txt"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "sync:rules"
        }))
    ));
    assert!(matches!(
        core.plugin_get_sync_rules_for("mock-external", "notes.txt"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "sync:rules"
        }))
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn cross_parent_folder_move_rejects_case_insensitive_sibling_collision_and_uppercase_nom_opens_natively(
) {
    let vault_dir = common::unique_temp_vault("folder-collision-and-upper-nom");
    fs::create_dir_all(vault_dir.join("a").join("Notes")).expect("create a/Notes");
    fs::create_dir_all(vault_dir.join("b").join("Notes")).expect("create b/Notes");
    fs::write(
        vault_dir.join("UpperNote.NOM"),
        "NOM 1.0.0\n\nrecord 4uPpErNo01 2026-12-06T12:00:00Z {\n}\n",
    )
    .expect("write UpperNote.NOM");

    let mut core = common::core_with_app_plugins();
    let opened_vault = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
    assert_eq!(opened_vault.stats.entity_count, 1);

    // Cross-parent move a/Notes -> b/notes must detect existing b/Notes via canonical comparison.
    assert!(matches!(
        core.move_folder("a/Notes", "b/notes"),
        Err(CoreError::FolderAlreadyExists)
    ));

    // Uppercase .NOM file opens natively and reconciles as an entity consistently.
    let opened = core
        .open_vault_file("UpperNote.NOM", None)
        .expect("UpperNote.NOM must open natively");
    assert!(matches!(
        opened,
        OpenedVaultFile::NomEntity { ref detail, .. } if detail.file.entity.id == "4uPpErNo01" && detail.title == "UpperNote"
    ));

    fs::write(
        vault_dir.join("ExternalAdd.NOM"),
        "NOM 1.0.0\n\nrecord 5eXtAdD002 2026-12-06T12:00:00Z {\n}\n",
    )
    .expect("write ExternalAdd.NOM");
    let reconciled = core
        .reconcile_external_file_change("ExternalAdd.NOM", MutationSource::FileWatcher)
        .expect("reconcile ExternalAdd.NOM");
    assert!(matches!(
        reconciled,
        ExternalFileReconcileOutcome::EntityCreated { ref entity_id, .. } if entity_id == "5eXtAdD002"
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[cfg(unix)]
#[test]
fn symlink_parent_checks_precede_target_metadata_probes_without_existence_oracle() {
    use std::os::unix::fs::symlink;

    let workspace = common::unique_temp_vault("symlink-parent-oracle");
    let vault_dir = workspace.join("vault");
    let outside_dir = workspace.join("outside");
    fs::create_dir_all(&vault_dir).expect("vault dir");
    fs::create_dir_all(outside_dir.join("existing_subdir")).expect("outside subdir");
    fs::write(outside_dir.join("existing_file.txt"), "secret").expect("outside file");
    fs::write(vault_dir.join("inside.txt"), "local").expect("inside file");
    symlink(&outside_dir, vault_dir.join("escape_dir")).expect("symlink parent");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    // Must return InvalidRelativeFolderPath / InvalidRelativeVaultPath, NEVER TargetPathExists!
    assert!(matches!(
        core.create_folder("escape_dir/existing_subdir"),
        Err(CoreError::InvalidRelativeFolderPath)
    ));
    assert!(matches!(
        core.copy_vault_file("inside.txt", "escape_dir/existing_file.txt"),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.move_vault_file("inside.txt", "escape_dir/existing_file.txt", None),
        Err(CoreError::InvalidRelativeVaultPath)
    ));

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn create_binary_vault_file_enforces_base64_paths_permissions_and_non_overwrite() {
    let vault_dir = common::unique_temp_vault("create-binary-vault-file");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let png_base64 = "iVBORw0KGgo=";
    let created = core
        .create_binary_vault_file("assets/images/logo.png", png_base64)
        .expect("create binary PNG file");
    assert_eq!(created.relative_path, "assets/images/logo.png");
    assert_eq!(created.file_name, "logo.png");
    assert_eq!(created.mime_type, "image/png");
    assert_eq!(created.size_bytes, 8);
    assert!(!created.is_nom);
    assert_eq!(
        fs::read(vault_dir.join("assets").join("images").join("logo.png")).expect("read png"),
        b"\x89PNG\r\n\x1a\n"
    );

    assert!(matches!(
        core.create_binary_vault_file("assets/images/logo.png", png_base64),
        Err(CoreError::TargetPathExists)
    ));
    assert!(matches!(
        core.create_binary_vault_file("notes/bypass.nom", png_base64),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.create_binary_vault_file("notes/bypass.nom.", png_base64),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.create_binary_vault_file("assets/CON.png", png_base64),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.create_binary_vault_file("assets/ photo.png", png_base64),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.create_binary_vault_file("../escape.png", png_base64),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    assert!(matches!(
        core.create_binary_vault_file("assets/bad.png", "not-valid-base64!"),
        Err(CoreError::InvalidBinaryContent)
    ));

    // Padded Base64 two bytes over MAX_VAULT_BINARY_BYTES (`==` padding) must report exact decoded
    // length subtracting padding, not the padded 3-byte ceiling.
    let oversized_len = stratomicon_core::MAX_VAULT_BINARY_BYTES + 2;
    let oversized_bytes = vec![0xAAu8; oversized_len];
    let oversized_base64 = stratomicon_library::encode_base64(&oversized_bytes);
    assert!(
        oversized_base64.ends_with("=="),
        "MAX_VAULT_BINARY_BYTES + 2 must produce == padding"
    );
    assert!(matches!(
        CoreApi::decode_vault_binary_base64(&oversized_base64),
        Err(CoreError::BinaryFileTooLarge {
            length,
            max_length
        }) if length == oversized_len
            && max_length == stratomicon_core::MAX_VAULT_BINARY_BYTES
    ));

    // Epoch-guarded commit must reject writes after vault switch / reopen advances vault_epoch.
    let stale_epoch = core
        .preflight_binary_vault_file("assets/images/epoch.png")
        .expect("preflight valid binary path");
    core.close_vault();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("reopen vault advances vault_epoch");
    assert!(matches!(
        core.create_binary_vault_file_bytes_for_epoch(
            stale_epoch,
            "assets/images/epoch.png",
            b"\x89PNG\r\n\x1a\n"
        ),
        Err(CoreError::StaleVaultEpoch)
    ));

    let plugin_created = core
        .plugin_create_binary_vault_file("app-docs", "assets/images/pasted.webp", "UklGRg==")
        .expect("app-docs holds file:write");
    assert_eq!(plugin_created.mime_type, "image/webp");
    assert_eq!(plugin_created.size_bytes, 4);

    assert!(matches!(
        core.plugin_create_binary_vault_file("pdf", "assets/images/denied.png", png_base64),
        Err(CoreError::Plugin(PluginError::PermissionDenied { .. }))
    ));
    assert!(core
        .require_core_plugin_permission("app-docs", stratomicon_core::PluginPermission::FileWrite)
        .is_ok());
    assert!(matches!(
        core.require_core_plugin_permission("pdf", stratomicon_core::PluginPermission::FileWrite),
        Err(CoreError::Plugin(PluginError::PermissionDenied { .. }))
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}
