// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Typed Tauri IPC boundary errors with sanitized JSON serialization.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};

use serde::ser::Serializer;
use serde::Serialize;
use stratomicon_core::CoreError;
use stratomicon_protocol::{CoreBridgeError, ErrorEnvelopeDto};

/// Typed boundary error returned by Tauri IPC commands with sanitized JSON serialization.
#[derive(Debug)]
pub enum IpcError {
    /// Clipboard image payload exceeded the maximum allowed PNG size limit.
    ClipboardImageTooLarge,
    /// Reading content from the native operating system clipboard failed.
    ClipboardReadFailed,
    /// Clipboard text payload exceeded the maximum allowed UTF-8 byte length.
    ClipboardTextTooLarge,
    /// Writing content to the native operating system clipboard failed.
    ClipboardWriteFailed,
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
    /// Clipboard file-list paths failed local-path validation, exceeded bounds, or were missing.
    InvalidClipboardFiles,
    /// Clipboard image payload is empty, malformed, or not a supported PNG image.
    InvalidClipboardImage,
    /// Clipboard text payload contains unsupported embedded NUL characters.
    InvalidClipboardText,
    /// Configured `server.bind_address` is not a valid IP:port or `localhost:port` socket address.
    InvalidServerBindAddress,
    /// Launching a desktop application or terminal emulator failed.
    OsLaunchFailed,
    /// Capturing the native Stratomicon main window screenshot failed.
    ScreenshotCaptureFailed,
    /// Native window screenshot capture is unavailable on this platform.
    ScreenshotUnavailable,
    /// Starting the embedded desktop server failed (for example port already in use).
    ServerStartFailed,
    /// Embedded HTTP/MCP server is disabled on mobile devices (Android).
    ServerUnavailableOnMobile,
    /// Managed application state could not be locked.
    StateUnavailable,
    /// System filesystem target path already exists or conflicts with the requested mutation.
    SystemFsConflict,
    /// Removable storage device is currently busy and cannot be unmounted or ejected.
    SystemFsDeviceBusy,
    /// System filesystem path, filename segment, or option failed validation.
    SystemFsInvalidPath,
    /// Cancelable system filesystem job was cancelled by caller request.
    SystemFsJobCancelled,
    /// Referenced system filesystem entry or directory does not exist.
    SystemFsNotFound,
    /// Host OS filesystem or Trash operation failed due to permissions or I/O error.
    SystemFsOperationFailed,
    /// Desktop system filesystem APIs are unavailable on this platform.
    SystemFsUnavailable,
    /// Requested system filesystem action (for example POSIX `chmod` on Windows) is unsupported.
    SystemFsUnsupported,
}

