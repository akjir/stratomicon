// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! External integration tests verifying [`CoreApi`] unified settings persistence, plugin settings
//! permission and scope isolation, WASM SHA-256 pinning, and diagnostic logging gates.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use stratomicon_core::{
    CoreApi, CoreError, CoreEvent, CorePluginWhitelist, CreateEntityRequest, EventReplay,
    HistoryDocumentTarget, LogLevel, LogSubsystem, MutationSource, NomUtcTimestamp, PluginError,
    PluginLogBatchEntry, PluginStatus, PutCondition, RuntimeMode, SettingsBucket, SettingsReadView,
    SettingsScope, SettingsValue, SettingsWriteOptions, SimulatedClock, SimulatedRemote,
    SyncRemote, TestWebDavConnectionRequest, LOCAL_SETTINGS_FILE_NAME, MAX_LOG_FIELD_VALUE_BYTES,
    VAULT_SHARED_SETTINGS_FILE_NAME, WORKSPACE_STATE_FILE_NAME,
};

use crate::common;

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

fn seed_synthetic_logging_plugins(
    core_dir: &Path,
    temp_vault: &Path,
) -> Result<String, Box<dyn std::error::Error>> {
    let app_log_dir = core_dir.join("app-log");
    fs::create_dir_all(app_log_dir.join("ui"))?;
    fs::write(
        app_log_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 5aPpLoGs01 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id app-log\n",
            "    name \"Diagnostic logs\"\n",
            "    version 0.1.0\n",
            "    origin core\n",
            "    permissions log:manage log:read settings:read\n",
            "    ui ui-main 2026-12-06T00:00:00Z {\n",
            "        entry \"ui/app-log.js\"\n",
            "    }\n",
            "    ui_slot slot-viewer 2026-12-24T00:00:00Z {\n",
            "        id log-viewer\n",
            "        region window\n",
            "        title \"Logs\"\n",
            "        icon logs\n",
            "        window_mode single\n",
            "        placement bottom\n",
            "    }\n",
            "}\n",
        ),
    )?;
    fs::write(
        app_log_dir.join("ui").join("app-log.js"),
        "export function activate() {}\n",
    )?;
    let app_log_hash = stratomicon_plugin::compute_directory_package_sha256(&app_log_dir)?;

    let external_dir = temp_vault
        .join(".stratomicon")
        .join("plugins")
        .join("ext-notes");
    fs::create_dir_all(&external_dir)?;
    fs::write(
        external_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 5eXtNoTe01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-notes\n    name \"External notes\"\n    version 0.1.0\n    origin external\n}\n",
    )?;
    Ok(app_log_hash)
}

fn setup_plugin_permissions_vault(label: &str) -> Result<(PathBuf, CoreApi), String> {
    let vault_dir = common::unique_temp_vault(label);
    let settings_file = vault_dir.join(LOCAL_SETTINGS_FILE_NAME);
    let core_plugins = common::repo_core_plugins_dir();
    let mock_external_source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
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
    copy_directory_tree(&mock_external_source, &vault_external_dir)
        .map_err(|error| format!("copy mock-external: {error}"))?;
    core.set_allow_external_plugins(true)
        .map_err(|error| format!("allow external plugins: {error}"))?;
    Ok((vault_dir, core))
}

