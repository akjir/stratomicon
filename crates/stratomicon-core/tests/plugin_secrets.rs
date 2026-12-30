// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! End-to-end integration tests for capability-gated, strictly isolated per-plugin secret storage
//! (`secrets:read` / `secrets:write`), `WebDAV` namespace separation, bounded zero-disk RAM
//! emergency fallback, log redaction, and deferred keyring deletion on unlock.

#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use stratomicon_core::{
    ConfigureWebDavSyncRequest, CoreApi, CoreError, CredentialStorageBackend, HostSecretStore,
    HostSecretStoreError, PluginError, PluginPermission, PluginSecretScope, RuntimeMode,
    SecretString, SettingsBucket, SettingsScope, SettingsValue, SettingsWriteOptions,
    WebDavSyncMode, LOCAL_SETTINGS_FILE_NAME, MAX_SESSION_SECRETS_PER_PLUGIN,
    PLUGIN_SECRET_NAMESPACE, WEBDAV_SECRET_NAMESPACE,
};

use crate::common;

struct SimulatedHostSecretStore {
    entries: Mutex<BTreeMap<(String, String), SecretString>>,
    locked: AtomicBool,
}

impl SimulatedHostSecretStore {
    fn new(locked: bool) -> Self {
        Self {
            entries: Mutex::new(BTreeMap::new()),
            locked: AtomicBool::new(locked),
        }
    }

    fn set_locked(&self, locked: bool) {
        self.locked.store(locked, Ordering::SeqCst);
    }

    fn keys_in_namespace(&self, namespace: &str) -> Vec<String> {
        let Ok(guard) = self.entries.lock() else {
            return Vec::new();
        };
        guard
            .keys()
            .filter(|(ns, _)| ns == namespace)
            .map(|(_, key)| key.clone())
            .collect()
    }
}

impl HostSecretStore for SimulatedHostSecretStore {
    fn backend_name(&self) -> &'static str {
        "os:test:simulated_keyring"
    }

    fn delete_secret(
        &self,
        namespace: &str,
        account_key: &str,
    ) -> Result<bool, HostSecretStoreError> {
        if self.locked.load(Ordering::SeqCst) {
            return Err(HostSecretStoreError::Unavailable {
                detail: "Simulated OS keyring is locked.".to_owned(),
            });
        }
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| HostSecretStoreError::Unavailable {
                detail: "Simulated secret store lock poisoned.".to_owned(),
            })?;
        Ok(guard
            .remove(&(namespace.to_owned(), account_key.to_owned()))
            .is_some())
    }

    fn get_secret(
        &self,
        namespace: &str,
        account_key: &str,
    ) -> Result<Option<SecretString>, HostSecretStoreError> {
        if self.locked.load(Ordering::SeqCst) {
            return Err(HostSecretStoreError::Unavailable {
                detail: "Simulated OS keyring is locked.".to_owned(),
            });
        }
        let guard = self
            .entries
            .lock()
            .map_err(|_| HostSecretStoreError::Unavailable {
                detail: "Simulated secret store lock poisoned.".to_owned(),
            })?;
        Ok(guard
            .get(&(namespace.to_owned(), account_key.to_owned()))
            .cloned())
    }

    fn set_secret(
        &self,
        namespace: &str,
        account_key: &str,
        secret: &SecretString,
    ) -> Result<(), HostSecretStoreError> {
        if self.locked.load(Ordering::SeqCst) {
            return Err(HostSecretStoreError::Unavailable {
                detail: "Simulated OS keyring is locked.".to_owned(),
            });
        }
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| HostSecretStoreError::Unavailable {
                detail: "Simulated secret store lock poisoned.".to_owned(),
            })?;
        guard.insert(
            (namespace.to_owned(), account_key.to_owned()),
            secret.clone(),
        );
        Ok(())
    }
}

fn write_external_secret_plugin(
    vault_dir: &Path,
    plugin_id: &str,
    entity_id: &str,
    permissions: &str,
) -> std::io::Result<()> {
    let dir = vault_dir
        .join(".stratomicon")
        .join("plugins")
        .join(plugin_id);
    fs::create_dir_all(&dir)?;
    fs::write(
        dir.join("plugin.nom"),
        format!(
            "NOM 1.0.0\n\nplugin {entity_id} 2026-12-30T00:00:00Z {{\n    plugin_spec 0.5.0\n    id {plugin_id}\n    name \"{plugin_id}\"\n    version 0.1.0\n    origin external\n    permissions {permissions}\n}}\n"
        ),
    )
}

