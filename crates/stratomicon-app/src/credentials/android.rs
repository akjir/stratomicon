// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Android Tauri v2 plugin bridge docking `stratomicon-core`'s [`HostSecretStore`] onto
//! `platforms/android/CredentialStorePlugin.kt` (`AndroidKeyStore` AES-256-GCM + `noBackupFilesDir`).

#![cfg(target_os = "android")]

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use stratomicon_core::{HostSecretStore, HostSecretStoreError, SecretString};
use tauri::plugin::{Builder as PluginBuilder, PluginHandle, TauriPlugin};
use tauri::{Manager, Wry};

use crate::credentials::{
    is_os_keyring_disabled_by_env, resolve_keyring_service_name, DisabledHostSecretStore,
};
use crate::ipc::AppState;

/// Android Kotlin package name containing `CredentialStorePlugin.kt`.
const ANDROID_CREDENTIAL_PLUGIN_PACKAGE: &str = "dev.stratomicon.app";

/// Android Kotlin class name implementing native `AndroidKeyStore` credential storage.
const ANDROID_CREDENTIAL_PLUGIN_CLASS: &str = "CredentialStorePlugin";

/// JSON payload dispatched to `CredentialStorePlugin.{getSecret,deleteSecret}`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AndroidCredentialLookupRequest {
    account: String,
    namespace: String,
    service: String,
}

/// JSON payload dispatched to `CredentialStorePlugin.setSecret`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AndroidCredentialStoreRequest {
    account: String,
    namespace: String,
    secret: String,
    service: String,
}

/// JSON response returned by `CredentialStorePlugin` commands.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AndroidCredentialResponse {
    #[serde(default)]
    deleted: bool,
    #[serde(default)]
    detail: Option<String>,
    #[serde(default)]
    secret: Option<String>,
    status: String,
}

/// Native Android [`HostSecretStore`] backed by `AndroidKeyStore` via Tauri v2's `PluginHandle`.
struct AndroidKeystoreSecretStore {
    handle: PluginHandle<Wry>,
    service_name: String,
}

impl AndroidKeystoreSecretStore {
    fn new(handle: PluginHandle<Wry>, service_name: String) -> Self {
        Self {
            handle,
            service_name,
        }
    }
}

impl HostSecretStore for AndroidKeystoreSecretStore {
    fn backend_name(&self) -> &'static str {
        "os:android:keystore"
    }

    fn delete_secret(
        &self,
        namespace: &str,
        account_key: &str,
    ) -> Result<bool, HostSecretStoreError> {
        let payload = AndroidCredentialLookupRequest {
            account: account_key.to_owned(),
            namespace: namespace.to_owned(),
            service: self.service_name.clone(),
        };
        let response: AndroidCredentialResponse = self
            .handle
            .run_mobile_plugin("deleteSecret", payload)
            .map_err(|error| HostSecretStoreError::Unavailable {
                detail: error.to_string(),
            })?;
        match response.status.as_str() {
            "ok" => Ok(response.deleted),
            "invalid_input" => Err(HostSecretStoreError::InvalidInput {
                detail: response
                    .detail
                    .unwrap_or_else(|| "Android credential delete rejected key.".to_owned()),
            }),
            _ => Err(HostSecretStoreError::Unavailable {
                detail: response
                    .detail
                    .unwrap_or_else(|| "Android KeyStore delete failed.".to_owned()),
            }),
        }
    }

    fn get_secret(
        &self,
        namespace: &str,
        account_key: &str,
    ) -> Result<Option<SecretString>, HostSecretStoreError> {
        let payload = AndroidCredentialLookupRequest {
            account: account_key.to_owned(),
            namespace: namespace.to_owned(),
            service: self.service_name.clone(),
        };
        let response: AndroidCredentialResponse = self
            .handle
            .run_mobile_plugin("getSecret", payload)
            .map_err(|error| HostSecretStoreError::Unavailable {
                detail: error.to_string(),
            })?;
        match response.status.as_str() {
            "ok" => {
                let raw = response
                    .secret
                    .ok_or_else(|| HostSecretStoreError::Unavailable {
                        detail: "Android KeyStore returned empty payload.".to_owned(),
                    })?;
                let secret = SecretString::from_host_record(raw).ok_or_else(|| {
                    HostSecretStoreError::Unavailable {
                        detail: "Android KeyStore returned invalid secret record.".to_owned(),
                    }
                })?;
                Ok(Some(secret))
            }
            "not_found" => Ok(None),
            "invalid_input" => Err(HostSecretStoreError::InvalidInput {
                detail: response
                    .detail
                    .unwrap_or_else(|| "Android credential lookup rejected key.".to_owned()),
            }),
            _ => Err(HostSecretStoreError::Unavailable {
                detail: response
                    .detail
                    .unwrap_or_else(|| "Android KeyStore read failed.".to_owned()),
            }),
        }
    }

    fn set_secret(
        &self,
        namespace: &str,
        account_key: &str,
        secret: &SecretString,
    ) -> Result<(), HostSecretStoreError> {
        let payload = AndroidCredentialStoreRequest {
            account: account_key.to_owned(),
            namespace: namespace.to_owned(),
            secret: secret.expose_str().to_owned(),
            service: self.service_name.clone(),
        };
        let response: AndroidCredentialResponse = self
            .handle
            .run_mobile_plugin("setSecret", payload)
            .map_err(|error| HostSecretStoreError::Unavailable {
                detail: error.to_string(),
            })?;
        match response.status.as_str() {
            "ok" => Ok(()),
            "invalid_input" => Err(HostSecretStoreError::InvalidInput {
                detail: response
                    .detail
                    .unwrap_or_else(|| "Android KeyStore rejected credential payload.".to_owned()),
            }),
            _ => Err(HostSecretStoreError::Unavailable {
                detail: response
                    .detail
                    .unwrap_or_else(|| "Android KeyStore write failed.".to_owned()),
            }),
        }
    }
}

/// Initializes the Android Tauri credential plugin bridge and installs the `HostSecretStore`
/// into `AppState`.
pub(crate) fn init_android_credential_plugin() -> TauriPlugin<Wry> {
    PluginBuilder::new("stratomicon-credentials")
        .setup(|app, api| {
            let service_name = resolve_keyring_service_name(None, cfg!(debug_assertions), true);
            let store: Arc<dyn HostSecretStore> = if is_os_keyring_disabled_by_env() {
                Arc::new(DisabledHostSecretStore)
            } else {
                let handle = api.register_android_plugin(
                    ANDROID_CREDENTIAL_PLUGIN_PACKAGE,
                    ANDROID_CREDENTIAL_PLUGIN_CLASS,
                )?;
                Arc::new(AndroidKeystoreSecretStore::new(handle, service_name))
            };
            let state = app.state::<AppState>();
            let _ = state.core().set_host_secret_store(store);
            Ok(())
        })
        .build()
}
