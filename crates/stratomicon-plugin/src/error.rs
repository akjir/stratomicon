// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Typed domain error definitions for `stratomicon-plugin`.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::io::Error as IoError;

/// Represents a manifest parsing, security policy, asset validation, or WASM runtime failure.
#[derive(Debug)]
pub enum PluginError {
    /// Packaged `.nomp` archive file exceeded the maximum permitted byte length.
    ArchiveTooLarge {
        /// Byte length of the rejected archive file.
        length: usize,
        /// Maximum allowed byte length.
        max_length: usize,
    },
    /// Requested plugin asset path was missing in the plugin package.
    AssetNotFound,
    /// Requested plugin asset exceeded the maximum allowed byte length.
    AssetTooLarge {
        /// Byte length of the rejected asset.
        length: usize,
        /// Maximum allowed byte length.
        max_length: usize,
    },
    /// Bundled Core plugin package failed SHA-256 integrity verification against the whitelist.
    CorePluginHashMismatch,
    /// Bundled Core plugin identifier is not present in the verified application whitelist.
    CorePluginNotWhitelisted,
    /// Two loaded plugins declared the same plugin identifier.
    DuplicatePluginId,
    /// Packaged `.nomp` archive is malformed, corrupted, or violates security rules.
    InvalidArchive {
        /// Sanitized reason describing the archive failure.
        reason: String,
    },
    /// Requested command was not declared by the target plugin manifest.
    InvalidCommandName,
    /// Plugin identifier failed syntax or length validation.
    InvalidIdentifier,
    /// Relative asset or vault path failed traversal or character validation.
    InvalidRelativePath,
    /// Plugin version failed Semantic Versioning 2.0.0 validation.
    InvalidVersion,
    /// Filesystem I/O failed with a wrapped OS error.
    Io(IoError),
    /// Quoted string in `plugin.nom` contained an unescaped ASCII control character.
    ManifestControlCharacter {
        /// One-based line number where the control character appeared.
        line: usize,
    },
    /// Raw `plugin.nom` input exceeded the maximum permitted byte length.
    ManifestFileTooLarge {
        /// Byte length of the rejected input.
        length: usize,
        /// Maximum allowed byte length.
        max_length: usize,
    },
    /// Quoted string in `plugin.nom` contained an unsupported escape sequence.
    ManifestInvalidEscape {
        /// One-based line number where the invalid escape appeared.
        line: usize,
    },
    /// Directive argument in `plugin.nom` had an invalid semantic value.
    ManifestInvalidValue {
        /// One-based line number where the invalid value appeared.
        line: usize,
    },
    /// Statement in `plugin.nom` exceeded the maximum argument count.
    ManifestMaxArgsExceeded {
        /// Maximum permitted arguments per statement.
        max_arguments: usize,
    },
    /// Block nesting in `plugin.nom` exceeded the maximum permitted depth.
    ManifestMaxDepthExceeded {
        /// Maximum permitted nesting depth.
        max_depth: usize,
    },
    /// Block in `plugin.nom` exceeded the maximum statement count.
    ManifestMaxStatementsExceeded {
        /// Maximum permitted statements per block.
        max_statements: usize,
    },
    /// Required manifest field was omitted.
    ManifestMissingField {
        /// Static name of the missing required field.
        field: &'static str,
    },
    /// Single token in `plugin.nom` exceeded the maximum byte length.
    ManifestTokenTooLong {
        /// Maximum permitted token byte length.
        max_length: usize,
    },
    /// Parser encountered an unexpected token or end of input.
    ManifestUnexpectedToken {
        /// One-based line number where parsing failed.
        line: usize,
    },
    /// Quoted string reached end of input without a closing quote.
    ManifestUnterminatedString {
        /// One-based line number where the string started.
        line: usize,
    },
    /// External plugin attempted to declare `origin "core"`.
    OriginMismatch,
    /// Plugin lacks a required declared capability permission.
    PermissionDenied {
        /// Canonical name of the missing permission.
        permission: &'static str,
    },
    /// Requested plugin is currently disabled by user preference or trust policy.
    PluginDisabled,
    /// Requested plugin identifier is not registered.
    PluginNotFound,
    /// Registry exceeded the maximum permitted number of plugins.
    RegistryLimitExceeded {
        /// Maximum permitted plugins in one registry.
        max_plugins: usize,
    },
    /// Mandatory Core plugin cannot be disabled.
    RequiredPluginCannotBeDisabled,
    /// External plugin requires explicit user approval before executing WASM.
    WasmApprovalRequired,
    /// Plugin declares a WASM module whose compiled `.wasm` artifact is missing.
    WasmArtifactMissing,
    /// Global trust policy disabled WASM execution.
    WasmDisabled,
    /// WASM guest execution trapped, exhausted fuel, exceeded limits, or returned invalid data.
    WasmExecutionFailed {
        /// Sanitized reason describing the execution failure.
        reason: String,
    },
    /// WASM module exceeded the configured binary size cap.
    WasmModuleTooLarge {
        /// Byte length of the rejected module.
        length: usize,
        /// Maximum allowed byte length.
        max_length: usize,
    },
    /// Target plugin does not declare a WASM module.
    WasmNotDeclared,
    /// Payload passed to or returned from WASM exceeded configured size limits.
    WasmPayloadTooLarge {
        /// Byte length of the rejected payload.
        length: usize,
        /// Maximum allowed byte length.
        max_length: usize,
    },
    /// WASM runtime feature is compiled out or disabled in this build.
    WasmRuntimeUnavailable,
}

