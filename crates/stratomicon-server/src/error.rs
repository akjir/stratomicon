// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Typed, sanitized boundary errors for `stratomicon-server`.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::io::Error as IoError;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use stratomicon_core::{CoreError, PluginError};
use stratomicon_protocol::{CoreBridgeError, ErrorEnvelopeDto};

/// JSON-RPC 2.0 error code for internal server errors.
pub const JSONRPC_INTERNAL_ERROR: i64 = -32603;

/// JSON-RPC 2.0 error code for invalid method parameters.
pub const JSONRPC_INVALID_PARAMS: i64 = -32602;

/// JSON-RPC 2.0 error code for malformed JSON-RPC request objects.
pub const JSONRPC_INVALID_REQUEST: i64 = -32600;

/// JSON-RPC 2.0 error code for unrecognized method names.
pub const JSONRPC_METHOD_NOT_FOUND: i64 = -32601;

/// JSON-RPC 2.0 error code for invalid JSON payloads.
pub const JSONRPC_PARSE_ERROR: i64 = -32700;

/// MCP application-defined error code for missing resource URIs.
pub const MCP_RESOURCE_NOT_FOUND: i64 = -32002;

/// Typed server boundary error serialized safely across HTTP and MCP responses.
#[derive(Debug)]
pub enum ServerError {
    /// Missing or invalid bearer token when authentication is enabled.
    AuthRequired,
    /// Client supplied invalid parameters or malformed request fields.
    BadRequest {
        /// Stable machine-readable error code.
        code: &'static str,
        /// Sanitized Sentence-case message.
        message: &'static str,
    },
    /// Wrapped error propagated from `stratomicon-core`.
    Core(CoreError),
    /// Opening files in desktop applications is not supported in server mode.
    ExternalOpenUnsupported,
    /// Cross-origin request failed local loopback `Origin` verification.
    ForbiddenOrigin,
    /// Request JSON body could not be parsed or missed required fields.
    InvalidJsonPayload,
    /// URL path segment contained traversal, null byte, or invalid encoding.
    InvalidPathSegment,
    /// I/O error outside core vault persistence (for example TCP listener or stdio).
    Io(IoError),
    /// Request payload exceeded configured server byte limit.
    PayloadTooLarge,
    /// Referenced MCP session identifier was not found or has been terminated.
    SessionNotFound,
    /// Concurrent Server-Sent Events subscriber limit has been reached.
    SseConnectionLimitExceeded,
    /// Shared core state lock was poisoned or unavailable.
    StateUnavailable,
    /// Requested static debug asset was not found.
    StaticAssetNotFound,
    /// Remote HTTP or MCP active-vault switching is disabled while the desktop app owns the process.
    VaultSwitchLockedByApp,
}

