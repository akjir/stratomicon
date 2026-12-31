// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests for per-vault `vault_local` `app.restore_workspace_state`, disposable
//! `state/workspace.json` persistence, plugin quotas, epoch guards, and fault-tolerant recovery.

use std::collections::BTreeMap;
use std::fs;

use serde_json::json;
use stratomicon_core::{
    CoreError, PluginError, SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions,
    WorkspaceStateBatchUpdate, WorkspaceStatePayload, LOCAL_SETTINGS_FILE_NAME,
    MAX_EXTERNAL_PLUGIN_STATE_BYTES, WORKSPACE_STATE_FILE_NAME,
};

use crate::common;

fn seed_primary_and_secondary_vault_states(
    core: &mut stratomicon_core::CoreApi,
    primary_dir: &std::path::Path,
    secondary_dir: &std::path::Path,
) -> Result<(String, String), CoreError> {
    let _ = core.open_vault(&primary_dir.to_string_lossy(), false)?;
    let primary_snapshot = core.get_workspace_state();
    assert!(
        primary_snapshot.enabled,
        "restore_workspace_state must default to true"
    );
    let primary_vault_id = primary_snapshot
        .vault_id
        .clone()
        .ok_or(CoreError::VaultNotFound)?;

    let mut batch = WorkspaceStateBatchUpdate {
        expected_vault_epoch: Some(primary_snapshot.vault_epoch),
        plugins: BTreeMap::new(),
        shell: Some(WorkspaceStatePayload {
            data: json!({
                "activeViewportId": "nom-workspace",
                "panelWidths": { "left": 300, "right": 320 }
            }),
            version: 1,
        }),
    };
    batch.plugins.insert(
        "app-docs".to_owned(),
        Some(WorkspaceStatePayload {
            data: json!({ "split": true, "focusedPaneId": "right" }),
            version: 1,
        }),
    );
    assert!(core.save_workspace_state_batch(&batch)?);

    let _ = core.open_vault(&secondary_dir.to_string_lossy(), false)?;
    let secondary_snapshot = core.get_workspace_state();
    assert!(secondary_snapshot.enabled);
    assert!(
        secondary_snapshot.shell.is_none(),
        "new secondary vault must not inherit primary vault state"
    );
    let secondary_vault_id = secondary_snapshot
        .vault_id
        .clone()
        .ok_or(CoreError::VaultNotFound)?;
    let _ = core.plugin_save_workspace_state(
        "app-docs",
        1,
        json!({ "split": false, "tabCount": 3 }),
        Some(secondary_snapshot.vault_epoch),
    )?;

    Ok((primary_vault_id, secondary_vault_id))
}

