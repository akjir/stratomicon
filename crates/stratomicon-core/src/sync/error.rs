// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Typed synchronization error model ([`SyncError`]) covering core mutations, remote CAS transport,
//! format reconciliation parameters, local baseline/conflict persistence, and plugin sync hooks.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::io::Error as IoError;

use stratomicon_library::NomBaseError;
use stratomicon_plugin::PluginError;

use crate::error::CoreError;
use crate::sync::remote::RemoteError;
use crate::sync::webdav_config::sanitize_webdav_error_text;

/// Typed error returned by [`crate::SyncHandler`] and [`crate::SyncEngine`] operations.
#[derive(Debug)]
pub enum SyncError {
    /// Underlying [`crate::CoreApi`] or `MutationCoordinator` operation failed.
    Core(CoreError),
    /// Caller supplied an invalid synchronization parameter (for example out-of-range `now_utc`).
    InvalidParameter {
        /// Sanitized explanation of the invalid parameter.
        detail: String,
    },
    /// Caller supplied a tombstone `retention_days` outside `1..=3650` (`NOM-SYNC-007`).
    InvalidRetentionDays {
        /// Rejected retention window value.
        retention_days: i64,
    },
    /// Local baseline or conflict store file on disk was malformed or failed schema validation.
    InvalidStoreData {
        /// Sanitized diagnostic explaining the store validation failure.
        detail: String,
    },
    /// Local filesystem I/O failed while reading or atomically writing sync metadata.
    Io(IoError),
    /// Concurrent local edit changed the target file before sync could commit via OCC.
    LocalRevisionConflict {
        /// Current on-disk revision observed at commit time (`None` when deleted locally).
        current_revision: Option<String>,
        /// Revision observed when sync began preparing the write.
        expected_revision: String,
        /// Normalized vault-relative path affected by the local race.
        relative_path: String,
    },
    /// Layer 1 `NOM Base 1.0.0` parsing, validation, or canonical serialization failed.
    NomBase(NomBaseError),
    /// Delegated plugin sync hook execution or trust policy check failed.
    Plugin(PluginError),
    /// Bounded CAS publish retry loop (`If-Match` / `If-None-Match`) exhausted all attempts.
    PublishRetriesExhausted {
        /// Number of CAS publication attempts executed before aborting.
        attempts: usize,
        /// Normalized vault-relative path whose publication repeatedly raced.
        relative_path: String,
    },
    /// Underlying [`crate::SyncRemote`] transport operation failed.
    Remote(RemoteError),
    /// Local baseline or conflict store exceeded its enforced safety bound.
    StoreLimitExceeded {
        /// Enforced maximum byte or entry bound.
        limit: usize,
        /// Target store file or resource name.
        target: String,
    },
}

impl SyncError {
    /// Converts this [`SyncError`] into a sanitized [`CoreError`] suitable for protocol and transport boundaries.
    #[must_use]
    pub fn into_core_error(self) -> CoreError {
        match self {
            Self::Core(error) => error,
            Self::InvalidParameter { .. } | Self::InvalidRetentionDays { .. } => {
                CoreError::SyncConflictInvalidInput
            }
            Self::InvalidStoreData { .. } | Self::StoreLimitExceeded { .. } => {
                CoreError::SyncStoreCorrupt
            }
            Self::Io(error) => CoreError::Io(error),
            Self::LocalRevisionConflict {
                current_revision,
                expected_revision,
                relative_path,
            } => CoreError::RevisionConflict {
                current_revision,
                expected_revision,
                target: relative_path,
            },
            Self::NomBase(error) => CoreError::NomBase(error),
            Self::Plugin(error) => CoreError::Plugin(error),
            Self::PublishRetriesExhausted { .. } => CoreError::SyncPublishConflict,
            Self::Remote(remote_error) => map_remote_error_to_core(remote_error),
        }
    }
}

impl Display for SyncError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::Core(error) => write!(formatter, "core error: {error}"),
            Self::InvalidParameter { detail } => {
                write!(formatter, "invalid sync parameter: {detail}")
            }
            Self::InvalidRetentionDays { retention_days } => write!(
                formatter,
                "invalid tombstone retention days {retention_days}; expected 1..=3650"
            ),
            Self::InvalidStoreData { detail } => {
                write!(formatter, "invalid local sync store data: {detail}")
            }
            Self::Io(error) => write!(formatter, "sync store I/O error: {error}"),
            Self::LocalRevisionConflict {
                relative_path,
                expected_revision,
                ..
            } => write!(
                formatter,
                "local file '{relative_path}' changed concurrently during sync (expected {expected_revision})"
            ),
            Self::NomBase(error) => write!(formatter, "NOM Base error: {error}"),
            Self::Plugin(error) => write!(formatter, "plugin sync hook error: {error}"),
            Self::PublishRetriesExhausted {
                attempts,
                relative_path,
            } => write!(
                formatter,
                "CAS publish retries exhausted for '{relative_path}' after {attempts} attempt(s)"
            ),
            Self::Remote(error) => write!(formatter, "remote sync error: {error}"),
            Self::StoreLimitExceeded { limit, target } => {
                write!(formatter, "sync store '{target}' exceeds limit of {limit}")
            }
        }
    }
}

impl Error for SyncError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Core(error) => Some(error),
            Self::Io(error) => Some(error),
            Self::NomBase(error) => Some(error),
            Self::Plugin(error) => Some(error),
            Self::Remote(error) => Some(error),
            Self::InvalidParameter { .. }
            | Self::InvalidRetentionDays { .. }
            | Self::InvalidStoreData { .. }
            | Self::LocalRevisionConflict { .. }
            | Self::PublishRetriesExhausted { .. }
            | Self::StoreLimitExceeded { .. } => None,
        }
    }
}

impl From<CoreError> for SyncError {
    fn from(error: CoreError) -> Self {
        Self::Core(error)
    }
}

impl From<IoError> for SyncError {
    fn from(error: IoError) -> Self {
        Self::Io(error)
    }
}

impl From<NomBaseError> for SyncError {
    fn from(error: NomBaseError) -> Self {
        Self::NomBase(error)
    }
}

impl From<PluginError> for SyncError {
    fn from(error: PluginError) -> Self {
        Self::Plugin(error)
    }
}

impl From<RemoteError> for SyncError {
    fn from(error: RemoteError) -> Self {
        Self::Remote(error)
    }
}

/// Maps a [`RemoteError`] into a sanitized [`CoreError`] without leaking secrets or raw headers.
fn map_remote_error_to_core(error: RemoteError) -> CoreError {
    match error {
        RemoteError::InvalidConfiguration { reason } | RemoteError::InvalidPath { reason, .. } => {
            CoreError::SyncConfigInvalid {
                detail: sanitize_webdav_error_text(&reason, &[]),
            }
        }
        RemoteError::PreconditionFailed { .. } => CoreError::SyncPublishConflict,
        RemoteError::Unauthorized { .. } => CoreError::SyncAuthFailed,
        RemoteError::CorruptData { .. }
        | RemoteError::InterruptedWrite { .. }
        | RemoteError::Io { .. }
        | RemoteError::LimitExceeded { .. }
        | RemoteError::NotFound { .. }
        | RemoteError::Offline { .. }
        | RemoteError::Unavailable { .. } => CoreError::SyncRemoteUnavailable {
            detail: sanitize_webdav_error_text(&error.to_string(), &[]),
        },
    }
}
