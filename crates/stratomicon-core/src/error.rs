// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Typed domain error definitions for `stratomicon-core`.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::io::Error as IoError;

use stratomicon_plugin::PluginError;

/// Sanitized message for unescaped ASCII control characters in `config.nom`.
const MSG_CONFIG_CONTROL_CHARACTER: &str =
    "Configuration string contains an unescaped control character.";
/// Sanitized message for oversized `config.nom` files.
const MSG_CONFIG_FILE_TOO_LARGE: &str = "Configuration file exceeds the maximum allowed size.";
/// Sanitized message for invalid escape sequences in `config.nom`.
const MSG_CONFIG_INVALID_ESCAPE: &str =
    "Configuration string contains an unsupported escape sequence.";
/// Sanitized message for invalid `config.nom` option keys.
const MSG_CONFIG_INVALID_KEY: &str =
    "Configuration key must use lowercase ASCII letters, digits, hyphens, or underscores.";
/// Sanitized message for invalid `config.nom` scope identifiers.
const MSG_CONFIG_INVALID_SCOPE: &str =
    "Configuration scope must be a unique lowercase module or plugin identifier.";
/// Sanitized message for scopes exceeding the option cap.
const MSG_CONFIG_MAX_OPTIONS: &str = "Configuration scope exceeds the maximum option count.";
/// Sanitized message for config files exceeding the scope cap.
const MSG_CONFIG_MAX_SCOPES: &str = "Configuration file exceeds the maximum scope count.";
/// Sanitized message for forbidden cross-scope plugin config mutations.
const MSG_CONFIG_SCOPE_FORBIDDEN: &str =
    "Plugins may only modify configuration options inside their own plugin scope.";
/// Sanitized message for unexpected tokens in `config.nom`.
const MSG_CONFIG_UNEXPECTED_TOKEN: &str = "Configuration syntax contains an unexpected token.";
/// Sanitized message for unterminated strings in `config.nom`.
const MSG_CONFIG_UNTERMINATED_STRING: &str =
    "Configuration contains an unterminated quoted string.";
/// Sanitized message for oversized `config.nom` option values.
const MSG_CONFIG_VALUE_TOO_LARGE: &str = "Configuration value exceeds the maximum allowed bound.";
/// Sanitized message for event subscriber capacity exhaustion.
const MSG_EVENT_SUBSCRIBER_LIMIT: &str =
    "Maximum number of core event subscribers has been reached.";
/// Sanitized message for invalid file handler target selections.
const MSG_INVALID_FILE_HANDLER: &str =
    "File handler must be external, none, auto, or an active plugin handling this extension.";
/// Sanitized message for invalid Stratomicon identifiers.
const MSG_INVALID_IDENTIFIER: &str =
    "Identifier must use lowercase ASCII letters, digits, hyphens, or underscores.";
/// Sanitized message for attempting to save `.nom` files via raw-text endpoints.
const MSG_INVALID_RAW_TEXT_PATH: &str =
    "Raw text editor cannot overwrite canonical .nom documents directly.";
/// Sanitized message for invalid relative `.nom` paths.
const MSG_INVALID_RELATIVE_NOM_PATH: &str =
    "Relative path must be a safe vault path ending in .nom.";
/// Sanitized message for unescaped ASCII control characters in `.nom` documents.
const MSG_NOM_CONTROL_CHARACTER: &str = "Document string contains an unescaped control character.";
/// Sanitized message for unsupported escape sequences in `.nom` documents.
const MSG_NOM_INVALID_ESCAPE: &str = "Document string contains an unsupported escape sequence.";
/// Sanitized message for heading levels outside `1..=6`.
const MSG_NOM_INVALID_HEADING_LEVEL: &str =
    "Heading block level must be an integer between 1 and 6.";
/// Sanitized message for statements exceeding argument caps.
const MSG_NOM_MAX_ARGS: &str = "Document statement exceeds the maximum argument count.";
/// Sanitized message for blocks exceeding statement caps.
const MSG_NOM_MAX_STATEMENTS: &str = "Document block exceeds the maximum statement count.";
/// Sanitized message for unterminated `.nom` quoted strings.
const MSG_NOM_UNTERMINATED_STRING: &str = "Document contains an unterminated quoted string.";
/// Sanitized message for unsupported or `.nom` file handling extension overrides.
const MSG_UNSUPPORTED_FILE_HANDLER_EXT: &str =
    "File handling preferences apply only to known non-.nom file extensions.";