impl ServerError {
    /// Returns a stable machine-readable error code safe to expose to clients.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::AuthRequired => "unauthorized",
            Self::BadRequest { code, .. } => code,
            Self::Core(error) => error.code(),
            Self::ExternalOpenUnsupported => "external_open_unsupported",
            Self::ForbiddenOrigin => "forbidden_origin",
            Self::InvalidJsonPayload => "invalid_json_payload",
            Self::InvalidPathSegment => "invalid_path_segment",
            Self::Io(_) => "server_io_error",
            Self::PayloadTooLarge => "payload_too_large",
            Self::SessionNotFound => "mcp_session_not_found",
            Self::SseConnectionLimitExceeded => "sse_connection_limit_exceeded",
            Self::StateUnavailable => "state_unavailable",
            Self::StaticAssetNotFound => "not_found",
            Self::VaultSwitchLockedByApp => "vault_switch_locked_by_app",
        }
    }

    /// Returns a sanitized Sentence-case message safe to expose to clients.
    #[must_use]
    pub const fn public_message(&self) -> &'static str {
        match self {
            Self::AuthRequired => "Valid bearer authentication token is required.",
            Self::BadRequest { message, .. } => message,
            Self::Core(error) => error.public_message(),
            Self::ExternalOpenUnsupported => {
                "Opening files externally is not supported in server mode."
            }
            Self::ForbiddenOrigin => "Request origin is not permitted by local loopback policy.",
            Self::InvalidJsonPayload => "Request body must contain valid JSON matching the schema.",
            Self::InvalidPathSegment => "Request path contains an invalid or forbidden segment.",
            Self::Io(_) => "Server I/O operation failed.",
            Self::PayloadTooLarge => "Request payload exceeds the maximum permitted byte limit.",
            Self::SessionNotFound => "MCP session identifier was not found.",
            Self::SseConnectionLimitExceeded => {
                "Maximum concurrent event stream connections reached."
            }
            Self::StateUnavailable => "Server state is unavailable.",
            Self::StaticAssetNotFound => "Requested asset was not found.",
            Self::VaultSwitchLockedByApp => {
                "Active vault switching via HTTP or MCP is disabled while the desktop app is running."
            }
        }
    }

    /// Returns a sanitized message including safe domain diagnostics such as `.nom` line numbers.
    #[must_use]
    pub fn sanitized_message(&self) -> String {
        match self {
            Self::Core(error) => error.to_string(),
            Self::AuthRequired
            | Self::BadRequest { .. }
            | Self::ExternalOpenUnsupported
            | Self::ForbiddenOrigin
            | Self::InvalidJsonPayload
            | Self::InvalidPathSegment
            | Self::Io(_)
            | Self::PayloadTooLarge
            | Self::SessionNotFound
            | Self::SseConnectionLimitExceeded
            | Self::StateUnavailable
            | Self::StaticAssetNotFound
            | Self::VaultSwitchLockedByApp => self.public_message().to_owned(),
        }
    }

    /// Maps this error variant to an appropriate HTTP status code.
    #[must_use]
    pub const fn status_code(&self) -> StatusCode {
        match self {
            Self::AuthRequired => StatusCode::UNAUTHORIZED,
            Self::BadRequest { .. } | Self::InvalidJsonPayload | Self::InvalidPathSegment => {
                StatusCode::BAD_REQUEST
            }
            Self::Core(error) => status_code_for_core_error(error),
            Self::ExternalOpenUnsupported => StatusCode::NOT_IMPLEMENTED,
            Self::ForbiddenOrigin => StatusCode::FORBIDDEN,
            Self::Io(_) | Self::StateUnavailable => StatusCode::INTERNAL_SERVER_ERROR,
            Self::PayloadTooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            Self::SessionNotFound | Self::StaticAssetNotFound => StatusCode::NOT_FOUND,
            Self::SseConnectionLimitExceeded => StatusCode::SERVICE_UNAVAILABLE,
            Self::VaultSwitchLockedByApp => StatusCode::CONFLICT,
        }
    }
}

impl Display for ServerError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter.write_str(&self.sanitized_message())
    }
}

impl Error for ServerError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Core(error) => Some(error),
            Self::Io(error) => Some(error),
            Self::AuthRequired
            | Self::BadRequest { .. }
            | Self::ExternalOpenUnsupported
            | Self::ForbiddenOrigin
            | Self::InvalidJsonPayload
            | Self::InvalidPathSegment
            | Self::PayloadTooLarge
            | Self::SessionNotFound
            | Self::SseConnectionLimitExceeded
            | Self::StateUnavailable
            | Self::StaticAssetNotFound
            | Self::VaultSwitchLockedByApp => None,
        }
    }
}

impl From<CoreBridgeError> for ServerError {
    fn from(error: CoreBridgeError) -> Self {
        match error {
            CoreBridgeError::Core(core_error) => Self::Core(core_error),
            CoreBridgeError::StateUnavailable => Self::StateUnavailable,
        }
    }
}

impl From<CoreError> for ServerError {
    fn from(error: CoreError) -> Self {
        Self::Core(error)
    }
}

impl From<IoError> for ServerError {
    fn from(error: IoError) -> Self {
        Self::Io(error)
    }
}

impl IntoResponse for ServerError {
    fn into_response(self) -> Response {
        let status = self.status_code();
        let payload = ErrorEnvelopeDto {
            code: self.code(),
            message: self.sanitized_message(),
        };
        (status, Json(payload)).into_response()
    }
}

/// Typed JSON-RPC 2.0 error returned by MCP tool, resource, and prompt handlers.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct McpRpcError {
    /// JSON-RPC 2.0 or MCP application error code.
    pub code: i64,
    /// Sanitized Sentence-case diagnostic message.
    pub message: String,
}