fn directory_contains_text(root: &Path, needle: &str) -> bool {
    let Ok(entries) = fs::read_dir(root) else {
        return false;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if directory_contains_text(&path, needle) {
                return true;
            }
        } else if let Ok(bytes) = fs::read(&path) {
            if String::from_utf8_lossy(&bytes).contains(needle) {
                return true;
            }
        }
    }
    false
}

#[test]
fn plugin_secrets_enforce_cross_plugin_and_webdav_isolation_and_permissions() {
    let workspace = common::unique_temp_vault("plugin-secrets-isolation");
    let vault_dir = workspace.join("vault");
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    write_external_secret_plugin(
        &vault_dir,
        "plugin-alpha",
        "6sEcAlPh01",
        "secrets:read secrets:write",
    )
    .expect("write plugin-alpha");
    write_external_secret_plugin(
        &vault_dir,
        "plugin-beta",
        "6sEcBeTa01",
        "secrets:read secrets:write",
    )
    .expect("write plugin-beta");
    write_external_secret_plugin(&vault_dir, "plugin-writer", "6sEcWrIt01", "secrets:write")
        .expect("write plugin-writer");
    write_external_secret_plugin(
        &vault_dir,
        "plugin-unapproved",
        "6sEcUnAp01",
        "secrets:read secrets:write",
    )
    .expect("write plugin-unapproved");

    let keyring = Arc::new(SimulatedHostSecretStore::new(false));
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_settings_path(&settings_path)
        .expect("configure settings path");
    core.set_host_secret_store(Arc::clone(&keyring) as Arc<dyn HostSecretStore>);
    core.settings_set(
        &SettingsScope::global("logging").expect("logging scope"),
        "enabled",
        SettingsValue::Bool(true),
        SettingsWriteOptions::new(SettingsBucket::Device),
    )
    .expect("enable diagnostic logging");
    let vault_path_str = vault_dir.to_str().expect("utf8 vault path");
    core.open_vault(vault_path_str, true).expect("open vault");
    core.set_allow_external_plugins(true)
        .expect("enable external plugins");

    core.set_plugin_host_permissions(
        "plugin-alpha",
        &[
            PluginPermission::SecretsRead,
            PluginPermission::SecretsWrite,
        ],
    )
    .expect("approve plugin-alpha");
    core.set_plugin_host_permissions(
        "plugin-beta",
        &[
            PluginPermission::SecretsRead,
            PluginPermission::SecretsWrite,
        ],
    )
    .expect("approve plugin-beta");
    core.set_plugin_host_permissions("plugin-writer", &[PluginPermission::SecretsWrite])
        .expect("approve plugin-writer");

    // Store a WebDAV password in the shared host keyring to verify namespace separation.
    core.configure_webdav_sync(&ConfigureWebDavSyncRequest {
        allow_insecure_local_http: false,
        base_path: "vault-a".to_owned(),
        bearer_token: None,
        clear_credentials: false,
        enabled: true,
        password: Some("webdav-vault-password-only".to_owned()),
        sync_interval_seconds: 300,
        sync_mode: WebDavSyncMode::Manual,
        url: "https://dav.example.com/remote.php/dav/files/alice".to_owned(),
        username: "alice".to_owned(),
    })
    .expect("configure webdav sync");

    // Both plugin-alpha and plugin-beta store secrets under the exact same key name.
    let alpha_status = core
        .plugin_set_secret(
            "plugin-alpha",
            "api_token",
            "alpha-vault-secret-111",
            PluginSecretScope::Vault,
        )
        .expect("alpha set vault secret");
    assert_eq!(alpha_status.backend, CredentialStorageBackend::OsKeyring);
    assert!(alpha_status.persistent);
    assert!(!alpha_status.fallback_active);

    core.plugin_set_secret(
        "plugin-alpha",
        "global_key",
        "alpha-device-secret-222",
        PluginSecretScope::Device,
    )
    .expect("alpha set device secret");
    core.plugin_set_secret(
        "plugin-beta",
        "api_token",
        "beta-vault-secret-333",
        PluginSecretScope::Vault,
    )
    .expect("beta set vault secret");
    core.plugin_set_secret(
        "plugin-beta",
        "global_key",
        "beta-device-secret-444",
        PluginSecretScope::Device,
    )
    .expect("beta set device secret");

    // Each plugin reads strictly its own secrets.
    assert_eq!(
        core.plugin_get_secret("plugin-alpha", "api_token", PluginSecretScope::Vault)
            .expect("alpha get vault")
            .as_ref()
            .map(SecretString::expose_str),
        Some("alpha-vault-secret-111")
    );
    assert_eq!(
        core.plugin_get_secret("plugin-alpha", "global_key", PluginSecretScope::Device)
            .expect("alpha get device")
            .as_ref()
            .map(SecretString::expose_str),
        Some("alpha-device-secret-222")
    );
    assert_eq!(
        core.plugin_get_secret("plugin-beta", "api_token", PluginSecretScope::Vault)
            .expect("beta get vault")
            .as_ref()
            .map(SecretString::expose_str),
        Some("beta-vault-secret-333")
    );
    assert_eq!(
        core.plugin_get_secret("plugin-beta", "global_key", PluginSecretScope::Device)
            .expect("beta get device")
            .as_ref()
            .map(SecretString::expose_str),
        Some("beta-device-secret-444")
    );

    // Verify plugin secrets never share the "webdav" keyring namespace and never touch vault disk.
    let webdav_keys = keyring.keys_in_namespace(WEBDAV_SECRET_NAMESPACE);
    let plugin_keys = keyring.keys_in_namespace(PLUGIN_SECRET_NAMESPACE);
    assert_eq!(webdav_keys.len(), 1, "one WebDAV credential entry expected");
    assert_eq!(
        plugin_keys.len(),
        4,
        "four isolated plugin entries expected"
    );
    assert!(plugin_keys
        .iter()
        .all(|entry| entry.starts_with("v1:plugin:")));
    assert!(
        !directory_contains_text(&workspace, "alpha-vault-secret-111"),
        "plugin secrets must never be written into the vault or settings.json"
    );

    // Adversarial cross-plugin or WebDAV key syntax must be rejected cleanly.
    for bad_key in [
        "",
        "../plugin-alpha:api_token",
        "plugin-alpha:api_token",
        "v1:plugin:plugin-alpha:device:global_key",
        "v1:webdav:id:0123456789",
        "UPPER_CASE",
        "key/with/slash",
        &"a".repeat(65),
    ] {
        assert!(
            matches!(
                core.plugin_get_secret("plugin-beta", bad_key, PluginSecretScope::Vault),
                Err(CoreError::PluginSecretInvalidInput { .. })
            ),
            "adversarial key `{bad_key}` must fail validation"
        );
    }

    // Deleting plugin-beta's secret must leave plugin-alpha and WebDAV untouched.
    assert!(core
        .plugin_delete_secret("plugin-beta", "api_token", PluginSecretScope::Vault)
        .expect("beta delete own secret"));
    assert!(!core
        .plugin_has_secret("plugin-beta", "api_token", PluginSecretScope::Vault)
        .expect("beta has after delete"));
    assert_eq!(
        core.plugin_get_secret("plugin-alpha", "api_token", PluginSecretScope::Vault)
            .expect("alpha secret must remain untouched")
            .as_ref()
            .map(SecretString::expose_str),
        Some("alpha-vault-secret-111")
    );
    assert!(
        core.get_webdav_sync_config()
            .expect("webdav config")
            .has_credentials,
        "WebDAV credentials must remain intact after plugin secret mutations"
    );

    // Write-only plugin cannot read or check existence; unapproved plugin is blocked everywhere.
    core.plugin_set_secret(
        "plugin-writer",
        "write_only_key",
        "writer-secret",
        PluginSecretScope::Vault,
    )
    .expect("writer set secret");
    assert!(matches!(
        core.plugin_get_secret("plugin-writer", "write_only_key", PluginSecretScope::Vault),
        Err(CoreError::Plugin(PluginError::PermissionDenied { .. }))
    ));
    assert!(matches!(
        core.plugin_has_secret("plugin-writer", "write_only_key", PluginSecretScope::Vault),
        Err(CoreError::Plugin(PluginError::PermissionDenied { .. }))
    ));
    assert!(matches!(
        core.plugin_set_secret("plugin-unapproved", "k", "v", PluginSecretScope::Vault),
        Err(CoreError::Plugin(
            PluginError::HostPermissionApprovalRequired { .. }
        ))
    ));
    assert!(matches!(
        core.plugin_get_secret("plugin-unapproved", "k", PluginSecretScope::Vault),
        Err(CoreError::Plugin(
            PluginError::HostPermissionApprovalRequired { .. }
        ))
    ));

    // Disabling plugin-alpha blocks secret access immediately.
    core.set_plugin_enabled("plugin-alpha", false)
        .expect("disable plugin-alpha");
    assert!(matches!(
        core.plugin_get_secret("plugin-alpha", "api_token", PluginSecretScope::Vault),
        Err(CoreError::Plugin(PluginError::PluginDisabled))
    ));
    core.set_plugin_enabled("plugin-alpha", true)
        .expect("re-enable plugin-alpha");

    // Mutating plugin-alpha's package files invalidates hash-pinned host permission approval.
    fs::write(
        vault_dir
            .join(".stratomicon")
            .join("plugins")
            .join("plugin-alpha")
            .join("extra.js"),
        b"export const tampered = true;\n",
    )
    .expect("modify plugin-alpha package");
    core.reload_external_plugins().expect("reload plugins");
    assert!(matches!(
        core.plugin_get_secret("plugin-alpha", "api_token", PluginSecretScope::Vault),
        Err(CoreError::Plugin(
            PluginError::HostPermissionApprovalRequired { .. }
        ))
    ));

    // Re-approving after hash change restores access to persisted keyring entries across restart.
    let mut restarted = CoreApi::new(RuntimeMode::LocalVault);
    restarted
        .configure_settings_path(&settings_path)
        .expect("configure restarted settings path");
    restarted.set_host_secret_store(Arc::clone(&keyring) as Arc<dyn HostSecretStore>);
    restarted
        .open_vault(vault_path_str, true)
        .expect("reopen vault");
    restarted
        .set_plugin_host_permissions(
            "plugin-alpha",
            &[
                PluginPermission::SecretsRead,
                PluginPermission::SecretsWrite,
            ],
        )
        .expect("re-approve plugin-alpha after restart");
    assert_eq!(
        restarted
            .plugin_get_secret("plugin-alpha", "api_token", PluginSecretScope::Vault)
            .expect("persisted secret survives restart")
            .as_ref()
            .map(SecretString::expose_str),
        Some("alpha-vault-secret-111")
    );

    let _ = fs::remove_dir_all(&workspace);
}

