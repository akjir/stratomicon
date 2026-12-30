// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Desktop OS keyring implementation of [`HostSecretStore`] backed by Windows Credential Manager
//! (`windows-native-keyring-store`) on Windows and Freedesktop Secret Service
//! (`dbus-secret-service-keyring-store`, pure-Rust transport encryption) on Linux.

#![cfg(not(target_os = "android"))]

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use keyring_core::api::CredentialStoreApi;
use keyring_core::{Entry, Error as KeyringError};
use stratomicon_core::{
    HostSecretStore, HostSecretStoreError, SecretString, MAX_HOST_SECRET_RECORD_BYTES,
};
use stratomicon_library::{is_forbidden_control_or_bidi, sanitize_single_line_label};

/// Bounded connect timeout (in seconds) for Linux session D-Bus Secret Service connections.
#[cfg(target_os = "linux")]
const LINUX_SECRET_SERVICE_CONNECT_TIMEOUT_SECS: &str = "3";

/// Maximum UTF-8 byte length permitted for a keyring namespace or account key component.
const MAX_KEYRING_IDENTIFIER_BYTES: usize = 256;

/// Maximum sanitized diagnostic error message length emitted by the desktop keyring adapter.
const MAX_KEYRING_ERROR_DETAIL_BYTES: usize = 160;

/// Win32 `CRED_MAX_CREDENTIAL_BLOB_SIZE` (`2,560` bytes for UTF-16LE encoded passwords).
#[cfg(target_os = "windows")]
const WINDOWS_MAX_CREDENTIAL_BLOB_BYTES: usize = 2_560;

/// Lazy, serialized desktop [`HostSecretStore`] delegating to the native OS credential manager.
///
/// Initialization is deferred until the first credential read, write, or delete so vaults without
/// configured credentials never touch D-Bus or trigger OS keyring unlock dialogs on startup.
pub(crate) struct DesktopKeyringSecretStore {
    service_name: String,
    store: Mutex<Option<Arc<dyn CredentialStoreApi + Send + Sync>>>,
    #[cfg(test)]
    use_platform_modifiers: bool,
}

impl DesktopKeyringSecretStore {
    /// Creates a lazily initialized desktop keyring store scoped to `service_name`.
    #[must_use]
    pub(crate) const fn new(service_name: String) -> Self {
        Self {
            service_name,
            store: Mutex::new(None),
            #[cfg(test)]
            use_platform_modifiers: true,
        }
    }

    /// Creates a store backed by an injected `keyring_core` store for deterministic unit tests.
    #[cfg(test)]
    pub(crate) fn with_store_for_test(
        service_name: String,
        store: Arc<dyn CredentialStoreApi + Send + Sync>,
    ) -> Self {
        Self {
            service_name,
            store: Mutex::new(Some(store)),
            use_platform_modifiers: false,
        }
    }

    /// Builds a platform-scoped `keyring_core::Entry` while holding the serialized store guard.
    fn build_entry(
        &self,
        store: &Arc<dyn CredentialStoreApi + Send + Sync>,
        namespace: &str,
        account_key: &str,
    ) -> Result<Entry, HostSecretStoreError> {
        validate_keyring_namespace(namespace)?;
        validate_keyring_identifier("account_key", account_key)?;
        let scoped_account = format!("{namespace}/{account_key}");

        #[cfg(test)]
        if !self.use_platform_modifiers {
            return store
                .build(&self.service_name, &scoped_account, None)
                .map_err(map_keyring_error);
        }

        #[cfg(target_os = "windows")]
        {
            let target_name = format!("{}:{scoped_account}", self.service_name);
            let mut modifiers = HashMap::with_capacity(2);
            modifiers.insert("target", target_name.as_str());
            modifiers.insert("persistence", "local");
            store
                .build(&self.service_name, &scoped_account, Some(&modifiers))
                .map_err(map_keyring_error)
        }

        #[cfg(target_os = "linux")]
        {
            let label = format!("Stratomicon ({namespace})");
            let mut modifiers = HashMap::with_capacity(1);
            modifiers.insert("label", label.as_str());
            store
                .build(&self.service_name, &scoped_account, Some(&modifiers))
                .map_err(map_keyring_error)
        }

        #[cfg(not(any(target_os = "linux", target_os = "windows")))]
        {
            store
                .build(&self.service_name, &scoped_account, None)
                .map_err(map_keyring_error)
        }
    }

    /// Lazily constructs or returns the cached OS credential store behind `self.store`.
    fn with_locked_store<T>(
        &self,
        operation: impl FnOnce(
            &Arc<dyn CredentialStoreApi + Send + Sync>,
        ) -> Result<T, HostSecretStoreError>,
    ) -> Result<T, HostSecretStoreError> {
        let mut guard = self
            .store
            .lock()
            .map_err(|_| HostSecretStoreError::Unavailable {
                detail: "Desktop keyring lock is unavailable.".to_owned(),
            })?;
        if guard.is_none() {
            let initialized = create_native_desktop_store()?;
            *guard = Some(initialized);
        }
        let Some(store) = guard.as_ref() else {
            return Err(HostSecretStoreError::Unavailable {
                detail: "Desktop keyring store is not initialized.".to_owned(),
            });
        };
        operation(store)
    }
}

