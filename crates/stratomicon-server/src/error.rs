// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Typed, sanitized boundary errors for `stratomicon-server`.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::io::Error as IoError;

use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::{json, Value as JsonValue};
use stratomicon_core::{CoreError, PluginError};
use stratomicon_protocol::{CoreBridgeError, ErrorEnvelopeDto};

/// JSON-RPC 2.0 error code for internal server errors.
pub const JSONRPC_INTERNAL_ERROR: i64 = -32603;

/// JSON-RPC 2.0 error code for invalid method parameters (including resource-not-found per MCP `2026-07-28`).
pub const JSONRPC_INVALID_PARAMS: i64 = -32602;

/// JSON-RPC 2.0 error code for malformed JSON-RPC request objects.
pub const JSONRPC_INVALID_REQUEST: i64 = -32600;

/// JSON-RPC 2.0 error code for unrecognized or unimplemented method names.
pub const JSONRPC_METHOD_NOT_FOUND: i64 = -32601;

/// JSON-RPC 2.0 error code for invalid JSON payloads.
pub const JSONRPC_PARSE_ERROR: i64 = -32700;

/// MCP `2026-07-28` error code for missing, malformed, or mismatched Streamable HTTP headers.
pub const MCP_HEADER_MISMATCH: i64 = -32020;

/// MCP `2026-07-28` reserved error code for missing required client capabilities.
pub const MCP_MISSING_REQUIRED_CLIENT_CAPABILITY: i64 = -32021;