#[test]
fn per_vault_restore_option_persists_independently_and_deletes_only_target_vault_state() {
    let root = common::unique_temp_vault("ws-per-vault");
    let settings_path = root.join(LOCAL_SETTINGS_FILE_NAME);
    let primary_vault = root.join("vault-a");
    let secondary_vault = root.join("vault-b");

    let mut core = common::core_with_app_plugins();
    core.configure_settings_path(&settings_path)
        .expect("configure device settings.json");

    let app_scope = SettingsScope::global("app").expect("app scope");
    assert!(matches!(
        core.settings_set(
            &app_scope,
            "restore_workspace_state",
            SettingsValue::Bool(false),
            SettingsWriteOptions::new(SettingsBucket::VaultLocal),
        ),
        Err(CoreError::VaultNotOpen)
    ));

    let (primary_vault_id, secondary_vault_id) =
        seed_primary_and_secondary_vault_states(&mut core, &primary_vault, &secondary_vault)
            .expect("seed vault states");
    let primary_state_path = root
        .join("vaults")
        .join(&primary_vault_id)
        .join("state")
        .join(WORKSPACE_STATE_FILE_NAME);
    let secondary_state_path = root
        .join("vaults")
        .join(&secondary_vault_id)
        .join("state")
        .join(WORKSPACE_STATE_FILE_NAME);
    assert!(primary_state_path.is_file());
    assert!(secondary_state_path.is_file());

    // Reopen primary vault and disable restore_workspace_state -> deletes primary state file only.
    core.open_vault(&primary_vault.to_string_lossy(), false)
        .expect("reopen primary vault");
    let reloaded_primary = core.get_workspace_state();
    assert_eq!(
        reloaded_primary
            .shell
            .as_ref()
            .and_then(|entry| entry.data.get("panelWidths")),
        Some(&json!({ "left": 300, "right": 320 }))
    );

    let updated_settings = core
        .settings_set(
            &app_scope,
            "restore_workspace_state",
            SettingsValue::Bool(false),
            SettingsWriteOptions::new(SettingsBucket::VaultLocal),
        )
        .expect("disable restore_workspace_state for primary vault");
    assert_eq!(
        updated_settings
            .effective_entries
            .get("restore_workspace_state"),
        Some(&SettingsValue::Bool(false))
    );
    assert!(!primary_state_path.exists());
    assert!(secondary_state_path.is_file());
    let expected_primary = primary_vault.to_string_lossy().replace('\\', "/");
    assert_eq!(
        core.preferred_startup_vault_path().as_deref(),
        Some(expected_primary.trim_end_matches('/'))
    );

    let epoch_primary = core.vault_epoch();
    assert!(!core
        .save_shell_workspace_state(
            1,
            json!({ "activeViewportId": "nom-workspace" }),
            Some(epoch_primary)
        )
        .expect("disabled save must no-op"));
    assert!(!primary_state_path.exists());

    // Switch back to secondary vault -> still enabled and restores saved plugin state.
    core.open_vault(&secondary_vault.to_string_lossy(), false)
        .expect("reopen secondary vault");
    let reloaded_secondary = core.get_workspace_state();
    assert!(reloaded_secondary.enabled);
    assert_eq!(
        reloaded_secondary
            .plugins
            .get("app-docs")
            .map(|entry| &entry.data),
        Some(&json!({ "split": false, "tabCount": 3 }))
    );

    // Fresh CoreApi reopening primary vault still sees vault_local restore_workspace_state = false.
    let mut fresh = common::core_with_app_plugins();
    fresh
        .configure_settings_path(&settings_path)
        .expect("configure fresh device settings");
    fresh
        .open_vault(&primary_vault.to_string_lossy(), false)
        .expect("open primary vault in fresh core");
    let fresh_primary = fresh.get_workspace_state();
    assert!(!fresh_primary.enabled);
    assert!(fresh_primary.shell.is_none());
    assert!(fresh_primary.plugins.is_empty());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn workspace_state_survives_vault_rename_and_cleans_up_on_remove_from_list() {
    let root = common::unique_temp_vault("ws-rename-remove");
    let settings_path = root.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = root.join("original-vault");

    let mut core = common::core_with_app_plugins();
    core.configure_settings_path(&settings_path)
        .expect("configure settings");
    core.open_vault(&vault_dir.to_string_lossy(), false)
        .expect("open vault");
    let initial = core.get_workspace_state();
    let vault_id = initial.vault_id.expect("vault id");
    core.plugin_save_workspace_state(
        "app-docs",
        1,
        json!({ "activeTab": "note-1" }),
        Some(initial.vault_epoch),
    )
    .expect("save state");

    // Rename vault -> state remains attached via immutable vault_id.
    let renamed = core
        .rename_vault(&vault_id, "renamed-vault")
        .expect("rename vault");
    assert!(renamed.active_vault_changed);
    let after_rename = core.get_workspace_state();
    assert_eq!(
        after_rename
            .plugins
            .get("app-docs")
            .map(|entry| &entry.data),
        Some(&json!({ "activeTab": "note-1" }))
    );

    let state_file = root
        .join("vaults")
        .join(&vault_id)
        .join("state")
        .join(WORKSPACE_STATE_FILE_NAME);
    assert!(state_file.is_file());

    // Close and remove from list -> disposable local state file cleaned up.
    assert!(core.close_vault());
    let _ = core
        .remove_vault_from_list(&vault_id)
        .expect("remove vault from list");
    assert!(
        !state_file.exists(),
        "removing vault from list must remove disposable state/workspace.json"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn workspace_state_enforces_stale_epoch_active_plugin_external_quota_and_corrupt_recovery() {
    let root = common::unique_temp_vault("ws-security");
    let settings_path = root.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = root.join("vault");
    let external_plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("sample-ext");
    fs::create_dir_all(&external_plugin_dir).expect("create external plugin dir");
    fs::write(
        external_plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7sMpLeExT1 2026-12-21T00:00:00Z {\n    plugin_spec 0.5.0\n    id sample-ext\n    name \"Sample external\"\n    version 0.1.0\n    origin external\n}\n",
    )
    .expect("write external manifest");

    let mut core = common::core_with_app_plugins();
    core.configure_settings_path(&settings_path)
        .expect("configure settings");
    core.open_vault(&vault_dir.to_string_lossy(), false)
        .expect("open vault");
    let epoch = core.vault_epoch();

    // Stale epoch rejected before mutating state.
    assert!(matches!(
        core.save_shell_workspace_state(1, json!({}), Some(epoch + 99)),
        Err(CoreError::StaleVaultEpoch)
    ));

    // External plugin blocked while allow_external is false.
    assert!(matches!(
        core.plugin_save_workspace_state("sample-ext", 1, json!({ "x": 1 }), Some(epoch)),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));
    assert!(matches!(
        core.plugin_get_workspace_state("unknown-plugin"),
        Err(CoreError::Plugin(PluginError::PluginNotFound))
    ));

    // Enable external plugins -> external plugin can save within 64 KiB quota, rejected above quota.
    let _ = core
        .set_allow_external_plugins(true)
        .expect("allow external plugins");
    assert!(core
        .plugin_save_workspace_state("sample-ext", 1, json!({ "view": "board" }), Some(epoch))
        .expect("active external plugin save succeeds"));

    let oversized = "a".repeat(MAX_EXTERNAL_PLUGIN_STATE_BYTES + 16);
    assert!(matches!(
        core.plugin_save_workspace_state(
            "sample-ext",
            1,
            json!({ "blob": oversized }),
            Some(epoch)
        ),
        Err(CoreError::WorkspaceStateTooLarge { .. })
    ));

    // Corrupt state/workspace.json on disk -> reopening vault succeeds and returns clean empty state.
    let vault_id = core.get_workspace_state().vault_id.expect("vault id");
    let state_file = root
        .join("vaults")
        .join(&vault_id)
        .join("state")
        .join(WORKSPACE_STATE_FILE_NAME);
    fs::write(&state_file, "NOT VALID JSON!!!").expect("corrupt state file");

    core.open_vault(&vault_dir.to_string_lossy(), false)
        .expect("open vault must recover cleanly from corrupt state");
    let recovered = core.get_workspace_state();
    assert!(recovered.enabled);
    assert!(recovered.shell.is_none());
    assert!(recovered.plugins.is_empty());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn removing_open_vault_detaches_local_storage_without_recreating_deleted_state() {
    let root = common::unique_temp_vault("ws-remove-open");
    let settings_path = root.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = root.join("open-vault");

    let mut core = common::core_with_app_plugins();
    core.configure_settings_path(&settings_path)
        .expect("configure settings");
    core.open_vault(&vault_dir.to_string_lossy(), false)
        .expect("open vault");
    let initial = core.get_workspace_state();
    let vault_id = initial.vault_id.expect("vault id");
    assert!(core
        .save_shell_workspace_state(1, json!({ "activeViewportId": "nom-workspace" }), None)
        .expect("save initial shell state"));

    let vault_local_dir = root.join("vaults").join(&vault_id);
    let state_file = vault_local_dir
        .join("state")
        .join(WORKSPACE_STATE_FILE_NAME);
    assert!(state_file.is_file());

    let _ = core
        .remove_vault_from_list(&vault_id)
        .expect("remove open vault from list");
    assert!(!state_file.exists(), "state/workspace.json must be removed");
    assert!(
        !vault_local_dir.join(LOCAL_SETTINGS_FILE_NAME).exists(),
        "vault_local settings.json must be removed"
    );
    assert!(
        vault_local_dir.join("db").join("index.sqlite3").is_file(),
        "still-open vault retains its active SQLite index until close_vault"
    );

    // Subsequent saves while removed vault remains open must no-op and never recreate deleted files.
    let mut batch = WorkspaceStateBatchUpdate {
        expected_vault_epoch: Some(core.vault_epoch()),
        plugins: BTreeMap::new(),
        shell: Some(WorkspaceStatePayload {
            data: json!({ "activeViewportId": "nom-workspace" }),
            version: 1,
        }),
    };
    batch.plugins.insert(
        "app-docs".to_owned(),
        Some(WorkspaceStatePayload {
            data: json!({ "split": true }),
            version: 1,
        }),
    );
    assert!(
        !core
            .save_workspace_state_batch(&batch)
            .expect("detached batch save must no-op cleanly"),
        "detached vault must not persist workspace state"
    );
    assert!(!core
        .save_shell_workspace_state(1, json!({ "activeViewportId": "nom-workspace" }), None)
        .expect("detached shell save must no-op cleanly"));
    assert!(
        !state_file.exists(),
        "detached vault saves must not recreate removed state/workspace.json"
    );

    // Closing the removed open vault releases SQLite handles and removes all remaining local state.
    assert!(core.close_vault());
    assert!(
        !vault_local_dir.exists(),
        "local vault directory and runtime files must be removed once the removed open vault closes"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn load_enforces_external_64kib_quota_and_disable_logs_clear_failure() {
    let root = common::unique_temp_vault("ws-load-quota-clear-log");
    let settings_path = root.join(LOCAL_SETTINGS_FILE_NAME);
    let vault_dir = root.join("vault");
    let external_plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("sample-ext");
    fs::create_dir_all(&external_plugin_dir).expect("create external plugin dir");
    fs::write(
        external_plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7sMpLeExT2 2026-12-21T00:00:00Z {\n    plugin_spec 0.5.0\n    id sample-ext\n    name \"Sample external\"\n    version 0.1.0\n    origin external\n}\n",
    )
    .expect("write external manifest");

    let mut core = common::core_with_app_plugins();
    core.configure_settings_path(&settings_path)
        .expect("configure settings");
    core.open_vault(&vault_dir.to_string_lossy(), false)
        .expect("open vault");
    let vault_id = core.get_workspace_state().vault_id.expect("vault id");
    let state_dir = root.join("vaults").join(&vault_id).join("state");
    fs::create_dir_all(&state_dir).expect("create state dir");
    let state_file = state_dir.join(WORKSPACE_STATE_FILE_NAME);

    // 70 KiB entry exceeds 64 KiB External cap but fits inside 256 KiB Core cap.
    let seventy_kib = "x".repeat(MAX_EXTERNAL_PLUGIN_STATE_BYTES + 4096);
    let envelope = json!({
        "schemaVersion": 1,
        "vaultId": vault_id,
        "updatedUtc": "2026-12-21T20:00:00Z",
        "plugins": {
            "app-docs": { "version": 1, "data": { "blob": seventy_kib } },
            "sample-ext": { "version": 1, "data": { "blob": seventy_kib } }
        }
    });
    fs::write(
        &state_file,
        serde_json::to_string(&envelope).expect("encode envelope"),
    )
    .expect("write envelope");

    core.open_vault(&vault_dir.to_string_lossy(), false)
        .expect("reopen vault with oversized external state on disk");
    let loaded = core.get_workspace_state();
    assert!(
        loaded.plugins.contains_key("app-docs"),
        "core plugin entry under 256 KiB must load"
    );
    assert!(
        !loaded.plugins.contains_key("sample-ext"),
        "external plugin entry over 64 KiB must be dropped on load"
    );

    // Enable logging, replace state/workspace.json with a directory so clear_active fails,
    // and verify disabling restore_workspace_state logs workspace_state.clear_failed instead of failing silently.
    let logging_scope = SettingsScope::global("logging").expect("logging scope");
    let _ = core
        .settings_set(
            &logging_scope,
            "enabled",
            SettingsValue::Bool(true),
            SettingsWriteOptions::new(SettingsBucket::Device),
        )
        .expect("enable diagnostic logging");
    fs::remove_file(&state_file).expect("remove regular state file");
    fs::create_dir(&state_file).expect("replace state file with directory");

    let app_scope = SettingsScope::global("app").expect("app scope");
    let updated = core
        .settings_set(
            &app_scope,
            "restore_workspace_state",
            SettingsValue::Bool(false),
            SettingsWriteOptions::new(SettingsBucket::VaultLocal),
        )
        .expect("settings disable must still succeed when state path is non-regular");
    assert_eq!(
        updated.effective_entries.get("restore_workspace_state"),
        Some(&SettingsValue::Bool(false))
    );
    let logs = core.get_log_snapshot();
    assert!(
        logs.lines
            .iter()
            .any(|line| line.text.contains("workspace_state.clear_failed")),
        "failed workspace_state deletion on config disable must record workspace_state.clear_failed warning"
    );

    let _ = fs::remove_dir_all(&root);
}
