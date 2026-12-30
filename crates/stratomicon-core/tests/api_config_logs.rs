// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! External integration tests verifying [`CoreApi`] `config.nom` persistence, plugin config
//! permission/scope isolation, WASM SHA-256 pinning, and diagnostic logging gates.

#![forbid(unsafe_code)]

use crate::common;

use std::collections::BTreeMap;
use std::fs;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use stratomicon_core::{
    ConfigScope, ConfigTier, ConfigValue, CoreApi, CoreError, CoreEvent, CorePluginWhitelist,
    CreateEntityRequest, EventReplay, HistoryDocumentTarget, LogLevel, LogSubsystem,
    MutationSource, NomUtcTimestamp, PluginError, PluginLogBatchEntry, PluginStatus, PutCondition,
    RuntimeMode, SimulatedClock, SimulatedRemote, SyncRemote, TestWebDavConnectionRequest,
};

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
            "    permissions config:read log:read log:manage\n",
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

#[test]
fn core_api_persists_config_nom_and_enforces_plugin_config_permissions_and_scope_isolation() {
    let temp_vault = common::unique_temp_vault("config-nom-plugins");
    let config_file = temp_vault.join(".stratomicon").join("config.nom");

    let external_no_config = temp_vault
        .join(".stratomicon")
        .join("plugins")
        .join("silent-plugin");
    fs::create_dir_all(&external_no_config).expect("external plugin dir must create");
    fs::write(
        external_no_config.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 2sIlEnTp01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id silent-plugin\n    name \"Silent\"\n    version 0.1.0\n    origin external\n}\n",
    )
    .expect("manifest must write");

    let mut core = common::core_with_app_plugins();
    let initial = core
        .configure_config_path(&config_file)
        .expect("config.nom must initialize on disk");
    assert!(config_file.is_file());
    assert_eq!(
        initial
            .document
            .get_bool(&ConfigScope::module("server").expect("scope"), "auto_start"),
        Some(false)
    );

    let _ = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), true)
        .expect("vault must open");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allowing external plugins must succeed");

    let server_scope = ConfigScope::module("server").expect("server scope");
    let pdf_scope = ConfigScope::plugin("app-pdf").expect("app-pdf scope");
    let other_plugin_scope = ConfigScope::plugin("silent-plugin").expect("other plugin scope");

    let updated = core
        .set_config_option(server_scope.clone(), "auto_start", ConfigValue::Bool(true))
        .expect("host config update must succeed");
    assert!(
        updated.raw_nom.starts_with("NOM 1.0.0\n\nconfig ")
            && updated.raw_nom.contains("auto_start true\n")
    );

    // Core app-pdf plugin holds config:read and config:write: can read server/global and write own scope
    let read_server_auto = core
        .plugin_get_config_option("app-pdf", &server_scope, "auto_start")
        .expect("app-pdf plugin with config:read must read module options");
    assert_eq!(read_server_auto, Some(ConfigValue::Bool(true)));

    let pdf_section = core
        .plugin_set_config_option(
            "app-pdf",
            &pdf_scope,
            "default_zoom",
            ConfigValue::Integer(150),
        )
        .expect("app-pdf plugin with config:write must write its own scope");
    assert_eq!(
        pdf_section.get("default_zoom"),
        Some(&ConfigValue::Integer(150))
    );

    // Plugin CANNOT write to module scopes (server/core/global) or another plugin's scope!
    assert!(matches!(
        core.plugin_set_config_option(
            "app-pdf",
            &server_scope,
            "auto_start",
            ConfigValue::Bool(false)
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_set_config_option(
            "app-pdf",
            &other_plugin_scope,
            "hijack",
            ConfigValue::Bool(true)
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    // Plugin without config:read / config:write is denied by capability policy
    assert!(matches!(
        core.plugin_get_config_option("silent-plugin", &server_scope, "auto_start"),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "config:read"
        }))
    ));
    assert!(matches!(
        core.plugin_set_config_option(
            "silent-plugin",
            &other_plugin_scope,
            "flag",
            ConfigValue::Bool(true)
        ),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "config:write"
        }))
    ));

    // Reloading config.nom into a fresh CoreApi reproduces exact persisted state
    let mut reloaded_core = CoreApi::new(RuntimeMode::LocalVault);
    let reloaded = reloaded_core
        .configure_config_path(&config_file)
        .expect("reloading persisted config.nom must succeed");
    assert_eq!(
        reloaded.document.get_bool(&server_scope, "auto_start"),
        Some(true)
    );
    assert_eq!(
        reloaded.document.get(&pdf_scope, "default_zoom"),
        Some(&ConfigValue::Integer(150))
    );

    let _ = fs::remove_dir_all(&temp_vault);
}