#[test]
fn plugin_secrets_degrade_to_bounded_zero_disk_fallback_redact_logs_and_handle_pending_delete() {
    let workspace = common::unique_temp_vault("plugin-secrets-fallback");
    let vault_dir = workspace.join("vault");
    let settings_path = workspace.join(LOCAL_SETTINGS_FILE_NAME);
    fs::create_dir_all(&vault_dir).expect("create vault dir");

    write_external_secret_plugin(
        &vault_dir,
        "plugin-alpha",
        "6sEcFaLl01",
        "secrets:read secrets:write",
    )
    .expect("write plugin-alpha");

    let keyring = Arc::new(SimulatedHostSecretStore::new(true));
    let mut core = CoreApi::new(RuntimeMode::LocalVault);
    core.configure_settings_path(&settings_path)
        .expect("configure settings path");
    core.set_host_secret_store(Arc::clone(&keyring) as Arc<dyn HostSecretStore>);
    core.settings_set(
        &SettingsScope::global("logging").expect("logging scope"),
        "enabled",
        SettingsValue::Bool(true),
        SettingsWriteOptions::new(SettingsBucket::Device),
    )
    .expect("enable diagnostic logging");
    let vault_path_str = vault_dir.to_str().expect("utf8 vault path");
    core.open_vault(vault_path_str, true).expect("open vault");
    core.set_allow_external_plugins(true)
        .expect("enable external plugins");
    core.set_plugin_host_permissions(
        "plugin-alpha",
        &[
            PluginPermission::SecretsRead,
            PluginPermission::SecretsWrite,
        ],
    )
    .expect("approve plugin-alpha");

    // Locked keyring degrades explicitly to zero-disk RAM fallback and logs warning without value.
    let secret_value = "ultra-sensitive-fallback-secret-987654";
    let status = core
        .plugin_set_secret(
            "plugin-alpha",
            "k_0",
            secret_value,
            PluginSecretScope::Vault,
        )
        .expect("set secret in fallback mode");
    assert_eq!(status.backend, CredentialStorageBackend::SessionMemory);
    assert!(status.fallback_active);
    assert!(!status.persistent);
    assert!(status.fallback_reason.is_some());

    assert!(core
        .plugin_has_secret("plugin-alpha", "k_0", PluginSecretScope::Vault)
        .expect("has fallback secret"));
    assert_eq!(
        core.plugin_get_secret("plugin-alpha", "k_0", PluginSecretScope::Vault)
            .expect("get fallback secret")
            .as_ref()
            .map(SecretString::expose_str),
        Some(secret_value)
    );
    assert!(
        !directory_contains_text(&workspace, secret_value),
        "fallback secret must stay strictly in RAM with zero disk persistence"
    );

    let logs = core.get_log_snapshot();
    assert!(
        logs.lines
            .iter()
            .any(|entry| entry.event.as_deref() == Some("plugin.secrets.keyring_fallback")),
        "keyring fallback warning event must be logged"
    );
    for entry in &logs.lines {
        assert!(
            !entry.text.contains(secret_value),
            "formatted log text must never contain secret plaintext"
        );
        if let Some(message) = &entry.message {
            assert!(
                !message.contains(secret_value),
                "log message must never contain secret plaintext"
            );
        }
        for field_value in entry.fields.values() {
            assert!(
                !field_value.contains(secret_value),
                "log fields must never contain secret plaintext"
            );
        }
    }

    // Enforce bounded per-plugin RAM fallback ceiling (MAX_SESSION_SECRETS_PER_PLUGIN = 64).
    for index in 1..MAX_SESSION_SECRETS_PER_PLUGIN {
        core.plugin_set_secret(
            "plugin-alpha",
            &format!("k_{index}"),
            "bounded-value",
            PluginSecretScope::Vault,
        )
        .expect("fill bounded fallback table");
    }
    assert!(matches!(
        core.plugin_set_secret(
            "plugin-alpha",
            "k_overflow",
            "overflow-value",
            PluginSecretScope::Vault
        ),
        Err(CoreError::PluginSecretLimitExceeded { max_limit })
            if max_limit == MAX_SESSION_SECRETS_PER_PLUGIN
    ));

    // Wiping credential caches removes RAM fallback entries completely.
    core.wipe_all_credential_caches();
    assert!(!core
        .plugin_has_secret("plugin-alpha", "k_0", PluginSecretScope::Vault)
        .expect("wiped fallback secret must be absent"));

    // Unlock keyring, store a persisted secret, then lock again and delete it to verify pending_delete.
    keyring.set_locked(false);
    let persisted_status = core
        .plugin_set_secret(
            "plugin-alpha",
            "delete_me",
            "persisted-secret-to-delete",
            PluginSecretScope::Vault,
        )
        .expect("store persisted secret");
    assert_eq!(
        persisted_status.backend,
        CredentialStorageBackend::OsKeyring
    );
    assert_eq!(keyring.keys_in_namespace(PLUGIN_SECRET_NAMESPACE).len(), 1);

    keyring.set_locked(true);
    let deleted_while_locked = core
        .plugin_delete_secret("plugin-alpha", "delete_me", PluginSecretScope::Vault)
        .expect("delete while locked must not fail hard");
    assert!(deleted_while_locked);
    assert!(
        !core
            .plugin_has_secret("plugin-alpha", "delete_me", PluginSecretScope::Vault)
            .expect("has after locked delete must be false"),
        "deleted secret must never resurrect while keyring is locked"
    );
    assert_eq!(
        core.plugin_get_secret("plugin-alpha", "delete_me", PluginSecretScope::Vault)
            .expect("get after locked delete must return None"),
        None
    );

    // Once keyring unlocks, explicit delete (or read after cooldown) removes the keyring entry
    // and clears fallback status cleanly without resurrecting the deleted secret.
    keyring.set_locked(false);
    assert!(
        core.plugin_delete_secret("plugin-alpha", "delete_me", PluginSecretScope::Vault)
            .expect("retry delete after unlock"),
        "deferred keyring delete must permanently remove the entry once unlocked"
    );
    assert!(
        keyring
            .keys_in_namespace(PLUGIN_SECRET_NAMESPACE)
            .is_empty(),
        "keyring entry must be erased after unlock retry"
    );
    let recovered_status = core
        .plugin_secret_storage_status("plugin-alpha", PluginSecretScope::Vault)
        .expect("storage status after recovery");
    assert_eq!(
        recovered_status.backend,
        CredentialStorageBackend::OsKeyring
    );
    assert!(!recovered_status.fallback_active);
    assert_eq!(
        core.plugin_get_secret("plugin-alpha", "delete_me", PluginSecretScope::Vault)
            .expect("get after unlock delete must return None"),
        None
    );

    let _ = fs::remove_dir_all(&workspace);
}