impl McpRpcError {
    /// Constructs a typed MCP JSON-RPC error with `code` and sanitized `message`.
    #[must_use]
    pub(crate) fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    /// Maps a [`ServerError`] from a resource or prompt call to an MCP JSON-RPC error, preserving
    /// internal and state-unavailability failures as [`JSONRPC_INTERNAL_ERROR`].
    #[must_use]
    pub(crate) fn from_resource_error(error: &ServerError) -> Self {
        let code = match error {
            ServerError::Core(CoreError::IndexFailure(_) | CoreError::Io(_))
            | ServerError::Io(_)
            | ServerError::StateUnavailable => JSONRPC_INTERNAL_ERROR,
            ServerError::BadRequest { .. }
            | ServerError::InvalidJsonPayload
            | ServerError::InvalidPathSegment => JSONRPC_INVALID_PARAMS,
            _ => MCP_RESOURCE_NOT_FOUND,
        };
        Self::new(code, error.sanitized_message())
    }
}

/// Maps access, lookup, and conflict [`CoreError`] variants to HTTP status codes.
const fn core_error_access_or_resource_status(error: &CoreError) -> Option<StatusCode> {
    match error {
        CoreError::ConfigScopeForbidden => Some(StatusCode::FORBIDDEN),
        CoreError::EntityNotFound
        | CoreError::FileNotFound
        | CoreError::FolderNotFound
        | CoreError::VaultNotFound => Some(StatusCode::NOT_FOUND),
        CoreError::DuplicateEntityId
        | CoreError::FolderAlreadyExists
        | CoreError::FolderNotEmpty
        | CoreError::StaleVaultEpoch
        | CoreError::TargetPathExists
        | CoreError::TargetPathIsFile => Some(StatusCode::CONFLICT),
        _ => None,
    }
}

/// Maps size-limit, runtime, and delegated plugin [`CoreError`] variants to HTTP status codes.
const fn core_error_limit_or_runtime_status(error: &CoreError) -> Option<StatusCode> {
    match error {
        CoreError::ConfigFileTooLarge { .. }
        | CoreError::ConfigValueTooLarge { .. }
        | CoreError::NomFileTooLarge { .. }
        | CoreError::RawTextFileTooLarge { .. }
        | CoreError::VaultFileLimitExceeded { .. }
        | CoreError::VaultLimitExceeded { .. }
        | CoreError::VaultPathTooLong { .. } => Some(StatusCode::PAYLOAD_TOO_LARGE),
        CoreError::EventSubscriberLimitExceeded { .. } => Some(StatusCode::SERVICE_UNAVAILABLE),
        CoreError::IndexFailure(_) | CoreError::Io(_) => Some(StatusCode::INTERNAL_SERVER_ERROR),
        CoreError::Plugin(plugin_error) => Some(status_code_for_plugin_error(plugin_error)),
        _ => None,
    }
}

/// Maps access, lookup, and conflict [`PluginError`] variants to HTTP status codes.
const fn plugin_error_access_or_not_found_status(error: &PluginError) -> Option<StatusCode> {
    match error {
        PluginError::AssetNotFound
        | PluginError::PluginNotFound
        | PluginError::RulesetFileNotFound { .. }
        | PluginError::SeedFileNotFound { .. } => Some(StatusCode::NOT_FOUND),
        PluginError::DuplicatePluginId => Some(StatusCode::CONFLICT),
        PluginError::CorePluginHashMismatch
        | PluginError::CorePluginNotWhitelisted
        | PluginError::HostPermissionApprovalRequired { .. }
        | PluginError::PermissionDenied { .. }
        | PluginError::PluginDisabled
        | PluginError::RequiredPluginCannotBeDisabled
        | PluginError::WasmApprovalRequired
        | PluginError::WasmDisabled => Some(StatusCode::FORBIDDEN),
        _ => None,
    }
}

/// Maps size-limit and runtime [`PluginError`] variants to HTTP status codes.
const fn plugin_error_limit_or_runtime_status(error: &PluginError) -> Option<StatusCode> {
    match error {
        PluginError::ArchiveTooLarge { .. }
        | PluginError::AssetTooLarge { .. }
        | PluginError::ManifestFileTooLarge { .. }
        | PluginError::RulesetFileTooLarge { .. }
        | PluginError::SeedFileTooLarge { .. }
        | PluginError::WasmModuleTooLarge { .. }
        | PluginError::WasmPayloadTooLarge { .. } => Some(StatusCode::PAYLOAD_TOO_LARGE),
        PluginError::Io(_)
        | PluginError::WasmExecutionFailed { .. }
        | PluginError::WasmRuntimeUnavailable => Some(StatusCode::INTERNAL_SERVER_ERROR),
        _ => None,
    }
}

