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
/// Sanitized message for invalid link handler target selections.
const MSG_INVALID_LINK_HANDLER: &str =
    "Link handler must be external, none, auto, or an active plugin handling this target.";
/// Sanitized message for invalid Stratomicon identifiers.
const MSG_INVALID_IDENTIFIER: &str =
    "Identifier must use valid lowercase ASCII letters, digits, hyphens, or underscores.";
/// Sanitized message for attempting to save `.nom` files via raw-text endpoints.
const MSG_INVALID_RAW_TEXT_PATH: &str =
    "Raw text editor cannot overwrite canonical .nom files directly.";
/// Sanitized message for invalid relative `.nom` paths.
const MSG_INVALID_RELATIVE_NOM_PATH: &str =
    "Relative path must be a safe vault path ending in .nom.";
/// Sanitized message for malformed expected revision tokens.
const MSG_INVALID_REVISION: &str =
    "Expected revision must use canonical sha256:<64-lowercase-hex> format.";
/// Sanitized message for optimistic concurrency revision conflicts.
const MSG_REVISION_CONFLICT: &str = "Target file changed since it was last read.";
/// Sanitized message for unsupported or `.nom` file handling extension overrides.
const MSG_UNSUPPORTED_FILE_HANDLER_EXT: &str =
    "File handling preferences apply only to known non-.nom file extensions.";
/// Sanitized message for unsupported external link handling target kinds.
const MSG_UNSUPPORTED_LINK_HANDLER_TARGET: &str =
    "Link handling preferences apply only to supported external link targets.";
/// Sanitized message for vaults exceeding the file cap.
const MSG_VAULT_FILE_LIMIT: &str = "Vault exceeds the maximum supported file count.";
/// Sanitized message for registered vault lists exceeding the cap.
const MSG_VAULT_LIMIT: &str = "Registered vault list exceeds the maximum supported count.";

/// Represents a domain validation, parsing, or storage failure inside `stratomicon-core`.
#[derive(Debug)]
pub enum CoreError {
    /// Binary vault file payload exceeded the maximum permitted byte limit.
    BinaryFileTooLarge {
        /// Byte length of the rejected binary file or decoded payload.
        length: usize,
        /// Maximum permitted byte length.
        max_length: usize,
    },
    /// Target Top-Level `<block_id>` was not found in the entity.
    BlockNotFound,
    /// Cache entry payload exceeded the maximum permitted single-entry byte limit.
    CacheEntryTooLarge {
        /// Byte length of the rejected cache payload.
        length: usize,
        /// Maximum permitted payload byte length for this caller.
        max_length: usize,
    },
    /// Cache scope, key, content type, prefix, or namespace failed validation.
    CacheInvalidInput,
    /// Cache entry exceeded the caller's configured per-namespace byte quota.
    CacheQuotaExceeded {
        /// Byte size that exceeded the quota.
        current_bytes: u64,
        /// Maximum permitted byte quota for this namespace.
        max_bytes: u64,
    },
    /// Change group already finished and cannot accept further mutations.
    ChangeGroupAlreadyFinished,
    /// Change group was cancelled and rejects subsequent mutations.
    ChangeGroupCancelled,
    /// Change group request parameters were invalid or exceeded allowed bounds.
    ChangeGroupInvalidInput,
    /// In-memory change group or per-group step capacity limit was reached.
    ChangeGroupLimitExceeded {
        /// Maximum permitted active groups or steps per change group.
        max_limit: usize,
    },
    /// Requested change group identifier was not found.
    ChangeGroupNotFound,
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
    /// Custom radial context menu payload failed schema, depth, or text safety validation.
    ContextMenusInvalidPayload,
    /// Custom radial context menu payload or file exceeded the maximum allowed byte or item cap.
    ContextMenusTooLarge {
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
    /// Target direct entity `<field_name>` was not found on the entity.
    FieldNotFound,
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
    /// Requested local history snapshot entry identifier was not found.
    HistoryEntryNotFound,
    /// History query, restore, or purge arguments were invalid or exceeded bounds.
    HistoryInvalidInput,
    /// Stored local history snapshot blob was missing, unreadable, or failed SHA-256 verification.
    HistorySnapshotCorrupt,
    /// `SQLite` index is degraded and cannot serve index-dependent queries until repaired or rebuilt.
    IndexDegraded,
    /// `SQLite` index operation failed with a wrapped cause.
    IndexFailure(Box<dyn Error + Send + Sync>),
    /// Binary vault file payload failed strict RFC 4648 base64 validation.
    InvalidBinaryContent,
    /// Block update patch specified no valid changes.
    InvalidBlockPatch,
    /// Target block move position was invalid or out of range.
    InvalidBlockPosition,
    /// Selected file handler value was invalid or targeted an inactive or non-matching plugin.
    InvalidFileHandlerSelection,
    /// Single vault folder name was empty, oversized, hidden, reserved, or contained forbidden characters.
    InvalidFolderName,
    /// Entity, block, or directive identifier failed syntax or length validation.
    InvalidIdentifier,
    /// Selected link handler value was invalid or targeted an inactive or non-matching plugin.
    InvalidLinkHandlerSelection,
    /// Diagnostic log filename failed strict canonical filename validation.
    InvalidLogFileName,
    /// Diagnostic log level token was not one of `debug`, `info`, `warn`, `error`, or `crash`.
    InvalidLogLevel,
    /// Diagnostic log subsystem token did not match a recognized core subsystem.
    InvalidLogSubsystem,
    /// Structured vault query failed validation, schema type checking, or resource-limit bounds.
    InvalidQuery {
        /// Concise sanitized diagnostic explaining why the query was rejected.
        detail: String,
    },
    /// Raw text save attempted to bypass canonical `.nom` persistence.
    InvalidRawTextPath,
    /// Relative folder path failed safety or segment validation.
    InvalidRelativeFolderPath,
    /// Relative `.nom` path failed safety or extension validation.
    InvalidRelativeNomPath,
    /// Relative vault file path failed safety or segment validation.
    InvalidRelativeVaultPath,
    /// Caller-provided `expected_revision` failed canonical `sha256:<64-lowercase-hex>` validation.
    InvalidRevision,
    /// Requested thumbnail bucket name was not one of `sm`, `md`, `lg`, or `xl`.
    InvalidThumbnailBucket,
    /// Vault folder name was empty, oversized, hidden, or contained forbidden characters.
    InvalidVaultName,
    /// Vault path contained a forbidden segment such as `.`, `..`, control bytes, or root only.
    InvalidVaultPathSegment,
    /// Filesystem I/O failed with a wrapped OS error.
    Io(IoError),
    /// Diagnostic log directory has not been configured for this session.
    LogDirectoryNotConfigured,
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
    /// Target vault path matches an active `core.excluded_paths` vault exclusion rule.
    PathExcluded,
    /// Plugin subsystem validation, policy, or sandbox execution failed.
    Plugin(PluginError),
    /// Plugin secret key, scope, or value violated format or size constraints.
    PluginSecretInvalidInput {
        /// Sanitized single-line explanation (never contains secret contents).
        detail: String,
    },
    /// Plugin secret in-memory fallback store reached its per-plugin or global capacity limit.
    PluginSecretLimitExceeded {
        /// Maximum permitted secret entries in the active scope.
        max_limit: usize,
    },
    /// Structured preview could not be produced for the requested target.
    PreviewUnavailable,
    /// Raw text file exceeded the maximum editable byte limit.
    RawTextFileTooLarge {
        /// Byte length of the rejected file or payload.
        length: usize,
        /// Maximum permitted byte length.
        max_length: usize,
    },
    /// Raw text content contained forbidden binary NUL bytes.
    RawTextInvalidContent,
    /// Optimistic concurrency check failed because the target file changed or vanished since it was read.
    RevisionConflict {
        /// Current canonical `sha256:<64-lowercase-hex>` revision on disk, or `None` if missing.
        current_revision: Option<String>,
        /// Canonical revision expected by the caller.
        expected_revision: String,
        /// Sanitized vault-relative path of the conflicting target file.
        target: String,
    },
    /// Structured entity write violated an active `STRAT-RULESET 0.5.0` `Error` diagnostic.
    SchemaValidationFailed {
        /// Sanitized summary of the first blocking ruleset diagnostic.
        detail: String,
    },
    /// Active vault lifecycle epoch changed while an off-lock operation was executing.
    StaleVaultEpoch,
    /// `WebDAV` synchronization authentication or authorization failed.
    SyncAuthFailed,
    /// `WebDAV` synchronization configuration failed TLS, path, or validation checks.
    SyncConfigInvalid {
        /// Sanitized diagnostic explaining why the configuration was rejected.
        detail: String,
    },
    /// Sync conflict resolution parameters were invalid or unsupported for the target conflict.
    SyncConflictInvalidInput,
    /// Requested persistent synchronization conflict identifier was not found.
    SyncConflictNotFound,
    /// Full lossless conflict payload was unavailable for the requested resolution strategy.
    SyncConflictPayloadUnavailable,
    /// A synchronization cycle is already active for the open vault.
    SyncInProgress,
    /// `WebDAV` synchronization is not configured or enabled for the active vault.
    SyncNotConfigured,
    /// Synchronization exhausted compare-and-swap publish retries due to concurrent remote updates.
    SyncPublishConflict,
    /// Remote `WebDAV` synchronization endpoint is unreachable, timed out, or returned an error.
    SyncRemoteUnavailable {
        /// Sanitized diagnostic explaining why the remote operation failed.
        detail: String,
    },
    /// Vault-local synchronization metadata store failed integrity or limit checks.
    SyncStoreCorrupt,
    /// Target relative path already exists on disk.
    TargetPathExists,
    /// Target folder name collides with an existing regular file in the same parent directory.
    TargetPathIsFile,
    /// Provider or OS backend produced corrupt, oversized, or non-PNG thumbnail bytes.
    ThumbnailInvalidOutput,
    /// Operating system thumbnail backend failed while rendering the target file.
    ThumbnailOsBackendFailed {
        /// Sanitized single-line diagnostic reason.
        detail: String,
    },
    /// Operating system thumbnail backend is unavailable or has no configured thumbnailers.
    ThumbnailOsBackendUnavailable {
        /// Sanitized single-line diagnostic reason.
        detail: String,
    },
    /// Plugin WASM `thumbnail_provider` trapped or returned an error.
    ThumbnailProviderFailed {
        /// Sanitized single-line diagnostic reason.
        detail: String,
    },
    /// Thumbnail generation exceeded its bounded wall-clock timeout.
    ThumbnailTimeout,
    /// Source file exceeded the maximum permitted byte size for thumbnail generation.
    ThumbnailTooLarge {
        /// Source file length in bytes.
        length: usize,
        /// Configured maximum source size in bytes.
        max_length: usize,
    },
    /// Neither active plugin providers nor the OS backend support thumbnails for this file type.
    ThumbnailUnsupportedType,
    /// File handling override targeted `.nom`, an unknown extension, or an invalid extension token.
    UnsupportedFileHandlerExtension,
    /// Link handling override targeted an unknown or invalid external link target identifier.
    UnsupportedLinkHandlerTarget,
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
    /// Workspace session state payload failed JSON schema, NUL-byte, or depth validation.
    WorkspaceStateInvalidPayload,
    /// Workspace session state payload or file exceeded the maximum allowed byte or entry cap.
    WorkspaceStateTooLarge {
        /// Actual byte length or entry count.
        length: usize,
        /// Maximum permitted byte length or entry count.
        max_length: usize,
    },
}

impl CoreError {
    /// Returns a stable machine-readable error code for transport boundaries.
    #[must_use]
    pub const fn code(&self) -> &'static str {
        self.presentation().code
    }

