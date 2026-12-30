// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Typed domain error definitions for `stratomicon-plugin` (`STRAT-PLUGIN-ERR-001`).

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::io::Error as IoError;

use stratomicon_library::NomBaseError;

/// Maximum UTF-8 scalar characters preserved when formatting an unsupported spec token.
const MAX_DIAGNOSTIC_SPEC_SCALARS: usize = 64;

/// Represents a manifest parsing, package, security policy, ruleset, asset, or WASM runtime failure.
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
    /// Two loaded plugins declared the same plugin identifier or tied at the winning precedence.
    DuplicatePluginId,
    /// Plugin declared a desktop host permission that has not received explicit hash-pinned user approval.
    HostPermissionApprovalRequired {
        /// Canonical name of the unapproved desktop host permission.
        permission: &'static str,
    },
    /// Packaged `.nomp` archive is malformed, corrupted, or violates security rules.
    InvalidArchive {
        /// Sanitized reason describing the archive failure.
        reason: String,
    },
    /// Requested or declared command/hook name is invalid or undeclared.
    InvalidCommandName,
    /// External or optional Core `entity_handler` or `block_handler` directive did not start with `<plugin_id>::`.
    InvalidDirectiveNamespace,
    /// Plugin identifier failed `[a-z][a-z0-9-]{0,31}` or reserved `"core"` validation.
    InvalidIdentifier,
    /// Relative asset, UI, WASM, or ruleset path failed containment, extension, or excluded-dir rules.
    InvalidRelativePath,
    /// Plugin version failed Semantic Versioning 2.0.0 validation.
    InvalidVersion,
    /// Filesystem I/O failed with a wrapped OS error.
    Io(IoError),
    /// Singleton Top-Level Block (`ui`, `wasm`, or `sync`) appeared more than once in `plugin.nom`.
    ManifestDuplicateBlock {
        /// Duplicated singleton block directive name.
        directive: String,
        /// One-based line number of the duplicate block header.
        line: usize,
    },
    /// Direct Field appeared more than once inside `plugin` or one Top-Level Block.
    ManifestDuplicateField {
        /// Duplicated field name.
        field: String,
        /// One-based line number of the duplicate field statement.
        line: usize,
    },
    /// Raw `plugin.nom` input exceeded the maximum permitted byte length.
    ManifestFileTooLarge {
        /// Byte length of the rejected input.
        length: usize,
        /// Maximum allowed byte length.
        max_length: usize,
    },
    /// Root Entity directive of `plugin.nom` was not exact `"plugin"`.
    ManifestInvalidEntity {
        /// One-based line number of the root entity header.
        line: usize,
    },
    /// Directive argument in `plugin.nom` had an invalid form, arity, duplicate logical key, or value.
    ManifestInvalidValue {
        /// One-based line number where the invalid value appeared.
        line: usize,
    },
    /// Manifest block count, permission count, or string scalar length exceeded `STRAT-PLUGIN-006` bounds.
    ManifestLimitExceeded {
        /// Maximum permitted count or scalar length.
        limit: usize,
    },
    /// Nested Sub-Block encountered inside a Top-Level Block (`depth > MAX_MANIFEST_DEPTH`).
    ManifestMaxDepthExceeded {
        /// Maximum permitted nesting depth.
        max_depth: usize,
    },
    /// Required manifest field was omitted.
    ManifestMissingField {
        /// Static name of the missing required field.
        field: &'static str,
    },
    /// Layer 1 `NOM Base 1.0.0` decoding error inside `plugin.nom`.
    ManifestNomBase(NomBaseError),
    /// Unrecognized Field or Top-Level Block directive appeared in `plugin.nom`.
    ManifestUnexpectedDirective {
        /// Unrecognized directive name.
        directive: String,
        /// One-based line number where the unrecognized directive appeared.
        line: usize,
    },
    /// Manifest origin contradicted scan tier, external plugin used Core-only features, or approval targeted Core.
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
    /// Registry exceeded the maximum permitted number of plugins or scanned package entries.
    RegistryLimitExceeded {
        /// Maximum permitted plugins in one registry.
        max_plugins: usize,
    },
    /// Mandatory Core plugin cannot be disabled.
    RequiredPluginCannotBeDisabled,
    /// Declared `ruleset_file.path` was missing from the plugin package.
    RulesetFileNotFound {
        /// Normalized relative path of the missing ruleset file.
        path: String,
    },
    /// Declared `ruleset_file` exceeded `MAX_RULESET_FILE_BYTES`.
    RulesetFileTooLarge {
        /// Byte length of the rejected ruleset file.
        length: usize,
        /// Maximum allowed byte length.
        max_length: usize,
    },
    /// Declared `ruleset_file` did not decode as valid UTF-8.
    RulesetInvalidUtf8 {
        /// Normalized relative path of the invalid ruleset file.
        path: String,
    },
    /// Declared `vault_seed.source` was missing from the Core plugin package.
    SeedFileNotFound {
        /// Normalized relative path of the missing vault seed file.
        path: String,
    },
    /// Declared `vault_seed` exceeded `MAX_SEED_FILE_BYTES`.
    SeedFileTooLarge {
        /// Byte length of the rejected vault seed file.
        length: usize,
        /// Maximum allowed byte length.
        max_length: usize,
    },
    /// Declared `vault_seed` did not decode as valid UTF-8.
    SeedInvalidUtf8 {
        /// Normalized relative path of the invalid vault seed file.
        path: String,
    },
    /// Missing, wrong-form, or non-`0.5.0` `plugin_spec` Field in `plugin.nom`.
    UnsupportedPluginSpec {
        /// Sanitized observed `plugin_spec` token when declared in `plugin.nom`.
        found: Option<String>,
        /// One-based line number of the manifest entity or `plugin_spec` statement.
        line: usize,
    },
    /// Missing, wrong-form, or unsupported `view_spec` Field in a declarative `.nom` view file.
    UnsupportedViewSpec {
        /// Sanitized observed `view_spec` token when declared in the view file.
        found: Option<String>,
        /// One-based line number of the view entity or `view_spec` statement.
        line: usize,
    },
    /// Singleton Top-Level Block (`source`) appeared more than once in a declarative view file.
    ViewDuplicateBlock {
        /// Duplicated singleton block directive name.
        directive: String,
        /// One-based line number of the duplicate block header.
        line: usize,
    },
    /// Direct Field appeared more than once inside a declarative view entity or block.
    ViewDuplicateField {
        /// Duplicated field name.
        field: String,
        /// One-based line number of the duplicate field statement.
        line: usize,
    },
    /// Declared `view_file.path` was missing from the plugin package.
    ViewFileNotFound {
        /// Normalized relative path of the missing declarative view file.
        path: String,
    },
    /// Declared `view_file` exceeded `MAX_VIEW_FILE_BYTES`.
    ViewFileTooLarge {
        /// Byte length of the rejected declarative view file.
        length: usize,
        /// Maximum allowed byte length.
        max_length: usize,
    },
    /// Root Entity directive of a declarative view file was not exact `"view"`.
    ViewInvalidEntity {
        /// One-based line number of the root entity header.
        line: usize,
    },
    /// Declared `view_file` did not decode as valid UTF-8.
    ViewInvalidUtf8 {
        /// Normalized relative path of the invalid declarative view file.
        path: String,
    },
    /// Directive argument in a declarative view file failed allowlist, syntax, or cross-field checks.
    ViewInvalidValue {
        /// One-based line number where the invalid value appeared.
        line: usize,
    },
    /// Declarative view block count, option count, or scalar length exceeded schema bounds.
    ViewLimitExceeded {
        /// Maximum permitted count or scalar length.
        limit: usize,
    },
    /// Nested Sub-Block exceeded `MAX_VIEW_DEPTH` inside a declarative view file.
    ViewMaxDepthExceeded {
        /// Maximum permitted nesting depth.
        max_depth: usize,
    },
    /// Required declarative view field or block was omitted.
    ViewMissingField {
        /// Static name of the missing required field or block.
        field: &'static str,
    },
    /// Layer 1 `NOM Base 1.0.0` decoding error inside a declarative view file.
    ViewNomBase(NomBaseError),
    /// Unrecognized Field or Block directive appeared in a declarative view file.
    ViewUnexpectedDirective {
        /// Unrecognized directive name.
        directive: String,
        /// One-based line number where the unrecognized directive appeared.
        line: usize,
    },
    /// External plugin requires explicit hash-pinned user approval before executing WASM.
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
    /// Returns a stable machine-readable error code for transport boundaries (`STRAT-PLUGIN-ERR-001`).
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::ArchiveTooLarge { .. } => "plugin_archive_too_large",
            Self::AssetNotFound => "plugin_asset_not_found",
            Self::AssetTooLarge { .. } => "plugin_asset_too_large",
            Self::CorePluginHashMismatch => "core_plugin_hash_mismatch",
            Self::CorePluginNotWhitelisted => "core_plugin_not_whitelisted",
            Self::DuplicatePluginId => "duplicate_plugin_id",
            Self::HostPermissionApprovalRequired { .. } => "host_permission_approval_required",
            Self::InvalidArchive { .. } => "invalid_plugin_archive",
            Self::InvalidCommandName => "invalid_plugin_command",
            Self::InvalidDirectiveNamespace => "invalid_plugin_directive_namespace",
            Self::InvalidIdentifier => "invalid_plugin_identifier",
            Self::InvalidRelativePath => "invalid_plugin_relative_path",
            Self::InvalidVersion => "invalid_plugin_version",
            Self::Io(_) => "plugin_io_error",
            Self::ManifestDuplicateBlock { .. } => "manifest_duplicate_block",
            Self::ManifestDuplicateField { .. } => "manifest_duplicate_field",
            Self::ManifestFileTooLarge { .. } => "manifest_file_too_large",
            Self::ManifestInvalidEntity { .. } => "manifest_invalid_entity",
            Self::ManifestInvalidValue { .. } => "manifest_invalid_value",
            Self::ManifestLimitExceeded { .. } => "manifest_limit_exceeded",
            Self::ManifestMaxDepthExceeded { .. } => "manifest_max_depth_exceeded",
            Self::ManifestMissingField { .. } => "manifest_missing_field",
            Self::ManifestNomBase(_) => "manifest_nom_base_error",
            Self::ManifestUnexpectedDirective { .. } => "manifest_unexpected_directive",
            Self::OriginMismatch => "plugin_origin_mismatch",
            Self::PermissionDenied { .. } => "plugin_permission_denied",
            Self::PluginDisabled => "plugin_disabled",
            Self::PluginNotFound => "plugin_not_found",
            Self::RegistryLimitExceeded { .. } => "plugin_registry_limit_exceeded",
            Self::RequiredPluginCannotBeDisabled => "required_plugin_cannot_be_disabled",
            Self::RulesetFileNotFound { .. } => "plugin_ruleset_not_found",
            Self::RulesetFileTooLarge { .. } => "plugin_ruleset_too_large",
            Self::RulesetInvalidUtf8 { .. } => "plugin_ruleset_invalid_utf8",
            Self::SeedFileNotFound { .. } => "plugin_seed_not_found",
            Self::SeedFileTooLarge { .. } => "plugin_seed_too_large",
            Self::SeedInvalidUtf8 { .. } => "plugin_seed_invalid_utf8",
            Self::UnsupportedPluginSpec { .. } => "unsupported_plugin_spec",
            Self::UnsupportedViewSpec { .. } => "unsupported_view_spec",
            Self::ViewDuplicateBlock { .. } => "view_duplicate_block",
            Self::ViewDuplicateField { .. } => "view_duplicate_field",
            Self::ViewFileNotFound { .. } => "plugin_view_not_found",
            Self::ViewFileTooLarge { .. } => "plugin_view_too_large",
            Self::ViewInvalidEntity { .. } => "view_invalid_entity",
            Self::ViewInvalidUtf8 { .. } => "plugin_view_invalid_utf8",
            Self::ViewInvalidValue { .. } => "view_invalid_value",
            Self::ViewLimitExceeded { .. } => "view_limit_exceeded",
            Self::ViewMaxDepthExceeded { .. } => "view_max_depth_exceeded",
            Self::ViewMissingField { .. } => "view_missing_field",
            Self::ViewNomBase(_) => "view_nom_base_error",
            Self::ViewUnexpectedDirective { .. } => "view_unexpected_directive",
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
            Self::HostPermissionApprovalRequired { .. } => {
                "Plugin requires explicit user approval for this desktop host permission."
            }
            Self::InvalidArchive { .. } => {
                "Plugin package archive is malformed or violates security rules."
            }
            Self::InvalidCommandName => "Plugin command or hook identifier is invalid or undeclared.",
            Self::InvalidDirectiveNamespace => {
                "External plugin entity or block handler directive must begin with the plugin ID prefix."
            }
            Self::InvalidIdentifier => {
                "Plugin identifier must use 1 to 32 lowercase ASCII letters, digits, or hyphens and cannot be core."
            }
            Self::InvalidRelativePath => {
                "Plugin path must stay inside the plugin package runtime tree."
            }
            Self::InvalidVersion => "Plugin version must follow Semantic Versioning 2.0.0.",
            Self::Io(_) => "Plugin file operation failed.",
            Self::ManifestDuplicateBlock { .. } => {
                "Plugin manifest contains a duplicate singleton block."
            }
            Self::ManifestDuplicateField { .. } => {
                "Plugin manifest contains a duplicate directive field."
            }
            Self::ManifestFileTooLarge { .. } => {
                "Plugin manifest exceeds the maximum allowed size."
            }
            Self::ManifestInvalidEntity { .. } => {
                "Plugin manifest root entity directive must be plugin."
            }
            Self::ManifestInvalidValue { .. } => {
                "Plugin manifest contains an invalid directive value."
            }
            Self::ManifestLimitExceeded { .. } => {
                "Plugin manifest exceeds the maximum allowed count or length."
            }
            Self::ManifestMaxDepthExceeded { .. } => {
                "Plugin manifest exceeds the maximum block nesting depth."
            }
            Self::ManifestMissingField { .. } => "Plugin manifest is missing a required field.",
            Self::ManifestNomBase(_) => "Plugin manifest failed NOM Base 1.0.0 parsing.",
            Self::ManifestUnexpectedDirective { .. } => {
                "Plugin manifest contains an unrecognized directive."
            }
            Self::OriginMismatch => "Plugin origin does not match loader provenance or capabilities.",
            Self::PermissionDenied { .. } => "Plugin lacks a required permission for this action.",
            Self::PluginDisabled => "Plugin is currently disabled.",
            Self::PluginNotFound => "Plugin was not found.",
            Self::RegistryLimitExceeded { .. } => {
                "Plugin registry exceeds the maximum plugin count."
            }
            Self::RequiredPluginCannotBeDisabled => "Required core plugin cannot be disabled.",
            Self::RulesetFileNotFound { .. } => {
                "Declared plugin ruleset file was not found in the package."
            }
            Self::RulesetFileTooLarge { .. } => {
                "Declared plugin ruleset file exceeds the maximum allowed size."
            }
            Self::RulesetInvalidUtf8 { .. } => {
                "Declared plugin ruleset file must be valid UTF-8."
            }
            Self::SeedFileNotFound { .. } => {
                "Declared plugin vault seed file was not found in the package."
            }
            Self::SeedFileTooLarge { .. } => {
                "Declared plugin vault seed file exceeds the maximum allowed size."
            }
            Self::SeedInvalidUtf8 { .. } => {
                "Declared plugin vault seed file must be valid UTF-8."
            }
            Self::UnsupportedPluginSpec { .. } => {
                "Plugin manifest must declare supported plugin_spec 0.5.0."
            }
            Self::UnsupportedViewSpec { .. } => {
                "Declarative view must declare supported view_spec 0.1.0."
            }
            Self::ViewDuplicateBlock { .. } => {
                "Declarative view contains a duplicate singleton block."
            }
            Self::ViewDuplicateField { .. } => {
                "Declarative view contains a duplicate directive field."
            }
            Self::ViewFileNotFound { .. } => {
                "Declared plugin view file was not found in the package."
            }
            Self::ViewFileTooLarge { .. } => {
                "Declared plugin view file exceeds the maximum allowed size."
            }
            Self::ViewInvalidEntity { .. } => "Declarative view root entity directive must be view.",
            Self::ViewInvalidUtf8 { .. } => "Declared plugin view file must be valid UTF-8.",
            Self::ViewInvalidValue { .. } => {
                "Declarative view contains an invalid directive value."
            }
            Self::ViewLimitExceeded { .. } => {
                "Declarative view exceeds the maximum allowed count or length."
            }
            Self::ViewMaxDepthExceeded { .. } => {
                "Declarative view exceeds the maximum block nesting depth."
            }
            Self::ViewMissingField { .. } => "Declarative view is missing a required field.",
            Self::ViewNomBase(_) => "Declarative view failed NOM Base 1.0.0 parsing.",
            Self::ViewUnexpectedDirective { .. } => {
                "Declarative view contains an unrecognized directive."
            }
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

    /// Returns the 1-based source line number associated with this error when available.
    #[must_use]
    pub const fn line(&self) -> Option<usize> {
        match self {
            Self::ManifestDuplicateBlock { line, .. }
            | Self::ManifestDuplicateField { line, .. }
            | Self::ManifestInvalidEntity { line }
            | Self::ManifestInvalidValue { line }
            | Self::ManifestUnexpectedDirective { line, .. }
            | Self::UnsupportedPluginSpec { line, .. }
            | Self::UnsupportedViewSpec { line, .. }
            | Self::ViewDuplicateBlock { line, .. }
            | Self::ViewDuplicateField { line, .. }
            | Self::ViewInvalidEntity { line }
            | Self::ViewInvalidValue { line }
            | Self::ViewUnexpectedDirective { line, .. } => Some(*line),
            Self::ManifestNomBase(error) | Self::ViewNomBase(error) => Some(error.line),
            Self::ArchiveTooLarge { .. }
            | Self::AssetNotFound
            | Self::AssetTooLarge { .. }
            | Self::CorePluginHashMismatch
            | Self::CorePluginNotWhitelisted
            | Self::DuplicatePluginId
            | Self::HostPermissionApprovalRequired { .. }
            | Self::InvalidArchive { .. }
            | Self::InvalidCommandName
            | Self::InvalidDirectiveNamespace
            | Self::InvalidIdentifier
            | Self::InvalidRelativePath
            | Self::InvalidVersion
            | Self::Io(_)
            | Self::ManifestFileTooLarge { .. }
            | Self::ManifestLimitExceeded { .. }
            | Self::ManifestMaxDepthExceeded { .. }
            | Self::ManifestMissingField { .. }
            | Self::OriginMismatch
            | Self::PermissionDenied { .. }
            | Self::PluginDisabled
            | Self::PluginNotFound
            | Self::RegistryLimitExceeded { .. }
            | Self::RequiredPluginCannotBeDisabled
            | Self::RulesetFileNotFound { .. }
            | Self::RulesetFileTooLarge { .. }
            | Self::RulesetInvalidUtf8 { .. }
            | Self::SeedFileNotFound { .. }
            | Self::SeedFileTooLarge { .. }
            | Self::SeedInvalidUtf8 { .. }
            | Self::ViewFileNotFound { .. }
            | Self::ViewFileTooLarge { .. }
            | Self::ViewInvalidUtf8 { .. }
            | Self::ViewLimitExceeded { .. }
            | Self::ViewMaxDepthExceeded { .. }
            | Self::ViewMissingField { .. }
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

impl Display for PluginError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::ArchiveTooLarge { length, max_length }
            | Self::AssetTooLarge { length, max_length }
            | Self::ManifestFileTooLarge { length, max_length }
            | Self::RulesetFileTooLarge { length, max_length }
            | Self::SeedFileTooLarge { length, max_length }
            | Self::ViewFileTooLarge { length, max_length }
            | Self::WasmModuleTooLarge { length, max_length }
            | Self::WasmPayloadTooLarge { length, max_length } => {
                write!(
                    formatter,
                    "{} ({length} > {max_length} bytes)",
                    self.public_message()
                )
            }
            Self::AssetNotFound
            | Self::CorePluginHashMismatch
            | Self::CorePluginNotWhitelisted
            | Self::DuplicatePluginId
            | Self::InvalidCommandName
            | Self::InvalidDirectiveNamespace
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
            Self::HostPermissionApprovalRequired { permission }
            | Self::PermissionDenied { permission } => {
                write!(formatter, "{} ({permission})", self.public_message())
            }
            Self::InvalidArchive { reason } | Self::WasmExecutionFailed { reason } => {
                write!(formatter, "{} ({reason})", self.public_message())
            }
            Self::ManifestDuplicateBlock { directive, line }
            | Self::ManifestUnexpectedDirective { directive, line }
            | Self::ViewDuplicateBlock { directive, line }
            | Self::ViewUnexpectedDirective { directive, line } => {
                write!(
                    formatter,
                    "{} ({directive}, line {line})",
                    self.public_message()
                )
            }
            Self::ManifestDuplicateField { field, line }
            | Self::ViewDuplicateField { field, line } => {
                write!(
                    formatter,
                    "{} ({field}, line {line})",
                    self.public_message()
                )
            }
            Self::ManifestInvalidEntity { line }
            | Self::ManifestInvalidValue { line }
            | Self::ViewInvalidEntity { line }
            | Self::ViewInvalidValue { line } => {
                write!(formatter, "{} (line {line})", self.public_message())
            }
            Self::UnsupportedPluginSpec { found, line } => match found.as_deref() {
                Some(observed) => write!(
                    formatter,
                    "{} (found '{observed}', line {line})",
                    self.public_message()
                ),
                None => write!(
                    formatter,
                    "{} (missing field 'plugin_spec', line {line})",
                    self.public_message()
                ),
            },
            Self::UnsupportedViewSpec { found, line } => match found.as_deref() {
                Some(observed) => write!(
                    formatter,
                    "{} (found '{observed}', line {line})",
                    self.public_message()
                ),
                None => write!(
                    formatter,
                    "{} (missing field 'view_spec', line {line})",
                    self.public_message()
                ),
            },
            Self::ManifestLimitExceeded { limit } | Self::ViewLimitExceeded { limit } => {
                write!(formatter, "{} (max {limit})", self.public_message())
            }
            Self::ManifestMaxDepthExceeded { max_depth }
            | Self::ViewMaxDepthExceeded { max_depth } => {
                write!(formatter, "{} (max {max_depth})", self.public_message())
            }
            Self::ManifestMissingField { field } | Self::ViewMissingField { field } => {
                write!(formatter, "{} ({field})", self.public_message())
            }
            Self::ManifestNomBase(error) | Self::ViewNomBase(error) => {
                write!(formatter, "{} ({error})", self.public_message())
            }
            Self::RegistryLimitExceeded { max_plugins } => {
                write!(formatter, "{} (max {max_plugins})", self.public_message())
            }
            Self::RulesetFileNotFound { path }
            | Self::RulesetInvalidUtf8 { path }
            | Self::SeedFileNotFound { path }
            | Self::SeedInvalidUtf8 { path }
            | Self::ViewFileNotFound { path }
            | Self::ViewInvalidUtf8 { path } => {
                write!(formatter, "{} ({path})", self.public_message())
            }
        }
    }
}