impl PluginError {
    /// Returns a stable machine-readable error code for transport boundaries.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::ArchiveTooLarge { .. } => "plugin_archive_too_large",
            Self::AssetNotFound => "plugin_asset_not_found",
            Self::AssetTooLarge { .. } => "plugin_asset_too_large",
            Self::CorePluginHashMismatch => "core_plugin_hash_mismatch",
            Self::CorePluginNotWhitelisted => "core_plugin_not_whitelisted",
            Self::DuplicatePluginId => "duplicate_plugin_id",
            Self::InvalidArchive { .. } => "invalid_plugin_archive",
            Self::InvalidCommandName => "invalid_plugin_command",
            Self::InvalidIdentifier => "invalid_plugin_identifier",
            Self::InvalidRelativePath => "invalid_plugin_relative_path",
            Self::InvalidVersion => "invalid_plugin_version",
            Self::Io(_) => "plugin_io_error",
            Self::ManifestControlCharacter { .. } => "manifest_control_character",
            Self::ManifestFileTooLarge { .. } => "manifest_file_too_large",
            Self::ManifestInvalidEscape { .. } => "manifest_invalid_escape",
            Self::ManifestInvalidValue { .. } => "manifest_invalid_value",
            Self::ManifestMaxArgsExceeded { .. } => "manifest_max_args_exceeded",
            Self::ManifestMaxDepthExceeded { .. } => "manifest_max_depth_exceeded",
            Self::ManifestMaxStatementsExceeded { .. } => "manifest_max_statements_exceeded",
            Self::ManifestMissingField { .. } => "manifest_missing_field",
            Self::ManifestTokenTooLong { .. } => "manifest_token_too_long",
            Self::ManifestUnexpectedToken { .. } => "manifest_unexpected_token",
            Self::ManifestUnterminatedString { .. } => "manifest_unterminated_string",
            Self::OriginMismatch => "plugin_origin_mismatch",
            Self::PermissionDenied { .. } => "plugin_permission_denied",
            Self::PluginDisabled => "plugin_disabled",
            Self::PluginNotFound => "plugin_not_found",
            Self::RegistryLimitExceeded { .. } => "plugin_registry_limit_exceeded",
            Self::RequiredPluginCannotBeDisabled => "required_plugin_cannot_be_disabled",
            Self::WasmApprovalRequired => "wasm_approval_required",
            Self::WasmArtifactMissing => "wasm_artifact_missing",
            Self::WasmDisabled => "wasm_disabled",
            Self::WasmExecutionFailed { .. } => "wasm_execution_failed",
            Self::WasmModuleTooLarge { .. } => "wasm_module_too_large",
            Self::WasmNotDeclared => "wasm_not_declared",
            Self::WasmPayloadTooLarge { .. } => "wasm_payload_too_large",
            Self::WasmRuntimeUnavailable => "wasm_runtime_unavailable",
        }
    }

    /// Returns a sanitized Sentence-case message safe to expose across transport boundaries.
    #[must_use]
    pub const fn public_message(&self) -> &'static str {
        match self {
            Self::ArchiveTooLarge { .. } => {
                "Plugin package archive exceeds the maximum allowed size."
            }
            Self::AssetNotFound => "Plugin asset file was not found.",
            Self::AssetTooLarge { .. } => "Plugin asset file exceeds the maximum allowed size.",
            Self::CorePluginHashMismatch => {
                "Core plugin package failed SHA-256 integrity verification."
            }
            Self::CorePluginNotWhitelisted => {
                "Core plugin is not present in the verified application whitelist."
            }
            Self::DuplicatePluginId => "Plugin registry contains duplicate plugin IDs.",
            Self::InvalidArchive { .. } => {
                "Plugin package archive is malformed or violates security rules."
            }
            Self::InvalidCommandName => "Plugin does not declare the requested command.",
            Self::InvalidIdentifier => {
                "Plugin identifier must use lowercase ASCII letters, digits, hyphens, or underscores."
            }
            Self::InvalidRelativePath => "Plugin path must stay inside the plugin package.",
            Self::InvalidVersion => "Plugin version must follow Semantic Versioning 2.0.0.",
            Self::Io(_) => "Plugin file operation failed.",
            Self::ManifestControlCharacter { .. } => {
                "Plugin manifest string contains an unescaped control character."
            }
            Self::ManifestFileTooLarge { .. } => {
                "Plugin manifest exceeds the maximum allowed size."
            }
            Self::ManifestInvalidEscape { .. } => {
                "Plugin manifest string contains an unsupported escape sequence."
            }
            Self::ManifestInvalidValue { .. } => {
                "Plugin manifest contains an invalid directive value."
            }
            Self::ManifestMaxArgsExceeded { .. } => {
                "Plugin manifest statement exceeds the maximum argument count."
            }
            Self::ManifestMaxDepthExceeded { .. } => {
                "Plugin manifest exceeds the maximum block nesting depth."
            }
            Self::ManifestMaxStatementsExceeded { .. } => {
                "Plugin manifest block exceeds the maximum statement count."
            }
            Self::ManifestMissingField { .. } => "Plugin manifest is missing a required field.",
            Self::ManifestTokenTooLong { .. } => {
                "Plugin manifest token exceeds the maximum length."
            }
            Self::ManifestUnexpectedToken { .. } => {
                "Plugin manifest syntax contains an unexpected token."
            }
            Self::ManifestUnterminatedString { .. } => {
                "Plugin manifest contains an unterminated quoted string."
            }
            Self::OriginMismatch => "External plugin manifest must not claim core origin.",
            Self::PermissionDenied { .. } => "Plugin lacks a required permission for this action.",
            Self::PluginDisabled => "Plugin is currently disabled.",
            Self::PluginNotFound => "Plugin was not found.",
            Self::RegistryLimitExceeded { .. } => {
                "Plugin registry exceeds the maximum plugin count."
            }
            Self::RequiredPluginCannotBeDisabled => "Required core plugin cannot be disabled.",
            Self::WasmApprovalRequired => {
                "External WASM plugin requires explicit approval before execution."
            }
            Self::WasmArtifactMissing => "Plugin WASM artifact is not built or missing on disk.",
            Self::WasmDisabled => "WASM plugin execution is disabled by trust policy.",
            Self::WasmExecutionFailed { .. } => "Plugin WASM execution failed inside the sandbox.",
            Self::WasmModuleTooLarge { .. } => "Plugin WASM module exceeds the maximum size limit.",
            Self::WasmNotDeclared => "Plugin does not declare a WASM module.",
            Self::WasmPayloadTooLarge { .. } => {
                "Plugin WASM payload exceeds the maximum size limit."
            }
            Self::WasmRuntimeUnavailable => "WASM runtime is not enabled in this build.",
        }
    }
}

