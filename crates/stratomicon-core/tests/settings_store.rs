// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests for Stratomicon's unified domain-scoped Key-Value Settings Store
//! (`device` JSON, `vault_local` JSON, synced `vault_shared` `NOM Base 1.0.0`, zero cross-plugin
//! isolation, ACLs, quotas, secret guards, `vault_epoch` freshness, and `SettingsBlockMerger`).

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use stratomicon_core::{
    reconcile_nom_files, CoreApi, CoreError, FiniteFloat, NomReconcileOutcome, NomUtcTimestamp,
    RuntimeMode, SettingsBlockMerger, SettingsBucket, SettingsReadView, SettingsScope,
    SettingsValue, SettingsWriteOptions, SimulatedClock, LOCAL_SETTINGS_FILE_NAME,
    MAX_EXTERNAL_LOCAL_PLUGIN_BYTES, MAX_EXTERNAL_SYNCED_PLUGIN_BYTES, MAX_SETTINGS_LIST_ITEMS,
    VAULT_SHARED_ROOT_ENTITY_ID, VAULT_SHARED_SETTINGS_FILE_NAME,
};
use stratomicon_library::nom_base::parse_nom_base_str;

static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

struct TempDirGuard {
    path: PathBuf,
}

impl TempDirGuard {
    fn new(label: &str) -> Result<Self, std::io::Error> {
        let sequence = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "stratomicon-settings-test-{}-{}-{sequence}",
            process::id(),
            label
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path)?;
        Ok(Self { path })
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn fixed_clock(raw: &str) -> Option<Arc<SimulatedClock>> {
    NomUtcTimestamp::parse_strict(raw).map(|ts| Arc::new(SimulatedClock::new(ts)))
}

fn write_plugin_manifest(
    dir: &std::path::Path,
    plugin_id: &str,
    origin: &str,
    extra: &str,
) -> Result<(), std::io::Error> {
    fs::create_dir_all(dir)?;
    let manifest = format!(
        "NOM 1.0.0\n\nplugin 6pLgTst001 2026-12-30T10:00:00Z {{\n    plugin_spec 0.5.0\n    id {plugin_id}\n    name \"Plugin {plugin_id}\"\n    version 0.1.0\n    origin {origin}\n    permissions config:read config:write\n{extra}}}\n"
    );
    fs::write(dir.join("plugin.nom"), manifest)
}

#[test]
fn bijective_round_trip_across_device_json_and_vault_shared_nom() {
    let temp = TempDirGuard::new("bijective").expect("temp dir");
    let app_dir = temp.path.join("app");
    let vault_dir = temp.path.join("vault");
    fs::create_dir_all(&app_dir).expect("create app dir");
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    let mut core = CoreApi::with_clock(
        RuntimeMode::LocalVault,
        fixed_clock("2026-12-30T10:00:00Z").expect("valid utc"),
    );
    let _ = core
        .configure_config_path(&app_dir.join("config.nom"))
        .expect("attach legacy config");
    let _ = core
        .configure_settings_path(&app_dir.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("attach settings.json");
    let _ = core
        .open_vault(vault_dir.to_string_lossy().as_ref(), false)
        .expect("open vault");

    let plugin_scope = SettingsScope::plugin("sample-plugin").expect("plugin scope");
    let mut inner_entry = BTreeMap::new();
    inner_entry.insert("name".to_owned(), SettingsValue::String("Focus".to_owned()));
    inner_entry.insert("visible".to_owned(), SettingsValue::Bool(true));
    inner_entry.insert(
        "tags".to_owned(),
        SettingsValue::StringList(vec!["only-one".to_owned()]),
    );

    let mut presets_map = BTreeMap::new();
    presets_map.insert(
        "default".to_owned(),
        SettingsValue::Record(inner_entry.clone()),
    );
    let mut groups_map = BTreeMap::new();
    groups_map.insert("default".to_owned(), SettingsValue::Record(inner_entry));

    let sixty_four: Vec<String> = (0..MAX_SETTINGS_LIST_ITEMS)
        .map(|index| format!("item-{index}"))
        .collect();

    let entries = vec![
        ("flag".to_owned(), Some(SettingsValue::Bool(true))),
        ("count".to_owned(), Some(SettingsValue::Int(-42))),
        (
            "whole_float".to_owned(),
            Some(SettingsValue::Float(FiniteFloat::new(1.0).expect("finite"))),
        ),
        (
            "neg_zero".to_owned(),
            Some(SettingsValue::Float(
                FiniteFloat::new(-0.0).expect("finite"),
            )),
        ),
        (
            "literal_bool".to_owned(),
            Some(SettingsValue::String("true".to_owned())),
        ),
        (
            "literal_int".to_owned(),
            Some(SettingsValue::String("42".to_owned())),
        ),
        (
            "empty_list".to_owned(),
            Some(SettingsValue::StringList(Vec::new())),
        ),
        (
            "single_list".to_owned(),
            Some(SettingsValue::StringList(vec!["sole".to_owned()])),
        ),
        (
            "full_list".to_owned(),
            Some(SettingsValue::StringList(sixty_four.clone())),
        ),
        (
            "groups".to_owned(),
            Some(SettingsValue::Record(groups_map.clone())),
        ),
        (
            "presets".to_owned(),
            Some(SettingsValue::Record(presets_map.clone())),
        ),
    ];

    let epoch = core.get_runtime_status().vault_epoch;
    let shared_opts =
        SettingsWriteOptions::new(SettingsBucket::VaultShared).with_expected_vault_epoch(epoch);
    let _ = core
        .settings_set_batch(&plugin_scope, &entries, shared_opts)
        .expect("write all bijective types to vault_shared .nom");

    // Verify on-disk vault_shared uses deterministic VaultCfg01 and p-sample-plugin block ID.
    let shared_file = vault_dir
        .join(".stratomicon")
        .join(VAULT_SHARED_SETTINGS_FILE_NAME);
    let raw_nom = fs::read_to_string(&shared_file).expect("read .stratomicon/config.nom");
    assert!(
        raw_nom.contains(&format!("config {VAULT_SHARED_ROOT_ENTITY_ID} ")),
        "expected deterministic VaultCfg01 entity id:\n{raw_nom}"
    );
    assert!(
        raw_nom.contains("sample-plugin::config p-sample-plugin "),
        "expected deterministic p-sample-plugin block id:\n{raw_nom}"
    );
    assert!(
        raw_nom.contains("whole_float 1.0"),
        "expected decimal point on whole float:\n{raw_nom}"
    );

    // Also store a local device value with non-empty list and verify empty_list in vault_shared overrides it!
    let _ = core
        .settings_set(
            &plugin_scope,
            "empty_list",
            SettingsValue::StringList(vec!["from-device".to_owned()]),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("write device list");

    // Reload completely fresh CoreApi from disk and verify exact lossless round-trip!
    let mut reloaded = CoreApi::with_clock(
        RuntimeMode::LocalVault,
        fixed_clock("2026-12-30T10:05:00Z").expect("valid utc"),
    );
    let _ = reloaded
        .configure_config_path(&app_dir.join("config.nom"))
        .expect("attach legacy config");
    let _ = reloaded
        .configure_settings_path(&app_dir.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("attach settings.json");
    let _ = reloaded
        .open_vault(vault_dir.to_string_lossy().as_ref(), false)
        .expect("reopen vault");

    let shared_read = reloaded
        .settings_get(
            &plugin_scope,
            None,
            SettingsReadView::Bucket(SettingsBucket::VaultShared),
        )
        .expect("read vault_shared bucket");

    assert_eq!(
        shared_read.entries.get("flag"),
        Some(&SettingsValue::Bool(true))
    );
    assert_eq!(
        shared_read.entries.get("count"),
        Some(&SettingsValue::Int(-42))
    );
    assert_eq!(
        shared_read.entries.get("whole_float"),
        Some(&SettingsValue::Float(
            FiniteFloat::new(1.0).expect("finite")
        ))
    );
    assert_eq!(
        shared_read.entries.get("neg_zero"),
        Some(&SettingsValue::Float(
            FiniteFloat::new(0.0).expect("finite")
        ))
    );
    assert_eq!(
        shared_read.entries.get("literal_bool"),
        Some(&SettingsValue::String("true".to_owned()))
    );
    assert_eq!(
        shared_read.entries.get("literal_int"),
        Some(&SettingsValue::String("42".to_owned()))
    );
    assert_eq!(
        shared_read.entries.get("empty_list"),
        Some(&SettingsValue::StringList(Vec::new()))
    );
    assert_eq!(
        shared_read.entries.get("single_list"),
        Some(&SettingsValue::StringList(vec!["sole".to_owned()]))
    );
    assert_eq!(
        shared_read.entries.get("full_list"),
        Some(&SettingsValue::StringList(sixty_four))
    );
    assert_eq!(
        shared_read.entries.get("groups"),
        Some(&SettingsValue::Record(groups_map))
    );
    assert_eq!(
        shared_read.entries.get("presets"),
        Some(&SettingsValue::Record(presets_map))
    );

    // Effective resolution: empty StringList in vault_shared overrides non-empty device StringList!
    let eff = reloaded
        .settings_get(
            &plugin_scope,
            Some("empty_list"),
            SettingsReadView::Effective,
        )
        .expect("read effective empty_list");
    assert_eq!(eff.value, Some(SettingsValue::StringList(Vec::new())));
}

#[test]
fn three_bucket_precedence_and_stale_epoch_and_closed_vault_guards() {
    let temp = TempDirGuard::new("precedence").expect("temp dir");
    let app_dir = temp.path.join("app");
    let vault_one = temp.path.join("vault-one");
    let vault_two = temp.path.join("vault-two");
    fs::create_dir_all(&app_dir).expect("app dir");
    fs::create_dir_all(&vault_one).expect("vault one");
    fs::create_dir_all(&vault_two).expect("vault two");

    let mut core = CoreApi::with_clock(
        RuntimeMode::LocalVault,
        fixed_clock("2026-12-30T11:00:00Z").expect("valid utc"),
    );
    let _ = core
        .configure_config_path(&app_dir.join("config.nom"))
        .expect("config");
    let _ = core
        .configure_settings_path(&app_dir.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("settings");

    let editor = SettingsScope::global("editor").expect("editor scope");

    // Writing vault_shared or vault_local while no vault is open fails with VaultNotOpen.
    assert!(matches!(
        core.settings_set(
            &editor,
            "tab_width",
            SettingsValue::Int(2),
            SettingsWriteOptions::new(SettingsBucket::VaultShared),
        ),
        Err(CoreError::VaultNotOpen)
    ));
    assert!(matches!(
        core.settings_set(
            &editor,
            "tab_width",
            SettingsValue::Int(2),
            SettingsWriteOptions::new(SettingsBucket::VaultLocal),
        ),
        Err(CoreError::VaultNotOpen)
    ));

    // Built-in default = 4, Device = 2.
    assert_eq!(
        core.settings_get(&editor, Some("tab_width"), SettingsReadView::Effective)
            .expect("default")
            .value,
        Some(SettingsValue::Int(4))
    );
    let _ = core
        .settings_set(
            &editor,
            "tab_width",
            SettingsValue::Int(2),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("set device");
    assert_eq!(
        core.settings_get(&editor, Some("tab_width"), SettingsReadView::Effective)
            .expect("device")
            .value,
        Some(SettingsValue::Int(2))
    );

    // Open vault_one: VaultShared = 6 overrides Device = 2; VaultLocal = 8 overrides VaultShared = 6.
    let _ = core
        .open_vault(vault_one.to_string_lossy().as_ref(), false)
        .expect("open vault one");
    let epoch_one = core.get_runtime_status().vault_epoch;

    let _ = core
        .settings_set(
            &editor,
            "tab_width",
            SettingsValue::Int(6),
            SettingsWriteOptions::new(SettingsBucket::VaultShared)
                .with_expected_vault_epoch(epoch_one),
        )
        .expect("set vault_shared");
    assert_eq!(
        core.settings_get(&editor, Some("tab_width"), SettingsReadView::Effective)
            .expect("vault_shared")
            .value,
        Some(SettingsValue::Int(6))
    );

    let _ = core
        .settings_set(
            &editor,
            "tab_width",
            SettingsValue::Int(8),
            SettingsWriteOptions::new(SettingsBucket::VaultLocal)
                .with_expected_vault_epoch(epoch_one),
        )
        .expect("set vault_local");
    assert_eq!(
        core.settings_get(&editor, Some("tab_width"), SettingsReadView::Effective)
            .expect("vault_local")
            .value,
        Some(SettingsValue::Int(8))
    );

    // Switch to vault_two: stale write carrying epoch_one is rejected with StaleVaultEpoch!
    let _ = core
        .open_vault(vault_two.to_string_lossy().as_ref(), false)
        .expect("open vault two");
    assert!(matches!(
        core.settings_set(
            &editor,
            "tab_width",
            SettingsValue::Int(3),
            SettingsWriteOptions::new(SettingsBucket::VaultShared)
                .with_expected_vault_epoch(epoch_one),
        ),
        Err(CoreError::StaleVaultEpoch)
    ));
    // Vault two falls back to device = 2 without inheriting vault_one's overrides.
    assert_eq!(
        core.settings_get(&editor, Some("tab_width"), SettingsReadView::Effective)
            .expect("vault two effective")
            .value,
        Some(SettingsValue::Int(2))
    );
}

#[test]
fn zero_cross_plugin_isolation_and_global_store_acls() {
    let temp = TempDirGuard::new("acl").expect("temp dir");
    let app_dir = temp.path.join("app");
    let core_plugins_dir = temp.path.join("core-plugins");
    let vault_dir = temp.path.join("vault");
    fs::create_dir_all(&app_dir).expect("app dir");
    fs::create_dir_all(&vault_dir).expect("vault dir");

    write_plugin_manifest(
        &core_plugins_dir.join("core-alpha"),
        "core-alpha",
        "core",
        "    config_modules editor\n",
    )
    .expect("manifest");
    write_plugin_manifest(&core_plugins_dir.join("core-beta"), "core-beta", "core", "")
        .expect("manifest");
    write_plugin_manifest(
        &vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("ext-one"),
        "ext-one",
        "external",
        "",
    )
    .expect("manifest");
    write_plugin_manifest(
        &vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("ext-two"),
        "ext-two",
        "external",
        "",
    )
    .expect("manifest");

    let mut core = CoreApi::with_clock(
        RuntimeMode::LocalVault,
        fixed_clock("2026-12-30T12:00:00Z").expect("valid utc"),
    );
    let _ = core
        .configure_config_path(&app_dir.join("config.nom"))
        .expect("config");
    let _ = core
        .configure_settings_path(&app_dir.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("settings");
    let _ = core
        .configure_core_plugins_dir(&core_plugins_dir)
        .expect("load core plugins");
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allow external");
    let _ = core
        .open_vault(vault_dir.to_string_lossy().as_ref(), false)
        .expect("open vault");

    let alpha_scope = SettingsScope::plugin("core-alpha").expect("alpha scope");
    let beta_scope = SettingsScope::plugin("core-beta").expect("beta scope");
    let ext_one_scope = SettingsScope::plugin("ext-one").expect("ext-one scope");
    let ext_two_scope = SettingsScope::plugin("ext-two").expect("ext-two scope");
    let editor_scope = SettingsScope::global("editor").expect("editor scope");
    let global_scope = SettingsScope::global("global").expect("global scope");
    let server_scope = SettingsScope::global("server").expect("server scope");
    let plugins_scope = SettingsScope::global("plugins").expect("plugins scope");

    // Every plugin freely decides per key whether to write synced (vault_shared), vault_local, or device.
    for bucket in [
        SettingsBucket::Device,
        SettingsBucket::VaultLocal,
        SettingsBucket::VaultShared,
    ] {
        let _ = core
            .plugin_settings_set(
                "ext-one",
                &ext_one_scope,
                "own_key",
                SettingsValue::String(bucket.as_str().to_owned()),
                SettingsWriteOptions::new(bucket),
            )
            .expect("external plugin writes own space in every bucket");
        let _ = core
            .plugin_settings_set(
                "core-alpha",
                &alpha_scope,
                "own_key",
                SettingsValue::String(bucket.as_str().to_owned()),
                SettingsWriteOptions::new(bucket),
            )
            .expect("core plugin writes own space in every bucket");
    }

    // STRICT ZERO CROSS-PLUGIN ACCESS (Core -> Core, Core -> External, External -> Core, External -> External)
    // across ALL buckets (synced and non-synced alike)!
    for (caller, forbidden_target) in [
        ("core-alpha", &beta_scope),
        ("core-alpha", &ext_one_scope),
        ("core-beta", &alpha_scope),
        ("ext-one", &ext_two_scope),
        ("ext-one", &alpha_scope),
    ] {
        for view in [
            SettingsReadView::Effective,
            SettingsReadView::Bucket(SettingsBucket::Device),
            SettingsReadView::Bucket(SettingsBucket::VaultLocal),
            SettingsReadView::Bucket(SettingsBucket::VaultShared),
        ] {
            assert!(
                matches!(
                    core.plugin_settings_get(caller, forbidden_target, None, view),
                    Err(CoreError::ConfigScopeForbidden)
                ),
                "caller {caller} must NEVER read {forbidden_target:?} in {view:?}"
            );
        }
        for bucket in [
            SettingsBucket::Device,
            SettingsBucket::VaultLocal,
            SettingsBucket::VaultShared,
        ] {
            assert!(
                matches!(
                    core.plugin_settings_set(
                        caller,
                        forbidden_target,
                        "hijack",
                        SettingsValue::Bool(true),
                        SettingsWriteOptions::new(bucket),
                    ),
                    Err(CoreError::ConfigScopeForbidden)
                ),
                "caller {caller} must NEVER write {forbidden_target:?} in {bucket:?}"
            );
        }
    }

    // Global Store ACLs:
    // 1. External plugins can read public Global domains (global, editor), NEVER write any Global domain,
    //    and NEVER read protected Global domains (server, plugins).
    assert!(core
        .plugin_settings_get(
            "ext-one",
            &global_scope,
            Some("theme"),
            SettingsReadView::Effective
        )
        .is_ok());
    assert!(core
        .plugin_settings_get(
            "ext-one",
            &editor_scope,
            Some("tab_width"),
            SettingsReadView::Effective
        )
        .is_ok());
    assert!(matches!(
        core.plugin_settings_get("ext-one", &server_scope, None, SettingsReadView::Effective),
        Err(CoreError::ConfigScopeForbidden)
    ));
    assert!(matches!(
        core.plugin_settings_set(
            "ext-one",
            &editor_scope,
            "tab_width",
            SettingsValue::Int(2),
            SettingsWriteOptions::new(SettingsBucket::VaultShared),
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));

    // 2. Verified Core plugin `core-alpha` owns `editor` -> can write `editor`, cannot write `server` or `plugins`.
    assert!(core
        .plugin_settings_set(
            "core-alpha",
            &editor_scope,
            "tab_width",
            SettingsValue::Int(2),
            SettingsWriteOptions::new(SettingsBucket::VaultShared),
        )
        .is_ok());
    assert!(matches!(
        core.plugin_settings_set(
            "core-alpha",
            &server_scope,
            "auto_start",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::Device),
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
    // 3. Even Host generic KV writes cannot mutate privileged `plugins` / `vaults` domains directly.
    assert!(matches!(
        core.settings_set(
            &plugins_scope,
            "allow_external",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::Device),
        ),
        Err(CoreError::ConfigScopeForbidden)
    ));
}

#[test]
fn vault_shared_security_boundaries_secret_guard_quotas_and_corrupt_split() {
    let temp = TempDirGuard::new("security").expect("temp dir");
    let app_dir = temp.path.join("app");
    let vault_dir = temp.path.join("vault");
    fs::create_dir_all(&app_dir).expect("app dir");
    fs::create_dir_all(vault_dir.join(".stratomicon")).expect("meta dir");

    write_plugin_manifest(
        &vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("ext-quota"),
        "ext-quota",
        "external",
        "",
    )
    .expect("manifest");

    let mut core = CoreApi::with_clock(
        RuntimeMode::LocalVault,
        fixed_clock("2026-12-30T13:00:00Z").expect("valid utc"),
    );
    let _ = core
        .configure_config_path(&app_dir.join("config.nom"))
        .expect("config");
    let settings_json_path = app_dir.join(LOCAL_SETTINGS_FILE_NAME);
    let _ = core
        .configure_settings_path(&settings_json_path)
        .expect("settings");
    let _ = core.set_allow_external_plugins(true).expect("allow ext");
    let _ = core
        .open_vault(vault_dir.to_string_lossy().as_ref(), false)
        .expect("open vault");

    // 1. Disallowed Global domains cannot be written into vault_shared.
    for (domain, key, val) in [
        ("server", "auto_start", SettingsValue::Bool(true)),
        ("logging", "enabled", SettingsValue::Bool(true)),
        (
            "app",
            "window_frame",
            SettingsValue::String("native".to_owned()),
        ),
        ("history", "enabled", SettingsValue::Bool(false)),
        ("sync", "webdav_enabled", SettingsValue::Bool(true)),
        ("thumbnails", "max_cache_mb", SettingsValue::Int(256)),
        ("core", "seed_starter_vault", SettingsValue::Bool(false)),
    ] {
        let scope = SettingsScope::global(domain).expect("scope");
        assert!(
            matches!(
                core.settings_set(
                    &scope,
                    key,
                    val,
                    SettingsWriteOptions::new(SettingsBucket::VaultShared),
                ),
                Err(CoreError::ConfigScopeForbidden)
            ),
            "global:{domain}.{key} must be forbidden in vault_shared"
        );
    }

    // 2. Secret-named keys rejected across ALL scopes, nested Records, and ALL buckets!
    let plugin_scope = SettingsScope::plugin("ext-quota").expect("scope");
    for bucket in [
        SettingsBucket::Device,
        SettingsBucket::VaultLocal,
        SettingsBucket::VaultShared,
    ] {
        assert!(matches!(
            core.plugin_settings_set(
                "ext-quota",
                &plugin_scope,
                "api_token",
                SettingsValue::String("leaked".to_owned()),
                SettingsWriteOptions::new(bucket),
            ),
            Err(CoreError::ConfigInvalidKey)
        ));
        let mut nested = BTreeMap::new();
        nested.insert(
            "my_Secret_key".to_owned(),
            SettingsValue::String("x".to_owned()),
        );
        assert!(matches!(
            core.plugin_settings_set(
                "ext-quota",
                &plugin_scope,
                "nested",
                SettingsValue::Record(nested),
                SettingsWriteOptions::new(bucket),
            ),
            Err(CoreError::ConfigInvalidKey)
        ));
    }

    // 3. External plugin quotas enforced (16 KiB synced, 64 KiB local).
    let chunk = "a".repeat(3_500);
    let mut synced_entries = Vec::new();
    for idx in 0..6 {
        synced_entries.push((
            format!("k_{idx}"),
            Some(SettingsValue::String(chunk.clone())),
        ));
    }
    assert!(
        matches!(
            core.plugin_settings_set_batch(
                "ext-quota",
                &plugin_scope,
                &synced_entries,
                SettingsWriteOptions::new(SettingsBucket::VaultShared),
            ),
            Err(CoreError::ConfigValueTooLarge {
                max_length: MAX_EXTERNAL_SYNCED_PLUGIN_BYTES,
                ..
            })
        ),
        "external plugin synced write > 16 KiB must fail quota"
    );

    let mut local_entries = Vec::new();
    for idx in 0..22 {
        local_entries.push((
            format!("k_{idx}"),
            Some(SettingsValue::String(chunk.clone())),
        ));
    }
    assert!(
        matches!(
            core.plugin_settings_set_batch(
                "ext-quota",
                &plugin_scope,
                &local_entries,
                SettingsWriteOptions::new(SettingsBucket::Device),
            ),
            Err(CoreError::ConfigValueTooLarge {
                max_length: MAX_EXTERNAL_LOCAL_PLUGIN_BYTES,
                ..
            })
        ),
        "external plugin local write > 64 KiB must fail quota"
    );

    // 4. Forged vault_shared file containing server/plugins escalation is stripped/ignored on load!
    let shared_path = vault_dir
        .join(".stratomicon")
        .join(VAULT_SHARED_SETTINGS_FILE_NAME);
    let hostile_nom = concat!(
        "NOM 1.0.0\n\n",
        "config VaultCfg01 2026-12-30T13:01:00Z {\n",
        "    config_spec 1.0.0\n",
        "    tier vault_shared\n\n",
        "    editor g-editor 2026-12-30T13:01:00Z {\n",
        "        tab_width 2\n",
        "    }\n\n",
        "    server g-server 2026-12-30T13:01:00Z {\n",
        "        auto_start true\n",
        "        allow_remote_vault_switch true\n",
        "    }\n\n",
        "    plugins g-plugins 2026-12-30T13:01:00Z {\n",
        "        allow_external true\n",
        "    }\n",
        "}\n"
    );
    fs::write(&shared_path, hostile_nom).expect("write hostile shared nom");
    let _ = core
        .reload_vault_shared_settings()
        .expect("reload hostile shared nom safely");
    assert_eq!(
        core.settings_document()
            .get_global_i64("editor", "tab_width"),
        Some(2),
        "legitimate portable setting loads"
    );
    assert_eq!(
        core.settings_document()
            .get_global_bool("server", "auto_start"),
        Some(false),
        "hostile server escalation from vault_shared MUST be ignored"
    );
    assert_eq!(
        core.settings_document()
            .get_global_bool("server", "allow_remote_vault_switch"),
        Some(false)
    );
    assert_eq!(
        core.settings_document()
            .get_global_bool("plugins", "allow_external"),
        Some(false),
        "hostile plugins escalation from vault_shared MUST be ignored"
    );

    // 5. Corrupt-file split:
    //    - Corrupt local device settings.json resets cleanly to empty canonical JSON.
    //    - Corrupt synced .stratomicon/config.nom fails closed WITHOUT deleting the file!
    let corrupt_shared = "NOT VALID NOM {{{";
    fs::write(&shared_path, corrupt_shared).expect("write corrupt shared");
    fs::write(&settings_json_path, "{ broken json").expect("write corrupt local json");

    let mut fresh = CoreApi::with_clock(
        RuntimeMode::LocalVault,
        fixed_clock("2026-12-30T13:10:00Z").expect("valid utc"),
    );
    let _ = fresh
        .configure_config_path(&app_dir.join("config.nom"))
        .expect("config");
    let _ = fresh
        .configure_settings_path(&settings_json_path)
        .expect("corrupt local settings.json must reset cleanly");
    assert!(
        fs::read_to_string(&settings_json_path)
            .expect("read reset json")
            .contains("\"schemaVersion\": 1"),
        "local settings.json must be replaced with valid canonical JSON"
    );

    let _ = fresh
        .open_vault(vault_dir.to_string_lossy().as_ref(), false)
        .expect("vault still opens with corrupt vault_shared");
    assert_eq!(
        fresh.settings_snapshot().vault_shared_warning.as_deref(),
        Some("invalid_vault_shared_settings")
    );
    assert_eq!(
        fs::read_to_string(&shared_path).expect("corrupt synced file must stay on disk"),
        corrupt_shared,
        "corrupt vault_shared .nom must NEVER be silently deleted"
    );
}

#[test]
fn settings_block_merger_converges_commutatively_across_records_lists_and_deletions() {
    let now = NomUtcTimestamp::parse_strict("2026-12-30T15:00:00Z").expect("utc");
    let merger = SettingsBlockMerger::new();

    // Baseline B: editor has tab_width=4, bookmarks has b_base, excluded_paths has ["old/"].
    let base_nom = concat!(
        "NOM 1.0.0\n\n",
        "config VaultCfg01 2026-12-30T10:00:00Z {\n",
        "    config_spec 1.0.0\n",
        "    tier vault_shared\n\n",
        "    app-docs::config p-app-docs 2026-12-30T10:00:00Z {\n",
        "        record bookmarks {\n",
        "            record b_base {\n",
        "                group \"Work\"\n",
        "                label \"Home\"\n",
        "            }\n",
        "            record b_drop {\n",
        "                group \"Old\"\n",
        "                label \"Stale\"\n",
        "            }\n",
        "        }\n",
        "    }\n\n",
        "    core g-core 2026-12-30T10:00:00Z {\n",
        "        list excluded_paths {\n",
        "            values \"old/\"\n",
        "        }\n",
        "    }\n\n",
        "    editor g-editor 2026-12-30T10:00:00Z {\n",
        "        auto_format true\n",
        "        tab_width 4\n",
        "    }\n",
        "}\n"
    );

    // Local L: changes editor.tab_width=2, adds bookmark b_dev_a, updates b_base.label, deletes b_drop.
    let local_nom = concat!(
        "NOM 1.0.0\n\n",
        "config VaultCfg01 2026-12-30T10:00:00Z {\n",
        "    config_spec 1.0.0\n",
        "    tier vault_shared\n\n",
        "    app-docs::config p-app-docs 2026-12-30T11:00:00Z {\n",
        "        record bookmarks {\n",
        "            record b_base {\n",
        "                group \"Work\"\n",
        "                label \"Home Updated\"\n",
        "            }\n",
        "            record b_dev_a {\n",
        "                group \"Work\"\n",
        "                label \"From A\"\n",
        "            }\n",
        "        }\n",
        "    }\n\n",
        "    core g-core 2026-12-30T11:00:00Z {\n",
        "        list excluded_paths {\n",
        "            values \"old/\" \"from-a/\"\n",
        "        }\n",
        "    }\n\n",
        "    editor g-editor 2026-12-30T11:00:00Z {\n",
        "        auto_format true\n",
        "        tab_width 2\n",
        "    }\n",
        "}\n"
    );

    // Remote R: adds editor.word_wrap=true, adds bookmark b_dev_b, updates b_base.group!
    let remote_nom = concat!(
        "NOM 1.0.0\n\n",
        "config VaultCfg01 2026-12-30T10:00:00Z {\n",
        "    config_spec 1.0.0\n",
        "    tier vault_shared\n\n",
        "    app-docs::config p-app-docs 2026-12-30T12:00:00Z {\n",
        "        record bookmarks {\n",
        "            record b_base {\n",
        "                group \"Pinned\"\n",
        "                label \"Home\"\n",
        "            }\n",
        "            record b_dev_b {\n",
        "                group \"Mobile\"\n",
        "                label \"From B\"\n",
        "            }\n",
        "            record b_drop {\n",
        "                group \"Old\"\n",
        "                label \"Stale\"\n",
        "            }\n",
        "        }\n",
        "    }\n\n",
        "    core g-core 2026-12-30T10:00:00Z {\n",
        "        list excluded_paths {\n",
        "            values \"old/\"\n",
        "        }\n",
        "    }\n\n",
        "    editor g-editor 2026-12-30T12:00:00Z {\n",
        "        auto_format true\n",
        "        tab_width 4\n",
        "        word_wrap true\n",
        "    }\n",
        "}\n"
    );

    let base_node = parse_nom_base_str(base_nom).expect("parse base");
    let local_node = parse_nom_base_str(local_nom).expect("parse local");
    let remote_node = parse_nom_base_str(remote_nom).expect("parse remote");
    let empty_resolutions = BTreeMap::new();

    let lr = reconcile_nom_files(
        Some(&base_node),
        &local_node,
        &remote_node,
        now,
        30,
        &empty_resolutions,
        Some(&merger),
    )
    .expect("reconcile L+R");
    let rl = reconcile_nom_files(
        Some(&base_node),
        &remote_node,
        &local_node,
        now,
        30,
        &empty_resolutions,
        Some(&merger),
    )
    .expect("reconcile R+L");

    let lr_nom = match lr {
        NomReconcileOutcome::Reconciled { canonical_nom, .. } => Some(canonical_nom),
        _ => None,
    }
    .expect("expected Reconciled outcome for L+R");
    let rl_nom = match rl {
        NomReconcileOutcome::Reconciled { canonical_nom, .. } => Some(canonical_nom),
        _ => None,
    }
    .expect("expected Reconciled outcome for R+L");

    assert_eq!(
        lr_nom, rl_nom,
        "SettingsBlockMerger MUST be strictly commutative"
    );
    assert!(
        lr_nom.contains("tab_width 2"),
        "local tab_width preserved:\n{lr_nom}"
    );
    assert!(
        lr_nom.contains("word_wrap true"),
        "remote word_wrap preserved:\n{lr_nom}"
    );
    assert!(
        lr_nom.contains("record b_dev_a"),
        "local bookmark preserved:\n{lr_nom}"
    );
    assert!(
        lr_nom.contains("record b_dev_b"),
        "remote bookmark preserved:\n{lr_nom}"
    );
    assert!(
        lr_nom.contains("group \"Pinned\""),
        "remote nested field preserved:\n{lr_nom}"
    );
    assert!(
        lr_nom.contains("label \"Home Updated\""),
        "local nested field preserved:\n{lr_nom}"
    );
    assert!(
        !lr_nom.contains("record b_drop"),
        "local deletion propagated:\n{lr_nom}"
    );
    assert!(
        lr_nom.contains("values \"old/\" \"from-a/\""),
        "atomic list change preserved:\n{lr_nom}"
    );
}

#[test]
fn concurrent_first_create_on_two_offline_devices_produces_zero_entity_mismatch() {
    let now = NomUtcTimestamp::parse_strict("2026-12-30T16:00:00Z").expect("utc");
    let merger = SettingsBlockMerger::new();

    let temp = TempDirGuard::new("first-create").expect("temp dir");
    let vault_a = temp.path.join("vault-a");
    let vault_b = temp.path.join("vault-b");
    fs::create_dir_all(&vault_a).expect("vault a");
    fs::create_dir_all(&vault_b).expect("vault b");

    let mut core_a = CoreApi::with_clock(
        RuntimeMode::LocalVault,
        fixed_clock("2026-12-30T15:00:00Z").expect("valid utc"),
    );
    let _ = core_a
        .open_vault(vault_a.to_string_lossy().as_ref(), false)
        .expect("open a");
    let editor = SettingsScope::global("editor").expect("editor");
    let _ = core_a
        .settings_set(
            &editor,
            "tab_width",
            SettingsValue::Int(2),
            SettingsWriteOptions::new(SettingsBucket::VaultShared),
        )
        .expect("a writes tab_width");

    let mut core_b = CoreApi::with_clock(
        RuntimeMode::LocalVault,
        fixed_clock("2026-12-30T15:05:00Z").expect("valid utc"),
    );
    let _ = core_b
        .open_vault(vault_b.to_string_lossy().as_ref(), false)
        .expect("open b");
    let _ = core_b
        .settings_set(
            &editor,
            "word_wrap",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::VaultShared),
        )
        .expect("b writes word_wrap");

    let raw_a = fs::read_to_string(
        vault_a
            .join(".stratomicon")
            .join(VAULT_SHARED_SETTINGS_FILE_NAME),
    )
    .expect("read a");
    let raw_b = fs::read_to_string(
        vault_b
            .join(".stratomicon")
            .join(VAULT_SHARED_SETTINGS_FILE_NAME),
    )
    .expect("read b");

    let node_a = parse_nom_base_str(&raw_a).expect("parse a");
    let node_b = parse_nom_base_str(&raw_b).expect("parse b");
    let outcome = reconcile_nom_files(
        None,
        &node_a,
        &node_b,
        now,
        30,
        &BTreeMap::new(),
        Some(&merger),
    )
    .expect("2-way reconcile first create");

    let canonical_nom = match outcome {
        NomReconcileOutcome::Reconciled { canonical_nom, .. } => Some(canonical_nom),
        _ => None,
    }
    .expect("expected conflict-free Reconciled without EntityMismatch");
    assert!(
        canonical_nom.contains("tab_width 2"),
        "tab_width kept:\n{canonical_nom}"
    );
    assert!(
        canonical_nom.contains("word_wrap true"),
        "word_wrap kept:\n{canonical_nom}"
    );
    assert_eq!(
        canonical_nom.matches("editor g-editor ").count(),
        1,
        "deterministic g-editor block ID prevents duplicate scopes:\n{canonical_nom}"
    );
}

#[test]
fn removing_last_vault_shared_key_preserves_deterministic_block_without_tombstone() {
    let temp = TempDirGuard::new("empty-scope").expect("temp dir");
    let vault_dir = temp.path.join("vault");
    fs::create_dir_all(&vault_dir).expect("vault dir");

    let mut core = CoreApi::with_clock(
        RuntimeMode::LocalVault,
        fixed_clock("2026-12-30T17:00:00Z").expect("valid utc"),
    );
    let _ = core
        .open_vault(vault_dir.to_string_lossy().as_ref(), false)
        .expect("open vault");

    let editor = SettingsScope::global("editor").expect("editor");
    let shared_opts = SettingsWriteOptions::new(SettingsBucket::VaultShared);
    let _ = core
        .settings_set(&editor, "tab_width", SettingsValue::Int(2), shared_opts)
        .expect("set tab_width");
    let _ = core
        .settings_remove(&editor, "tab_width", shared_opts)
        .expect("remove tab_width");

    let raw_nom = fs::read_to_string(
        vault_dir
            .join(".stratomicon")
            .join(VAULT_SHARED_SETTINGS_FILE_NAME),
    )
    .expect("read shared nom");
    assert!(
        raw_nom.contains("editor g-editor "),
        "deterministic g-editor block must remain without tombstone:\n{raw_nom}"
    );
    assert!(
        !raw_nom.contains("deleted {"),
        "must not emit tombstone when clearing keys inside a deterministic scope:\n{raw_nom}"
    );
    // Effective value cleanly falls back to built-in default 4.
    assert_eq!(
        core.settings_get(&editor, Some("tab_width"), SettingsReadView::Effective)
            .expect("effective fallback")
            .value,
        Some(SettingsValue::Int(4))
    );
}

#[cfg(unix)]
#[test]
fn settings_store_refuses_symlinked_device_settings_json() {
    use std::os::unix::fs::symlink;

    let temp = TempDirGuard::new("symlink-refusal").expect("temp dir");
    let outside = temp.path.join("outside.json");
    fs::write(&outside, "{}").expect("write outside");
    let link_path = temp.path.join(LOCAL_SETTINGS_FILE_NAME);
    symlink(&outside, &link_path).expect("create symlink");

    let mut core = CoreApi::with_clock(
        RuntimeMode::LocalVault,
        fixed_clock("2026-12-30T17:10:00Z").expect("valid utc"),
    );
    assert!(
        core.configure_settings_path(&link_path).is_err(),
        "symlinked settings.json must be rejected"
    );
    assert_eq!(
        fs::read_to_string(&outside).expect("outside untouched"),
        "{}",
        "symlink target must never be overwritten"
    );
}

#[test]
fn context_menus_profiles_with_namespaced_keys_persist_in_device_json_only() {
    let temp = TempDirGuard::new("context-menus").expect("temp dir");
    let app_dir = temp.path.join("app");
    let vault_dir = temp.path.join("vault");
    fs::create_dir_all(&app_dir).expect("app dir");
    fs::create_dir_all(&vault_dir).expect("vault dir");

    let mut core = CoreApi::with_clock(
        RuntimeMode::LocalVault,
        fixed_clock("2026-12-30T17:20:00Z").expect("valid utc"),
    );
    let _ = core
        .configure_settings_path(&app_dir.join(LOCAL_SETTINGS_FILE_NAME))
        .expect("settings");
    let _ = core
        .open_vault(vault_dir.to_string_lossy().as_ref(), false)
        .expect("open vault");

    let mut node = BTreeMap::new();
    node.insert("id".to_owned(), SettingsValue::String("slice-1".to_owned()));
    node.insert(
        "kind".to_owned(),
        SettingsValue::String("action".to_owned()),
    );
    node.insert(
        "actionId".to_owned(),
        SettingsValue::String("app-docs:new-note".to_owned()),
    );
    let mut profile = BTreeMap::new();
    profile.insert(
        "items".to_owned(),
        SettingsValue::Array(vec![SettingsValue::Record(node)]),
    );
    let mut profiles = BTreeMap::new();
    profiles.insert("plugin:app-docs".to_owned(), SettingsValue::Record(profile));

    let scope = SettingsScope::global("context-menus").expect("scope");
    let _ = core
        .settings_set_batch(
            &scope,
            &[
                ("version".to_owned(), Some(SettingsValue::Int(1))),
                (
                    "profiles".to_owned(),
                    Some(SettingsValue::Record(profiles.clone())),
                ),
            ],
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("save namespaced context-menus profile in device JSON");

    // Colon keys remain forbidden in synced NOM vault_shared records (NOM-ID-001).
    let plugin_scope = SettingsScope::plugin("sample-plugin").expect("plugin scope");
    let mut bad_record = BTreeMap::new();
    bad_record.insert("bad:key".to_owned(), SettingsValue::Bool(true));
    assert!(matches!(
        core.settings_set(
            &plugin_scope,
            "nested",
            SettingsValue::Record(bad_record),
            SettingsWriteOptions::new(SettingsBucket::VaultShared),
        ),
        Err(CoreError::ConfigInvalidKey)
    ));
}