impl Error for PluginError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::ArchiveTooLarge { .. }
            | Self::AssetNotFound
            | Self::AssetTooLarge { .. }
            | Self::CorePluginHashMismatch
            | Self::CorePluginNotWhitelisted
            | Self::DuplicatePluginId
            | Self::HostPermissionApprovalRequired { .. }
            | Self::InvalidArchive { .. }
            | Self::InvalidCommandName
            | Self::InvalidDirectiveNamespace
            | Self::InvalidIdentifier
            | Self::InvalidRelativePath
            | Self::InvalidVersion
            | Self::ManifestDuplicateBlock { .. }
            | Self::ManifestDuplicateField { .. }
            | Self::ManifestFileTooLarge { .. }
            | Self::ManifestInvalidEntity { .. }
            | Self::ManifestInvalidValue { .. }
            | Self::ManifestLimitExceeded { .. }
            | Self::ManifestMaxDepthExceeded { .. }
            | Self::ManifestMissingField { .. }
            | Self::ManifestUnexpectedDirective { .. }
            | Self::OriginMismatch
            | Self::PermissionDenied { .. }
            | Self::PluginDisabled
            | Self::PluginNotFound
            | Self::RegistryLimitExceeded { .. }
            | Self::RequiredPluginCannotBeDisabled
            | Self::RulesetFileNotFound { .. }
            | Self::RulesetFileTooLarge { .. }
            | Self::RulesetInvalidUtf8 { .. }
            | Self::SeedFileNotFound { .. }
            | Self::SeedFileTooLarge { .. }
            | Self::SeedInvalidUtf8 { .. }
            | Self::UnsupportedPluginSpec { .. }
            | Self::UnsupportedViewSpec { .. }
            | Self::ViewDuplicateBlock { .. }
            | Self::ViewDuplicateField { .. }
            | Self::ViewFileNotFound { .. }
            | Self::ViewFileTooLarge { .. }
            | Self::ViewInvalidEntity { .. }
            | Self::ViewInvalidUtf8 { .. }
            | Self::ViewInvalidValue { .. }
            | Self::ViewLimitExceeded { .. }
            | Self::ViewMaxDepthExceeded { .. }
            | Self::ViewMissingField { .. }
            | Self::ViewUnexpectedDirective { .. }
            | Self::WasmApprovalRequired
            | Self::WasmArtifactMissing
            | Self::WasmDisabled
            | Self::WasmExecutionFailed { .. }
            | Self::WasmModuleTooLarge { .. }
            | Self::WasmNotDeclared
            | Self::WasmPayloadTooLarge { .. }
            | Self::WasmRuntimeUnavailable => None,
            Self::Io(source) => Some(source),
            Self::ManifestNomBase(source) | Self::ViewNomBase(source) => Some(source),
        }
    }
}