impl Display for PluginError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::ManifestControlCharacter { line }
            | Self::ManifestInvalidEscape { line }
            | Self::ManifestInvalidValue { line }
            | Self::ManifestUnexpectedToken { line }
            | Self::ManifestUnterminatedString { line } => {
                write!(formatter, "{} (line {line})", self.public_message())
            }
            Self::ArchiveTooLarge { length, max_length }
            | Self::AssetTooLarge { length, max_length }
            | Self::ManifestFileTooLarge { length, max_length }
            | Self::WasmModuleTooLarge { length, max_length }
            | Self::WasmPayloadTooLarge { length, max_length } => {
                write!(
                    formatter,
                    "{} ({length} > {max_length} bytes)",
                    self.public_message()
                )
            }
            Self::InvalidArchive { reason } | Self::WasmExecutionFailed { reason } => {
                write!(formatter, "{} ({reason})", self.public_message())
            }
            Self::ManifestMaxArgsExceeded { max_arguments } => {
                write!(formatter, "{} (max {max_arguments})", self.public_message())
            }
            Self::ManifestMaxDepthExceeded { max_depth } => {
                write!(formatter, "{} (max {max_depth})", self.public_message())
            }
            Self::ManifestMaxStatementsExceeded { max_statements } => {
                write!(
                    formatter,
                    "{} (max {max_statements})",
                    self.public_message()
                )
            }
            Self::ManifestMissingField { field } => {
                write!(formatter, "{} ({field})", self.public_message())
            }
            Self::ManifestTokenTooLong { max_length } => {
                write!(
                    formatter,
                    "{} (max {max_length} bytes)",
                    self.public_message()
                )
            }
            Self::PermissionDenied { permission } => {
                write!(formatter, "{} ({permission})", self.public_message())
            }
            Self::RegistryLimitExceeded { max_plugins } => {
                write!(formatter, "{} (max {max_plugins})", self.public_message())
            }
            Self::AssetNotFound
            | Self::CorePluginHashMismatch
            | Self::CorePluginNotWhitelisted
            | Self::DuplicatePluginId
            | Self::InvalidCommandName
            | Self::InvalidIdentifier
            | Self::InvalidRelativePath
            | Self::InvalidVersion
            | Self::Io(_)
            | Self::OriginMismatch
            | Self::PluginDisabled
            | Self::PluginNotFound
            | Self::RequiredPluginCannotBeDisabled
            | Self::WasmApprovalRequired
            | Self::WasmArtifactMissing
            | Self::WasmDisabled
            | Self::WasmNotDeclared
            | Self::WasmRuntimeUnavailable => formatter.write_str(self.public_message()),
        }
    }
}