    /// Returns a sanitized Sentence-case message safe to expose over IPC or HTTP.
    #[must_use]
    pub const fn public_message(&self) -> &'static str {
        self.presentation().message
    }

    /// Resolves the paired wire error code and sanitized message across domain groups.
    const fn presentation(&self) -> ErrorPresentation {
        if let Some(presentation) = config_error_presentation(self) {
            return presentation;
        }
        if let Some(presentation) = vault_and_file_error_presentation(self) {
            return presentation;
        }
        entity_and_runtime_error_presentation(self)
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
            Self::NomBase(error) => write!(
                formatter,
                "{} (line {}, column {})",
                self.public_message(),
                error.line,
                error.column
            ),
            Self::InvalidQuery { detail }
            | Self::SchemaValidationFailed { detail }
            | Self::SyncConfigInvalid { detail }
            | Self::SyncRemoteUnavailable { detail }
            | Self::ThumbnailOsBackendFailed { detail }
            | Self::ThumbnailOsBackendUnavailable { detail }
            | Self::ThumbnailProviderFailed { detail } => {
                write!(formatter, "{} ({detail})", self.public_message())
            }
            Self::RevisionConflict {
                current_revision,
                expected_revision,
                target,
            } => match current_revision {
                Some(current) => write!(
                    formatter,
                    "{} (target `{target}`, expected `{expected_revision}`, current `{current}`)",
                    self.public_message()
                ),
                None => write!(
                    formatter,
                    "{} (target `{target}`, expected `{expected_revision}`, current missing)",
                    self.public_message()
                ),
            },
            Self::BinaryFileTooLarge { length, max_length }
            | Self::CacheEntryTooLarge { length, max_length }
            | Self::ConfigFileTooLarge { length, max_length }
            | Self::NomFileTooLarge { length, max_length }
            | Self::RawTextFileTooLarge { length, max_length }
            | Self::ThumbnailTooLarge { length, max_length }
            | Self::VaultPathTooLong { length, max_length } => {
                write!(
                    formatter,
                    "{} ({length} > {max_length} bytes)",
                    self.public_message()
                )
            }
            Self::CacheQuotaExceeded {
                current_bytes,
                max_bytes,
            } => {
                write!(
                    formatter,
                    "{} ({current_bytes} > {max_bytes} bytes)",
                    self.public_message()
                )
            }
            Self::ConfigValueTooLarge { length, max_length }
            | Self::ContextMenusTooLarge { length, max_length }
            | Self::WorkspaceStateTooLarge { length, max_length } => {
                write!(
                    formatter,
                    "{} ({length} > {max_length})",
                    self.public_message()
                )
            }
            Self::ChangeGroupLimitExceeded { max_limit: limit }
            | Self::ConfigMaxOptionsExceeded { max_options: limit }
            | Self::ConfigMaxScopesExceeded { max_scopes: limit }
            | Self::EventSubscriberLimitExceeded {
                max_subscribers: limit,
            }
            | Self::PluginSecretLimitExceeded { max_limit: limit }
            | Self::VaultFileLimitExceeded { max_files: limit }
            | Self::VaultLimitExceeded { max_vaults: limit } => {
                write!(formatter, "{} (max {limit})", self.public_message())
            }
            Self::PluginSecretInvalidInput { detail } => {
                write!(formatter, "{detail}")
            }
            Self::Plugin(error) => Display::fmt(error, formatter),
            _ => formatter.write_str(self.public_message()),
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
            _ => None,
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

/// Co-located wire error code and sanitized user-facing message for one [`CoreError`].
#[derive(Clone, Copy)]
struct ErrorPresentation {
    code: &'static str,
    message: &'static str,
}

impl ErrorPresentation {
    /// Constructs a static error presentation pair.
    const fn new(code: &'static str, message: &'static str) -> Self {
        Self { code, message }
    }
}

/// Resolves wire metadata for `config.nom` validation and parsing errors.
const fn config_error_presentation(error: &CoreError) -> Option<ErrorPresentation> {
    let presentation = match error {
        CoreError::ConfigControlCharacter { .. } => {
            ErrorPresentation::new("config_control_character", MSG_CONFIG_CONTROL_CHARACTER)
        }
        CoreError::ConfigFileTooLarge { .. } => {
            ErrorPresentation::new("config_file_too_large", MSG_CONFIG_FILE_TOO_LARGE)
        }
        CoreError::ConfigInvalidEscape { .. } => {
            ErrorPresentation::new("config_invalid_escape", MSG_CONFIG_INVALID_ESCAPE)
        }
        CoreError::ConfigInvalidKey => {
            ErrorPresentation::new("config_invalid_key", MSG_CONFIG_INVALID_KEY)
        }
        CoreError::ConfigInvalidScope => {
            ErrorPresentation::new("config_invalid_scope", MSG_CONFIG_INVALID_SCOPE)
        }
        CoreError::ConfigInvalidValue { .. } => ErrorPresentation::new(
            "config_invalid_value",
            "Configuration option has an invalid value.",
        ),
        CoreError::ConfigMaxOptionsExceeded { .. } => {
            ErrorPresentation::new("config_max_options_exceeded", MSG_CONFIG_MAX_OPTIONS)
        }
        CoreError::ConfigMaxScopesExceeded { .. } => {
            ErrorPresentation::new("config_max_scopes_exceeded", MSG_CONFIG_MAX_SCOPES)
        }
        CoreError::ConfigScopeForbidden => {
            ErrorPresentation::new("config_scope_forbidden", MSG_CONFIG_SCOPE_FORBIDDEN)
        }
        CoreError::ConfigUnexpectedToken { .. } => {
            ErrorPresentation::new("config_unexpected_token", MSG_CONFIG_UNEXPECTED_TOKEN)
        }
        CoreError::ConfigUnterminatedString { .. } => {
            ErrorPresentation::new("config_unterminated_string", MSG_CONFIG_UNTERMINATED_STRING)
        }
        CoreError::ConfigValueTooLarge { .. } => {
            ErrorPresentation::new("config_value_too_large", MSG_CONFIG_VALUE_TOO_LARGE)
        }
        _ => return None,
    };
    Some(presentation)
}

/// Resolves wire metadata for entity, ruleset, logging, plugin, and runtime errors.
const fn entity_and_runtime_error_presentation(error: &CoreError) -> ErrorPresentation {
    match error {
        CoreError::BlockNotFound => ErrorPresentation::new(
            "block_not_found",
            "Target block was not found in the entity.",
        ),
        CoreError::ChangeGroupAlreadyFinished => ErrorPresentation::new(
            "change_group_already_finished",
            "Change group has already finished and cannot accept mutations.",
        ),
        CoreError::ChangeGroupCancelled => ErrorPresentation::new(
            "change_group_cancelled",
            "Change group was cancelled and rejects further mutations.",
        ),
        CoreError::ChangeGroupInvalidInput => ErrorPresentation::new(
            "change_group_invalid_input",
            "Change group parameters are invalid or exceed allowed bounds.",
        ),
        CoreError::ChangeGroupLimitExceeded { .. } => ErrorPresentation::new(
            "change_group_limit_exceeded",
            "Change group capacity limit has been reached.",
        ),
        CoreError::ChangeGroupNotFound => ErrorPresentation::new(
            "change_group_not_found",
            "Requested change group was not found.",
        ),
        CoreError::DuplicateEntityId => ErrorPresentation::new(
            "duplicate_entity_id",
            "Vault contains duplicate entity IDs.",
        ),
        CoreError::EntityDirectiveMismatch => ErrorPresentation::new(
            "entity_directive_mismatch",
            "Entity directive must match the existing entity.",
        ),
        CoreError::EntityIdMismatch => ErrorPresentation::new(
            "entity_id_mismatch",
            "Entity ID must match the active entity ID.",
        ),
        CoreError::EntityNotFound => {
            ErrorPresentation::new("entity_not_found", "Entity was not found.")
        }
        CoreError::EventSubscriberLimitExceeded { .. } => ErrorPresentation::new(
            "event_subscriber_limit_exceeded",
            MSG_EVENT_SUBSCRIBER_LIMIT,
        ),
        CoreError::FieldNotFound => {
            ErrorPresentation::new("field_not_found", "Target entity field was not found.")
        }
        CoreError::HistoryEntryNotFound => ErrorPresentation::new(
            "history_entry_not_found",
            "Requested local history entry was not found.",
        ),
        CoreError::HistoryInvalidInput => ErrorPresentation::new(
            "history_invalid_input",
            "History request parameters are invalid or exceed allowed bounds.",
        ),
        CoreError::HistorySnapshotCorrupt => ErrorPresentation::new(
            "history_snapshot_corrupt",
            "Stored local history snapshot is missing or failed integrity verification.",
        ),
        CoreError::IndexDegraded => ErrorPresentation::new(
            "index_degraded",
            "SQLite index is degraded and requires repair or rebuild.",
        ),
        CoreError::IndexFailure(_) => {
            ErrorPresentation::new("index_failure", "SQLite index operation failed.")
        }
        CoreError::InvalidBlockPatch => ErrorPresentation::new(
            "invalid_block_patch",
            "Block update patch must specify at least one valid change.",
        ),
        CoreError::InvalidBlockPosition => ErrorPresentation::new(
            "invalid_block_position",
            "Target block position is invalid or out of range.",
        ),
        CoreError::InvalidFileHandlerSelection => {
            ErrorPresentation::new("invalid_file_handler_selection", MSG_INVALID_FILE_HANDLER)
        }
        CoreError::InvalidIdentifier => {
            ErrorPresentation::new("invalid_identifier", MSG_INVALID_IDENTIFIER)
        }
        CoreError::InvalidLinkHandlerSelection => {
            ErrorPresentation::new("invalid_link_handler_selection", MSG_INVALID_LINK_HANDLER)
        }
        CoreError::InvalidLogFileName => ErrorPresentation::new(
            "invalid_log_file_name",
            "Diagnostic log filename is invalid.",
        ),
        CoreError::InvalidLogLevel => ErrorPresentation::new(
            "invalid_log_level",
            "Log level must be one of trace, debug, info, warn, error, or crash.",
        ),
        CoreError::InvalidLogSubsystem => ErrorPresentation::new(
            "invalid_log_subsystem",
            "Log subsystem must be a valid core subsystem identifier.",
        ),
        CoreError::InvalidQuery { .. } => ErrorPresentation::new(
            "invalid_query",
            "Vault query is invalid or exceeds allowed resource limits.",
        ),
        CoreError::InvalidRevision => {
            ErrorPresentation::new("invalid_revision", MSG_INVALID_REVISION)
        }
        CoreError::InvalidThumbnailBucket => ErrorPresentation::new(
            "invalid_thumbnail_bucket",
            "Thumbnail size must be one of sm, md, lg, or xl.",
        ),
        CoreError::Io(_) => {
            ErrorPresentation::new("io_error", "Local vault file operation failed.")
        }
        CoreError::LogDirectoryNotConfigured => ErrorPresentation::new(
            "log_directory_not_configured",
            "Diagnostic log directory is not configured.",
        ),
        CoreError::NomBase(nom_error) => ErrorPresentation::new(
            nom_base_code_str(nom_error.code),
            nom_base_public_message(nom_error.code),
        ),
        CoreError::NomFileTooLarge { .. } => ErrorPresentation::new(
            "nom_file_too_large",
            "NOM file exceeds the maximum allowed size.",
        ),
        CoreError::Plugin(plugin_error) => {
            ErrorPresentation::new(plugin_error.code(), plugin_error.public_message())
        }
        CoreError::PluginSecretInvalidInput { .. } => ErrorPresentation::new(
            "plugin_secret_invalid_input",
            "Plugin secret key, scope, or value is invalid.",
        ),
        CoreError::PluginSecretLimitExceeded { .. } => ErrorPresentation::new(
            "plugin_secret_limit_exceeded",
            "Plugin secret fallback storage limit has been reached.",
        ),
        CoreError::PreviewUnavailable => ErrorPresentation::new(
            "preview_unavailable",
            "Structured preview is unavailable for this target.",
        ),
        CoreError::RevisionConflict { .. } => {
            ErrorPresentation::new("revision_conflict", MSG_REVISION_CONFLICT)
        }
        CoreError::SchemaValidationFailed { .. } => ErrorPresentation::new(
            "schema_validation_failed",
            "Entity failed active ruleset validation.",
        ),
        CoreError::StaleVaultEpoch => ErrorPresentation::new(
            "stale_vault_epoch",
            "Vault state changed before the operation could complete.",
        ),
        CoreError::SyncAuthFailed => ErrorPresentation::new(
            "sync_auth_failed",
            "WebDAV synchronization authentication or authorization failed.",
        ),
        CoreError::SyncConfigInvalid { .. } => ErrorPresentation::new(
            "sync_config_invalid",
            "WebDAV synchronization configuration failed TLS, path, or validation checks.",
        ),
        CoreError::SyncConflictInvalidInput => ErrorPresentation::new(
            "sync_conflict_invalid_input",
            "Sync conflict resolution parameters are invalid or unsupported for this conflict.",
        ),
        CoreError::SyncConflictNotFound => ErrorPresentation::new(
            "sync_conflict_not_found",
            "Requested synchronization conflict was not found.",
        ),
        CoreError::SyncConflictPayloadUnavailable => ErrorPresentation::new(
            "sync_conflict_payload_unavailable",
            "Full remote or conflict payload is unavailable for the selected resolution strategy.",
        ),
        CoreError::SyncInProgress => ErrorPresentation::new(
            "sync_in_progress",
            "A synchronization cycle is already active for the open vault.",
        ),
        CoreError::SyncNotConfigured => ErrorPresentation::new(
            "sync_not_configured",
            "WebDAV synchronization is not configured for the active vault.",
        ),
        CoreError::SyncPublishConflict => ErrorPresentation::new(
            "sync_publish_conflict",
            "Synchronization exhausted compare-and-swap publish retries due to concurrent remote updates.",
        ),
        CoreError::SyncRemoteUnavailable { .. } => ErrorPresentation::new(
            "sync_remote_unavailable",
            "Remote WebDAV synchronization endpoint is unreachable, timed out, or returned an error.",
        ),
        CoreError::SyncStoreCorrupt => ErrorPresentation::new(
            "sync_store_corrupt",
            "Local synchronization metadata store is corrupt or exceeds bounds.",
        ),
        CoreError::ThumbnailInvalidOutput => ErrorPresentation::new(
            "thumbnail_invalid_output",
            "Thumbnail provider returned invalid or corrupt PNG data.",
        ),
        CoreError::ThumbnailOsBackendFailed { .. } => ErrorPresentation::new(
            "thumbnail_os_backend_failed",
            "Operating system thumbnail service failed to generate a thumbnail.",
        ),
        CoreError::ThumbnailOsBackendUnavailable { .. } => ErrorPresentation::new(
            "thumbnail_os_backend_unavailable",
            "Operating system thumbnail service is unavailable.",
        ),
        CoreError::ThumbnailProviderFailed { .. } => ErrorPresentation::new(
            "thumbnail_provider_failed",
            "Plugin thumbnail provider failed during execution.",
        ),
        CoreError::ThumbnailTimeout => ErrorPresentation::new(
            "thumbnail_timeout",
            "Thumbnail generation exceeded the maximum allowed time.",
        ),
        CoreError::ThumbnailTooLarge { .. } => ErrorPresentation::new(
            "thumbnail_too_large",
            "Source file exceeds the maximum allowed size for thumbnail generation.",
        ),
        CoreError::ThumbnailUnsupportedType => ErrorPresentation::new(
            "thumbnail_unsupported_type",
            "No thumbnail provider supports this file type.",
        ),
        CoreError::UnsupportedFileHandlerExtension => ErrorPresentation::new(
            "unsupported_file_handler_extension",
            MSG_UNSUPPORTED_FILE_HANDLER_EXT,
        ),
        CoreError::UnsupportedLinkHandlerTarget => ErrorPresentation::new(
            "unsupported_link_handler_target",
            MSG_UNSUPPORTED_LINK_HANDLER_TARGET,
        ),
        CoreError::WorkspaceStateInvalidPayload => ErrorPresentation::new(
            "workspace_state_invalid_payload",
            "Workspace state payload is invalid or exceeds nesting limits.",
        ),
        CoreError::WorkspaceStateTooLarge { .. } => ErrorPresentation::new(
            "workspace_state_too_large",
            "Workspace state payload exceeds the maximum allowed size.",
        ),
        CoreError::ContextMenusInvalidPayload => ErrorPresentation::new(
            "context_menus_invalid_payload",
            "Context menus configuration is invalid or exceeds nesting limits.",
        ),
        CoreError::ContextMenusTooLarge { .. } => ErrorPresentation::new(
            "context_menus_too_large",
            "Context menus configuration exceeds the maximum allowed size.",
        ),
        _ => ErrorPresentation::new("internal_core_error", "Core operation failed."),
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

/// Resolves wire metadata for vault, folder, file, path, and raw-text errors.
const fn vault_and_file_error_presentation(error: &CoreError) -> Option<ErrorPresentation> {
    let presentation = match error {
        CoreError::BinaryFileTooLarge { .. } => ErrorPresentation::new(
            "binary_file_too_large",
            "Binary file exceeds the maximum allowed size.",
        ),
        CoreError::CacheEntryTooLarge { .. } => ErrorPresentation::new(
            "cache_entry_too_large",
            "Cache entry exceeds the maximum allowed size.",
        ),
        CoreError::CacheInvalidInput => ErrorPresentation::new(
            "cache_invalid_input",
            "Cache scope, key, content type, prefix, or namespace is invalid.",
        ),
        CoreError::CacheQuotaExceeded { .. } => ErrorPresentation::new(
            "cache_quota_exceeded",
            "Cache entry exceeds the allowed namespace storage quota.",
        ),
        CoreError::EmptyVaultPath => {
            ErrorPresentation::new("empty_vault_path", "Vault path must not be empty.")
        }
        CoreError::FileNotFound => {
            ErrorPresentation::new("file_not_found", "Requested vault file was not found.")
        }
        CoreError::FolderAlreadyExists => ErrorPresentation::new(
            "folder_already_exists",
            "A folder with that name already exists in this location.",
        ),
        CoreError::FolderMoveIntoSelf => ErrorPresentation::new(
            "folder_move_into_self",
            "Folder cannot be moved inside itself.",
        ),
        CoreError::FolderNotEmpty => {
            ErrorPresentation::new("folder_not_empty", "Folder is not empty.")
        }
        CoreError::FolderNotFound => {
            ErrorPresentation::new("folder_not_found", "Requested vault folder was not found.")
        }
        CoreError::InvalidBinaryContent => ErrorPresentation::new(
            "invalid_binary_content",
            "Binary file payload must be valid RFC 4648 base64.",
        ),
        CoreError::InvalidFolderName => ErrorPresentation::new(
            "invalid_folder_name",
            "Folder name must be a single valid folder name.",
        ),
        CoreError::InvalidRawTextPath => {
            ErrorPresentation::new("invalid_raw_text_path", MSG_INVALID_RAW_TEXT_PATH)
        }
        CoreError::InvalidRelativeFolderPath => ErrorPresentation::new(
            "invalid_relative_folder_path",
            "Folder path must be a safe relative vault path.",
        ),
        CoreError::InvalidRelativeNomPath => {
            ErrorPresentation::new("invalid_relative_nom_path", MSG_INVALID_RELATIVE_NOM_PATH)
        }
        CoreError::InvalidRelativeVaultPath => ErrorPresentation::new(
            "invalid_relative_vault_path",
            "File path must be a safe relative vault path.",
        ),
        CoreError::InvalidVaultName => ErrorPresentation::new(
            "invalid_vault_name",
            "Vault name must be a single valid folder name.",
        ),
        CoreError::InvalidVaultPathSegment => ErrorPresentation::new(
            "invalid_vault_path_segment",
            "Vault path contains an invalid segment.",
        ),
        CoreError::NullByteInVaultPath => ErrorPresentation::new(
            "null_byte_in_vault_path",
            "Vault path must not contain null bytes.",
        ),
        CoreError::PathExcluded => {
            ErrorPresentation::new("path_excluded", "Path is excluded by vault configuration.")
        }
        CoreError::RawTextFileTooLarge { .. } => ErrorPresentation::new(
            "raw_text_file_too_large",
            "Raw text file exceeds the maximum allowed size.",
        ),
        CoreError::RawTextInvalidContent => ErrorPresentation::new(
            "raw_text_invalid_content",
            "Raw text content must not contain null bytes.",
        ),
        CoreError::TargetPathExists => ErrorPresentation::new(
            "target_path_exists",
            "Target file path already exists in the vault.",
        ),
        CoreError::TargetPathIsFile => ErrorPresentation::new(
            "target_path_is_file",
            "A file with that name already exists in this location.",
        ),
        CoreError::VaultFileLimitExceeded { .. } => {
            ErrorPresentation::new("vault_file_limit_exceeded", MSG_VAULT_FILE_LIMIT)
        }
        CoreError::VaultLimitExceeded { .. } => {
            ErrorPresentation::new("vault_limit_exceeded", MSG_VAULT_LIMIT)
        }
        CoreError::VaultMoveIntoSelf => ErrorPresentation::new(
            "vault_move_into_self",
            "Vault cannot be moved inside itself.",
        ),
        CoreError::VaultNotFound => {
            ErrorPresentation::new("vault_not_found", "Requested vault was not found.")
        }
        CoreError::VaultNotOpen => {
            ErrorPresentation::new("vault_not_open", "No vault is currently open.")
        }
        CoreError::VaultPathTooLong { .. } => ErrorPresentation::new(
            "vault_path_too_long",
            "Vault path exceeds the maximum allowed length.",
        ),
        _ => return None,
    };
    Some(presentation)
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

    fn expected_code_exhaustive(error: &CoreError) -> &'static str {
        match error {
            CoreError::BinaryFileTooLarge { .. } => "binary_file_too_large",
            CoreError::BlockNotFound => "block_not_found",
            CoreError::CacheEntryTooLarge { .. } => "cache_entry_too_large",
            CoreError::CacheInvalidInput => "cache_invalid_input",
            CoreError::CacheQuotaExceeded { .. } => "cache_quota_exceeded",
            CoreError::ChangeGroupAlreadyFinished => "change_group_already_finished",
            CoreError::ChangeGroupCancelled => "change_group_cancelled",
            CoreError::ChangeGroupInvalidInput => "change_group_invalid_input",
            CoreError::ChangeGroupLimitExceeded { .. } => "change_group_limit_exceeded",
            CoreError::ChangeGroupNotFound => "change_group_not_found",
            CoreError::ConfigControlCharacter { .. } => "config_control_character",
            CoreError::ConfigFileTooLarge { .. } => "config_file_too_large",
            CoreError::ConfigInvalidEscape { .. } => "config_invalid_escape",
            CoreError::ConfigInvalidKey => "config_invalid_key",
            CoreError::ConfigInvalidScope => "config_invalid_scope",
            CoreError::ConfigInvalidValue { .. } => "config_invalid_value",
            CoreError::ConfigMaxOptionsExceeded { .. } => "config_max_options_exceeded",
            CoreError::ConfigMaxScopesExceeded { .. } => "config_max_scopes_exceeded",
            CoreError::ConfigScopeForbidden => "config_scope_forbidden",
            CoreError::ConfigUnexpectedToken { .. } => "config_unexpected_token",
            CoreError::ConfigUnterminatedString { .. } => "config_unterminated_string",
            CoreError::ConfigValueTooLarge { .. } => "config_value_too_large",
            CoreError::ContextMenusInvalidPayload => "context_menus_invalid_payload",
            CoreError::ContextMenusTooLarge { .. } => "context_menus_too_large",
            CoreError::DuplicateEntityId => "duplicate_entity_id",
            CoreError::EmptyVaultPath => "empty_vault_path",
            CoreError::EntityDirectiveMismatch => "entity_directive_mismatch",
            CoreError::EntityIdMismatch => "entity_id_mismatch",
            CoreError::EntityNotFound => "entity_not_found",
            CoreError::EventSubscriberLimitExceeded { .. } => "event_subscriber_limit_exceeded",
            CoreError::FieldNotFound => "field_not_found",
            CoreError::FileNotFound => "file_not_found",
            CoreError::FolderAlreadyExists => "folder_already_exists",
            CoreError::FolderMoveIntoSelf => "folder_move_into_self",
            CoreError::FolderNotEmpty => "folder_not_empty",
            CoreError::FolderNotFound => "folder_not_found",
            CoreError::HistoryEntryNotFound => "history_entry_not_found",
            CoreError::HistoryInvalidInput => "history_invalid_input",
            CoreError::HistorySnapshotCorrupt => "history_snapshot_corrupt",
            CoreError::IndexDegraded => "index_degraded",
            CoreError::IndexFailure(_) => "index_failure",
            CoreError::InvalidBinaryContent => "invalid_binary_content",
            CoreError::InvalidBlockPatch => "invalid_block_patch",
            CoreError::InvalidBlockPosition => "invalid_block_position",
            CoreError::InvalidFileHandlerSelection => "invalid_file_handler_selection",
            CoreError::InvalidFolderName => "invalid_folder_name",
            CoreError::InvalidIdentifier => "invalid_identifier",
            CoreError::InvalidLinkHandlerSelection => "invalid_link_handler_selection",
            CoreError::InvalidLogFileName => "invalid_log_file_name",
            CoreError::InvalidLogLevel => "invalid_log_level",
            CoreError::InvalidLogSubsystem => "invalid_log_subsystem",
            CoreError::InvalidQuery { .. } => "invalid_query",
            CoreError::InvalidRawTextPath => "invalid_raw_text_path",
            CoreError::InvalidRelativeFolderPath => "invalid_relative_folder_path",
            CoreError::InvalidRelativeNomPath => "invalid_relative_nom_path",
            CoreError::InvalidRelativeVaultPath => "invalid_relative_vault_path",
            CoreError::InvalidRevision => "invalid_revision",
            CoreError::InvalidThumbnailBucket => "invalid_thumbnail_bucket",
            CoreError::InvalidVaultName => "invalid_vault_name",
            CoreError::InvalidVaultPathSegment => "invalid_vault_path_segment",
            CoreError::Io(_) => "io_error",
            CoreError::LogDirectoryNotConfigured => "log_directory_not_configured",
            CoreError::NomBase(nom_error) => nom_base_code_str(nom_error.code),
            CoreError::NomFileTooLarge { .. } => "nom_file_too_large",
            CoreError::NullByteInVaultPath => "null_byte_in_vault_path",
            CoreError::PathExcluded => "path_excluded",
            CoreError::Plugin(plugin_error) => plugin_error.code(),
            CoreError::PluginSecretInvalidInput { .. } => "plugin_secret_invalid_input",
            CoreError::PluginSecretLimitExceeded { .. } => "plugin_secret_limit_exceeded",
            CoreError::PreviewUnavailable => "preview_unavailable",
            CoreError::RawTextFileTooLarge { .. } => "raw_text_file_too_large",
            CoreError::RawTextInvalidContent => "raw_text_invalid_content",
            CoreError::RevisionConflict { .. } => "revision_conflict",
            CoreError::SchemaValidationFailed { .. } => "schema_validation_failed",
            CoreError::StaleVaultEpoch => "stale_vault_epoch",
            CoreError::SyncAuthFailed => "sync_auth_failed",
            CoreError::SyncConfigInvalid { .. } => "sync_config_invalid",
            CoreError::SyncConflictInvalidInput => "sync_conflict_invalid_input",
            CoreError::SyncConflictNotFound => "sync_conflict_not_found",
            CoreError::SyncConflictPayloadUnavailable => "sync_conflict_payload_unavailable",
            CoreError::SyncInProgress => "sync_in_progress",
            CoreError::SyncNotConfigured => "sync_not_configured",
            CoreError::SyncPublishConflict => "sync_publish_conflict",
            CoreError::SyncRemoteUnavailable { .. } => "sync_remote_unavailable",
            CoreError::SyncStoreCorrupt => "sync_store_corrupt",
            CoreError::TargetPathExists => "target_path_exists",
            CoreError::TargetPathIsFile => "target_path_is_file",
            CoreError::ThumbnailInvalidOutput => "thumbnail_invalid_output",
            CoreError::ThumbnailOsBackendFailed { .. } => "thumbnail_os_backend_failed",
            CoreError::ThumbnailOsBackendUnavailable { .. } => "thumbnail_os_backend_unavailable",
            CoreError::ThumbnailProviderFailed { .. } => "thumbnail_provider_failed",
            CoreError::ThumbnailTimeout => "thumbnail_timeout",
            CoreError::ThumbnailTooLarge { .. } => "thumbnail_too_large",
            CoreError::ThumbnailUnsupportedType => "thumbnail_unsupported_type",
            CoreError::UnsupportedFileHandlerExtension => "unsupported_file_handler_extension",
            CoreError::UnsupportedLinkHandlerTarget => "unsupported_link_handler_target",
            CoreError::VaultFileLimitExceeded { .. } => "vault_file_limit_exceeded",
            CoreError::VaultLimitExceeded { .. } => "vault_limit_exceeded",
            CoreError::VaultMoveIntoSelf => "vault_move_into_self",
            CoreError::VaultNotFound => "vault_not_found",
            CoreError::VaultNotOpen => "vault_not_open",
            CoreError::VaultPathTooLong { .. } => "vault_path_too_long",
            CoreError::WorkspaceStateInvalidPayload => "workspace_state_invalid_payload",
            CoreError::WorkspaceStateTooLarge { .. } => "workspace_state_too_large",
        }
    }

    fn expected_message_exhaustive(error: &CoreError) -> &'static str {
        match error {
            CoreError::BinaryFileTooLarge { .. } => {
                "Binary file exceeds the maximum allowed size."
            }
            CoreError::BlockNotFound => "Target block was not found in the entity.",
            CoreError::CacheEntryTooLarge { .. } => {
                "Cache entry exceeds the maximum allowed size."
            }
            CoreError::CacheInvalidInput => {
                "Cache scope, key, content type, prefix, or namespace is invalid."
            }
            CoreError::CacheQuotaExceeded { .. } => {
                "Cache entry exceeds the allowed namespace storage quota."
            }
            CoreError::ChangeGroupAlreadyFinished => {
                "Change group has already finished and cannot accept mutations."
            }
            CoreError::ChangeGroupCancelled => {
                "Change group was cancelled and rejects further mutations."
            }
            CoreError::ChangeGroupInvalidInput => {
                "Change group parameters are invalid or exceed allowed bounds."
            }
            CoreError::ChangeGroupLimitExceeded { .. } => {
                "Change group capacity limit has been reached."
            }
            CoreError::ChangeGroupNotFound => "Requested change group was not found.",
            CoreError::ConfigControlCharacter { .. } => MSG_CONFIG_CONTROL_CHARACTER,
            CoreError::ConfigFileTooLarge { .. } => MSG_CONFIG_FILE_TOO_LARGE,
            CoreError::ConfigInvalidEscape { .. } => MSG_CONFIG_INVALID_ESCAPE,
            CoreError::ConfigInvalidKey => MSG_CONFIG_INVALID_KEY,
            CoreError::ConfigInvalidScope => MSG_CONFIG_INVALID_SCOPE,
            CoreError::ConfigInvalidValue { .. } => "Configuration option has an invalid value.",
            CoreError::ConfigMaxOptionsExceeded { .. } => MSG_CONFIG_MAX_OPTIONS,
            CoreError::ConfigMaxScopesExceeded { .. } => MSG_CONFIG_MAX_SCOPES,
            CoreError::ConfigScopeForbidden => MSG_CONFIG_SCOPE_FORBIDDEN,
            CoreError::ConfigUnexpectedToken { .. } => MSG_CONFIG_UNEXPECTED_TOKEN,
            CoreError::ConfigUnterminatedString { .. } => MSG_CONFIG_UNTERMINATED_STRING,
            CoreError::ConfigValueTooLarge { .. } => MSG_CONFIG_VALUE_TOO_LARGE,
            CoreError::ContextMenusInvalidPayload => {
                "Context menus configuration is invalid or exceeds nesting limits."
            }
            CoreError::ContextMenusTooLarge { .. } => {
                "Context menus configuration exceeds the maximum allowed size."
            }
            CoreError::DuplicateEntityId => "Vault contains duplicate entity IDs.",
            CoreError::EmptyVaultPath => "Vault path must not be empty.",
            CoreError::EntityDirectiveMismatch => {
                "Entity directive must match the existing entity."
            }
            CoreError::EntityIdMismatch => "Entity ID must match the active entity ID.",
            CoreError::EntityNotFound => "Entity was not found.",
            CoreError::EventSubscriberLimitExceeded { .. } => MSG_EVENT_SUBSCRIBER_LIMIT,
            CoreError::FieldNotFound => "Target entity field was not found.",
            CoreError::FileNotFound => "Requested vault file was not found.",
            CoreError::FolderAlreadyExists => {
                "A folder with that name already exists in this location."
            }
            CoreError::FolderMoveIntoSelf => "Folder cannot be moved inside itself.",
            CoreError::FolderNotEmpty => "Folder is not empty.",
            CoreError::FolderNotFound => "Requested vault folder was not found.",
            CoreError::HistoryEntryNotFound => "Requested local history entry was not found.",
            CoreError::HistoryInvalidInput => {
                "History request parameters are invalid or exceed allowed bounds."
            }
            CoreError::HistorySnapshotCorrupt => {
                "Stored local history snapshot is missing or failed integrity verification."
            }
            CoreError::IndexDegraded => "SQLite index is degraded and requires repair or rebuild.",
            CoreError::IndexFailure(_) => "SQLite index operation failed.",
            CoreError::InvalidBinaryContent => {
                "Binary file payload must be valid RFC 4648 base64."
            }
            CoreError::InvalidBlockPatch => {
                "Block update patch must specify at least one valid change."
            }
            CoreError::InvalidBlockPosition => "Target block position is invalid or out of range.",
            CoreError::InvalidFileHandlerSelection => MSG_INVALID_FILE_HANDLER,
            CoreError::InvalidFolderName => "Folder name must be a single valid folder name.",
            CoreError::InvalidIdentifier => MSG_INVALID_IDENTIFIER,
            CoreError::InvalidLinkHandlerSelection => MSG_INVALID_LINK_HANDLER,
            CoreError::InvalidLogFileName => "Diagnostic log filename is invalid.",
            CoreError::InvalidLogLevel => {
                "Log level must be one of trace, debug, info, warn, error, or crash."
            }
            CoreError::InvalidLogSubsystem => {
                "Log subsystem must be a valid core subsystem identifier."
            }
            CoreError::InvalidQuery { .. } => {
                "Vault query is invalid or exceeds allowed resource limits."
            }
            CoreError::InvalidRawTextPath => MSG_INVALID_RAW_TEXT_PATH,
            CoreError::InvalidRelativeFolderPath => {
                "Folder path must be a safe relative vault path."
            }
            CoreError::InvalidRelativeNomPath => MSG_INVALID_RELATIVE_NOM_PATH,
            CoreError::InvalidRelativeVaultPath => "File path must be a safe relative vault path.",
            CoreError::InvalidRevision => MSG_INVALID_REVISION,
            CoreError::InvalidThumbnailBucket => {
                "Thumbnail size must be one of sm, md, lg, or xl."
            }
            CoreError::InvalidVaultName => "Vault name must be a single valid folder name.",
            CoreError::InvalidVaultPathSegment => "Vault path contains an invalid segment.",
            CoreError::Io(_) => "Local vault file operation failed.",
            CoreError::LogDirectoryNotConfigured => "Diagnostic log directory is not configured.",
            CoreError::NomBase(nom_error) => nom_base_public_message(nom_error.code),
            CoreError::NomFileTooLarge { .. } => "NOM file exceeds the maximum allowed size.",
            CoreError::NullByteInVaultPath => "Vault path must not contain null bytes.",
            CoreError::PathExcluded => "Path is excluded by vault configuration.",
            CoreError::Plugin(plugin_error) => plugin_error.public_message(),
            CoreError::PluginSecretInvalidInput { .. } => {
                "Plugin secret key, scope, or value is invalid."
            }
            CoreError::PluginSecretLimitExceeded { .. } => {
                "Plugin secret fallback storage limit has been reached."
            }
            CoreError::PreviewUnavailable => "Structured preview is unavailable for this target.",
            CoreError::RawTextFileTooLarge { .. } => {
                "Raw text file exceeds the maximum allowed size."
            }
            CoreError::RawTextInvalidContent => "Raw text content must not contain null bytes.",
            CoreError::RevisionConflict { .. } => MSG_REVISION_CONFLICT,
            CoreError::SchemaValidationFailed { .. } => "Entity failed active ruleset validation.",
            CoreError::StaleVaultEpoch => {
                "Vault state changed before the operation could complete."
            }
            CoreError::SyncAuthFailed => {
                "WebDAV synchronization authentication or authorization failed."
            }
            CoreError::SyncConfigInvalid { .. } => {
                "WebDAV synchronization configuration failed TLS, path, or validation checks."
            }
            CoreError::SyncConflictInvalidInput => {
                "Sync conflict resolution parameters are invalid or unsupported for this conflict."
            }
            CoreError::SyncConflictNotFound => "Requested synchronization conflict was not found.",
            CoreError::SyncConflictPayloadUnavailable => {
                "Full remote or conflict payload is unavailable for the selected resolution strategy."
            }
            CoreError::SyncInProgress => {
                "A synchronization cycle is already active for the open vault."
            }
            CoreError::SyncNotConfigured => {
                "WebDAV synchronization is not configured for the active vault."
            }
            CoreError::SyncPublishConflict => {
                "Synchronization exhausted compare-and-swap publish retries due to concurrent remote updates."
            }
            CoreError::SyncRemoteUnavailable { .. } => {
                "Remote WebDAV synchronization endpoint is unreachable, timed out, or returned an error."
            }
            CoreError::SyncStoreCorrupt => {
                "Local synchronization metadata store is corrupt or exceeds bounds."
            }
            CoreError::TargetPathExists => "Target file path already exists in the vault.",
            CoreError::TargetPathIsFile => "A file with that name already exists in this location.",
            CoreError::ThumbnailInvalidOutput => {
                "Thumbnail provider returned invalid or corrupt PNG data."
            }
            CoreError::ThumbnailOsBackendFailed { .. } => {
                "Operating system thumbnail service failed to generate a thumbnail."
            }
            CoreError::ThumbnailOsBackendUnavailable { .. } => {
                "Operating system thumbnail service is unavailable."
            }
            CoreError::ThumbnailProviderFailed { .. } => {
                "Plugin thumbnail provider failed during execution."
            }
            CoreError::ThumbnailTimeout => {
                "Thumbnail generation exceeded the maximum allowed time."
            }
            CoreError::ThumbnailTooLarge { .. } => {
                "Source file exceeds the maximum allowed size for thumbnail generation."
            }
            CoreError::ThumbnailUnsupportedType => {
                "No thumbnail provider supports this file type."
            }
            CoreError::UnsupportedFileHandlerExtension => MSG_UNSUPPORTED_FILE_HANDLER_EXT,
            CoreError::UnsupportedLinkHandlerTarget => MSG_UNSUPPORTED_LINK_HANDLER_TARGET,
            CoreError::VaultFileLimitExceeded { .. } => MSG_VAULT_FILE_LIMIT,
            CoreError::VaultLimitExceeded { .. } => MSG_VAULT_LIMIT,
            CoreError::VaultMoveIntoSelf => "Vault cannot be moved inside itself.",
            CoreError::VaultNotFound => "Requested vault was not found.",
            CoreError::VaultNotOpen => "No vault is currently open.",
            CoreError::VaultPathTooLong { .. } => "Vault path exceeds the maximum allowed length.",
            CoreError::WorkspaceStateInvalidPayload => {
                "Workspace state payload is invalid or exceeds nesting limits."
            }
            CoreError::WorkspaceStateTooLarge { .. } => {
                "Workspace state payload exceeds the maximum allowed size."
            }
        }
    }

    #[test]
    fn all_core_error_variants_map_to_expected_codes_and_messages_without_fallback() {
        let all_variants = vec![
            CoreError::BinaryFileTooLarge {
                length: 2,
                max_length: 1,
            },
            CoreError::BlockNotFound,
            CoreError::CacheEntryTooLarge {
                length: 2,
                max_length: 1,
            },
            CoreError::CacheInvalidInput,
            CoreError::CacheQuotaExceeded {
                current_bytes: 2,
                max_bytes: 1,
            },
            CoreError::ChangeGroupAlreadyFinished,
            CoreError::ChangeGroupCancelled,
            CoreError::ChangeGroupInvalidInput,
            CoreError::ChangeGroupLimitExceeded { max_limit: 64 },
            CoreError::ChangeGroupNotFound,
            CoreError::ConfigControlCharacter { line: 2 },
            CoreError::ConfigFileTooLarge {
                length: 300_000,
                max_length: 262_144,
            },
            CoreError::ConfigInvalidEscape { line: 3 },
            CoreError::ConfigInvalidKey,
            CoreError::ConfigInvalidScope,
            CoreError::ConfigInvalidValue { line: 4 },
            CoreError::ConfigMaxOptionsExceeded { max_options: 128 },
            CoreError::ConfigMaxScopesExceeded { max_scopes: 128 },
            CoreError::ConfigScopeForbidden,
            CoreError::ConfigUnexpectedToken { line: 5 },
            CoreError::ConfigUnterminatedString { line: 6 },
            CoreError::ConfigValueTooLarge {
                length: 5_000,
                max_length: 4_096,
            },
            CoreError::ContextMenusInvalidPayload,
            CoreError::ContextMenusTooLarge {
                length: 200_000,
                max_length: 131_072,
            },
            CoreError::DuplicateEntityId,
            CoreError::EmptyVaultPath,
            CoreError::EntityDirectiveMismatch,
            CoreError::EntityIdMismatch,
            CoreError::EntityNotFound,
            CoreError::EventSubscriberLimitExceeded {
                max_subscribers: 64,
            },
            CoreError::FieldNotFound,
            CoreError::FileNotFound,
            CoreError::FolderAlreadyExists,
            CoreError::FolderMoveIntoSelf,
            CoreError::FolderNotEmpty,
            CoreError::FolderNotFound,
            CoreError::HistoryEntryNotFound,
            CoreError::HistoryInvalidInput,
            CoreError::HistorySnapshotCorrupt,
            CoreError::IndexDegraded,
            CoreError::IndexFailure(Box::new(IoError::other("raw sql text"))),
            CoreError::InvalidBinaryContent,
            CoreError::InvalidBlockPatch,
            CoreError::InvalidBlockPosition,
            CoreError::InvalidFileHandlerSelection,
            CoreError::InvalidFolderName,
            CoreError::InvalidIdentifier,
            CoreError::InvalidLinkHandlerSelection,
            CoreError::InvalidLogFileName,
            CoreError::InvalidLogLevel,
            CoreError::InvalidLogSubsystem,
            CoreError::InvalidQuery {
                detail: "Query limit exceeds maximum bound.".to_owned(),
            },
            CoreError::InvalidRawTextPath,
            CoreError::InvalidRelativeFolderPath,
            CoreError::InvalidRelativeNomPath,
            CoreError::InvalidRelativeVaultPath,
            CoreError::InvalidRevision,
            CoreError::InvalidThumbnailBucket,
            CoreError::InvalidVaultName,
            CoreError::InvalidVaultPathSegment,
            CoreError::Io(IoError::new(ErrorKind::NotFound, "/secret/path")),
            CoreError::LogDirectoryNotConfigured,
            CoreError::NomBase(NomBaseError::new(
                NomBaseErrorCode::MissingVersionHeader,
                1,
                1,
            )),
            CoreError::NomFileTooLarge {
                length: 5_000_000,
                max_length: 4_194_304,
            },
            CoreError::NullByteInVaultPath,
            CoreError::PathExcluded,
            CoreError::Plugin(PluginError::PluginNotFound),
            CoreError::PreviewUnavailable,
            CoreError::RawTextFileTooLarge {
                length: 2_000_000,
                max_length: 1_048_576,
            },
            CoreError::RawTextInvalidContent,
            CoreError::RevisionConflict {
                current_revision: Some(
                    "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
                        .to_owned(),
                ),
                expected_revision:
                    "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                        .to_owned(),
                target: "notes/demo.nom".to_owned(),
            },
            CoreError::SchemaValidationFailed {
                detail: "MissingRequiredField at line 3".to_owned(),
            },
            CoreError::StaleVaultEpoch,
            CoreError::SyncAuthFailed,
            CoreError::SyncConfigInvalid {
                detail: "HTTPS is required.".to_owned(),
            },
            CoreError::SyncConflictInvalidInput,
            CoreError::SyncConflictNotFound,
            CoreError::SyncConflictPayloadUnavailable,
            CoreError::SyncInProgress,
            CoreError::SyncNotConfigured,
            CoreError::SyncPublishConflict,
            CoreError::SyncRemoteUnavailable {
                detail: "Remote timed out.".to_owned(),
            },
            CoreError::SyncStoreCorrupt,
            CoreError::TargetPathExists,
            CoreError::TargetPathIsFile,
            CoreError::ThumbnailInvalidOutput,
            CoreError::ThumbnailOsBackendFailed {
                detail: "simulated failure".to_owned(),
            },
            CoreError::ThumbnailOsBackendUnavailable {
                detail: "no thumbnailers installed".to_owned(),
            },
            CoreError::ThumbnailProviderFailed {
                detail: "plugin trap".to_owned(),
            },
            CoreError::ThumbnailTimeout,
            CoreError::ThumbnailTooLarge {
                length: 128,
                max_length: 64,
            },
            CoreError::ThumbnailUnsupportedType,
            CoreError::UnsupportedFileHandlerExtension,
            CoreError::UnsupportedLinkHandlerTarget,
            CoreError::VaultFileLimitExceeded { max_files: 10_000 },
            CoreError::VaultLimitExceeded { max_vaults: 64 },
            CoreError::VaultMoveIntoSelf,
            CoreError::VaultNotFound,
            CoreError::VaultNotOpen,
            CoreError::VaultPathTooLong {
                length: 5_000,
                max_length: 4_096,
            },
        ];

        for variant in &all_variants {
            assert_eq!(
                variant.code(),
                expected_code_exhaustive(variant),
                "code mismatch for {variant:?}"
            );
            assert_eq!(
                variant.public_message(),
                expected_message_exhaustive(variant),
                "message mismatch for {variant:?}"
            );
            assert_ne!(variant.code(), "internal_core_error");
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
            (CoreError::IndexDegraded, "index_degraded", "degraded"),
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
                CoreError::InvalidLinkHandlerSelection,
                "invalid_link_handler_selection",
                "handler",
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
            (
                CoreError::UnsupportedLinkHandlerTarget,
                "unsupported_link_handler_target",
                "target",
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
            (CoreError::PathExcluded, "path_excluded", "excluded"),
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

    #[test]
    fn display_omits_bytes_unit_on_dual_unit_config_and_workspace_limits() {
        let config_value = CoreError::ConfigValueTooLarge {
            length: 65,
            max_length: 64,
        };
        let rendered_config = config_value.to_string();
        assert!(rendered_config.contains("(65 > 64)"));
        assert!(!rendered_config.contains("bytes"));

        let workspace_state = CoreError::WorkspaceStateTooLarge {
            length: 129,
            max_length: 128,
        };
        let rendered_state = workspace_state.to_string();
        assert!(rendered_state.contains("(129 > 128)"));
        assert!(!rendered_state.contains("bytes"));

        let config_file = CoreError::ConfigFileTooLarge {
            length: 300_000,
            max_length: 262_144,
        };
        assert!(config_file.to_string().contains("(300000 > 262144 bytes)"));
    }
}
