// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Integration tests for per-vault `vault_local` `app.restore_workspace_state`, disposable
//! `workspace_state.json` persistence, plugin quotas, epoch guards, and fault-tolerant recovery.

mod common;

use std::collections::BTreeMap;
use std::fs;

use serde_json::json;
use stratomicon_core::{
    ConfigScope, ConfigValue, CoreError, PluginError, WorkspaceStateBatchUpdate,
    WorkspaceStatePayload, CONFIG_FILE_NAME, MAX_EXTERNAL_PLUGIN_STATE_BYTES,
    WORKSPACE_STATE_FILE_NAME,
};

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
        "app-base".to_owned(),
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
        "app-base",
        1,
        json!({ "split": false, "tabCount": 3 }),
        Some(secondary_snapshot.vault_epoch),
    )?;

    Ok((primary_vault_id, secondary_vault_id))
}

#[test]
fn per_vault_restore_option_persists_independently_and_deletes_only_target_vault_state() {
    let root = common::unique_temp_vault("ws-per-vault");
    let config_path = root.join(CONFIG_FILE_NAME);
    let primary_vault = root.join("vault-a");
    let secondary_vault = root.join("vault-b");

    let mut core = common::core_with_app_plugins();
    core.configure_config_path(&config_path)
        .expect("configure device config.nom");

    let app_scope = ConfigScope::module("app").expect("app scope");
    assert!(matches!(
        core.set_config_option(
            app_scope.clone(),
            "restore_workspace_state",
            ConfigValue::Bool(false)
        ),
        Err(CoreError::VaultNotOpen)
    ));

    let (primary_vault_id, secondary_vault_id) =
        seed_primary_and_secondary_vault_states(&mut core, &primary_vault, &secondary_vault)
            .expect("seed vault states");
    let primary_state_path = root
        .join("vaults")
        .join(&primary_vault_id)
        .join(WORKSPACE_STATE_FILE_NAME);
    let secondary_state_path = root
        .join("vaults")
        .join(&secondary_vault_id)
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

    let updated_cfg = core
        .set_config_option(
            app_scope,
            "restore_workspace_state",
            ConfigValue::Bool(false),
        )
        .expect("disable restore_workspace_state for primary vault");
    assert_eq!(
        updated_cfg
            .document
            .get_module_bool("app", "restore_workspace_state"),
        Some(false)
    );
    assert!(!primary_state_path.exists());
    assert!(secondary_state_path.is_file());
    assert_eq!(
        core.preferred_startup_vault_path().as_deref(),
        Some(primary_vault.to_string_lossy().as_ref())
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
            .get("app-base")
            .map(|entry| &entry.data),
        Some(&json!({ "split": false, "tabCount": 3 }))
    );

    // Fresh CoreApi reopening primary vault still sees vault_local restore_workspace_state = false.
    let mut fresh = common::core_with_app_plugins();
    fresh
        .configure_config_path(&config_path)
        .expect("configure fresh device config");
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
    let config_path = root.join(CONFIG_FILE_NAME);
    let vault_dir = root.join("original-vault");

    let mut core = common::core_with_app_plugins();
    core.configure_config_path(&config_path)
        .expect("configure config");
    core.open_vault(&vault_dir.to_string_lossy(), false)
        .expect("open vault");
    let initial = core.get_workspace_state();
    let vault_id = initial.vault_id.expect("vault id");
    core.plugin_save_workspace_state(
        "app-base",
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
            .get("app-base")
            .map(|entry| &entry.data),
        Some(&json!({ "activeTab": "note-1" }))
    );

    let state_file = root
        .join("vaults")
        .join(&vault_id)
        .join(WORKSPACE_STATE_FILE_NAME);
    assert!(state_file.is_file());

    // Close and remove from list -> disposable local state file cleaned up.
    assert!(core.close_vault());
    let _ = core
        .remove_vault_from_list(&vault_id)
        .expect("remove vault from list");
    assert!(
        !state_file.exists(),
        "removing vault from list must remove disposable workspace_state.json"
    );

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn workspace_state_enforces_stale_epoch_active_plugin_external_quota_and_corrupt_recovery() {
    let root = common::unique_temp_vault("ws-security");
    let config_path = root.join(CONFIG_FILE_NAME);
    let vault_dir = root.join("vault");
    let external_plugin_dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join("sample-ext");
    fs::create_dir_all(&external_plugin_dir).expect("create external plugin dir");
    fs::write(
        external_plugin_dir.join("plugin.nom"),
        "NOM 1.0.0\n\nplugin 7sMpLeExT1 2026-12-21T00:00:00Z {\n    plugin_spec 0.3.0\n    id sample-ext\n    name \"Sample external\"\n    version 0.1.0\n    origin external\n}\n",
    )
    .expect("write external manifest");

    let mut core = common::core_with_app_plugins();
    core.configure_config_path(&config_path)
        .expect("configure config");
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

    // Corrupt workspace_state.json on disk -> reopening vault succeeds and returns clean empty state.
    let vault_id = core.get_workspace_state().vault_id.expect("vault id");
    let state_file = root
        .join("vaults")
        .join(&vault_id)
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