impl HostSecretStore for DesktopKeyringSecretStore {
    fn backend_name(&self) -> &'static str {
        #[cfg(target_os = "windows")]
        {
            "os:windows:credential_manager"
        }
        #[cfg(target_os = "linux")]
        {
            "os:linux:secret_service"
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows")))]
        {
            "os:desktop:unsupported"
        }
    }

    fn delete_secret(
        &self,
        namespace: &str,
        account_key: &str,
    ) -> Result<bool, HostSecretStoreError> {
        self.with_locked_store(|store| {
            let entry = self.build_entry(store, namespace, account_key)?;
            match entry.delete_credential() {
                Ok(()) => Ok(true),
                Err(KeyringError::NoEntry) => Ok(false),
                Err(error) => Err(map_keyring_error(error)),
            }
        })
    }

    fn get_secret(
        &self,
        namespace: &str,
        account_key: &str,
    ) -> Result<Option<SecretString>, HostSecretStoreError> {
        self.with_locked_store(|store| {
            let entry = self.build_entry(store, namespace, account_key)?;
            match entry.get_password() {
                Ok(raw_password) => {
                    let parsed = SecretString::from_host_record(raw_password).ok_or_else(|| {
                        HostSecretStoreError::Unavailable {
                            detail: "OS keyring returned an empty or oversized credential record."
                                .to_owned(),
                        }
                    })?;
                    Ok(Some(parsed))
                }
                Err(KeyringError::NoEntry) => Ok(None),
                Err(error) => Err(map_keyring_error(error)),
            }
        })
    }

    fn set_secret(
        &self,
        namespace: &str,
        account_key: &str,
        secret: &SecretString,
    ) -> Result<(), HostSecretStoreError> {
        let raw = secret.expose_str();
        if raw.is_empty() || raw.len() > MAX_HOST_SECRET_RECORD_BYTES {
            return Err(HostSecretStoreError::InvalidInput {
                detail: "Secret record is empty or exceeds maximum keyring bounds.".to_owned(),
            });
        }
        #[cfg(target_os = "windows")]
        {
            let utf16_bytes = raw.encode_utf16().count().saturating_mul(2);
            if utf16_bytes > WINDOWS_MAX_CREDENTIAL_BLOB_BYTES {
                return Err(HostSecretStoreError::InvalidInput {
                    detail: format!(
                        "Windows Credential Manager {WINDOWS_MAX_CREDENTIAL_BLOB_BYTES}-byte limit"
                    ),
                });
            }
        }
        self.with_locked_store(|store| {
            let entry = self.build_entry(store, namespace, account_key)?;
            entry.set_password(raw).map_err(map_keyring_error)
        })
    }
}

/// Initializes the platform-native `keyring_core` credential store.
fn create_native_desktop_store(
) -> Result<Arc<dyn CredentialStoreApi + Send + Sync>, HostSecretStoreError> {
    #[cfg(target_os = "windows")]
    {
        windows_native_keyring_store::Store::new()
            .map(|store| store as Arc<dyn CredentialStoreApi + Send + Sync>)
            .map_err(map_keyring_error)
    }

    #[cfg(target_os = "linux")]
    {
        let mut config = HashMap::with_capacity(1);
        config.insert("connect-timeout", LINUX_SECRET_SERVICE_CONNECT_TIMEOUT_SECS);
        dbus_secret_service_keyring_store::Store::new_with_configuration(&config)
            .map(|store| store as Arc<dyn CredentialStoreApi + Send + Sync>)
            .map_err(map_keyring_error)
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        Err(HostSecretStoreError::Unavailable {
            detail: "OS keyring is not supported on this platform.".to_owned(),
        })
    }
}

