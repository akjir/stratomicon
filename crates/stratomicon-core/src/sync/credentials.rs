// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Secure credential containers and pluggable [`SyncCredentialProvider`] implementations for
//! `WebDAV` synchronization.
//!
//! Secrets are held in redacted memory wrappers ([`SecretString`]) cleared on drop and are never
//! written into `.nom` vault files, `config.nom`, `LogStore`, or serialized wire DTOs.

use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fmt::{Debug, Formatter, Result as FmtResult};
use std::sync::RwLock;

use stratomicon_library::{constant_time_eq_bytes, encode_base64, is_forbidden_control_or_bidi};

use crate::sync::error::SyncError;
use crate::sync::webdav_config::MAX_WEBDAV_USERNAME_BYTES;

/// Environment variable providing an optional `WebDAV` HTTP Bearer token for headless operation.
pub const ENV_WEBDAV_BEARER_TOKEN: &str = "STRATOMICON_WEBDAV_BEARER_TOKEN";

/// Environment variable providing an optional `WebDAV` HTTP Basic password for headless operation.
pub const ENV_WEBDAV_PASSWORD: &str = "STRATOMICON_WEBDAV_PASSWORD";

/// Environment variable providing an optional fallback `WebDAV` username for headless operation.
pub const ENV_WEBDAV_USERNAME: &str = "STRATOMICON_WEBDAV_USERNAME";

/// Maximum permitted UTF-8 byte length for a `WebDAV` password or bearer token (`4 KiB`).
pub const MAX_WEBDAV_SECRET_BYTES: usize = 4_096;

/// Maximum permitted UTF-8 byte length for an encoded RFC 9110 `Authorization` header value,
/// sized to hold `Basic <base64(max_username:max_secret)>` and `Bearer <max_secret>`.
const MAX_WEBDAV_AUTH_HEADER_BYTES: usize =
    6 + (MAX_WEBDAV_USERNAME_BYTES + 1 + MAX_WEBDAV_SECRET_BYTES).div_ceil(3) * 4;

/// Heap-owned secret string whose [`Debug`] output is always redacted and whose bytes are zeroed on drop.
#[derive(Clone)]
pub struct SecretString {
    bytes: Vec<u8>,
}

impl SecretString {
    /// Creates a new [`SecretString`] from `raw`, returning `None` when empty or exceeding
    /// [`MAX_WEBDAV_SECRET_BYTES`] or containing forbidden NUL/CR/LF bytes.
    #[must_use]
    pub fn new(raw: impl Into<String>) -> Option<Self> {
        Self::new_with_limit(raw, MAX_WEBDAV_SECRET_BYTES)
    }

    /// Borrows the secret UTF-8 contents strictly at the transport authorization boundary.
    #[must_use]
    pub fn expose_str(&self) -> &str {
        std::str::from_utf8(&self.bytes).unwrap_or_default()
    }

    /// Returns `true` when this secret holds zero bytes.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }

    /// Creates a [`SecretString`] bounded by an explicit `max_bytes` ceiling.
    #[must_use]
    fn new_with_limit(raw: impl Into<String>, max_bytes: usize) -> Option<Self> {
        let value = raw.into();
        let bytes = value.into_bytes();
        if bytes.is_empty()
            || bytes.len() > max_bytes
            || bytes.iter().any(|&byte| matches!(byte, 0 | b'\r' | b'\n'))
        {
            return None;
        }
        Some(Self { bytes })
    }
}

impl Debug for SecretString {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str("[REDACTED]")
    }
}

impl Drop for SecretString {
    fn drop(&mut self) {
        self.bytes.fill(0);
    }
}

impl Eq for SecretString {}

impl PartialEq for SecretString {
    fn eq(&self, other: &Self) -> bool {
        constant_time_eq_bytes(&self.bytes, &other.bytes)
    }
}

/// Authentication material supplied to [`crate::WebDavRemote`] requests.
#[derive(Clone, Default, Eq, PartialEq)]
pub enum WebDavAuth {
    /// HTTP Basic authentication (`Authorization: Basic <base64(username:password)>`).
    Basic {
        /// Secret password or app-specific password.
        password: SecretString,
        /// Non-secret account username.
        username: String,
    },
    /// HTTP Bearer token authentication (`Authorization: Bearer <token>`).
    Bearer {
        /// Secret bearer access token.
        token: SecretString,
    },
    /// Unauthenticated requests (for example local test fixtures without auth).
    #[default]
    None,
}