/// Maps a [`CoreError`] variant to a semantic HTTP status code.
const fn status_code_for_core_error(error: &CoreError) -> StatusCode {
    if let Some(status) = core_error_access_or_resource_status(error) {
        return status;
    }
    if let Some(status) = core_error_limit_or_runtime_status(error) {
        return status;
    }
    StatusCode::BAD_REQUEST
}

/// Maps a [`PluginError`] variant to a semantic HTTP status code.
const fn status_code_for_plugin_error(error: &PluginError) -> StatusCode {
    if let Some(status) = plugin_error_access_or_not_found_status(error) {
        return status;
    }
    if let Some(status) = plugin_error_limit_or_runtime_status(error) {
        return status;
    }
    StatusCode::BAD_REQUEST
}

#[cfg(test)]
mod tests {
    use std::io::ErrorKind;

    use stratomicon_core::PluginError;

    use super::*;

    fn assert_core_error_variants_classified(error: &CoreError) -> StatusCode {
        match error {
            CoreError::ConfigScopeForbidden => StatusCode::FORBIDDEN,
            CoreError::EntityNotFound
            | CoreError::FileNotFound
            | CoreError::FolderNotFound
            | CoreError::VaultNotFound => StatusCode::NOT_FOUND,
            CoreError::DuplicateEntityId
            | CoreError::FolderAlreadyExists
            | CoreError::FolderNotEmpty
            | CoreError::StaleVaultEpoch
            | CoreError::TargetPathExists
            | CoreError::TargetPathIsFile => StatusCode::CONFLICT,
            CoreError::ConfigFileTooLarge { .. }
            | CoreError::ConfigValueTooLarge { .. }
            | CoreError::NomFileTooLarge { .. }
            | CoreError::RawTextFileTooLarge { .. }
            | CoreError::VaultFileLimitExceeded { .. }
            | CoreError::VaultLimitExceeded { .. }
            | CoreError::VaultPathTooLong { .. } => StatusCode::PAYLOAD_TOO_LARGE,
            CoreError::EventSubscriberLimitExceeded { .. } => StatusCode::SERVICE_UNAVAILABLE,
            CoreError::IndexFailure(_) | CoreError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
            CoreError::Plugin(plugin_error) => {
                assert_plugin_error_variants_classified(plugin_error)
            }
            CoreError::ConfigControlCharacter { .. }
            | CoreError::ConfigInvalidEscape { .. }
            | CoreError::ConfigInvalidKey
            | CoreError::ConfigInvalidScope
            | CoreError::ConfigInvalidValue { .. }
            | CoreError::ConfigMaxOptionsExceeded { .. }
            | CoreError::ConfigMaxScopesExceeded { .. }
            | CoreError::ConfigUnexpectedToken { .. }
            | CoreError::ConfigUnterminatedString { .. }
            | CoreError::EmptyVaultPath
            | CoreError::EntityDirectiveMismatch
            | CoreError::EntityIdMismatch
            | CoreError::FolderMoveIntoSelf
            | CoreError::InvalidFileHandlerSelection
            | CoreError::InvalidFolderName
            | CoreError::InvalidIdentifier
            | CoreError::InvalidLogLevel
            | CoreError::InvalidLogSubsystem
            | CoreError::InvalidRawTextPath
            | CoreError::InvalidRelativeFolderPath
            | CoreError::InvalidRelativeNomPath
            | CoreError::InvalidRelativeVaultPath
            | CoreError::InvalidVaultName
            | CoreError::InvalidVaultPathSegment
            | CoreError::NomBase(_)
            | CoreError::NullByteInVaultPath
            | CoreError::RawTextInvalidContent
            | CoreError::SchemaValidationFailed { .. }
            | CoreError::UnsupportedFileHandlerExtension
            | CoreError::VaultMoveIntoSelf
            | CoreError::VaultNotOpen => StatusCode::BAD_REQUEST,
        }
    }