/// Sanitized message for vaults exceeding the file cap.
const MSG_VAULT_FILE_LIMIT: &str = "Vault exceeds the maximum supported file count.";
/// Sanitized message for registered vault lists exceeding the cap.
const MSG_VAULT_LIMIT: &str = "Registered vault list exceeds the maximum supported count.";

/// Represents a domain validation, parsing, or storage failure inside `stratomicon-core`.
#[derive(Debug)]
pub enum CoreError {
    /// Quoted string in `config.nom` contained an unescaped ASCII control character.
    ConfigControlCharacter {
        /// One-based line number where the control character appeared.
        line: usize,
    },
    /// Raw `config.nom` input exceeded the maximum permitted byte length.
    ConfigFileTooLarge {
        /// Byte length of the rejected input.
        length: usize,
        /// Maximum allowed byte length.
        max_length: usize,
    },
    /// Quoted string in `config.nom` contained an unsupported escape sequence.
    ConfigInvalidEscape {
        /// One-based line number where the invalid escape appeared.
        line: usize,
    },
    /// Configuration option key failed lowercase identifier validation.
    ConfigInvalidKey,
    /// Configuration module or plugin scope identifier was invalid or duplicated.
    ConfigInvalidScope,
    /// Configuration option value failed syntax or type validation.
    ConfigInvalidValue {
        /// One-based line number where the invalid value appeared.
        line: usize,
    },
    /// Configuration scope exceeded the maximum option count.
    ConfigMaxOptionsExceeded {
        /// Maximum permitted options per scope.
        max_options: usize,
    },
    /// Configuration file exceeded the maximum scope count.
    ConfigMaxScopesExceeded {
        /// Maximum permitted scopes per configuration file.
        max_scopes: usize,
    },
    /// Plugin attempted to modify configuration outside its own plugin scope.
    ConfigScopeForbidden,
    /// Parser encountered an unexpected token in `config.nom`.
    ConfigUnexpectedToken {
        /// One-based line number where parsing failed.
        line: usize,
    },
    /// Quoted string in `config.nom` reached end of line or input without a closing quote.
    ConfigUnterminatedString {
        /// One-based line number where the string started.
        line: usize,
    },
    /// Configuration string or list value exceeded maximum permitted bounds.
    ConfigValueTooLarge {
        /// Actual byte length or item count.
        length: usize,
        /// Maximum permitted byte length or item count.
        max_length: usize,
    },
    /// Raw `.nom` source declared a different document identifier than the target document.
    DocumentIdMismatch,
    /// Requested document identifier does not exist in the active vault.
    DocumentNotFound,
    /// Two `.nom` files in the vault declared the same document identifier.
    DuplicateDocumentId,
    /// Vault path input was empty or contained only whitespace.
    EmptyVaultPath,
    /// Event bus reached the maximum number of concurrent subscribers.
    EventSubscriberLimitExceeded {
        /// Maximum permitted concurrent event subscribers.
        max_subscribers: usize,
    },
    /// Requested non-`.nom` vault file does not exist on disk.
    FileNotFound,
    /// Target folder name already exists as a folder in the same parent directory.
    FolderAlreadyExists,
    /// Requested vault folder does not exist on disk.
    FolderNotFound,
    /// `SQLite` index operation failed with a wrapped cause.
    IndexFailure(Box<dyn Error + Send + Sync>),
    /// Selected file handler value was invalid or targeted an inactive or non-matching plugin.
    InvalidFileHandlerSelection,
    /// Single vault folder name was empty, oversized, hidden, reserved, or contained forbidden characters.
    InvalidFolderName,
    /// Document or block identifier failed syntax or length validation.
    InvalidIdentifier,
    /// Diagnostic log level token was not one of `debug`, `info`, `warn`, `error`, or `crash`.
    InvalidLogLevel,
    /// Diagnostic log subsystem token did not match a recognized core subsystem.
    InvalidLogSubsystem,
    /// Raw text save attempted to bypass canonical `.nom` persistence.
    InvalidRawTextPath,
    /// Relative folder path failed safety or segment validation.
    InvalidRelativeFolderPath,
    /// Relative `.nom` path failed safety or extension validation.
    InvalidRelativeNomPath,
    /// Relative vault file path failed safety or segment validation.
    InvalidRelativeVaultPath,
    /// Vault folder name was empty, oversized, hidden, or contained forbidden characters.
    InvalidVaultName,
    /// Vault path contained a forbidden segment such as `.`, `..`, control bytes, or root only.
    InvalidVaultPathSegment,
    /// Filesystem I/O failed with a wrapped OS error.
    Io(IoError),
    /// Quoted string in `.nom` contained an unescaped ASCII control character.
    NomControlCharacter {
        /// One-based line number where the control character appeared.
        line: usize,
    },
    /// Document contained two blocks with the same block identifier.
    NomDuplicateBlockId,
    /// Raw `.nom` input exceeded the maximum permitted byte length.
    NomFileTooLarge {
        /// Byte length of the rejected input.
        length: usize,
        /// Maximum allowed byte length.
        max_length: usize,
    },
    /// Quoted string in `.nom` contained an unsupported escape sequence.
    NomInvalidEscape {
        /// One-based line number where the invalid escape appeared.
        line: usize,
    },
    /// Heading block declared a level outside the supported range (`1` to `6`).
    NomInvalidHeadingLevel {
        /// One-based line number where the invalid heading level appeared.
        line: usize,
    },
    /// Directive argument had an invalid semantic value.
    NomInvalidValue {
        /// One-based line number where the invalid value appeared.
        line: usize,
    },
    /// Statement exceeded the maximum argument count.
    NomMaxArgsExceeded {
        /// Maximum permitted arguments per statement.
        max_arguments: usize,
    },
    /// Document exceeded the maximum block count.
    NomMaxBlocksExceeded {
        /// Maximum permitted blocks per document.
        max_blocks: usize,
    },
    /// Block nesting exceeded the maximum permitted depth.
    NomMaxDepthExceeded {
        /// Maximum permitted nesting depth.
        max_depth: usize,
    },
    /// Block exceeded the maximum statement count.
    NomMaxStatementsExceeded {
        /// Maximum permitted statements per block.
        max_statements: usize,
    },
    /// Required document or block field was omitted.
    NomMissingField {
        /// Static name of the missing required field.
        field: &'static str,
    },
    /// Single token exceeded the maximum byte length.
    NomTokenTooLong {
        /// Maximum permitted token byte length.
        max_length: usize,
    },
    /// Parser encountered an unexpected token or end of input.
    NomUnexpectedToken {
        /// One-based line number where parsing failed.
        line: usize,
    },
    /// Quoted string reached end of line or input without a closing quote.
    NomUnterminatedString {
        /// One-based line number where the string started.
        line: usize,
    },
    /// Vault path contained a null byte.
    NullByteInVaultPath,
    /// Plugin subsystem validation, policy, or sandbox execution failed.
    Plugin(PluginError),
    /// Raw text file exceeded the maximum editable byte limit.
    RawTextFileTooLarge {
        /// Byte length of the rejected file or payload.
        length: usize,
        /// Maximum permitted byte length.
        max_length: usize,
    },
    /// Raw text content contained forbidden binary NUL bytes.
    RawTextInvalidContent,
    /// Target relative path already exists on disk.
    TargetPathExists,
    /// Target folder name collides with an existing regular file in the same parent directory.
    TargetPathIsFile,
    /// File handling override targeted `.nom`, an unknown extension, or an invalid extension token.
    UnsupportedFileHandlerExtension,
    /// Vault exceeded the maximum supported number of `.nom` files.
    VaultFileLimitExceeded {
        /// Maximum permitted `.nom` files in a vault.
        max_files: usize,
    },
    /// Known vault list exceeded the maximum supported entry count.
    VaultLimitExceeded {
        /// Maximum permitted registered vaults.
        max_vaults: usize,
    },
    /// Attempted to move a vault directory inside itself.
    VaultMoveIntoSelf,
    /// Referenced vault identifier or directory was not found.
    VaultNotFound,
    /// Operation requires an open vault before execution.
    VaultNotOpen,
    /// Vault path exceeded the maximum allowed byte length.
    VaultPathTooLong {
        /// Byte length of the rejected input.
        length: usize,
        /// Maximum allowed byte length.
        max_length: usize,
    },
}