impl Error for PluginError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Io(source) => Some(source),
            Self::ArchiveTooLarge { .. }
            | Self::AssetNotFound
            | Self::AssetTooLarge { .. }
            | Self::CorePluginHashMismatch
            | Self::CorePluginNotWhitelisted
            | Self::DuplicatePluginId
            | Self::InvalidArchive { .. }
            | Self::InvalidCommandName
            | Self::InvalidIdentifier
            | Self::InvalidRelativePath
            | Self::InvalidVersion
            | Self::ManifestControlCharacter { .. }
            | Self::ManifestFileTooLarge { .. }
            | Self::ManifestInvalidEscape { .. }
            | Self::ManifestInvalidValue { .. }
            | Self::ManifestMaxArgsExceeded { .. }
            | Self::ManifestMaxDepthExceeded { .. }
            | Self::ManifestMaxStatementsExceeded { .. }
            | Self::ManifestMissingField { .. }
            | Self::ManifestTokenTooLong { .. }
            | Self::ManifestUnexpectedToken { .. }
            | Self::ManifestUnterminatedString { .. }
            | Self::OriginMismatch
            | Self::PermissionDenied { .. }
            | Self::PluginDisabled
            | Self::PluginNotFound
            | Self::RegistryLimitExceeded { .. }
            | Self::RequiredPluginCannotBeDisabled
            | Self::WasmApprovalRequired
            | Self::WasmArtifactMissing
            | Self::WasmDisabled
            | Self::WasmExecutionFailed { .. }
            | Self::WasmModuleTooLarge { .. }
            | Self::WasmNotDeclared
            | Self::WasmPayloadTooLarge { .. }
            | Self::WasmRuntimeUnavailable => None,
        }
    }
}

impl From<IoError> for PluginError {
    fn from(error: IoError) -> Self {
        Self::Io(error)
    }
}

#[cfg(test)]
mod tests {
    use std::io::ErrorKind;

    use super::*;

    fn assert_error_codes(cases: Vec<(PluginError, &str)>) {
        for (error, expected_code) in cases {
            assert_eq!(error.code(), expected_code, "code mismatch for {error:?}");
            assert!(
                !error.public_message().contains("/secret/disk"),
                "public message must sanitize internal paths"
            );
            assert!(
                error.to_string().contains(error.public_message()),
                "Display output must contain public message"
            );
        }
    }