    fn assert_plugin_error_variants_classified(error: &PluginError) -> StatusCode {
        match error {
            PluginError::AssetNotFound
            | PluginError::PluginNotFound
            | PluginError::RulesetFileNotFound { .. }
            | PluginError::SeedFileNotFound { .. } => StatusCode::NOT_FOUND,
            PluginError::DuplicatePluginId => StatusCode::CONFLICT,
            PluginError::CorePluginHashMismatch
            | PluginError::CorePluginNotWhitelisted
            | PluginError::HostPermissionApprovalRequired { .. }
            | PluginError::PermissionDenied { .. }
            | PluginError::PluginDisabled
            | PluginError::RequiredPluginCannotBeDisabled
            | PluginError::WasmApprovalRequired
            | PluginError::WasmDisabled => StatusCode::FORBIDDEN,
            PluginError::ArchiveTooLarge { .. }
            | PluginError::AssetTooLarge { .. }
            | PluginError::ManifestFileTooLarge { .. }
            | PluginError::RulesetFileTooLarge { .. }
            | PluginError::SeedFileTooLarge { .. }
            | PluginError::WasmModuleTooLarge { .. }
            | PluginError::WasmPayloadTooLarge { .. } => StatusCode::PAYLOAD_TOO_LARGE,
            PluginError::Io(_)
            | PluginError::WasmExecutionFailed { .. }
            | PluginError::WasmRuntimeUnavailable => StatusCode::INTERNAL_SERVER_ERROR,
            PluginError::InvalidArchive { .. }
            | PluginError::InvalidCommandName
            | PluginError::InvalidDirectiveNamespace
            | PluginError::InvalidIdentifier
            | PluginError::InvalidRelativePath
            | PluginError::InvalidVersion
            | PluginError::ManifestDuplicateBlock { .. }
            | PluginError::ManifestDuplicateField { .. }
            | PluginError::ManifestInvalidEntity { .. }
            | PluginError::ManifestInvalidValue { .. }
            | PluginError::ManifestLimitExceeded { .. }
            | PluginError::ManifestMaxDepthExceeded { .. }
            | PluginError::ManifestMissingField { .. }
            | PluginError::ManifestNomBase(_)
            | PluginError::ManifestUnexpectedDirective { .. }
            | PluginError::OriginMismatch
            | PluginError::RegistryLimitExceeded { .. }
            | PluginError::RulesetInvalidUtf8 { .. }
            | PluginError::SeedInvalidUtf8 { .. }
            | PluginError::UnsupportedPluginSpec { .. }
            | PluginError::WasmArtifactMissing
            | PluginError::WasmNotDeclared => StatusCode::BAD_REQUEST,
        }
    }

    fn assert_error_mapping_cases(cases: &[(ServerError, StatusCode, &str)]) {
        for (error, expected_status, expected_code) in cases {
            assert_eq!(
                error.status_code(),
                *expected_status,
                "status for {error:?}"
            );
            assert_eq!(error.code(), *expected_code, "code for {error:?}");
            if let ServerError::Core(core_error) = error {
                assert_eq!(
                    status_code_for_core_error(core_error),
                    assert_core_error_variants_classified(core_error),
                    "core error classification parity for {core_error:?}"
                );
            }
            assert!(
                !error.sanitized_message().contains("/secret/socket"),
                "sanitized message must not leak OS paths"
            );
        }
    }

