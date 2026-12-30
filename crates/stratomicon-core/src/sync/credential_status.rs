// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Leaf non-secret credential storage backend discriminators and fallback status metadata shared
//! across `WebDAV` configuration, synchronization status snapshots, and credential providers.

use std::fmt::{Display, Formatter, Result as FmtResult};

use stratomicon_library::sanitize_single_line_label;

/// Maximum UTF-8 byte length retained in [`CredentialStorageStatus::fallback_reason`].
pub const MAX_CREDENTIAL_FALLBACK_REASON_BYTES: usize = 256;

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
    /// Active backend holding credentials for the vault (or primary configured backend when unset).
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