    #[test]
    fn manifest_errors_expose_stable_codes_and_messages() {
        assert_error_codes(vec![
            (
                PluginError::ManifestControlCharacter { line: 2 },
                "manifest_control_character",
            ),
            (
                PluginError::ManifestFileTooLarge {
                    length: 300_000,
                    max_length: 262_144,
                },
                "manifest_file_too_large",
            ),
            (
                PluginError::ManifestInvalidEscape { line: 3 },
                "manifest_invalid_escape",
            ),
            (
                PluginError::ManifestInvalidValue { line: 4 },
                "manifest_invalid_value",
            ),
            (
                PluginError::ManifestMaxArgsExceeded { max_arguments: 32 },
                "manifest_max_args_exceeded",
            ),
            (
                PluginError::ManifestMaxDepthExceeded { max_depth: 2 },
                "manifest_max_depth_exceeded",
            ),
            (
                PluginError::ManifestMaxStatementsExceeded { max_statements: 64 },
                "manifest_max_statements_exceeded",
            ),
            (
                PluginError::ManifestMissingField { field: "name" },
                "manifest_missing_field",
            ),
            (
                PluginError::ManifestTokenTooLong { max_length: 16_384 },
                "manifest_token_too_long",
            ),
            (
                PluginError::ManifestUnexpectedToken { line: 5 },
                "manifest_unexpected_token",
            ),
            (
                PluginError::ManifestUnterminatedString { line: 6 },
                "manifest_unterminated_string",
            ),
        ]);
    }

    #[test]
    fn policy_and_runtime_errors_expose_codes_and_source_chaining() {
        assert_error_codes(vec![
            (
                PluginError::ArchiveTooLarge {
                    length: 40_000_000,
                    max_length: 33_554_432,
                },
                "plugin_archive_too_large",
            ),
            (PluginError::AssetNotFound, "plugin_asset_not_found"),
            (
                PluginError::AssetTooLarge {
                    length: 5_000_000,
                    max_length: 4_194_304,
                },
                "plugin_asset_too_large",
            ),
            (
                PluginError::CorePluginHashMismatch,
                "core_plugin_hash_mismatch",
            ),
            (
                PluginError::CorePluginNotWhitelisted,
                "core_plugin_not_whitelisted",
            ),
            (PluginError::DuplicatePluginId, "duplicate_plugin_id"),
            (
                PluginError::InvalidArchive {
                    reason: "bad zip".into(),
                },
                "invalid_plugin_archive",
            ),
            (PluginError::InvalidCommandName, "invalid_plugin_command"),
            (PluginError::InvalidIdentifier, "invalid_plugin_identifier"),
            (
                PluginError::InvalidRelativePath,
                "invalid_plugin_relative_path",
            ),
            (PluginError::InvalidVersion, "invalid_plugin_version"),
            (
                PluginError::Io(IoError::new(ErrorKind::NotFound, "/secret/disk")),
                "plugin_io_error",
            ),
            (PluginError::OriginMismatch, "plugin_origin_mismatch"),
            (
                PluginError::PermissionDenied {
                    permission: "wasm:execute",
                },
                "plugin_permission_denied",
            ),
            (PluginError::PluginDisabled, "plugin_disabled"),
            (PluginError::PluginNotFound, "plugin_not_found"),
            (
                PluginError::RegistryLimitExceeded { max_plugins: 128 },
                "plugin_registry_limit_exceeded",
            ),
            (
                PluginError::RequiredPluginCannotBeDisabled,
                "required_plugin_cannot_be_disabled",
            ),
            (PluginError::WasmApprovalRequired, "wasm_approval_required"),
            (PluginError::WasmArtifactMissing, "wasm_artifact_missing"),
            (PluginError::WasmDisabled, "wasm_disabled"),
            (
                PluginError::WasmExecutionFailed {
                    reason: "fuel exhausted".into(),
                },
                "wasm_execution_failed",
            ),
            (
                PluginError::WasmModuleTooLarge {
                    length: 10,
                    max_length: 8,
                },
                "wasm_module_too_large",
            ),
            (PluginError::WasmNotDeclared, "wasm_not_declared"),
            (
                PluginError::WasmPayloadTooLarge {
                    length: 10,
                    max_length: 8,
                },
                "wasm_payload_too_large",
            ),
            (
                PluginError::WasmRuntimeUnavailable,
                "wasm_runtime_unavailable",
            ),
        ]);

        let io_error = PluginError::Io(IoError::new(ErrorKind::PermissionDenied, "denied"));
        assert!(io_error.source().is_some());
    }
}
