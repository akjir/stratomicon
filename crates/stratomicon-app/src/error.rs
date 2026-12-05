// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Typed Tauri IPC boundary errors with sanitized JSON serialization.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use serde::ser::Serializer;
use serde::Serialize;
use stratomicon_core::CoreError;
use stratomicon_protocol::ErrorEnvelopeDto;

/// Typed boundary error returned by Tauri IPC commands with sanitized JSON serialization.
#[derive(Debug)]
pub enum IpcError {
    /// Core domain validation, parsing, or storage failure.
    Core(CoreError),
    /// Launching the operating system default application failed.
    ExternalOpenFailed,
    /// Opening files in external system applications is unsupported on this platform.
    ExternalOpenUnsupported,
    /// Native OS file chooser dialog is unavailable on this system.
    FilePickerUnavailable,
    /// Native OS folder selection dialog is unavailable on this system.
    FolderPickerUnavailable,
    /// Configured `server.bind_address` is not a valid IP:port socket address.
    InvalidServerBindAddress,
    /// Starting the embedded desktop server failed (for example port already in use).
    ServerStartFailed,
    /// Embedded HTTP/MCP server is disabled on mobile devices (Android).
    ServerUnavailableOnMobile,
    /// Managed application state could not be locked.
    StateUnavailable,
}

impl IpcError {
    /// Returns a stable machine-readable error code safe to expose to the frontend.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::Core(error) => error.code(),
            Self::ExternalOpenFailed => "external_open_failed",
            Self::ExternalOpenUnsupported => "external_open_unsupported",
            Self::FilePickerUnavailable => "file_picker_unavailable",
            Self::FolderPickerUnavailable => "folder_picker_unavailable",
            Self::InvalidServerBindAddress => "invalid_server_bind_address",
            Self::ServerStartFailed => "server_start_failed",
            Self::ServerUnavailableOnMobile => "server_unavailable_on_mobile",
            Self::StateUnavailable => "state_unavailable",
        }
    }

    /// Returns a sanitized Sentence-case message safe to expose to the frontend.
    #[must_use]
    pub const fn public_message(&self) -> &'static str {
        match self {
            Self::Core(error) => error.public_message(),
            Self::ExternalOpenFailed => "Could not open file with the default system application.",
            Self::ExternalOpenUnsupported => {
                "Opening files externally is not supported on this platform."
            }
            Self::FilePickerUnavailable => {
                "Native file chooser is unavailable on this system."
            }
            Self::FolderPickerUnavailable => {
                "Native folder picker is unavailable on this system. Enter a directory path manually."
            }
            Self::InvalidServerBindAddress => {
                "Server bind address must be a valid IP:port socket address."
            }
            Self::ServerStartFailed => {
                "Could not start the embedded HTTP and MCP server on the configured address."
            }
            Self::ServerUnavailableOnMobile => {
                "Embedded HTTP and MCP server is not available on mobile devices."
            }
            Self::StateUnavailable => "Application state is unavailable.",
        }
    }

    /// Returns a sanitized Sentence-case message including safe parse locations such as line numbers.
    #[must_use]
    pub fn sanitized_message(&self) -> String {
        match self {
            Self::Core(error) => error.to_string(),
            Self::ExternalOpenFailed
            | Self::ExternalOpenUnsupported
            | Self::FilePickerUnavailable
            | Self::FolderPickerUnavailable
            | Self::InvalidServerBindAddress
            | Self::ServerStartFailed
            | Self::ServerUnavailableOnMobile
            | Self::StateUnavailable => self.public_message().to_owned(),
        }
    }
}

impl Display for IpcError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(&self.sanitized_message())
    }
}

impl Error for IpcError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Core(error) => Some(error),
            Self::ExternalOpenFailed
            | Self::ExternalOpenUnsupported
            | Self::FilePickerUnavailable
            | Self::FolderPickerUnavailable
            | Self::InvalidServerBindAddress
            | Self::ServerStartFailed
            | Self::ServerUnavailableOnMobile
            | Self::StateUnavailable => None,
        }
    }
}

impl From<CoreError> for IpcError {
    fn from(error: CoreError) -> Self {
        Self::Core(error)
    }
}

impl Serialize for IpcError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let payload = ErrorEnvelopeDto {
            code: self.code(),
            message: self.sanitized_message(),
        };
        payload.serialize(serializer)
    }
}