impl CoreError {
    /// Returns a stable machine-readable error code for transport boundaries.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::ConfigControlCharacter { .. } => "config_control_character",
            Self::ConfigFileTooLarge { .. } => "config_file_too_large",
            Self::ConfigInvalidEscape { .. } => "config_invalid_escape",
            Self::ConfigInvalidKey => "config_invalid_key",
            Self::ConfigInvalidScope => "config_invalid_scope",
            Self::ConfigInvalidValue { .. } => "config_invalid_value",
            Self::ConfigMaxOptionsExceeded { .. } => "config_max_options_exceeded",
            Self::ConfigMaxScopesExceeded { .. } => "config_max_scopes_exceeded",
            Self::ConfigScopeForbidden => "config_scope_forbidden",
            Self::ConfigUnexpectedToken { .. } => "config_unexpected_token",
            Self::ConfigUnterminatedString { .. } => "config_unterminated_string",
            Self::ConfigValueTooLarge { .. } => "config_value_too_large",
            Self::DocumentIdMismatch => "document_id_mismatch",
            Self::DocumentNotFound => "document_not_found",
            Self::DuplicateDocumentId => "duplicate_document_id",
            Self::EmptyVaultPath => "empty_vault_path",
            Self::EventSubscriberLimitExceeded { .. } => "event_subscriber_limit_exceeded",
            Self::FileNotFound => "file_not_found",
            Self::FolderAlreadyExists => "folder_already_exists",
            Self::FolderNotFound => "folder_not_found",
            Self::IndexFailure(_) => "index_failure",
            Self::InvalidFileHandlerSelection => "invalid_file_handler_selection",
            Self::InvalidFolderName => "invalid_folder_name",
            Self::InvalidIdentifier => "invalid_identifier",
            Self::InvalidLogLevel => "invalid_log_level",
            Self::InvalidLogSubsystem => "invalid_log_subsystem",
            Self::InvalidRawTextPath => "invalid_raw_text_path",
            Self::InvalidRelativeFolderPath => "invalid_relative_folder_path",
            Self::InvalidRelativeNomPath => "invalid_relative_nom_path",
            Self::InvalidRelativeVaultPath => "invalid_relative_vault_path",
            Self::InvalidVaultName => "invalid_vault_name",
            Self::InvalidVaultPathSegment => "invalid_vault_path_segment",
            Self::Io(_) => "io_error",
            Self::NomControlCharacter { .. } => "nom_control_character",
            Self::NomDuplicateBlockId => "nom_duplicate_block_id",
            Self::NomFileTooLarge { .. } => "nom_file_too_large",
            Self::NomInvalidEscape { .. } => "nom_invalid_escape",
            Self::NomInvalidHeadingLevel { .. } => "nom_invalid_heading_level",
            Self::NomInvalidValue { .. } => "nom_invalid_value",
            Self::NomMaxArgsExceeded { .. } => "nom_max_args_exceeded",
            Self::NomMaxBlocksExceeded { .. } => "nom_max_blocks_exceeded",
            Self::NomMaxDepthExceeded { .. } => "nom_max_depth_exceeded",
            Self::NomMaxStatementsExceeded { .. } => "nom_max_statements_exceeded",
            Self::NomMissingField { .. } => "nom_missing_field",
            Self::NomTokenTooLong { .. } => "nom_token_too_long",
            Self::NomUnexpectedToken { .. } => "nom_unexpected_token",
            Self::NomUnterminatedString { .. } => "nom_unterminated_string",
            Self::NullByteInVaultPath => "null_byte_in_vault_path",
            Self::Plugin(error) => error.code(),
            Self::RawTextFileTooLarge { .. } => "raw_text_file_too_large",
            Self::RawTextInvalidContent => "raw_text_invalid_content",
            Self::TargetPathExists => "target_path_exists",
            Self::TargetPathIsFile => "target_path_is_file",
            Self::UnsupportedFileHandlerExtension => "unsupported_file_handler_extension",
            Self::VaultFileLimitExceeded { .. } => "vault_file_limit_exceeded",
            Self::VaultLimitExceeded { .. } => "vault_limit_exceeded",
            Self::VaultMoveIntoSelf => "vault_move_into_self",
            Self::VaultNotFound => "vault_not_found",
            Self::VaultNotOpen => "vault_not_open",
            Self::VaultPathTooLong { .. } => "vault_path_too_long",
        }
    }

    /// Returns a sanitized Sentence-case message safe to expose over IPC or HTTP.
    #[must_use]
    pub const fn public_message(&self) -> &'static str {
        match self {
            Self::ConfigControlCharacter { .. } => MSG_CONFIG_CONTROL_CHARACTER,
            Self::ConfigFileTooLarge { .. } => MSG_CONFIG_FILE_TOO_LARGE,
            Self::ConfigInvalidEscape { .. } => MSG_CONFIG_INVALID_ESCAPE,
            Self::ConfigInvalidKey => MSG_CONFIG_INVALID_KEY,
            Self::ConfigInvalidScope => MSG_CONFIG_INVALID_SCOPE,
            Self::ConfigInvalidValue { .. } => "Configuration option has an invalid value.",
            Self::ConfigMaxOptionsExceeded { .. } => MSG_CONFIG_MAX_OPTIONS,
            Self::ConfigMaxScopesExceeded { .. } => MSG_CONFIG_MAX_SCOPES,
            Self::ConfigScopeForbidden => MSG_CONFIG_SCOPE_FORBIDDEN,
            Self::ConfigUnexpectedToken { .. } => MSG_CONFIG_UNEXPECTED_TOKEN,
            Self::ConfigUnterminatedString { .. } => MSG_CONFIG_UNTERMINATED_STRING,
            Self::ConfigValueTooLarge { .. } => MSG_CONFIG_VALUE_TOO_LARGE,
            Self::DocumentIdMismatch => "Raw document ID must match the active document ID.",
            Self::DocumentNotFound => "Document was not found.",
            Self::DuplicateDocumentId => "Vault contains duplicate document IDs.",
            Self::EmptyVaultPath => "Vault path must not be empty.",
            Self::EventSubscriberLimitExceeded { .. } => MSG_EVENT_SUBSCRIBER_LIMIT,
            Self::FileNotFound => "Requested vault file was not found.",
            Self::FolderAlreadyExists => "A folder with that name already exists in this location.",
            Self::FolderNotFound => "Requested vault folder was not found.",
            Self::IndexFailure(_) => "SQLite index operation failed.",
            Self::InvalidFileHandlerSelection => MSG_INVALID_FILE_HANDLER,
            Self::InvalidFolderName => "Folder name must be a single valid folder name.",
            Self::InvalidIdentifier => MSG_INVALID_IDENTIFIER,
            Self::InvalidLogLevel => "Log level must be one of debug, info, warn, error, or crash.",
            Self::InvalidLogSubsystem => "Log subsystem must be a valid core subsystem identifier.",
            Self::InvalidRawTextPath => MSG_INVALID_RAW_TEXT_PATH,
            Self::InvalidRelativeFolderPath => "Folder path must be a safe relative vault path.",
            Self::InvalidRelativeNomPath => MSG_INVALID_RELATIVE_NOM_PATH,
            Self::InvalidRelativeVaultPath => "File path must be a safe relative vault path.",
            Self::InvalidVaultName => "Vault name must be a single valid folder name.",
            Self::InvalidVaultPathSegment => "Vault path contains an invalid segment.",
            Self::Io(_) => "Local vault file operation failed.",
            Self::NomControlCharacter { .. } => MSG_NOM_CONTROL_CHARACTER,
            Self::NomDuplicateBlockId => "Document contains duplicate block IDs.",
            Self::NomFileTooLarge { .. } => "Document exceeds the maximum allowed size.",
            Self::NomInvalidEscape { .. } => MSG_NOM_INVALID_ESCAPE,
            Self::NomInvalidHeadingLevel { .. } => MSG_NOM_INVALID_HEADING_LEVEL,
            Self::NomInvalidValue { .. } => "Document contains an invalid directive value.",
            Self::NomMaxArgsExceeded { .. } => MSG_NOM_MAX_ARGS,
            Self::NomMaxBlocksExceeded { .. } => "Document exceeds the maximum block count.",
            Self::NomMaxDepthExceeded { .. } => "Document exceeds the maximum block nesting depth.",
            Self::NomMaxStatementsExceeded { .. } => MSG_NOM_MAX_STATEMENTS,
            Self::NomMissingField { .. } => "Document is missing a required field.",
            Self::NomTokenTooLong { .. } => "Document token exceeds the maximum length.",
            Self::NomUnexpectedToken { .. } => "Document syntax contains an unexpected token.",
            Self::NomUnterminatedString { .. } => MSG_NOM_UNTERMINATED_STRING,
            Self::NullByteInVaultPath => "Vault path must not contain null bytes.",
            Self::Plugin(error) => error.public_message(),
            Self::RawTextFileTooLarge { .. } => "Raw text file exceeds the maximum allowed size.",
            Self::RawTextInvalidContent => "Raw text content must not contain null bytes.",
            Self::TargetPathExists => "Target file path already exists in the vault.",
            Self::TargetPathIsFile => "A file with that name already exists in this location.",
            Self::UnsupportedFileHandlerExtension => MSG_UNSUPPORTED_FILE_HANDLER_EXT,
            Self::VaultFileLimitExceeded { .. } => MSG_VAULT_FILE_LIMIT,
            Self::VaultLimitExceeded { .. } => MSG_VAULT_LIMIT,
            Self::VaultMoveIntoSelf => "Vault cannot be moved inside itself.",
            Self::VaultNotFound => "Requested vault was not found.",
            Self::VaultNotOpen => "No vault is currently open.",
            Self::VaultPathTooLong { .. } => "Vault path exceeds the maximum allowed length.",
        }
    }
}

