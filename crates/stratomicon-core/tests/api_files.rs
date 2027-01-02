// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! External integration tests verifying [`CoreApi`] file dispatch, file-handling preferences,
//! safe vault file/folder moves and renames, and plugin-scoped file/sync permissions.

#![forbid(unsafe_code)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use stratomicon_core::{
    ConflictResolutionPolicy, CoreApi, CoreError, CoreEvent, ExternalFileReconcileOutcome,
    FileDispatchResult, FileHandlerPreferenceEntry, MutationSource, OpenedVaultFile, PluginError,
    Revision, RuntimeMode, SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions,
    SyncStrategy, LOCAL_SETTINGS_FILE_NAME, MAX_VAULT_BINARY_BYTES,
};

use crate::common;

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
    for denied_plugin in ["app-graph", "app-log"] {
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
    let settings_file = vault_dir
        .join(".stratomicon")
        .join(LOCAL_SETTINGS_FILE_NAME);
    let core_plugins = common::repo_core_plugins_dir();
    let mock_external_src = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("examples")
        .join("mock-external");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_settings_path(&settings_file)
        .map_err(|error| format!("settings path: {error}"))?;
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
    settings_file: &Path,
    core_plugins_dir: &Path,
    vault_dir: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded.configure_settings_path(settings_file)?;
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

    let _ = reloaded.set_plugin_enabled("app-pdf", false)?;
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
            && sync_rules.plugin_id.as_deref() == Some("app-pdf")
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
    assert_eq!(pdf_auto.effective_handler, "plugin:app-pdf");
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
        } if plugin_id == "app-pdf"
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
            "app-pdf",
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
    let settings_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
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
    core.configure_settings_path(&settings_file)
        .expect("settings.json must initialize");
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
    assert_eq!(pdf_entry.default_plugin_id.as_deref(), Some("app-pdf"));
    assert_eq!(pdf_entry.effective_handler, "plugin:app-pdf");
    assert_eq!(pdf_entry.available_plugins.len(), 1);
    assert_eq!(pdf_entry.available_plugins[0].handler_id, "plugin:app-pdf");

    verify_binary_folder_and_extension_metadata(&core).expect("verify binary metadata");

    // Override .pdf -> external, none, and auto transitions.
    verify_pdf_override_transitions(&mut core).expect("verify pdf overrides");
    assert!(observed_events
        .lock()
        .expect("events")
        .iter()
        .any(|event| matches!(
            event,
            CoreEvent::SettingsChanged {
                bucket: SettingsBucket::Device,
                scope,
                keys,
            } if scope == &SettingsScope::Global("file-handling".to_owned())
                && keys.iter().any(|key| key == "pdf")
        )));

    // Persist .zip -> external and verify reload from settings.json.
    let _ = core
        .set_file_handler(".zip", "external")
        .expect("setting .zip to external must succeed");
    verify_file_handling_reload_and_plugin_disable(&settings_file, &core_plugins_dir, &vault_dir)
        .expect("verify file handling reload");

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn file_handling_rejects_nom_unknown_extensions_and_invalid_handlers_and_preserves_nom_routing() {
    let workspace = common::unique_temp_vault("file-handling-guards");
    let settings_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(&vault_dir).expect("vault dir");
    fs::write(vault_dir.join("mystery.unknownext"), b"\0MYSTERY").expect("write unknown");

    let mut core = common::core_with_app_plugins();
    core.configure_settings_path(&settings_file)
        .expect("settings.json init");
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

    // Even if settings.json is hand-edited with file-handling overrides for nom or unknownext,
    // open_vault_file must still open .nom natively and ignore unknown extensions.
    let scope = SettingsScope::global("file-handling").expect("file-handling scope");
    let _ = core
        .settings_set(
            &scope,
            "nom",
            SettingsValue::String("external".into()),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("hand-edited nom option");
    let _ = core
        .settings_set(
            &scope,
            "unknownext",
            SettingsValue::String("external".into()),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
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

    for denied_plugin in ["app-graph", "app-log"] {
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
        .plugin_read_vault_file_base64("app-pdf", "notes.txt")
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
        .expect("app-docs with file:write must save raw text");
    assert!(matches!(
        core.plugin_save_raw_text_file("app-graph", "notes.txt", "blocked", &saved_notes.revision),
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
    assert!(core
        .plugin_save_raw_text_file(
            "app-pdf",
            "notes.txt",
            "updated by app-pdf",
            &saved_notes.revision
        )
        .is_ok());

    assert!(core
        .plugin_get_sync_rules_for("app-pdf", "notes.txt")
        .is_ok());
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
        core.plugin_create_binary_vault_file("app-graph", "assets/images/denied.png", png_base64),
        Err(CoreError::Plugin(PluginError::PermissionDenied { .. }))
    ));
    assert!(core
        .require_core_plugin_permission("app-docs", stratomicon_core::PluginPermission::FileWrite)
        .is_ok());
    assert!(core
        .require_core_plugin_permission("app-pdf", stratomicon_core::PluginPermission::FileWrite)
        .is_ok());
    assert!(matches!(
        core.require_core_plugin_permission(
            "app-graph",
            stratomicon_core::PluginPermission::FileWrite
        ),
        Err(CoreError::Plugin(PluginError::PermissionDenied { .. }))
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn vault_file_mutations_with_expected_revision_reject_oversized_sparse_files_in_o1() {
    let vault_dir = common::unique_temp_vault("oversized-sparse-occ-dos");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let oversized_binary = vault_dir.join("oversized.bin");
    let binary_file = fs::File::create(&oversized_binary).expect("create sparse binary");
    binary_file
        .set_len((stratomicon_core::MAX_VAULT_BINARY_BYTES as u64) * 2)
        .expect("set sparse binary length");
    drop(binary_file);

    let oversized_text = vault_dir.join("oversized.txt");
    let text_file = fs::File::create(&oversized_text).expect("create sparse text");
    text_file
        .set_len(4 * 1024 * 1024)
        .expect("set sparse text length");
    drop(text_file);

    let dummy_revision = Revision::from_bytes(b"dummy");
    assert!(matches!(
        core.delete_vault_file("oversized.bin", Some(dummy_revision.as_str())),
        Err(CoreError::BinaryFileTooLarge { .. })
    ));
    assert!(matches!(
        core.move_vault_file("oversized.bin", "moved.bin", Some(dummy_revision.as_str())),
        Err(CoreError::BinaryFileTooLarge { .. })
    ));
    assert!(matches!(
        core.save_raw_text_file(
            "oversized.txt",
            "short replacement",
            dummy_revision.as_str()
        ),
        Err(CoreError::RawTextFileTooLarge { .. })
    ));
    // Deleting without expected_revision still skips hashing and succeeds cleanly.
    let _ = core
        .delete_vault_file("oversized.bin", None)
        .expect("unchecked delete of oversized file must still succeed");

    let _ = fs::remove_dir_all(&vault_dir);
}

#[cfg(unix)]
#[test]
fn resolved_vault_file_handle_rejects_swapped_symlinked_parent_directory_across_all_off_lock_ops() {
    use std::os::unix::fs::symlink;

    let workspace = common::unique_temp_vault("handle-parent-symlink-escape");
    let vault_dir = workspace.join("vault");
    let outside_dir = workspace.join("outside");
    fs::create_dir_all(vault_dir.join("sub")).expect("create vault/sub");
    fs::create_dir_all(&outside_dir).expect("create outside dir");
    fs::write(vault_dir.join("sub").join("data.bin"), b"IN_VAULT").expect("write vault file");
    fs::write(outside_dir.join("data.bin"), b"OUTSIDE_SECRET").expect("write outside secret");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");

    let handle = core
        .resolve_vault_file_handle("sub/data.bin")
        .expect("resolve initial contained handle");

    // Replace `<vault>/sub` with a symlink pointing outside the vault before off-lock operations.
    fs::remove_dir_all(vault_dir.join("sub")).expect("remove vault/sub");
    symlink(&outside_dir, vault_dir.join("sub")).expect("symlink sub -> outside");

    let read_bytes = handle.read_bounded_bytes();
    assert!(
        read_bytes.is_err(),
        "read_bounded_bytes must reject symlinked parent escaping vault, got {read_bytes:?}"
    );
    let read_b64 = handle.read_base64();
    assert!(
        read_b64.is_err(),
        "read_base64 must reject symlinked parent escaping vault, got {read_b64:?}"
    );
    let read_rng = handle.read_range(0, 64);
    assert!(
        read_rng.is_err(),
        "read_range must reject symlinked parent escaping vault, got {read_rng:?}"
    );
    let computed_rev = handle.compute_bounded_revision();
    assert!(
        computed_rev.is_err(),
        "compute_bounded_revision must reject symlinked parent escaping vault, got {computed_rev:?}"
    );
    let etag = handle.stat_etag();
    assert!(
        etag.is_err(),
        "stat_etag must reject symlinked parent escaping vault, got {etag:?}"
    );
    let conditional_full = handle.read_conditional(None, None);
    assert!(
        conditional_full.is_err(),
        "read_conditional(full) must reject symlinked parent escaping vault, got {conditional_full:?}"
    );
    let conditional_range = handle.read_conditional(None, Some("bytes=0-3"));
    assert!(
        conditional_range.is_err(),
        "read_conditional(range) must reject symlinked parent escaping vault, got {conditional_range:?}"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn resolved_vault_file_handle_read_range_enforces_max_vault_binary_bytes_cap() {
    let vault_dir = common::unique_temp_vault("handle-read-range-cap");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::write(vault_dir.join("sample.bin"), b"0123456789").expect("write sample.bin");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let handle = core
        .resolve_vault_file_handle("sample.bin")
        .expect("resolve handle");

    let capped = handle.read_range(0, MAX_VAULT_BINARY_BYTES + 1);
    assert!(
        matches!(
            capped,
            Err(CoreError::BinaryFileTooLarge {
                length,
                max_length: MAX_VAULT_BINARY_BYTES
            }) if length == MAX_VAULT_BINARY_BYTES + 1
        ),
        "read_range must reject requests exceeding MAX_VAULT_BINARY_BYTES, got {capped:?}"
    );
    assert_eq!(
        handle.read_range(2, 4).expect("valid bounded range"),
        b"2345"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn open_vault_file_falls_back_to_binary_unsupported_for_non_utf8_or_nul_after_8kib() {
    let vault_dir = common::unique_temp_vault("raw-text-post-sniff-binary");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    // Case A: 8 KiB ASCII prefix followed by invalid UTF-8 bytes.
    let mut invalid_utf8 = vec![b'a'; 8_192];
    invalid_utf8.extend_from_slice(&[0xFF, 0xFE, 0xFD]);
    fs::write(vault_dir.join("latin1.txt"), &invalid_utf8).expect("write latin1.txt");

    let opened_invalid = core.open_vault_file("latin1.txt", None);
    assert!(
        matches!(
            opened_invalid,
            Ok(OpenedVaultFile::BinaryUnsupported { size_bytes, .. })
                if size_bytes == invalid_utf8.len() as u64
        ),
        "non-UTF-8 file after 8 KiB sniff window must fall back to BinaryUnsupported, got {opened_invalid:?}"
    );

    // Case B: 8 KiB ASCII prefix followed by a NUL byte.
    let mut with_nul = vec![b'b'; 8_192];
    with_nul.push(0x00);
    with_nul.extend_from_slice(b"tail");
    fs::write(vault_dir.join("nul_tail.txt"), &with_nul).expect("write nul_tail.txt");

    let opened_nul = core.open_vault_file("nul_tail.txt", None);
    assert!(
        matches!(
            opened_nul,
            Ok(OpenedVaultFile::BinaryUnsupported { size_bytes, .. })
                if size_bytes == with_nul.len() as u64
        ),
        "file with NUL byte after 8 KiB sniff window must fall back to BinaryUnsupported, got {opened_nul:?}"
    );

    // Valid UTF-8 text larger than 8 KiB must still open as RawText with exact size_bytes.
    let valid_large = "x".repeat(9_000);
    fs::write(vault_dir.join("large_valid.txt"), &valid_large).expect("write valid text");
    let opened_valid = core
        .open_vault_file("large_valid.txt", None)
        .expect("valid >8KiB UTF-8 must open");
    assert!(
        matches!(
            opened_valid,
            OpenedVaultFile::RawText { ref content, size_bytes, .. }
                if content.len() == 9_000 && size_bytes == 9_000
        ),
        "expected RawText with exact size_bytes, got {opened_valid:?}"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn plugin_create_binary_vault_file_for_epoch_reports_stale_epoch_after_vault_close_for_external_plugin(
) {
    let (workspace, _vault_dir, mut core) =
        seed_move_permission_workspace("binary-epoch-race").expect("seed workspace");
    core.set_allow_external_plugins(true)
        .expect("allow external plugins");

    let expected_epoch = core
        .preflight_plugin_binary_vault_file("ext-writer", "img/pic.bin", false)
        .expect("preflight external plugin binary write");
    assert!(core.close_vault());

    let after_close = core.plugin_create_binary_vault_file_bytes_for_epoch(
        expected_epoch,
        "ext-writer",
        false,
        "img/pic.bin",
        b"payload",
    );
    assert!(
        matches!(after_close, Err(CoreError::StaleVaultEpoch)),
        "expected StaleVaultEpoch after vault close unloaded ext-writer, got {after_close:?}"
    );

    let second_vault = workspace.join("vault-b");
    fs::create_dir_all(&second_vault).expect("create vault-b");
    let _ = core
        .open_vault(second_vault.to_str().expect("utf8 vault-b"), false)
        .expect("open vault-b");
    let after_switch = core.plugin_create_binary_vault_file_bytes_for_epoch(
        expected_epoch,
        "ext-writer",
        false,
        "img/pic.bin",
        b"payload",
    );
    assert!(
        matches!(after_switch, Err(CoreError::StaleVaultEpoch)),
        "expected StaleVaultEpoch after vault switch unloaded ext-writer, got {after_switch:?}"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn copy_vault_file_rejects_oversized_binary_with_binary_file_too_large() {
    let vault_directory = common::unique_temp_vault("copy-oversized-binary");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_directory.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let oversized_length = MAX_VAULT_BINARY_BYTES + 1;
    let oversized_binary = vault_directory.join("oversized.bin");
    let binary_file = fs::File::create(&oversized_binary).expect("create sparse binary");
    binary_file
        .set_len(u64::try_from(oversized_length).expect("u64 length"))
        .expect("set sparse binary length");
    drop(binary_file);

    let result = core.copy_vault_file("oversized.bin", "copied.bin");
    assert!(
        matches!(
            result,
            Err(CoreError::BinaryFileTooLarge { length, max_length })
                if length == oversized_length && max_length == MAX_VAULT_BINARY_BYTES
        ),
        "copy_vault_file must report BinaryFileTooLarge for oversized binary, got {result:?}"
    );
    assert!(!vault_directory.join("copied.bin").exists());

    let _ = fs::remove_dir_all(&vault_directory);
}

#[cfg(windows)]
#[test]
fn case_mismatched_delete_rename_and_move_folder_keep_sqlite_index_consistent() {
    use stratomicon_core::{ArgumentToken, CreateEntityRequest, FieldNode, IndexHealthStatus};

    let vault_directory = common::unique_temp_vault("case-folder-ops");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_directory.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let doc_spec_field = || FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![ArgumentToken::BareWord("0.1.0".to_owned())],
        name: "doc_spec".to_owned(),
        span: None,
    };

    let first = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".to_owned(),
            fields: vec![doc_spec_field()],
            relative_path: Some("Notes/Alpha.nom".to_owned()),
            title: "Alpha".to_owned(),
        })
        .expect("create Notes/Alpha.nom");
    let first_id = first.file.entity.id;

    let moved = core
        .move_folder("notes", "Archive")
        .expect("move folder via lowercase alias");
    assert_eq!(moved.old_relative_path, "Notes");
    assert_eq!(moved.new_relative_path, "Archive");
    assert_eq!(moved.moved_entity_count, 1);
    assert_eq!(moved.index_status, IndexHealthStatus::Current);
    assert_eq!(
        core.get_entity(&first_id)
            .expect("lookup moved entity")
            .relative_path,
        "Archive/Alpha.nom"
    );

    let renamed = core
        .rename_folder("archive", "archive")
        .expect("case-only rename via lowercase alias");
    assert_eq!(renamed.old_relative_path, "Archive");
    assert_eq!(renamed.new_relative_path, "archive");
    assert_eq!(renamed.moved_entity_count, 1);
    assert_eq!(
        core.get_entity(&first_id)
            .expect("lookup renamed entity")
            .relative_path,
        "archive/Alpha.nom"
    );

    let second = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".to_owned(),
            fields: vec![doc_spec_field()],
            relative_path: Some("Projects/Beta.nom".to_owned()),
            title: "Beta".to_owned(),
        })
        .expect("create Projects/Beta.nom");
    let second_id = second.file.entity.id;

    let deleted = core
        .delete_folder("projects", true)
        .expect("delete folder via lowercase alias");
    assert_eq!(deleted.relative_path, "Projects");
    assert_eq!(deleted.deleted_entity_count, 1);
    assert_eq!(deleted.index_status, IndexHealthStatus::Current);
    assert!(matches!(
        core.get_entity(&second_id),
        Err(CoreError::EntityNotFound)
    ));

    let _ = fs::remove_dir_all(&vault_directory);
}

#[test]
fn copy_folder_recursively_clones_tree_with_fresh_entity_ids_and_enforces_safety_invariants() {
    use stratomicon_core::{
        ArgumentToken, CoreError, CreateEntityRequest, EntityFilter, FieldNode, IndexHealthStatus,
    };

    let vault_directory = common::unique_temp_vault("copy-folder-ops");
    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_directory.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let doc_spec_field = || FieldNode {
        argument_spans: Vec::new(),
        arguments: vec![ArgumentToken::BareWord("0.1.0".to_owned())],
        name: "doc_spec".to_owned(),
        span: None,
    };

    let alpha = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".to_owned(),
            fields: vec![doc_spec_field()],
            relative_path: Some("Projects/Alpha.nom".to_owned()),
            title: "Alpha".to_owned(),
        })
        .expect("create Projects/Alpha.nom");
    let beta = core
        .create_entity(&CreateEntityRequest {
            attributes: std::collections::BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".to_owned(),
            fields: vec![doc_spec_field()],
            relative_path: Some("Projects/Sub/Beta.nom".to_owned()),
            title: "Beta".to_owned(),
        })
        .expect("create Projects/Sub/Beta.nom");
    let _ = core
        .create_raw_text_file("Projects/Sub/notes.txt", "hello copy folder")
        .expect("create Projects/Sub/notes.txt");
    let _ = core
        .create_folder("Projects/EmptyDir")
        .expect("create Projects/EmptyDir");

    // Reject self-copy and descendant-copy.
    assert!(matches!(
        core.copy_folder("Projects", "Projects"),
        Err(CoreError::FolderAlreadyExists)
    ));
    assert!(matches!(
        core.copy_folder("Projects", "Projects/Nested"),
        Err(CoreError::FolderMoveIntoSelf)
    ));

    // Recursive folder copy creates subdirs, copies raw/binary files, and assigns fresh unique entity IDs.
    let copied = core
        .copy_folder("Projects", "Archive/Projects Copy")
        .expect("copy folder recursively");
    assert_eq!(copied.old_relative_path, "Projects");
    assert_eq!(copied.new_relative_path, "Archive/Projects Copy");
    assert_eq!(copied.copied_file_count, 3);
    assert_eq!(copied.copied_entity_count, 2);
    assert_eq!(copied.index_status, IndexHealthStatus::Current);
    assert!(copied.folders.contains(&"Archive/Projects Copy".to_owned()));
    assert!(copied
        .folders
        .contains(&"Archive/Projects Copy/Sub".to_owned()));
    assert!(copied
        .folders
        .contains(&"Archive/Projects Copy/EmptyDir".to_owned()));

    let entities = core
        .list_entities(&EntityFilter::default())
        .expect("list entities");
    assert_eq!(entities.len(), 4);
    let copied_alpha = entities
        .iter()
        .find(|entry| entry.relative_path == "Archive/Projects Copy/Alpha.nom")
        .expect("copied Alpha must be indexed");
    let copied_beta = entities
        .iter()
        .find(|entry| entry.relative_path == "Archive/Projects Copy/Sub/Beta.nom")
        .expect("copied Beta must be indexed");
    assert_ne!(copied_alpha.id, alpha.file.entity.id);
    assert_ne!(copied_beta.id, beta.file.entity.id);
    assert_ne!(copied_alpha.id, copied_beta.id);
    assert_eq!(
        fs::read_to_string(vault_directory.join("Archive/Projects Copy/Sub/notes.txt"))
            .expect("read copied notes.txt"),
        "hello copy folder"
    );

    // Reject collision with existing target folder or existing file.
    assert!(matches!(
        core.copy_folder("Projects", "Archive/Projects Copy"),
        Err(CoreError::FolderAlreadyExists)
    ));
    assert!(matches!(
        core.copy_folder("Projects", "Archive/Projects Copy/Sub/notes.txt"),
        Err(CoreError::TargetPathIsFile)
    ));

    // Plugin copy_folder enforces file:write permission.
    assert!(core
        .plugin_copy_folder("app-docs", "Projects", "Backups/Projects")
        .is_ok());
    assert!(matches!(
        core.plugin_copy_folder("app-graph", "Projects", "Backups/Projects2"),
        Err(CoreError::Plugin(_))
    ));

    let _ = fs::remove_dir_all(&vault_directory);
}

#[test]
fn probe_vault_media_inspects_video_image_and_enforces_containment_exclusions_and_permissions() {
    let (vault_dir, mut core) =
        setup_plugin_permissions_vault("probe-vault-media").expect("setup vault");

    // 1. Minimal valid PNG (64x32 RGBA, 8-bit) inside vault.
    let mut png_bytes = vec![
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, b'I', b'H', b'D', b'R',
    ];
    png_bytes.extend_from_slice(&64_u32.to_be_bytes());
    png_bytes.extend_from_slice(&32_u32.to_be_bytes());
    png_bytes.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
    fs::create_dir_all(vault_dir.join("media")).expect("create media dir");
    fs::write(vault_dir.join("media/sample.png"), &png_bytes).expect("write sample.png");

    // 2. WAV with unsupported format tag 0x0055 (MP3-in-WAV) flagged cleanly.
    let mut wav_bytes = Vec::new();
    wav_bytes.extend_from_slice(b"RIFF");
    wav_bytes.extend_from_slice(&36_u32.to_le_bytes());
    wav_bytes.extend_from_slice(b"WAVE");
    wav_bytes.extend_from_slice(b"fmt ");
    wav_bytes.extend_from_slice(&16_u32.to_le_bytes());
    wav_bytes.extend_from_slice(&0x0055_u16.to_le_bytes());
    wav_bytes.extend_from_slice(&2_u16.to_le_bytes());
    wav_bytes.extend_from_slice(&44_100_u32.to_le_bytes());
    wav_bytes.extend_from_slice(&16_000_u32.to_le_bytes());
    wav_bytes.extend_from_slice(&4_u16.to_le_bytes());
    wav_bytes.extend_from_slice(&16_u16.to_le_bytes());
    wav_bytes.extend_from_slice(b"data");
    wav_bytes.extend_from_slice(&0_u32.to_le_bytes());
    fs::write(vault_dir.join("media/exotic.wav"), &wav_bytes).expect("write exotic.wav");

    let png_report = core
        .probe_vault_media("media/sample.png")
        .expect("probe PNG");
    assert_eq!(png_report.container, "png");
    assert_eq!(png_report.media_kind.as_str(), "image");
    let image = png_report.image.expect("PNG image info");
    assert_eq!(image.width, Some(64));
    assert_eq!(image.height, Some(32));
    assert_eq!(image.has_alpha, Some(true));
    assert_eq!(png_report.issues, Vec::<String>::new());

    let wav_report = core
        .probe_vault_media("media/exotic.wav")
        .expect("probe WAV");
    assert_eq!(wav_report.container, "wav");
    assert_eq!(wav_report.media_kind.as_str(), "audio");
    assert!(wav_report
        .issues
        .iter()
        .any(|code| code == "unsupported_wav_format_tag"));

    // 3. Plugin permission check: app-media has file:read; app-log lacks file:read.
    let plugin_png = core
        .plugin_probe_vault_media("app-media", "media/sample.png")
        .expect("app-media with file:read can probe");
    assert_eq!(plugin_png.container, "png");
    assert!(matches!(
        core.plugin_probe_vault_media("app-log", "media/sample.png"),
        Err(CoreError::Plugin(_))
    ));

    // 4. Reject path traversal and excluded paths.
    assert!(matches!(
        core.probe_vault_media("../outside.mp4"),
        Err(CoreError::InvalidRelativeVaultPath)
    ));
    let _ = core
        .settings_set(
            &stratomicon_core::SettingsScope::Global("core".to_owned()),
            "excluded_paths",
            stratomicon_core::SettingsValue::StringList(vec!["media/".to_owned()]),
            stratomicon_core::SettingsWriteOptions::new(
                stratomicon_core::SettingsBucket::VaultLocal,
            ),
        )
        .expect("set excluded_paths");
    assert!(matches!(
        core.probe_vault_media("media/sample.png"),
        Err(CoreError::PathExcluded)
    ));

    // 5. Diagnostic logging spies: verify Trace timing, Warn on security/mismatch issues, and zero filename leaks.
    let _ = core
        .settings_set(
            &stratomicon_core::SettingsScope::Global("core".to_owned()),
            "excluded_paths",
            stratomicon_core::SettingsValue::StringList(Vec::new()),
            stratomicon_core::SettingsWriteOptions::new(
                stratomicon_core::SettingsBucket::VaultLocal,
            ),
        )
        .expect("clear excluded_paths");
    fs::write(vault_dir.join("media/secret-renamed-clip.rm"), &png_bytes)
        .expect("write mismatched rm");
    fs::write(
        vault_dir.join("media/secret-xxe.svg"),
        b"<!DOCTYPE svg [ <!ENTITY x SYSTEM \"file:///etc/passwd\"> ]><svg width=\"10\" height=\"10\"></svg>",
    )
    .expect("write xxe svg");

    let _ = core
        .settings_set(
            &stratomicon_core::SettingsScope::Global("logging".to_owned()),
            "enabled",
            stratomicon_core::SettingsValue::Bool(true),
            stratomicon_core::SettingsWriteOptions::new(stratomicon_core::SettingsBucket::Device),
        )
        .expect("enable logging");
    let _ = core
        .settings_set(
            &stratomicon_core::SettingsScope::Global("logging".to_owned()),
            "level",
            stratomicon_core::SettingsValue::String("trace".to_owned()),
            stratomicon_core::SettingsWriteOptions::new(stratomicon_core::SettingsBucket::Device),
        )
        .expect("set trace level");

    let mismatch_report = core
        .probe_vault_media("media/secret-renamed-clip.rm")
        .expect("probe mismatched rm");
    assert!(mismatch_report.extension_mismatch);
    let xxe_report = core
        .probe_vault_media("media/secret-xxe.svg")
        .expect("probe xxe svg");
    assert!(xxe_report
        .issues
        .iter()
        .any(|issue| issue == "forbidden_xml_construct"));

    let tail = core.get_log_snapshot();
    assert!(
        tail.lines
            .iter()
            .any(|line| line.text.contains("media.probe ") && line.text.contains("duration_ms=")),
        "expected Trace media.probe timing log line"
    );
    assert!(
        tail.lines
            .iter()
            .any(|line| line.text.contains("media.probe_issue")
                && line.text.contains("extension_mismatch=true")),
        "expected Warn media.probe_issue for renamed extension mismatch"
    );
    assert!(
        tail.lines
            .iter()
            .any(|line| line.text.contains("media.probe_issue")
                && line.text.contains("forbidden_xml_construct")),
        "expected Warn media.probe_issue for SVG DOCTYPE/ENTITY"
    );
    for line in &tail.lines {
        assert!(
            !line.text.contains("secret-renamed-clip") && !line.text.contains("secret-xxe"),
            "media probe logs must never leak raw filenames: {}",
            line.text
        );
    }

    let _ = fs::remove_dir_all(&vault_dir);
}