/// MCP `2026-07-28` error code for unsupported requested protocol versions.
pub const MCP_UNSUPPORTED_PROTOCOL_VERSION: i64 = -32022;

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
    /// Incoming `Host` header failed local loopback DNS-rebinding protection (`421`).
    ForbiddenHost,
    /// Cross-origin request failed local loopback `Origin` verification (`403`).
    ForbiddenOrigin,
    /// Request JSON body could not be parsed or missed required fields.
    InvalidJsonPayload,
    /// URL path segment contained traversal, null byte, or invalid encoding.
    InvalidPathSegment,
    /// I/O error outside core vault persistence (for example TCP listener or stdio).
    Io(IoError),
    /// Incoming `Accept` header excludes `application/json` (`406`).
    NotAcceptable,
    /// Request payload exceeded configured server byte limit (`413`).
    PayloadTooLarge,
    /// Modifying plugin trust or host-permission policy via HTTP is disabled while embedded in the desktop app (`409`).
    PluginPolicyLockedByApp,
    /// Reading the incoming HTTP request body exceeded the server timeout (`408`).
    RequestTimeout,
    /// Concurrent Server-Sent Events subscriber limit has been reached (`503`).
    SseConnectionLimitExceeded,
    /// Shared core state lock was poisoned or unavailable (`500`).
    StateUnavailable,
    /// Requested static debug asset or disabled MCP route was not found (`404`).
    StaticAssetNotFound,
    /// Incoming `Content-Type` header is missing, non-JSON, or uses a non-UTF-8 charset (`415`).
    UnsupportedMediaType,
    /// Modifying `core.excluded_paths` via HTTP is disabled while the desktop app owns the process.
    VaultExclusionsLockedByApp,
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
            Self::ForbiddenHost => "forbidden_host",
            Self::ForbiddenOrigin => "forbidden_origin",
            Self::InvalidJsonPayload => "invalid_json_payload",
            Self::InvalidPathSegment => "invalid_path_segment",
            Self::Io(_) => "server_io_error",
            Self::NotAcceptable => "not_acceptable",
            Self::PayloadTooLarge => "payload_too_large",
            Self::PluginPolicyLockedByApp => "plugin_policy_locked_by_app",
            Self::RequestTimeout => "request_timeout",
            Self::SseConnectionLimitExceeded => "sse_connection_limit_exceeded",
            Self::StateUnavailable => "state_unavailable",
            Self::StaticAssetNotFound => "not_found",
            Self::UnsupportedMediaType => "unsupported_media_type",
            Self::VaultExclusionsLockedByApp => "vault_exclusions_locked_by_app",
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
            Self::ForbiddenHost => "Request host is not permitted by local loopback policy.",
            Self::ForbiddenOrigin => "Request origin is not permitted by local loopback policy.",
            Self::InvalidJsonPayload => "Request body must contain valid JSON matching the schema.",
            Self::InvalidPathSegment => "Request path contains an invalid or forbidden segment.",
            Self::Io(_) => "Server I/O operation failed.",
            Self::NotAcceptable => "Request Accept header must permit application/json.",
            Self::PayloadTooLarge => "Request payload exceeds the maximum permitted byte limit.",
            Self::PluginPolicyLockedByApp => {
                "Modifying plugin trust or host-permission policy via HTTP is disabled while the desktop app is running."
            }
            Self::RequestTimeout => "Timed out while reading HTTP request body.",
            Self::SseConnectionLimitExceeded => {
                "Maximum concurrent event stream connections reached."
            }
            Self::StateUnavailable => "Server state is unavailable.",
            Self::StaticAssetNotFound => "Requested asset was not found.",
            Self::UnsupportedMediaType => {
                "Request Content-Type must be application/json with UTF-8 encoding."
            }
            Self::VaultExclusionsLockedByApp => {
                "Modifying vault path exclusions via HTTP is disabled while the desktop app is running."
            }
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
            | Self::ForbiddenHost
            | Self::ForbiddenOrigin
            | Self::InvalidJsonPayload
            | Self::InvalidPathSegment
            | Self::Io(_)
            | Self::NotAcceptable
            | Self::PayloadTooLarge
            | Self::PluginPolicyLockedByApp
            | Self::RequestTimeout
            | Self::SseConnectionLimitExceeded
            | Self::StateUnavailable
            | Self::StaticAssetNotFound
            | Self::UnsupportedMediaType
            | Self::VaultExclusionsLockedByApp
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
            Self::ForbiddenHost => StatusCode::MISDIRECTED_REQUEST,
            Self::ForbiddenOrigin => StatusCode::FORBIDDEN,
            Self::Io(_) | Self::StateUnavailable => StatusCode::INTERNAL_SERVER_ERROR,
            Self::NotAcceptable => StatusCode::NOT_ACCEPTABLE,
            Self::PayloadTooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            Self::RequestTimeout => StatusCode::REQUEST_TIMEOUT,
            Self::SseConnectionLimitExceeded => StatusCode::SERVICE_UNAVAILABLE,
            Self::StaticAssetNotFound => StatusCode::NOT_FOUND,
            Self::UnsupportedMediaType => StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Self::PluginPolicyLockedByApp
            | Self::VaultExclusionsLockedByApp
            | Self::VaultSwitchLockedByApp => StatusCode::CONFLICT,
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
            | Self::ForbiddenHost
            | Self::ForbiddenOrigin
            | Self::InvalidJsonPayload
            | Self::InvalidPathSegment
            | Self::NotAcceptable
            | Self::PayloadTooLarge
            | Self::PluginPolicyLockedByApp
            | Self::RequestTimeout
            | Self::SseConnectionLimitExceeded
            | Self::StateUnavailable
            | Self::StaticAssetNotFound
            | Self::UnsupportedMediaType
            | Self::VaultExclusionsLockedByApp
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
        let payload = match &self {
            Self::Core(core_error) => ErrorEnvelopeDto::from_core_error(core_error),
            _ => ErrorEnvelopeDto::new(self.code(), self.sanitized_message()),
        };
        (status, Json(payload)).into_response()
    }
}

/// Typed JSON-RPC 2.0 error returned by MCP tool, resource, and prompt handlers.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct McpRpcError {
    /// JSON-RPC 2.0 or MCP `2026-07-28` error code.
    pub code: i64,
    /// Optional structured JSON error `data` object.
    pub data: Option<JsonValue>,
    /// Sanitized Sentence-case diagnostic message.
    pub message: String,
}