impl Display for CoreError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        match self {
            Self::ConfigControlCharacter { line }
            | Self::ConfigInvalidEscape { line }
            | Self::ConfigInvalidValue { line }
            | Self::ConfigUnexpectedToken { line }
            | Self::ConfigUnterminatedString { line }
            | Self::NomControlCharacter { line }
            | Self::NomInvalidEscape { line }
            | Self::NomInvalidHeadingLevel { line }
            | Self::NomInvalidValue { line }
            | Self::NomUnexpectedToken { line }
            | Self::NomUnterminatedString { line } => {
                write!(formatter, "{} (line {line})", self.public_message())
            }
            Self::ConfigFileTooLarge { length, max_length }
            | Self::ConfigValueTooLarge { length, max_length }
            | Self::NomFileTooLarge { length, max_length }
            | Self::RawTextFileTooLarge { length, max_length }
            | Self::VaultPathTooLong { length, max_length } => {
                write!(
                    formatter,
                    "{} ({length} > {max_length} bytes)",
                    self.public_message()
                )
            }
            Self::ConfigMaxOptionsExceeded { max_options: limit }
            | Self::ConfigMaxScopesExceeded { max_scopes: limit }
            | Self::EventSubscriberLimitExceeded {
                max_subscribers: limit,
            }
            | Self::NomMaxArgsExceeded {
                max_arguments: limit,
            }
            | Self::NomMaxBlocksExceeded { max_blocks: limit }
            | Self::NomMaxDepthExceeded { max_depth: limit }
            | Self::NomMaxStatementsExceeded {
                max_statements: limit,
            }
            | Self::VaultFileLimitExceeded { max_files: limit }
            | Self::VaultLimitExceeded { max_vaults: limit } => {
                write!(formatter, "{} (max {limit})", self.public_message())
            }
            Self::NomMissingField { field } => {
                write!(formatter, "{} ({field})", self.public_message())
            }
            Self::NomTokenTooLong { max_length } => {
                write!(
                    formatter,
                    "{} (max {max_length} bytes)",
                    self.public_message()
                )
            }
            Self::Plugin(error) => Display::fmt(error, formatter),
            Self::ConfigInvalidKey
            | Self::ConfigInvalidScope
            | Self::ConfigScopeForbidden
            | Self::DocumentIdMismatch
            | Self::DocumentNotFound
            | Self::DuplicateDocumentId
            | Self::EmptyVaultPath
            | Self::FileNotFound
            | Self::FolderAlreadyExists
            | Self::FolderNotFound
            | Self::IndexFailure(_)
            | Self::InvalidFileHandlerSelection
            | Self::InvalidFolderName
            | Self::InvalidIdentifier
            | Self::InvalidLogLevel
            | Self::InvalidLogSubsystem
            | Self::InvalidRawTextPath
            | Self::InvalidRelativeFolderPath
            | Self::InvalidRelativeNomPath
            | Self::InvalidRelativeVaultPath
            | Self::InvalidVaultName
            | Self::InvalidVaultPathSegment
            | Self::Io(_)
            | Self::NomDuplicateBlockId
            | Self::NullByteInVaultPath
            | Self::RawTextInvalidContent
            | Self::TargetPathExists
            | Self::TargetPathIsFile
            | Self::UnsupportedFileHandlerExtension
            | Self::VaultMoveIntoSelf
            | Self::VaultNotFound
            | Self::VaultNotOpen => formatter.write_str(self.public_message()),
        }
    }
}

