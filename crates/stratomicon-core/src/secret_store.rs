// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Leaf host secret-storage contracts, redacted [`SecretString`] container, and non-secret
//! [`CredentialStorageStatus`] metadata shared across synchronization and per-plugin secrets.
//!
//! This module has zero internal crate dependencies so both `sync` and `services::plugin_secrets`
//! share the same OS-keyring abstractions without circular imports (`P-ACYCLIC-DAG`).

use std::error::Error;
use std::fmt::{Debug, Display, Formatter, Result as FmtResult};
use std::hint::black_box;

use stratomicon_library::{constant_time_eq_bytes, sanitize_single_line_label};

/// Maximum UTF-8 byte length retained in [`CredentialStorageStatus::fallback_reason`].
pub const MAX_CREDENTIAL_FALLBACK_REASON_BYTES: usize = 256;

/// Maximum UTF-8 byte length of a serialized secret record stored in a [`HostSecretStore`] (`8 KiB`).
pub const MAX_HOST_SECRET_RECORD_BYTES: usize = 8_192;

/// Maximum permitted UTF-8 byte length for a secret value (`4 KiB`).
pub const MAX_WEBDAV_SECRET_BYTES: usize = 4_096;

/// Cooldown in seconds before re-probing an OS keyring after an availability failure.
pub const OS_KEYRING_RETRY_COOLDOWN_SECS: u64 = 15;

/// Non-secret discriminator describing which backend currently holds or backs credentials.
#[derive(Clone, Copy, Debug, Default, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum CredentialStorageBackend {
    /// Credentials are supplied by process environment variables (`STRATOMICON_WEBDAV_*`).
    Environment,
    /// Credentials are persisted in the native OS keyring (outside the vault).
    OsKeyring,
    /// Credentials are held strictly in process RAM for the current session only.
    #[default]
    SessionMemory,
}

impl CredentialStorageBackend {
    /// Returns the canonical lowercase `snake_case` discriminator string.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Environment => "environment",
            Self::OsKeyring => "os_keyring",
            Self::SessionMemory => "session_memory",
        }
    }

    /// Parses a canonical lowercase `snake_case` discriminator into [`CredentialStorageBackend`].
    #[must_use]
    pub fn from_str_name(raw: &str) -> Option<Self> {
        match raw.trim() {
            "environment" => Some(Self::Environment),
            "os_keyring" => Some(Self::OsKeyring),
            "session_memory" => Some(Self::SessionMemory),
            _ => None,
        }
    }
}

impl Display for CredentialStorageBackend {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.as_str())
    }
}

/// Non-secret diagnostic snapshot describing the active credential storage backend and fallback state.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct CredentialStorageStatus {
    /// Active backend holding credentials (or primary configured backend when unset).
    pub backend: CredentialStorageBackend,
    /// True when a configured OS keyring backend failed or is locked and degraded to RAM fallback.
    pub fallback_active: bool,
    /// Optional sanitized Sentence-case explanation when `fallback_active` is `true` (never secrets).
    pub fallback_reason: Option<String>,
    /// True when stored credentials persist across restarts (`os_keyring` or `environment`).
    pub persistent: bool,
}

impl CredentialStorageStatus {
    /// Constructs status metadata for credentials sourced from process environment variables.
    #[must_use]
    pub fn environment(fallback_active: bool, fallback_reason: Option<&str>) -> Self {
        Self {
            backend: CredentialStorageBackend::Environment,
            fallback_active,
            fallback_reason: fallback_reason
                .map(|text| sanitize_single_line_label(text, MAX_CREDENTIAL_FALLBACK_REASON_BYTES))
                .filter(|text| !text.is_empty()),
            persistent: true,
        }
    }

    /// Constructs status metadata for a healthy persistent OS keyring backend.
    #[must_use]
    pub const fn os_keyring() -> Self {
        Self {
            backend: CredentialStorageBackend::OsKeyring,
            fallback_active: false,
            fallback_reason: None,
            persistent: true,
        }
    }

    /// Constructs status metadata for degraded zero-disk RAM session fallback when OS keyring fails.
    #[must_use]
    pub fn session_fallback(reason: &str) -> Self {
        let sanitized = sanitize_single_line_label(reason, MAX_CREDENTIAL_FALLBACK_REASON_BYTES);
        let fallback_reason = if sanitized.is_empty() {
            "OS keyring is unavailable or locked. Credentials are kept in memory for this session only."
                .to_owned()
        } else {
            sanitized
        };
        Self {
            backend: CredentialStorageBackend::SessionMemory,
            fallback_active: true,
            fallback_reason: Some(fallback_reason),
            persistent: false,
        }
    }

    /// Constructs status metadata for standard RAM-only session storage (headless server or tests).
    #[must_use]
    pub const fn session_memory() -> Self {
        Self {
            backend: CredentialStorageBackend::SessionMemory,
            fallback_active: false,
            fallback_reason: None,
            persistent: false,
        }
    }
}

/// Reusable platform secret-storage contract isolating OS keyring integration (Windows Credential
/// Manager, Linux Freedesktop Secret Service, Android `KeyStore`) from core domain logic.
///
/// Entries are strictly addressed by `(namespace, account_key)` outside any vault directory.
pub trait HostSecretStore: Send + Sync {
    /// Static platform backend identifier (for example `"os:windows:credential_manager"`).
    fn backend_name(&self) -> &'static str;

