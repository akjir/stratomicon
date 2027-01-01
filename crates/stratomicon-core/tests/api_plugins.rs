// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! External integration tests verifying [`CoreApi`] plugin discovery, exclusion, WASM/host
//! trust policy persistence, active plugin rulesets, and Core manifest schema conformance.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use stratomicon_core::{
    CoreApi, CoreError, CoreEvent, CorePluginWhitelist, EntityValidationStatus, EventReplay,
    LogLevel, OpenedVaultFile, PluginCodeAuditability, PluginError, PluginExecutionModel,
    PluginIsolationLevel, PluginOrigin, PluginPermission, PluginStatus, PluginTrustRequirement,
    RiskLevel, RulesetOrigin, RuntimeMode, SettingsBucket, SettingsReadView, SettingsScope,
    SettingsSectionBucket, SettingsValue, SettingsWriteOptions, UiRegion, WasmMode,
    LOCAL_SETTINGS_FILE_NAME, MAX_DEV_PLUGIN_DIRS,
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

fn seed_plugin_persistence_fixture(vault_dir: &Path) -> Result<(), Box<dyn std::error::Error>> {
    fs::create_dir_all(vault_dir)?;
    fs::write(
        vault_dir.join("manual.pdf"),
        "%PDF-1.5\n1 0 obj << /Type /Page >> endobj\ntrailer\n%%EOF\n",
    )?;

    let ext_req_wasm = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("req-wasm-ext");
    fs::create_dir_all(&ext_req_wasm)?;
    fs::write(
        ext_req_wasm.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 6rEqWaSm01 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id req-wasm-ext\n",
            "    name \"Required WASM tool\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions file:read wasm:execute\n",
            "    file_handler fh-reqw 2026-12-06T00:00:00Z {\n",
            "        extensions \".reqw\"\n",
            "        priority 100\n",
            "        mode view\n",
            "    }\n",
            "    wasm wasm-main 2026-12-06T00:00:00Z {\n",
            "        path \"tool.wasm\"\n",
            "        mode required\n",
            "        commands run\n",
            "    }\n",
            "}\n",
        ),
    )?;
    fs::write(ext_req_wasm.join("tool.wasm"), b"\0asm\x01\0\0\0")?;
    fs::write(vault_dir.join("sample.reqw"), b"payload")?;
    Ok(())
}