impl Error for CoreError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::IndexFailure(source) => Some(source.as_ref()),
            Self::Io(source) => Some(source),
            Self::Plugin(source) => Some(source),
            Self::ConfigControlCharacter { .. }
            | Self::ConfigFileTooLarge { .. }
            | Self::ConfigInvalidEscape { .. }
            | Self::ConfigInvalidKey
            | Self::ConfigInvalidScope
            | Self::ConfigInvalidValue { .. }
            | Self::ConfigMaxOptionsExceeded { .. }
            | Self::ConfigMaxScopesExceeded { .. }
            | Self::ConfigScopeForbidden
            | Self::ConfigUnexpectedToken { .. }
            | Self::ConfigUnterminatedString { .. }
            | Self::ConfigValueTooLarge { .. }
            | Self::DocumentIdMismatch
            | Self::DocumentNotFound
            | Self::DuplicateDocumentId
            | Self::EmptyVaultPath
            | Self::EventSubscriberLimitExceeded { .. }
            | Self::FileNotFound
            | Self::FolderAlreadyExists
            | Self::FolderNotFound
            | Self::InvalidFileHandlerSelection
            | Self::InvalidFolderName
            | Self::InvalidIdentifier
            | Self::InvalidLogLevel
            | Self::InvalidLogSubsystem
            | Self::InvalidRawTextPath
            | Self::InvalidRelativeFolderPath
            | Self::InvalidRelativeNomPath
            | Self::InvalidRelativeVaultPath
            | Self::InvalidVaultName
            | Self::InvalidVaultPathSegment
            | Self::NomControlCharacter { .. }
            | Self::NomDuplicateBlockId
            | Self::NomFileTooLarge { .. }
            | Self::NomInvalidEscape { .. }
            | Self::NomInvalidHeadingLevel { .. }
            | Self::NomInvalidValue { .. }
            | Self::NomMaxArgsExceeded { .. }
            | Self::NomMaxBlocksExceeded { .. }
            | Self::NomMaxDepthExceeded { .. }
            | Self::NomMaxStatementsExceeded { .. }
            | Self::NomMissingField { .. }
            | Self::NomTokenTooLong { .. }
            | Self::NomUnexpectedToken { .. }
            | Self::NomUnterminatedString { .. }
            | Self::NullByteInVaultPath
            | Self::RawTextFileTooLarge { .. }
            | Self::RawTextInvalidContent
            | Self::TargetPathExists
            | Self::TargetPathIsFile
            | Self::UnsupportedFileHandlerExtension
            | Self::VaultFileLimitExceeded { .. }
            | Self::VaultLimitExceeded { .. }
            | Self::VaultMoveIntoSelf
            | Self::VaultNotFound
            | Self::VaultNotOpen
            | Self::VaultPathTooLong { .. } => None,
        }
    }
}

