// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Platform OS keyring integration for `stratomicon-app` across Windows (Credential Manager),
//! Linux (Freedesktop Secret Service), and Android (`AndroidKeyStore`), with profile-isolated
//! service naming and explicit zero-disk fallback when disabled or unavailable.

#[cfg(target_os = "android")]
pub(crate) mod android;
#[cfg(not(target_os = "android"))]
pub(crate) mod desktop;

use std::env;
#[cfg(not(target_os = "android"))]
use std::sync::Arc;

use stratomicon_core::{HostSecretStore, HostSecretStoreError, SecretString};
use stratomicon_library::{is_forbidden_control_or_bidi, is_truthy_env_flag, sha256_hex};

/// Environment variable disabling native OS keyring access (forces explicit RAM session fallback
/// for deterministic headless, CI, or automated test runs).
pub const DISABLE_OS_KEYRING_ENV_VAR: &str = "STRATOMICON_DISABLE_OS_KEYRING";

/// Base OS keyring service identifier for installed desktop release and Android builds.
pub const KEYRING_SERVICE_RELEASE: &str = "dev.stratomicon.app";

/// Base OS keyring service identifier for desktop development builds (`cfg!(debug_assertions)`).
pub const KEYRING_SERVICE_DEV: &str = "dev.stratomicon.app.dev";

/// [`HostSecretStore`] stub returned when `STRATOMICON_DISABLE_OS_KEYRING` is explicitly set,
/// routing credential storage cleanly to `OsKeyringCredentialProvider`'s zero-disk RAM fallback.
pub(crate) struct DisabledHostSecretStore;

impl HostSecretStore for DisabledHostSecretStore {
    fn backend_name(&self) -> &'static str {
        "os:disabled_by_env"
    }

    fn delete_secret(
        &self,
        _namespace: &str,
        _account_key: &str,
    ) -> Result<bool, HostSecretStoreError> {
        Err(HostSecretStoreError::Unavailable {
            detail: "OS keyring disabled by STRATOMICON_DISABLE_OS_KEYRING".to_owned(),
        })
    }

    fn get_secret(
        &self,
        _namespace: &str,
        _account_key: &str,
    ) -> Result<Option<SecretString>, HostSecretStoreError> {
        Err(HostSecretStoreError::Unavailable {
            detail: "OS keyring disabled by STRATOMICON_DISABLE_OS_KEYRING".to_owned(),
        })
    }

    fn set_secret(
        &self,
        _namespace: &str,
        _account_key: &str,
        _secret: &SecretString,
    ) -> Result<(), HostSecretStoreError> {
        Err(HostSecretStoreError::Unavailable {
            detail: "OS keyring disabled by STRATOMICON_DISABLE_OS_KEYRING".to_owned(),
        })
    }
}

/// Builds the active desktop [`HostSecretStore`] for the current process profile.
#[cfg(not(target_os = "android"))]
#[must_use]
pub(crate) fn build_desktop_host_secret_store(
    data_dir_override: Option<&str>,
    is_debug_build: bool,
) -> Arc<dyn HostSecretStore> {
    if is_os_keyring_disabled_by_env() {
        return Arc::new(DisabledHostSecretStore);
    }
    let service_name = resolve_keyring_service_name(data_dir_override, is_debug_build, false);
    Arc::new(desktop::DesktopKeyringSecretStore::new(service_name))
}

/// Returns `true` when `STRATOMICON_DISABLE_OS_KEYRING` is set to a truthy value.
#[must_use]
pub(crate) fn is_os_keyring_disabled_by_env() -> bool {
    let raw = env::var(DISABLE_OS_KEYRING_ENV_VAR).ok();
    is_truthy_env_flag(raw.as_deref())
}

/// Derives a deterministic, profile-isolated OS keyring service name so desktop development builds
/// and `STRATOMICON_DATA_DIR` test profiles never collide with production release credentials.
#[must_use]
pub(crate) fn resolve_keyring_service_name(
    data_dir_override: Option<&str>,
    is_debug_build: bool,
    is_android: bool,
) -> String {
    if !is_android {
        if let Some(raw_override) = data_dir_override {
            let trimmed = raw_override.trim();
            if !trimmed.is_empty() && !trimmed.chars().any(is_forbidden_control_or_bidi) {
                let normalized = trimmed.replace('\\', "/");
                let digest = sha256_hex(normalized.as_bytes());
                let short = digest.get(..16).unwrap_or(digest.as_str());
                return format!("{KEYRING_SERVICE_RELEASE}.p-{short}");
            }
        }
        if is_debug_build {
            return KEYRING_SERVICE_DEV.to_owned();
        }
    }
    KEYRING_SERVICE_RELEASE.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_keyring_service_name_isolates_release_dev_and_custom_data_dirs() {
        assert_eq!(
            resolve_keyring_service_name(None, false, false),
            KEYRING_SERVICE_RELEASE
        );
        assert_eq!(
            resolve_keyring_service_name(None, true, false),
            KEYRING_SERVICE_DEV
        );
        assert_eq!(
            resolve_keyring_service_name(Some("/tmp/custom-profile"), true, true),
            KEYRING_SERVICE_RELEASE,
            "Android always uses the app package identifier"
        );

        let profile_a = resolve_keyring_service_name(Some("/tmp/profile-a"), false, false);
        let profile_b = resolve_keyring_service_name(Some("/tmp/profile-b"), false, false);
        assert!(profile_a.starts_with("dev.stratomicon.app.p-"));
        assert_ne!(profile_a, profile_b);
        assert!(
            !profile_a.contains("profile-a"),
            "service name must hash custom data dirs instead of exposing raw paths"
        );

        let win_profile =
            resolve_keyring_service_name(Some("C:\\Users\\Alice\\Data"), false, false);
        let posix_profile = resolve_keyring_service_name(Some("C:/Users/Alice/Data"), false, false);
        assert_eq!(win_profile, posix_profile);
    }

    #[test]
    fn disabled_host_secret_store_reports_unavailable_for_all_operations() {
        let store = DisabledHostSecretStore;
        assert_eq!(store.backend_name(), "os:disabled_by_env");
        let secret = SecretString::new("secret-value").expect("secret");
        assert!(matches!(
            store.get_secret("webdav", "v1:webdav:id:1234567890"),
            Err(HostSecretStoreError::Unavailable { .. })
        ));
        assert!(matches!(
            store.set_secret("webdav", "v1:webdav:id:1234567890", &secret),
            Err(HostSecretStoreError::Unavailable { .. })
        ));
        assert!(matches!(
            store.delete_secret("webdav", "v1:webdav:id:1234567890"),
            Err(HostSecretStoreError::Unavailable { .. })
        ));
    }
}