#[test]
fn core_api_persists_settings_and_enforces_plugin_settings_permissions_and_scope_isolation() {
    let temp_vault = common::unique_temp_vault("settings-plugins");
    let settings_file = temp_vault
        .join(".stratomicon")
        .join(LOCAL_SETTINGS_FILE_NAME);

    let external_no_settings = temp_vault
        .join(".stratomicon")
        .join("plugins")
        .join("silent-plugin");
    fs::create_dir_all(&external_no_settings).expect("external plugin dir must create");
    fs::write(
        external_no_settings.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 2sIlEnTp01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id silent-plugin\n    name \"Silent\"\n    version 0.1.0\n    origin external\n}\n",
    )
    .expect("manifest must write");

    let mut core = common::core_with_app_plugins();
    let initial = core
        .configure_settings_path(&settings_file)
        .expect("settings.json must initialize on disk");
    assert!(settings_file.is_file());
    assert_eq!(
        initial.effective.get_global_bool("server", "auto_start"),
        Some(false)
    );

    let _ = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), true)
        .expect("vault must open");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allowing external plugins must succeed");

    let server_scope = SettingsScope::global("server").expect("server scope");
    let global_scope = SettingsScope::global("global").expect("global scope");
    let editor_scope = SettingsScope::global("editor").expect("editor scope");
    let pdf_scope = SettingsScope::plugin("app-pdf").expect("app-pdf scope");
    let other_plugin_scope = SettingsScope::plugin("silent-plugin").expect("other plugin scope");
    let device_options = SettingsWriteOptions::new(SettingsBucket::Device);

    let updated = core
        .settings_set(
            &server_scope,
            "auto_start",
            SettingsValue::Bool(true),
            device_options,
        )
        .expect("host settings update must succeed");
    assert_eq!(updated.bucket, SettingsBucket::Device);
    assert_eq!(
        updated.effective_entries.get("auto_start"),
        Some(&SettingsValue::Bool(true))
    );
    let raw_json = fs::read_to_string(&settings_file).expect("read settings.json");
    assert!(raw_json.contains("\"schemaVersion\": 1") && raw_json.contains("\"auto_start\": true"));

    // Core app-pdf holds settings:read and settings:write without global domains:
    // it can read public global/editor domains and read/write its own plugin scope only.
    let read_theme = core
        .plugin_settings_get(
            "app-pdf",
            &global_scope,
            Some("theme"),
            SettingsReadView::Effective,
        )
        .expect("app-pdf plugin with settings:read must read public global domain")
        .value;
    assert_eq!(read_theme, Some(SettingsValue::String("dark".to_owned())));
    let read_tab_width = core
        .plugin_settings_get(
            "app-pdf",
            &editor_scope,
            Some("tab_width"),
            SettingsReadView::Effective,
        )
        .expect("app-pdf plugin with settings:read must read public editor domain")
        .value;
    assert_eq!(read_tab_width, Some(SettingsValue::Int(4)));

    assert!(matches!(
        core.plugin_settings_get(
            "app-pdf",
            &server_scope,
            Some("auto_start"),
            SettingsReadView::Effective,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_get(
            "app-pdf",
            &other_plugin_scope,
            Some("flag"),
            SettingsReadView::Effective,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    let pdf_section = core
        .plugin_settings_set(
            "app-pdf",
            &pdf_scope,
            "default_zoom",
            SettingsValue::Int(150),
            device_options,
        )
        .expect("app-pdf plugin with settings:write must write its own scope");
    assert_eq!(
        pdf_section.effective_entries.get("default_zoom"),
        Some(&SettingsValue::Int(150))
    );

    // Plugin cannot write to undeclared global scopes or another plugin's scope.
    assert!(matches!(
        core.plugin_settings_set(
            "app-pdf",
            &server_scope,
            "auto_start",
            SettingsValue::Bool(false),
            device_options,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_set(
            "app-pdf",
            &other_plugin_scope,
            "hijack",
            SettingsValue::Bool(true),
            device_options,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    // Plugin without settings:read / settings:write is denied by capability policy.
    assert!(matches!(
        core.plugin_settings_get(
            "silent-plugin",
            &global_scope,
            Some("theme"),
            SettingsReadView::Effective,
        ),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "settings:read"
        }))
    ));
    assert!(matches!(
        core.plugin_settings_set(
            "silent-plugin",
            &other_plugin_scope,
            "flag",
            SettingsValue::Bool(true),
            device_options,
        ),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "settings:write"
        }))
    ));

    // Reloading settings.json into a fresh CoreApi reproduces exact persisted state.
    let mut reloaded_core = CoreApi::new(RuntimeMode::LocalVault);
    let reloaded = reloaded_core
        .configure_settings_path(&settings_file)
        .expect("reloading persisted settings.json must succeed");
    assert_eq!(
        reloaded.effective.get_global_bool("server", "auto_start"),
        Some(true)
    );
    assert_eq!(
        reloaded.effective.get(&pdf_scope, "default_zoom"),
        Some(&SettingsValue::Int(150))
    );

    let _ = fs::remove_dir_all(&temp_vault);
}

#[test]
fn external_plugin_settings_enforce_least_privilege_read_and_sha256_wasm_pinning() {
    let workspace = common::unique_temp_vault("settings-least-priv-sha256");
    let settings_file = workspace.join("app").join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("sample-ext");
    fs::create_dir_all(&plugin_dir).expect("external plugin dir");
    fs::write(
        plugin_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 3sAmPlEx01 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id sample-ext\n",
            "    name \"Sample external\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions settings:read settings:write wasm:execute\n",
            "    wasm wasm-main 2026-12-06T00:00:00Z {\n",
            "        path \"mod.wasm\"\n",
            "        mode required\n",
            "        commands ping\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("manifest");
    fs::write(plugin_dir.join("mod.wasm"), b"\0asm\x01\0\0\0").expect("initial wasm");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("settings init");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("vault open");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allow external");
    let approved = core
        .set_plugin_wasm_approval("sample-ext", true)
        .expect("approve wasm");
    assert!(approved.active && approved.wasm_approved);

    let plugins_scope = SettingsScope::global("plugins").expect("plugins");
    assert!(matches!(
        core.settings_snapshot()
            .effective
            .get(&plugins_scope, "policies"),
        Some(SettingsValue::Record(_))
    ));
    let saved_json = fs::read_to_string(&settings_file).expect("read settings.json");
    assert!(saved_json.contains("\"sample-ext\""));
    assert!(saved_json.contains("\"wasm_approved\": true"));
    assert!(saved_json.contains("\"wasm_sha256\": \""));

    let global_scope = SettingsScope::global("global").expect("global");
    let editor_scope = SettingsScope::global("editor").expect("editor");
    let server_scope = SettingsScope::global("server").expect("server");
    let vaults_scope = SettingsScope::global("vaults").expect("vaults");
    let own_scope = SettingsScope::plugin("sample-ext").expect("own");
    let other_plugin_scope = SettingsScope::plugin("other-ext").expect("other plugin");
    let device_options = SettingsWriteOptions::new(SettingsBucket::Device);
    let vault_local_options = SettingsWriteOptions::new(SettingsBucket::VaultLocal);
    let vault_shared_options = SettingsWriteOptions::new(SettingsBucket::VaultShared);

    assert!(core
        .plugin_settings_get(
            "sample-ext",
            &global_scope,
            Some("theme"),
            SettingsReadView::Effective,
        )
        .is_ok());
    assert!(core
        .plugin_settings_get(
            "sample-ext",
            &editor_scope,
            Some("tab_width"),
            SettingsReadView::Effective,
        )
        .is_ok());
    assert!(core
        .plugin_settings_set(
            "sample-ext",
            &own_scope,
            "mode",
            SettingsValue::String("compact".into()),
            device_options,
        )
        .is_ok());
    assert!(core
        .plugin_settings_set(
            "sample-ext",
            &own_scope,
            "local_mode",
            SettingsValue::String("wide".into()),
            vault_local_options,
        )
        .is_ok());
    assert!(core
        .plugin_settings_set(
            "sample-ext",
            &own_scope,
            "shared_mode",
            SettingsValue::String("grid".into()),
            vault_shared_options,
        )
        .is_ok());

    assert!(matches!(
        core.plugin_settings_get(
            "sample-ext",
            &server_scope,
            Some("bind_address"),
            SettingsReadView::Effective,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_get(
            "sample-ext",
            &vaults_scope,
            None,
            SettingsReadView::Effective
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_get(
            "sample-ext",
            &other_plugin_scope,
            None,
            SettingsReadView::Effective,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_set(
            "sample-ext",
            &global_scope,
            "theme",
            SettingsValue::String("light".into()),
            device_options,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_set(
            "sample-ext",
            &other_plugin_scope,
            "hijack",
            SettingsValue::Bool(true),
            device_options,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    fs::write(plugin_dir.join("mod.wasm"), b"\0asm\x01\0\0\0tampered").expect("tamper wasm");
    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded
        .configure_settings_path(&settings_file)
        .expect("reload settings");
    let _ = reloaded
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("reopen vault");
    let after_tamper = reloaded
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "sample-ext")
        .expect("sample-ext listed");
    assert!(!after_tamper.wasm_approved);
    assert_eq!(after_tamper.status, PluginStatus::PendingWasmApproval);

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn core_api_logging_respects_settings_plugin_attribution_and_core_read_clear_gates() {
    let temp_vault = common::unique_temp_vault("logging-plugins");
    let synthetic_core_dir = common::unique_temp_vault("logging-core-plugins");
    let settings_file = temp_vault
        .join(".stratomicon")
        .join(LOCAL_SETTINGS_FILE_NAME);
    let app_log_hash =
        seed_synthetic_logging_plugins(&synthetic_core_dir, &temp_vault).expect("seed plugins");
    let whitelist =
        CorePluginWhitelist::from_static_pairs(&[("app-log", &app_log_hash)]).expect("whitelist");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let settings_snapshot = core
        .configure_settings_path(&settings_file)
        .expect("settings.json must load");
    let logging_scope = SettingsScope::global("logging").expect("logging scope");
    let device_options = SettingsWriteOptions::new(SettingsBucket::Device);
    assert_eq!(
        settings_snapshot
            .effective
            .get_global_bool("logging", "enabled"),
        Some(false)
    );
    let report = core
        .configure_core_plugins_dir_verified(&synthetic_core_dir, &whitelist, &[])
        .expect("verified core load must succeed");
    assert_eq!(report.loaded_ids, vec!["app-log".to_owned()]);
    let _ = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), true)
        .expect("open vault");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allow external plugins");

    let _ = core
        .settings_set(
            &logging_scope,
            "enabled",
            SettingsValue::Bool(true),
            device_options,
        )
        .expect("enable logging");
    let _ = core
        .settings_set(
            &logging_scope,
            "level",
            SettingsValue::String("debug".to_owned()),
            device_options,
        )
        .expect("set debug level");

    let mut core_fields = BTreeMap::new();
    core_fields.insert("token".to_owned(), "secret-token-xyz".to_owned());
    assert!(core.log_event(
        LogLevel::Info,
        LogSubsystem::Transport,
        "ipc.test",
        &core_fields,
        Some("Bearer secret-token-xyz")
    ));
    assert!(core
        .plugin_log_event(
            "ext-notes",
            LogLevel::Warn,
            "sync.retry",
            &BTreeMap::new(),
            Some("retrying")
        )
        .expect("external plugin must emit own logs"));
    assert!(matches!(
        core.plugin_log_event("ghost", LogLevel::Info, "ping", &BTreeMap::new(), None),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.plugin_get_logs("ext-notes"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "log:read"
        }))
    ));
    assert!(matches!(
        core.plugin_clear_logs("ext-notes"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "log:manage"
        }))
    ));

    let snapshot = core
        .plugin_get_logs("app-log")
        .expect("verified core app-log must read diagnostic snapshot");
    assert!(snapshot.enabled);
    assert_eq!(snapshot.plugin_sources, vec!["ext-notes".to_owned()]);
    assert!(snapshot
        .lines
        .iter()
        .any(|line| line.text.contains("[PLUGIN:ext-notes] sync.retry")));
    assert!(snapshot
        .lines
        .iter()
        .all(|line| !line.text.contains("secret-token-xyz")));

    let cleared = core
        .plugin_clear_logs("app-log")
        .expect("verified core app-log must clear diagnostic logs");
    assert_eq!(cleared.total_entries, 0);
    let _ = fs::remove_dir_all(&temp_vault);
    let _ = fs::remove_dir_all(&synthetic_core_dir);
}

#[test]
fn core_api_verified_core_load_logs_unwhitelisted_rejections() {
    let temp_vault = common::unique_temp_vault("logging-whitelist");
    let settings_file = temp_vault
        .join(".stratomicon")
        .join(LOCAL_SETTINGS_FILE_NAME);
    let core_plugins_dir = common::repo_core_plugins_dir();
    let pdf_hash =
        stratomicon_plugin::compute_directory_package_sha256(&core_plugins_dir.join("app-pdf"))
            .expect("hash app-pdf");
    let whitelist =
        CorePluginWhitelist::from_static_pairs(&[("app-pdf", &pdf_hash)]).expect("list");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("settings.json must load");
    let _ = core
        .settings_set(
            &SettingsScope::global("logging").expect("scope"),
            "enabled",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("enable logging");
    let report = core
        .configure_core_plugins_dir_verified(&core_plugins_dir, &whitelist, &[])
        .expect("verified load must succeed");
    assert_eq!(report.loaded_ids, vec!["app-pdf".to_owned()]);
    assert_ne!(report.rejected, Vec::new());

    let snapshot = core.get_log_snapshot();
    assert!(snapshot
        .lines
        .iter()
        .any(|line| line.text.contains("plugins.core.rejected")));
    let _ = fs::remove_dir_all(&temp_vault);
}

#[test]
fn plugin_scoped_settings_apis_enforce_core_domain_ownership_and_zero_cross_access() {
    let (vault_dir, mut core) =
        setup_plugin_permissions_vault("plugin-scoped-settings").expect("setup vault");
    let editor_scope = SettingsScope::global("editor").expect("editor scope");
    let history_scope = SettingsScope::global("history").expect("history scope");
    let logging_scope = SettingsScope::global("logging").expect("logging scope");
    let sync_scope = SettingsScope::global("sync").expect("sync scope");
    let plugins_scope = SettingsScope::global("plugins").expect("plugins scope");
    let vaults_scope = SettingsScope::global("vaults").expect("vaults scope");
    let app_docs_scope = SettingsScope::plugin("app-docs").expect("app-docs scope");
    let app_pdf_scope = SettingsScope::plugin("app-pdf").expect("app-pdf scope");
    let device_options = SettingsWriteOptions::new(SettingsBucket::Device);
    let vault_local_options = SettingsWriteOptions::new(SettingsBucket::VaultLocal);
    let vault_shared_options = SettingsWriteOptions::new(SettingsBucket::VaultShared);

    let editor_section = core
        .plugin_settings_set(
            "app-docs",
            &editor_scope,
            "tab_width",
            SettingsValue::Int(2),
            vault_shared_options,
        )
        .expect("app-docs must update editor domain");
    assert_eq!(
        editor_section.effective_entries.get("tab_width"),
        Some(&SettingsValue::Int(2))
    );
    let history_section = core
        .plugin_settings_set(
            "app-docs",
            &history_scope,
            "max_age_days",
            SettingsValue::Int(14),
            vault_local_options,
        )
        .expect("app-docs must update history domain");
    assert_eq!(
        history_section.effective_entries.get("max_age_days"),
        Some(&SettingsValue::Int(14))
    );
    let docs_batch = core
        .plugin_settings_set_batch(
            "app-docs",
            &app_docs_scope,
            &[
                ("outline_open".to_owned(), Some(SettingsValue::Bool(true))),
                ("outline_depth".to_owned(), Some(SettingsValue::Int(3))),
            ],
            device_options,
        )
        .expect("app-docs must batch-write its own plugin scope");
    assert_eq!(
        docs_batch.bucket_entries.get("outline_open"),
        Some(&SettingsValue::Bool(true))
    );
    assert_eq!(
        docs_batch.bucket_entries.get("outline_depth"),
        Some(&SettingsValue::Int(3))
    );

    let sync_section = core
        .plugin_settings_set(
            "app-sync",
            &sync_scope,
            "tombstone_retention_days",
            SettingsValue::Int(45),
            vault_shared_options,
        )
        .expect("app-sync must update sync domain");
    assert_eq!(
        sync_section
            .effective_entries
            .get("tombstone_retention_days"),
        Some(&SettingsValue::Int(45))
    );

    assert!(matches!(
        core.plugin_settings_set(
            "app-docs",
            &logging_scope,
            "enabled",
            SettingsValue::Bool(true),
            device_options,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_set(
            "app-docs",
            &plugins_scope,
            "allow_external",
            SettingsValue::Bool(false),
            device_options,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_set(
            "app-docs",
            &vaults_scope,
            "active_id",
            SettingsValue::String("8pQr2mK4nV".to_owned()),
            device_options,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_get(
            "app-docs",
            &app_pdf_scope,
            None,
            SettingsReadView::Effective
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_set(
            "app-docs",
            &app_pdf_scope,
            "default_zoom",
            SettingsValue::Int(125),
            device_options,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    let logging_section = core
        .plugin_settings_set(
            "app-log",
            &logging_scope,
            "enabled",
            SettingsValue::Bool(true),
            device_options,
        )
        .expect("app-log must update logging domain");
    assert_eq!(
        logging_section.effective_entries.get("enabled"),
        Some(&SettingsValue::Bool(true))
    );
    assert!(
        core.get_log_snapshot().enabled,
        "logging domain update via app-log must immediately synchronize active logger"
    );
    assert!(matches!(
        core.plugin_settings_set(
            "app-log",
            &editor_scope,
            "tab_width",
            SettingsValue::Int(8),
            device_options,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_get(
            "app-log",
            &app_docs_scope,
            None,
            SettingsReadView::Effective
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    assert!(matches!(
        core.plugin_settings_set(
            "app-pdf",
            &editor_scope,
            "tab_width",
            SettingsValue::Int(8),
            device_options,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_set(
            "mock-external",
            &editor_scope,
            "tab_width",
            SettingsValue::Int(8),
            device_options,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_set(
            "mock-external",
            &logging_scope,
            "enabled",
            SettingsValue::Bool(false),
            device_options,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_get(
            "mock-external",
            &app_docs_scope,
            None,
            SettingsReadView::Effective,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn settings_document_exposes_active_options_directly_without_serialization() {
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    assert_eq!(
        core.settings_document()
            .get_global_str("global", "language"),
        Some("en")
    );
    assert_eq!(
        core.settings_document()
            .get_global_i64("editor", "tab_width"),
        Some(4)
    );

    let server_scope = SettingsScope::global("server").expect("server scope");
    let _ = core
        .settings_set(
            &server_scope,
            "allow_remote_vault_switch",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("set server option");
    assert_eq!(
        core.settings_document()
            .get_global_bool("server", "allow_remote_vault_switch"),
        Some(true)
    );
}

#[test]
fn core_api_log_event_lazy_skips_closure_when_filtered_and_redacts_when_enabled() {
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let log_updates = Arc::new(AtomicUsize::new(0));
    let log_updates_counter = Arc::clone(&log_updates);
    let _subscription = core
        .subscribe_events(Arc::new(move |envelope| {
            if matches!(envelope.event, CoreEvent::LogsUpdated { .. }) {
                log_updates_counter.fetch_add(1, Ordering::SeqCst);
            }
        }))
        .expect("subscribe to core events");

    let mut closure_calls = 0usize;
    let disabled_recorded = core.log_event_lazy(
        LogLevel::Info,
        LogSubsystem::Transport,
        "lazy.disabled",
        None,
        |fields| {
            closure_calls += 1;
            fields.insert("step".to_owned(), "disabled".to_owned());
        },
    );
    assert!(!disabled_recorded);
    assert_eq!(closure_calls, 0);
    assert_eq!(log_updates.load(Ordering::SeqCst), 0);

    let logging_scope = SettingsScope::global("logging").expect("logging scope");
    let device_options = SettingsWriteOptions::new(SettingsBucket::Device);
    let _ = core
        .settings_set(
            &logging_scope,
            "enabled",
            SettingsValue::Bool(true),
            device_options,
        )
        .expect("enable logging");
    let _ = core
        .settings_set(
            &logging_scope,
            "level",
            SettingsValue::String("info".to_owned()),
            device_options,
        )
        .expect("set info level");
    assert!(
        log_updates.load(Ordering::SeqCst) >= 1,
        "enabling logging and updating level must notify LogsUpdated listeners"
    );
    log_updates.store(0, Ordering::SeqCst);

    let filtered_debug = core.log_event_lazy(
        LogLevel::Debug,
        LogSubsystem::Transport,
        "lazy.debug",
        None,
        |fields| {
            closure_calls += 1;
            fields.insert("step".to_owned(), "debug".to_owned());
        },
    );
    assert!(!filtered_debug);
    assert_eq!(closure_calls, 0);
    assert_eq!(log_updates.load(Ordering::SeqCst), 0);

    core.register_log_secret("top-secret-token");
    let enabled_recorded = core.log_event_lazy(
        LogLevel::Info,
        LogSubsystem::Transport,
        "lazy.enabled",
        Some("Bearer top-secret-token"),
        |fields| {
            closure_calls += 1;
            fields.insert("authorization".to_owned(), "top-secret-token".to_owned());
            fields.insert("outcome".to_owned(), "ok".to_owned());
        },
    );
    assert!(enabled_recorded);
    assert_eq!(closure_calls, 1);
    assert_eq!(log_updates.load(Ordering::SeqCst), 1);

    let _ = core
        .settings_set(
            &logging_scope,
            "level",
            SettingsValue::String("error".to_owned()),
            device_options,
        )
        .expect("set error level");
    assert_eq!(log_updates.load(Ordering::SeqCst), 2);
    let crash_recorded = core.log_event_lazy(
        LogLevel::Crash,
        LogSubsystem::Core,
        "lazy.crash",
        Some("unrecoverable"),
        |fields| {
            closure_calls += 1;
            fields.insert("reason".to_owned(), "fault".to_owned());
        },
    );
    assert!(crash_recorded);
    assert_eq!(closure_calls, 2);
    assert_eq!(log_updates.load(Ordering::SeqCst), 3);

    let snapshot = core.get_log_snapshot();
    assert!(snapshot
        .lines
        .iter()
        .any(|line| line.text.contains("lazy.enabled") && line.text.contains("outcome=ok")));
    assert!(snapshot
        .lines
        .iter()
        .any(|line| line.text.contains("lazy.crash") && line.text.contains("reason=fault")));
    assert!(snapshot
        .lines
        .iter()
        .all(|line| !line.text.contains("top-secret-token")));
}

#[test]
fn external_plugin_logs_downgrade_crash_and_enforce_per_second_rate_cap() {
    let (vault_dir, mut core) =
        setup_plugin_permissions_vault("plugin-log-rate-cap").expect("setup vault");
    let logging_scope = SettingsScope::global("logging").expect("logging scope");
    let _ = core
        .settings_set(
            &logging_scope,
            "enabled",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("enable logging");

    assert!(core
        .plugin_log_event(
            "mock-external",
            LogLevel::Crash,
            "forged.crash",
            &BTreeMap::new(),
            Some("external plugin attempted crash")
        )
        .expect("external log call must succeed"));
    let after_crash = core.get_log_snapshot();
    assert!(
        after_crash.lines.iter().any(|line| {
            line.text.contains("[ERROR]")
                && line.text.contains("[PLUGIN:mock-external] forged.crash")
        }),
        "external plugin Crash log must be downgraded to [ERROR]"
    );
    assert!(
        after_crash
            .lines
            .iter()
            .all(|line| !line.text.contains("[CRASH]")),
        "external plugin must never forge a [CRASH] line"
    );

    let mut accepted: usize = 0;
    for index in 0..300_usize {
        if core
            .plugin_log_event(
                "mock-external",
                LogLevel::Info,
                "spam.burst",
                &BTreeMap::new(),
                Some(&format!("msg {index}")),
            )
            .expect("burst log call must not error")
        {
            accepted += 1;
        }
    }
    assert!(
        accepted <= 128,
        "per-plugin rate cap must throttle spam burst (accepted {accepted})"
    );

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn settings_validates_device_only_domains_handlers_context_menus_and_local_data_dir() {
    let temp_dir = common::unique_temp_vault("settings-domain-validation");
    let local_data_dir = temp_dir.join("local-data");
    let vault_dir = temp_dir.join("vault");
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    assert!(matches!(
        core.configure_local_data_dir(&local_data_dir.join("..")),
        Err(CoreError::InvalidVaultPathSegment)
    ));
    core.configure_local_data_dir(&local_data_dir)
        .expect("configure valid local data directory");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault using local data dir");
    assert!(
        local_data_dir.join("vaults").is_dir(),
        "configure_local_data_dir must store per-vault runtime state outside the vault"
    );
    assert!(
        !vault_dir
            .join(".stratomicon")
            .join(LOCAL_SETTINGS_FILE_NAME)
            .exists(),
        "vault internal directory must not receive device settings.json when local data dir is set"
    );
    assert!(
        !vault_dir
            .join(".stratomicon")
            .join("index.sqlite3")
            .exists(),
        "vault internal directory must not store index.sqlite3 when local data dir is set"
    );

    let device_options = SettingsWriteOptions::new(SettingsBucket::Device);
    let vault_local_options = SettingsWriteOptions::new(SettingsBucket::VaultLocal);
    let vault_shared_options = SettingsWriteOptions::new(SettingsBucket::VaultShared);

    // File handling: Device-only, supports numeric extensions such as 7z, rejects legacy underscore.
    let file_handling_scope = SettingsScope::global("file-handling").expect("file-handling");
    let _ = core
        .settings_set(
            &file_handling_scope,
            "7z",
            SettingsValue::String("external".to_owned()),
            device_options,
        )
        .expect("numeric extension 7z must be writable");
    assert_eq!(
        core.settings_document()
            .get_global_str("file-handling", "7z"),
        Some("external")
    );
    let _ = core
        .settings_remove(&file_handling_scope, "7z", device_options)
        .expect("removing file-handling handler 7z must succeed");
    assert_eq!(
        core.settings_document()
            .get_global_str("file-handling", "7z"),
        None
    );
    assert!(matches!(
        SettingsScope::global("file_handling"),
        Err(CoreError::ConfigInvalidScope)
    ));

    // Link handling: Device-only via set_link_handler and settings_get.
    let link_handling_scope = SettingsScope::global("link-handling").expect("link-handling");
    let _ = core
        .set_link_handler("url", "external")
        .expect("set url link handler");
    assert_eq!(
        core.settings_get(
            &link_handling_scope,
            Some("url"),
            SettingsReadView::Effective
        )
        .expect("read url link handler")
        .value,
        Some(SettingsValue::String("external".to_owned()))
    );
    let _ = core
        .set_link_handler("url", "auto")
        .expect("clear url link handler");
    assert_eq!(
        core.settings_get(
            &link_handling_scope,
            Some("url"),
            SettingsReadView::Effective
        )
        .expect("read cleared url link handler")
        .value,
        None
    );

    // Server validation and Device-only domain enforcement across all seven locked domains.
    let server_scope = SettingsScope::global("server").expect("server");
    assert!(matches!(
        core.settings_set(
            &server_scope,
            "bind_address",
            SettingsValue::String("127.0.0.1:0".to_owned()),
            device_options,
        ),
        Err(CoreError::ConfigInvalidValue { .. })
    ));

    let logging_scope = SettingsScope::global("logging").expect("logging");
    let thumbnails_scope = SettingsScope::global("thumbnails").expect("thumbnails");
    let context_menus_scope = SettingsScope::global("context-menus").expect("context-menus");
    let vaults_scope = SettingsScope::global("vaults").expect("vaults");

    for (scope, key, value) in [
        (&server_scope, "auto_start", SettingsValue::Bool(true)),
        (&logging_scope, "enabled", SettingsValue::Bool(true)),
        (
            &file_handling_scope,
            "pdf",
            SettingsValue::String("external".to_owned()),
        ),
        (
            &link_handling_scope,
            "url",
            SettingsValue::String("external".to_owned()),
        ),
        (&thumbnails_scope, "max_cache_mb", SettingsValue::Int(64)),
        (&context_menus_scope, "version", SettingsValue::Int(1)),
        (
            &vaults_scope,
            "active_id",
            SettingsValue::String("8pQr2mK4nV".to_owned()),
        ),
    ] {
        for forbidden_options in [vault_local_options, vault_shared_options] {
            assert!(
                matches!(
                    core.settings_set(scope, key, value.clone(), forbidden_options),
                    Err(CoreError::ConfigScopeForbidden)
                ),
                "domain {} must reject non-Device bucket {:?}",
                scope.name(),
                forbidden_options.bucket
            );
        }
    }

    // global:context-menus persists via settings_set/settings_get and clears via settings_reset_scope.
    assert!(matches!(
        core.settings_set(
            &context_menus_scope,
            "version",
            SettingsValue::Int(99),
            device_options,
        ),
        Err(CoreError::ContextMenusInvalidPayload)
    ));
    let mut slice_node = BTreeMap::new();
    slice_node.insert("id".to_owned(), SettingsValue::String("item-1".to_owned()));
    slice_node.insert(
        "kind".to_owned(),
        SettingsValue::String("action".to_owned()),
    );
    slice_node.insert(
        "actionId".to_owned(),
        SettingsValue::String("app-docs:new-note".to_owned()),
    );
    slice_node.insert(
        "label".to_owned(),
        SettingsValue::String("New note".to_owned()),
    );
    let mut editor_profile = BTreeMap::new();
    editor_profile.insert(
        "items".to_owned(),
        SettingsValue::Array(vec![SettingsValue::Record(slice_node)]),
    );
    let mut profiles = BTreeMap::new();
    profiles.insert("editor".to_owned(), SettingsValue::Record(editor_profile));
    let expected_profiles = SettingsValue::Record(profiles);

    let _ = core
        .settings_set(
            &context_menus_scope,
            "version",
            SettingsValue::Int(1),
            device_options,
        )
        .expect("set context-menus version");
    let _ = core
        .settings_set(
            &context_menus_scope,
            "profiles",
            expected_profiles.clone(),
            device_options,
        )
        .expect("set context-menus profiles");
    assert_eq!(
        core.settings_get(
            &context_menus_scope,
            Some("profiles"),
            SettingsReadView::Effective,
        )
        .expect("get context-menus profiles")
        .value,
        Some(expected_profiles)
    );
    let after_reset = core
        .settings_reset_scope(&context_menus_scope, device_options)
        .expect("reset context-menus scope");
    assert!(after_reset.bucket_entries.is_empty());
    assert_eq!(
        core.settings_get(
            &context_menus_scope,
            Some("profiles"),
            SettingsReadView::Effective,
        )
        .expect("get reset context-menus profiles")
        .value,
        None
    );

    let _ = fs::remove_dir_all(&temp_dir);
}

#[test]
fn plugin_log_deltas_batches_retained_files_and_core_permissions_work_end_to_end() {
    let (vault_dir, mut core) =
        setup_plugin_permissions_vault("plugin-log-v010").expect("setup vault");
    let logs_dir = vault_dir.join("custom-logs");
    core.configure_log_directory(&logs_dir);

    let logging_scope = SettingsScope::global("logging").expect("logging scope");
    let device_options = SettingsWriteOptions::new(SettingsBucket::Device);
    let _ = core
        .plugin_settings_set(
            "app-log",
            &logging_scope,
            "enabled",
            SettingsValue::Bool(true),
            device_options,
        )
        .expect("app-log enables logging");
    let _ = core
        .plugin_settings_set(
            "app-log",
            &logging_scope,
            "level",
            SettingsValue::String("debug".to_owned()),
            device_options,
        )
        .expect("app-log sets debug level");

    let initial = core
        .plugin_get_logs("app-log")
        .expect("app-log reads snapshot");
    assert!(initial.enabled);
    assert!(initial.latest_seq >= 1);

    let batch = vec![
        PluginLogBatchEntry {
            event: "batch.first".to_owned(),
            fields: BTreeMap::from([("step".to_owned(), "1".to_owned())]),
            level: LogLevel::Info,
            message: Some("first batch line".to_owned()),
        },
        PluginLogBatchEntry {
            event: "batch.crash_attempt".to_owned(),
            fields: BTreeMap::new(),
            level: LogLevel::Crash,
            message: Some("external crash downgraded".to_owned()),
        },
    ];
    let batch_result = core
        .plugin_log_batch("mock-external", &batch)
        .expect("external plugin batch log succeeds");
    assert_eq!(batch_result.recorded_count, 2);
    assert_eq!(batch_result.dropped_count, 0);

    let delta = core
        .plugin_get_logs_since("app-log", initial.latest_seq)
        .expect("app-log reads incremental delta");
    assert!(!delta.reset);
    assert_eq!(delta.from_seq, initial.latest_seq);
    assert_eq!(delta.lines.len(), 2);
    assert_eq!(delta.lines[0].event.as_deref(), Some("batch.first"));
    assert_eq!(delta.lines[1].level, Some(LogLevel::Error));
    assert_eq!(delta.crash_count, 0);

    // Retained file listing and safe reading.
    let files = core
        .plugin_list_log_files("app-log")
        .expect("app-log lists log files");
    assert_ne!(files.len(), 0);
    let active_file = files
        .iter()
        .find(|entry| entry.is_active)
        .expect("active file present in listing");
    let content = core
        .plugin_read_log_file("app-log", &active_file.file_name)
        .expect("app-log reads active log file");
    assert!(content
        .lines
        .iter()
        .any(|line| line.event.as_deref() == Some("batch.first")));
    assert!(matches!(
        core.plugin_read_log_file("app-log", "../escape.log"),
        Err(CoreError::InvalidLogFileName)
    ));
    assert_eq!(
        core.plugin_resolve_log_directory("app-log")
            .expect("app-log resolves logs dir"),
        logs_dir
    );

    // Non-Core and unprivileged Core plugins must be rejected.
    assert!(matches!(
        core.plugin_get_logs_since("mock-external", 0),
        Err(CoreError::Plugin(
            PluginError::OriginMismatch | PluginError::PermissionDenied { .. }
        ))
    ));
    assert!(matches!(
        core.plugin_list_log_files("app-pdf"),
        Err(CoreError::Plugin(PluginError::PermissionDenied { .. }))
    ));
    assert!(matches!(
        core.plugin_require_log_permission("mock-external", false),
        Err(CoreError::Plugin(
            PluginError::OriginMismatch | PluginError::PermissionDenied { .. }
        ))
    ));
    assert!(matches!(
        core.plugin_require_log_permission("app-pdf", true),
        Err(CoreError::Plugin(PluginError::PermissionDenied { .. }))
    ));

    // Disabling logging must delete all platform log files across vaults.
    let _ = core
        .plugin_settings_set(
            "app-log",
            &logging_scope,
            "enabled",
            SettingsValue::Bool(false),
            device_options,
        )
        .expect("app-log disables logging");
    let files_after_disable = core
        .plugin_list_log_files("app-log")
        .expect("listing empty dir succeeds");
    assert_eq!(files_after_disable.len(), 0);

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn underscore_vault_logs_and_hardened_redaction_work_end_to_end() {
    let (vault_dir, mut core) =
        setup_plugin_permissions_vault("my_underscore_vault").expect("setup underscore vault");
    let logs_dir = vault_dir.join("custom_logs");
    core.configure_log_directory(&logs_dir);

    let logging_scope = SettingsScope::global("logging").expect("logging scope");
    let device_options = SettingsWriteOptions::new(SettingsBucket::Device);
    let _ = core
        .plugin_settings_set(
            "app-log",
            &logging_scope,
            "enabled",
            SettingsValue::Bool(true),
            device_options,
        )
        .expect("app-log enables logging");

    core.register_log_secret("super-secret-webdav-password-2026");
    let boundary_field = format!(
        "{}super-secret-webdav-password-2026",
        "a".repeat(MAX_LOG_FIELD_VALUE_BYTES - 20)
    );
    let fields = BTreeMap::from([("boundary".to_owned(), boundary_field)]);
    assert!(core.log_event(
        LogLevel::Warn,
        LogSubsystem::Sync,
        "sync.diag",
        &fields,
        Some("\x1b[31mpassword\x1b[0m=hunter2 401-https://alice:urlpass99@dav.example.com/vault"),
    ));

    let files = core
        .plugin_list_log_files("app-log")
        .expect("app-log lists underscore-vault log files");
    assert_eq!(files.len(), 1);
    assert!(files[0].file_name.contains("my_underscore_vault"));

    let content = core
        .plugin_read_log_file("app-log", &files[0].file_name)
        .expect("app-log reads underscore-vault log file");
    assert!(content
        .lines
        .iter()
        .all(|line| !line.text.contains("super-secret-webdav")
            && !line.text.contains("hunter2")
            && !line.text.contains("urlpass99")));

    let _ = core
        .plugin_settings_set(
            "app-log",
            &logging_scope,
            "enabled",
            SettingsValue::Bool(false),
            device_options,
        )
        .expect("app-log disables logging");
    assert!(!logs_dir.join(&files[0].file_name).exists());

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn open_vault_without_device_settings_must_not_trust_forged_or_legacy_vault_shared_config() {
    let vault_dir = common::unique_temp_vault("vault-tier-device-escalation");
    let meta_dir = vault_dir.join(".stratomicon");
    fs::create_dir_all(&meta_dir).expect("create .stratomicon");
    let forged_device_nom = concat!(
        "NOM 1.0.0\n\n",
        "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
        "    config_spec 1.0.0\n",
        "    tier device\n\n",
        "    plugins 3xN9rT 2026-12-06T12:00:00Z {\n",
        "        allow_external true\n",
        "    }\n\n",
        "    server 4tY8vB 2026-12-06T12:00:00Z {\n",
        "        allow_remote_vault_switch true\n",
        "    }\n",
        "}\n",
    );
    fs::write(
        meta_dir.join(VAULT_SHARED_SETTINGS_FILE_NAME),
        forged_device_nom,
    )
    .expect("write forged config");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8"), false)
        .expect("open vault");
    assert_eq!(
        core.settings_document()
            .get_global_bool("plugins", "allow_external"),
        Some(false)
    );
    assert_eq!(
        core.settings_document()
            .get_global_bool("server", "allow_remote_vault_switch"),
        Some(false)
    );
    assert_eq!(
        core.settings_snapshot().vault_shared_warning.as_deref(),
        Some("invalid_vault_shared_settings")
    );
    assert_eq!(
        fs::read_to_string(meta_dir.join(VAULT_SHARED_SETTINGS_FILE_NAME))
            .expect("read untouched forged config"),
        forged_device_nom
    );

    // Valid vault_shared NOM file attempting privilege escalation must strip disallowed domains
    // while applying legitimate synced domains.
    let escalation_vault = common::unique_temp_vault("vault-shared-scope-strip");
    let escalation_meta = escalation_vault.join(".stratomicon");
    fs::create_dir_all(&escalation_meta).expect("create escalation .stratomicon");
    let escalated_shared_nom = concat!(
        "NOM 1.0.0\n\n",
        "settings VaultCfg01 2026-12-30T12:00:00Z {\n",
        "    settings_spec 1.0.0\n",
        "    tier vault_shared\n\n",
        "    editor g-editor 2026-12-30T12:00:00Z {\n",
        "        tab_width 2\n",
        "    }\n\n",
        "    plugins g-plugins 2026-12-30T12:00:00Z {\n",
        "        allow_external true\n",
        "    }\n\n",
        "    server g-server 2026-12-30T12:00:00Z {\n",
        "        allow_remote_vault_switch true\n",
        "    }\n",
        "}\n",
    );
    fs::write(
        escalation_meta.join(VAULT_SHARED_SETTINGS_FILE_NAME),
        escalated_shared_nom,
    )
    .expect("write escalated shared config");
    let mut core_escalation = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core_escalation
        .open_vault(escalation_vault.to_str().expect("utf8"), false)
        .expect("open escalation vault");
    assert_eq!(
        core_escalation
            .settings_document()
            .get_global_bool("plugins", "allow_external"),
        Some(false)
    );
    assert_eq!(
        core_escalation
            .settings_document()
            .get_global_bool("server", "allow_remote_vault_switch"),
        Some(false)
    );
    assert_eq!(
        core_escalation
            .settings_document()
            .get_global_i64("editor", "tab_width"),
        Some(2)
    );

    let legacy_vault = common::unique_temp_vault("vault-legacy-escalation");
    let legacy_meta = legacy_vault.join(".stratomicon");
    fs::create_dir_all(&legacy_meta).expect("create .stratomicon");
    let legacy_raw =
        "config {\n    section \"plugins\" {\n        option \"allow_external\" true\n    }\n}\n";
    fs::write(
        legacy_meta.join(VAULT_SHARED_SETTINGS_FILE_NAME),
        legacy_raw,
    )
    .expect("write legacy config");
    let mut core_legacy = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core_legacy
        .open_vault(legacy_vault.to_str().expect("utf8"), false)
        .expect("open legacy vault");
    assert_eq!(
        core_legacy
            .settings_document()
            .get_global_bool("plugins", "allow_external"),
        Some(false)
    );
    assert_eq!(
        fs::read_to_string(legacy_meta.join(VAULT_SHARED_SETTINGS_FILE_NAME))
            .expect("read untouched legacy config"),
        legacy_raw
    );

    let clean_vault = common::unique_temp_vault("vault-no-fabricate-shared-config");
    let mut core_clean = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core_clean
        .open_vault(clean_vault.to_str().expect("utf8"), false)
        .expect("open clean vault");
    assert!(
        !clean_vault
            .join(".stratomicon")
            .join(VAULT_SHARED_SETTINGS_FILE_NAME)
            .exists(),
        "open_vault must not fabricate synced settings.nom inside a clean vault"
    );

    let _ = fs::remove_dir_all(&vault_dir);
    let _ = fs::remove_dir_all(&escalation_vault);
    let _ = fs::remove_dir_all(&legacy_vault);
    let _ = fs::remove_dir_all(&clean_vault);
}

#[test]
fn plugin_settings_writes_and_removes_isolate_history_and_webdav_keys_in_vault_local() {
    let workspace = common::unique_temp_vault("plugin-vault-local-routing");
    let settings_file = workspace.join("app-state").join(LOCAL_SETTINGS_FILE_NAME);
    let vault_a = workspace.join("vault-a");
    let vault_b = workspace.join("vault-b");
    fs::create_dir_all(&vault_a).expect("create vault-a");
    fs::create_dir_all(&vault_b).expect("create vault-b");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_file)
        .expect("configure device settings");
    let _ = core
        .configure_core_plugins_dir(&common::repo_core_plugins_dir())
        .expect("load core plugins");
    let _ = core
        .open_vault(vault_a.to_str().expect("utf8 vault-a"), false)
        .expect("open vault-a");

    let history_scope = SettingsScope::global("history").expect("history scope");
    let sync_scope = SettingsScope::global("sync").expect("sync scope");
    let vault_local_options = SettingsWriteOptions::new(SettingsBucket::VaultLocal);
    let vault_shared_options = SettingsWriteOptions::new(SettingsBucket::VaultShared);

    assert_eq!(
        core.settings_default_write_bucket(&history_scope, "max_age_days"),
        SettingsBucket::VaultLocal
    );
    assert_eq!(
        core.settings_default_write_bucket(&sync_scope, "webdav_enabled"),
        SettingsBucket::VaultLocal
    );
    assert_eq!(
        core.settings_default_write_bucket(&sync_scope, "tombstone_retention_days"),
        SettingsBucket::VaultShared
    );

    // 1. Existing vault_local value must be updated (not shadowed) by plugin_settings_set.
    let _ = core
        .settings_set(
            &history_scope,
            "enabled",
            SettingsValue::Bool(false),
            vault_local_options,
        )
        .expect("set vault_local history.enabled=false");
    let updated_section = core
        .plugin_settings_set(
            "app-docs",
            &history_scope,
            "enabled",
            SettingsValue::Bool(true),
            vault_local_options,
        )
        .expect("app-docs sets history.enabled=true");
    assert_eq!(
        updated_section.effective_entries.get("enabled"),
        Some(&SettingsValue::Bool(true)),
        "plugin_settings_set must update vault_local rather than being shadowed by it"
    );
    assert_eq!(
        core.settings_document()
            .get_global_bool("history", "enabled"),
        Some(true)
    );

    // History and WebDAV transport settings cannot be written into vault_shared.
    assert!(matches!(
        core.plugin_settings_set(
            "app-docs",
            &history_scope,
            "max_age_days",
            SettingsValue::Int(7),
            vault_shared_options,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_set(
            "app-sync",
            &sync_scope,
            "webdav_enabled",
            SettingsValue::Bool(true),
            vault_shared_options,
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    // 2. Writing history.* and sync.webdav_* via Core plugins must stay scoped to Vault A.
    let _ = core
        .plugin_settings_set(
            "app-docs",
            &history_scope,
            "max_age_days",
            SettingsValue::Int(7),
            vault_local_options,
        )
        .expect("app-docs sets history.max_age_days=7");
    let _ = core
        .plugin_settings_set(
            "app-sync",
            &sync_scope,
            "webdav_enabled",
            SettingsValue::Bool(true),
            vault_local_options,
        )
        .expect("app-sync sets sync.webdav_enabled=true");

    let _ = core
        .open_vault(vault_b.to_str().expect("utf8 vault-b"), false)
        .expect("switch to vault-b");
    assert_ne!(
        core.settings_document().get(&history_scope, "max_age_days"),
        Some(&SettingsValue::Int(7)),
        "Vault A history.max_age_days must not leak into Vault B via device settings.json"
    );
    assert_eq!(
        core.settings_document()
            .get_global_bool("sync", "webdav_enabled"),
        Some(false),
        "Vault A sync.webdav_enabled must not leak into Vault B via device settings.json"
    );

    // 3. Switching back to Vault A and calling plugin_settings_remove must clear vault_local.
    let _ = core
        .open_vault(vault_a.to_str().expect("utf8 vault-a"), false)
        .expect("reopen vault-a");
    assert_eq!(
        core.settings_document().get(&history_scope, "max_age_days"),
        Some(&SettingsValue::Int(7))
    );
    let after_remove = core
        .plugin_settings_remove(
            "app-docs",
            &history_scope,
            "max_age_days",
            vault_local_options,
        )
        .expect("app-docs removes history.max_age_days");
    assert_ne!(
        after_remove.effective_entries.get("max_age_days"),
        Some(&SettingsValue::Int(7)),
        "plugin_settings_remove must remove vault_local entry"
    );
    assert!(!after_remove.bucket_entries.contains_key("max_age_days"));
    let after_sync_remove = core
        .plugin_settings_remove(
            "app-sync",
            &sync_scope,
            "webdav_enabled",
            vault_local_options,
        )
        .expect("app-sync removes sync.webdav_enabled");
    assert_eq!(
        after_sync_remove.effective_entries.get("webdav_enabled"),
        Some(&SettingsValue::Bool(false)),
        "plugin_settings_remove must remove vault_local webdav_enabled entry"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn rate_limited_plugin_log_event_batch_and_wasm_emit_logs_updated_for_coalesced_warning() {
    let workspace = common::unique_temp_vault("rate-limit-logs-updated");
    let vault_dir = workspace.join("vault");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::write(vault_dir.join("sample.pdf"), b"%PDF-1.7\n%%EOF\n").expect("write pdf");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&workspace.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings");
    let _ = core
        .configure_core_plugins_dir(&common::repo_core_plugins_dir())
        .expect("load core plugins");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let logging_scope = SettingsScope::global("logging").expect("logging scope");
    let device_options = SettingsWriteOptions::new(SettingsBucket::Device);
    let _ = core
        .settings_set(
            &logging_scope,
            "enabled",
            SettingsValue::Bool(true),
            device_options,
        )
        .expect("enable logging");
    let _ = core
        .settings_set(
            &logging_scope,
            "level",
            SettingsValue::String("info".to_owned()),
            device_options,
        )
        .expect("set info level");

    // 1. plugin_log_event path on `app-docs`: exhaust 128 events, then trigger #129.
    let empty_fields = BTreeMap::new();
    for _ in 0..128 {
        let accepted = core
            .plugin_log_event("app-docs", LogLevel::Info, "flood.ok", &empty_fields, None)
            .expect("accepted log");
        assert!(accepted);
    }
    let sequence_before_single = core.get_runtime_status().event_seq;
    let warn_before_single = core.get_log_snapshot().warning_count;
    let dropped_single = core
        .plugin_log_event(
            "app-docs",
            LogLevel::Info,
            "flood.drop",
            &empty_fields,
            None,
        )
        .expect("rate-limited single event");
    assert!(!dropped_single);
    let snapshot_single = core.get_log_snapshot();
    assert_eq!(snapshot_single.warning_count, warn_before_single + 1);
    assert!(snapshot_single
        .lines
        .iter()
        .any(|line| line.text.contains("plugin.log.rate_limited")));
    let single_emitted = match core.events_since(sequence_before_single) {
        EventReplay::Events(envelopes) => envelopes
            .iter()
            .any(|envelope| matches!(envelope.event, CoreEvent::LogsUpdated { .. })),
        EventReplay::ResyncRequired { .. } => false,
    };
    assert!(
        single_emitted,
        "plugin_log_event must emit CoreEvent::LogsUpdated for coalesced plugin.log.rate_limited warning"
    );

    // 2. plugin_log_batch path on `app-sync`: exhaust 128 events via 4 batches of 32, then 1 dropped batch.
    let make_batch = |count: usize| -> Vec<PluginLogBatchEntry> {
        (0..count)
            .map(|_| PluginLogBatchEntry {
                event: "batch.ok".to_owned(),
                fields: BTreeMap::new(),
                level: LogLevel::Info,
                message: None,
            })
            .collect()
    };
    for _ in 0..4 {
        let batch_result = core
            .plugin_log_batch("app-sync", &make_batch(32))
            .expect("accepted batch");
        assert_eq!(batch_result.recorded_count, 32);
    }
    let sequence_before_batch = core.get_runtime_status().event_seq;
    let warn_before_batch = core.get_log_snapshot().warning_count;
    let dropped_batch = core
        .plugin_log_batch("app-sync", &make_batch(1))
        .expect("rate-limited batch");
    assert_eq!(dropped_batch.recorded_count, 0);
    assert_eq!(core.get_log_snapshot().warning_count, warn_before_batch + 1);
    let batch_emitted = match core.events_since(sequence_before_batch) {
        EventReplay::Events(envelopes) => envelopes
            .iter()
            .any(|envelope| matches!(envelope.event, CoreEvent::LogsUpdated { .. })),
        EventReplay::ResyncRequired { .. } => false,
    };
    assert!(
        batch_emitted,
        "plugin_log_batch must emit CoreEvent::LogsUpdated for coalesced plugin.log.rate_limited warning"
    );

    // 3. apply_wasm_log_entries path on `app-pdf`: exhaust 128 events, then commit WASM response with 1 log.
    for _ in 0..4 {
        let _ = core
            .plugin_log_batch("app-pdf", &make_batch(32))
            .expect("fill app-pdf rate-limit bucket");
    }
    let prepared = core
        .prepare_plugin_command(
            "app-pdf",
            "inspect_pdf",
            &serde_json::json!({ "relativePath": "sample.pdf" }),
        )
        .expect("prepare app-pdf command");
    let sequence_before_wasm = core.get_runtime_status().event_seq;
    let warn_before_wasm = core.get_log_snapshot().warning_count;
    core.commit_plugin_command(
        &prepared,
        &serde_json::json!({
            "logs": [{ "level": "info", "event": "wasm.drop" }]
        }),
    )
    .expect("commit app-pdf response with rate-limited log");
    assert_eq!(core.get_log_snapshot().warning_count, warn_before_wasm + 1);
    let wasm_emitted = match core.events_since(sequence_before_wasm) {
        EventReplay::Events(envelopes) => envelopes
            .iter()
            .any(|envelope| matches!(envelope.event, CoreEvent::LogsUpdated { .. })),
        EventReplay::ResyncRequired { .. } => false,
    };
    assert!(
        wasm_emitted,
        "apply_wasm_log_entries must emit CoreEvent::LogsUpdated for coalesced plugin.log.rate_limited warning"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn configure_settings_path_and_plugin_settings_writes_sync_workspace_and_plugin_effects() {
    // Part 1: configure_settings_path while a vault is open with app.restore_workspace_state = false
    // must immediately delete the open vault's state/workspace.json and clear in-memory state.
    {
        let workspace = common::unique_temp_vault("settings-path-ws-cleanup");
        let initial_settings = workspace.join("state-a").join(LOCAL_SETTINGS_FILE_NAME);
        let disabled_settings = workspace.join("state-b").join(LOCAL_SETTINGS_FILE_NAME);
        let vault_dir = workspace.join("vault");
        fs::create_dir_all(&vault_dir).expect("create vault dir");
        fs::create_dir_all(disabled_settings.parent().expect("state-b dir"))
            .expect("create state-b dir");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_settings_path(&initial_settings)
            .expect("configure initial settings");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");
        let vault_id = core
            .get_workspace_state()
            .vault_id
            .expect("attached vault_id");
        assert!(core
            .save_shell_workspace_state(
                1,
                serde_json::json!({ "activeViewportId": "nom-workspace" }),
                None,
            )
            .expect("save shell workspace state"));
        let state_file = workspace
            .join("state-a")
            .join("vaults")
            .join(&vault_id)
            .join("state")
            .join(WORKSPACE_STATE_FILE_NAME);
        assert!(
            state_file.is_file(),
            "state/workspace.json must exist before switching settings"
        );

        let disabled_json = serde_json::to_string_pretty(&serde_json::json!({
            "global": {
                "app": {
                    "restore_workspace_state": false
                }
            },
            "plugins": {},
            "schemaVersion": 1,
            "tier": "device",
            "updatedUtc": "2026-12-30T12:00:00Z"
        }))
        .expect("serialize disabled settings.json");
        fs::write(&disabled_settings, format!("{disabled_json}\n"))
            .expect("write disabled settings.json");

        let _ = core
            .configure_settings_path(&disabled_settings)
            .expect("attach settings with restore_workspace_state=false");
        assert!(
            !state_file.exists(),
            "configure_settings_path with restore_workspace_state=false must immediately delete state/workspace.json"
        );
        let _ = core
            .settings_set(
                &SettingsScope::global("app").expect("app scope"),
                "restore_workspace_state",
                SettingsValue::Bool(true),
                SettingsWriteOptions::new(SettingsBucket::Device),
            )
            .expect("re-enable restore_workspace_state");
        assert!(
            core.get_workspace_state().shell.is_none(),
            "cleared in-memory workspace state must not reappear after re-enabling"
        );

        let _ = fs::remove_dir_all(&workspace);
    }

    // Part 2: `plugin_settings_set` and `plugin_settings_remove` route through post-settings
    // effects (and `STRAT-PLUGIN-004` rejects host-only `app`/`plugins` in `global_write_domains`).
    {
        let workspace = common::unique_temp_vault("plugin-settings-post-effects");
        let core_dir = workspace.join("core-plugins");
        let vault_dir = workspace.join("vault");
        let settings_file = workspace.join("app-state").join(LOCAL_SETTINGS_FILE_NAME);
        let disallowed_core_dir = core_dir.join("core-settings-test");
        fs::create_dir_all(&disallowed_core_dir).expect("create core plugin dir");
        fs::write(
            disallowed_core_dir.join("plugin.nom"),
            concat!(
                "NOM 1.0.0\n\n",
                "plugin 5cOrEtEs01 2026-12-06T00:00:00Z {\n",
                "    plugin_spec 0.5.0\n",
                "    id core-settings-test\n",
                "    name \"Core settings test\"\n",
                "    version 0.1.0\n",
                "    origin core\n",
                "    permissions settings:read settings:write\n",
                "    global_write_domains app plugins\n",
                "}\n",
            ),
        )
        .expect("write disallowed core manifest");
        let core_hash = stratomicon_plugin::compute_directory_package_sha256(&disallowed_core_dir)
            .expect("hash core-settings-test");
        let whitelist =
            CorePluginWhitelist::from_static_pairs(&[("core-settings-test", &core_hash)])
                .expect("whitelist");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_settings_path(&settings_file)
            .expect("configure settings");
        let rejected_report = core
            .configure_core_plugins_dir_verified(&core_dir, &whitelist, &[])
            .expect("verified scan returns report");
        assert!(
            rejected_report.loaded_ids.is_empty() && !rejected_report.rejected.is_empty(),
            "host-only global_write_domains (app/plugins) must be rejected by manifest validation: {rejected_report:?}"
        );

        // Load real Core plugins and verify plugin_settings_set/remove run full post-mutation
        // effects (logging sync + SettingsChanged event emission).
        let _ = core
            .configure_core_plugins_dir(&common::repo_core_plugins_dir())
            .expect("load repo core plugins");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");

        let logging_scope = SettingsScope::global("logging").expect("logging scope");
        let device_options = SettingsWriteOptions::new(SettingsBucket::Device);
        let sequence_before_set = core.current_event_seq();
        let _ = core
            .plugin_settings_set(
                "app-log",
                &logging_scope,
                "enabled",
                SettingsValue::Bool(true),
                device_options,
            )
            .expect("app-log enables logging");
        assert!(core.get_log_snapshot().enabled);
        let set_emitted_settings_changed = match core.events_since(sequence_before_set) {
            EventReplay::Events(envelopes) => envelopes.iter().any(|envelope| {
                matches!(
                    &envelope.event,
                    CoreEvent::SettingsChanged { bucket, keys, scope }
                        if *bucket == SettingsBucket::Device
                            && *scope == logging_scope
                            && keys == &vec!["enabled".to_owned()]
                )
            }),
            EventReplay::ResyncRequired { .. } => false,
        };
        assert!(
            set_emitted_settings_changed,
            "plugin_settings_set must emit SettingsChanged via post-settings effects"
        );

        let sequence_before_remove = core.current_event_seq();
        let _ = core
            .plugin_settings_remove("app-log", &logging_scope, "enabled", device_options)
            .expect("app-log removes logging.enabled");
        assert!(
            !core.get_log_snapshot().enabled,
            "plugin_settings_remove must sync logging state back to default disabled"
        );
        let remove_emitted_settings_changed = match core.events_since(sequence_before_remove) {
            EventReplay::Events(envelopes) => envelopes.iter().any(|envelope| {
                matches!(
                    &envelope.event,
                    CoreEvent::SettingsChanged { bucket, keys, scope }
                        if *bucket == SettingsBucket::Device
                            && *scope == logging_scope
                            && keys == &vec!["enabled".to_owned()]
                )
            }),
            EventReplay::ResyncRequired { .. } => false,
        };
        assert!(
            remove_emitted_settings_changed,
            "plugin_settings_remove must emit SettingsChanged via post-settings effects"
        );

        let _ = fs::remove_dir_all(&workspace);
    }
}

#[test]
fn settings_get_reads_persisted_vaults_registry_and_file_handling_scope() {
    let workspace = common::unique_temp_vault("get-option-vault-id");
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("my-vault");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    let normalized_vault_path = vault_dir.to_string_lossy().replace('\\', "/");
    let seeded_json = serde_json::to_string_pretty(&serde_json::json!({
        "global": {
            "vaults": {
                "active_id": "8pQr2mK4nV",
                "entries": [
                    {
                        "id": "8pQr2mK4nV",
                        "name": "my-vault",
                        "path": normalized_vault_path
                    }
                ]
            }
        },
        "plugins": {},
        "schemaVersion": 1,
        "tier": "device",
        "updatedUtc": "2026-12-30T12:00:00Z"
    }))
    .expect("serialize settings.json");
    fs::write(&settings_path, format!("{seeded_json}\n")).expect("write settings.json");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_path)
        .expect("load settings");
    let vaults_scope = SettingsScope::global("vaults").expect("vaults scope");

    let expected_active_id = core
        .settings_snapshot()
        .effective
        .get(&vaults_scope, "active_id")
        .cloned();
    assert_eq!(
        expected_active_id,
        Some(SettingsValue::String("8pQr2mK4nV".to_owned()))
    );
    let fetched_active_id = core
        .settings_get(
            &vaults_scope,
            Some("active_id"),
            SettingsReadView::Effective,
        )
        .expect("settings_get must read active_id in vaults scope")
        .value;
    assert_eq!(fetched_active_id, expected_active_id);
    assert!(matches!(
        core.settings_get(&vaults_scope, Some("entries"), SettingsReadView::Effective)
            .expect("settings_get must read entries in vaults scope")
            .value,
        Some(SettingsValue::Array(_))
    ));
    assert_eq!(
        core.list_vaults().active_vault_id.as_deref(),
        Some("8pQr2mK4nV")
    );
    assert!(matches!(
        core.settings_set(
            &vaults_scope,
            "active_id",
            SettingsValue::String("8pQr2mK4nV".to_owned()),
            SettingsWriteOptions::new(SettingsBucket::Device),
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    // Confirm canonical `file-handling` reads file handler preferences while legacy underscore fails.
    let _ = core
        .set_file_handler(".pdf", "external")
        .expect("set pdf handler");
    let file_handling_scope = SettingsScope::global("file-handling").expect("file-handling scope");
    let pdf_option = core
        .settings_get(
            &file_handling_scope,
            Some("pdf"),
            SettingsReadView::Effective,
        )
        .expect("canonical file-handling scope must read pdf option")
        .value;
    assert_eq!(
        pdf_option,
        Some(SettingsValue::String("external".to_owned()))
    );
    assert!(matches!(
        SettingsScope::global("file_handling"),
        Err(CoreError::ConfigInvalidScope)
    ));

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn plugin_settings_buckets_isolate_per_vault_survive_workspace_reset_and_enforce_domain_policy() {
    let workspace = common::unique_temp_vault("plugin-settings-vault-local");
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_a = workspace.join("vault-a");
    let vault_b = workspace.join("vault-b");
    fs::create_dir_all(&vault_a).expect("create vault-a");
    fs::create_dir_all(&vault_b).expect("create vault-b");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_path)
        .expect("configure device settings");
    let _ = core
        .configure_core_plugins_dir(&common::repo_core_plugins_dir())
        .expect("load core plugins");

    let app_docs_scope = SettingsScope::plugin("app-docs").expect("app-docs scope");
    let history_scope = SettingsScope::global("history").expect("history scope");
    let logging_scope = SettingsScope::global("logging").expect("logging scope");
    let device_options = SettingsWriteOptions::new(SettingsBucket::Device);
    let vault_local_options = SettingsWriteOptions::new(SettingsBucket::VaultLocal);
    let vault_shared_options = SettingsWriteOptions::new(SettingsBucket::VaultShared);

    // 1. Writing to vault_local or vault_shared while no vault is open must fail with VaultNotOpen.
    assert!(
        matches!(
            core.plugin_settings_set(
                "app-docs",
                &app_docs_scope,
                "bookmarks",
                SettingsValue::String("{\"v\":1}".to_owned()),
                vault_local_options,
            ),
            Err(CoreError::VaultNotOpen)
        ),
        "vault_local plugin write without an open vault must fail with VaultNotOpen"
    );
    assert!(
        matches!(
            core.plugin_settings_set(
                "app-docs",
                &app_docs_scope,
                "shared_flag",
                SettingsValue::Bool(true),
                vault_shared_options,
            ),
            Err(CoreError::VaultNotOpen)
        ),
        "vault_shared plugin write without an open vault must fail with VaultNotOpen"
    );

    // 2. Opening Vault A allows plugin own-scope writes to vault_shared (persisting
    //    settings/plugins/<id>.nom) while rejecting local-only Arrays in vault_shared.
    let _ = core
        .open_vault(vault_a.to_str().expect("utf8 vault-a"), false)
        .expect("open vault-a");
    let vault_a_id = core.list_vaults().active_vault_id.expect("vault-a id");
    let shared_snap = core
        .plugin_settings_set(
            "app-docs",
            &app_docs_scope,
            "shared_flag",
            SettingsValue::Bool(true),
            vault_shared_options,
        )
        .expect("plugin own-scope write to vault_shared must succeed");
    assert_eq!(
        shared_snap.bucket_entries.get("shared_flag"),
        Some(&SettingsValue::Bool(true))
    );
    assert!(
        vault_a
            .join(".stratomicon")
            .join("settings")
            .join("plugins")
            .join("app-docs.nom")
            .is_file(),
        "vault_shared plugin write must persist <vault>/.stratomicon/settings/plugins/app-docs.nom"
    );
    assert!(
        !vault_a
            .join(".stratomicon")
            .join(VAULT_SHARED_SETTINGS_FILE_NAME)
            .exists(),
        "plugin-only vault_shared write must not fabricate global <vault>/.stratomicon/settings.nom"
    );
    assert!(
        matches!(
            core.plugin_settings_set(
                "app-docs",
                &app_docs_scope,
                "local_array",
                SettingsValue::Array(vec![SettingsValue::Int(1)]),
                vault_shared_options,
            ),
            Err(CoreError::ConfigInvalidValue { .. })
        ),
        "local-only Array values must be rejected in vault_shared"
    );

    // 3. Device-only Global domains (logging) reject vault_local/vault_shared writes and removals,
    // and vault-local Global domains (history) reject vault_shared writes.
    assert!(
        matches!(
            core.plugin_settings_set(
                "app-log",
                &logging_scope,
                "enabled",
                SettingsValue::Bool(true),
                vault_local_options,
            ),
            Err(CoreError::ConfigScopeForbidden)
        ),
        "Device-only logging domain must not be writable in vault_local"
    );
    assert!(
        matches!(
            core.plugin_settings_remove("app-log", &logging_scope, "enabled", vault_local_options),
            Err(CoreError::ConfigScopeForbidden)
        ),
        "Device-only logging domain must not allow vault_local removals"
    );
    assert!(
        matches!(
            core.plugin_settings_set(
                "app-log",
                &logging_scope,
                "enabled",
                SettingsValue::Bool(true),
                vault_shared_options,
            ),
            Err(CoreError::ConfigScopeForbidden)
        ),
        "Device-only logging domain must not be writable in vault_shared"
    );
    assert!(
        matches!(
            core.plugin_settings_set(
                "app-docs",
                &history_scope,
                "enabled",
                SettingsValue::Bool(false),
                vault_shared_options,
            ),
            Err(CoreError::ConfigScopeForbidden)
        ),
        "history domain must not be writable in vault_shared"
    );

    // 4. Write a plugin option strictly into Vault A's vault_local settings.json and verify isolation.
    let payload_a =
        SettingsValue::String("{\"v\":1,\"groups\":[\"Work/Q4\"],\"items\":[]}".to_owned());
    let updated_a = core
        .plugin_settings_set(
            "app-docs",
            &app_docs_scope,
            "bookmarks",
            payload_a.clone(),
            vault_local_options,
        )
        .expect("write app-docs bookmarks into vault-a vault_local");
    assert_eq!(updated_a.bucket_entries.get("bookmarks"), Some(&payload_a));
    assert_eq!(
        core.plugin_settings_get(
            "app-docs",
            &app_docs_scope,
            Some("bookmarks"),
            SettingsReadView::Bucket(SettingsBucket::VaultLocal),
        )
        .expect("read vault-a vault_local bookmarks")
        .value,
        Some(payload_a.clone())
    );
    assert_eq!(
        core.plugin_settings_get(
            "app-docs",
            &app_docs_scope,
            Some("bookmarks"),
            SettingsReadView::Bucket(SettingsBucket::Device),
        )
        .expect("device tier must stay untouched")
        .value,
        None
    );
    let vault_a_local_settings = workspace
        .join("vaults")
        .join(&vault_a_id)
        .join(LOCAL_SETTINGS_FILE_NAME);
    assert!(
        vault_a_local_settings.is_file(),
        "vault-a vault_local settings.json must exist on disk"
    );
    let _ = core
        .plugin_settings_set(
            "app-docs",
            &app_docs_scope,
            "device_marker",
            SettingsValue::Bool(true),
            device_options,
        )
        .expect("device bucket write on plugin own scope must succeed");

    // 5. Resetting workspace state must preserve vault_local plugin settings.
    let _ = core
        .clear_workspace_state()
        .expect("clear workspace_state.json");
    assert_eq!(
        core.plugin_settings_get(
            "app-docs",
            &app_docs_scope,
            Some("bookmarks"),
            SettingsReadView::Bucket(SettingsBucket::VaultLocal),
        )
        .expect("read bookmarks after workspace reset")
        .value,
        Some(payload_a.clone())
    );

    // 6. Switching to Vault B must isolate Vault A's vault_local and vault_shared settings completely.
    let _ = core
        .open_vault(vault_b.to_str().expect("utf8 vault-b"), false)
        .expect("open vault-b");
    assert_eq!(
        core.plugin_settings_get(
            "app-docs",
            &app_docs_scope,
            Some("bookmarks"),
            SettingsReadView::Bucket(SettingsBucket::VaultLocal),
        )
        .expect("vault-b must have no bookmarks")
        .value,
        None
    );
    assert_eq!(
        core.plugin_settings_get(
            "app-docs",
            &app_docs_scope,
            Some("shared_flag"),
            SettingsReadView::Bucket(SettingsBucket::VaultShared),
        )
        .expect("vault-b must have no vault-a shared_flag")
        .value,
        None
    );
    assert_eq!(
        core.plugin_settings_get(
            "app-docs",
            &app_docs_scope,
            Some("device_marker"),
            SettingsReadView::Bucket(SettingsBucket::Device),
        )
        .expect("device marker must persist across vaults")
        .value,
        Some(SettingsValue::Bool(true))
    );

    // 7. Reopening Vault A reloads bookmarks from disk and supports vault_local removal.
    let _ = core
        .open_vault(vault_a.to_str().expect("utf8 vault-a"), false)
        .expect("reopen vault-a");
    assert_eq!(
        core.plugin_settings_get(
            "app-docs",
            &app_docs_scope,
            Some("bookmarks"),
            SettingsReadView::Bucket(SettingsBucket::VaultLocal),
        )
        .expect("reload vault-a bookmarks from disk")
        .value,
        Some(payload_a)
    );
    let after_remove = core
        .plugin_settings_remove(
            "app-docs",
            &app_docs_scope,
            "bookmarks",
            vault_local_options,
        )
        .expect("remove vault-a bookmarks");
    assert!(!after_remove.bucket_entries.contains_key("bookmarks"));
    assert_eq!(
        core.plugin_settings_get(
            "app-docs",
            &app_docs_scope,
            Some("bookmarks"),
            SettingsReadView::Bucket(SettingsBucket::VaultLocal),
        )
        .expect("confirm bookmarks removed")
        .value,
        None
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn core_domain_logging_covers_mutations_reconcile_settings_plugins_history_and_sync() {
    let temp_root = common::unique_temp_vault("workstream2-domain-logs");
    let settings_path = temp_root.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = temp_root.join("vault");
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_path)
        .expect("configure settings path");
    let logging_scope = SettingsScope::global("logging").expect("logging scope");
    let device_options = SettingsWriteOptions::new(SettingsBucket::Device);
    let _ = core
        .settings_set(
            &logging_scope,
            "enabled",
            SettingsValue::Bool(true),
            device_options,
        )
        .expect("enable logging");
    let _ = core
        .settings_set(
            &logging_scope,
            "level",
            SettingsValue::String("debug".to_owned()),
            device_options,
        )
        .expect("set debug level");

    // 1. vault.open includes vault_id, vault_epoch, duration_ms
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let after_open = core.get_log_snapshot();
    assert!(
        after_open.lines.iter().any(|line| {
            line.event.as_deref() == Some("vault.open")
                && line.fields.contains_key("vault_id")
                && line.fields.contains_key("vault_epoch")
                && line.fields.contains_key("duration_ms")
        }),
        "vault.open must log vault_id, vault_epoch, and duration_ms"
    );

    // 2. Stage 1 rejection logs mutation.rejected
    let invalid_create = core.create_entity(&CreateEntityRequest {
        attributes: BTreeMap::new(),
        blocks: Vec::new(),
        directive: "deleted".to_owned(),
        fields: Vec::new(),
        relative_path: Some("Bad.nom".to_owned()),
        title: String::new(),
    });
    assert!(matches!(invalid_create, Err(CoreError::InvalidIdentifier)));

    // 3. Entity create, save with path, OCC conflict, NoOp move suppression, real move with old_path/new_path
    let created = core
        .create_entity(&CreateEntityRequest {
            attributes: BTreeMap::new(),
            blocks: Vec::new(),
            directive: "document".to_owned(),
            fields: Vec::new(),
            relative_path: Some("Notes/Alpha.nom".to_owned()),
            title: String::new(),
        })
        .expect("create Alpha.nom");
    let saved = core
        .save_entity(&created.file, &created.revision)
        .expect("save Alpha.nom");
    let stale_revision = "sha256:0000000000000000000000000000000000000000000000000000000000000000";
    let occ_error = core.save_entity(&saved.file, stale_revision);
    assert!(matches!(occ_error, Err(CoreError::RevisionConflict { .. })));

    let entity_id = saved.file.entity.id.clone();
    let _ = core
        .move_entity(&entity_id, "Notes/Alpha.nom", None)
        .expect("noop move");
    let after_noop = core.get_log_snapshot();
    assert!(
        after_noop
            .lines
            .iter()
            .all(|line| line.event.as_deref() != Some("entity.move")),
        "NoOp entity.move must not emit an entity.move log line"
    );
    let _ = core
        .move_entity(&entity_id, "Notes/Beta.nom", None)
        .expect("real move");

    // 4. Raw text file create/save logs
    let created_text = core
        .create_raw_text_file("Notes/plain.txt", "hello")
        .expect("create plain.txt");
    let _ = core
        .save_raw_text_file("Notes/plain.txt", "hello world", &created_text.revision)
        .expect("save plain.txt");

    // 5. External reconcile valid + invalid .nom logs
    fs::write(vault_dir.join("Notes/corrupt.nom"), "not valid nom")
        .expect("write corrupt external nom");
    let _ = core
        .reconcile_external_file_change("Notes/corrupt.nom", MutationSource::FileWatcher)
        .expect("reconcile corrupt nom");
    let valid_external = "NOM 1.0.0\n\ndocument 9rEcOnCl01 2026-12-06T00:00:00Z {\n}\n";
    fs::write(vault_dir.join("Notes/external.nom"), valid_external)
        .expect("write valid external nom");
    let _ = core
        .reconcile_external_file_change("Notes/external.nom", MutationSource::FileWatcher)
        .expect("reconcile valid external nom");

    // 6. History purge includes entity_id/path
    let _ = core
        .purge_document_history(&HistoryDocumentTarget {
            entity_id: Some(entity_id.clone()),
            relative_path: Some("Notes/Beta.nom".to_owned()),
        })
        .expect("purge document history");

    // 7. Settings set/remove logs settings.changed with scope+bucket+key_count without leaking values
    let editor_scope = SettingsScope::global("editor").expect("editor scope");
    let _ = core
        .settings_set(
            &editor_scope,
            "tab_width",
            SettingsValue::Int(2),
            device_options,
        )
        .expect("set editor tab_width");
    let _ = core
        .settings_remove(&editor_scope, "tab_width", device_options)
        .expect("remove editor tab_width");
    let audit_plugin_scope = SettingsScope::plugin("audit-sample").expect("audit plugin scope");
    let marker_value = "custom-never-log-value-9182";
    let _ = core
        .settings_set(
            &audit_plugin_scope,
            "custom_label",
            SettingsValue::String(marker_value.to_owned()),
            device_options,
        )
        .expect("set plugin custom_label");

    // 8. Plugin policy log uses specific key (allow_external)
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allow external plugins");

    // 9. Sync cycle logs unified sync.cycle.completed (no duplicate sync.cycle.complete),
    //    sync.write at DEBUG, sync.conflict.detected at WARN, and sync.conflict.cleared at INFO
    let now_utc = NomUtcTimestamp::parse_strict("2026-12-10T10:00:00Z").expect("valid utc");
    let clock = Arc::new(SimulatedClock::new(now_utc));
    let remote = SimulatedRemote::new(clock);
    let _ = remote
        .put_object(
            "Notes/RemoteBad.nom",
            b"invalid remote nom",
            PutCondition::IfNoneMatch,
        )
        .expect("put corrupt remote file");
    let _ = remote
        .put_object(
            "Notes/RemoteGood.nom",
            b"NOM 1.0.0\n\ndocument 9rEmOtE001 2026-12-10T10:00:00Z {\n}\n",
            PutCondition::IfNoneMatch,
        )
        .expect("put valid remote file");
    let summary = core
        .trigger_sync_with_remote(&remote, "manual")
        .expect("sync cycle with remote");
    assert_eq!(summary.conflicts.len(), 1);
    let conflict_id = summary.conflicts[0].conflict_id.clone();
    assert!(core
        .clear_sync_conflict(&conflict_id)
        .expect("clear sync conflict"));

    // 10. Direct CoreApi::test_webdav_connection logs sync.webdav.connection_test (CoreApi/CoreBridge parity)
    let closed_listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    let closed_port = closed_listener.local_addr().expect("local addr").port();
    drop(closed_listener);
    let probe = core
        .test_webdav_connection(&TestWebDavConnectionRequest {
            allow_insecure_local_http: Some(true),
            base_path: Some("vault".to_owned()),
            bearer_token: None,
            password: None,
            url: Some(format!("http://127.0.0.1:{closed_port}/dav")),
            username: None,
        })
        .expect("direct CoreApi connection probe returns structured failure");
    assert!(!probe.ok);

    let snapshot = core.get_log_snapshot();
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("mutation.rejected")
                && line.level == Some(LogLevel::Warn)
                && line.fields.get("stage").map(String::as_str) == Some("prepare")
                && line.fields.get("error_code").map(String::as_str) == Some("invalid_identifier")
        }),
        "Stage 1 rejection must log WARN mutation.rejected"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("entity.save")
                && line.fields.get("path").map(String::as_str) == Some("Notes/Alpha.nom")
        }),
        "entity.save must include path field"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("mutation.occ_conflict")
                && line.level == Some(LogLevel::Warn)
                && line.fields.get("target").map(String::as_str) == Some("Notes/Alpha.nom")
                && line.fields.get("error_code").map(String::as_str) == Some("revision_conflict")
        }),
        "Stage 2 OCC conflict must log WARN mutation.occ_conflict"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("entity.move")
                && line.fields.get("old_path").map(String::as_str) == Some("Notes/Alpha.nom")
                && line.fields.get("new_path").map(String::as_str) == Some("Notes/Beta.nom")
        }),
        "real entity.move must log old_path and new_path"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("vault_file.create_raw_text")
                && line.fields.get("path").map(String::as_str) == Some("Notes/plain.txt")
        }),
        "create_raw_text_file must log vault_file.create_raw_text"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("vault_file.save_raw_text")
                && line.fields.get("path").map(String::as_str) == Some("Notes/plain.txt")
        }),
        "save_raw_text_file must log vault_file.save_raw_text"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("reconcile.nom_invalidated")
                && line.level == Some(LogLevel::Warn)
                && line.fields.get("path").map(String::as_str) == Some("Notes/corrupt.nom")
        }),
        "reconcile invalidating corrupt .nom must log WARN reconcile.nom_invalidated"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("reconcile.applied")
                && line.level == Some(LogLevel::Debug)
                && line.fields.get("path").map(String::as_str) == Some("Notes/external.nom")
        }),
        "reconcile applying valid external change must log DEBUG reconcile.applied"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("history.purge_document")
                && line.fields.get("entity_id").map(String::as_str) == Some(entity_id.as_str())
                && line.fields.get("path").map(String::as_str) == Some("Notes/Beta.nom")
        }),
        "history.purge_document must log entity_id and path"
    );
    let editor_settings_log_count = snapshot
        .lines
        .iter()
        .filter(|line| {
            line.event.as_deref() == Some("settings.changed")
                && line.fields.get("scope").map(String::as_str) == Some("global:editor")
                && line.fields.get("bucket").map(String::as_str) == Some("device")
                && line.fields.get("key_count").map(String::as_str) == Some("1")
        })
        .count();
    assert_eq!(
        editor_settings_log_count, 2,
        "settings_set and settings_remove on global:editor must log settings.changed twice"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("settings.changed")
                && line.fields.get("scope").map(String::as_str) == Some("plugin:audit-sample")
                && line.fields.get("bucket").map(String::as_str) == Some("device")
                && line.fields.get("key_count").map(String::as_str) == Some("1")
        }),
        "settings_set on plugin:audit-sample must log settings.changed with scope and bucket"
    );
    assert!(
        snapshot
            .lines
            .iter()
            .all(|line| !line.text.contains(marker_value)),
        "settings.changed must never log raw option values"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("plugins.external.policy")
                && line.fields.get("allow_external").map(String::as_str) == Some("true")
        }),
        "plugins.external.policy must use allow_external field"
    );
    assert!(
        snapshot
            .lines
            .iter()
            .all(|line| line.event.as_deref() != Some("sync.cycle.complete")),
        "duplicate sync.cycle.complete must be removed in favor of unified sync.cycle.completed"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("sync.cycle.completed")
                && line.level == Some(LogLevel::Warn)
                && line.fields.contains_key("run_id")
                && line.fields.contains_key("duration_ms")
                && line.fields.get("conflict_count").map(String::as_str) == Some("1")
                && line.fields.contains_key("pulled_count")
                && line.fields.contains_key("pushed_count")
                && line.fields.contains_key("deferred_local_occ_count")
        }),
        "sync.cycle.completed must emit unified metrics at WARN when conflicts exist"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("sync.write")
                && line.level == Some(LogLevel::Debug)
                && line.fields.get("path").map(String::as_str) == Some("Notes/RemoteGood.nom")
        }),
        "sync.write must log at DEBUG level"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("sync.conflict.detected")
                && line.level == Some(LogLevel::Warn)
                && line.fields.get("conflict_id").map(String::as_str) == Some(conflict_id.as_str())
        }),
        "sync.conflict.detected must log at WARN with conflict_id"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("sync.conflict.cleared")
                && line.fields.get("conflict_id").map(String::as_str) == Some(conflict_id.as_str())
        }),
        "clear_sync_conflict must log sync.conflict.cleared"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("sync.webdav.connection_test")
                && line.level == Some(LogLevel::Warn)
                && line.fields.get("ok").map(String::as_str) == Some("false")
                && line.fields.contains_key("duration_ms")
        }),
        "direct CoreApi::test_webdav_connection must log sync.webdav.connection_test"
    );

    let _ = fs::remove_dir_all(&temp_root);
}

#[test]
fn trace_level_capture_gating_and_clean_disable_reset_level_and_files() {
    let temp_root = common::unique_temp_vault("trace-clean-disable");
    fs::create_dir_all(&temp_root).expect("create temp root");
    let settings_path = temp_root.join("settings.json");
    let log_dir = temp_root.join("logs");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&settings_path)
        .expect("configure settings path");
    core.configure_log_directory(&log_dir);

    let logging_scope = SettingsScope::global("logging").expect("logging scope");
    let device_options = SettingsWriteOptions::new(SettingsBucket::Device);

    let _ = core
        .settings_set(
            &logging_scope,
            "enabled",
            SettingsValue::Bool(true),
            device_options,
        )
        .expect("enable logging");
    assert_eq!(core.get_log_snapshot().minimum_level, LogLevel::Info);
    assert!(!core.log_event(
        LogLevel::Trace,
        LogSubsystem::Ui,
        "shell.window.focus_changed",
        &BTreeMap::new(),
        None,
    ));
    assert!(!core.log_event(
        LogLevel::Debug,
        LogSubsystem::Ui,
        "shell.debug.entry",
        &BTreeMap::new(),
        None,
    ));
    assert!(core.log_event(
        LogLevel::Info,
        LogSubsystem::Ui,
        "shell.info.entry",
        &BTreeMap::new(),
        None,
    ));

    let _ = core
        .settings_set(
            &logging_scope,
            "level",
            SettingsValue::String("debug".to_owned()),
            device_options,
        )
        .expect("set debug level");
    assert!(!core.log_event(
        LogLevel::Trace,
        LogSubsystem::Ui,
        "shell.window.focus_changed",
        &BTreeMap::new(),
        None,
    ));
    assert!(core.log_event(
        LogLevel::Debug,
        LogSubsystem::Ui,
        "shell.debug.entry",
        &BTreeMap::new(),
        None,
    ));

    let _ = core
        .settings_set(
            &logging_scope,
            "level",
            SettingsValue::String("trace".to_owned()),
            device_options,
        )
        .expect("set trace level");
    assert!(core.log_event(
        LogLevel::Trace,
        LogSubsystem::Ui,
        "shell.window.focus_changed",
        &BTreeMap::from([("window_id".to_owned(), "win-2".to_owned())]),
        None,
    ));
    let snapshot_at_trace = core.get_log_snapshot();
    assert_eq!(snapshot_at_trace.minimum_level, LogLevel::Trace);
    assert!(snapshot_at_trace.lines.iter().any(|entry| {
        entry.level == Some(LogLevel::Trace)
            && entry.event.as_deref() == Some("shell.window.focus_changed")
    }));
    let log_file_path = PathBuf::from(
        snapshot_at_trace
            .active_file_path
            .as_deref()
            .expect("active log file path"),
    );
    assert!(log_file_path.exists(), "daily log file must exist on disk");

    // Disabling logging must clear buffers, delete local log files, and reset level to info.
    let disabled_snapshot = core
        .settings_set(
            &logging_scope,
            "enabled",
            SettingsValue::Bool(false),
            device_options,
        )
        .expect("disable logging");
    assert_eq!(
        disabled_snapshot.effective_entries.get("enabled"),
        Some(&SettingsValue::Bool(false))
    );
    assert_eq!(
        disabled_snapshot.effective_entries.get("level"),
        Some(&SettingsValue::String("info".to_owned()))
    );
    assert!(
        !disabled_snapshot.bucket_entries.contains_key("level"),
        "disabling logging must remove persisted trace/debug level override"
    );
    assert!(
        !log_file_path.exists(),
        "disabling logging must delete daily log files"
    );
    assert_eq!(core.get_log_snapshot().total_entries, 0);

    // Reloading settings.json in a fresh CoreApi and re-enabling must start cleanly at info.
    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded
        .configure_settings_path(&settings_path)
        .expect("reload settings path");
    reloaded.configure_log_directory(&log_dir);
    let _ = reloaded
        .settings_set(
            &logging_scope,
            "enabled",
            SettingsValue::Bool(true),
            device_options,
        )
        .expect("re-enable logging");
    assert_eq!(reloaded.get_log_snapshot().minimum_level, LogLevel::Info);
    assert!(!reloaded.log_event(
        LogLevel::Trace,
        LogSubsystem::Ui,
        "shell.window.focus_changed",
        &BTreeMap::new(),
        None,
    ));
    assert!(!reloaded.log_event(
        LogLevel::Debug,
        LogSubsystem::Ui,
        "shell.debug.entry",
        &BTreeMap::new(),
        None,
    ));

    let _ = fs::remove_dir_all(&temp_root);
}

#[test]
fn clear_logs_flushes_debug_on_inspection_and_recovers_after_external_delete_or_replace() {
    let (vault_dir, mut core) =
        setup_plugin_permissions_vault("clear-logs-post-write").expect("setup vault");
    let logs_dir = vault_dir.join("custom-logs");
    core.configure_log_directory(&logs_dir);

    let logging_scope = SettingsScope::global("logging").expect("logging scope");
    let device_options = SettingsWriteOptions::new(SettingsBucket::Device);
    let _ = core
        .plugin_settings_set(
            "app-log",
            &logging_scope,
            "enabled",
            SettingsValue::Bool(true),
            device_options,
        )
        .expect("enable logging");
    let _ = core
        .plugin_settings_set(
            "app-log",
            &logging_scope,
            "level",
            SettingsValue::String("debug".to_owned()),
            device_options,
        )
        .expect("set debug level");

    assert!(core.log_event(
        LogLevel::Info,
        LogSubsystem::Core,
        "pre.clear.entry",
        &BTreeMap::new(),
        None,
    ));

    let cleared = core
        .plugin_clear_logs("app-log")
        .expect("app-log clears logs");
    assert_eq!(cleared.total_entries, 0);
    let active_path = PathBuf::from(
        cleared
            .active_file_path
            .as_deref()
            .expect("active log path must exist after clear"),
    );
    assert!(active_path.is_file());

    // 1. Single Debug line after Clear must flush immediately on plugin_read_log_file and appear in delta.
    assert!(core.log_event(
        LogLevel::Debug,
        LogSubsystem::Core,
        "post.clear.debug_read",
        &BTreeMap::new(),
        None,
    ));
    let delta = core
        .plugin_get_logs_since("app-log", cleared.latest_seq)
        .expect("delta after clear");
    assert!(
        !delta.reset,
        "post-clear cursor must receive incremental delta"
    );
    assert_eq!(delta.lines.len(), 1);
    assert_eq!(
        delta.lines[0].event.as_deref(),
        Some("post.clear.debug_read")
    );

    let read_after_debug = core
        .plugin_read_log_file("app-log", &cleared.active_file_name)
        .expect("read active log file");
    assert!(
        read_after_debug
            .lines
            .iter()
            .any(|line| line.event.as_deref() == Some("post.clear.debug_read")),
        "plugin_read_log_file must flush pending Debug lines before reading disk"
    );

    // 2. Pending Debug line must flush on plugin_list_log_files (updating on-disk size).
    let size_before_list = fs::metadata(&active_path).expect("metadata").len();
    assert!(core.log_event(
        LogLevel::Debug,
        LogSubsystem::Core,
        "post.clear.debug_list",
        &BTreeMap::new(),
        None,
    ));
    let listed = core
        .plugin_list_log_files("app-log")
        .expect("list log files");
    let active_summary = listed
        .iter()
        .find(|entry| entry.is_active)
        .expect("active summary");
    assert!(
        active_summary.size_bytes > size_before_list,
        "plugin_list_log_files must flush pending Debug lines so size_bytes reflects buffered writes"
    );

    // 3. Pending Debug line must flush on plugin_resolve_log_directory ("Open folder").
    assert!(core.log_event(
        LogLevel::Debug,
        LogSubsystem::Core,
        "post.clear.debug_reveal",
        &BTreeMap::new(),
        None,
    ));
    let resolved_dir = core
        .plugin_resolve_log_directory("app-log")
        .expect("resolve log directory");
    assert_eq!(resolved_dir, logs_dir);
    let disk_after_reveal = fs::read_to_string(&active_path).expect("read disk after reveal");
    assert!(
        disk_after_reveal.contains("post.clear.debug_reveal"),
        "plugin_resolve_log_directory must flush pending Debug lines before revealing folder"
    );

    // 4. Pending Debug line must flush on get_log_snapshot.
    assert!(core.log_event(
        LogLevel::Debug,
        LogSubsystem::Core,
        "post.clear.debug_snapshot",
        &BTreeMap::new(),
        None,
    ));
    let _ = core.get_log_snapshot();
    let disk_after_snapshot = fs::read_to_string(&active_path).expect("read disk after snapshot");
    assert!(
        disk_after_snapshot.contains("post.clear.debug_snapshot"),
        "get_log_snapshot must flush pending Debug lines to disk"
    );

    // 5. External deletion of active .log file must recover cleanly with @meta headers on next write.
    fs::remove_file(&active_path).expect("delete active log externally");
    assert!(core.log_event(
        LogLevel::Info,
        LogSubsystem::Core,
        "post.external.delete",
        &BTreeMap::new(),
        None,
    ));
    let disk_after_delete =
        fs::read_to_string(&active_path).expect("recreated log file must exist on disk");
    assert!(
        disk_after_delete.contains("@meta format=1"),
        "recreated log file after external delete must restore @meta headers"
    );
    assert!(
        disk_after_delete.contains("post.external.delete"),
        "next write after external delete must persist to disk"
    );
    assert_eq!(core.get_log_snapshot().disk_write_errors, 0);

    // 6. External atomic replacement (e.g., clearing file via editor save) must reopen new inode.
    let temp_empty = logs_dir.join(".editor-empty-swap.tmp");
    fs::write(&temp_empty, b"").expect("create empty swap file");
    fs::rename(&temp_empty, &active_path).expect("atomically replace active log with empty file");
    assert!(core.log_event(
        LogLevel::Info,
        LogSubsystem::Core,
        "post.external.atomic_clear",
        &BTreeMap::new(),
        None,
    ));
    let disk_after_atomic =
        fs::read_to_string(&active_path).expect("atomically replaced log file must read");
    assert!(
        disk_after_atomic.contains("@meta format=1"),
        "empty replaced log file must restore @meta headers before appending"
    );
    assert!(
        disk_after_atomic.contains("post.external.atomic_clear"),
        "next write after external atomic clear must persist to new inode"
    );
    assert_eq!(core.get_log_snapshot().disk_write_errors, 0);

    // 7. External replacement with a symlink must be refused without writing to victim.
    #[cfg(unix)]
    {
        let victim = vault_dir.join("victim.txt");
        fs::write(&victim, "UNTOUCHED\n").expect("seed victim");
        fs::remove_file(&active_path).expect("remove log before symlink");
        std::os::unix::fs::symlink(&victim, &active_path).expect("create symlink at log path");

        assert!(core.log_event(
            LogLevel::Info,
            LogSubsystem::Core,
            "must.not.follow.symlink",
            &BTreeMap::new(),
            None,
        ));
        assert_eq!(
            fs::read_to_string(&victim).expect("read victim"),
            "UNTOUCHED\n",
            "reopen guard must never follow symlink swap"
        );
        assert!(
            core.get_log_snapshot().disk_write_errors > 0,
            "symlink refusal must increment disk_write_errors"
        );
    }

    let _ = fs::remove_dir_all(&vault_dir);
}