impl From<IoError> for PluginError {
    fn from(error: IoError) -> Self {
        Self::Io(error)
    }
}

impl From<NomBaseError> for PluginError {
    fn from(error: NomBaseError) -> Self {
        Self::ManifestNomBase(error)
    }
}

/// Sanitizes and bounds an observed `plugin_spec` or `view_spec` value for safe diagnostic display.
pub(crate) fn sanitize_spec_token(raw: &str) -> Option<String> {
    let mut sanitized = String::new();
    let mut count = 0usize;
    for ch in raw.trim().chars() {
        if count >= MAX_DIAGNOSTIC_SPEC_SCALARS {
            break;
        }
        if ch.is_control()
            || matches!(
                ch,
                '\'' | '\u{061C}'
                    | '\u{200E}'
                    | '\u{200F}'
                    | '\u{202A}'..='\u{202E}'
                    | '\u{2066}'..='\u{2069}'
            )
        {
            continue;
        }
        sanitized.push(ch);
        count += 1;
    }
    (!sanitized.is_empty()).then_some(sanitized)
}

#[cfg(test)]
mod tests {
    use std::io::ErrorKind;

    use stratomicon_library::NomBaseErrorCode;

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
    fn manifest_and_ruleset_errors_expose_stable_codes_and_source_chaining() {
        let nom_error = NomBaseError::new(NomBaseErrorCode::MissingVersionHeader, 1, 1);
        assert_error_codes(vec![
            (
                PluginError::ManifestDuplicateBlock {
                    directive: "ui".into(),
                    line: 9,
                },
                "manifest_duplicate_block",
            ),
            (
                PluginError::ManifestDuplicateField {
                    field: "name".into(),
                    line: 5,
                },
                "manifest_duplicate_field",
            ),
            (
                PluginError::ManifestFileTooLarge {
                    length: 300_000,
                    max_length: 262_144,
                },
                "manifest_file_too_large",
            ),
            (
                PluginError::ManifestInvalidEntity { line: 3 },
                "manifest_invalid_entity",
            ),
            (
                PluginError::ManifestInvalidValue { line: 4 },
                "manifest_invalid_value",
            ),
            (
                PluginError::ManifestLimitExceeded { limit: 32 },
                "manifest_limit_exceeded",
            ),
            (
                PluginError::ManifestMaxDepthExceeded { max_depth: 2 },
                "manifest_max_depth_exceeded",
            ),
            (
                PluginError::ManifestMissingField { field: "name" },
                "manifest_missing_field",
            ),
            (
                PluginError::ManifestNomBase(nom_error),
                "manifest_nom_base_error",
            ),
            (
                PluginError::ManifestUnexpectedDirective {
                    directive: "unknown".into(),
                    line: 7,
                },
                "manifest_unexpected_directive",
            ),
            (
                PluginError::RulesetFileNotFound {
                    path: "rulesets/board.nom".into(),
                },
                "plugin_ruleset_not_found",
            ),
            (
                PluginError::RulesetFileTooLarge {
                    length: 300_000,
                    max_length: 262_144,
                },
                "plugin_ruleset_too_large",
            ),
            (
                PluginError::RulesetInvalidUtf8 {
                    path: "rulesets/board.nom".into(),
                },
                "plugin_ruleset_invalid_utf8",
            ),
            (
                PluginError::SeedFileNotFound {
                    path: "assets/starter/Welcome.nom".into(),
                },
                "plugin_seed_not_found",
            ),
            (
                PluginError::SeedFileTooLarge {
                    length: 300_000,
                    max_length: 262_144,
                },
                "plugin_seed_too_large",
            ),
            (
                PluginError::SeedInvalidUtf8 {
                    path: "assets/starter/Welcome.nom".into(),
                },
                "plugin_seed_invalid_utf8",
            ),
            (
                PluginError::UnsupportedPluginSpec {
                    found: Some("0.4.0".into()),
                    line: 4,
                },
                "unsupported_plugin_spec",
            ),
            (
                PluginError::UnsupportedPluginSpec {
                    found: None,
                    line: 3,
                },
                "unsupported_plugin_spec",
            ),
            (
                PluginError::UnsupportedViewSpec {
                    found: Some("0.2.0".into()),
                    line: 4,
                },
                "unsupported_view_spec",
            ),
        ]);

        let spec_with_found = PluginError::UnsupportedPluginSpec {
            found: Some("0.4.0".into()),
            line: 4,
        };
        assert_eq!(
            spec_with_found.to_string(),
            "Plugin manifest must declare supported plugin_spec 0.5.0. (found '0.4.0', line 4)"
        );
        let spec_missing = PluginError::UnsupportedPluginSpec {
            found: None,
            line: 3,
        };
        assert_eq!(
            spec_missing.to_string(),
            "Plugin manifest must declare supported plugin_spec 0.5.0. (missing field 'plugin_spec', line 3)"
        );
        assert_eq!(
            sanitize_spec_token(" 0.4.0\n\u{202E}' "),
            Some("0.4.0".to_owned())
        );

        let wrapped_nom = PluginError::ManifestNomBase(nom_error);
        assert!(wrapped_nom.source().is_some());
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
                PluginError::HostPermissionApprovalRequired {
                    permission: "system_fs:read",
                },
                "host_permission_approval_required",
            ),
            (
                PluginError::InvalidArchive {
                    reason: "bad zip".into(),
                },
                "invalid_plugin_archive",
            ),
            (PluginError::InvalidCommandName, "invalid_plugin_command"),
            (
                PluginError::InvalidDirectiveNamespace,
                "invalid_plugin_directive_namespace",
            ),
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