fn verify_mock_external_config_rollback_and_whitelist(
    core: &mut CoreApi,
    workspace: &Path,
    vault_plugins_dir: &Path,
    mock_source: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let own_scope = SettingsScope::plugin("mock-external")?;
    let saved_own = core.plugin_settings_set(
        "mock-external",
        &own_scope,
        "ping_count",
        SettingsValue::Int(1),
        SettingsWriteOptions::new(SettingsBucket::Device),
    )?;
    assert_eq!(
        saved_own.effective_entries.get("ping_count"),
        Some(&SettingsValue::Int(1))
    );
    assert!(matches!(
        core.plugin_settings_set(
            "mock-external",
            &SettingsScope::global("plugins")?,
            "allow_external",
            SettingsValue::Bool(false),
            SettingsWriteOptions::new(SettingsBucket::Device),
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    let disabled_plugins = core.set_allow_external_plugins(false)?;
    let mock_relocked = disabled_plugins
        .iter()
        .find(|descriptor| descriptor.id == "mock-external")
        .ok_or("mock-external missing when disabled by policy")?;
    assert_eq!(mock_relocked.status, PluginStatus::DisabledByExternalPolicy);
    assert!(!mock_relocked.active);
    assert!(matches!(
        core.read_plugin_asset("mock-external", "ui/mock-external.js"),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));

    let broken_dir = vault_plugins_dir.join("broken-external");
    fs::create_dir_all(&broken_dir)?;
    fs::write(broken_dir.join("plugin.nom"), "not_a_plugin { invalid")?;
    let enabled_with_broken = core.set_allow_external_plugins(true)?;
    let mock_after_resilient_enable = enabled_with_broken
        .iter()
        .find(|descriptor| descriptor.id == "mock-external")
        .ok_or("valid external plugin missing when broken sibling exists")?;
    assert_eq!(mock_after_resilient_enable.status, PluginStatus::Active);
    assert!(mock_after_resilient_enable.active);
    let runtime_with_broken = core.get_runtime_status();
    assert_eq!(runtime_with_broken.external_plugin_errors.len(), 1);
    assert_eq!(
        runtime_with_broken.external_plugin_errors[0].candidate_name,
        "broken-external"
    );
    assert!(runtime_with_broken.external_plugin_errors[0]
        .reason
        .contains("broken-external"));
    let _ = fs::remove_dir_all(&broken_dir);
    let _ = core.set_allow_external_plugins(false)?;

    assert!(core.close_vault());
    assert_eq!(core.get_runtime_status().external_plugins_path, None);
    assert_eq!(core.get_runtime_status().external_plugin_errors, Vec::new());

    let spoofed_core_dir = workspace.join("spoofed-core");
    copy_directory_tree(mock_source, &spoofed_core_dir.join("mock-external"))?;
    let whitelist = CorePluginWhitelist::new();
    let report = core.configure_core_plugins_dir_verified(&spoofed_core_dir, &whitelist, &[])?;
    assert_eq!(report.loaded_ids, Vec::<String>::new());
    assert!(report.rejected.iter().any(|entry| {
        entry.plugin_id == "mock-external" && entry.reason_code == "core_plugin_not_whitelisted"
    }));
    Ok(())
}

fn verify_reloaded_plugin_persistence(
    config_file: &Path,
    core_plugins_dir: &Path,
    vault_dir: &Path,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded.configure_settings_path(config_file)?;
    reloaded.configure_core_plugins_dir(core_plugins_dir)?;
    let vault_path_str = vault_dir.to_str().ok_or("utf8 vault path")?;
    let _ = reloaded.open_vault(vault_path_str, false)?;

    let reloaded_plugins = reloaded.list_plugins();
    let reloaded_pdf = reloaded_plugins
        .iter()
        .find(|entry| entry.id == "app-pdf")
        .ok_or("reloaded app-pdf missing")?;
    assert!(!reloaded_pdf.enabled);
    assert!(!reloaded_pdf.active);
    assert_eq!(reloaded_pdf.status, PluginStatus::Disabled);

    let reloaded_ext = reloaded_plugins
        .iter()
        .find(|entry| entry.id == "req-wasm-ext")
        .ok_or("reloaded external plugin missing")?;
    assert_eq!(reloaded_ext.status, PluginStatus::DisabledByWasm);
    assert!(!reloaded_ext.active);

    let plugins_scope = SettingsScope::global("plugins")?;
    assert!(matches!(
        reloaded.settings_set(
            &plugins_scope,
            "wasm_enabled",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::Device),
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    let _ = reloaded.set_global_wasm_enabled(true)?;
    let restored_ext = reloaded
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "req-wasm-ext")
        .ok_or("restored external plugin missing")?;
    assert!(restored_ext.active);
    assert_eq!(restored_ext.status, PluginStatus::Active);
    Ok(())
}

#[test]
fn core_api_loads_external_vault_plugins_and_enforces_wasm_trust_policy() {
    let temp_vault = common::unique_temp_vault("external-plugins");

    let external_dir = temp_vault
        .join(".stratomicon")
        .join("plugins")
        .join("custom-wasm");
    fs::create_dir_all(&external_dir).expect("external plugin dir must create");
    fs::write(
        external_dir.join("plugin.nom"),
        r#"NOM 1.0.0

plugin 1cUsTwSm01 2026-12-06T00:00:00Z {
    plugin_spec 0.5.0
    id custom-wasm
    name "Custom WASM"
    version 0.1.0
    origin external
    permissions wasm:execute

    wasm wasm-main 2026-12-06T00:00:00Z {
        path "custom.wasm"
        mode optional
        commands ping
    }
}
"#,
    )
    .expect("external manifest must write");
    fs::write(external_dir.join("custom.wasm"), b"\0asm\x01\0\0\0").expect("dummy wasm must write");

    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), true)
        .expect("vault must open and scan external plugins");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allowing external plugins must succeed");

    let plugins = core.list_plugins();
    let pdf_plugin = plugins
        .iter()
        .find(|entry| entry.id == "app-pdf")
        .expect("core app-pdf plugin must be listed");
    assert_eq!(pdf_plugin.origin, PluginOrigin::Core);
    assert_eq!(pdf_plugin.risk_level, RiskLevel::High);
    assert_eq!(pdf_plugin.status, PluginStatus::Active);
    assert!(pdf_plugin.wasm_enabled);

    let external_plugin = plugins
        .iter()
        .find(|entry| entry.id == "custom-wasm")
        .expect("external plugin must be listed");
    assert_eq!(external_plugin.origin, PluginOrigin::External);
    assert_eq!(external_plugin.risk_level, RiskLevel::High);
    assert_eq!(external_plugin.status, PluginStatus::PendingWasmApproval);
    assert!(!external_plugin.wasm_enabled);

    let approved = core
        .set_plugin_wasm_approval("custom-wasm", true)
        .expect("external WASM approval must succeed");
    assert_eq!(approved.status, PluginStatus::Active);
    assert!(approved.wasm_enabled);

    let degraded = core
        .set_global_wasm_enabled(false)
        .expect("disabling global WASM must succeed");
    let pdf_degraded = degraded
        .iter()
        .find(|entry| entry.id == "app-pdf")
        .expect("app-pdf plugin must remain listed");
    assert_eq!(pdf_degraded.status, PluginStatus::ActiveWithoutWasm);
    assert!(!pdf_degraded.wasm_enabled);

    let _ = fs::remove_dir_all(&temp_vault);
}

#[test]
fn core_api_excludes_app_base_while_keeping_other_core_and_external_plugins() {
    let temp_vault = common::unique_temp_vault("exclude-app-base");
    let core_plugins_dir = common::repo_core_plugins_dir();
    let external_dir = temp_vault
        .join(".stratomicon")
        .join("plugins")
        .join("custom-note-tool");
    fs::create_dir_all(&external_dir).expect("external plugin dir must create");
    fs::write(
        external_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 4cUsTnOt01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id custom-note-tool\n    name \"Custom note tool\"\n    version 0.1.0\n    origin external\n}\n",
    )
    .expect("external manifest must write");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let core_count = core
        .configure_core_plugins_dir_excluding(&core_plugins_dir, &["app-*"])
        .expect("excluding app-* through CoreApi must succeed");
    assert_eq!(
        core_count, 0,
        "all bundled app-* core plugins must be excluded"
    );

    let _ = core
        .open_vault(temp_vault.to_str().expect("utf8 path"), true)
        .expect("vault must open without app-* core plugins");

    let plugins = core.list_plugins();
    assert!(
        !plugins.iter().any(|entry| entry.required),
        "mandatory Core plugins (app-docs, app-log, app-sync) must be absent from CoreApi plugin list"
    );
    assert!(
        !plugins.iter().any(|entry| entry.id.starts_with("app-")),
        "all app-* core plugins must be excluded by app-* wildcard"
    );
    assert!(
        plugins.iter().any(|entry| entry.id == "custom-note-tool"),
        "external vault plugins must still load when mandatory core plugins are excluded"
    );
    assert!(matches!(
        core.read_plugin_asset("app-docs", "ui/app-docs.js"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.read_plugin_asset("app-gallery", "ui/app-gallery.js"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.read_plugin_asset("app-graph", "ui/app-graph.js"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.read_plugin_asset("app-media", "ui/app-media.js"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.read_plugin_asset("app-log", "ui/app-log.js"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.read_plugin_asset("app-pdf", "ui/app-pdf.js"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.read_plugin_asset("app-screenshot", "ui/app-screenshot.js"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.read_plugin_asset("app-sync", "ui/app-sync.js"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));
    assert!(matches!(
        core.read_plugin_asset("app-table", "ui/app-table.js"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));

    let optional_only_count = core
        .configure_core_plugins_dir_excluding(
            &core_plugins_dir,
            &["app-docs", "app-log", "app-sync"],
        )
        .expect("excluding only mandatory core plugins must keep optional core plugins");
    assert_eq!(
        optional_only_count, 7,
        "optional core plugins (app-gallery, app-graph, app-infobox, app-media, app-pdf, app-screenshot, app-table) must remain available"
    );
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-graph"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-infobox"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-pdf"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-screenshot"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-table"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "custom-note-tool"));

    let restored_count = core
        .configure_core_plugins_dir(&core_plugins_dir)
        .expect("reloading core plugins without exclusions must restore app-* plugins");
    assert_eq!(restored_count, core_count + 10);
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-docs"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-gallery"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-graph"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-infobox"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-log"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-media"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-pdf"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-screenshot"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-sync"));
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-table"));

    let _ = fs::remove_dir_all(&temp_vault);
}

#[test]
fn core_api_persists_plugin_enablement_external_policy_and_wasm_mode_in_settings_json() {
    let workspace = common::unique_temp_vault("plugin-persistence");
    let config_file = workspace.join("app").join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    seed_plugin_persistence_fixture(&vault_dir).expect("seed plugin persistence fixture");

    let core_plugins_dir = common::repo_core_plugins_dir();
    let plugins_scope = SettingsScope::global("plugins").expect("plugins scope");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let initial_config = core
        .configure_settings_path(&config_file)
        .expect("settings.json must initialize");
    assert_eq!(
        initial_config
            .effective
            .get_global_bool("plugins", "allow_external"),
        Some(false)
    );
    assert_eq!(
        initial_config
            .effective
            .get_global_bool("plugins", "wasm_enabled"),
        Some(true)
    );
    assert_eq!(
        initial_config.effective.get(&plugins_scope, "policies"),
        None
    );

    core.configure_core_plugins_dir(&core_plugins_dir)
        .expect("core plugins must load");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), true)
        .expect("vault must open");

    for required_id in ["app-docs", "app-log", "app-sync"] {
        assert!(matches!(
            core.set_plugin_enabled(required_id, false),
            Err(CoreError::Plugin(
                PluginError::RequiredPluginCannotBeDisabled
            ))
        ));
    }

    let disabled_pdf = core
        .set_plugin_enabled("app-pdf", false)
        .expect("disabling core app-pdf must succeed");
    assert!(!disabled_pdf.enabled && !disabled_pdf.active);
    assert_eq!(disabled_pdf.status, PluginStatus::Disabled);
    assert_eq!(disabled_pdf.wasm_mode, WasmMode::Optional);
    assert!(matches!(
        core.open_vault_file("manual.pdf", None)
            .expect("pdf opens as binary fallback"),
        OpenedVaultFile::BinaryUnsupported { .. }
    ));
    assert!(matches!(
        core.read_plugin_asset("app-pdf", "ui/app-pdf.js"),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));
    assert!(matches!(
        core.plugin_settings_get(
            "app-pdf",
            &plugins_scope,
            Some("wasm_enabled"),
            SettingsReadView::Effective
        ),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));
    assert!(matches!(
        core.plugin_log_event(
            "app-pdf",
            LogLevel::Info,
            "pdf.test",
            &BTreeMap::new(),
            None
        ),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));

    let after_allow = core
        .set_allow_external_plugins(true)
        .expect("allowing external plugins must persist");
    let ext_pending = after_allow
        .iter()
        .find(|entry| entry.id == "req-wasm-ext")
        .expect("external plugin listed");
    assert_eq!(ext_pending.status, PluginStatus::PendingWasmApproval);
    assert_eq!(ext_pending.wasm_mode, WasmMode::Required);
    assert!(!ext_pending.active);

    let ext_approved = core
        .set_plugin_wasm_approval("req-wasm-ext", true)
        .expect("approving external wasm must persist");
    assert!(ext_approved.active);

    let after_wasm_off = core
        .set_global_wasm_enabled(false)
        .expect("disabling global wasm must persist");
    let ext_disabled_by_wasm = after_wasm_off
        .iter()
        .find(|entry| entry.id == "req-wasm-ext")
        .expect("external plugin still listed");
    assert_eq!(ext_disabled_by_wasm.status, PluginStatus::DisabledByWasm);
    assert!(!ext_disabled_by_wasm.active && ext_disabled_by_wasm.enabled);

    verify_reloaded_plugin_persistence(&config_file, &core_plugins_dir, &vault_dir)
        .expect("verify reloaded plugin persistence");
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn core_api_discovers_mock_external_plugin_exposes_path_rescans_and_enforces_isolation() {
    let workspace = common::unique_temp_vault("mock-external-lifecycle");
    let config_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let mock_source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("examples")
        .join("mock-external");
    let core_plugins_dir = common::repo_core_plugins_dir();
    let vault_plugins_dir = vault_dir.join(".stratomicon").join("plugins");
    copy_directory_tree(&mock_source, &vault_plugins_dir.join("mock-external"))
        .expect("copy mock-external");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_settings_path(&config_file)
        .expect("settings.json must initialize");
    core.configure_core_plugins_dir(&core_plugins_dir)
        .expect("core plugins must load");

    assert_eq!(core.get_runtime_status().external_plugins_path, None);
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let configured = core
        .set_vault_path(vault_str)
        .expect("configuring vault path must succeed");
    assert_eq!(configured.external_plugins_path, None);

    let snapshot = core
        .open_vault(vault_str, false)
        .expect("opening vault with mock-external must succeed");
    let expected_external_path = format!("{}/.stratomicon/plugins", snapshot.vault_path);
    assert_eq!(
        core.get_runtime_status().external_plugins_path.as_deref(),
        Some(expected_external_path.as_str())
    );

    let initial_plugins = core.list_plugins();
    let mock_initial = initial_plugins
        .iter()
        .find(|descriptor| descriptor.id == "mock-external")
        .expect("mock-external must be listed on startup even when allow_external is false");
    assert_eq!(mock_initial.origin, PluginOrigin::External);
    assert_eq!(mock_initial.status, PluginStatus::DisabledByExternalPolicy);
    assert!(!mock_initial.active);
    assert!(mock_initial
        .ui_slots
        .iter()
        .any(|slot| { slot.id == "mock-external-settings" && slot.region == UiRegion::Settings }));
    assert!(matches!(
        core.read_plugin_asset("mock-external", "ui/mock-external.js"),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));

    let late_dir = vault_plugins_dir.join("late-external");
    fs::create_dir_all(&late_dir).expect("create late-external dir");
    fs::write(
        late_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7lAtEeXt01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id late-external\n    name \"Late External\"\n    version 0.1.0\n    origin external\n    description \"Added after startup.\"\n}\n",
    )
    .expect("write late-external manifest");

    let enabled_plugins = core
        .set_allow_external_plugins(true)
        .expect("enabling external plugins must rescan and activate");
    assert!(enabled_plugins
        .iter()
        .any(|descriptor| descriptor.id == "mock-external" && descriptor.active));
    assert!(enabled_plugins
        .iter()
        .any(|descriptor| descriptor.id == "late-external" && descriptor.active));

    let (asset_bytes, mime_type) = core
        .read_plugin_asset("mock-external", "ui/mock-external.js")
        .expect("active mock-external must serve ui/mock-external.js");
    assert_eq!(mime_type, "text/javascript; charset=utf-8");
    let asset_text = String::from_utf8(asset_bytes).expect("valid utf8 script");
    assert!(asset_text.contains("Mock external plugin is active."));

    verify_mock_external_config_rollback_and_whitelist(
        &mut core,
        &workspace,
        &vault_plugins_dir,
        &mock_source,
    )
    .expect("config, rollback, and core whitelist verification must succeed");

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn active_plugin_rulesets_compile_strictly_while_active_and_remove_on_disable_or_close() {
    let workspace = common::unique_temp_vault("active-plugin-rulesets");
    let config_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let mock_source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("examples")
        .join("mock-external");
    let vault_plugins_dir = vault_dir.join(".stratomicon").join("plugins");
    copy_directory_tree(&mock_source, &vault_plugins_dir.join("mock-external"))
        .expect("copy mock-external");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&config_file)
        .expect("settings init");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    // External plugin starts inactive while allow_external is false -> ruleset must not compile.
    assert_eq!(core.ruleset_registry().rulesets(), []);
    let mock_descriptor = core
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "mock-external")
        .expect("mock-external must be listed");
    assert_eq!(
        mock_descriptor
            .config_sections
            .first()
            .map(|section| section.storage_bucket),
        Some(SettingsSectionBucket::VaultShared)
    );

    // Enabling external plugins activates mock-external and compiles its rulesets/config.nom.
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allow external plugins");
    assert_eq!(core.ruleset_registry().rulesets().len(), 1);
    assert_eq!(
        core.ruleset_registry().rulesets()[0].namespace,
        "mock-external"
    );
    assert!(core
        .ruleset_registry()
        .all_block_rules()
        .iter()
        .any(|rule| rule.directive() == "mock-external::config"));

    // Disabling mock-external immediately recompiles without its ruleset.
    let _ = core
        .set_plugin_enabled("mock-external", false)
        .expect("disable mock-external");
    assert_eq!(core.ruleset_registry().rulesets(), []);

    // Re-enabling restores the ruleset, and closing the vault removes it again.
    let _ = core
        .set_plugin_enabled("mock-external", true)
        .expect("re-enable mock-external");
    assert_eq!(core.ruleset_registry().rulesets().len(), 1);
    assert!(core.close_vault());
    assert_eq!(core.ruleset_registry().rulesets(), []);

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn core_plugin_manifest_ruleset_from_spec_validates_all_repository_plugin_manifests() {
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..");
    let spec_text = fs::read_to_string(
        repo_root
            .join("docs")
            .join("specs")
            .join("strat-plugin-spec.md"),
    )
    .expect("read strat-plugin-spec.md");

    let section_marker = "### B.4 Core `plugin` Manifest Ruleset (`STRAT-RULESET 0.5.0`)";
    let section_start = spec_text
        .find(section_marker)
        .expect("Appendix B.4 heading must exist");
    let fence_start = spec_text[section_start..]
        .find("```text\n")
        .expect("Appendix B.4 fenced ruleset start must exist")
        + section_start
        + "```text\n".len();
    let fence_end = spec_text[fence_start..]
        .find("\n```")
        .expect("Appendix B.4 fenced ruleset end must exist")
        + fence_start;
    let manifest_ruleset_nom = &spec_text[fence_start..fence_end];

    let compiled =
        CoreApi::compile_ruleset_registry(&[(RulesetOrigin::Core, "core", manifest_ruleset_nom)])
            .expect("Appendix B.4 ruleset must parse as valid NOM Base 1.0.0")
            .expect("Appendix B.4 ruleset must compile cleanly under STRAT-RULESET 0.5.0");

    let manifest_paths = [
        repo_root.join("plugins/core/app-docs/plugin.nom"),
        repo_root.join("plugins/core/app-gallery/plugin.nom"),
        repo_root.join("plugins/core/app-graph/plugin.nom"),
        repo_root.join("plugins/core/app-infobox/plugin.nom"),
        repo_root.join("plugins/core/app-log/plugin.nom"),
        repo_root.join("plugins/core/app-media/plugin.nom"),
        repo_root.join("plugins/core/app-pdf/plugin.nom"),
        repo_root.join("plugins/core/app-sync/plugin.nom"),
        repo_root.join("plugins/core/app-table/plugin.nom"),
        repo_root.join("plugins/examples/mock-external/plugin.nom"),
        repo_root.join("plugins/examples/task-tracker/plugin.nom"),
    ];
    for manifest_path in &manifest_paths {
        let raw_manifest = fs::read_to_string(manifest_path).expect("read repository plugin.nom");
        let report = CoreApi::validate_nom_with_registry(&raw_manifest, &compiled)
            .expect("repository plugin.nom must parse as valid NOM Base 1.0.0");
        assert!(
            matches!(report.entity_status, EntityValidationStatus::Matched { .. }),
            "manifest {} must match Core plugin entity_rule",
            manifest_path.display()
        );
        assert!(
            report.diagnostics.is_empty(),
            "manifest {} produced unexpected Layer 2 diagnostics: {:?}",
            manifest_path.display(),
            report.diagnostics
        );
    }
}

#[test]
fn desktop_host_permissions_persist_hash_pinned_and_invalidate_on_package_change() {
    let workspace = common::unique_temp_vault("host-perm-pinning");
    let config_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("files-host");
    fs::create_dir_all(plugin_dir.join("ui")).expect("create plugin dir");
    fs::write(
        plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7fIlEsHo01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id files-host\n    name \"Files Host\"\n    version 0.1.0\n    origin external\n    permissions system_fs:read system_fs:write os:launch\n\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/entry.js\"\n    }\n}\n",
    )
    .expect("write plugin.nom");
    fs::write(
        plugin_dir.join("ui").join("entry.js"),
        "export function activate() {}\n",
    )
    .expect("write plugin ui entry");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&config_file)
        .expect("configure settings.json");
    let vault_str = vault_dir.to_str().expect("utf8 vault path");
    let _ = core.open_vault(vault_str, false).expect("open vault");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");

    assert!(matches!(
        core.require_plugin_host_permission("files-host", PluginPermission::SystemFsRead),
        Err(CoreError::Plugin(
            PluginError::HostPermissionApprovalRequired {
                permission: "system_fs:read"
            }
        ))
    ));
    assert!(matches!(
        core.set_plugin_host_permissions("files-host", &[PluginPermission::SystemFsTrash]),
        Err(CoreError::Plugin(PluginError::PermissionDenied {
            permission: "system_fs:trash"
        }))
    ));

    let approved = core
        .set_plugin_host_permissions(
            "files-host",
            &[PluginPermission::SystemFsWrite, PluginPermission::OsLaunch],
        )
        .expect("approving declared host permissions must succeed");
    assert_eq!(approved.risk_label, "High (Host access)");
    assert_eq!(
        approved.approved_host_permissions,
        vec![
            PluginPermission::OsLaunch,
            PluginPermission::SystemFsRead,
            PluginPermission::SystemFsWrite,
        ],
        "approving system_fs:write must imply system_fs:read"
    );
    assert!(core
        .require_plugin_host_permission("files-host", PluginPermission::SystemFsRead)
        .is_ok());
    assert!(core
        .require_plugin_host_permission("files-host", PluginPermission::SystemFsWrite)
        .is_ok());
    assert!(core
        .require_plugin_host_permission("files-host", PluginPermission::OsLaunch)
        .is_ok());

    let raw_config = fs::read_to_string(&config_file).expect("read settings.json");
    assert!(raw_config.contains("approved_permissions"));
    assert!(raw_config.contains("permissions_sha256"));

    // Reloading with identical package hash preserves approval.
    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded
        .configure_settings_path(&config_file)
        .expect("reload settings");
    let _ = reloaded.open_vault(vault_str, false).expect("reopen vault");
    assert!(reloaded
        .require_plugin_host_permission("files-host", PluginPermission::SystemFsWrite)
        .is_ok());

    // Mutating plugin code invalidates pinned SHA-256 approval automatically on reload.
    fs::write(
        plugin_dir.join("ui").join("entry.js"),
        "export function activate() { /* modified */ }\n",
    )
    .expect("tamper plugin ui entry");
    let mut tampered = CoreApi::new(RuntimeMode::LocalVault);
    let _ = tampered
        .configure_settings_path(&config_file)
        .expect("reload settings after tamper");
    let _ = tampered
        .open_vault(vault_str, false)
        .expect("reopen vault after tamper");
    assert!(matches!(
        tampered.require_plugin_host_permission("files-host", PluginPermission::SystemFsRead),
        Err(CoreError::Plugin(
            PluginError::HostPermissionApprovalRequired {
                permission: "system_fs:read"
            }
        ))
    ));

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn off_lock_wasm_command_streams_file_without_base64_and_rejects_stale_epoch_or_disabled_plugin() {
    let vault_dir = common::unique_temp_vault("off-lock-wasm");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::write(
        vault_dir.join("sample.pdf"),
        "%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\ntrailer\n%%EOF\n",
    )
    .expect("write pdf");

    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    // 1. Prepare -> off-lock execute -> commit succeeds and inspects streamed PDF pages accurately.
    let prepared = core
        .prepare_plugin_command(
            "app-pdf",
            "inspect_pdf",
            &serde_json::json!({ "relativePath": "sample.pdf" }),
        )
        .expect("prepare app-pdf command");
    let response = prepared.execute().expect("off-lock ABI v2 execution");
    assert_eq!(response["isValidPdf"], serde_json::json!(true));
    assert_eq!(response["pdfVersion"], serde_json::json!("1.7"));
    assert_eq!(response["estimatedPageCount"], serde_json::json!(2));
    core.commit_plugin_command(&prepared, &response)
        .expect("commit matching epoch must succeed");

    // 2. Disabling plugin mid-flight rejects commit.
    let prepared_before_disable = core
        .prepare_plugin_command(
            "app-pdf",
            "inspect_pdf",
            &serde_json::json!({ "relativePath": "sample.pdf" }),
        )
        .expect("prepare before disable");
    let response_before_disable = prepared_before_disable.execute().expect("execute off-lock");
    let _ = core
        .set_plugin_enabled("app-pdf", false)
        .expect("disable app-pdf");
    assert!(matches!(
        core.commit_plugin_command(&prepared_before_disable, &response_before_disable),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));
    let _ = core
        .set_plugin_enabled("app-pdf", true)
        .expect("re-enable app-pdf");

    // 3. Disabling global WASM mid-flight rejects commit even for optional-WASM plugins like app-pdf.
    let prepared_before_wasm_off = core
        .prepare_plugin_command(
            "app-pdf",
            "inspect_pdf",
            &serde_json::json!({ "relativePath": "sample.pdf" }),
        )
        .expect("prepare before global wasm disable");
    let response_before_wasm_off = prepared_before_wasm_off
        .execute()
        .expect("execute off-lock");
    let _ = core
        .set_global_wasm_enabled(false)
        .expect("disable global wasm");
    assert!(matches!(
        core.commit_plugin_command(&prepared_before_wasm_off, &response_before_wasm_off),
        Err(CoreError::Plugin(PluginError::WasmDisabled))
    ));
    let _ = core
        .set_global_wasm_enabled(true)
        .expect("re-enable global wasm");

    // 4. Closing vault mid-flight rejects commit with StaleVaultEpoch.
    let prepared_before_close = core
        .prepare_plugin_command(
            "app-pdf",
            "inspect_pdf",
            &serde_json::json!({ "relativePath": "sample.pdf" }),
        )
        .expect("prepare before close");
    let response_before_close = prepared_before_close.execute().expect("execute off-lock");
    assert!(core.close_vault());
    assert!(matches!(
        core.commit_plugin_command(&prepared_before_close, &response_before_close),
        Err(CoreError::StaleVaultEpoch)
    ));

    let _ = fs::remove_dir_all(&vault_dir);
}

fn write_synthetic_optional_block_plugin(core_dir: &Path) -> std::io::Result<()> {
    let plugin_dir = core_dir.join("diagram-opt");
    fs::create_dir_all(plugin_dir.join("rulesets"))?;
    fs::create_dir_all(plugin_dir.join("ui"))?;
    fs::write(
        plugin_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7dIaGrAm01 2026-12-09T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id diagram-opt\n",
            "    name \"Optional diagrams\"\n",
            "    version 0.1.0\n",
            "    description \"Synthetic optional Core diagram block plugin.\"\n",
            "    origin core\n\n",
            "    ui ui-main 2026-12-09T00:00:00Z {\n",
            "        entry \"ui/diagram-block.js\"\n",
            "    }\n\n",
            "    ruleset_file rs-diagram 2026-12-09T00:00:00Z {\n",
            "        path \"rulesets/diagram.nom\"\n",
            "    }\n\n",
            "    block_handler bh-diagram 2026-12-09T00:00:00Z {\n",
            "        directive diagram-opt::card\n",
            "        applies_to *\n",
            "        tag_name stratomicon-diagram-block\n",
            "        priority 100\n",
            "    }\n",
            "}\n",
        ),
    )?;
    fs::write(
        plugin_dir.join("rulesets").join("diagram.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "ruleset 7dIaGrAmR1 2026-12-09T00:00:00Z {\n",
            "    ruleset_spec 0.5.0\n",
            "    version 0.1.0\n",
            "    namespace diagram-opt\n",
            "    description \"Optional diagram block schema.\"\n\n",
            "    block_rule blk-diagram-card 2026-12-09T00:00:00Z {\n",
            "        directive diagram-opt::card\n",
            "        applies_to *\n",
            "        sub_blocks closed\n",
            "        unknown_fields preserve\n",
            "        max_stmts 16\n",
            "        field body {\n",
            "            name body\n",
            "            cardinality 1 1\n",
            "            arg 1 {\n",
            "                type string\n",
            "            }\n",
            "        }\n",
            "        field caption {\n",
            "            name caption\n",
            "            cardinality 0 1\n",
            "            arg 1 {\n",
            "                type string\n",
            "                length 0 256\n",
            "            }\n",
            "        }\n",
            "    }\n",
            "}\n",
        ),
    )?;
    fs::write(
        plugin_dir.join("ui").join("diagram-block.js"),
        "export {};\n",
    )
}

fn assert_optional_block_plugin_descriptor(core: &CoreApi) {
    let plugins = core.list_plugins();
    let mut found = false;
    for plugin in &plugins {
        if plugin.id != "diagram-opt" {
            continue;
        }
        found = true;
        assert_eq!(plugin.origin, PluginOrigin::Core);
        assert!(
            !plugin.required,
            "diagram-opt must be optional, not required"
        );
        assert!(plugin.active);
        assert!(plugin.enabled);
        assert_eq!(plugin.permissions, Vec::new());
        assert_eq!(plugin.ui_slots, Vec::new());
        assert_eq!(plugin.rulesets.len(), 1);
        assert_eq!(plugin.rulesets[0].path, "rulesets/diagram.nom");
        assert_eq!(plugin.block_handlers.len(), 1);
        assert_eq!(plugin.block_handlers[0].directive, "diagram-opt::card");
        assert_eq!(plugin.block_handlers[0].applies_to, vec!["*"]);
        assert_eq!(
            plugin.block_handlers[0].tag_name,
            "stratomicon-diagram-block"
        );
    }
    assert!(found, "diagram-opt core plugin must be discovered");
}

#[test]
fn optional_core_block_handler_plugin_loads_compiles_schema_validates_blocks_and_unloads_cleanly() {
    let workspace = common::unique_temp_vault("core-optional-block-plugin");
    let vault_dir = workspace.join("vault");
    let core_dir = workspace.join("core-plugins");
    let config_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    copy_directory_tree(
        &common::repo_core_plugins_dir().join("app-docs"),
        &core_dir.join("app-docs"),
    )
    .expect("copy app-docs core plugin");
    write_synthetic_optional_block_plugin(&core_dir).expect("write diagram-opt plugin");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_settings_path(&config_file)
        .expect("configure settings path");
    core.configure_core_plugins_dir(&core_dir)
        .expect("load core plugins");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    // 1. Optional plugin loads with zero permissions, ruleset, and block_handler.
    assert_optional_block_plugin_descriptor(&core);

    // 2. Compiled ActiveSchema includes diagram-opt::card under External-parity namespace diagram-opt.
    let active_schema = core.ruleset_registry();
    let diagram_rule = active_schema
        .all_block_rules()
        .iter()
        .find(|rule| rule.directive() == "diagram-opt::card")
        .expect("active schema must include diagram-opt::card block rule");
    assert_eq!(diagram_rule.namespace(), "diagram-opt");
    assert_eq!(diagram_rule.origin(), RulesetOrigin::External);

    // 3. Valid diagram-opt::card block saves and validates cleanly inside a STRAT-DOC document.
    let valid_raw = concat!(
        "NOM 1.0.0\n\n",
        "document 7dOcM3rM01 2026-12-09T00:00:00Z {\n",
        "    doc_spec 0.1.0\n",
        "    diagram-opt::card dRg1 2026-12-09T00:00:00Z {\n",
        "        body \"flowchart TD\\n    A[Start] --> B[End]\"\n",
        "        caption \"Architecture overview\"\n",
        "    }\n",
        "}\n"
    );
    let saved_path = vault_dir.join("Architecture.nom");
    fs::write(&saved_path, valid_raw).expect("write architecture doc");
    let _ = core.rebuild_index().expect("rebuild index");
    let detail = core
        .get_entity("7dOcM3rM01")
        .expect("load architecture entity");
    assert!(!detail.validation.has_errors());
    assert_eq!(detail.validation.diagnostics, Vec::new());

    // Structured write-gate rejects oversized caption (> 256 scalars).
    let mut bad_file = detail.file.clone();
    bad_file.entity.blocks[0].children = vec![
        stratomicon_library::nom_base::BlockMember::Field(
            stratomicon_library::nom_base::FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![stratomicon_library::nom_base::ArgumentToken::QuotedString(
                    String::from("flowchart TD\nA --> B"),
                )],
                name: String::from("body"),
                span: None,
            },
        ),
        stratomicon_library::nom_base::BlockMember::Field(
            stratomicon_library::nom_base::FieldNode {
                argument_spans: Vec::new(),
                arguments: vec![stratomicon_library::nom_base::ArgumentToken::QuotedString(
                    "x".repeat(257),
                )],
                name: String::from("caption"),
                span: None,
            },
        ),
    ];
    assert!(matches!(
        core.save_entity(&bad_file, &detail.revision),
        Err(CoreError::SchemaValidationFailed { .. })
    ));

    // 4. Disabling plugin removes diagram-opt::card from ActiveSchema while preserving descriptor metadata and Layer 1 document content.
    let disabled = core
        .set_plugin_enabled("diagram-opt", false)
        .expect("disable diagram-opt");
    assert!(!disabled.active);
    assert!(!disabled.enabled);
    assert_eq!(disabled.block_handlers.len(), 1);
    assert_eq!(disabled.block_handlers[0].directive, "diagram-opt::card");
    assert!(
        !core
            .ruleset_registry()
            .all_block_rules()
            .iter()
            .any(|rule| rule.directive() == "diagram-opt::card"),
        "disabling diagram-opt must remove diagram-opt::card from active CompiledRegistry"
    );
    let lossless_detail = core
        .get_entity("7dOcM3rM01")
        .expect("existing diagram document must stay readable when plugin is disabled");
    assert_eq!(
        lossless_detail.file.entity.blocks[0].directive,
        "diagram-opt::card"
    );

    // 5. Re-enabling plugin restores schema cleanly.
    let reenabled = core
        .set_plugin_enabled("diagram-opt", true)
        .expect("re-enable diagram-opt");
    assert!(reenabled.active);
    assert!(core
        .ruleset_registry()
        .all_block_rules()
        .iter()
        .any(|rule| rule.directive() == "diagram-opt::card"));

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn startup_core_load_verifies_host_pins_and_unrelated_toggles_preserve_stale_pins() {
    let workspace = common::unique_temp_vault("startup-pin-verify");
    let config_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let core_dir = workspace.join("core-plugins");
    let host_plugin_dir = core_dir.join("host-core");
    fs::create_dir_all(host_plugin_dir.join("ui")).expect("create core plugin dir");
    fs::write(
        host_plugin_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7hOsTcOr01 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id host-core\n",
            "    name \"Host Core\"\n",
            "    version 0.1.0\n",
            "    origin core\n",
            "    permissions system_fs:read\n",
            "    ui ui-main 2026-12-06T00:00:00Z {\n",
            "        entry \"ui/entry.js\"\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write plugin.nom");
    fs::write(
        host_plugin_dir.join("ui").join("entry.js"),
        "export function activate() {}\n",
    )
    .expect("write ui entry");
    let core_hash =
        stratomicon_plugin::compute_directory_package_sha256(&host_plugin_dir).expect("hash");

    let vault_dir = workspace.join("vault");
    let ext_plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("host-ext");
    fs::create_dir_all(ext_plugin_dir.join("ui")).expect("create ext plugin dir");
    fs::write(
        ext_plugin_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7hOsTeXt01 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id host-ext\n",
            "    name \"Host External\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions system_fs:read\n",
            "    ui ui-main 2026-12-06T00:00:00Z {\n",
            "        entry \"ui/entry.js\"\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write external plugin.nom");
    fs::write(
        ext_plugin_dir.join("ui").join("entry.js"),
        "export function activate() {}\n",
    )
    .expect("write external ui entry");
    let initial_ext_hash =
        stratomicon_plugin::compute_directory_package_sha256(&ext_plugin_dir).expect("ext hash");

    // 1. Hand-edited settings with approved_permissions but NO permissions_sha256 must be rejected for External plugins,
    //    while verified Core plugins permanently hold their declared host permissions and reject revocation.
    fs::write(
        &config_file,
        concat!(
            "{\n",
            "  \"schemaVersion\": 1,\n",
            "  \"tier\": \"device\",\n",
            "  \"updatedUtc\": \"2026-12-06T12:00:00Z\",\n",
            "  \"global\": {\n",
            "    \"plugins\": {\n",
            "      \"allow_external\": true,\n",
            "      \"policies\": {\n",
            "        \"host-ext\": {\n",
            "          \"approved_permissions\": [\"system_fs:read\"]\n",
            "        }\n",
            "      }\n",
            "    }\n",
            "  },\n",
            "  \"plugins\": {}\n",
            "}\n",
        ),
    )
    .expect("write unpinned settings");

    let whitelist =
        CorePluginWhitelist::from_static_pairs(&[("host-core", &core_hash)]).expect("whitelist");
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&config_file)
        .expect("load settings");
    let _ = core
        .configure_core_plugins_dir_verified(&core_dir, &whitelist, &[])
        .expect("load verified core plugin");
    assert!(core
        .require_plugin_host_permission("host-core", PluginPermission::SystemFsRead)
        .is_ok());
    assert!(matches!(
        core.set_plugin_host_permissions("host-core", &[]),
        Err(CoreError::Plugin(PluginError::OriginMismatch))
    ));

    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault path"), true)
        .expect("open vault");
    assert!(matches!(
        core.require_plugin_host_permission("host-ext", PluginPermission::SystemFsRead),
        Err(CoreError::Plugin(
            PluginError::HostPermissionApprovalRequired {
                permission: "system_fs:read"
            }
        ))
    ));

    // 2. Pin external approval, tamper external package, reload -> rejected immediately on vault open.
    let _ = core
        .set_plugin_host_permissions("host-ext", &[PluginPermission::SystemFsRead])
        .expect("approve external host permission");
    assert!(core
        .require_plugin_host_permission("host-ext", PluginPermission::SystemFsRead)
        .is_ok());
    fs::write(
        ext_plugin_dir.join("ui").join("entry.js"),
        "export function activate() { /* tampered */ }\n",
    )
    .expect("tamper external ui entry");
    let tampered_ext_hash =
        stratomicon_plugin::compute_directory_package_sha256(&ext_plugin_dir).expect("rehash");

    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded
        .configure_settings_path(&config_file)
        .expect("load settings");
    let _ = reloaded
        .configure_core_plugins_dir_verified(&core_dir, &whitelist, &[])
        .expect("load verified core plugin");
    let _ = reloaded
        .open_vault(vault_dir.to_str().expect("utf8 vault path"), false)
        .expect("reopen vault with tampered external plugin");
    assert!(matches!(
        reloaded.require_plugin_host_permission("host-ext", PluginPermission::SystemFsRead),
        Err(CoreError::Plugin(
            PluginError::HostPermissionApprovalRequired {
                permission: "system_fs:read"
            }
        ))
    ));

    // 3. Unrelated toggle (set_global_wasm_enabled) must preserve the stale pin verbatim (never overwrite with tampered_ext_hash).
    let _ = reloaded
        .set_global_wasm_enabled(false)
        .expect("unrelated policy toggle");
    let saved_after_toggle = fs::read_to_string(&config_file).expect("read config after toggle");
    assert!(
        saved_after_toggle.contains(&initial_ext_hash)
            && !saved_after_toggle.contains(&tampered_ext_hash),
        "unrelated toggle must never overwrite stale permissions_sha256 with tampered digest"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn vault_local_plugins_override_activates_on_open_vault_without_wiping_device_disabled_plugins() {
    let workspace = common::unique_temp_vault("vault-local-plugins-open");
    let config_file = workspace.join("app").join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let mock_source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("examples")
        .join("mock-external");
    copy_directory_tree(
        &mock_source,
        &vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("mock-external"),
    )
    .expect("copy mock-external");

    // Step 1: Register vault and disable `app-pdf` in device settings while leaving allow_external = false.
    let mut setup_core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = setup_core
        .configure_settings_path(&config_file)
        .expect("init settings");
    let _ = setup_core
        .configure_core_plugins_dir(&common::repo_core_plugins_dir())
        .expect("load core plugins");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let _ = setup_core.open_vault(vault_str, false).expect("open vault");
    let _ = setup_core
        .set_plugin_enabled("app-pdf", false)
        .expect("disable app-pdf in device tier");
    let vault_id = setup_core
        .list_vaults()
        .active_vault_id
        .expect("registered vault id");
    assert!(setup_core.close_vault());

    // Step 2: Write vault_local settings enabling allow_external = true for this vault only.
    let vault_local_dir = workspace.join("app").join("vaults").join(&vault_id);
    fs::create_dir_all(&vault_local_dir).expect("vault_local dir");
    fs::write(
        vault_local_dir.join(LOCAL_SETTINGS_FILE_NAME),
        format!(
            concat!(
                "{{\n",
                "  \"schemaVersion\": 1,\n",
                "  \"tier\": \"vault_local\",\n",
                "  \"vaultId\": \"{vault_id}\",\n",
                "  \"updatedUtc\": \"2026-12-06T12:00:00Z\",\n",
                "  \"global\": {{\n",
                "    \"plugins\": {{\n",
                "      \"allow_external\": true\n",
                "    }}\n",
                "  }},\n",
                "  \"plugins\": {{}}\n",
                "}}\n",
            ),
            vault_id = vault_id
        ),
    )
    .expect("write vault_local settings.json");

    // Step 3: Reopen in a fresh CoreApi: mock-external must activate AND compile its ruleset on open_vault,
    // while device-disabled `app-pdf` must remain disabled!
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&config_file)
        .expect("reload settings");
    let _ = core
        .configure_core_plugins_dir(&common::repo_core_plugins_dir())
        .expect("load core plugins");
    let _ = core.open_vault(vault_str, false).expect("reopen vault");

    let plugins = core.list_plugins();
    let mock_desc = plugins
        .iter()
        .find(|entry| entry.id == "mock-external")
        .expect("mock-external listed");
    assert!(
        mock_desc.active,
        "vault_local allow_external must activate external plugins during open_vault"
    );
    let pdf_desc = plugins
        .iter()
        .find(|entry| entry.id == "app-pdf")
        .expect("app-pdf listed");
    assert!(
        !pdf_desc.enabled && !pdf_desc.active,
        "vault_local plugins block must preserve device-tier disabled plugins"
    );
    assert!(
        core.ruleset_registry()
            .rulesets()
            .iter()
            .any(|meta| meta.namespace == "mock-external"),
        "vault_local activation order must compile external plugin rulesets during open_vault"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn core_api_classifies_trust_execution_isolation_and_auditability_across_all_plugin_categories() {
    let workspace = common::unique_temp_vault("trust-model-categories");
    let vault_dir = workspace.join("vault");
    let plugins_dir = vault_dir.join(".stratomicon").join("plugins");

    let decl_dir = plugins_dir.join("ext-declarative");
    fs::create_dir_all(decl_dir.join("rulesets")).expect("create declarative plugin dir");
    fs::write(
        decl_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7dEcLaR001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-declarative\n    name \"Declarative schema\"\n    version 0.1.0\n    origin external\n    ruleset_file rs-main 2026-12-06T00:00:00Z {\n        path \"rulesets/schema.nom\"\n    }\n}\n",
    )
    .expect("write declarative manifest");
    fs::write(
        decl_dir.join("rulesets").join("schema.nom"),
        "NOM 1.0.0\n\nruleset 7rUlEdEc01 2026-12-06T00:00:00Z {\n    ruleset_spec 0.5.0\n    namespace ext-declarative\n    version 0.1.0\n}\n",
    )
    .expect("write declarative ruleset");

    let wasm_dir = plugins_dir.join("ext-wasm-only");
    fs::create_dir_all(&wasm_dir).expect("create wasm plugin dir");
    fs::write(
        wasm_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7wAsMoNl01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-wasm-only\n    name \"External WASM only\"\n    version 0.1.0\n    origin external\n    permissions wasm:execute\n    wasm wasm-main 2026-12-06T00:00:00Z {\n        path \"tool.wasm\"\n        mode required\n        commands run\n    }\n}\n",
    )
    .expect("write wasm-only manifest");
    fs::write(wasm_dir.join("tool.wasm"), b"\0asm\x01\0\0\0").expect("write dummy wasm");

    let ui_dir = plugins_dir.join("ext-ui-only");
    fs::create_dir_all(ui_dir.join("ui")).expect("create ui-only plugin dir");
    fs::write(
        ui_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7uIoNlY001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-ui-only\n    name \"External UI only\"\n    version 0.1.0\n    origin external\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/panel.js\"\n    }\n}\n",
    )
    .expect("write ui-only manifest");
    fs::write(
        ui_dir.join("ui").join("panel.js"),
        "export function activate() {}\n",
    )
    .expect("write ui-only script");

    let combo_dir = plugins_dir.join("ext-ui-wasm");
    fs::create_dir_all(combo_dir.join("ui")).expect("create combined plugin dir");
    fs::write(
        combo_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7uIwAsM001 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-ui-wasm\n    name \"External UI and WASM\"\n    version 0.1.0\n    origin external\n    permissions wasm:execute\n    ui ui-main 2026-12-06T00:00:00Z {\n        entry \"ui/panel.js\"\n    }\n    wasm wasm-main 2026-12-06T00:00:00Z {\n        path \"helper.wasm\"\n        mode optional\n        commands run\n    }\n}\n",
    )
    .expect("write combined manifest");
    fs::write(
        combo_dir.join("ui").join("panel.js"),
        "export function activate() {}\n",
    )
    .expect("write combined script");
    fs::write(combo_dir.join("helper.wasm"), b"\0asm\x01\0\0\0").expect("write helper wasm");

    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let plugins = core.list_plugins();
    let find = |id: &str| {
        plugins
            .iter()
            .find(|entry| entry.id == id)
            .expect("plugin must be listed")
    };

    let app_docs = find("app-docs");
    assert_eq!(
        app_docs.execution_model,
        PluginExecutionModel::CoreIntegrated
    );
    assert_eq!(app_docs.isolation_level, PluginIsolationLevel::None);
    assert_eq!(
        app_docs.code_auditability,
        PluginCodeAuditability::InspectableScript
    );
    assert_eq!(
        app_docs.trust_requirement,
        PluginTrustRequirement::BuiltInTrusted
    );

    let pdf = find("app-pdf");
    assert_eq!(pdf.execution_model, PluginExecutionModel::CoreIntegrated);
    assert_eq!(pdf.isolation_level, PluginIsolationLevel::None);
    assert_eq!(
        pdf.code_auditability,
        PluginCodeAuditability::MixedScriptAndOpaqueWasm
    );
    assert_eq!(
        pdf.trust_requirement,
        PluginTrustRequirement::BuiltInTrusted
    );

    let decl = find("ext-declarative");
    assert!(!decl.active);
    assert_eq!(decl.status, PluginStatus::DisabledByExternalPolicy);
    assert_eq!(decl.execution_model, PluginExecutionModel::DeclarativeOnly);
    assert_eq!(decl.isolation_level, PluginIsolationLevel::DataModelOnly);
    assert_eq!(
        decl.code_auditability,
        PluginCodeAuditability::DeclarativeData
    );
    assert_eq!(
        decl.trust_requirement,
        PluginTrustRequirement::MinimalDataOnly
    );
    assert_eq!(decl.risk_level, RiskLevel::Low);

    let wasm_only = find("ext-wasm-only");
    assert!(!wasm_only.active);
    assert_eq!(wasm_only.status, PluginStatus::DisabledByExternalPolicy);
    assert_eq!(wasm_only.execution_model, PluginExecutionModel::WasmSandbox);
    assert_eq!(wasm_only.isolation_level, PluginIsolationLevel::WasmSandbox);
    assert_eq!(
        wasm_only.code_auditability,
        PluginCodeAuditability::OpaqueBinary
    );
    assert_eq!(
        wasm_only.trust_requirement,
        PluginTrustRequirement::ExplicitWasmOptIn
    );
    assert_eq!(wasm_only.risk_level, RiskLevel::High);
    assert_eq!(wasm_only.risk_label, "High (WASM)");

    let ui_only = find("ext-ui-only");
    assert!(!ui_only.active);
    assert_eq!(ui_only.status, PluginStatus::DisabledByExternalPolicy);
    assert_eq!(
        ui_only.execution_model,
        PluginExecutionModel::IsolatedIframeContext
    );
    assert_eq!(ui_only.isolation_level, PluginIsolationLevel::IframeSandbox);
    assert_eq!(
        ui_only.code_auditability,
        PluginCodeAuditability::InspectableScript
    );
    assert_eq!(
        ui_only.trust_requirement,
        PluginTrustRequirement::ExplicitUserTrust
    );
    assert_eq!(ui_only.risk_level, RiskLevel::Medium);
    assert_eq!(ui_only.risk_label, "Medium (Sandboxed UI)");

    let combo = find("ext-ui-wasm");
    assert!(!combo.active);
    assert_eq!(combo.status, PluginStatus::DisabledByExternalPolicy);
    assert_eq!(
        combo.execution_model,
        PluginExecutionModel::IsolatedIframeContext
    );
    assert_eq!(combo.isolation_level, PluginIsolationLevel::IframeSandbox);
    assert_eq!(
        combo.code_auditability,
        PluginCodeAuditability::MixedScriptAndOpaqueWasm
    );
    assert_eq!(
        combo.trust_requirement,
        PluginTrustRequirement::ExplicitUserTrust
    );
    assert_eq!(combo.risk_level, RiskLevel::High);
    assert_eq!(combo.risk_label, "High (Sandboxed UI + WASM)");

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn disabling_external_plugins_succeeds_even_with_malformed_external_package_on_disk() {
    let workspace = common::unique_temp_vault("disable-external-malformed");
    let config_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let plugins_dir = vault_dir.join(".stratomicon").join("plugins");
    let valid_ext = plugins_dir.join("valid-ext");
    fs::create_dir_all(&valid_ext).expect("create valid ext");
    fs::write(
        valid_ext.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7vAlIdEx01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id valid-ext\n    name \"Valid External\"\n    version 0.1.0\n    origin external\n}\n",
    )
    .expect("write valid manifest");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&config_file)
        .expect("init settings");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "valid-ext" && entry.active));

    // Drop a malformed external package on disk while external plugins are active.
    let broken_ext = plugins_dir.join("corrupt-ext");
    fs::create_dir_all(&broken_ext).expect("create corrupt ext dir");
    fs::write(broken_ext.join("plugin.nom"), "not valid nom { { {")
        .expect("write corrupt manifest");

    // Disabling external plugins must NOT scan disk and must NOT lock the user out.
    let after_disable = core
        .set_allow_external_plugins(false)
        .expect("disabling external plugins must succeed even with corrupt package on disk");
    let valid_after = after_disable
        .iter()
        .find(|entry| entry.id == "valid-ext")
        .expect("valid-ext listed");
    assert!(!valid_after.active);
    assert_eq!(valid_after.status, PluginStatus::DisabledByExternalPolicy);

    let saved_config = fs::read_to_string(&config_file).expect("read persisted settings.json");
    assert!(saved_config.contains("\"allow_external\": false"));

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn sync_active_rulesets_preserves_core_rulesets_when_external_ruleset_read_fails() {
    let workspace = common::unique_temp_vault("preserve-core-rulesets");
    let config_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let ext_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("ext-rules");
    fs::create_dir_all(ext_dir.join("rulesets")).expect("create ext ruleset dir");
    fs::write(
        ext_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7eXtRuLe01 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id ext-rules\n",
            "    name \"External rules\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    ruleset_file rs-main 2026-12-06T00:00:00Z {\n",
            "        path \"rulesets/schema.nom\"\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write ext manifest");
    let ext_ruleset_path = ext_dir.join("rulesets").join("schema.nom");
    fs::write(
        &ext_ruleset_path,
        "NOM 1.0.0\n\nruleset 7rUlEeXt01 2026-12-06T00:00:00Z {\n    ruleset_spec 0.5.0\n    namespace ext-rules\n    version 0.1.0\n}\n",
    )
    .expect("write ext ruleset");

    let core_dir = workspace.join("core-plugins");
    copy_directory_tree(
        &common::repo_core_plugins_dir().join("app-docs"),
        &core_dir.join("app-docs"),
    )
    .expect("copy app-docs core plugin");
    write_synthetic_optional_block_plugin(&core_dir).expect("write diagram-opt plugin");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&config_file)
        .expect("init settings");
    let _ = core
        .settings_set(
            &SettingsScope::global("logging").expect("logging scope"),
            "enabled",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("enable logging");
    let _ = core
        .configure_core_plugins_dir(&core_dir)
        .expect("load core plugins");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");
    assert!(core
        .ruleset_registry()
        .rulesets()
        .iter()
        .any(|meta| meta.namespace == "ext-rules"));
    assert!(core
        .ruleset_registry()
        .entity_rules()
        .iter()
        .any(|rule| rule.directive() == "document"));

    // Delete external ruleset file on disk after activation, then force ruleset resync via diagram-opt toggle.
    fs::remove_file(&ext_ruleset_path).expect("delete external ruleset on disk");
    let _ = core
        .set_plugin_enabled("diagram-opt", false)
        .expect("toggle diagram-opt to trigger ruleset sync");

    // Core `document` ruleset must remain compiled and active (never wiped to empty).
    assert!(
        core.ruleset_registry()
            .entity_rules()
            .iter()
            .any(|rule| rule.directive() == "document"),
        "Core document ruleset must survive external ruleset read failure"
    );
    let logs = core.get_log_snapshot();
    assert!(
        logs.lines
            .iter()
            .any(|line| line.level == Some(LogLevel::Warn)
                && line.text.contains("plugins.rulesets.")),
        "expected sanitized warning log on external ruleset read fallback"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn vault_local_plugin_overrides_never_leak_into_device_config_or_erase_device_disables() {
    let workspace = common::unique_temp_vault("vault-local-no-leak");
    let config_file = workspace.join("app").join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let other_vault_dir = workspace.join("vault-other");
    fs::create_dir_all(&vault_dir).expect("create vault dir");
    fs::create_dir_all(&other_vault_dir).expect("create other vault dir");

    let ext_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("ext-toggle");
    fs::create_dir_all(&ext_dir).expect("create ext dir");
    fs::write(
        ext_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7eXtToGg01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-toggle\n    name \"Ext toggle\"\n    version 0.1.0\n    origin external\n}\n",
    )
    .expect("write ext manifest");

    let core_dir = workspace.join("core-plugins");
    copy_directory_tree(
        &common::repo_core_plugins_dir().join("app-pdf"),
        &core_dir.join("app-pdf"),
    )
    .expect("copy app-pdf core plugin");
    let opt_toggle_dir = core_dir.join("opt-toggle");
    fs::create_dir_all(&opt_toggle_dir).expect("create opt-toggle dir");
    fs::write(
        opt_toggle_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7oPtToGg01 2026-12-06T00:00:00Z {\n    plugin_spec 0.5.0\n    id opt-toggle\n    name \"Opt toggle\"\n    version 0.1.0\n    origin core\n}\n",
    )
    .expect("write opt-toggle manifest");

    // Step 1: In device settings, disable `opt-toggle`, keep `app-pdf` enabled, keep `allow_external = false`.
    let mut setup = CoreApi::new(RuntimeMode::LocalVault);
    let _ = setup
        .configure_settings_path(&config_file)
        .expect("init settings");
    let _ = setup
        .configure_core_plugins_dir(&core_dir)
        .expect("load core plugins");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let _ = setup.open_vault(vault_str, false).expect("open vault");
    let _ = setup
        .set_plugin_enabled("opt-toggle", false)
        .expect("disable opt-toggle in device settings");
    let vault_id = setup
        .list_vaults()
        .active_vault_id
        .expect("registered vault id");
    assert!(setup.close_vault());

    // Step 2: Write vault_local settings overriding allow_external=true, app-pdf=disabled, opt-toggle=enabled.
    let vault_local_dir = workspace.join("app").join("vaults").join(&vault_id);
    fs::create_dir_all(&vault_local_dir).expect("create vault_local dir");
    fs::write(
        vault_local_dir.join(LOCAL_SETTINGS_FILE_NAME),
        format!(
            concat!(
                "{{\n",
                "  \"schemaVersion\": 1,\n",
                "  \"tier\": \"vault_local\",\n",
                "  \"vaultId\": \"{vault_id}\",\n",
                "  \"updatedUtc\": \"2026-12-06T12:00:00Z\",\n",
                "  \"global\": {{\n",
                "    \"plugins\": {{\n",
                "      \"allow_external\": true,\n",
                "      \"policies\": {{\n",
                "        \"app-pdf\": {{ \"enabled\": false }},\n",
                "        \"opt-toggle\": {{ \"enabled\": true }}\n",
                "      }}\n",
                "    }}\n",
                "  }},\n",
                "  \"plugins\": {{}}\n",
                "}}\n",
            ),
            vault_id = vault_id
        ),
    )
    .expect("write vault_local settings");

    // Step 3: Reopen vault, verify effective overrides apply, then perform unrelated toggles.
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&config_file)
        .expect("reload settings");
    let _ = core
        .configure_core_plugins_dir(&core_dir)
        .expect("load core plugins");
    let _ = core.open_vault(vault_str, false).expect("reopen vault");

    let _ = core
        .set_global_wasm_enabled(false)
        .expect("toggle global wasm");
    let _ = core
        .set_plugin_enabled("ext-toggle", false)
        .expect("disable ext-toggle");

    // Step 4: Inspect fresh CoreApi opening a different vault (pure device settings):
    // - allow_external must still be false (not leaked from vault_local)
    // - opt-toggle must still be disabled in device settings (not erased by vault_local)
    // - app-pdf must still be enabled in device settings (not leaked as disabled from vault_local)
    // - ext-toggle is disabled in device settings
    let mut clean = CoreApi::new(RuntimeMode::LocalVault);
    let _ = clean
        .configure_settings_path(&config_file)
        .expect("load device settings");
    let _ = clean
        .configure_core_plugins_dir(&core_dir)
        .expect("load core plugins");
    let _ = clean
        .open_vault(other_vault_dir.to_str().expect("utf8 path"), false)
        .expect("open second vault");

    let snapshot = clean.settings_snapshot();
    assert_eq!(
        snapshot
            .effective
            .get_global_bool("plugins", "allow_external"),
        Some(false),
        "vault_local allow_external must never leak into device settings.json"
    );
    assert_eq!(
        snapshot
            .effective
            .get_global_bool("plugins", "wasm_enabled"),
        Some(false),
        "explicit device wasm_enabled update must persist"
    );
    let clean_plugins = clean.list_plugins();
    let pdf_clean = clean_plugins
        .iter()
        .find(|entry| entry.id == "app-pdf")
        .expect("app-pdf listed");
    assert!(
        pdf_clean.enabled && pdf_clean.active,
        "vault_local app-pdf disable must never leak into device settings.json"
    );
    let opt_toggle_clean = clean_plugins
        .iter()
        .find(|entry| entry.id == "opt-toggle")
        .expect("opt-toggle listed");
    assert!(
        !opt_toggle_clean.enabled && !opt_toggle_clean.active,
        "vault_local opt-toggle enable must never erase device disable in device settings.json"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn wasm_commit_enforces_mutation_cap_and_rejects_in_place_plugin_reload() {
    let workspace = common::unique_temp_vault("wasm-commit-hardening");
    let vault_dir = workspace.join("vault");
    let core_copy_dir = workspace.join("core-plugins");
    fs::create_dir_all(&vault_dir).expect("create vault");
    copy_directory_tree(
        &common::repo_core_plugins_dir().join("app-pdf"),
        &core_copy_dir.join("app-pdf"),
    )
    .expect("copy core app-pdf plugin");
    fs::write(vault_dir.join("sample.pdf"), b"%PDF-1.7\n%%EOF\n").expect("write pdf");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_core_plugins_dir(&core_copy_dir)
        .expect("load copied app-pdf plugin");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    // 1. >64 settingsMutations in a single WASM commit must be rejected before applying.
    let prepared = core
        .prepare_plugin_command(
            "app-pdf",
            "inspect_pdf",
            &serde_json::json!({ "relativePath": "sample.pdf" }),
        )
        .expect("prepare app-pdf command");
    let excessive_mutations: Vec<serde_json::Value> = (0..65)
        .map(|index| {
            serde_json::json!({
                "bucket": "device",
                "key": format!("opt_{index}"),
                "value": index,
            })
        })
        .collect();
    let response_too_many = serde_json::json!({ "settingsMutations": excessive_mutations });
    assert!(matches!(
        core.commit_plugin_command(&prepared, &response_too_many),
        Err(CoreError::ConfigMaxOptionsExceeded { max_options: 64 })
    ));

    // 2. Modifying the plugin package and reloading Core plugins in-place (same vault_epoch)
    // must cause commit_plugin_command to reject the stale prepared command.
    fs::write(
        core_copy_dir.join("app-pdf").join("ui").join("app-pdf.css"),
        "/* reloaded package hash */\n",
    )
    .expect("mutate copied core plugin file");
    let _ = core
        .configure_core_plugins_dir(&core_copy_dir)
        .expect("reload mutated core plugin in-place");
    let ok_response = serde_json::json!({ "isValidPdf": true });
    assert!(
        core.commit_plugin_command(&prepared, &ok_response).is_err(),
        "commit must reject command prepared against a different package SHA-256"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[cfg(unix)]
#[test]
fn prepared_wasm_command_rejects_intermediate_directory_symlink_toctou_swap() {
    use std::os::unix::fs::symlink;

    let workspace = common::unique_temp_vault("wasm-toctou-symlink");
    let vault_dir = workspace.join("vault");
    let outside_dir = workspace.join("outside");
    let docs_dir = vault_dir.join("docs");
    fs::create_dir_all(&docs_dir).expect("create docs dir");
    fs::create_dir_all(&outside_dir).expect("create outside dir");
    fs::write(
        docs_dir.join("sample.pdf"),
        "%PDF-1.7\n1 0 obj << /Type /Page >> endobj\ntrailer\n%%EOF\n",
    )
    .expect("write inside pdf");
    fs::write(
        outside_dir.join("sample.pdf"),
        "%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Type /Page >> endobj\ntrailer\n%%EOF\n",
    )
    .expect("write outside pdf");

    let mut core = common::core_with_app_plugins();
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");

    let prepared = core
        .prepare_plugin_command(
            "app-pdf",
            "inspect_pdf",
            &serde_json::json!({ "relativePath": "docs/sample.pdf" }),
        )
        .expect("prepare valid vault file");

    // Simulate TOCTOU swap: replace <vault>/docs with a symlink to outside_dir before execute().
    fs::remove_dir_all(&docs_dir).expect("remove real docs dir");
    symlink(&outside_dir, &docs_dir).expect("replace docs with outside symlink");

    let error = prepared
        .execute()
        .expect_err("intermediate directory symlink swap must be rejected on execute");
    assert!(
        matches!(error, CoreError::Plugin(PluginError::InvalidRelativePath)),
        "expected InvalidRelativePath on TOCTOU symlink swap, got {error:?}"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn open_vault_isolates_malformed_external_plugin_and_corrupt_nomp_while_loading_valid_siblings() {
    let workspace = common::unique_temp_vault("broken-external-isolation");
    let vault_dir = workspace.join("vault");
    let plugins_dir = vault_dir.join(".stratomicon").join("plugins");
    let broken_dir = plugins_dir.join("aaa-broken-plugin");
    fs::create_dir_all(&broken_dir).expect("create broken plugin dir");
    fs::write(
        broken_dir.join("plugin.nom"),
        "invalid_nom_syntax { missing",
    )
    .expect("write malformed plugin.nom");
    fs::write(plugins_dir.join("bbb-corrupt.nomp"), b"not a zip archive")
        .expect("write corrupt .nomp");

    let mock_source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("examples")
        .join("mock-external");
    copy_directory_tree(&mock_source, &plugins_dir.join("ccc-mock-external"))
        .expect("copy valid mock-external sibling");

    let mut core = common::core_with_app_plugins();
    core.configure_settings_path(&workspace.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings path");
    let _ = core
        .settings_set(
            &SettingsScope::global("logging").expect("logging scope"),
            "enabled",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("enable logging");

    let snapshot = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("broken external plugins must NOT brick open_vault");
    assert_eq!(snapshot.stats.entity_count, 0);

    let loaded = core.list_plugins();
    assert!(
        loaded.iter().any(|p| p.id == "mock-external"),
        "valid sibling external plugin must still load alongside broken candidates"
    );

    let log_snapshot = core.get_log_snapshot();
    let skipped_errors: Vec<_> = log_snapshot
        .lines
        .iter()
        .filter(|entry| {
            entry.level == Some(LogLevel::Error)
                && entry.text.contains("plugins.external.candidate_failed")
        })
        .collect();
    assert_eq!(
        skipped_errors.len(),
        2,
        "expected Error diagnostics for both broken dir and corrupt .nomp: {skipped_errors:?}"
    );
    let runtime = core.get_runtime_status();
    assert_eq!(runtime.external_plugin_errors.len(), 2);
    assert!(runtime
        .external_plugin_errors
        .iter()
        .any(|item| item.candidate_name == "aaa-broken-plugin"
            && item.reason.contains("aaa-broken-plugin")));
    assert!(runtime
        .external_plugin_errors
        .iter()
        .any(|item| item.candidate_name == "bbb-corrupt.nomp"
            && item.reason.contains("bbb-corrupt.nomp")));

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn vault_local_plugin_policy_denies_cannot_be_bypassed_and_revocations_do_not_resurrect() {
    let workspace = common::unique_temp_vault("vault-local-policy-sync");
    let config_dir = workspace.join("app-state");
    let config_file = config_dir.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let core_dir = workspace.join("core-plugins");
    copy_directory_tree(
        &common::repo_core_plugins_dir().join("app-pdf"),
        &core_dir.join("app-pdf"),
    )
    .expect("copy app-pdf plugin");
    let opt_dir = core_dir.join("opt-toggle");
    fs::create_dir_all(&opt_dir).expect("create opt-toggle dir");
    fs::write(
        opt_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7oPtPoL001 2026-12-23T00:00:00Z {\n    plugin_spec 0.5.0\n    id opt-toggle\n    name \"Opt toggle\"\n    version 0.1.0\n    origin core\n}\n",
    )
    .expect("write opt-toggle manifest");

    let ext_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("ext-host");
    fs::create_dir_all(&ext_dir).expect("create ext-host dir");
    fs::write(
        ext_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7eXtHoSt01 2026-12-23T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id ext-host\n",
            "    name \"External host tool\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions system_fs:read system_fs:write os:launch wasm:execute\n",
            "    wasm wasm-main 2026-12-23T00:00:00Z {\n",
            "        path \"tool.wasm\"\n",
            "        mode optional\n",
            "        commands run\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write ext-host manifest");
    fs::write(ext_dir.join("tool.wasm"), b"\0asm\x01\0\0\0").expect("write tool.wasm");

    // Open vault once to register vault_id and inspect ext-host package_sha256.
    let mut setup = CoreApi::new(RuntimeMode::LocalVault);
    let _ = setup
        .configure_settings_path(&config_file)
        .expect("configure settings");
    let _ = setup
        .configure_core_plugins_dir(&core_dir)
        .expect("load core plugins");
    let vault_str = vault_dir.to_str().expect("utf8 path");
    let _ = setup.open_vault(vault_str, false).expect("open vault");
    let vault_id = setup
        .list_vaults()
        .active_vault_id
        .expect("registered vault id");
    let digest = setup
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "ext-host")
        .and_then(|entry| entry.package_sha256)
        .expect("ext-host package sha256");
    assert!(setup.close_vault());

    // Write vault_local granting allow_external, host permissions, opt-toggle enabled=true,
    // while explicitly denying wasm_approved=false on ext-host and enabled=false on app-pdf.
    let vault_local_dir = config_dir.join("vaults").join(&vault_id);
    fs::create_dir_all(&vault_local_dir).expect("create vault_local dir");
    fs::write(
        vault_local_dir.join(LOCAL_SETTINGS_FILE_NAME),
        format!(
            concat!(
                "{{\n",
                "  \"schemaVersion\": 1,\n",
                "  \"tier\": \"vault_local\",\n",
                "  \"vaultId\": \"{vault_id}\",\n",
                "  \"updatedUtc\": \"2026-12-23T00:00:00Z\",\n",
                "  \"global\": {{\n",
                "    \"plugins\": {{\n",
                "      \"allow_external\": true,\n",
                "      \"policies\": {{\n",
                "        \"ext-host\": {{\n",
                "          \"approved_permissions\": [\"os:launch\", \"system_fs:read\", \"system_fs:write\"],\n",
                "          \"permissions_sha256\": \"{digest}\",\n",
                "          \"wasm_approved\": false\n",
                "        }},\n",
                "        \"opt-toggle\": {{ \"enabled\": true }},\n",
                "        \"app-pdf\": {{ \"enabled\": false }}\n",
                "      }}\n",
                "    }}\n",
                "  }},\n",
                "  \"plugins\": {{}}\n",
                "}}\n",
            ),
            vault_id = vault_id,
            digest = digest
        ),
    )
    .expect("write vault_local settings");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&config_file)
        .expect("load device settings");
    let _ = core
        .configure_core_plugins_dir(&core_dir)
        .expect("load core plugins");
    let _ = core.open_vault(vault_str, false).expect("reopen vault");

    // Preconditions from vault_local.
    core.require_plugin_host_permission("ext-host", PluginPermission::SystemFsWrite)
        .expect("vault_local approved system_fs:write");
    assert!(
        !core
            .list_plugins()
            .into_iter()
            .find(|entry| entry.id == "ext-host")
            .expect("ext-host")
            .wasm_approved
    );

    // 1. Deny bypass check: vault_local explicit denies must not be bypassed in memory.
    let wasm_attempt = core
        .set_plugin_wasm_approval("ext-host", true)
        .expect("device wasm approval write");
    assert!(
        !wasm_attempt.wasm_approved,
        "vault_local wasm_approved=false deny must remain effective in memory"
    );
    let pdf_attempt = core
        .set_plugin_enabled("app-pdf", true)
        .expect("device app-pdf enable write");
    assert!(
        !pdf_attempt.enabled && !pdf_attempt.active,
        "vault_local enabled=false deny must remain effective in memory"
    );

    // 2. Revocation resurrection check: explicit revocations must persist past unrelated config writes.
    let revoked_host = core
        .set_plugin_host_permissions("ext-host", &[])
        .expect("revoke host permissions");
    assert_eq!(
        revoked_host.approved_host_permissions,
        Vec::<PluginPermission>::new()
    );
    assert!(core
        .require_plugin_host_permission("ext-host", PluginPermission::SystemFsWrite)
        .is_err());

    let disabled_opt = core
        .set_plugin_enabled("opt-toggle", false)
        .expect("disable opt-toggle");
    assert!(!disabled_opt.enabled && !disabled_opt.active);

    let _ = core
        .set_allow_external_plugins(false)
        .expect("revoke allow_external");
    assert!(core
        .list_plugins()
        .iter()
        .all(|entry| entry.id != "ext-host" || !entry.active));

    // Trigger apply_post_settings_effects with an unrelated settings write.
    let _ = core
        .settings_set(
            &SettingsScope::global("global").expect("global scope"),
            "theme",
            SettingsValue::String("light".to_owned()),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("unrelated theme write");

    assert!(
        core.require_plugin_host_permission("ext-host", PluginPermission::SystemFsWrite)
            .is_err(),
        "revoked system_fs:write must NOT resurrect after unrelated settings write"
    );
    assert!(
        core.list_plugins()
            .iter()
            .all(|entry| entry.id != "ext-host" || !entry.active),
        "revoked allow_external must NOT resurrect after unrelated settings write"
    );
    assert!(
        core.list_plugins()
            .into_iter()
            .find(|entry| entry.id == "opt-toggle")
            .is_some_and(|entry| !entry.enabled && !entry.active),
        "revoked opt-toggle must NOT resurrect after unrelated settings write"
    );

    // 3. Verify vault_local wasm_approved=true and partial host-permission shrink revocations
    //    do not resurrect across unrelated settings writes.
    assert!(core.close_vault());
    fs::write(
        vault_local_dir.join(LOCAL_SETTINGS_FILE_NAME),
        format!(
            concat!(
                "{{\n",
                "  \"schemaVersion\": 1,\n",
                "  \"tier\": \"vault_local\",\n",
                "  \"vaultId\": \"{vault_id}\",\n",
                "  \"updatedUtc\": \"2026-12-23T00:00:00Z\",\n",
                "  \"global\": {{\n",
                "    \"plugins\": {{\n",
                "      \"allow_external\": true,\n",
                "      \"policies\": {{\n",
                "        \"ext-host\": {{\n",
                "          \"approved_permissions\": [\"os:launch\", \"system_fs:read\", \"system_fs:write\"],\n",
                "          \"permissions_sha256\": \"{digest}\",\n",
                "          \"wasm_approved\": true,\n",
                "          \"wasm_sha256\": \"{digest}\"\n",
                "        }}\n",
                "      }}\n",
                "    }}\n",
                "  }},\n",
                "  \"plugins\": {{}}\n",
                "}}\n",
            ),
            vault_id = vault_id,
            digest = digest
        ),
    )
    .expect("write vault_local wasm+host grants");
    let _ = core
        .open_vault(vault_str, false)
        .expect("reopen vault with wasm grant");
    assert!(core
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "ext-host")
        .is_some_and(|entry| entry.wasm_approved));

    let revoked_wasm = core
        .set_plugin_wasm_approval("ext-host", false)
        .expect("revoke vault_local wasm approval");
    assert!(!revoked_wasm.wasm_approved);
    let narrowed_host = core
        .set_plugin_host_permissions("ext-host", &[PluginPermission::SystemFsRead])
        .expect("narrow host permissions to system_fs:read only");
    assert_eq!(
        narrowed_host.approved_host_permissions,
        vec![PluginPermission::SystemFsRead]
    );

    let _ = core
        .settings_set(
            &SettingsScope::global("global").expect("global scope"),
            "theme",
            SettingsValue::String("dark".to_owned()),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("second unrelated theme write");
    assert!(
        core.list_plugins()
            .into_iter()
            .find(|entry| entry.id == "ext-host")
            .is_some_and(|entry| !entry.wasm_approved),
        "revoked vault_local wasm_approved must NOT resurrect on unrelated settings write"
    );
    assert!(core
        .require_plugin_host_permission("ext-host", PluginPermission::SystemFsRead)
        .is_ok());
    assert!(
        core.require_plugin_host_permission("ext-host", PluginPermission::SystemFsWrite)
            .is_err(),
        "narrowed-away system_fs:write must NOT resurrect on unrelated settings write"
    );
    assert!(
        core.require_plugin_host_permission("ext-host", PluginPermission::OsLaunch)
            .is_err(),
        "narrowed-away os:launch must NOT resurrect on unrelated settings write"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn failed_configure_core_plugins_dir_preserves_existing_core_plugins_and_ruleset_parity() {
    let workspace = common::unique_temp_vault("core-plugins-atomic-reload");
    let bad_dir = workspace.join("bad-core");
    fs::create_dir_all(bad_dir.join("broken-core")).expect("create broken core dir");
    fs::write(
        bad_dir.join("broken-core").join("plugin.nom"),
        "invalid { syntax",
    )
    .expect("write invalid core plugin.nom");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let loaded_count = core
        .configure_core_plugins_dir(&common::repo_core_plugins_dir())
        .expect("load valid bundled Core plugins");
    assert!(loaded_count > 0);
    assert!(core
        .list_plugins()
        .iter()
        .any(|entry| entry.id == "app-docs"));
    assert!(core.ruleset_registry().entity_rule("document").is_some());

    // 1. Failing configure_core_plugins_dir_excluding must preserve loaded Core plugins and rulesets.
    let err = core
        .configure_core_plugins_dir(&bad_dir)
        .expect_err("malformed Core plugin manifest must fail");
    assert!(matches!(err, CoreError::Plugin(_)));
    assert!(
        core.list_plugins()
            .iter()
            .any(|entry| entry.id == "app-docs"),
        "failed configure_core_plugins_dir must preserve previously loaded Core plugins"
    );
    assert!(
        core.ruleset_registry().entity_rule("document").is_some(),
        "failed configure_core_plugins_dir must preserve compiled Core rulesets"
    );

    // 2. Failing configure_core_plugins_dir_verified (duplicate ID colliding with loaded external plugin)
    //    must also preserve previously loaded Core plugins.
    let vault_dir = workspace.join("vault");
    let ext_collide = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("ext-collide");
    fs::create_dir_all(&ext_collide).expect("create colliding external plugin");
    fs::write(
        ext_collide.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7eXtCoLl01 2026-12-23T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-collide\n    name \"Ext collide\"\n    version 0.1.0\n    origin external\n}\n",
    )
    .expect("write ext-collide manifest");
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault with ext-collide");

    let verified_bad_dir = workspace.join("verified-collide-core");
    let core_collide = verified_bad_dir.join("ext-collide");
    fs::create_dir_all(&core_collide).expect("create colliding core dir");
    fs::write(
        core_collide.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7cOrCoLl01 2026-12-23T00:00:00Z {\n    plugin_spec 0.5.0\n    id ext-collide\n    name \"Core collide\"\n    version 0.1.0\n    origin core\n}\n",
    )
    .expect("write colliding core manifest");
    let hash = stratomicon_plugin::compute_directory_package_sha256(&core_collide)
        .expect("hash core-collide");
    let mut whitelist = CorePluginWhitelist::new();
    whitelist
        .insert("ext-collide".to_owned(), hash)
        .expect("insert whitelist entry");

    let verified_err = core
        .configure_core_plugins_dir_verified(&verified_bad_dir, &whitelist, &[])
        .expect_err("core plugin colliding with loaded external plugin must fail");
    assert!(matches!(
        verified_err,
        CoreError::Plugin(PluginError::DuplicatePluginId)
    ));
    assert!(
        core.list_plugins()
            .iter()
            .any(|entry| entry.id == "app-docs"),
        "failed configure_core_plugins_dir_verified must preserve previously loaded Core plugins"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn vault_local_stale_pins_and_narrow_grants_must_not_block_reapproval_or_expansion() {
    let workspace = common::unique_temp_vault("vault-local-reapprove");
    let config_dir = workspace.join("config");
    let config_file = config_dir.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let external_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("ext-host");
    fs::create_dir_all(&external_dir).expect("create ext-host");
    fs::write(
        external_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7eXtHoSt01 2026-12-23T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id ext-host\n",
            "    name \"External host tool\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions system_fs:read os:launch wasm:execute\n",
            "    wasm wasm-main 2026-12-23T00:00:00Z {\n",
            "        path \"tool.wasm\"\n",
            "        mode optional\n",
            "        commands run\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write manifest");
    fs::write(external_dir.join("tool.wasm"), b"\0asm\x01\0\0\0").expect("write v1 wasm");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&config_file)
        .expect("configure settings");
    let vault_str = vault_dir.to_str().expect("utf8 vault");
    let _ = core.open_vault(vault_str, false).expect("open vault");
    let vault_id = core.list_vaults().active_vault_id.expect("vault id");
    let old_digest = core
        .list_plugins()
        .into_iter()
        .find(|plugin| plugin.id == "ext-host")
        .and_then(|plugin| plugin.package_sha256)
        .expect("old digest");
    assert!(core.close_vault());

    // Seed vault_local with v1 hash-pinned grants.
    let vault_local_dir = config_dir.join("vaults").join(&vault_id);
    fs::create_dir_all(&vault_local_dir).expect("create vault_local dir");
    let vault_local_v1 = format!(
        concat!(
            "{{\n",
            "  \"schemaVersion\": 1,\n",
            "  \"tier\": \"vault_local\",\n",
            "  \"vaultId\": \"{vault_id}\",\n",
            "  \"updatedUtc\": \"2026-12-23T00:00:00Z\",\n",
            "  \"global\": {{\n",
            "    \"plugins\": {{\n",
            "      \"allow_external\": true,\n",
            "      \"policies\": {{\n",
            "        \"ext-host\": {{\n",
            "          \"approved_permissions\": [\"system_fs:read\"],\n",
            "          \"permissions_sha256\": \"{old_digest}\",\n",
            "          \"wasm_approved\": true,\n",
            "          \"wasm_sha256\": \"{old_digest}\"\n",
            "        }}\n",
            "      }}\n",
            "    }}\n",
            "  }},\n",
            "  \"plugins\": {{}}\n",
            "}}\n",
        ),
        vault_id = vault_id,
        old_digest = old_digest
    );
    fs::write(
        vault_local_dir.join(LOCAL_SETTINGS_FILE_NAME),
        &vault_local_v1,
    )
    .expect("write vault_local");

    // Case C: Expanding [system_fs:read] -> [system_fs:read, os:launch] must take effect in active vault.
    let _ = core.open_vault(vault_str, false).expect("open v1");
    let expanded = core
        .set_plugin_host_permissions(
            "ext-host",
            &[PluginPermission::SystemFsRead, PluginPermission::OsLaunch],
        )
        .expect("expand host permissions");
    assert_eq!(
        expanded.approved_host_permissions,
        vec![PluginPermission::OsLaunch, PluginPermission::SystemFsRead],
        "expanding host permissions must not be silently dropped by narrow vault_local grant"
    );
    assert!(core.close_vault());

    // Re-seed stale v1 pin in vault_local, then upgrade plugin bytes so package_sha256 changes.
    fs::write(
        vault_local_dir.join(LOCAL_SETTINGS_FILE_NAME),
        &vault_local_v1,
    )
    .expect("write stale v1 vault_local");
    fs::write(external_dir.join("tool.wasm"), b"\0asm\x01\0\0\0\x00").expect("write v2 wasm");
    let _ = core.open_vault(vault_str, false).expect("open v2");

    // Case A: Re-approving WASM for v2 must succeed despite stale vault_local pin.
    let reapproved_wasm = core
        .set_plugin_wasm_approval("ext-host", true)
        .expect("reapprove v2 wasm");
    assert!(
        reapproved_wasm.wasm_approved,
        "re-approving WASM after plugin upgrade must succeed when vault_local held a stale pin"
    );

    // Case B: Re-approving system_fs:read for v2 must succeed despite stale vault_local pin.
    let reapproved_host = core
        .set_plugin_host_permissions("ext-host", &[PluginPermission::SystemFsRead])
        .expect("reapprove v2 host permission");
    assert_eq!(
        reapproved_host.approved_host_permissions,
        vec![PluginPermission::SystemFsRead],
        "re-approving host permission after plugin upgrade must succeed when vault_local held a stale pin"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn every_extension_listed_by_list_file_handlers_must_be_configurable_via_set_file_handler() {
    let workspace = common::unique_temp_vault("file-handler-ext-mismatch");
    let vault_dir = workspace.join("vault");
    let external_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("cpp-viewer");
    fs::create_dir_all(external_dir.join("ui")).expect("create plugin dir");
    fs::write(
        external_dir.join("ui").join("cpp-viewer.js"),
        "export function activate() {}\n",
    )
    .expect("write ui script");
    fs::write(
        external_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7cPpViEw01 2026-12-23T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id cpp-viewer\n",
            "    name \"C++ viewer\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions file:read\n",
            "    file_handler fh-cpp 2026-12-23T00:00:00Z {\n",
            "        extensions \".c++\" \"._tmp\" \".-bak\" \".cpp\"\n",
            "        priority 10\n",
            "        mode view\n",
            "    }\n",
            "    ui ui-main 2026-12-23T00:00:00Z {\n",
            "        entry \"ui/cpp-viewer.js\"\n",
            "        tag_name stratomicon-cpp-viewer\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write plugin.nom");
    fs::write(vault_dir.join("main.c++"), "int main() { return 0; }\n").expect("write main.c++");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 vault"), false)
        .expect("open vault");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allow external plugins");

    let handlers = core.list_file_handlers();
    assert!(
        handlers.iter().any(|entry| entry.extension == ".cpp"),
        "STRAT-CONFIG-008 valid extension .cpp must be listed"
    );
    for unconfigurable in [".c++", "._tmp", ".-bak"] {
        assert!(
            !handlers.iter().any(|entry| entry.extension == unconfigurable),
            "non-STRAT-CONFIG-008 extension `{unconfigurable}` must not be advertised in list_file_handlers"
        );
    }
    for entry in &handlers {
        let updated = core.set_file_handler(&entry.extension, "external");
        assert!(
            updated.is_ok(),
            "every extension returned by list_file_handlers (`{}`) must be accepted by set_file_handler: {updated:?}",
            entry.extension
        );
    }

    // Plugin file dispatch for .c++ must remain functional even though .c++ is excluded from settings.json overrides.
    let opened = core
        .open_vault_file("main.c++", None)
        .expect("open main.c++");
    assert!(
        matches!(opened, OpenedVaultFile::PluginHandled { .. }),
        "plugin dispatch for .c++ must remain active: {opened:?}"
    );
    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn partial_vault_local_revocation_on_device_write_failure_must_resync_rulesets_and_emit_events() {
    let workspace = common::unique_temp_vault("partial-policy-revoke-rulesets");
    let config_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let ext_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("ext-rules");
    fs::create_dir_all(ext_dir.join("rulesets")).expect("create ext ruleset dir");
    fs::write(
        ext_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7eXtRuLe01 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id ext-rules\n",
            "    name \"External rules\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    ruleset_file rs-main 2026-12-06T00:00:00Z {\n",
            "        path \"rulesets/schema.nom\"\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write plugin.nom");
    fs::write(
        ext_dir.join("rulesets").join("schema.nom"),
        "NOM 1.0.0\n\nruleset 7rUlEeXt01 2026-12-06T00:00:00Z {\n    ruleset_spec 0.5.0\n    namespace ext-rules\n    version 0.1.0\n}\n",
    )
    .expect("write schema.nom");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&config_file)
        .expect("init device settings");
    let vault_str = vault_dir.to_str().expect("utf8");
    let _ = core.open_vault(vault_str, false).expect("register vault");
    let vault_id = core.list_vaults().active_vault_id.expect("vault id");
    assert!(core.close_vault());

    let vault_local_dir = workspace.join("vaults").join(&vault_id);
    fs::create_dir_all(&vault_local_dir).expect("create vault_local dir");
    fs::write(
        vault_local_dir.join(LOCAL_SETTINGS_FILE_NAME),
        format!(
            concat!(
                "{{\n",
                "  \"schemaVersion\": 1,\n",
                "  \"tier\": \"vault_local\",\n",
                "  \"vaultId\": \"{vault_id}\",\n",
                "  \"updatedUtc\": \"2026-12-23T00:00:00Z\",\n",
                "  \"global\": {{\n",
                "    \"plugins\": {{\n",
                "      \"allow_external\": true\n",
                "    }}\n",
                "  }},\n",
                "  \"plugins\": {{}}\n",
                "}}\n",
            ),
            vault_id = vault_id
        ),
    )
    .expect("write vault_local settings");

    let _ = core
        .open_vault(vault_str, false)
        .expect("reopen with vault_local allow_external=true");
    assert!(core
        .list_plugins()
        .iter()
        .any(|plugin| plugin.id == "ext-rules" && plugin.active));
    assert!(core
        .ruleset_registry()
        .rulesets()
        .iter()
        .any(|meta| meta.namespace == "ext-rules"));

    // Cause device settings.json write to fail while vault_local revocation still succeeds.
    fs::remove_file(&config_file).expect("remove device settings.json");
    fs::create_dir(&config_file).expect("replace device settings.json with directory");
    let cursor = core.current_event_seq();

    assert!(
        core.set_allow_external_plugins(false).is_err(),
        "device settings write must fail when settings.json is a directory"
    );

    assert!(
        !core
            .list_plugins()
            .iter()
            .any(|plugin| plugin.id == "ext-rules" && plugin.active),
        "ext-rules is now inactive"
    );
    assert!(
        !core
            .ruleset_registry()
            .rulesets()
            .iter()
            .any(|meta| meta.namespace == "ext-rules"),
        "revoked inactive plugin ruleset must not remain active in PluginService::rulesets"
    );
    assert!(
        !core
            .read_handle()
            .ruleset_registry()
            .rulesets()
            .iter()
            .any(|meta| meta.namespace == "ext-rules"),
        "revoked inactive plugin ruleset must not remain published in CoreReadHandle"
    );
    let events = match core.events_since(cursor) {
        EventReplay::Events(list) => Some(list),
        EventReplay::ResyncRequired { .. } => None,
    }
    .expect("expected retained events");
    assert!(
        events
            .iter()
            .any(|envelope| matches!(envelope.event, CoreEvent::PluginsChanged)),
        "must emit CoreEvent::PluginsChanged when vault_local revocation changed effective plugin policy"
    );
    assert!(
        events.iter().any(|envelope| matches!(
            envelope.event,
            CoreEvent::SettingsChanged {
                bucket: SettingsBucket::VaultLocal,
                scope: SettingsScope::Global(ref domain),
                ..
            } if domain == "plugins"
        )),
        "must emit CoreEvent::SettingsChanged for global:plugins when vault_local revocation mutated effective settings"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn partial_vault_local_revocation_in_plugin_enabled_and_approvals_must_resync_and_emit_events() {
    let workspace = common::unique_temp_vault("partial-policy-revoke-per-plugin");
    let config_file = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let ext_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("ext-full");
    fs::create_dir_all(ext_dir.join("rulesets")).expect("create ext ruleset dir");
    fs::write(ext_dir.join("tool.wasm"), b"\0asm\x01\0\0\0").expect("write tool.wasm");
    fs::write(
        ext_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 7eXtFuLl01 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id ext-full\n",
            "    name \"External full\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions file:read wasm:execute system_fs:read\n",
            "    wasm wasm-main 2026-12-06T00:00:00Z {\n",
            "        path \"tool.wasm\"\n",
            "        mode required\n",
            "        commands run\n",
            "    }\n",
            "    ruleset_file rs-main 2026-12-06T00:00:00Z {\n",
            "        path \"rulesets/schema.nom\"\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write plugin.nom");
    fs::write(
        ext_dir.join("rulesets").join("schema.nom"),
        "NOM 1.0.0\n\nruleset 7rUlEfUl01 2026-12-06T00:00:00Z {\n    ruleset_spec 0.5.0\n    namespace ext-full\n    version 0.1.0\n}\n",
    )
    .expect("write schema.nom");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&config_file)
        .expect("init device settings");
    let vault_str = vault_dir.to_str().expect("utf8");
    let _ = core.open_vault(vault_str, false).expect("open vault");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");
    let package_sha = core
        .list_plugins()
        .into_iter()
        .find(|plugin| plugin.id == "ext-full")
        .and_then(|plugin| plugin.package_sha256)
        .expect("package sha256");
    // Disable ext-full in device settings so vault_local enabled=true overrides it.
    let _ = core
        .set_plugin_enabled("ext-full", false)
        .expect("disable ext-full in device settings");
    let vault_id = core.list_vaults().active_vault_id.expect("vault id");
    assert!(core.close_vault());

    let vault_local_dir = workspace.join("vaults").join(&vault_id);
    fs::create_dir_all(&vault_local_dir).expect("create vault_local dir");
    fs::write(
        vault_local_dir.join(LOCAL_SETTINGS_FILE_NAME),
        format!(
            concat!(
                "{{\n",
                "  \"schemaVersion\": 1,\n",
                "  \"tier\": \"vault_local\",\n",
                "  \"vaultId\": \"{vault_id}\",\n",
                "  \"updatedUtc\": \"2026-12-23T00:00:00Z\",\n",
                "  \"global\": {{\n",
                "    \"plugins\": {{\n",
                "      \"policies\": {{\n",
                "        \"ext-full\": {{\n",
                "          \"enabled\": true,\n",
                "          \"wasm_approved\": true,\n",
                "          \"wasm_sha256\": \"{package_sha}\",\n",
                "          \"approved_permissions\": [\"system_fs:read\"],\n",
                "          \"permissions_sha256\": \"{package_sha}\"\n",
                "        }}\n",
                "      }}\n",
                "    }}\n",
                "  }},\n",
                "  \"plugins\": {{}}\n",
                "}}\n",
            ),
            vault_id = vault_id,
            package_sha = package_sha,
        ),
    )
    .expect("write vault_local settings");

    let _ = core
        .open_vault(vault_str, false)
        .expect("reopen with vault_local grants");
    let active_before = core
        .list_plugins()
        .into_iter()
        .find(|plugin| plugin.id == "ext-full")
        .expect("ext-full descriptor");
    assert!(active_before.active);
    assert!(active_before.wasm_approved);
    assert_eq!(
        active_before.approved_host_permissions,
        vec![PluginPermission::SystemFsRead]
    );
    assert!(core
        .ruleset_registry()
        .rulesets()
        .iter()
        .any(|meta| meta.namespace == "ext-full"));

    // Cause device settings.json writes to fail while vault_local revocations succeed.
    fs::remove_file(&config_file).expect("remove device settings.json");
    fs::create_dir(&config_file).expect("replace device settings.json with directory");

    // 1. Revoke host permissions -> must emit PluginsChanged and SettingsChanged.
    let cursor_host = core.current_event_seq();
    assert!(core.set_plugin_host_permissions("ext-full", &[]).is_err());
    let after_host = core
        .list_plugins()
        .into_iter()
        .find(|plugin| plugin.id == "ext-full")
        .expect("ext-full after host revoke");
    assert_eq!(
        after_host.approved_host_permissions,
        Vec::<PluginPermission>::new()
    );
    let host_events = match core.events_since(cursor_host) {
        EventReplay::Events(list) => Some(list),
        EventReplay::ResyncRequired { .. } => None,
    }
    .expect("expected host events");
    assert!(host_events
        .iter()
        .any(|envelope| matches!(envelope.event, CoreEvent::PluginsChanged)));
    assert!(host_events.iter().any(|envelope| matches!(
        envelope.event,
        CoreEvent::SettingsChanged {
            bucket: SettingsBucket::VaultLocal,
            scope: SettingsScope::Global(ref domain),
            ..
        } if domain == "plugins"
    )));

    // 2. Disable plugin via set_plugin_enabled(false) while still active -> vault_local
    // enabled=true is revoked, falling back to device enabled=false, unloading ruleset and
    // emitting both PluginsChanged and SettingsChanged.
    let cursor_enabled = core.current_event_seq();
    assert!(core.set_plugin_enabled("ext-full", false).is_err());
    let after_disable = core
        .list_plugins()
        .into_iter()
        .find(|plugin| plugin.id == "ext-full")
        .expect("ext-full after disable");
    assert!(!after_disable.enabled);
    assert!(!after_disable.active);
    assert!(
        !core
            .ruleset_registry()
            .rulesets()
            .iter()
            .any(|meta| meta.namespace == "ext-full"),
        "revoking vault_local enabled=true via partial rollback must unload ruleset"
    );
    assert!(!core
        .read_handle()
        .ruleset_registry()
        .rulesets()
        .iter()
        .any(|meta| meta.namespace == "ext-full"));
    let enabled_events = match core.events_since(cursor_enabled) {
        EventReplay::Events(list) => Some(list),
        EventReplay::ResyncRequired { .. } => None,
    }
    .expect("expected enabled events");
    assert!(enabled_events
        .iter()
        .any(|envelope| matches!(envelope.event, CoreEvent::PluginsChanged)));
    assert!(enabled_events.iter().any(|envelope| matches!(
        envelope.event,
        CoreEvent::SettingsChanged {
            bucket: SettingsBucket::VaultLocal,
            scope: SettingsScope::Global(ref domain),
            ..
        } if domain == "plugins"
    )));

    // 3. Revoke WASM approval -> vault_local wasm_approved=true is revoked, emitting
    // PluginsChanged and SettingsChanged.
    let cursor_wasm = core.current_event_seq();
    assert!(core.set_plugin_wasm_approval("ext-full", false).is_err());
    let after_wasm = core
        .list_plugins()
        .into_iter()
        .find(|plugin| plugin.id == "ext-full")
        .expect("ext-full after wasm revoke");
    assert!(!after_wasm.wasm_approved);
    let wasm_events = match core.events_since(cursor_wasm) {
        EventReplay::Events(list) => Some(list),
        EventReplay::ResyncRequired { .. } => None,
    }
    .expect("expected wasm events");
    assert!(wasm_events
        .iter()
        .any(|envelope| matches!(envelope.event, CoreEvent::PluginsChanged)));
    assert!(wasm_events.iter().any(|envelope| matches!(
        envelope.event,
        CoreEvent::SettingsChanged {
            bucket: SettingsBucket::VaultLocal,
            scope: SettingsScope::Global(ref domain),
            ..
        } if domain == "plugins"
    )));

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn app_ribbon_order_persists_and_prunes_disabled_and_cascade_disabled_plugins_atomically() {
    let workspace = common::unique_temp_vault("ribbon-order-prune");
    let config_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_one = workspace.join("vault-one");
    let vault_two = workspace.join("vault-two");
    let core_plugins_dir = common::repo_core_plugins_dir();
    let mock_source = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("plugins")
        .join("examples")
        .join("mock-external");
    let vault_one_ext_dir = vault_one
        .join(".stratomicon")
        .join("plugins")
        .join("mock-external");
    fs::create_dir_all(&vault_one).expect("create vault_one");
    fs::create_dir_all(&vault_two).expect("create vault_two");
    copy_directory_tree(&mock_source, &vault_one_ext_dir).expect("copy mock-external");

    let vault_one_str = vault_one.to_str().expect("utf8 vault_one");
    let vault_two_str = vault_two.to_str().expect("utf8 vault_two");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&config_path)
        .expect("attach device settings.json");
    core.configure_core_plugins_dir(&core_plugins_dir)
        .expect("load bundled core plugins");
    let _ = core
        .open_vault(vault_one_str, false)
        .expect("open vault_one with mock-external");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("enable external plugins");

    let app_scope = SettingsScope::global("app").expect("app scope");
    let initial_order = vec![
        "window:app-graph:app-graph:graph".to_owned(),
        "window:app-gallery:app-gallery:gallery".to_owned(),
        "window:mock-external:mock-external:mock-panel".to_owned(),
        "action:mock-external:quick-action".to_owned(),
        "window:app-docs:app-docs:documents".to_owned(),
    ];
    let _ = core
        .settings_set(
            &app_scope,
            "ribbon_order",
            SettingsValue::StringList(initial_order.clone()),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("persist app.ribbon_order");
    assert_eq!(
        core.settings_get(
            &app_scope,
            Some("ribbon_order"),
            SettingsReadView::Effective
        )
        .expect("read saved ribbon_order")
        .value,
        Some(SettingsValue::StringList(initial_order.clone()))
    );

    // 1. Switching to vault_two (without mock-external) must preserve mock-external's saved order.
    let _ = core
        .open_vault(vault_two_str, false)
        .expect("switch to vault_two");
    assert_eq!(
        core.settings_get(
            &app_scope,
            Some("ribbon_order"),
            SettingsReadView::Effective
        )
        .expect("read ribbon_order after vault switch")
        .value,
        Some(SettingsValue::StringList(initial_order)),
        "switching vaults must not delete saved ribbon positions of unloaded external plugins"
    );
    let _ = core
        .open_vault(vault_one_str, false)
        .expect("switch back to vault_one");

    // 2. Disabling app-graph directly deletes its ribbon entry and emits app SettingsChanged.
    let cursor_graph = core.current_event_seq();
    let disabled_graph = core
        .set_plugin_enabled("app-graph", false)
        .expect("disable app-graph");
    assert!(!disabled_graph.active);
    let expected_after_graph = vec![
        "window:app-gallery:app-gallery:gallery".to_owned(),
        "window:mock-external:mock-external:mock-panel".to_owned(),
        "action:mock-external:quick-action".to_owned(),
        "window:app-docs:app-docs:documents".to_owned(),
    ];
    assert_eq!(
        core.settings_get(
            &app_scope,
            Some("ribbon_order"),
            SettingsReadView::Effective
        )
        .expect("read ribbon_order after disabling app-graph")
        .value,
        Some(SettingsValue::StringList(expected_after_graph))
    );
    let graph_events = match core.events_since(cursor_graph) {
        EventReplay::Events(list) => Some(list),
        EventReplay::ResyncRequired { .. } => None,
    }
    .expect("events after disabling app-graph");
    assert!(
        graph_events.iter().any(|envelope| matches!(
            envelope.event,
            CoreEvent::SettingsChanged {
                bucket: SettingsBucket::Device,
                ref keys,
                scope: SettingsScope::Global(ref domain),
            } if domain == "app" && keys.iter().any(|key| key == "ribbon_order")
        )),
        "pruning ribbon_order on plugin disable must emit app SettingsChanged"
    );

    // 3. Disabling app-media cascades to app-gallery (DisabledByDependency) and prunes app-gallery.
    let _ = core
        .set_plugin_enabled("app-media", false)
        .expect("disable app-media");
    let expected_after_media = vec![
        "window:mock-external:mock-external:mock-panel".to_owned(),
        "action:mock-external:quick-action".to_owned(),
        "window:app-docs:app-docs:documents".to_owned(),
    ];
    assert_eq!(
        core.settings_get(
            &app_scope,
            Some("ribbon_order"),
            SettingsReadView::Effective
        )
        .expect("read ribbon_order after disabling app-media")
        .value,
        Some(SettingsValue::StringList(expected_after_media)),
        "disabling app-media must also prune DisabledByDependency dependent app-gallery"
    );

    // 4. Disabling allow_external disables active mock-external and prunes both its window and action entries,
    // leaving 1 entry that round-trips from disk as a 1-element StringList.
    let _ = core
        .set_allow_external_plugins(false)
        .expect("disable allow_external");
    let expected_after_external = vec!["window:app-docs:app-docs:documents".to_owned()];
    assert_eq!(
        core.settings_get(
            &app_scope,
            Some("ribbon_order"),
            SettingsReadView::Effective
        )
        .expect("read ribbon_order after disabling allow_external")
        .value,
        Some(SettingsValue::StringList(expected_after_external.clone()))
    );

    let mut reloaded = CoreApi::new(RuntimeMode::LocalVault);
    let _ = reloaded
        .configure_settings_path(&config_path)
        .expect("reload device settings.json from disk");
    reloaded
        .configure_core_plugins_dir(&core_plugins_dir)
        .expect("load core plugins in reloaded instance");
    assert_eq!(
        reloaded
            .settings_get(
                &app_scope,
                Some("ribbon_order"),
                SettingsReadView::Effective
            )
            .expect("read reloaded 1-element ribbon_order")
            .value,
        Some(SettingsValue::StringList(expected_after_external.clone())),
        "reloading 1-element app.ribbon_order from disk must preserve it as StringList"
    );

    // 5. Failed device settings.json persistence rolls back both plugin policy and ribbon_order atomically.
    let _ = reloaded
        .set_plugin_enabled("app-graph", true)
        .expect("re-enable app-graph");
    let rollback_order = vec![
        "window:app-graph:app-graph:graph".to_owned(),
        "window:app-docs:app-docs:documents".to_owned(),
    ];
    let _ = reloaded
        .settings_set(
            &app_scope,
            "ribbon_order",
            SettingsValue::StringList(rollback_order.clone()),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("save rollback_order");
    fs::remove_file(&config_path).expect("remove settings.json to inject write failure");
    fs::create_dir(&config_path).expect("replace settings.json with directory");
    assert!(
        reloaded.set_plugin_enabled("app-graph", false).is_err(),
        "disabling app-graph must fail when device settings.json cannot be written"
    );
    assert_eq!(
        reloaded
            .settings_get(
                &app_scope,
                Some("ribbon_order"),
                SettingsReadView::Effective
            )
            .expect("read ribbon_order after rollback")
            .value,
        Some(SettingsValue::StringList(rollback_order)),
        "failed plugin disable must roll back ribbon_order pruning atomically"
    );
    fs::remove_dir(&config_path).expect("remove injected failure directory");

    // 6. Generic settings_set on global:plugins is forbidden; disabling via set_allow_external_plugins prunes ribbon_order.
    let plugins_scope = SettingsScope::global("plugins").expect("plugins scope");
    let _ = reloaded
        .open_vault(vault_one_str, false)
        .expect("open vault_one in reloaded instance");
    let _ = reloaded
        .set_allow_external_plugins(true)
        .expect("re-enable allow_external");
    let _ = reloaded
        .settings_set(
            &app_scope,
            "ribbon_order",
            SettingsValue::StringList(vec![
                "window:mock-external:mock-external:mock-panel".to_owned(),
                "window:app-docs:app-docs:documents".to_owned(),
            ]),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("save external ribbon_order");
    assert!(matches!(
        reloaded.settings_set(
            &plugins_scope,
            "allow_external",
            SettingsValue::Bool(false),
            SettingsWriteOptions::new(SettingsBucket::Device),
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    let _ = reloaded
        .set_allow_external_plugins(false)
        .expect("disable allow_external via dedicated policy API");
    assert_eq!(
        reloaded
            .settings_get(
                &app_scope,
                Some("ribbon_order"),
                SettingsReadView::Effective
            )
            .expect("read ribbon_order after disabling allow_external")
            .value,
        Some(SettingsValue::StringList(vec![
            "window:app-docs:app-docs:documents".to_owned()
        ])),
        "disabling allow_external must prune disabled external plugin ribbon entries"
    );

    // 7. Hand-edited malformed app.ribbon_order falls back to default [] and never blocks disabling a plugin.
    fs::write(
        &config_path,
        concat!(
            "{\n",
            "  \"schemaVersion\": 1,\n",
            "  \"tier\": \"device\",\n",
            "  \"updatedUtc\": \"2026-12-27T10:00:00Z\",\n",
            "  \"global\": {\n",
            "    \"app\": {\n",
            "      \"ribbon_order\": [\"window:app-graph:app-graph:graph\", \"bad-entry\"]\n",
            "    }\n",
            "  },\n",
            "  \"plugins\": {}\n",
            "}\n",
        ),
    )
    .expect("write hand-edited device settings.json with malformed sibling ribbon entry");
    let mut sanitized_core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = sanitized_core
        .configure_settings_path(&config_path)
        .expect("load hand-edited settings.json");
    sanitized_core
        .configure_core_plugins_dir(&core_plugins_dir)
        .expect("load bundled core plugins");
    let _ = sanitized_core
        .set_plugin_enabled("app-graph", false)
        .expect("disabling app-graph must succeed even with a malformed hand-edited ribbon_order");
    assert_eq!(
        sanitized_core
            .settings_get(
                &app_scope,
                Some("ribbon_order"),
                SettingsReadView::Effective
            )
            .expect("read ribbon_order fallback")
            .value,
        Some(SettingsValue::StringList(Vec::new()))
    );

    // 8. Disabling allow_external also prunes an inactive PendingWasmApproval external plugin's saved entry.
    let vault_wasm = workspace.join("vault-wasm");
    seed_plugin_persistence_fixture(&vault_wasm).expect("seed req-wasm-ext vault");
    let vault_wasm_str = vault_wasm.to_str().expect("utf8 vault_wasm");
    let _ = sanitized_core
        .open_vault(vault_wasm_str, false)
        .expect("open vault_wasm");
    let _ = sanitized_core
        .set_allow_external_plugins(true)
        .expect("enable external plugins for vault_wasm");
    let pending_ext = sanitized_core
        .list_plugins()
        .into_iter()
        .find(|plugin| plugin.id == "req-wasm-ext")
        .expect("req-wasm-ext loaded");
    assert_eq!(pending_ext.status, PluginStatus::PendingWasmApproval);
    assert!(!pending_ext.active);
    let _ = sanitized_core
        .settings_set(
            &app_scope,
            "ribbon_order",
            SettingsValue::StringList(vec![
                "window:req-wasm-ext:req-wasm-ext:panel".to_owned(),
                "window:app-docs:app-docs:documents".to_owned(),
            ]),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("save ribbon_order containing pending external plugin");
    let _ = sanitized_core
        .set_allow_external_plugins(false)
        .expect("disable external plugins");
    assert_eq!(
        sanitized_core
            .settings_get(
                &app_scope,
                Some("ribbon_order"),
                SettingsReadView::Effective
            )
            .expect("read ribbon_order after disabling allow_external")
            .value,
        Some(SettingsValue::StringList(vec![
            "window:app-docs:app-docs:documents".to_owned()
        ])),
        "disabling allow_external must prune loaded external plugins even if currently inactive"
    );

    // 9. Removing ribbon_order deletes the field from settings.json while effective remains [].
    let _ = sanitized_core
        .settings_remove(
            &app_scope,
            "ribbon_order",
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("remove ribbon_order");
    let saved_after_remove = fs::read_to_string(&config_path).expect("read settings.json");
    assert!(!saved_after_remove.contains("ribbon_order"));
    assert_eq!(
        sanitized_core
            .settings_get(
                &app_scope,
                Some("ribbon_order"),
                SettingsReadView::Effective
            )
            .expect("read default ribbon_order")
            .value,
        Some(SettingsValue::StringList(Vec::new()))
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn dev_plugin_mode_reloads_atomically_overrides_vault_and_isolates_in_memory_session_trust() {
    let workspace = common::unique_temp_vault("dev-mode-reload-trust");
    let config_path = workspace.join("app").join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = workspace.join("vault");
    let dev_root = workspace.join("dev-sample-checkout");

    fs::create_dir_all(dev_root.join("ui")).expect("create dev ui dir");
    fs::create_dir_all(dev_root.join("rulesets")).expect("create dev rulesets dir");
    fs::create_dir_all(dev_root.join(".git")).expect("create dev .git dir");
    fs::create_dir_all(dev_root.join("docs")).expect("create dev docs dir");
    fs::write(
        dev_root.join(".git").join("HEAD"),
        b"ref: refs/heads/main\n",
    )
    .expect("write .git/HEAD");
    fs::write(dev_root.join("docs").join("notes.md"), b"# Notes\n").expect("write docs/notes.md");

    let dev_manifest = concat!(
        "NOM 1.0.0\n\n",
        "plugin 9dEvCoRe01 2026-12-30T00:00:00Z {\n",
        "    plugin_spec 0.5.0\n",
        "    id dev-sample\n",
        "    name \"Dev sample\"\n",
        "    version 0.1.0\n",
        "    origin external\n",
        "    permissions file:read clipboard:read system_fs:read wasm:execute\n",
        "    ui ui-main 2026-12-30T00:00:00Z {\n",
        "        entry \"ui/entry.js\"\n",
        "    }\n",
        "    ruleset_file rs-main 2026-12-30T00:00:00Z {\n",
        "        path \"rulesets/dev_sample.nom\"\n",
        "    }\n",
        "    wasm wasm-main 2026-12-30T00:00:00Z {\n",
        "        path \"tool.wasm\"\n",
        "        mode optional\n",
        "        commands run\n",
        "    }\n",
        "}\n",
    );
    fs::write(dev_root.join("plugin.nom"), dev_manifest).expect("write dev plugin.nom");
    fs::write(
        dev_root.join("ui").join("entry.js"),
        b"export const version = 1;\n",
    )
    .expect("write dev entry v1");
    fs::write(dev_root.join("tool.wasm"), b"\0asm\x01\0\0\0").expect("write dev wasm");
    fs::write(
        dev_root.join("rulesets").join("dev_sample.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "ruleset 9dEvRs0001 2026-12-30T00:00:00Z {\n",
            "    ruleset_spec 0.5.0\n",
            "    namespace dev-sample\n",
            "    version 0.1.0\n",
            "}\n",
        ),
    )
    .expect("write dev ruleset v1");

    // Seed vault with a conflicting external plugin ID (v9.9.9) plus an unrelated regular external plugin.
    let vault_plugins_dir = vault_dir.join(".stratomicon").join("plugins");
    let vault_conflict_dir = vault_plugins_dir.join("dev-sample-vault");
    fs::create_dir_all(vault_conflict_dir.join("ui")).expect("create vault conflict dir");
    fs::write(
        vault_conflict_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 9vLtCnFl01 2026-12-30T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id dev-sample\n",
            "    name \"Vault sample\"\n",
            "    version 9.9.9\n",
            "    origin external\n",
            "    permissions file:read clipboard:read system_fs:read wasm:execute\n",
            "    ui ui-main 2026-12-30T00:00:00Z {\n",
            "        entry \"ui/entry.js\"\n",
            "    }\n",
            "    wasm wasm-main 2026-12-30T00:00:00Z {\n",
            "        path \"tool.wasm\"\n",
            "        mode optional\n",
            "        commands run\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write vault conflict manifest");
    fs::write(
        vault_conflict_dir.join("ui").join("entry.js"),
        b"export const version = 'vault';\n",
    )
    .expect("write vault conflict entry");
    fs::write(vault_conflict_dir.join("tool.wasm"), b"\0asm\x01\0\0\0")
        .expect("write vault conflict wasm");

    let regular_ext_dir = vault_plugins_dir.join("regular-ext");
    fs::create_dir_all(regular_ext_dir.join("ui")).expect("create regular-ext dir");
    fs::write(
        regular_ext_dir.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 9rEgExT001 2026-12-30T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id regular-ext\n",
            "    name \"Regular external\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions file:read clipboard:read wasm:execute\n",
            "    ui ui-main 2026-12-30T00:00:00Z {\n",
            "        entry \"ui/entry.js\"\n",
            "    }\n",
            "    wasm wasm-main 2026-12-30T00:00:00Z {\n",
            "        path \"tool.wasm\"\n",
            "        mode optional\n",
            "        commands run\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write regular-ext manifest");
    fs::write(
        regular_ext_dir.join("ui").join("entry.js"),
        b"export const regular = true;\n",
    )
    .expect("write regular-ext entry");
    fs::write(regular_ext_dir.join("tool.wasm"), b"\0asm\x01\0\0\0")
        .expect("write regular-ext wasm");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&config_path)
        .expect("attach settings.json");

    // 1. Validation caps: > MAX_DEV_PLUGIN_DIRS, non-directory file, and Unix symlink root fail closed.
    let too_many = vec![dev_root.clone(); MAX_DEV_PLUGIN_DIRS + 1];
    assert!(matches!(
        core.configure_dev_plugin_dirs(&too_many, false),
        Err(CoreError::Plugin(PluginError::RegistryLimitExceeded { .. }))
    ));
    let non_dir_file = workspace.join("not-a-dir.txt");
    fs::write(&non_dir_file, b"file").expect("write file");
    assert!(matches!(
        core.configure_dev_plugin_dirs(&[non_dir_file], false),
        Err(CoreError::Plugin(PluginError::InvalidRelativePath))
    ));
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let linked_root = workspace.join("dev-root-symlink");
        symlink(&dev_root, &linked_root).expect("create symlink root");
        assert!(matches!(
            core.configure_dev_plugin_dirs(&[linked_root], false),
            Err(CoreError::Plugin(PluginError::InvalidRelativePath))
        ));
    }

    // 2. Configure dev plugin before any vault is open and while allow_external == false.
    let initial_plugins = core
        .configure_dev_plugin_dirs(std::slice::from_ref(&dev_root), false)
        .expect("configure dev plugin");
    let dev_initial = initial_plugins
        .iter()
        .find(|entry| entry.id == "dev-sample")
        .expect("dev-sample must be registered");
    assert!(dev_initial.dev_mode);
    assert!(!dev_initial.dev_trust_active);
    assert!(dev_initial.active);
    assert_eq!(dev_initial.approved_host_permissions, Vec::new());
    assert!(!dev_initial.wasm_approved);
    let sha_v1 = dev_initial
        .package_sha256
        .clone()
        .expect("dev plugin sha v1");
    assert_eq!(
        core.read_plugin_asset("dev-sample", "ui/entry.js")
            .expect("read dev asset v1")
            .0
            .as_slice(),
        b"export const version = 1;\n"
    );
    assert!(core
        .ruleset_registry()
        .rulesets()
        .iter()
        .any(|meta| meta.namespace == "dev-sample" && meta.version == "0.1.0"));

    // 3. Grant host permissions + WASM approval -> strictly in-memory, zero settings.json persistence.
    let after_host = core
        .set_plugin_host_permissions(
            "dev-sample",
            &[
                PluginPermission::ClipboardRead,
                PluginPermission::SystemFsRead,
            ],
        )
        .expect("grant dev host permissions");
    assert!(after_host.dev_mode);
    assert!(after_host.dev_trust_active);
    assert_eq!(
        after_host.approved_host_permissions,
        vec![
            PluginPermission::ClipboardRead,
            PluginPermission::SystemFsRead
        ]
    );
    let after_wasm = core
        .set_plugin_wasm_approval("dev-sample", true)
        .expect("grant dev wasm approval");
    assert!(after_wasm.dev_trust_active);
    assert!(after_wasm.wasm_approved);
    assert!(after_wasm.wasm_enabled);

    let config_raw_after_dev_trust = if config_path.exists() {
        fs::read_to_string(&config_path).expect("read settings.json")
    } else {
        String::new()
    };
    assert!(
        !config_raw_after_dev_trust.contains("dev-sample")
            && !config_raw_after_dev_trust.contains("approved_permissions")
            && !config_raw_after_dev_trust.contains("wasm_approved"),
        "dev session trust must NEVER persist to settings.json: {config_raw_after_dev_trust}"
    );

    // 4. Edit JS + ruleset -> reload_external_plugins() updates digest/assets/rulesets,
    //    emits PluginsChanged, and preserves in-memory dev trust across package_sha256 changes.
    fs::write(
        dev_root.join("ui").join("entry.js"),
        b"export const version = 2;\n",
    )
    .expect("write dev entry v2");
    fs::write(
        dev_root.join("rulesets").join("dev_sample.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "ruleset 9dEvRs0001 2026-12-30T00:00:00Z {\n",
            "    ruleset_spec 0.5.0\n",
            "    namespace dev-sample\n",
            "    version 0.2.0\n",
            "}\n",
        ),
    )
    .expect("write dev ruleset v2");

    let reload_cursor = core.current_event_seq();
    let reloaded_plugins = core
        .reload_external_plugins()
        .expect("reload dev plugin v2");
    let dev_v2 = reloaded_plugins
        .iter()
        .find(|entry| entry.id == "dev-sample")
        .expect("dev-sample after reload");
    let sha_v2 = dev_v2.package_sha256.clone().expect("dev plugin sha v2");
    assert_ne!(
        sha_v2, sha_v1,
        "editing ui/entry.js must update package_sha256"
    );
    assert!(
        dev_v2.dev_trust_active,
        "dev session trust must survive package_sha256 change"
    );
    assert!(dev_v2.wasm_approved);
    assert_eq!(
        dev_v2.approved_host_permissions,
        vec![
            PluginPermission::ClipboardRead,
            PluginPermission::SystemFsRead
        ]
    );
    assert_eq!(
        core.read_plugin_asset("dev-sample", "ui/entry.js")
            .expect("read dev asset v2")
            .0
            .as_slice(),
        b"export const version = 2;\n"
    );
    assert!(core
        .ruleset_registry()
        .rulesets()
        .iter()
        .any(|meta| meta.namespace == "dev-sample" && meta.version == "0.2.0"));
    let reload_events = match core.events_since(reload_cursor) {
        EventReplay::Events(list) => Some(list),
        EventReplay::ResyncRequired { .. } => None,
    }
    .expect("events since reload");
    assert!(reload_events
        .iter()
        .any(|envelope| matches!(envelope.event, CoreEvent::PluginsChanged)));

    // 5. Broken manifest edit during reload fails cleanly and preserves previous state intact.
    fs::write(dev_root.join("plugin.nom"), "NOM 1.0.0\nbroken {").expect("write broken manifest");
    assert!(
        core.reload_external_plugins().is_err(),
        "broken manifest must fail reload"
    );
    let after_broken = core.list_plugins();
    let preserved_dev = after_broken
        .iter()
        .find(|entry| entry.id == "dev-sample")
        .expect("previous dev-sample state must survive failed reload");
    assert_eq!(
        preserved_dev.package_sha256.as_deref(),
        Some(sha_v2.as_str())
    );
    assert!(preserved_dev.dev_trust_active);
    assert_eq!(
        core.read_plugin_asset("dev-sample", "ui/entry.js")
            .expect("v2 asset must remain intact")
            .0
            .as_slice(),
        b"export const version = 2;\n"
    );
    fs::write(dev_root.join("plugin.nom"), dev_manifest).expect("restore valid manifest");

    // 6. Opening vault + enabling allow_external keeps dev override and isolates trust from regular plugins.
    let vault_str = vault_dir.to_str().expect("utf8 vault path");
    let _ = core.open_vault(vault_str, false).expect("open vault");
    let after_enable = core
        .set_allow_external_plugins(true)
        .expect("enable allow_external");
    let dev_over_vault = after_enable
        .iter()
        .find(|entry| entry.id == "dev-sample")
        .expect("dev-sample after vault open");
    assert!(dev_over_vault.dev_mode);
    assert!(dev_over_vault.dev_trust_active);
    assert_eq!(dev_over_vault.version, "0.1.0");
    assert_eq!(
        core.read_plugin_asset("dev-sample", "ui/entry.js")
            .expect("dev asset overrides vault copy")
            .0
            .as_slice(),
        b"export const version = 2;\n"
    );

    let regular = after_enable
        .iter()
        .find(|entry| entry.id == "regular-ext")
        .expect("regular-ext listed");
    assert!(!regular.dev_mode);
    assert!(!regular.dev_trust_active);
    assert_eq!(regular.approved_host_permissions, Vec::new());
    assert!(!regular.wasm_approved);

    // Persisting an unrelated plugin policy must NEVER serialize dev-sample's in-memory trust.
    let _ = core
        .set_plugin_enabled("regular-ext", false)
        .expect("disable unrelated regular-ext");
    let config_after_unrelated_persist =
        fs::read_to_string(&config_path).expect("read settings.json after unrelated policy change");
    assert!(
        !config_after_unrelated_persist.contains("dev-sample"),
        "persisting unrelated plugin policy must not leak dev-mode trust into settings.json: {config_after_unrelated_persist}"
    );

    // Closing vault clears regular-ext while keeping dev-sample active.
    assert!(core.close_vault());
    let after_close = core.list_plugins();
    assert!(after_close
        .iter()
        .any(|entry| entry.id == "dev-sample" && entry.dev_mode && entry.active));
    assert!(!after_close.iter().any(|entry| entry.id == "regular-ext"));

    // 7. Clearing dev dirs and opening the vault loads regular vault `dev-sample` (v9.9.9)
    //    with ZERO leaked dev trust!
    let _ = core
        .configure_dev_plugin_dirs(&[], false)
        .expect("clear dev plugin dirs");
    let _ = core
        .open_vault(vault_str, false)
        .expect("reopen vault without dev dirs");
    let non_dev_same_id = core
        .list_plugins()
        .into_iter()
        .find(|entry| entry.id == "dev-sample")
        .expect("vault dev-sample must load once dev override is cleared");
    assert!(!non_dev_same_id.dev_mode);
    assert!(!non_dev_same_id.dev_trust_active);
    assert_eq!(non_dev_same_id.version, "9.9.9");
    assert!(
        non_dev_same_id.approved_host_permissions.is_empty(),
        "in-memory dev trust must NEVER leak to non-dev external plugin with same ID"
    );
    assert!(
        !non_dev_same_id.wasm_approved,
        "in-memory dev WASM trust must NEVER leak to non-dev external plugin with same ID"
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn dev_plugin_auto_trust_host_permissions_survives_reload_and_respects_revocation() {
    let workspace = common::unique_temp_vault("dev-mode-auto-trust");
    let config_path = workspace.join("app").join(LOCAL_SETTINGS_FILE_NAME);
    let dev_root = workspace.join("dev-auto");
    fs::create_dir_all(dev_root.join("ui")).expect("create ui dir");
    fs::write(
        dev_root.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 9aUtOtRs01 2026-12-30T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id dev-auto\n",
            "    name \"Dev auto trust\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "    permissions clipboard:read system_fs:read\n",
            "    ui ui-main 2026-12-30T00:00:00Z {\n",
            "        entry \"ui/entry.js\"\n",
            "    }\n",
            "}\n",
        ),
    )
    .expect("write plugin.nom");
    fs::write(
        dev_root.join("ui").join("entry.js"),
        b"export const n = 1;\n",
    )
    .expect("write entry v1");

    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    let _ = core
        .configure_settings_path(&config_path)
        .expect("attach settings.json");

    let configured = core
        .configure_dev_plugin_dirs(std::slice::from_ref(&dev_root), true)
        .expect("configure dev plugin with auto-trust");
    let dev = configured
        .iter()
        .find(|entry| entry.id == "dev-auto")
        .expect("dev-auto must exist");
    assert!(dev.dev_mode);
    assert!(dev.dev_trust_active);
    assert_eq!(
        dev.approved_host_permissions,
        vec![
            PluginPermission::ClipboardRead,
            PluginPermission::SystemFsRead
        ]
    );
    assert!(
        !config_path.exists()
            || !fs::read_to_string(&config_path)
                .expect("read settings.json")
                .contains("dev-auto"),
        "auto-trust must stay strictly in-memory and never write to settings.json"
    );

    // Reload after editing entry.js keeps auto-trust active.
    fs::write(
        dev_root.join("ui").join("entry.js"),
        b"export const n = 2;\n",
    )
    .expect("write entry v2");
    let reloaded = core.reload_external_plugins().expect("reload after edit");
    let dev_reloaded = reloaded
        .iter()
        .find(|entry| entry.id == "dev-auto")
        .expect("dev-auto after reload");
    assert!(dev_reloaded.dev_trust_active);
    assert_eq!(
        dev_reloaded.approved_host_permissions,
        vec![
            PluginPermission::ClipboardRead,
            PluginPermission::SystemFsRead
        ]
    );

    // Explicit in-session revocation clears trust and stays revoked across reloads.
    let revoked = core
        .set_plugin_host_permissions("dev-auto", &[])
        .expect("revoke dev host permissions");
    assert!(!revoked.dev_trust_active);
    assert_eq!(revoked.approved_host_permissions, Vec::new());

    let after_revoke_reload = core
        .reload_external_plugins()
        .expect("reload after revocation");
    let dev_after_revoke = after_revoke_reload
        .iter()
        .find(|entry| entry.id == "dev-auto")
        .expect("dev-auto after revoke reload");
    assert!(!dev_after_revoke.dev_trust_active);
    assert_eq!(dev_after_revoke.approved_host_permissions, Vec::new());

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn enabling_external_plugins_ignores_superseded_legacy_version_and_logs_real_errors() {
    let workspace = common::unique_temp_vault("external-resilient-enable-logs");
    let vault_dir = workspace.join("vault");
    let plugins_dir = vault_dir.join(".stratomicon").join("plugins");
    fs::create_dir_all(&plugins_dir).expect("create vault plugins dir");

    // 1. Legacy plugin_spec 0.4.0 older version alongside current valid 0.21.0 version.
    let legacy_old = plugins_dir.join("files-0.19.0");
    fs::create_dir_all(&legacy_old).expect("mkdir files 0.19.0");
    fs::write(
        legacy_old.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 9fIlEs0190 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.4.0\n",
            "    id demo-files\n",
            "    name \"Demo Files\"\n",
            "    version 0.19.0\n",
            "    origin external\n",
            "}\n",
        ),
    )
    .expect("write legacy 0.19.0");

    let valid_new = plugins_dir.join("files-0.21.0");
    fs::create_dir_all(&valid_new).expect("mkdir files 0.21.0");
    fs::write(
        valid_new.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 9fIlEs0210 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id demo-files\n",
            "    name \"Demo Files\"\n",
            "    version 0.21.0\n",
            "    origin external\n",
            "}\n",
        ),
    )
    .expect("write valid 0.21.0");

    let mut core = common::core_with_app_plugins();
    core.configure_settings_path(&workspace.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("configure settings");
    let _ = core
        .settings_set(
            &SettingsScope::global("logging").expect("logging scope"),
            "enabled",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("enable logging");
    let _ = core
        .settings_set(
            &SettingsScope::global("logging").expect("logging scope"),
            "level",
            SettingsValue::String("debug".into()),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("set debug level");

    let _ = core
        .open_vault(vault_dir.to_str().expect("utf8 path"), false)
        .expect("open vault");
    let _ = core.clear_logs().expect("clear startup logs");

    // Enabling external plugins succeeds with zero Error logs and logs Debug ignored older version.
    let enabled = core
        .set_allow_external_plugins(true)
        .expect("superseded legacy 0.19.0 must not block enabling external plugins");
    let demo_files = enabled
        .iter()
        .find(|entry| entry.id == "demo-files")
        .expect("valid 0.21.0 must be active");
    assert_eq!(demo_files.version, "0.21.0");
    assert!(demo_files.active);
    assert_eq!(core.get_runtime_status().external_plugin_errors, Vec::new());

    let log_after_enable = core.get_log_snapshot();
    assert!(
        !log_after_enable
            .lines
            .iter()
            .any(|line| line.level == Some(LogLevel::Error)),
        "superseded older version must not emit Error logs: {:?}",
        log_after_enable.lines
    );
    assert!(
        log_after_enable.lines.iter().any(|line| {
            line.level == Some(LogLevel::Debug)
                && line.text.contains("plugins.external.version_ignored")
                && line.text.contains("files-0.19.0")
        }),
        "expected Debug log noting ignored older version: {:?}",
        log_after_enable.lines
    );

    // 2. Add a standalone outdated plugin (no newer version) and reload: succeeds and logs Error.
    let standalone_old = plugins_dir.join("legacy-only-0.4.0");
    fs::create_dir_all(&standalone_old).expect("mkdir standalone old");
    fs::write(
        standalone_old.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 9lEgAcY001 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.4.0\n",
            "    id legacy-only\n",
            "    name \"Legacy Only\"\n",
            "    version 0.4.0\n",
            "    origin external\n",
            "}\n",
        ),
    )
    .expect("write standalone legacy");

    let _ = core.clear_logs().expect("clear logs before reload");
    let reloaded = core
        .reload_external_plugins()
        .expect("reload must succeed while skipping standalone outdated plugin");
    assert!(reloaded
        .iter()
        .any(|entry| entry.id == "demo-files" && entry.active));
    let runtime = core.get_runtime_status();
    assert_eq!(runtime.external_plugin_errors.len(), 1);
    assert_eq!(
        runtime.external_plugin_errors[0].candidate_name,
        "legacy-only-0.4.0"
    );
    assert_eq!(
        runtime.external_plugin_errors[0].error_code,
        "unsupported_plugin_spec"
    );
    assert!(runtime.external_plugin_errors[0]
        .reason
        .contains("found '0.4.0'"));

    let log_after_reload = core.get_log_snapshot();
    assert!(
        log_after_reload.lines.iter().any(|line| {
            line.level == Some(LogLevel::Error)
                && line.text.contains("plugins.external.candidate_failed")
                && line.text.contains("legacy-only-0.4.0")
                && line.text.contains("found '0.4.0'")
        }),
        "expected Error log naming candidate and found spec: {:?}",
        log_after_reload.lines
    );

    // 3. Fatal dev-plugin syntax error during reload preserves state and logs Error in LogStore.
    let dev_root = workspace.join("dev-broken");
    fs::create_dir_all(&dev_root).expect("mkdir dev root");
    fs::write(
        dev_root.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 9dEvBrK001 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.5.0\n",
            "    id dev-broken\n",
            "    name \"Dev Broken\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "}\n",
        ),
    )
    .expect("write initial dev manifest");
    let _ = core
        .configure_dev_plugin_dirs(std::slice::from_ref(&dev_root), false)
        .expect("configure initial dev plugin");
    fs::write(
        dev_root.join("plugin.nom"),
        concat!(
            "NOM 1.0.0\n\n",
            "plugin 9dEvBrK001 2026-12-06T00:00:00Z {\n",
            "    plugin_spec 0.4.0\n",
            "    id dev-broken\n",
            "    name \"Dev Broken\"\n",
            "    version 0.1.0\n",
            "    origin external\n",
            "}\n",
        ),
    )
    .expect("break dev plugin spec");
    let _ = core
        .clear_logs()
        .expect("clear logs before broken dev reload");
    assert!(core.reload_external_plugins().is_err());
    let dev_fail_logs = core.get_log_snapshot();
    assert!(
        dev_fail_logs.lines.iter().any(|line| {
            line.level == Some(LogLevel::Error)
                && line.text.contains("plugins.external.reload_failed")
                && line.text.contains("found '0.4.0'")
        }),
        "expected Error log for fatal dev reload failure: {:?}",
        dev_fail_logs.lines
    );

    let _ = fs::remove_dir_all(&workspace);
}