impl From<IoError> for CoreError {
    fn from(error: IoError) -> Self {
        Self::Io(error)
    }
}

impl From<PluginError> for CoreError {
    fn from(error: PluginError) -> Self {
        Self::Plugin(error)
    }
}

#[cfg(test)]
mod tests {
    use std::io::ErrorKind;

    use super::*;

    fn assert_error_metadata(cases: Vec<(CoreError, &str, &str)>) {
        for (error, expected_code, expected_fragment) in cases {
            assert_eq!(error.code(), expected_code, "code mismatch for {error:?}");
            let message = error.public_message().to_ascii_lowercase();
            assert!(
                message.contains(expected_fragment),
                "message `{message}` missing `{expected_fragment}` for {error:?}"
            );
            assert!(
                !message.contains("/secret/path") && !message.contains("raw sql text"),
                "public message must sanitize internal error details for {error:?}"
            );
            assert!(
                error.to_string().contains(error.public_message()),
                "display must include public message for {error:?}"
            );
        }
    }

    #[test]
    fn vault_and_io_error_variants_expose_codes_and_source_chaining() {
        assert_error_metadata(vec![
            (
                CoreError::DocumentIdMismatch,
                "document_id_mismatch",
                "match",
            ),
            (CoreError::DocumentNotFound, "document_not_found", "found"),
            (
                CoreError::DuplicateDocumentId,
                "duplicate_document_id",
                "duplicate",
            ),
            (CoreError::EmptyVaultPath, "empty_vault_path", "empty"),
            (
                CoreError::IndexFailure(Box::new(IoError::other("raw sql text"))),
                "index_failure",
                "sqlite",
            ),
            (
                CoreError::InvalidFileHandlerSelection,
                "invalid_file_handler_selection",
                "handler",
            ),
            (
                CoreError::InvalidIdentifier,
                "invalid_identifier",
                "identifier",
            ),
            (
                CoreError::InvalidRelativeFolderPath,
                "invalid_relative_folder_path",
                "folder",
            ),
            (
                CoreError::InvalidRelativeNomPath,
                "invalid_relative_nom_path",
                ".nom",
            ),
            (CoreError::InvalidVaultName, "invalid_vault_name", "folder"),
            (
                CoreError::InvalidVaultPathSegment,
                "invalid_vault_path_segment",
                "invalid",
            ),
            (
                CoreError::Io(IoError::new(ErrorKind::NotFound, "/secret/path")),
                "io_error",
                "file",
            ),
            (
                CoreError::NullByteInVaultPath,
                "null_byte_in_vault_path",
                "null",
            ),
            (CoreError::TargetPathExists, "target_path_exists", "exists"),
            (
                CoreError::UnsupportedFileHandlerExtension,
                "unsupported_file_handler_extension",
                "extension",
            ),
            (
                CoreError::VaultFileLimitExceeded { max_files: 10_000 },
                "vault_file_limit_exceeded",
                "file",
            ),
            (
                CoreError::VaultLimitExceeded { max_vaults: 64 },
                "vault_limit_exceeded",
                "maximum",
            ),
            (
                CoreError::VaultMoveIntoSelf,
                "vault_move_into_self",
                "itself",
            ),
            (CoreError::VaultNotFound, "vault_not_found", "found"),
            (CoreError::VaultNotOpen, "vault_not_open", "open"),
            (
                CoreError::VaultPathTooLong {
                    length: 5000,
                    max_length: 4096,
                },
                "vault_path_too_long",
                "maximum",
            ),
        ]);

        let io_error = CoreError::Io(IoError::new(ErrorKind::PermissionDenied, "denied"));
        assert!(io_error.source().is_some(), "Io must chain source error");

        let index_error = CoreError::IndexFailure(Box::new(IoError::other("sqlite")));
        assert!(
            index_error.source().is_some(),
            "IndexFailure must chain source error"
        );
    }