impl McpRpcError {
    /// Constructs a typed MCP JSON-RPC error with `code`, sanitized `message`, and no `data`.
    #[must_use]
    pub(crate) fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            data: None,
            message: message.into(),
        }
    }

    /// Constructs a typed MCP JSON-RPC error carrying structured `data`.
    #[must_use]
    pub(crate) fn with_data(code: i64, message: impl Into<String>, data: JsonValue) -> Self {
        Self {
            code,
            data: Some(data),
            message: message.into(),
        }
    }

    /// Maps a [`ServerError`] from a prompt call to `-32603` (internal) or `-32602` (invalid params).
    #[must_use]
    pub(crate) fn from_prompt_error(error: &ServerError) -> Self {
        let code = if is_internal_mcp_server_error(error) {
            JSONRPC_INTERNAL_ERROR
        } else {
            JSONRPC_INVALID_PARAMS
        };
        Self::new(code, error.sanitized_message())
    }

    /// Maps a [`ServerError`] from a resource call to `-32603` (internal) or `-32602` with optional
    /// `data: { "uri": ... }` per MCP `2026-07-28` (never emitting retired `-32002`).
    #[must_use]
    pub(crate) fn from_resource_error(error: &ServerError, requested_uri: Option<&str>) -> Self {
        if is_internal_mcp_server_error(error) {
            return Self::new(JSONRPC_INTERNAL_ERROR, error.sanitized_message());
        }
        match requested_uri {
            Some(uri) => Self::with_data(
                JSONRPC_INVALID_PARAMS,
                error.sanitized_message(),
                json!({ "uri": uri }),
            ),
            None => Self::new(JSONRPC_INVALID_PARAMS, error.sanitized_message()),
        }
    }
}

/// Returns true when `error` represents an internal storage, index, or lock failure (`-32603`).
const fn is_internal_mcp_server_error(error: &ServerError) -> bool {
    matches!(
        error,
        ServerError::Core(
            CoreError::IndexDegraded
                | CoreError::IndexFailure(_)
                | CoreError::Io(_)
                | CoreError::SyncStoreCorrupt
        ) | ServerError::Io(_)
            | ServerError::StateUnavailable
    )
}

/// Maps access, lookup, and conflict [`CoreError`] variants to HTTP status codes.
const fn core_error_access_or_resource_status(error: &CoreError) -> Option<StatusCode> {
    match error {
        CoreError::ConfigScopeForbidden | CoreError::PathExcluded => Some(StatusCode::FORBIDDEN),
        CoreError::BlockNotFound
        | CoreError::ChangeGroupNotFound
        | CoreError::EntityNotFound
        | CoreError::FieldNotFound
        | CoreError::FileNotFound
        | CoreError::FolderNotFound
        | CoreError::HistoryEntryNotFound
        | CoreError::SyncConflictNotFound
        | CoreError::VaultNotFound => Some(StatusCode::NOT_FOUND),
        CoreError::ChangeGroupAlreadyFinished
        | CoreError::ChangeGroupCancelled
        | CoreError::DuplicateEntityId
        | CoreError::FolderAlreadyExists
        | CoreError::FolderNotEmpty
        | CoreError::LogDirectoryNotConfigured
        | CoreError::RevisionConflict { .. }
        | CoreError::StaleVaultEpoch
        | CoreError::SyncConflictPayloadUnavailable
        | CoreError::SyncInProgress
        | CoreError::SyncNotConfigured
        | CoreError::SyncPublishConflict
        | CoreError::TargetPathExists
        | CoreError::TargetPathIsFile => Some(StatusCode::CONFLICT),
        _ => None,
    }
}