impl WebDavAuth {
    /// Builds the RFC 9110 `Authorization` header value wrapped in [`SecretString`], or `None`.
    #[must_use]
    pub fn authorization_header_value(&self) -> Option<SecretString> {
        match self {
            Self::Basic { password, username } => {
                if password.is_empty()
                    || username.len() > MAX_WEBDAV_USERNAME_BYTES
                    || username.contains(':')
                    || username.chars().any(is_forbidden_control_or_bidi)
                {
                    return None;
                }
                let mut combined = String::with_capacity(
                    username
                        .len()
                        .saturating_add(password.bytes.len())
                        .saturating_add(1),
                );
                combined.push_str(username);
                combined.push(':');
                combined.push_str(password.expose_str());
                let encoded = encode_base64(combined.as_bytes());
                // Wipe temporary concatenated credential buffer immediately.
                let mut combined_bytes = combined.into_bytes();
                combined_bytes.fill(0);
                let mut header = String::with_capacity(6_usize.saturating_add(encoded.len()));
                header.push_str("Basic ");
                header.push_str(&encoded);
                let mut encoded_bytes = encoded.into_bytes();
                encoded_bytes.fill(0);
                SecretString::new_with_limit(header, MAX_WEBDAV_AUTH_HEADER_BYTES)
            }
            Self::Bearer { token } => {
                let raw = token.expose_str();
                if !is_valid_bearer_token(raw) {
                    return None;
                }
                SecretString::new_with_limit(format!("Bearer {raw}"), MAX_WEBDAV_AUTH_HEADER_BYTES)
            }
            Self::None => None,
        }
    }

    /// Returns `true` when non-empty authentication material is present.
    #[must_use]
    pub const fn is_configured(&self) -> bool {
        !matches!(self, Self::None)
    }

    /// Collects secret substrings (raw password/token and encoded `Basic` payload) to register
    /// with `LogStore` and error redactors.
    #[must_use]
    pub fn redaction_tokens(&self) -> Vec<String> {
        match self {
            Self::Basic { password, username } => {
                let mut tokens = Vec::with_capacity(2);
                let raw_password = password.expose_str();
                if !raw_password.is_empty() {
                    tokens.push(raw_password.to_owned());
                }
                let mut combined = String::with_capacity(
                    username
                        .len()
                        .saturating_add(raw_password.len())
                        .saturating_add(1),
                );
                combined.push_str(username);
                combined.push(':');
                combined.push_str(raw_password);
                let encoded = encode_base64(combined.as_bytes());
                let mut combined_bytes = combined.into_bytes();
                combined_bytes.fill(0);
                if !encoded.is_empty() {
                    tokens.push(encoded);
                }
                tokens
            }
            Self::Bearer { token } => {
                let raw = token.expose_str();
                if raw.is_empty() {
                    Vec::new()
                } else {
                    vec![raw.to_owned()]
                }
            }
            Self::None => Vec::new(),
        }
    }
}

impl Debug for WebDavAuth {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::Basic { username, .. } => formatter
                .debug_struct("WebDavAuth::Basic")
                .field("username", username)
                .field("password", &"[REDACTED]")
                .finish(),
            Self::Bearer { .. } => formatter
                .debug_struct("WebDavAuth::Bearer")
                .field("token", &"[REDACTED]")
                .finish(),
            Self::None => formatter.write_str("WebDavAuth::None"),
        }
    }
}

/// Pluggable credential storage contract isolating `WebDAV` secrets from `.nom` vault files.
///
/// Hosts may inject an OS keyring or Android Keystore implementation via
/// [`crate::CoreApi::set_sync_credential_provider`]. By default, `stratomicon-core` uses
/// [`DefaultSyncCredentialProvider`] (in-memory session map with optional environment fallback).
pub trait SyncCredentialProvider: Send + Sync {
    /// Removes stored credentials for `vault_key`, returning `true` if an entry existed.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] if the backing credential store cannot be updated.
    fn clear(&self, vault_key: &str) -> Result<bool, SyncError>;

    /// Returns `true` when credentials can be resolved for `vault_key` without exposing secrets.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] if the backing credential store cannot be queried.
    fn has_credentials(&self, vault_key: &str) -> Result<bool, SyncError>;

