// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Transport-agnostic remote storage contract ([`SyncRemote`]) with atomic Compare-And-Swap
//! (`If-None-Match` / `If-Match`) semantics shared by the local sync simulator and future `WebDAV`
//! transport adapters.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use stratomicon_library::{
    has_unsafe_relative_path_pattern, is_valid_relative_path_segment, NomUtcTimestamp,
};

use crate::storage::layout::is_valid_plugin_scope_id;

/// Maximum permitted ASCII byte length for one strong remote `ETag` validator token.
pub const MAX_REMOTE_ETAG_BYTES: usize = 512;

/// Maximum permitted byte size for one remote object payload (`32 MiB`), aligned with
/// `MAX_VAULT_BINARY_BYTES`.
pub const MAX_REMOTE_OBJECT_BYTES: usize = 32 * 1024 * 1024;

/// Maximum permitted total objects stored in a remote vault listing (`250_000`).
pub const MAX_REMOTE_OBJECTS: usize = 250_000;

/// Maximum permitted UTF-8 byte length for a normalized relative remote object path.
pub const MAX_REMOTE_PATH_BYTES: usize = 1_024;

/// Allowed hidden remote path for synced global vault settings (`STRAT-CONFIG-015`).
pub const SHARED_VAULT_SETTINGS_REMOTE_PATH: &str = ".stratomicon/settings.nom";

/// Allowed hidden remote path prefix for per-plugin synced settings files (`STRAT-CONFIG-015`).
pub const SHARED_VAULT_PLUGIN_SETTINGS_REMOTE_PREFIX: &str = ".stratomicon/settings/plugins/";

/// Relative collection path under the vault root holding per-plugin synced settings files.
pub(crate) const SHARED_VAULT_PLUGIN_SETTINGS_COLLECTION_PATH: &str =
    ".stratomicon/settings/plugins";

/// Transport-independent Compare-And-Swap precondition for [`SyncRemote::put_object`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PutCondition {
    /// Succeeds only when the remote object exists and its current strong `ETag` equals this value.
    IfMatch(RemoteEtag),
    /// Succeeds only when no object currently exists at the target remote path.
    IfNoneMatch,
}

/// Typed transport-independent error returned by [`SyncRemote`] implementations.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RemoteError {
    /// Downloaded or stored remote payload failed integrity verification.
    CorruptData {
        /// Vault-relative remote path of the affected object.
        path: String,
        /// Sanitized explanation of the integrity defect.
        reason: String,
    },
    /// Write operation was interrupted mid-transfer before committing cleanly.
    InterruptedWrite {
        /// Number of bytes transferred before interruption.
        bytes_written: usize,
        /// Vault-relative remote path targeted by the interrupted write.
        path: String,
    },
    /// Caller supplied a malformed, insecure, or unsupported remote transport configuration.
    InvalidConfiguration {
        /// Sanitized explanation of the rejected configuration.
        reason: String,
    },
    /// Caller supplied a malformed, absolute, or traversal-bearing remote path.
    InvalidPath {
        /// Sanitized validation reason.
        reason: String,
    },
    /// Underlying local or remote storage I/O failed.
    Io {
        /// Sanitized error summary.
        message: String,
    },
    /// Operation exceeded an enforced object-count or payload-size ceiling.
    LimitExceeded {
        /// Enforced maximum limit value.
        limit: usize,
        /// Vault-relative remote path triggering the bound.
        path: String,
    },
    /// Requested object does not exist on the remote target.
    NotFound {
        /// Missing vault-relative remote path.
        path: String,
    },
    /// Device is currently offline or disconnected from the remote target.
    Offline {
        /// Optional device identifier that attempted the request while offline.
        device_id: Option<String>,
    },
    /// Compare-And-Swap precondition (`If-Match` or `If-None-Match`) failed (`HTTP 412`).
    PreconditionFailed {
        /// Observed remote `ETag` at the time of check (`None` when absent on remote).
        actual: Option<RemoteEtag>,
        /// Caller's expected `ETag` (`None` for `If-None-Match` create collisions).
        expected: Option<RemoteEtag>,
        /// Vault-relative remote path whose CAS precondition failed.
        path: String,
    },
    /// Remote endpoint rejected authentication or authorization (`HTTP 401` / `403`).
    Unauthorized {
        /// Sanitized explanation without exposing credentials or headers.
        message: String,
    },
    /// Remote endpoint is temporarily unreachable or unavailable.
    Unavailable {
        /// Sanitized explanation of the transient outage.
        message: String,
    },
}

