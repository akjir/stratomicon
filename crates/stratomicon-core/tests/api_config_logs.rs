// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! External integration tests verifying [`CoreApi`] `config.nom` persistence, plugin config
//! permission/scope isolation, WASM SHA-256 pinning, and diagnostic logging gates.

#![forbid(unsafe_code)]

use crate::common;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use stratomicon_core::{
    ConfigScope, ConfigValue, CoreApi, CoreError, CoreEvent, CorePluginWhitelist, LogLevel,
    LogSubsystem, PluginError, PluginStatus, RuntimeMode,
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
            "    plugin_spec 0.4.0\n",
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
        "NOM 1.0.0\n\nplugin 5eXtNoTe01 2026-12-06T00:00:00Z {\n    plugin_spec 0.4.0\n    id ext-notes\n    name \"External notes\"\n    version 0.1.0\n    origin external\n}\n",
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
        "NOM 1.0.0\n\nplugin 2sIlEnTp01 2026-12-06T00:00:00Z {\n    plugin_spec 0.4.0\n    id silent-plugin\n    name \"Silent\"\n    version 0.1.0\n    origin external\n}\n",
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
    let pdf_scope = ConfigScope::plugin("pdf").expect("pdf scope");
    let other_plugin_scope = ConfigScope::plugin("silent-plugin").expect("other plugin scope");

    let updated = core
        .set_config_option(server_scope.clone(), "auto_start", ConfigValue::Bool(true))
        .expect("host config update must succeed");
    assert!(
        updated.raw_nom.starts_with("NOM 1.0.0\n\nconfig ")
            && updated.raw_nom.contains("auto_start true\n")
    );

    // Core pdf plugin holds config:read and config:write: can read server/global and write own scope
    let read_server_auto = core
        .plugin_get_config_option("pdf", &server_scope, "auto_start")
        .expect("pdf plugin with config:read must read module options");
    assert_eq!(read_server_auto, Some(ConfigValue::Bool(true)));

    let pdf_section = core
        .plugin_set_config_option("pdf", &pdf_scope, "default_zoom", ConfigValue::Integer(150))
        .expect("pdf plugin with config:write must write its own scope");
    assert_eq!(
        pdf_section.get("default_zoom"),
        Some(&ConfigValue::Integer(150))
    );

    // Plugin CANNOT write to module scopes (server/core/global) or another plugin's scope!
    assert!(matches!(
        core.plugin_set_config_option("pdf", &server_scope, "auto_start", ConfigValue::Bool(false)),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_set_config_option(
            "pdf",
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
            "    plugin_spec 0.4.0\n",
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
        stratomicon_plugin::compute_directory_package_sha256(&core_plugins_dir.join("pdf"))
            .expect("hash pdf");
    let whitelist = CorePluginWhitelist::from_static_pairs(&[("pdf", &pdf_hash)]).expect("list");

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
    assert_eq!(report.loaded_ids, vec!["pdf".to_owned()]);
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
        core.plugin_set_config_option("pdf", &editor_scope, "tab_width", ConfigValue::Integer(8)),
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
        core.plugin_list_log_files("pdf"),
        Err(CoreError::Plugin(PluginError::PermissionDenied { .. }))
    ));
    assert!(matches!(
        core.plugin_require_log_permission("mock-external", false),
        Err(CoreError::Plugin(
            PluginError::OriginMismatch | PluginError::PermissionDenied { .. }
        ))
    ));
    assert!(matches!(
        core.plugin_require_log_permission("pdf", true),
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