    /// Resolves authentication credentials for `vault_key`, optionally pairing with `username`.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] if the backing credential store cannot be read.
    fn resolve(
        &self,
        vault_key: &str,
        configured_username: Option<&str>,
    ) -> Result<Option<WebDavAuth>, SyncError>;

    /// Stores `auth` under `vault_key` inside the backing credential store.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] if storing credentials fails.
    fn store(&self, vault_key: &str, auth: WebDavAuth) -> Result<(), SyncError>;
}

/// Process-local in-memory credential store keeping secrets strictly in RAM (never persisted to disk).
#[derive(Default)]
pub struct InMemoryCredentialStore {
    entries: RwLock<BTreeMap<String, WebDavAuth>>,
}

impl InMemoryCredentialStore {
    /// Creates an empty in-memory credential store.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            entries: RwLock::new(BTreeMap::new()),
        }
    }
}

impl Debug for InMemoryCredentialStore {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        let count = self.entries.read().map_or(0, |guard| guard.len());
        formatter
            .debug_struct("InMemoryCredentialStore")
            .field("entry_count", &count)
            .finish()
    }
}

impl SyncCredentialProvider for InMemoryCredentialStore {
    fn clear(&self, vault_key: &str) -> Result<bool, SyncError> {
        let mut guard = self
            .entries
            .write()
            .map_err(|_| SyncError::InvalidStoreData {
                detail: "Credential store lock is unavailable.".to_owned(),
            })?;
        Ok(guard.remove(vault_key).is_some())
    }

    fn has_credentials(&self, vault_key: &str) -> Result<bool, SyncError> {
        let guard = self
            .entries
            .read()
            .map_err(|_| SyncError::InvalidStoreData {
                detail: "Credential store lock is unavailable.".to_owned(),
            })?;
        Ok(guard.get(vault_key).is_some_and(WebDavAuth::is_configured))
    }

    fn resolve(
        &self,
        vault_key: &str,
        configured_username: Option<&str>,
    ) -> Result<Option<WebDavAuth>, SyncError> {
        let guard = self
            .entries
            .read()
            .map_err(|_| SyncError::InvalidStoreData {
                detail: "Credential store lock is unavailable.".to_owned(),
            })?;
        let Some(stored) = guard.get(vault_key).cloned() else {
            return Ok(None);
        };
        let resolved = match stored {
            WebDavAuth::Basic { password, username } => {
                let effective_username = configured_username
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
                    .map_or(username, ToOwned::to_owned);
                WebDavAuth::Basic {
                    password,
                    username: effective_username,
                }
            }
            other => other,
        };
        Ok(Some(resolved))
    }

    fn store(&self, vault_key: &str, auth: WebDavAuth) -> Result<(), SyncError> {
        let mut guard = self
            .entries
            .write()
            .map_err(|_| SyncError::InvalidStoreData {
                detail: "Credential store lock is unavailable.".to_owned(),
            })?;
        if auth.is_configured() {
            guard.insert(vault_key.to_owned(), auth);
        } else {
            guard.remove(vault_key);
        }
        Ok(())
    }
}

/// Default credential provider combining an [`InMemoryCredentialStore`] with optional
/// process-environment fallback (`STRATOMICON_WEBDAV_BEARER_TOKEN` / `STRATOMICON_WEBDAV_PASSWORD`).
///
/// Clearing credentials for a `vault_key` suppresses environment-variable fallback strictly for
/// that vault until explicit credentials are stored again via [`SyncCredentialProvider::store`],
/// preventing env secrets from leaking across origin changes or explicit credential clears.
#[derive(Default)]
pub struct DefaultSyncCredentialProvider {
    #[cfg(test)]
    env_override: Option<WebDavAuth>,
    memory: InMemoryCredentialStore,
    suppressed_env_vaults: RwLock<BTreeSet<String>>,
}

impl DefaultSyncCredentialProvider {
    /// Creates a new default credential provider.
    #[must_use]
    pub const fn new() -> Self {
        Self {
            #[cfg(test)]
            env_override: None,
            memory: InMemoryCredentialStore::new(),
            suppressed_env_vaults: RwLock::new(BTreeSet::new()),
        }
    }

