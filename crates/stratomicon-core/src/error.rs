// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Typed domain error definitions for `stratomicon-core`.

use std::error::Error;
use std::fmt::{Display, Formatter, Result as FmtResult};
use std::io::Error as IoError;

use stratomicon_library::{NomBaseError, NomBaseErrorCode};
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
    "Identifier must use valid lowercase ASCII letters, digits, hyphens, or underscores.";
/// Sanitized message for attempting to save `.nom` files via raw-text endpoints.
const MSG_INVALID_RAW_TEXT_PATH: &str =
    "Raw text editor cannot overwrite canonical .nom files directly.";
/// Sanitized message for invalid relative `.nom` paths.
const MSG_INVALID_RELATIVE_NOM_PATH: &str =
    "Relative path must be a safe vault path ending in .nom.";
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
    /// Two `.nom` files in the vault declared the same entity identifier.
    DuplicateEntityId,
    /// Vault path input was empty or contained only whitespace.
    EmptyVaultPath,
    /// Structured or raw save attempted to change an existing entity's root directive (`NOM-SYNC-003`).
    EntityDirectiveMismatch,
    /// Structured or raw save declared a different entity identifier than the target entity (`NOM-SYNC-003`).
    EntityIdMismatch,
    /// Requested entity identifier does not exist in the active vault.
    EntityNotFound,
    /// Event bus reached the maximum number of concurrent subscribers.
    EventSubscriberLimitExceeded {
        /// Maximum permitted concurrent event subscribers.
        max_subscribers: usize,
    },
    /// Requested non-`.nom` vault file does not exist on disk.
    FileNotFound,
    /// Target folder name already exists as a folder in the same parent directory.
    FolderAlreadyExists,
    /// Attempted to move a vault folder into itself or one of its descendants.
    FolderMoveIntoSelf,
    /// Attempted to non-recursively delete a folder that still contains entries.
    FolderNotEmpty,
    /// Requested vault folder does not exist on disk.
    FolderNotFound,
    /// `SQLite` index operation failed with a wrapped cause.
    IndexFailure(Box<dyn Error + Send + Sync>),
    /// Selected file handler value was invalid or targeted an inactive or non-matching plugin.
    InvalidFileHandlerSelection,
    /// Single vault folder name was empty, oversized, hidden, reserved, or contained forbidden characters.
    InvalidFolderName,
    /// Entity, block, or directive identifier failed syntax or length validation.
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
    /// Layer 1 `NOM Base 1.0.0` decoding or canonical serialization error.
    NomBase(NomBaseError),
    /// Raw `.nom` input exceeded the maximum permitted byte length.
    NomFileTooLarge {
        /// Byte length of the rejected input.
        length: usize,
        /// Maximum allowed byte length.
        max_length: usize,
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
    /// Structured entity write violated an active `STRAT-RULESET 0.5.0` `Error` diagnostic.
    SchemaValidationFailed {
        /// Sanitized summary of the first blocking ruleset diagnostic.
        detail: String,
    },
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
            Self::DuplicateEntityId => "duplicate_entity_id",
            Self::EmptyVaultPath => "empty_vault_path",
            Self::EntityDirectiveMismatch => "entity_directive_mismatch",
            Self::EntityIdMismatch => "entity_id_mismatch",
            Self::EntityNotFound => "entity_not_found",
            Self::EventSubscriberLimitExceeded { .. } => "event_subscriber_limit_exceeded",
            Self::FileNotFound => "file_not_found",
            Self::FolderAlreadyExists => "folder_already_exists",
            Self::FolderMoveIntoSelf => "folder_move_into_self",
            Self::FolderNotEmpty => "folder_not_empty",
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
            Self::NomBase(error) => nom_base_code_str(error.code),
            Self::NomFileTooLarge { .. } => "nom_file_too_large",
            Self::NullByteInVaultPath => "null_byte_in_vault_path",
            Self::Plugin(error) => error.code(),
            Self::RawTextFileTooLarge { .. } => "raw_text_file_too_large",
            Self::RawTextInvalidContent => "raw_text_invalid_content",
            Self::SchemaValidationFailed { .. } => "schema_validation_failed",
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
            Self::DuplicateEntityId => "Vault contains duplicate entity IDs.",
            Self::EmptyVaultPath => "Vault path must not be empty.",
            Self::EntityDirectiveMismatch => "Entity directive must match the existing entity.",
            Self::EntityIdMismatch => "Entity ID must match the active entity ID.",
            Self::EntityNotFound => "Entity was not found.",
            Self::EventSubscriberLimitExceeded { .. } => MSG_EVENT_SUBSCRIBER_LIMIT,
            Self::FileNotFound => "Requested vault file was not found.",
            Self::FolderAlreadyExists => "A folder with that name already exists in this location.",
            Self::FolderMoveIntoSelf => "Folder cannot be moved inside itself.",
            Self::FolderNotEmpty => "Folder is not empty.",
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
            Self::NomBase(error) => nom_base_public_message(error.code),
            Self::NomFileTooLarge { .. } => "NOM file exceeds the maximum allowed size.",
            Self::NullByteInVaultPath => "Vault path must not contain null bytes.",
            Self::Plugin(error) => error.public_message(),
            Self::RawTextFileTooLarge { .. } => "Raw text file exceeds the maximum allowed size.",
            Self::RawTextInvalidContent => "Raw text content must not contain null bytes.",
            Self::SchemaValidationFailed { .. } => "Entity failed active ruleset validation.",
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
            | Self::ConfigUnterminatedString { line } => {
                write!(formatter, "{} (line {line})", self.public_message())
            }
            Self::NomBase(error) => {
                write!(
                    formatter,
                    "{} (line {}, column {})",
                    self.public_message(),
                    error.line,
                    error.column
                )
            }
            Self::SchemaValidationFailed { detail } => {
                write!(formatter, "{} ({detail})", self.public_message())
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
            | Self::VaultFileLimitExceeded { max_files: limit }
            | Self::VaultLimitExceeded { max_vaults: limit } => {
                write!(formatter, "{} (max {limit})", self.public_message())
            }
            Self::Plugin(error) => Display::fmt(error, formatter),
            Self::ConfigInvalidKey
            | Self::ConfigInvalidScope
            | Self::ConfigScopeForbidden
            | Self::DuplicateEntityId
            | Self::EmptyVaultPath
            | Self::EntityDirectiveMismatch
            | Self::EntityIdMismatch
            | Self::EntityNotFound
            | Self::FileNotFound
            | Self::FolderAlreadyExists
            | Self::FolderMoveIntoSelf
            | Self::FolderNotEmpty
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
            Self::NomBase(source) => Some(source),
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
            | Self::DuplicateEntityId
            | Self::EmptyVaultPath
            | Self::EntityDirectiveMismatch
            | Self::EntityIdMismatch
            | Self::EntityNotFound
            | Self::EventSubscriberLimitExceeded { .. }
            | Self::FileNotFound
            | Self::FolderAlreadyExists
            | Self::FolderMoveIntoSelf
            | Self::FolderNotEmpty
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
            | Self::NomFileTooLarge { .. }
            | Self::NullByteInVaultPath
            | Self::RawTextFileTooLarge { .. }
            | Self::RawTextInvalidContent
            | Self::SchemaValidationFailed { .. }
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

impl From<NomBaseError> for CoreError {
    fn from(error: NomBaseError) -> Self {
        Self::NomBase(error)
    }
}

impl From<PluginError> for CoreError {
    fn from(error: PluginError) -> Self {
        Self::Plugin(error)
    }
}

/// Maps a Layer 1 [`NomBaseErrorCode`] into a stable `snake_case` wire error code.
const fn nom_base_code_str(code: NomBaseErrorCode) -> &'static str {
    match code {
        NomBaseErrorCode::DuplicateIdentifier => "nom_duplicate_identifier",
        NomBaseErrorCode::InvalidBlockHeader => "nom_invalid_block_header",
        NomBaseErrorCode::InvalidDirectiveName => "nom_invalid_directive_name",
        NomBaseErrorCode::InvalidEscapeSequence => "nom_invalid_escape",
        NomBaseErrorCode::InvalidIdentifier => "nom_invalid_identifier",
        NomBaseErrorCode::InvalidStructure => "nom_invalid_structure",
        NomBaseErrorCode::InvalidTimestamp => "nom_invalid_timestamp",
        NomBaseErrorCode::LimitExceeded => "nom_limit_exceeded",
        NomBaseErrorCode::MissingDirectiveArgument => "nom_missing_directive_argument",
        NomBaseErrorCode::MissingVersionHeader => "nom_missing_version_header",
        NomBaseErrorCode::UnclosedBlock => "nom_unclosed_block",
        NomBaseErrorCode::UnexpectedToken => "nom_unexpected_token",
        NomBaseErrorCode::UnsupportedVersion => "nom_unsupported_version",
        NomBaseErrorCode::UnterminatedString => "nom_unterminated_string",
    }
}

/// Maps a Layer 1 [`NomBaseErrorCode`] into a sanitized Sentence-case user message.
const fn nom_base_public_message(code: NomBaseErrorCode) -> &'static str {
    match code {
        NomBaseErrorCode::DuplicateIdentifier => "NOM file contains a duplicate block ID.",
        NomBaseErrorCode::InvalidBlockHeader => "NOM block header syntax is invalid.",
        NomBaseErrorCode::InvalidDirectiveName => "NOM directive name is invalid.",
        NomBaseErrorCode::InvalidEscapeSequence => {
            "NOM quoted string contains an unsupported escape sequence."
        }
        NomBaseErrorCode::InvalidIdentifier => "NOM entity or block ID is invalid.",
        NomBaseErrorCode::InvalidStructure => "NOM file structure violates NOM Base 1.0.0 framing.",
        NomBaseErrorCode::InvalidTimestamp => "NOM UTC timestamp is invalid.",
        NomBaseErrorCode::LimitExceeded => "NOM file exceeds a NOM Base 1.0.0 resource limit.",
        NomBaseErrorCode::MissingDirectiveArgument => {
            "NOM field statement requires at least one argument."
        }
        NomBaseErrorCode::MissingVersionHeader => {
            "NOM file must start with a NOM 1.0.0 version header."
        }
        NomBaseErrorCode::UnclosedBlock => "NOM block is missing a closing brace.",
        NomBaseErrorCode::UnexpectedToken => "NOM syntax contains an unexpected token.",
        NomBaseErrorCode::UnsupportedVersion => "NOM version header must be exact 1.0.0.",
        NomBaseErrorCode::UnterminatedString => "NOM file contains an unterminated quoted string.",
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
    fn entity_and_schema_error_variants_expose_codes_and_source_chaining() {
        assert_error_metadata(vec![
            (
                CoreError::DuplicateEntityId,
                "duplicate_entity_id",
                "duplicate",
            ),
            (
                CoreError::EntityDirectiveMismatch,
                "entity_directive_mismatch",
                "directive",
            ),
            (CoreError::EntityIdMismatch, "entity_id_mismatch", "match"),
            (CoreError::EntityNotFound, "entity_not_found", "found"),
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
                CoreError::Io(IoError::new(ErrorKind::NotFound, "/secret/path")),
                "io_error",
                "file",
            ),
            (
                CoreError::NomBase(NomBaseError::new(
                    NomBaseErrorCode::MissingVersionHeader,
                    1,
                    1,
                )),
                "nom_missing_version_header",
                "version",
            ),
            (
                CoreError::NomFileTooLarge {
                    length: 5_000_000,
                    max_length: 4_194_304,
                },
                "nom_file_too_large",
                "maximum",
            ),
            (
                CoreError::SchemaValidationFailed {
                    detail: "MissingRequiredField at line 3".to_owned(),
                },
                "schema_validation_failed",
                "ruleset",
            ),
            (
                CoreError::UnsupportedFileHandlerExtension,
                "unsupported_file_handler_extension",
                "extension",
            ),
        ]);

        let io_error = CoreError::Io(IoError::new(ErrorKind::PermissionDenied, "denied"));
        assert!(io_error.source().is_some(), "Io must chain source error");

        let nom_error =
            CoreError::NomBase(NomBaseError::new(NomBaseErrorCode::InvalidStructure, 4, 1));
        assert!(
            nom_error.source().is_some(),
            "NomBase must chain source error"
        );
    }

    #[test]
    fn vault_path_and_limit_error_variants_expose_codes_and_messages() {
        assert_error_metadata(vec![
            (CoreError::EmptyVaultPath, "empty_vault_path", "empty"),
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
                CoreError::NullByteInVaultPath,
                "null_byte_in_vault_path",
                "null",
            ),
            (CoreError::TargetPathExists, "target_path_exists", "exists"),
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
}