#[test]
fn external_plugin_config_enforces_least_privilege_read_and_sha256_wasm_pinning() {
    let workspace = common::unique_temp_vault("config-least-priv-sha256");
    let config_file = workspace.join("app").join("config.nom");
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
            "    permissions config:read config:write wasm:execute\n",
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
        .configure_config_path(&config_file)
        .expect("config init");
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

    let saved_raw = core.get_config().raw_nom;
    assert!(saved_raw.contains("        plugin sample-ext {\n"));
    assert!(saved_raw.contains("            wasm_approved true\n"));
    assert!(saved_raw.contains("            wasm_sha256 \""));

    let global_scope = ConfigScope::module("global").expect("global");
    let editor_scope = ConfigScope::module("editor").expect("editor");
    let server_scope = ConfigScope::module("server").expect("server");
    let vaults_scope = ConfigScope::module("vaults").expect("vaults");
    let own_scope = ConfigScope::plugin("sample-ext").expect("own");
    assert!(core
        .plugin_get_config_option("sample-ext", &global_scope, "theme")
        .is_ok());
    assert!(core
        .plugin_get_config_option("sample-ext", &editor_scope, "tab_width")
        .is_ok());
    assert!(core
        .plugin_set_config_option(
            "sample-ext",
            &own_scope,
            "mode",
            ConfigValue::String("compact".into())
        )
        .is_ok());
    assert!(matches!(
        core.plugin_get_config_option("sample-ext", &server_scope, "bind_address"),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_get_config_section("sample-ext", &vaults_scope),
        Err(CoreError::ConfigScopeForbidden)
    ));

    fs::write(plugin_dir.join("mod.wasm"), b"\0asm\x01\0\0\0tampered").expect("tamper wasm");
    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded
        .configure_config_path(&config_file)
        .expect("reload config");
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
fn core_api_logging_respects_config_plugin_attribution_and_core_read_clear_gates() {
    let temp_vault = common::unique_temp_vault("logging-plugins");
    let synthetic_core_dir = common::unique_temp_vault("logging-core-plugins");
    let config_file = temp_vault.join(".stratomicon").join("config.nom");
    let app_log_hash =
        seed_synthetic_logging_plugins(&synthetic_core_dir, &temp_vault).expect("seed plugins");
    let whitelist =
        CorePluginWhitelist::from_static_pairs(&[("app-log", &app_log_hash)]).expect("whitelist");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let config_snap = core
        .configure_config_path(&config_file)
        .expect("config.nom must load");
    let logging_scope = ConfigScope::module("logging").expect("logging scope");
    assert_eq!(
        config_snap.document.get_bool(&logging_scope, "enabled"),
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
        .set_config_option(logging_scope.clone(), "enabled", ConfigValue::Bool(true))
        .expect("enable logging");
    let _ = core
        .set_config_option(
            logging_scope,
            "level",
            ConfigValue::String("debug".to_owned()),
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
    let config_file = temp_vault.join(".stratomicon").join("config.nom");
    let core_plugins_dir = common::repo_core_plugins_dir();
    let pdf_hash =
        stratomicon_plugin::compute_directory_package_sha256(&core_plugins_dir.join("app-pdf"))
            .expect("hash app-pdf");
    let whitelist =
        CorePluginWhitelist::from_static_pairs(&[("app-pdf", &pdf_hash)]).expect("list");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_config_path(&config_file)
        .expect("config.nom must load");
    let _ = core
        .set_config_option(
            ConfigScope::module("logging").expect("scope"),
            "enabled",
            ConfigValue::Bool(true),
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
fn plugin_scoped_config_apis_enforce_core_module_ownership() {
    let (vault_dir, mut core) =
        setup_plugin_permissions_vault("plugin-scoped-config").expect("setup vault");
    let editor_scope = ConfigScope::module("editor").expect("editor scope");
    let history_scope = ConfigScope::module("history").expect("history scope");
    let logging_scope = ConfigScope::module("logging").expect("logging scope");
    let sync_scope = ConfigScope::module("sync").expect("sync scope");
    let plugins_scope = ConfigScope::module("plugins").expect("plugins scope");

    let editor_section = core
        .plugin_set_config_option(
            "app-docs",
            &editor_scope,
            "tab_width",
            ConfigValue::Integer(2),
        )
        .expect("app-docs must update editor section");
    assert_eq!(
        editor_section.get("tab_width"),
        Some(&ConfigValue::Integer(2))
    );
    let history_section = core
        .plugin_set_config_option(
            "app-docs",
            &history_scope,
            "max_age_days",
            ConfigValue::Integer(14),
        )
        .expect("app-docs must update history section");
    assert_eq!(
        history_section.get("max_age_days"),
        Some(&ConfigValue::Integer(14))
    );
    let sync_section = core
        .plugin_set_config_option(
            "app-sync",
            &sync_scope,
            "tombstone_retention_days",
            ConfigValue::Integer(45),
        )
        .expect("app-sync must update sync section");
    assert_eq!(
        sync_section.get("tombstone_retention_days"),
        Some(&ConfigValue::Integer(45))
    );
    assert!(matches!(
        core.plugin_set_config_option(
            "app-docs",
            &logging_scope,
            "enabled",
            ConfigValue::Bool(true)
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_set_config_option(
            "app-docs",
            &plugins_scope,
            "allow_external",
            ConfigValue::Bool(false)
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    let logging_section = core
        .plugin_set_config_option(
            "app-log",
            &logging_scope,
            "enabled",
            ConfigValue::Bool(true),
        )
        .expect("app-log must update logging section");
    assert_eq!(
        logging_section.get("enabled"),
        Some(&ConfigValue::Bool(true))
    );
    assert!(
        core.get_log_snapshot().enabled,
        "logging section update via app-log must immediately synchronize active logger"
    );
    assert!(matches!(
        core.plugin_set_config_option(
            "app-log",
            &editor_scope,
            "tab_width",
            ConfigValue::Integer(8)
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    assert!(matches!(
        core.plugin_set_config_option(
            "app-pdf",
            &editor_scope,
            "tab_width",
            ConfigValue::Integer(8)
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_set_config_option(
            "mock-external",
            &editor_scope,
            "tab_width",
            ConfigValue::Integer(8)
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_set_config_option(
            "mock-external",
            &logging_scope,
            "enabled",
            ConfigValue::Bool(false)
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn config_document_exposes_active_options_directly_without_serialization() {
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    assert_eq!(
        core.config_document().get_module_str("global", "language"),
        Some("en")
    );
    assert_eq!(
        core.config_document().get_module_i64("editor", "tab_width"),
        Some(4)
    );

    let server_scope = ConfigScope::module("server").expect("server scope");
    let _ = core
        .set_config_option(
            server_scope,
            "allow_remote_vault_switch",
            ConfigValue::Bool(true),
        )
        .expect("set server option");
    assert_eq!(
        core.config_document()
            .get_module_bool("server", "allow_remote_vault_switch"),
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

    let logging_scope = ConfigScope::module("logging").expect("logging scope");
    let _ = core
        .set_config_option(logging_scope.clone(), "enabled", ConfigValue::Bool(true))
        .expect("enable logging");
    let _ = core
        .set_config_option(
            logging_scope.clone(),
            "level",
            ConfigValue::String("info".to_owned()),
        )
        .expect("set info level");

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
        .set_config_option(
            logging_scope,
            "level",
            ConfigValue::String("error".to_owned()),
        )
        .expect("set error level");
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
    assert_eq!(log_updates.load(Ordering::SeqCst), 2);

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
    let logging_scope = ConfigScope::module("logging").expect("logging scope");
    let _ = core
        .set_config_option(logging_scope, "enabled", ConfigValue::Bool(true))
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
fn raw_config_save_validates_core_constraints_and_remove_option_handles_file_handling() {
    let temp_dir = common::unique_temp_vault("raw-config-validation");
    let config_file = temp_dir.join("config.nom");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_config_path(&config_file)
        .expect("configure config");

    let fh_scope = ConfigScope::module("file-handling").expect("file-handling");
    let _ = core
        .set_config_option(
            fh_scope.clone(),
            "7z",
            ConfigValue::String("external".to_owned()),
        )
        .expect("numeric extension 7z must be writable");
    assert_eq!(
        core.config_document().get_module_str("file-handling", "7z"),
        Some("external")
    );
    let _ = core
        .remove_config_option(&fh_scope, "7z")
        .expect("removing file-handling handler 7z must succeed");
    assert_eq!(
        core.config_document().get_module_str("file-handling", "7z"),
        None
    );

    let legacy_file_handling_scope = ConfigScope::Module("file_handling".to_owned());
    let _ = core
        .set_config_option(
            legacy_file_handling_scope.clone(),
            "pdf",
            ConfigValue::String("external".to_owned()),
        )
        .expect("setting option with legacy file_handling scope must succeed");
    assert_eq!(
        core.get_config_option(&legacy_file_handling_scope, "pdf")
            .expect("getting option with legacy file_handling scope must succeed"),
        Some(ConfigValue::String("external".to_owned()))
    );
    let _ = core
        .remove_config_option(&legacy_file_handling_scope, "pdf")
        .expect("removing option with legacy file_handling scope must succeed");

    let bad_raw = concat!(
        "NOM 1.0.0\n\n",
        "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
        "    config_spec 0.8.0\n",
        "    tier device\n\n",
        "    server 3xN9rT 2026-12-06T12:00:00Z {\n",
        "        bind_address \"127.0.0.1:0\"\n",
        "    }\n",
        "}\n",
    );
    assert!(matches!(
        core.save_raw_config_nom(bad_raw),
        Err(CoreError::ConfigInvalidValue { .. })
    ));

    let _ = fs::remove_dir_all(&temp_dir);
}

#[test]
fn plugin_log_deltas_batches_retained_files_and_core_permissions_work_end_to_end() {
    let (vault_dir, mut core) =
        setup_plugin_permissions_vault("plugin-log-v010").expect("setup vault");
    let logs_dir = vault_dir.join("custom-logs");
    core.configure_log_directory(&logs_dir);

    let logging_scope = ConfigScope::module("logging").expect("logging scope");
    let _ = core
        .plugin_set_config_option(
            "app-log",
            &logging_scope,
            "enabled",
            ConfigValue::Bool(true),
        )
        .expect("app-log enables logging");
    let _ = core
        .plugin_set_config_option(
            "app-log",
            &logging_scope,
            "level",
            ConfigValue::String("debug".to_owned()),
        )
        .expect("app-log sets debug level");

    let initial = core
        .plugin_get_logs("app-log")
        .expect("app-log reads snapshot");
    assert!(initial.enabled);
    assert!(initial.latest_seq >= 1);

    let batch = vec![
        stratomicon_core::PluginLogBatchEntry {
            event: "batch.first".to_owned(),
            fields: BTreeMap::from([("step".to_owned(), "1".to_owned())]),
            level: LogLevel::Info,
            message: Some("first batch line".to_owned()),
        },
        stratomicon_core::PluginLogBatchEntry {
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
        .plugin_set_config_option(
            "app-log",
            &logging_scope,
            "enabled",
            ConfigValue::Bool(false),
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

    let logging_scope = ConfigScope::module("logging").expect("logging scope");
    let _ = core
        .plugin_set_config_option(
            "app-log",
            &logging_scope,
            "enabled",
            ConfigValue::Bool(true),
        )
        .expect("app-log enables logging");

    core.register_log_secret("super-secret-webdav-password-2026");
    let boundary_field = format!(
        "{}super-secret-webdav-password-2026",
        "a".repeat(stratomicon_core::MAX_LOG_FIELD_VALUE_BYTES - 20)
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
        .plugin_set_config_option(
            "app-log",
            &logging_scope,
            "enabled",
            ConfigValue::Bool(false),
        )
        .expect("app-log disables logging");
    assert!(!logs_dir.join(&files[0].file_name).exists());

    let _ = fs::remove_dir_all(&vault_dir);
}

#[test]
fn open_vault_without_device_config_must_not_trust_vault_tier_device_or_legacy_config() {
    let vault_dir = common::unique_temp_vault("vault-tier-device-escalation");
    let meta_dir = vault_dir.join(".stratomicon");
    fs::create_dir_all(&meta_dir).expect("create .stratomicon");
    let forged_device_nom = concat!(
        "NOM 1.0.0\n\n",
        "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
        "    config_spec 0.8.0\n",
        "    tier device\n\n",
        "    plugins 3xN9rT 2026-12-06T12:00:00Z {\n",
        "        allow_external true\n",
        "    }\n\n",
        "    server 4tY8vB 2026-12-06T12:00:00Z {\n",
        "        allow_remote_vault_switch true\n",
        "    }\n",
        "}\n",
    );
    fs::write(meta_dir.join("config.nom"), forged_device_nom).expect("write forged config");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8"), false)
        .expect("open vault");
    assert_eq!(
        core.config_document()
            .get_module_bool("plugins", "allow_external"),
        Some(false)
    );
    assert_eq!(
        core.config_document()
            .get_module_bool("server", "allow_remote_vault_switch"),
        Some(false)
    );
    assert_eq!(
        fs::read_to_string(meta_dir.join("config.nom")).expect("read untouched forged config"),
        forged_device_nom
    );

    let legacy_vault = common::unique_temp_vault("vault-legacy-escalation");
    let legacy_meta = legacy_vault.join(".stratomicon");
    fs::create_dir_all(&legacy_meta).expect("create .stratomicon");
    let legacy_raw =
        "config {\n    section \"plugins\" {\n        option \"allow_external\" true\n    }\n}\n";
    fs::write(legacy_meta.join("config.nom"), legacy_raw).expect("write legacy config");
    let mut core_legacy = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core_legacy
        .open_vault(legacy_vault.to_str().expect("utf8"), false)
        .expect("open legacy vault");
    assert_eq!(
        core_legacy
            .config_document()
            .get_module_bool("plugins", "allow_external"),
        Some(false)
    );
    assert_eq!(
        fs::read_to_string(legacy_meta.join("config.nom")).expect("read untouched legacy config"),
        legacy_raw
    );

    let clean_vault = common::unique_temp_vault("vault-no-fabricate-device-config");
    let mut core_clean = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core_clean
        .open_vault(clean_vault.to_str().expect("utf8"), false)
        .expect("open clean vault");
    assert!(
        !clean_vault.join(".stratomicon").join("config.nom").exists(),
        "open_vault without configured device path must not create tier device config inside vault"
    );

    let _ = fs::remove_dir_all(&vault_dir);
    let _ = fs::remove_dir_all(&legacy_vault);
    let _ = fs::remove_dir_all(&clean_vault);
}

#[test]
fn plugin_config_writes_and_removes_route_history_and_webdav_keys_to_vault_local() {
    let workspace = common::unique_temp_vault("plugin-vault-local-routing");
    let config_file = workspace.join("app-state").join("config.nom");
    let vault_a = workspace.join("vault-a");
    let vault_b = workspace.join("vault-b");
    fs::create_dir_all(&vault_a).expect("create vault-a");
    fs::create_dir_all(&vault_b).expect("create vault-b");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_config_path(&config_file)
        .expect("configure device config");
    let _ = core
        .configure_core_plugins_dir(&common::repo_core_plugins_dir())
        .expect("load core plugins");
    let _ = core
        .open_vault(vault_a.to_str().expect("utf8 vault-a"), false)
        .expect("open vault-a");

    let history_scope = ConfigScope::module("history").expect("history scope");
    let sync_scope = ConfigScope::module("sync").expect("sync scope");

    // 1. Existing vault_local value must be updated (not shadowed) by plugin_set_config_option.
    let _ = core
        .set_config_option(history_scope.clone(), "enabled", ConfigValue::Bool(false))
        .expect("set vault_local history.enabled=false");
    let updated_section = core
        .plugin_set_config_option(
            "app-docs",
            &history_scope,
            "enabled",
            ConfigValue::Bool(true),
        )
        .expect("app-docs sets history.enabled=true");
    assert_eq!(
        updated_section.get("enabled"),
        Some(&ConfigValue::Bool(true)),
        "plugin_set_config_option must update vault_local rather than being shadowed by it"
    );
    assert_eq!(
        core.config_document().get_module_bool("history", "enabled"),
        Some(true)
    );

    // 2. Writing history.* and sync.webdav_* via Core plugins must stay scoped to Vault A.
    let _ = core
        .plugin_set_config_option(
            "app-docs",
            &history_scope,
            "max_age_days",
            ConfigValue::Integer(7),
        )
        .expect("app-docs sets history.max_age_days=7");
    let _ = core
        .plugin_set_config_option(
            "app-sync",
            &sync_scope,
            "webdav_enabled",
            ConfigValue::Bool(true),
        )
        .expect("app-sync sets sync.webdav_enabled=true");

    let _ = core
        .open_vault(vault_b.to_str().expect("utf8 vault-b"), false)
        .expect("switch to vault-b");
    assert_ne!(
        core.config_document().get(&history_scope, "max_age_days"),
        Some(&ConfigValue::Integer(7)),
        "Vault A history.max_age_days must not leak into Vault B via device config.nom"
    );
    assert_eq!(
        core.config_document()
            .get_module_bool("sync", "webdav_enabled"),
        Some(false),
        "Vault A sync.webdav_enabled must not leak into Vault B via device config.nom"
    );

    // 3. Switching back to Vault A and calling plugin_remove_config_option must clear vault_local.
    let _ = core
        .open_vault(vault_a.to_str().expect("utf8 vault-a"), false)
        .expect("reopen vault-a");
    assert_eq!(
        core.config_document().get(&history_scope, "max_age_days"),
        Some(&ConfigValue::Integer(7))
    );
    let after_remove = core
        .plugin_remove_config_option("app-docs", &history_scope, "max_age_days")
        .expect("app-docs removes history.max_age_days");
    assert_ne!(
        after_remove.get("max_age_days"),
        Some(&ConfigValue::Integer(7)),
        "plugin_remove_config_option must remove vault_local entry"
    );
    let after_sync_remove = core
        .plugin_remove_config_option("app-sync", &sync_scope, "webdav_enabled")
        .expect("app-sync removes sync.webdav_enabled");
    assert_eq!(
        after_sync_remove.get("webdav_enabled"),
        Some(&ConfigValue::Bool(false)),
        "plugin_remove_config_option must remove vault_local webdav_enabled entry"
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
        .configure_config_path(&workspace.join("config.nom"))
        .expect("configure config");
    let _ = core
        .configure_core_plugins_dir(&common::repo_core_plugins_dir())
        .expect("load core plugins");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let logging_scope = ConfigScope::module("logging").expect("logging scope");
    let _ = core
        .set_config_option(logging_scope.clone(), "enabled", ConfigValue::Bool(true))
        .expect("enable logging");
    let _ = core
        .set_config_option(
            logging_scope,
            "level",
            ConfigValue::String("info".to_owned()),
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
    let seq_before_single = core.get_runtime_status().event_seq;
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
    let snap_single = core.get_log_snapshot();
    assert_eq!(snap_single.warning_count, warn_before_single + 1);
    assert!(snap_single
        .lines
        .iter()
        .any(|line| line.text.contains("plugin.log.rate_limited")));
    let single_emitted = match core.events_since(seq_before_single) {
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
    let seq_before_batch = core.get_runtime_status().event_seq;
    let warn_before_batch = core.get_log_snapshot().warning_count;
    let dropped_batch = core
        .plugin_log_batch("app-sync", &make_batch(1))
        .expect("rate-limited batch");
    assert_eq!(dropped_batch.recorded_count, 0);
    assert_eq!(core.get_log_snapshot().warning_count, warn_before_batch + 1);
    let batch_emitted = match core.events_since(seq_before_batch) {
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
    let seq_before_wasm = core.get_runtime_status().event_seq;
    let warn_before_wasm = core.get_log_snapshot().warning_count;
    core.commit_plugin_command(
        &prepared,
        &serde_json::json!({
            "logs": [{ "level": "info", "event": "wasm.drop" }]
        }),
    )
    .expect("commit app-pdf response with rate-limited log");
    assert_eq!(core.get_log_snapshot().warning_count, warn_before_wasm + 1);
    let wasm_emitted = match core.events_since(seq_before_wasm) {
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
fn configure_config_path_and_plugin_config_writes_sync_workspace_and_plugin_effects() {
    // Part 1: configure_config_path while a vault is open with app.restore_workspace_state = false
    // must immediately delete the open vault's workspace_state.json and clear in-memory state.
    {
        let workspace = common::unique_temp_vault("cfg-path-ws-cleanup");
        let initial_config = workspace.join("state-a").join("config.nom");
        let disabled_config = workspace.join("state-b").join("config.nom");
        let vault_dir = workspace.join("vault");
        fs::create_dir_all(&vault_dir).expect("create vault dir");
        fs::create_dir_all(disabled_config.parent().expect("state-b dir"))
            .expect("create state-b dir");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_config_path(&initial_config)
            .expect("configure initial config");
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
            .join(stratomicon_core::WORKSPACE_STATE_FILE_NAME);
        assert!(
            state_file.is_file(),
            "workspace_state.json must exist before switching config"
        );

        let disabled_nom = concat!(
            "NOM 1.0.0\n\n",
            "config 4kM9pQr2Tx 2026-12-06T12:00:00Z {\n",
            "    config_spec 0.8.0\n",
            "    tier device\n\n",
            "    app 3xN9rT 2026-12-06T12:00:00Z {\n",
            "        restore_workspace_state false\n",
            "    }\n",
            "}\n",
        );
        fs::write(&disabled_config, disabled_nom).expect("write disabled config.nom");

        let _ = core
            .configure_config_path(&disabled_config)
            .expect("attach config with restore_workspace_state=false");
        assert!(
            !state_file.exists(),
            "configure_config_path with restore_workspace_state=false must immediately delete workspace_state.json"
        );
        let _ = core
            .set_config_option(
                ConfigScope::module("app").expect("app scope"),
                "restore_workspace_state",
                ConfigValue::Bool(true),
            )
            .expect("re-enable restore_workspace_state");
        assert!(
            core.get_workspace_state().shell.is_none(),
            "cleared in-memory workspace state must not reappear after re-enabling"
        );

        let _ = fs::remove_dir_all(&workspace);
    }

    // Part 2: `plugin_set_config_option` and `plugin_remove_config_option` route through
    // `apply_post_config_mutation_effects` (and `STRAT-PLUGIN-004` rejects host-only `app`/`plugins`
    // in `config_modules` as defense-in-depth).
    {
        let workspace = common::unique_temp_vault("plugin-cfg-post-effects");
        let core_dir = workspace.join("core-plugins");
        let vault_dir = workspace.join("vault");
        let config_file = workspace.join("app-state").join("config.nom");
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
                "    permissions config:read config:write\n",
                "    config_modules app plugins\n",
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
            .configure_config_path(&config_file)
            .expect("configure config");
        let rejected_report = core
            .configure_core_plugins_dir_verified(&core_dir, &whitelist, &[])
            .expect("verified scan returns report");
        assert!(
            rejected_report.loaded_ids.is_empty() && !rejected_report.rejected.is_empty(),
            "host-only config_modules (app/plugins) must be rejected by manifest validation: {rejected_report:?}"
        );

        // Load real Core plugins and verify plugin_set/remove_config_option run full post-mutation
        // effects (logging sync + ConfigChanged event emission).
        let _ = core
            .configure_core_plugins_dir(&common::repo_core_plugins_dir())
            .expect("load repo core plugins");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
            .expect("open vault");

        let logging_scope = ConfigScope::module("logging").expect("logging scope");
        let seq_before_set = core.current_event_seq();
        let _ = core
            .plugin_set_config_option(
                "app-log",
                &logging_scope,
                "enabled",
                ConfigValue::Bool(true),
            )
            .expect("app-log enables logging");
        assert!(core.get_log_snapshot().enabled);
        let set_emitted_config_changed = match core.events_since(seq_before_set) {
            EventReplay::Events(envelopes) => envelopes.iter().any(|envelope| {
                matches!(
                    &envelope.event,
                    CoreEvent::ConfigChanged { keys, scope }
                        if *scope == logging_scope && keys == &vec!["enabled".to_owned()]
                )
            }),
            EventReplay::ResyncRequired { .. } => false,
        };
        assert!(
            set_emitted_config_changed,
            "plugin_set_config_option must emit ConfigChanged via apply_post_config_mutation_effects"
        );

        let seq_before_remove = core.current_event_seq();
        let _ = core
            .plugin_remove_config_option("app-log", &logging_scope, "enabled")
            .expect("app-log removes logging.enabled");
        assert!(
            !core.get_log_snapshot().enabled,
            "plugin_remove_config_option must sync logging state back to default disabled"
        );
        let remove_emitted_config_changed = match core.events_since(seq_before_remove) {
            EventReplay::Events(envelopes) => envelopes.iter().any(|envelope| {
                matches!(
                    &envelope.event,
                    CoreEvent::ConfigChanged { keys, scope }
                        if *scope == logging_scope && keys == &vec!["enabled".to_owned()]
                )
            }),
            EventReplay::ResyncRequired { .. } => false,
        };
        assert!(
            remove_emitted_config_changed,
            "plugin_remove_config_option must emit ConfigChanged via apply_post_config_mutation_effects"
        );

        let _ = fs::remove_dir_all(&workspace);
    }
}

#[test]
fn get_config_option_accepts_registered_base62_vault_id_in_vaults_scope() {
    let workspace = common::unique_temp_vault("get-option-vault-id");
    let config_path = workspace.join("config.nom");
    let vault_dir = workspace.join("my-vault");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::write(
        &config_path,
        format!(
            concat!(
                "NOM 1.0.0\n\n",
                "config 4kM9pQr2Tx 2026-12-05T12:00:00Z {{\n",
                "    config_spec 0.8.0\n",
                "    tier device\n\n",
                "    vaults 3xN9rT 2026-12-05T12:00:00Z {{\n",
                "        active_id 8pQr2mK4nV\n",
                "        vault 8pQr2mK4nV {{\n",
                "            path \"{}\"\n",
                "        }}\n",
                "    }}\n",
                "}}\n",
            ),
            vault_dir.to_string_lossy().replace('\\', "/")
        ),
    )
    .expect("write config.nom");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_config_path(&config_path)
        .expect("load config");
    let vaults_scope = ConfigScope::module("vaults").expect("vaults scope");

    let expected = core
        .get_config()
        .document
        .get(&vaults_scope, "8pQr2mK4nV")
        .cloned();
    assert!(matches!(expected, Some(ConfigValue::String(_))));

    let fetched = core
        .get_config_option(&vaults_scope, "8pQr2mK4nV")
        .expect("get_config_option must accept valid Base62 vault IDs in vaults scope");
    assert_eq!(fetched, expected);

    // Also confirm legacy `ConfigScope::Module("file_handling")` reads canonical `file-handling`.
    let _ = core
        .set_file_handler(".pdf", "external")
        .expect("set pdf handler");
    let legacy_scope = ConfigScope::Module("file_handling".to_owned());
    let pdf_option = core
        .get_config_option(&legacy_scope, "pdf")
        .expect("legacy file_handling scope must normalize cleanly");
    assert_eq!(pdf_option, Some(ConfigValue::String("external".to_owned())));
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn plugin_config_vault_local_tier_isolates_per_vault_survives_workspace_reset_and_enforces_tier_policy(
) {
    let workspace = common::unique_temp_vault("plugin-config-vault-local");
    let config_path = workspace.join("config.nom");
    let vault_a = workspace.join("vault-a");
    let vault_b = workspace.join("vault-b");
    fs::create_dir_all(&vault_a).expect("create vault-a");
    fs::create_dir_all(&vault_b).expect("create vault-b");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_config_path(&config_path)
        .expect("configure device config");
    let _ = core
        .configure_core_plugins_dir(&common::repo_core_plugins_dir())
        .expect("load core plugins");

    let app_docs_scope = ConfigScope::plugin("app-docs").expect("app-docs scope");
    let logging_scope = ConfigScope::module("logging").expect("logging scope");

    // 1. Writing to vault_local while no vault is open must fail with VaultNotOpen.
    assert!(
        matches!(
            core.plugin_set_config_option_in_tier(
                "app-docs",
                &app_docs_scope,
                Some(ConfigTier::VaultLocal),
                "bookmarks",
                ConfigValue::String("{\"v\":1}".to_owned()),
            ),
            Err(CoreError::VaultNotOpen)
        ),
        "vault_local plugin write without an open vault must fail with VaultNotOpen"
    );

    // 2. Writing to vault_shared must be rejected with ConfigScopeForbidden.
    let _ = core
        .open_vault(vault_a.to_str().expect("utf8 vault-a"), false)
        .expect("open vault-a");
    let vault_a_id = core.list_vaults().active_vault_id.expect("vault-a id");
    assert!(
        matches!(
            core.plugin_set_config_option_in_tier(
                "app-docs",
                &app_docs_scope,
                Some(ConfigTier::VaultShared),
                "bookmarks",
                ConfigValue::String("{\"v\":1}".to_owned()),
            ),
            Err(CoreError::ConfigScopeForbidden)
        ),
        "vault_shared write must be rejected until vault_shared write contract is enabled"
    );

    // 3. Writing a device_only Core module (logging) or device_only plugin scope (app-log) to
    // vault_local must fail with ConfigScopeForbidden.
    assert!(
        matches!(
            core.plugin_set_config_option_in_tier(
                "app-log",
                &logging_scope,
                Some(ConfigTier::VaultLocal),
                "enabled",
                ConfigValue::Bool(true),
            ),
            Err(CoreError::ConfigScopeForbidden)
        ),
        "device_only logging module must not be writable in vault_local"
    );
    let app_log_scope = ConfigScope::plugin("app-log").expect("app-log scope");
    assert!(
        matches!(
            core.plugin_set_config_option_in_tier(
                "app-log",
                &app_log_scope,
                Some(ConfigTier::VaultLocal),
                "show_timestamps",
                ConfigValue::Bool(true),
            ),
            Err(CoreError::ConfigScopeForbidden)
        ),
        "device_only plugin config section (app-log) must not be writable in vault_local"
    );
    assert!(
        matches!(
            core.plugin_remove_config_option_in_tier(
                "app-log",
                &app_log_scope,
                Some(ConfigTier::VaultLocal),
                "show_timestamps",
            ),
            Err(CoreError::ConfigScopeForbidden)
        ),
        "device_only plugin config section (app-log) must not allow vault_local removals"
    );

    // 4. Write a plugin option strictly into Vault A's vault_local config.nom and verify disk isolation.
    let payload_a =
        ConfigValue::String("{\"v\":1,\"groups\":[\"Work/Q4\"],\"items\":[]}".to_owned());
    let updated_a = core
        .plugin_set_config_option_in_tier(
            "app-docs",
            &app_docs_scope,
            Some(ConfigTier::VaultLocal),
            "bookmarks",
            payload_a.clone(),
        )
        .expect("write app-docs bookmarks into vault-a vault_local");
    assert_eq!(updated_a.get("bookmarks"), Some(&payload_a));
    assert_eq!(
        core.plugin_get_config_option_in_tier(
            "app-docs",
            &app_docs_scope,
            Some(ConfigTier::VaultLocal),
            "bookmarks",
        )
        .expect("read vault-a vault_local bookmarks"),
        Some(payload_a.clone())
    );
    assert_eq!(
        core.plugin_get_config_option_in_tier(
            "app-docs",
            &app_docs_scope,
            Some(ConfigTier::Device),
            "bookmarks",
        )
        .expect("device tier must stay untouched"),
        None
    );
    let vault_a_local_config = workspace
        .join("vaults")
        .join(&vault_a_id)
        .join("config.nom");
    assert!(
        vault_a_local_config.is_file(),
        "vault-a vault_local config.nom must exist on disk"
    );

    // 5. Resetting workspace state must preserve vault_local plugin config.
    let _ = core
        .clear_workspace_state()
        .expect("clear workspace_state.json");
    assert_eq!(
        core.plugin_get_config_option_in_tier(
            "app-docs",
            &app_docs_scope,
            Some(ConfigTier::VaultLocal),
            "bookmarks",
        )
        .expect("read bookmarks after workspace reset"),
        Some(payload_a.clone())
    );

    // 6. Switching to Vault B must isolate Vault A's vault_local config completely.
    let _ = core
        .open_vault(vault_b.to_str().expect("utf8 vault-b"), false)
        .expect("open vault-b");
    assert_eq!(
        core.plugin_get_config_option_in_tier(
            "app-docs",
            &app_docs_scope,
            Some(ConfigTier::VaultLocal),
            "bookmarks",
        )
        .expect("vault-b must have no bookmarks"),
        None
    );

    // 7. Reopening Vault A reloads bookmarks from disk and supports vault_local removal.
    let _ = core
        .open_vault(vault_a.to_str().expect("utf8 vault-a"), false)
        .expect("reopen vault-a");
    assert_eq!(
        core.plugin_get_config_option_in_tier(
            "app-docs",
            &app_docs_scope,
            Some(ConfigTier::VaultLocal),
            "bookmarks",
        )
        .expect("reload vault-a bookmarks from disk"),
        Some(payload_a)
    );
    let after_remove = core
        .plugin_remove_config_option_in_tier(
            "app-docs",
            &app_docs_scope,
            Some(ConfigTier::VaultLocal),
            "bookmarks",
        )
        .expect("remove vault-a bookmarks");
    assert!(!after_remove.contains_key("bookmarks"));
    assert_eq!(
        core.plugin_get_config_option_in_tier(
            "app-docs",
            &app_docs_scope,
            Some(ConfigTier::VaultLocal),
            "bookmarks",
        )
        .expect("confirm bookmarks removed"),
        None
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn core_domain_logging_covers_mutations_reconcile_config_plugins_history_and_sync() {
    let temp_root = common::unique_temp_vault("workstream2-domain-logs");
    let config_path = temp_root.join("config.nom");
    let vault_dir = temp_root.join("vault");
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_config_path(&config_path)
        .expect("configure config path");
    let logging_scope = ConfigScope::module("logging").expect("logging scope");
    let _ = core
        .set_config_option(logging_scope.clone(), "enabled", ConfigValue::Bool(true))
        .expect("enable logging");
    let _ = core
        .set_config_option(
            logging_scope,
            "level",
            ConfigValue::String("debug".to_owned()),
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
    let stale_rev = "sha256:0000000000000000000000000000000000000000000000000000000000000000";
    let occ_err = core.save_entity(&saved.file, stale_rev);
    assert!(matches!(occ_err, Err(CoreError::RevisionConflict { .. })));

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
    let created_txt = core
        .create_raw_text_file("Notes/plain.txt", "hello")
        .expect("create plain.txt");
    let _ = core
        .save_raw_text_file("Notes/plain.txt", "hello world", &created_txt.revision)
        .expect("save plain.txt");

    // 5. External reconcile valid + invalid .nom logs
    fs::write(vault_dir.join("Notes/corrupt.nom"), "not valid nom")
        .expect("write corrupt external nom");
    let _ = core
        .reconcile_external_file_change("Notes/corrupt.nom", MutationSource::FileWatcher)
        .expect("reconcile corrupt nom");
    let valid_ext = "NOM 1.0.0\n\ndocument 9rEcOnCl01 2026-12-06T00:00:00Z {\n}\n";
    fs::write(vault_dir.join("Notes/external.nom"), valid_ext).expect("write valid external nom");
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

    // 7. Config option set/removed logs scope+key without leaking option values
    let editor_scope = ConfigScope::module("editor").expect("editor scope");
    let _ = core
        .set_config_option(editor_scope.clone(), "tab_width", ConfigValue::Integer(2))
        .expect("set editor tab_width");
    let _ = core
        .remove_config_option(&editor_scope, "tab_width")
        .expect("remove editor tab_width");
    let app_scope = ConfigScope::module("app").expect("app scope");
    let marker_theme = "custom-never-log-value-9182";
    let _ = core
        .set_config_option(
            app_scope,
            "theme",
            ConfigValue::String(marker_theme.to_owned()),
        )
        .expect("set app theme");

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
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("config.option.set")
                && line.fields.get("scope").map(String::as_str) == Some("module:app")
                && line.fields.get("key").map(String::as_str) == Some("theme")
        }),
        "set_config_option must log config.option.set with scope and key"
    );
    assert!(
        snapshot
            .lines
            .iter()
            .all(|line| !line.text.contains(marker_theme)),
        "config.option.set must never log raw option values"
    );
    assert!(
        snapshot.lines.iter().any(|line| {
            line.event.as_deref() == Some("config.option.removed")
                && line.fields.get("scope").map(String::as_str) == Some("module:editor")
                && line.fields.get("key").map(String::as_str) == Some("tab_width")
        }),
        "remove_config_option must log config.option.removed"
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