impl Display for RemoteError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::CorruptData { path, reason } => {
                write!(formatter, "remote object '{path}' is corrupt: {reason}")
            }
            Self::InterruptedWrite {
                bytes_written,
                path,
            } => write!(
                formatter,
                "remote write to '{path}' was interrupted after {bytes_written} bytes"
            ),
            Self::InvalidConfiguration { reason } => {
                write!(formatter, "invalid remote configuration: {reason}")
            }
            Self::InvalidPath { reason } => write!(formatter, "invalid remote path: {reason}"),
            Self::Io { message } => write!(formatter, "remote I/O error: {message}"),
            Self::LimitExceeded { limit, path } => {
                write!(formatter, "remote object '{path}' exceeds limit of {limit}")
            }
            Self::NotFound { path } => write!(formatter, "remote object '{path}' was not found"),
            Self::Offline {
                device_id: Some(device_id),
            } => write!(formatter, "device '{device_id}' is offline"),
            Self::Offline { device_id: None } => formatter.write_str("remote device is offline"),
            Self::PreconditionFailed { path, .. } => {
                write!(formatter, "remote CAS precondition failed for '{path}'")
            }
            Self::Unauthorized { message } => {
                write!(formatter, "remote authentication failed: {message}")
            }
            Self::Unavailable { message } => write!(formatter, "remote unavailable: {message}"),
        }
    }
}

impl Error for RemoteError {}

/// Opaque strong entity tag (`ETag`) identifying one immutable remote object revision.
#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct RemoteEtag(String);

impl RemoteEtag {
    /// Creates a strong [`RemoteEtag`] from a non-empty bounded printable-ASCII validator token.
    #[must_use]
    pub fn new(raw: impl Into<String>) -> Option<Self> {
        let value = raw.into();
        let trimmed = value.trim();
        if trimmed.is_empty()
            || trimmed.len() != value.len()
            || value.len() > MAX_REMOTE_ETAG_BYTES
            || !value.bytes().all(|byte| matches!(byte, 0x20..=0x7E))
        {
            return None;
        }
        Some(Self(value))
    }

    /// Borrows the canonical string representation of this strong `ETag`.
    #[must_use]
    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }

    /// Wraps a crate-internal pre-formatted ASCII validator string without runtime fallbacks.
    #[must_use]
    pub(crate) const fn from_trusted_ascii(raw: String) -> Self {
        Self(raw)
    }
}

impl Display for RemoteEtag {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(self.0.as_str())
    }
}

/// Downloaded remote object combining metadata and exact raw payload bytes.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RemoteObject {
    /// Exact raw bytes fetched from the remote store.
    pub bytes: Vec<u8>,
    /// Metadata describing the fetched object revision.
    pub meta: RemoteObjectMeta,
}

/// Listing metadata describing one object currently present on a [`SyncRemote`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RemoteObjectMeta {
    /// Strong content- and version-dependent `ETag` for CAS updates and deletes.
    pub etag: RemoteEtag,
    /// Optional server-observed UTC modification instant (`NOM-TYPE-001`).
    pub modified_utc: Option<NomUtcTimestamp>,
    /// Normalized vault-relative forward-slash path of the remote object.
    pub path: String,
    /// Exact byte length of the stored remote payload.
    pub size_bytes: u64,
}

/// Transport-agnostic remote vault object store with atomic Compare-And-Swap semantics.
///
/// Implemented in-process by [`crate::SimulatedRemote`] / [`crate::SimulatedDeviceRemote`] for
/// deterministic testing, and designed for direct implementation by a future `WebDAV` adapter
/// mapping `If-None-Match: *`, `If-Match: <etag>`, and HTTP `412 Precondition Failed` onto
/// [`PutCondition`] and [`RemoteError::PreconditionFailed`].
pub trait SyncRemote: Send + Sync {
    /// Lists all objects currently present on the remote store in deterministic ascending path order.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError`] if the device is offline or the remote listing fails.
    fn list_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError>;

    /// Fetches the raw bytes and strong `ETag` for `path`, returning `Ok(None)` if absent.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError`] if `path` is unsafe, the device is offline, or reading fails.
    fn get_object(&self, path: &str) -> Result<Option<RemoteObject>, RemoteError>;