    /// Removes the secret stored under `(namespace, account_key)`, returning `Ok(true)` if an entry
    /// existed or `Ok(false)` when absent.
    ///
    /// # Errors
    ///
    /// Returns [`HostSecretStoreError`] when the OS keyring is unavailable or rejects the key.
    fn delete_secret(
        &self,
        namespace: &str,
        account_key: &str,
    ) -> Result<bool, HostSecretStoreError>;

    /// Reads the secret stored under `(namespace, account_key)`, returning `Ok(None)` when absent.
    ///
    /// # Errors
    ///
    /// Returns [`HostSecretStoreError`] when the OS keyring is unavailable or the payload is invalid.
    fn get_secret(
        &self,
        namespace: &str,
        account_key: &str,
    ) -> Result<Option<SecretString>, HostSecretStoreError>;

    /// Stores `secret` under `(namespace, account_key)`, replacing any existing entry.
    ///
    /// # Errors
    ///
    /// Returns [`HostSecretStoreError`] when the OS keyring is unavailable or rejects payload bounds.
    fn set_secret(
        &self,
        namespace: &str,
        account_key: &str,
        secret: &SecretString,
    ) -> Result<(), HostSecretStoreError>;
}

/// Structured non-secret failure returned by a [`HostSecretStore`] backend.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum HostSecretStoreError {
    /// Key or secret payload violated OS backend limits (for example Windows `2,560`-byte cap).
    InvalidInput {
        /// Sanitized single-line diagnostic without secret contents.
        detail: String,
    },
    /// Requested secret entry was not present in the OS keyring.
    NotFound,
    /// OS keyring daemon or keystore is locked, absent, disabled, or failed at runtime.
    Unavailable {
        /// Sanitized single-line diagnostic without secret contents.
        detail: String,
    },
}

impl Display for HostSecretStoreError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::InvalidInput { detail } => {
                write!(formatter, "OS keyring rejected credential input: {detail}")
            }
            Self::NotFound => formatter.write_str("Credential entry was not found in OS keyring."),
            Self::Unavailable { detail } => {
                write!(formatter, "OS keyring is unavailable: {detail}")
            }
        }
    }
}

impl Error for HostSecretStoreError {}

/// Heap-owned secret string whose [`Debug`] output is always redacted and whose bytes are zeroed on drop.
#[derive(Clone)]
pub struct SecretString {
    bytes: Vec<u8>,
}

impl SecretString {
    /// Creates a new [`SecretString`] from `raw`, returning `None` when empty, exceeding
    /// [`MAX_WEBDAV_SECRET_BYTES`], or containing forbidden NUL/CR/LF bytes.
    #[must_use]
    pub fn new(raw: impl Into<String>) -> Option<Self> {
        Self::new_with_limit(raw, MAX_WEBDAV_SECRET_BYTES)
    }

    /// Creates a [`SecretString`] sized for serialized [`HostSecretStore`] records (`<= 8 KiB`).
    #[must_use]
    pub fn from_host_record(raw: impl Into<String>) -> Option<Self> {
        Self::new_with_limit(raw, MAX_HOST_SECRET_RECORD_BYTES)
    }

    /// Creates a [`SecretString`] bounded by `max_bytes` (`1..=MAX_HOST_SECRET_RECORD_BYTES`),
    /// rejecting empty payloads and forbidden NUL/CR/LF bytes.
    #[must_use]
    pub fn new_bounded(raw: impl Into<String>, max_bytes: usize) -> Option<Self> {
        if max_bytes == 0 || max_bytes > MAX_HOST_SECRET_RECORD_BYTES {
            return None;
        }
        Self::new_with_limit(raw, max_bytes)
    }

    /// Borrows the secret UTF-8 contents strictly at the transport or keyring boundary.
    #[must_use]
    pub fn expose_str(&self) -> &str {
        std::str::from_utf8(&self.bytes).unwrap_or_default()
    }

    /// Returns `true` when this secret holds zero bytes.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }

    /// Returns the UTF-8 byte length of this secret.
    #[must_use]
    pub fn len(&self) -> usize {
        self.bytes.len()
    }

    /// Creates a [`SecretString`] bounded by an explicit `max_bytes` ceiling.
    #[must_use]
    pub(crate) fn new_with_limit(raw: impl Into<String>, max_bytes: usize) -> Option<Self> {
        let value = raw.into();
        let mut bytes = value.into_bytes();
        if bytes.is_empty()
            || bytes.len() > max_bytes
            || bytes.iter().any(|&byte| matches!(byte, 0 | b'\r' | b'\n'))
        {
            wipe_bytes(&mut bytes);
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
        wipe_bytes(&mut self.bytes);
    }
}

impl Eq for SecretString {}

impl PartialEq for SecretString {
    fn eq(&self, other: &Self) -> bool {
        constant_time_eq_bytes(&self.bytes, &other.bytes)
    }
}

/// Zeroes `bytes` in place and passes the buffer through [`std::hint::black_box`] so optimizing
/// compilers cannot eliminate the wipe as a dead store before deallocation.
pub(crate) fn wipe_bytes(bytes: &mut [u8]) {
    bytes.fill(0);
    let _ = black_box(bytes);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wipe_bytes_zeroes_buffer_completely() {
        let mut buffer = b"sensitive-token-bytes".to_vec();
        wipe_bytes(&mut buffer);
        assert!(
            buffer.iter().all(|&byte| byte == 0),
            "wipe_bytes must zero every byte in the buffer"
        );
    }
}