impl IpcError {
    /// Returns a stable machine-readable error code safe to expose to the frontend.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::ClipboardImageTooLarge => "clipboard_image_too_large",
            Self::ClipboardReadFailed => "clipboard_read_failed",
            Self::ClipboardTextTooLarge => "clipboard_text_too_large",
            Self::ClipboardWriteFailed => "clipboard_write_failed",
            Self::Core(error) => error.code(),
            Self::ExternalOpenFailed => "external_open_failed",
            Self::ExternalOpenUnsupported => "external_open_unsupported",
            Self::FilePickerUnavailable => "file_picker_unavailable",
            Self::FolderPickerUnavailable => "folder_picker_unavailable",
            Self::InvalidClipboardFiles => "invalid_clipboard_files",
            Self::InvalidClipboardImage => "invalid_clipboard_image",
            Self::InvalidClipboardText => "invalid_clipboard_text",
            Self::InvalidServerBindAddress => "invalid_server_bind_address",
            Self::OsLaunchFailed => "os_launch_failed",
            Self::ScreenshotCaptureFailed => "screenshot_capture_failed",
            Self::ScreenshotUnavailable => "screenshot_unavailable",
            Self::ServerStartFailed => "server_start_failed",
            Self::ServerUnavailableOnMobile => "server_unavailable_on_mobile",
            Self::StateUnavailable => "state_unavailable",
            Self::SystemFsConflict => "system_fs_conflict",
            Self::SystemFsDeviceBusy => "system_fs_device_busy",
            Self::SystemFsInvalidPath => "system_fs_invalid_path",
            Self::SystemFsJobCancelled => "system_fs_job_cancelled",
            Self::SystemFsNotFound => "system_fs_not_found",
            Self::SystemFsOperationFailed => "system_fs_operation_failed",
            Self::SystemFsUnavailable => "system_fs_unavailable",
            Self::SystemFsUnsupported => "system_fs_unsupported",
        }
    }

    /// Maps this sanitized error code to an HTTP status code for protocol and stream responses.
    #[must_use]
    pub const fn http_status_code(&self) -> u16 {
        match self.code().as_bytes() {
            b"core_plugin_hash_mismatch"
            | b"core_plugin_not_whitelisted"
            | b"host_permission_approval_required"
            | b"path_excluded"
            | b"plugin_disabled"
            | b"plugin_permission_denied" => 403,
            b"file_not_found"
            | b"plugin_asset_not_found"
            | b"plugin_not_found"
            | b"system_fs_not_found" => 404,
            b"stale_vault_epoch" => 409,
            b"binary_file_too_large"
            | b"plugin_asset_too_large"
            | b"raw_text_file_too_large"
            | b"thumbnail_too_large" => 413,
            b"preview_unavailable" | b"thumbnail_unsupported_type" => 422,
            b"invalid_plugin_relative_path"
            | b"invalid_relative_vault_path"
            | b"invalid_thumbnail_bucket"
            | b"system_fs_invalid_path"
            | b"vault_not_open" => 400,
            b"thumbnail_invalid_output"
            | b"thumbnail_os_backend_failed"
            | b"thumbnail_provider_failed" => 502,
            b"system_fs_unavailable" | b"thumbnail_os_backend_unavailable" => 503,
            b"thumbnail_timeout" => 504,
            _ => 500,
        }
    }

    /// Returns a sanitized Sentence-case message safe to expose to the frontend.
    #[must_use]
    pub const fn public_message(&self) -> &'static str {
        match self {
            Self::ClipboardImageTooLarge => "Clipboard image exceeds the maximum allowed size.",
            Self::ClipboardReadFailed => "Could not read the system clipboard.",
            Self::ClipboardTextTooLarge => "Clipboard text exceeds the maximum allowed size.",
            Self::ClipboardWriteFailed => "Could not write to the system clipboard.",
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
            Self::InvalidClipboardFiles => {
                "Clipboard file paths are invalid, missing, or exceed allowed limits."
            }
            Self::InvalidClipboardImage => "Clipboard image payload is not a valid PNG image.",
            Self::InvalidClipboardText => "Clipboard text contains unsupported NUL characters.",
            Self::InvalidServerBindAddress => {
                "Server bind address must be a valid IP:port or localhost:port socket address."
            }
            Self::OsLaunchFailed => "Could not launch the requested desktop application or terminal.",
            Self::ScreenshotCaptureFailed => "Could not capture the Stratomicon window screenshot.",
            Self::ScreenshotUnavailable => {
                "Window screenshot capture is not supported in this environment."
            }
            Self::ServerStartFailed => {
                "Could not start the embedded HTTP and MCP server on the configured address."
            }
            Self::ServerUnavailableOnMobile => {
                "Embedded HTTP and MCP server is not available on mobile devices."
            }
            Self::StateUnavailable => "Application state is unavailable.",
            Self::SystemFsConflict => "Target path already exists or conflicts with an existing entry.",
            Self::SystemFsDeviceBusy => {
                "Device is currently in use and cannot be unmounted or ejected."
            }
            Self::SystemFsInvalidPath => {
                "Filesystem path or name contains invalid, forbidden, or unsupported characters."
            }
            Self::SystemFsJobCancelled => "Filesystem operation was cancelled.",
            Self::SystemFsNotFound => "Requested filesystem path was not found.",
            Self::SystemFsOperationFailed => "System filesystem operation failed.",
            Self::SystemFsUnavailable => {
                "Desktop system filesystem access is not available on this platform."
            }
            Self::SystemFsUnsupported => {
                "Requested system filesystem action is not supported on this operating system."
            }
        }
    }

    /// Returns a sanitized Sentence-case message including safe parse locations such as line numbers.
    #[must_use]
    pub fn sanitized_message(&self) -> String {
        match self {
            Self::ClipboardImageTooLarge
            | Self::ClipboardReadFailed
            | Self::ClipboardTextTooLarge
            | Self::ClipboardWriteFailed
            | Self::ExternalOpenFailed
            | Self::ExternalOpenUnsupported
            | Self::FilePickerUnavailable
            | Self::FolderPickerUnavailable
            | Self::InvalidClipboardFiles
            | Self::InvalidClipboardImage
            | Self::InvalidClipboardText
            | Self::InvalidServerBindAddress
            | Self::OsLaunchFailed
            | Self::ScreenshotCaptureFailed
            | Self::ScreenshotUnavailable
            | Self::ServerStartFailed
            | Self::ServerUnavailableOnMobile
            | Self::StateUnavailable
            | Self::SystemFsConflict
            | Self::SystemFsDeviceBusy
            | Self::SystemFsInvalidPath
            | Self::SystemFsJobCancelled
            | Self::SystemFsNotFound
            | Self::SystemFsOperationFailed
            | Self::SystemFsUnavailable
            | Self::SystemFsUnsupported => self.public_message().to_owned(),
            Self::Core(error) => error.to_string(),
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
            Self::ClipboardImageTooLarge
            | Self::ClipboardReadFailed
            | Self::ClipboardTextTooLarge
            | Self::ClipboardWriteFailed
            | Self::ExternalOpenFailed
            | Self::ExternalOpenUnsupported
            | Self::FilePickerUnavailable
            | Self::FolderPickerUnavailable
            | Self::InvalidClipboardFiles
            | Self::InvalidClipboardImage
            | Self::InvalidClipboardText
            | Self::InvalidServerBindAddress
            | Self::OsLaunchFailed
            | Self::ScreenshotCaptureFailed
            | Self::ScreenshotUnavailable
            | Self::ServerStartFailed
            | Self::ServerUnavailableOnMobile
            | Self::StateUnavailable
            | Self::SystemFsConflict
            | Self::SystemFsDeviceBusy
            | Self::SystemFsInvalidPath
            | Self::SystemFsJobCancelled
            | Self::SystemFsNotFound
            | Self::SystemFsOperationFailed
            | Self::SystemFsUnavailable
            | Self::SystemFsUnsupported => None,
            Self::Core(error) => Some(error),
        }
    }
}