    /// Lists all allowlisted synced shared settings objects currently present on the remote
    /// (`.stratomicon/settings.nom` and `.stratomicon/settings/plugins/<plugin_id>.nom`) in
    /// deterministic ascending path order, never traversing other `.stratomicon/*` paths.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError`] if the device is offline or the remote probe fails.
    fn list_shared_settings_objects(&self) -> Result<Vec<RemoteObjectMeta>, RemoteError> {
        Ok(self
            .head_object(SHARED_VAULT_SETTINGS_REMOTE_PATH)?
            .into_iter()
            .collect())
    }

    /// Probes lightweight object metadata (`ETag`, size, modified time) for `path` without
    /// transferring body bytes when supported by the transport, returning `Ok(None)` if absent.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError`] if `path` is unsafe, the device is offline, or probing fails.
    fn head_object(&self, path: &str) -> Result<Option<RemoteObjectMeta>, RemoteError> {
        Ok(self.get_object(path)?.map(|object| object.meta))
    }

    /// Writes `bytes` to `path` atomically if and only if `condition` holds on the remote store.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::PreconditionFailed`] when `IfNoneMatch` collides with an existing
    /// object or `IfMatch` does not match the live remote `ETag`, or another [`RemoteError`] on
    /// path, limit, offline, or injected transfer failure.
    fn put_object(
        &self,
        path: &str,
        bytes: &[u8],
        condition: PutCondition,
    ) -> Result<RemoteEtag, RemoteError>;

    /// Deletes `path` atomically if and only if its current strong `ETag` matches `expected_etag`.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError::PreconditionFailed`] when the remote `ETag` differs or the object is
    /// absent, or another [`RemoteError`] on path, offline, or I/O failure.
    fn delete_object(&self, path: &str, expected_etag: &RemoteEtag) -> Result<(), RemoteError>;

    /// Returns an optional monotonic remote sync generation counter when the remote backend exposes
    /// one (used alongside per-file `ETag` history and timestamp monotonicity to detect server
    /// backup rollbacks). Returns `Ok(None)` by default for stateless transports.
    ///
    /// # Errors
    ///
    /// Returns [`RemoteError`] if the device is offline or the backend query fails.
    fn sync_generation(&self) -> Result<Option<u64>, RemoteError> {
        Ok(None)
    }
}

/// Returns `true` when `raw_path` matches the exact Phase 0 shared settings allowlist:
/// `.stratomicon/settings.nom` or `.stratomicon/settings/plugins/<valid-plugin-id>.nom`.
#[must_use]
pub fn is_allowed_shared_settings_remote_path(raw_path: &str) -> bool {
    raw_path == SHARED_VAULT_SETTINGS_REMOTE_PATH
        || shared_settings_plugin_id_from_remote_path(raw_path).is_some()
}

/// Builds the canonical remote path `.stratomicon/settings/plugins/<plugin_id>.nom`.
#[must_use]
pub fn shared_plugin_settings_remote_path(plugin_id: &str) -> String {
    format!("{SHARED_VAULT_PLUGIN_SETTINGS_REMOTE_PREFIX}{plugin_id}.nom")
}

/// Extracts the validated `<plugin_id>` when `raw_path` is an allowlisted per-plugin synced
/// settings path (`.stratomicon/settings/plugins/<plugin_id>.nom`), returning `None` otherwise.
#[must_use]
pub fn shared_settings_plugin_id_from_remote_path(raw_path: &str) -> Option<&str> {
    let file_name = raw_path.strip_prefix(SHARED_VAULT_PLUGIN_SETTINGS_REMOTE_PREFIX)?;
    if file_name.contains('/') || file_name.contains('\\') {
        return None;
    }
    let plugin_id = file_name.strip_suffix(".nom")?;
    is_valid_plugin_scope_id(plugin_id).then_some(plugin_id)
}