/// Maps `keyring_core::Error` into sanitized [`HostSecretStoreError`] without leaking secrets.
fn map_keyring_error(error: KeyringError) -> HostSecretStoreError {
    match error {
        KeyringError::NoEntry => HostSecretStoreError::NotFound,
        KeyringError::TooLong(attribute, limit) => HostSecretStoreError::InvalidInput {
            detail: sanitize_single_line_label(
                &format!("OS keyring limit exceeded for {attribute} ({limit} bytes)"),
                MAX_KEYRING_ERROR_DETAIL_BYTES,
            ),
        },
        KeyringError::Invalid(attribute, reason) => HostSecretStoreError::InvalidInput {
            detail: sanitize_single_line_label(
                &format!("invalid {attribute}: {reason}"),
                MAX_KEYRING_ERROR_DETAIL_BYTES,
            ),
        },
        KeyringError::BadEncoding(_) => HostSecretStoreError::Unavailable {
            detail: "OS keyring entry is not valid UTF-8.".to_owned(),
        },
        KeyringError::BadDataFormat(_, _) => HostSecretStoreError::Unavailable {
            detail: "OS keyring entry has malformed format.".to_owned(),
        },
        KeyringError::NoStorageAccess(inner) => HostSecretStoreError::Unavailable {
            detail: sanitize_single_line_label(
                &format!("storage access denied or locked ({inner})"),
                MAX_KEYRING_ERROR_DETAIL_BYTES,
            ),
        },
        KeyringError::PlatformFailure(inner) => HostSecretStoreError::Unavailable {
            detail: sanitize_single_line_label(&inner.to_string(), MAX_KEYRING_ERROR_DETAIL_BYTES),
        },
        other => HostSecretStoreError::Unavailable {
            detail: sanitize_single_line_label(&other.to_string(), MAX_KEYRING_ERROR_DETAIL_BYTES),
        },
    }
}

/// Validates a keyring account key component against length and control characters.
fn validate_keyring_identifier(label: &str, value: &str) -> Result<(), HostSecretStoreError> {
    if value.is_empty()
        || value.len() > MAX_KEYRING_IDENTIFIER_BYTES
        || value.chars().any(is_forbidden_control_or_bidi)
    {
        return Err(HostSecretStoreError::InvalidInput {
            detail: format!("Invalid keyring {label}."),
        });
    }
    Ok(())
}

/// Validates a keyring namespace against length, control characters, and delimiter injection.
fn validate_keyring_namespace(namespace: &str) -> Result<(), HostSecretStoreError> {
    validate_keyring_identifier("namespace", namespace)?;
    if namespace.contains('/') || namespace.contains(':') {
        return Err(HostSecretStoreError::InvalidInput {
            detail: "Invalid keyring namespace delimiter.".to_owned(),
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use keyring_core::mock::Store as MockKeyringStore;

    use super::*;

    #[test]
    fn desktop_keyring_store_round_trips_and_validates_identifiers_over_mock_backend() {
        let mock_store = MockKeyringStore::new().expect("create mock keyring store");
        let store = DesktopKeyringSecretStore::with_store_for_test(
            "dev.stratomicon.app.test".to_owned(),
            mock_store,
        );

        let key = "v1:webdav:id:8pQr2mK4nV";
        assert_eq!(
            store.get_secret("webdav", key).expect("absent lookup"),
            None
        );

        let secret = SecretString::from_host_record("{\"v\":1,\"t\":\"bearer\",\"k\":\"tok123\"}")
            .expect("valid host record");
        store
            .set_secret("webdav", key, &secret)
            .expect("store secret");
        assert_eq!(
            store.get_secret("webdav", key).expect("read back"),
            Some(secret)
        );
        assert!(store.delete_secret("webdav", key).expect("delete existing"));
        assert!(!store.delete_secret("webdav", key).expect("delete absent"));
        assert_eq!(
            store.get_secret("webdav", key).expect("gone after delete"),
            None
        );

        assert!(matches!(
            store.get_secret("", key),
            Err(HostSecretStoreError::InvalidInput { .. })
        ));
        assert!(matches!(
            store.get_secret("bad/ns", key),
            Err(HostSecretStoreError::InvalidInput { .. })
        ));
        assert!(matches!(
            store.get_secret("webdav", "bad\nkey"),
            Err(HostSecretStoreError::InvalidInput { .. })
        ));

        // Disjoint namespaces with identical account_key must remain strictly isolated.
        let secret_a = SecretString::new("alpha-secret").expect("secret a");
        let secret_b = SecretString::new("beta-secret").expect("secret b");
        store
            .set_secret("webdav", "shared-key", &secret_a)
            .expect("store webdav");
        store
            .set_secret("plugin", "shared-key", &secret_b)
            .expect("store plugin");
        assert_eq!(
            store
                .get_secret("webdav", "shared-key")
                .expect("read webdav"),
            Some(secret_a)
        );
        assert_eq!(
            store
                .get_secret("plugin", "shared-key")
                .expect("read plugin"),
            Some(secret_b)
        );
    }

    #[test]
    fn map_keyring_error_classifies_size_limit_and_sanitizes_control_chars() {
        let too_long = map_keyring_error(KeyringError::TooLong("password".to_owned(), 2560));
        assert!(matches!(
            too_long,
            HostSecretStoreError::InvalidInput { ref detail } if detail.contains("2560")
        ));

        let bad_enc = map_keyring_error(KeyringError::BadEncoding(b"secret-bytes".to_vec()));
        assert!(
            matches!(bad_enc, HostSecretStoreError::Unavailable { ref detail } if !detail.contains("secret-bytes")),
            "BadEncoding error must never expose raw secret bytes"
        );
    }
}