impl From<CoreBridgeError> for IpcError {
    fn from(error: CoreBridgeError) -> Self {
        match error {
            CoreBridgeError::Core(core_error) => Self::Core(core_error),
            CoreBridgeError::StateUnavailable => Self::StateUnavailable,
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
        let payload = match self {
            Self::Core(core_error) => ErrorEnvelopeDto::from_core_error(core_error),
            _ => ErrorEnvelopeDto::new(self.code(), self.sanitized_message()),
        };
        payload.serialize(serializer)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use stratomicon_protocol::load_api_contract;

    use super::*;

    #[test]
    fn all_ipc_error_codes_are_declared_in_api_contract() {
        let contract = load_api_contract().expect("load api-contract.json");
        let declared: BTreeSet<&str> = contract
            .error_codes
            .iter()
            .map(|entry| entry.code.as_str())
            .collect();

        let variants = [
            IpcError::ClipboardImageTooLarge,
            IpcError::ClipboardReadFailed,
            IpcError::ClipboardTextTooLarge,
            IpcError::ClipboardWriteFailed,
            IpcError::ExternalOpenFailed,
            IpcError::ExternalOpenUnsupported,
            IpcError::FilePickerUnavailable,
            IpcError::FolderPickerUnavailable,
            IpcError::InvalidClipboardFiles,
            IpcError::InvalidClipboardImage,
            IpcError::InvalidClipboardText,
            IpcError::InvalidServerBindAddress,
            IpcError::OsLaunchFailed,
            IpcError::ScreenshotCaptureFailed,
            IpcError::ScreenshotUnavailable,
            IpcError::ServerStartFailed,
            IpcError::ServerUnavailableOnMobile,
            IpcError::StateUnavailable,
            IpcError::SystemFsConflict,
            IpcError::SystemFsDeviceBusy,
            IpcError::SystemFsInvalidPath,
            IpcError::SystemFsJobCancelled,
            IpcError::SystemFsNotFound,
            IpcError::SystemFsOperationFailed,
            IpcError::SystemFsUnavailable,
            IpcError::SystemFsUnsupported,
        ];
        for variant in variants {
            let code = variant.code();
            assert!(
                declared.contains(code),
                "IpcError code `{code}` missing from api-contract.json errorCodes"
            );
        }
    }
}