    #[test]
    fn all_server_and_plugin_error_status_mappings_are_sanitized() {
        let cases = [
            (
                ServerError::AuthRequired,
                StatusCode::UNAUTHORIZED,
                "unauthorized",
            ),
            (
                ServerError::BadRequest {
                    code: "bad_param",
                    message: "Bad parameter.",
                },
                StatusCode::BAD_REQUEST,
                "bad_param",
            ),
            (
                ServerError::Core(CoreError::Plugin(PluginError::PluginNotFound)),
                StatusCode::NOT_FOUND,
                "plugin_not_found",
            ),
            (
                ServerError::Core(CoreError::Plugin(PluginError::WasmApprovalRequired)),
                StatusCode::FORBIDDEN,
                "wasm_approval_required",
            ),
            (
                ServerError::Core(CoreError::NomFileTooLarge {
                    length: 2,
                    max_length: 1,
                }),
                StatusCode::PAYLOAD_TOO_LARGE,
                "nom_file_too_large",
            ),
            (
                ServerError::Core(CoreError::SchemaValidationFailed {
                    detail: "MissingRequiredField at line 3".to_owned(),
                }),
                StatusCode::BAD_REQUEST,
                "schema_validation_failed",
            ),
            (
                ServerError::ExternalOpenUnsupported,
                StatusCode::NOT_IMPLEMENTED,
                "external_open_unsupported",
            ),
            (
                ServerError::ForbiddenOrigin,
                StatusCode::FORBIDDEN,
                "forbidden_origin",
            ),
            (
                ServerError::InvalidJsonPayload,
                StatusCode::BAD_REQUEST,
                "invalid_json_payload",
            ),
            (
                ServerError::InvalidPathSegment,
                StatusCode::BAD_REQUEST,
                "invalid_path_segment",
            ),
            (
                ServerError::Io(IoError::new(ErrorKind::PermissionDenied, "/secret/socket")),
                StatusCode::INTERNAL_SERVER_ERROR,
                "server_io_error",
            ),
            (
                ServerError::PayloadTooLarge,
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
            ),
            (
                ServerError::SessionNotFound,
                StatusCode::NOT_FOUND,
                "mcp_session_not_found",
            ),
            (
                ServerError::SseConnectionLimitExceeded,
                StatusCode::SERVICE_UNAVAILABLE,
                "sse_connection_limit_exceeded",
            ),
            (
                ServerError::StateUnavailable,
                StatusCode::INTERNAL_SERVER_ERROR,
                "state_unavailable",
            ),
            (
                ServerError::StaticAssetNotFound,
                StatusCode::NOT_FOUND,
                "not_found",
            ),
        ];

        assert_error_mapping_cases(&cases);
    }

    #[test]
    fn file_handler_core_errors_map_to_bad_request() {
        let cases = [
            (
                ServerError::Core(CoreError::InvalidFileHandlerSelection),
                "invalid_file_handler_selection",
            ),
            (
                ServerError::Core(CoreError::UnsupportedFileHandlerExtension),
                "unsupported_file_handler_extension",
            ),
        ];

        for (error, expected_code) in cases {
            assert_eq!(error.status_code(), StatusCode::BAD_REQUEST);
            assert_eq!(error.code(), expected_code);
        }
    }

    #[test]
    fn folder_rename_core_errors_map_to_semantic_http_statuses() {
        let cases = [
            (
                ServerError::Core(CoreError::FolderAlreadyExists),
                StatusCode::CONFLICT,
                "folder_already_exists",
            ),
            (
                ServerError::Core(CoreError::FolderMoveIntoSelf),
                StatusCode::BAD_REQUEST,
                "folder_move_into_self",
            ),
            (
                ServerError::Core(CoreError::FolderNotEmpty),
                StatusCode::CONFLICT,
                "folder_not_empty",
            ),
            (
                ServerError::Core(CoreError::TargetPathIsFile),
                StatusCode::CONFLICT,
                "target_path_is_file",
            ),
            (
                ServerError::Core(CoreError::FolderNotFound),
                StatusCode::NOT_FOUND,
                "folder_not_found",
            ),
            (
                ServerError::Core(CoreError::InvalidFolderName),
                StatusCode::BAD_REQUEST,
                "invalid_folder_name",
            ),
        ];

        for (error, expected_status, expected_code) in cases {
            assert_eq!(error.status_code(), expected_status);
            assert_eq!(error.code(), expected_code);
        }
    }

    #[test]
    fn mcp_rpc_error_preserves_internal_state_errors_without_collapsing_to_not_found() {
        let state_err = McpRpcError::from_resource_error(&ServerError::StateUnavailable);
        assert_eq!(state_err.code, JSONRPC_INTERNAL_ERROR);

        let io_err =
            McpRpcError::from_resource_error(&ServerError::Io(IoError::other("disk failure")));
        assert_eq!(io_err.code, JSONRPC_INTERNAL_ERROR);

        let core_io_err = McpRpcError::from_resource_error(&ServerError::Core(CoreError::Io(
            IoError::new(ErrorKind::PermissionDenied, "denied"),
        )));
        assert_eq!(core_io_err.code, JSONRPC_INTERNAL_ERROR);

        let invalid_path = McpRpcError::from_resource_error(&ServerError::InvalidPathSegment);
        assert_eq!(invalid_path.code, JSONRPC_INVALID_PARAMS);

        let missing =
            McpRpcError::from_resource_error(&ServerError::Core(CoreError::EntityNotFound));
        assert_eq!(missing.code, MCP_RESOURCE_NOT_FOUND);
    }
}