    #[test]
    fn folder_rename_error_variants_expose_codes_and_messages() {
        assert_error_metadata(vec![
            (
                CoreError::FolderAlreadyExists,
                "folder_already_exists",
                "folder",
            ),
            (CoreError::FolderNotFound, "folder_not_found", "folder"),
            (
                CoreError::InvalidFolderName,
                "invalid_folder_name",
                "folder",
            ),
            (CoreError::TargetPathIsFile, "target_path_is_file", "file"),
        ]);
    }

    #[test]
    fn nom_parse_error_variants_expose_codes_and_messages() {
        assert_error_metadata(vec![
            (
                CoreError::NomControlCharacter { line: 2 },
                "nom_control_character",
                "control",
            ),
            (
                CoreError::NomDuplicateBlockId,
                "nom_duplicate_block_id",
                "duplicate",
            ),
            (
                CoreError::NomFileTooLarge {
                    length: 2_000_000,
                    max_length: 1_048_576,
                },
                "nom_file_too_large",
                "maximum",
            ),
            (
                CoreError::NomInvalidEscape { line: 3 },
                "nom_invalid_escape",
                "escape",
            ),
            (
                CoreError::NomInvalidHeadingLevel { line: 4 },
                "nom_invalid_heading_level",
                "heading",
            ),
            (
                CoreError::NomInvalidValue { line: 4 },
                "nom_invalid_value",
                "value",
            ),
            (
                CoreError::NomMaxArgsExceeded { max_arguments: 32 },
                "nom_max_args_exceeded",
                "argument",
            ),
            (
                CoreError::NomMaxBlocksExceeded { max_blocks: 512 },
                "nom_max_blocks_exceeded",
                "block",
            ),
            (
                CoreError::NomMaxDepthExceeded { max_depth: 2 },
                "nom_max_depth_exceeded",
                "depth",
            ),
            (
                CoreError::NomMaxStatementsExceeded {
                    max_statements: 256,
                },
                "nom_max_statements_exceeded",
                "statement",
            ),
            (
                CoreError::NomMissingField { field: "kind" },
                "nom_missing_field",
                "required",
            ),
            (
                CoreError::NomTokenTooLong { max_length: 65_536 },
                "nom_token_too_long",
                "token",
            ),
            (
                CoreError::NomUnexpectedToken { line: 5 },
                "nom_unexpected_token",
                "unexpected",
            ),
            (
                CoreError::NomUnterminatedString { line: 6 },
                "nom_unterminated_string",
                "unterminated",
            ),
        ]);
    }
}