    /// Creates a provider with deterministic simulated process-environment credentials for unit tests
    /// without mutating process-global environment variables.
    #[cfg(test)]
    #[must_use]
    pub(crate) const fn with_env_override_for_test(auth: WebDavAuth) -> Self {
        Self {
            env_override: Some(auth),
            memory: InMemoryCredentialStore::new(),
            suppressed_env_vaults: RwLock::new(BTreeSet::new()),
        }
    }

    /// Returns `true` when environment credential fallback has been explicitly suppressed for `vault_key`.
    fn is_env_suppressed(&self, vault_key: &str) -> Result<bool, SyncError> {
        let guard = self
            .suppressed_env_vaults
            .read()
            .map_err(|_| SyncError::InvalidStoreData {
                detail: "Credential store lock is unavailable.".to_owned(),
            })?;
        Ok(guard.contains(vault_key))
    }

    /// Resolves process-environment fallback credentials (or deterministic test override under `#[cfg(test)]`).
    #[cfg(test)]
    fn resolve_env_fallback(&self, configured_username: Option<&str>) -> Option<WebDavAuth> {
        if let Some(override_auth) = &self.env_override {
            return match override_auth.clone() {
                WebDavAuth::Basic { password, username } => {
                    let effective_username = configured_username
                        .map(str::trim)
                        .filter(|name| !name.is_empty())
                        .map_or(username, ToOwned::to_owned);
                    Some(WebDavAuth::Basic {
                        password,
                        username: effective_username,
                    })
                }
                WebDavAuth::Bearer { token } => Some(WebDavAuth::Bearer { token }),
                WebDavAuth::None => None,
            };
        }
        resolve_env_webdav_auth(configured_username)
    }

    /// Resolves optional `WebDAV` credentials from process environment variables.
    #[cfg(not(test))]
    fn resolve_env_fallback(&self, configured_username: Option<&str>) -> Option<WebDavAuth> {
        let _ = &self.memory;
        resolve_env_webdav_auth(configured_username)
    }
}

impl Debug for DefaultSyncCredentialProvider {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        let suppressed_count = self
            .suppressed_env_vaults
            .read()
            .map_or(0, |guard| guard.len());
        formatter
            .debug_struct("DefaultSyncCredentialProvider")
            .field("memory", &self.memory)
            .field("suppressed_env_vault_count", &suppressed_count)
            .finish_non_exhaustive()
    }
}

impl SyncCredentialProvider for DefaultSyncCredentialProvider {
    fn clear(&self, vault_key: &str) -> Result<bool, SyncError> {
        let cleared_memory = self.memory.clear(vault_key)?;
        let newly_suppressed = {
            let mut guard =
                self.suppressed_env_vaults
                    .write()
                    .map_err(|_| SyncError::InvalidStoreData {
                        detail: "Credential store lock is unavailable.".to_owned(),
                    })?;
            guard.insert(vault_key.to_owned())
        };
        let cleared_env = newly_suppressed && self.resolve_env_fallback(None).is_some();
        Ok(cleared_memory || cleared_env)
    }

    fn has_credentials(&self, vault_key: &str) -> Result<bool, SyncError> {
        if self.memory.has_credentials(vault_key)? {
            return Ok(true);
        }
        if self.is_env_suppressed(vault_key)? {
            return Ok(false);
        }
        Ok(self.resolve_env_fallback(None).is_some())
    }

    fn resolve(
        &self,
        vault_key: &str,
        configured_username: Option<&str>,
    ) -> Result<Option<WebDavAuth>, SyncError> {
        if let Some(stored) = self.memory.resolve(vault_key, configured_username)? {
            if stored.is_configured() {
                return Ok(Some(stored));
            }
        }
        if self.is_env_suppressed(vault_key)? {
            return Ok(None);
        }
        Ok(self.resolve_env_fallback(configured_username))
    }

    fn store(&self, vault_key: &str, auth: WebDavAuth) -> Result<(), SyncError> {
        let configured = auth.is_configured();
        self.memory.store(vault_key, auth)?;
        let mut guard =
            self.suppressed_env_vaults
                .write()
                .map_err(|_| SyncError::InvalidStoreData {
                    detail: "Credential store lock is unavailable.".to_owned(),
                })?;
        if configured {
            guard.remove(vault_key);
        } else {
            guard.insert(vault_key.to_owned());
        }
        Ok(())
    }
}