/// Validates and normalizes a vault-relative remote object path, rejecting traversal, NUL,
/// backslashes, control/BiDi characters, empty segments, and local-only hidden files (allowing
/// only `.stratomicon/settings.nom` and `.stratomicon/settings/plugins/<plugin_id>.nom` among
/// hidden paths).
///
/// # Errors
///
/// Returns [`RemoteError::InvalidPath`] when `raw_path` violates safe relative path rules.
pub fn validate_remote_path(raw_path: &str) -> Result<String, RemoteError> {
    if is_allowed_shared_settings_remote_path(raw_path) {
        return Ok(raw_path.to_owned());
    }
    if raw_path.is_empty() {
        return Err(RemoteError::InvalidPath {
            reason: "path must not be empty".to_owned(),
        });
    }
    if raw_path.len() > MAX_REMOTE_PATH_BYTES {
        return Err(RemoteError::InvalidPath {
            reason: format!("path exceeds {MAX_REMOTE_PATH_BYTES} bytes"),
        });
    }
    if has_unsafe_relative_path_pattern(raw_path) {
        return Err(RemoteError::InvalidPath {
            reason: "path contains unsafe separators, leading/trailing slashes, hidden segments, or control characters"
                .to_owned(),
        });
    }
    for segment in raw_path.split('/') {
        if segment == "." || segment == ".." || !is_valid_relative_path_segment(segment) {
            return Err(RemoteError::InvalidPath {
                reason: "path contains an invalid or traversal segment".to_owned(),
            });
        }
    }
    Ok(raw_path.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_remote_path_accepts_safe_paths_and_rejects_traversal_and_control_chars() {
        assert_eq!(
            validate_remote_path("Notes/Project Plan.nom").expect("valid vault nom path"),
            "Notes/Project Plan.nom"
        );
        assert_eq!(
            validate_remote_path(".stratomicon/settings.nom").expect("shared settings path"),
            ".stratomicon/settings.nom"
        );
        assert_eq!(
            validate_remote_path(".stratomicon/settings/plugins/app-docs.nom")
                .expect("shared plugin settings path"),
            ".stratomicon/settings/plugins/app-docs.nom"
        );

        for unsafe_path in [
            "",
            "/leading.nom",
            "trailing/",
            "../escape.nom",
            "a/../b.nom",
            "./dot.nom",
            "win\\sep.nom",
            "bad\0null.nom",
            "bad\nline.nom",
            "double//slash.nom",
            ".stratomicon/config.nom",
            ".stratomicon/index.sqlite3",
            ".stratomicon/history/manifest.json",
            ".stratomicon/plugins/ext/plugin.nom",
            ".stratomicon/settings/plugins/core.nom",
            ".stratomicon/settings/plugins/nested/app-docs.nom",
            ".git/config",
        ] {
            assert!(
                matches!(
                    validate_remote_path(unsafe_path),
                    Err(RemoteError::InvalidPath { .. })
                ),
                "expected InvalidPath for `{unsafe_path}`"
            );
        }
    }

    #[test]
    fn remote_etag_rejects_empty_whitespace_padded_and_control_characters() {
        assert!(RemoteEtag::new("").is_none());
        assert!(RemoteEtag::new("   ").is_none());
        assert!(RemoteEtag::new(" tag").is_none());
        assert!(RemoteEtag::new("tag\n").is_none());
        let valid = RemoteEtag::new("sha256:abc:v1").expect("valid etag");
        assert_eq!(valid.as_str(), "sha256:abc:v1");
        assert_eq!(valid.to_string(), "sha256:abc:v1");
    }

    #[test]
    fn remote_etag_rejects_non_ascii_and_oversized_values() {
        assert!(
            RemoteEtag::new("\"v1-café\"").is_none(),
            "non-ASCII ETag must be rejected because HTTP If-Match HeaderValue::from_str requires ASCII"
        );
        assert!(
            RemoteEtag::new("\"v1-\u{6f22}\"").is_none(),
            "non-ASCII CJK ETag must be rejected"
        );
        assert!(
            RemoteEtag::new("tag\twith\ttab").is_none(),
            "control/tab bytes inside ETag must be rejected"
        );
        assert!(
            RemoteEtag::new(format!("\"{}\"", "a".repeat(2_048))).is_none(),
            "oversized ETag must be rejected to bound baseline.json and HTTP headers"
        );
        assert!(
            RemoteEtag::new("a".repeat(MAX_REMOTE_ETAG_BYTES)).is_some(),
            "exact MAX_REMOTE_ETAG_BYTES ASCII ETag must be accepted"
        );
        assert!(
            RemoteEtag::new("a".repeat(MAX_REMOTE_ETAG_BYTES + 1)).is_none(),
            "MAX_REMOTE_ETAG_BYTES + 1 ETag must be rejected"
        );
    }

    #[test]
    fn max_remote_object_bytes_matches_32_mib_vault_binary_limit() {
        assert_eq!(MAX_REMOTE_OBJECT_BYTES, 32 * 1024 * 1024);
    }
}