/// Maps size-limit, runtime, and delegated plugin [`CoreError`] variants to HTTP status codes.
const fn core_error_limit_or_runtime_status(error: &CoreError) -> Option<StatusCode> {
    match error {
        CoreError::BinaryFileTooLarge { .. }
        | CoreError::CacheEntryTooLarge { .. }
        | CoreError::CacheQuotaExceeded { .. }
        | CoreError::ConfigFileTooLarge { .. }
        | CoreError::ConfigValueTooLarge { .. }
        | CoreError::ContextMenusTooLarge { .. }
        | CoreError::NomFileTooLarge { .. }
        | CoreError::PluginSecretLimitExceeded { .. }
        | CoreError::RawTextFileTooLarge { .. }
        | CoreError::ThumbnailTooLarge { .. }
        | CoreError::VaultFileLimitExceeded { .. }
        | CoreError::VaultLimitExceeded { .. }
        | CoreError::VaultPathTooLong { .. }
        | CoreError::WorkspaceStateTooLarge { .. } => Some(StatusCode::PAYLOAD_TOO_LARGE),
        CoreError::PreviewUnavailable | CoreError::ThumbnailUnsupportedType => {
            Some(StatusCode::UNPROCESSABLE_ENTITY)
        }
        CoreError::SyncAuthFailed
        | CoreError::ThumbnailInvalidOutput
        | CoreError::ThumbnailOsBackendFailed { .. }
        | CoreError::ThumbnailProviderFailed { .. } => Some(StatusCode::BAD_GATEWAY),
        CoreError::ChangeGroupLimitExceeded { .. }
        | CoreError::EventSubscriberLimitExceeded { .. }
        | CoreError::IndexDegraded
        | CoreError::SyncRemoteUnavailable { .. }
        | CoreError::ThumbnailOsBackendUnavailable { .. } => Some(StatusCode::SERVICE_UNAVAILABLE),
        CoreError::ThumbnailTimeout => Some(StatusCode::GATEWAY_TIMEOUT),
        CoreError::HistorySnapshotCorrupt
        | CoreError::IndexFailure(_)
        | CoreError::Io(_)
        | CoreError::SyncStoreCorrupt => Some(StatusCode::INTERNAL_SERVER_ERROR),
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
        | PluginError::SeedFileNotFound { .. }
        | PluginError::ViewFileNotFound { .. } => Some(StatusCode::NOT_FOUND),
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
        | PluginError::ViewFileTooLarge { .. }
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
            CoreError::ConfigScopeForbidden | CoreError::PathExcluded => StatusCode::FORBIDDEN,
            CoreError::BlockNotFound
            | CoreError::ChangeGroupNotFound
            | CoreError::EntityNotFound
            | CoreError::FieldNotFound
            | CoreError::FileNotFound
            | CoreError::FolderNotFound
            | CoreError::HistoryEntryNotFound
            | CoreError::SyncConflictNotFound
            | CoreError::VaultNotFound => StatusCode::NOT_FOUND,
            CoreError::ChangeGroupAlreadyFinished
            | CoreError::ChangeGroupCancelled
            | CoreError::DuplicateEntityId
            | CoreError::FolderAlreadyExists
            | CoreError::FolderNotEmpty
            | CoreError::LogDirectoryNotConfigured
            | CoreError::RevisionConflict { .. }
            | CoreError::StaleVaultEpoch
            | CoreError::SyncConflictPayloadUnavailable
            | CoreError::SyncInProgress
            | CoreError::SyncNotConfigured
            | CoreError::SyncPublishConflict
            | CoreError::TargetPathExists
            | CoreError::TargetPathIsFile => StatusCode::CONFLICT,
            CoreError::BinaryFileTooLarge { .. }
            | CoreError::CacheEntryTooLarge { .. }
            | CoreError::CacheQuotaExceeded { .. }
            | CoreError::ConfigFileTooLarge { .. }
            | CoreError::ConfigValueTooLarge { .. }
            | CoreError::ContextMenusTooLarge { .. }
            | CoreError::NomFileTooLarge { .. }
            | CoreError::PluginSecretLimitExceeded { .. }
            | CoreError::RawTextFileTooLarge { .. }
            | CoreError::ThumbnailTooLarge { .. }
            | CoreError::VaultFileLimitExceeded { .. }
            | CoreError::VaultLimitExceeded { .. }
            | CoreError::VaultPathTooLong { .. }
            | CoreError::WorkspaceStateTooLarge { .. } => StatusCode::PAYLOAD_TOO_LARGE,
            CoreError::PreviewUnavailable | CoreError::ThumbnailUnsupportedType => {
                StatusCode::UNPROCESSABLE_ENTITY
            }
            CoreError::SyncAuthFailed
            | CoreError::ThumbnailInvalidOutput
            | CoreError::ThumbnailOsBackendFailed { .. }
            | CoreError::ThumbnailProviderFailed { .. } => StatusCode::BAD_GATEWAY,
            CoreError::ChangeGroupLimitExceeded { .. }
            | CoreError::EventSubscriberLimitExceeded { .. }
            | CoreError::IndexDegraded
            | CoreError::SyncRemoteUnavailable { .. }
            | CoreError::ThumbnailOsBackendUnavailable { .. } => StatusCode::SERVICE_UNAVAILABLE,
            CoreError::ThumbnailTimeout => StatusCode::GATEWAY_TIMEOUT,
            CoreError::HistorySnapshotCorrupt
            | CoreError::IndexFailure(_)
            | CoreError::Io(_)
            | CoreError::SyncStoreCorrupt => StatusCode::INTERNAL_SERVER_ERROR,
            CoreError::Plugin(plugin_error) => {
                assert_plugin_error_variants_classified(plugin_error)
            }
            CoreError::CacheInvalidInput
            | CoreError::ChangeGroupInvalidInput
            | CoreError::ConfigControlCharacter { .. }
            | CoreError::ConfigInvalidEscape { .. }
            | CoreError::ConfigInvalidKey
            | CoreError::ConfigInvalidScope
            | CoreError::ConfigInvalidValue { .. }
            | CoreError::ConfigMaxOptionsExceeded { .. }
            | CoreError::ConfigMaxScopesExceeded { .. }
            | CoreError::ConfigUnexpectedToken { .. }
            | CoreError::ConfigUnterminatedString { .. }
            | CoreError::ContextMenusInvalidPayload
            | CoreError::EmptyVaultPath
            | CoreError::EntityDirectiveMismatch
            | CoreError::EntityIdMismatch
            | CoreError::FolderMoveIntoSelf
            | CoreError::HistoryInvalidInput
            | CoreError::InvalidBinaryContent
            | CoreError::InvalidBlockPatch
            | CoreError::InvalidBlockPosition
            | CoreError::InvalidFileHandlerSelection
            | CoreError::InvalidFolderName
            | CoreError::InvalidIdentifier
            | CoreError::InvalidLinkHandlerSelection
            | CoreError::InvalidLogFileName
            | CoreError::InvalidLogLevel
            | CoreError::InvalidLogSubsystem
            | CoreError::InvalidQuery { .. }
            | CoreError::InvalidRawTextPath
            | CoreError::PluginSecretInvalidInput { .. }
            | CoreError::InvalidRelativeFolderPath
            | CoreError::InvalidRelativeNomPath
            | CoreError::InvalidRelativeVaultPath
            | CoreError::InvalidRevision
            | CoreError::InvalidThumbnailBucket
            | CoreError::InvalidVaultName
            | CoreError::InvalidVaultPathSegment
            | CoreError::NomBase(_)
            | CoreError::NullByteInVaultPath
            | CoreError::RawTextInvalidContent
            | CoreError::SchemaValidationFailed { .. }
            | CoreError::SyncConfigInvalid { .. }
            | CoreError::SyncConflictInvalidInput
            | CoreError::UnsupportedFileHandlerExtension
            | CoreError::UnsupportedLinkHandlerTarget
            | CoreError::VaultMoveIntoSelf
            | CoreError::VaultNotOpen
            | CoreError::WorkspaceStateInvalidPayload => StatusCode::BAD_REQUEST,
        }
    }

    fn assert_plugin_error_variants_classified(error: &PluginError) -> StatusCode {
        match error {
            PluginError::AssetNotFound
            | PluginError::PluginNotFound
            | PluginError::RulesetFileNotFound { .. }
            | PluginError::SeedFileNotFound { .. }
            | PluginError::ViewFileNotFound { .. } => StatusCode::NOT_FOUND,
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
            | PluginError::ViewFileTooLarge { .. }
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
            | PluginError::UnsupportedViewSpec { .. }
            | PluginError::ViewDuplicateBlock { .. }
            | PluginError::ViewDuplicateField { .. }
            | PluginError::ViewInvalidEntity { .. }
            | PluginError::ViewInvalidUtf8 { .. }
            | PluginError::ViewInvalidValue { .. }
            | PluginError::ViewLimitExceeded { .. }
            | PluginError::ViewMaxDepthExceeded { .. }
            | PluginError::ViewMissingField { .. }
            | PluginError::ViewNomBase(_)
            | PluginError::ViewUnexpectedDirective { .. }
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
        assert_error_mapping_cases(&[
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
                ServerError::Core(CoreError::InvalidRevision),
                StatusCode::BAD_REQUEST,
                "invalid_revision",
            ),
            (
                ServerError::Core(CoreError::RevisionConflict {
                    current_revision: Some(
                        "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                            .to_owned(),
                    ),
                    expected_revision:
                        "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                            .to_owned(),
                    target: "notes/demo.nom".to_owned(),
                }),
                StatusCode::CONFLICT,
                "revision_conflict",
            ),
            (
                ServerError::Core(CoreError::IndexDegraded),
                StatusCode::SERVICE_UNAVAILABLE,
                "index_degraded",
            ),
            (
                ServerError::ExternalOpenUnsupported,
                StatusCode::NOT_IMPLEMENTED,
                "external_open_unsupported",
            ),
        ]);
    }

    #[test]
    fn transport_and_http_negotiation_errors_map_to_expected_statuses() {
        assert_error_mapping_cases(&[
            (
                ServerError::ForbiddenHost,
                StatusCode::MISDIRECTED_REQUEST,
                "forbidden_host",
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
                ServerError::NotAcceptable,
                StatusCode::NOT_ACCEPTABLE,
                "not_acceptable",
            ),
            (
                ServerError::PayloadTooLarge,
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
            ),
            (
                ServerError::PluginPolicyLockedByApp,
                StatusCode::CONFLICT,
                "plugin_policy_locked_by_app",
            ),
            (
                ServerError::RequestTimeout,
                StatusCode::REQUEST_TIMEOUT,
                "request_timeout",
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
            (
                ServerError::UnsupportedMediaType,
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "unsupported_media_type",
            ),
        ]);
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
            (
                ServerError::Core(CoreError::InvalidLinkHandlerSelection),
                "invalid_link_handler_selection",
            ),
            (
                ServerError::Core(CoreError::UnsupportedLinkHandlerTarget),
                "unsupported_link_handler_target",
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
    fn mcp_rpc_error_maps_internal_and_not_found_per_mcp_2026_07_28() {
        let state_err = McpRpcError::from_resource_error(
            &ServerError::StateUnavailable,
            Some("stratomicon://runtime/status"),
        );
        assert_eq!(state_err.code, JSONRPC_INTERNAL_ERROR);
        assert!(state_err.data.is_none());

        let io_err = McpRpcError::from_resource_error(
            &ServerError::Io(IoError::other("disk failure")),
            Some("stratomicon://settings"),
        );
        assert_eq!(io_err.code, JSONRPC_INTERNAL_ERROR);

        let core_io_err = McpRpcError::from_resource_error(
            &ServerError::Core(CoreError::Io(IoError::new(
                ErrorKind::PermissionDenied,
                "denied",
            ))),
            None,
        );
        assert_eq!(core_io_err.code, JSONRPC_INTERNAL_ERROR);

        let invalid_path = McpRpcError::from_resource_error(
            &ServerError::InvalidPathSegment,
            Some("stratomicon://files/.."),
        );
        assert_eq!(invalid_path.code, JSONRPC_INVALID_PARAMS);
        assert_eq!(
            invalid_path.data,
            Some(json!({ "uri": "stratomicon://files/.." }))
        );

        let missing = McpRpcError::from_resource_error(
            &ServerError::Core(CoreError::EntityNotFound),
            Some("stratomicon://entities/missing000"),
        );
        assert_eq!(missing.code, JSONRPC_INVALID_PARAMS);
        assert_eq!(
            missing.data,
            Some(json!({ "uri": "stratomicon://entities/missing000" }))
        );
    }
}