/// Returns `true` when `raw` is a bounded visible-ASCII RFC 6750 / 9110 Bearer token
/// without whitespace, control bytes, `BiDi` overrides, or non-ASCII characters.
#[must_use]
fn is_valid_bearer_token(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= MAX_WEBDAV_SECRET_BYTES
        && raw.bytes().all(|byte| byte.is_ascii_graphic())
}

/// Resolves optional `WebDAV` credentials from explicit environment variables.
#[must_use]
fn resolve_env_webdav_auth(configured_username: Option<&str>) -> Option<WebDavAuth> {
    if let Ok(raw_token) = env::var(ENV_WEBDAV_BEARER_TOKEN) {
        if is_valid_bearer_token(&raw_token) {
            if let Some(token) = SecretString::new(raw_token) {
                return Some(WebDavAuth::Bearer { token });
            }
        }
    }
    if let Ok(raw_password) = env::var(ENV_WEBDAV_PASSWORD) {
        if let Some(password) = SecretString::new(raw_password) {
            let username = configured_username
                .map(str::trim)
                .filter(|name| !name.is_empty())
                .map(ToOwned::to_owned)
                .or_else(|| {
                    env::var(ENV_WEBDAV_USERNAME)
                        .ok()
                        .map(|val| val.trim().to_owned())
                        .filter(|val| !val.is_empty())
                })
                .unwrap_or_default();
            return Some(WebDavAuth::Basic { password, username });
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_string_redacts_debug_and_rejects_empty_or_control_bytes() {
        assert!(SecretString::new("").is_none());
        assert!(SecretString::new("line\nbreak").is_none());
        assert!(SecretString::new("has\rreturn").is_none());
        assert!(SecretString::new("has\0null").is_none());
        assert!(SecretString::new("a".repeat(MAX_WEBDAV_SECRET_BYTES + 1)).is_none());

        let secret = SecretString::new("hunter2-secret").expect("valid secret");
        assert_eq!(format!("{secret:?}"), "[REDACTED]");
        assert_eq!(secret.expose_str(), "hunter2-secret");
        assert!(!secret.is_empty());
    }

    #[test]
    fn webdav_auth_builds_basic_and_bearer_headers_and_redacts_debug() {
        let basic = WebDavAuth::Basic {
            password: SecretString::new("s3cr3t!").expect("secret"),
            username: "alice".to_owned(),
        };
        assert_eq!(
            basic
                .authorization_header_value()
                .expect("basic header")
                .expose_str(),
            "Basic YWxpY2U6czNjcjN0IQ=="
        );
        let debug_basic = format!("{basic:?}");
        assert!(debug_basic.contains("alice"));
        assert!(debug_basic.contains("[REDACTED]"));
        assert!(!debug_basic.contains("s3cr3t!"));
        let tokens = basic.redaction_tokens();
        assert!(tokens.contains(&"s3cr3t!".to_owned()));
        assert!(tokens.contains(&"YWxpY2U6czNjcjN0IQ==".to_owned()));

        let bearer = WebDavAuth::Bearer {
            token: SecretString::new("tok_999999").expect("token"),
        };
        assert_eq!(
            bearer
                .authorization_header_value()
                .expect("bearer header")
                .expose_str(),
            "Bearer tok_999999"
        );
        assert!(!format!("{bearer:?}").contains("tok_999999"));
        assert!(WebDavAuth::None.authorization_header_value().is_none());
    }

    #[test]
    fn in_memory_credential_store_stores_resolves_and_clears_per_vault() {
        let store = InMemoryCredentialStore::new();
        assert!(!store.has_credentials("vaultA").expect("check empty"));
        store
            .store(
                "vaultA",
                WebDavAuth::Basic {
                    password: SecretString::new("pw123").expect("pw"),
                    username: "bob".to_owned(),
                },
            )
            .expect("store credentials");
        assert!(store.has_credentials("vaultA").expect("check present"));
        assert!(!store.has_credentials("vaultB").expect("other vault empty"));

        let resolved = store
            .resolve("vaultA", Some("override-user"))
            .expect("resolve")
            .expect("auth present");
        assert_eq!(
            resolved,
            WebDavAuth::Basic {
                password: SecretString::new("pw123").expect("secret"),
                username: "override-user".to_owned(),
            }
        );

        assert!(store.clear("vaultA").expect("clear existing"));
        assert!(!store.clear("vaultA").expect("clear already absent"));
        assert!(!store.has_credentials("vaultA").expect("empty after clear"));
    }

    #[test]
    fn authorization_header_value_does_not_drop_valid_max_length_credentials() {
        let token =
            SecretString::new("t".repeat(MAX_WEBDAV_SECRET_BYTES)).expect("valid 4096-byte token");
        let bearer = WebDavAuth::Bearer { token };
        let bearer_header = bearer
            .authorization_header_value()
            .expect("valid max-length Bearer token must produce Authorization header");
        assert!(bearer_header.expose_str().starts_with("Bearer "));
        assert_eq!(
            bearer_header.expose_str().len(),
            7 + MAX_WEBDAV_SECRET_BYTES
        );

        let password =
            SecretString::new("p".repeat(MAX_WEBDAV_SECRET_BYTES)).expect("valid 4096-byte pw");
        let basic = WebDavAuth::Basic {
            password,
            username: "a".repeat(crate::sync::webdav_config::MAX_WEBDAV_USERNAME_BYTES),
        };
        let basic_header = basic
            .authorization_header_value()
            .expect("valid max-length Basic credentials must produce Authorization header");
        assert!(basic_header.expose_str().starts_with("Basic "));

        let oversized_user = WebDavAuth::Basic {
            password: SecretString::new("secret").expect("valid secret"),
            username: "u".repeat(MAX_WEBDAV_USERNAME_BYTES + 1),
        };
        assert!(oversized_user.authorization_header_value().is_none());

        let colon_user = WebDavAuth::Basic {
            password: SecretString::new("secret").expect("valid secret"),
            username: "alice:bob".to_owned(),
        };
        assert!(colon_user.authorization_header_value().is_none());
    }

    #[test]
    fn bearer_authorization_header_rejects_control_whitespace_bidi_and_non_ascii() {
        for bad_token in [
            "tok\x1ben",
            "tok\x7fen",
            "tok\x01en",
            "   ",
            "tok en",
            "tok\ten",
            "tok\u{202E}en",
            "töken",
        ] {
            if let Some(token) = SecretString::new(bad_token) {
                let auth = WebDavAuth::Bearer { token };
                assert!(
                    auth.authorization_header_value().is_none(),
                    "invalid Bearer token {bad_token:?} must return None"
                );
            }
        }
    }

    #[test]
    fn default_credential_provider_clear_suppresses_env_fallback_per_vault_until_store() {
        let env_token = SecretString::new("env-bearer-secret").expect("valid token");
        let provider =
            DefaultSyncCredentialProvider::with_env_override_for_test(WebDavAuth::Bearer {
                token: env_token.clone(),
            });

        assert!(provider.has_credentials("vault-a").expect("env active a"));
        assert!(provider.has_credentials("vault-b").expect("env active b"));
        assert_eq!(
            provider.resolve("vault-a", None).expect("resolve a"),
            Some(WebDavAuth::Bearer { token: env_token })
        );

        // Clearing vault-a suppresses env fallback for vault-a ONLY.
        assert!(provider.clear("vault-a").expect("clear env-backed vault-a"));
        assert!(
            !provider
                .clear("vault-a")
                .expect("second clear returns false"),
            "subsequent clear on already-suppressed vault must report false"
        );
        assert!(!provider.has_credentials("vault-a").expect("suppressed a"));
        assert_eq!(provider.resolve("vault-a", None).expect("resolve a"), None);
        assert!(
            provider
                .has_credentials("vault-b")
                .expect("vault-b unaffected"),
            "clearing vault-a must not suppress env fallback for vault-b"
        );

        // Explicit store lifts suppression and returns the stored credential.
        let explicit_token = SecretString::new("explicit-secret").expect("valid explicit token");
        provider
            .store(
                "vault-a",
                WebDavAuth::Bearer {
                    token: explicit_token.clone(),
                },
            )
            .expect("store explicit");
        assert!(provider
            .has_credentials("vault-a")
            .expect("explicit active"));
        assert_eq!(
            provider.resolve("vault-a", None).expect("resolve explicit"),
            Some(WebDavAuth::Bearer {
                token: explicit_token,
            })
        );
    }
}
