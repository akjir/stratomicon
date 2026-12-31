// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Data contracts and size bounds for vault file discovery, dispatch, and folder mutations.

use std::path::PathBuf;

use stratomicon_plugin::{FileDispatchResult, FileHandlerSpec, PluginOrigin, ResolvedSyncRules};

use crate::index_health::IndexHealthStatus;
use crate::nom::{EntityDetail, NomDiagnostic};

/// Default page size applied by paginated vault file listing when `limit` is omitted.
pub const DEFAULT_VAULT_FILES_PAGE_LIMIT: usize = 200;

/// Maximum cumulative byte count permitted across all files in one recursive `copy_folder` operation (256 MiB).
pub const MAX_COPY_FOLDER_BYTES: u64 = 256 * 1024 * 1024;

/// Maximum number of regular files permitted in one recursive `copy_folder` operation.
pub const MAX_COPY_FOLDER_FILES: usize = 5_000;

/// Maximum permitted plugin asset file size served through host protocols (4 MiB).
pub const MAX_PLUGIN_ASSET_BYTES: usize = 4 * 1024 * 1024;

/// Maximum permitted non-`.nom` binary vault file size read into memory (32 MiB).
pub const MAX_VAULT_BINARY_BYTES: usize = 32 * 1024 * 1024;

/// Maximum permitted non-`.nom` regular file size imported via chunked vault streaming (2 GiB).
pub const MAX_VAULT_STREAM_IMPORT_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Maximum number of vault file entries returned in one paginated `list_vault_files_page` response.
pub const MAX_VAULT_FILES_PAGE_LIMIT: usize = 1_000;

/// Maximum number of vault files returned in a single directory discovery scan.
pub const MAX_VAULT_LISTED_FILES: usize = 250_000;

/// Outcome returned after recursively copying a folder inside the open vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CopiedFolder {
    /// Number of valid `.nom` entities copied with freshly allocated Base62 entity IDs and indexed.
    pub copied_entity_count: usize,
    /// Total number of regular files (`.nom` and non-`.nom`) copied inside the target subtree.
    pub copied_file_count: usize,
    /// Refreshed sorted list of all non-hidden relative folder paths in the vault.
    pub folders: Vec<String>,
    /// Consistency status of the disposable `SQLite` index after committing the folder copy.
    pub index_status: IndexHealthStatus,
    /// Normalized relative folder path created as the copy destination.
    pub new_relative_path: String,
    /// Normalized relative folder path of the source folder that was copied.
    pub old_relative_path: String,
}

/// Outcome returned after deleting a folder inside the open vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeletedFolder {
    /// Number of indexed `.nom` entities removed from `SQLite` inside the deleted subtree.
    pub deleted_entity_count: usize,
    /// Refreshed sorted list of all non-hidden relative folder paths in the vault.
    pub folders: Vec<String>,
    /// Consistency status of the disposable `SQLite` index after committing the folder deletion.
    pub index_status: IndexHealthStatus,
    /// Normalized relative folder path removed from disk.
    pub relative_path: String,
}

/// Active plugin option selectable as the handler for a known file extension.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FileHandlerPluginOption {
    /// Canonical handler token persisted in `config.nom` (`plugin:<plugin_id>`).
    pub handler_id: String,
    /// Provenance of the owning plugin (`core` or `external`).
    pub origin: PluginOrigin,
    /// Stable lowercase identifier of the owning plugin.
    pub plugin_id: String,
    /// Human-readable display name from `plugin.nom`.
    pub plugin_name: String,
}

/// Resolved local file-handling configuration and active plugin options for one known extension.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FileHandlerPreferenceEntry {
    /// Active plugins declaring a handler for this extension in deterministic precedence order.
    pub available_plugins: Vec<FileHandlerPluginOption>,
    /// Explicit user override stored in `config.nom` (`"external"`, `"none"`, or `"plugin:<id>"`), when set.
    pub configured_handler: Option<String>,
    /// Highest-precedence active plugin ID selected automatically when no override is configured.
    pub default_plugin_id: Option<String>,
    /// Effective active handler applied by `open_vault_file` (`"external"`, `"none"`, or `"plugin:<id>"`).
    pub effective_handler: String,
    /// Normalized lowercase dot-prefixed file extension (for example `".pdf"`).
    pub extension: String,
    /// True when this extension belongs to Stratomicon's built-in known binary extension list.
    pub is_binary: bool,
}

/// Active plugin option selectable as the handler for an external link target kind.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LinkHandlerPluginOption {
    /// Canonical handler token persisted in `config.nom` (`plugin:<plugin_id>`).
    pub handler_id: String,
    /// Provenance of the owning plugin (`core` or `external`).
    pub origin: PluginOrigin,
    /// Stable lowercase identifier of the owning plugin.
    pub plugin_id: String,
    /// Human-readable display name from `plugin.nom`.
    pub plugin_name: String,
    /// Target `region window` slot declared by this plugin's winning `link_handler`.
    pub window_slot: String,
}

/// Resolved local link-handling configuration and active plugin options for one external link target.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LinkHandlerPreferenceEntry {
    /// Active plugins declaring a link handler for this target in deterministic precedence order.
    pub available_plugins: Vec<LinkHandlerPluginOption>,
    /// Explicit user override stored in `config.nom` (`"external"`, `"none"`, or `"plugin:<id>"`), when set.
    pub configured_handler: Option<String>,
    /// Highest-precedence active plugin ID selected automatically when no override is configured.
    pub default_plugin_id: Option<String>,
    /// Effective active handler applied when opening links (`"external"`, `"none"`, or `"plugin:<id>"`).
    pub effective_handler: String,
    /// Canonical external link target identifier (`"url"` or `"local_path"`).
    pub target: String,
}

/// Outcome returned after moving or renaming any `.nom` or non-`.nom` file inside the open vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MovedVaultFile {
    /// Updated resolved entity detail when the moved file is a Layer-1-valid `.nom` entity.
    pub entity: Option<Box<EntityDetail>>,
    /// Stable 10-character Base62 entity ID when the moved file is an indexed `.nom` entity.
    pub entity_id: Option<String>,
    /// Base file name after moving or renaming.
    pub file_name: String,
    /// Consistency status of the disposable `SQLite` index after committing the file move.
    pub index_status: IndexHealthStatus,
    /// True when the moved file ends with `.nom`.
    pub is_nom: bool,
    /// Normalized relative vault path after moving or renaming.
    pub new_relative_path: String,
    /// Normalized relative vault path before moving or renaming.
    pub old_relative_path: String,
    /// File size in bytes on disk after the move.
    pub size_bytes: u64,
}

/// Result of classifying and opening any relative file inside an active vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OpenedVaultFile {
    /// File has no registered plugin handler and is binary or exceeds the raw-text limit.
    BinaryUnsupported {
        /// Human-readable detected file category or MIME hint.
        detected_type: String,
        /// Normalized lowercase dot-prefixed extension when present.
        extension: Option<String>,
        /// Base file name without folder prefix.
        file_name: String,
        /// Normalized relative parent folder path (empty string at vault root).
        folder_path: String,
        /// True when `extension` is a known non-`.nom` extension configurable in File handling.
        is_known_extension: bool,
        /// Normalized relative vault path.
        relative_path: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Effective declarative sync rules resolved for this path.
        sync_rules: ResolvedSyncRules,
    },
    /// User configured this known extension to always open externally via the operating system.
    ExternalOpen {
        /// Human-readable detected file category or MIME hint.
        detected_type: String,
        /// Normalized lowercase dot-prefixed extension when present.
        extension: Option<String>,
        /// Base file name without folder prefix.
        file_name: String,
        /// Normalized relative parent folder path (empty string at vault root).
        folder_path: String,
        /// Normalized relative vault path.
        relative_path: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Effective declarative sync rules resolved for this path.
        sync_rules: ResolvedSyncRules,
    },
    /// `.nom` file with Layer 1 syntax or duplicate-ID errors opened directly in Raw mode.
    InvalidNom {
        /// Structured Layer 1 syntax or duplicate-ID diagnostic with exact highlight coordinates.
        diagnostic: NomDiagnostic,
        /// Base file name without folder prefix.
        file_name: String,
        /// Exact raw `.nom` text read from disk.
        raw_nom: String,
        /// Normalized relative `.nom` vault path.
        relative_path: String,
        /// Canonical `sha256:<64-lowercase-hex>` revision computed over the raw `.nom` bytes on disk.
        revision: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Display title derived from the `.nom` filename stem.
        title: String,
    },
    /// Any Layer-1-valid `.nom` entity loaded via `stratomicon-core`'s universal entity pipeline.
    NomEntity {
        /// Complete resolved `.nom` entity detail.
        detail: Box<EntityDetail>,
        /// Normalized relative vault path.
        relative_path: String,
    },
    /// File matched a registered plugin file handler.
    PluginHandled {
        /// Plugin dispatch metadata including UI entry and WASM status.
        dispatch: FileDispatchResult,
        /// Base file name without folder prefix.
        file_name: String,
        /// Normalized relative vault path.
        relative_path: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Effective declarative sync rules resolved for this path.
        sync_rules: ResolvedSyncRules,
    },
    /// Unhandled valid UTF-8 plain text file opened for direct as-is editing.
    RawText {
        /// Unmodified UTF-8 file contents read from disk.
        content: String,
        /// Base file name without folder prefix.
        file_name: String,
        /// Normalized relative vault path.
        relative_path: String,
        /// Canonical `sha256:<64-lowercase-hex>` revision computed over the raw file bytes on disk.
        revision: String,
        /// File size in bytes on disk.
        size_bytes: u64,
        /// Effective declarative sync rules resolved for this path.
        sync_rules: ResolvedSyncRules,
    },
}

/// Detail snapshot returned after reading or saving a plain-text non-`.nom` file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RawTextFileDetail {
    /// Exact UTF-8 text persisted on disk.
    pub content: String,
    /// Base file name without folder prefix.
    pub file_name: String,
    /// Normalized relative vault path.
    pub relative_path: String,
    /// Canonical `sha256:<64-lowercase-hex>` revision computed over the raw persisted bytes.
    pub revision: String,
    /// Byte length persisted on disk.
    pub size_bytes: u64,
    /// Effective declarative sync rules resolved for this path.
    pub sync_rules: ResolvedSyncRules,
}

/// Outcome returned after renaming a folder inside the open vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RenamedFolder {
    /// Refreshed sorted list of all non-hidden relative folder paths in the vault.
    pub folders: Vec<String>,
    /// Consistency status of the disposable `SQLite` index after committing the folder rename.
    pub index_status: IndexHealthStatus,
    /// Number of indexed `.nom` entities whose relative paths updated inside the renamed subtree.
    pub moved_entity_count: usize,
    /// Normalized relative folder path after renaming.
    pub new_relative_path: String,
    /// Normalized relative folder path before renaming.
    pub old_relative_path: String,
}

/// Host-level `Settings -> File handling` classification outcome for an out-of-vault desktop file.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SystemFileDispatch {
    /// Local `file-handling` override routes this extension to the OS external opener.
    ExternalOpen,
    /// An active plugin file handler won dispatch (`Settings -> File handling` or default registry).
    PluginHandled {
        /// Handler spec declared by the winning plugin.
        handler: FileHandlerSpec,
        /// Stable lowercase identifier of the winning active plugin.
        plugin_id: String,
    },
    /// Configured to `"none"`, targets `.nom`, or no active plugin handles this file type.
    Unhandled,
}

/// Outcome of checking whether a validated desktop absolute path resides inside the active vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum VaultContainmentCheck {
    /// Path resides inside the open vault root as a hidden/internal (`.stratomicon`, dot-segment)
    /// or `core.excluded_paths`-matched entry, which must not be opened or leaked.
    InternalOrExcluded,
    /// Path is outside the open vault (or no vault is currently open).
    OutsideVault,
    /// Path resides inside the open vault root and violates symlink or containment rules.
    UnsafeVaultSymlink,
    /// Path is an existing regular non-symlink, non-excluded vault file.
    VaultFile {
        /// Normalized forward-slash relative path inside the active vault.
        relative_path: String,
    },
}

/// Binary vault file payload encoded as base64 for transport-agnostic plugin previews.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultBinaryFile {
    /// RFC 4648 base64 representation of the file bytes.
    pub bytes_base64: String,
    /// Base file name without folder prefix.
    pub file_name: String,
    /// Inferred MIME content type.
    pub mime_type: String,
    /// Normalized relative vault path.
    pub relative_path: String,
    /// Canonical `sha256:<64-lowercase-hex>` revision computed over the raw file bytes.
    pub revision: String,
    /// Exact byte length of the raw file.
    pub size_bytes: u64,
}

/// Lightweight entry describing any non-hidden regular file discovered inside a vault.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultFileEntry {
    /// Optional file creation timestamp in Unix epoch milliseconds.
    pub created_at_ms: Option<i64>,
    /// Root `<entity_directive>` when this entry is an indexed `.nom` file.
    pub entity_directive: Option<String>,
    /// Stable 10-character Base62 entity ID when this entry is an indexed `.nom` file.
    pub entity_id: Option<String>,
    /// Base file name without folder prefix.
    pub file_name: String,
    /// True when any relative path segment starts with `.`.
    pub is_hidden: bool,
    /// True when the file ends with `.nom`.
    pub is_nom: bool,
    /// True when this `.xmp` file pairs as a companion metadata sidecar for a sibling vault image.
    pub is_sidecar: bool,
    /// Inferred MIME content type from the file path.
    pub mime_type: String,
    /// Optional last modification timestamp in Unix epoch milliseconds.
    pub modified_at_ms: Option<i64>,
    /// Normalized relative path using forward slashes.
    pub relative_path: String,
    /// File size in bytes on disk.
    pub size_bytes: u64,
}

/// Filter and pagination parameters accepted by [`crate::CoreApi::list_vault_files_page`].
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct VaultFileFilter {
    /// Optional opaque pagination cursor (`"offset:<N>"`) taking precedence over `offset` when present.
    pub cursor: Option<String>,
    /// Optional normalized relative folder prefix scoping discovery (empty or `None` targets vault root).
    pub folder_prefix: Option<String>,
    /// Optional maximum entries per page (clamped to `1..=MAX_VAULT_FILES_PAGE_LIMIT`).
    pub limit: Option<usize>,
    /// Optional zero-based offset into the sorted matching file list.
    pub offset: Option<usize>,
    /// When `Some(false)`, scans only direct children of `folder_prefix` (or vault root) without descending.
    pub recursive: Option<bool>,
}

/// Paginated slice of non-hidden regular vault files with deterministic continuation metadata.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct VaultFilePage {
    /// True when additional matching vault files exist beyond this page.
    pub has_more: bool,
    /// Ordered vault file entries belonging to this page.
    pub items: Vec<VaultFileEntry>,
    /// Effective clamped page size applied to this query.
    pub limit: usize,
    /// Opaque continuation cursor for the next page (`None` when `has_more` is false).
    pub next_cursor: Option<String>,
    /// Zero-based offset of the next page (`None` when `has_more` is false).
    pub next_offset: Option<usize>,
    /// Zero-based offset applied to this page.
    pub offset: usize,
    /// Total number of matching vault files across all pages.
    pub total_count: usize,
}

/// Discovered regular file entry inside a source folder queued for recursive vault folder copy.
pub(crate) struct DiscoveredFolderCopyFile {
    /// Verified non-symlink absolute path of the source file on disk.
    pub(crate) source_absolute: PathBuf,
    /// Validated destination relative path under the target folder.
    pub(crate) target_relative: String,
}

/// Verified filesystem paths prepared for a recursive vault folder copy.
pub(crate) struct ResolvedFolderCopyPlan {
    /// Deterministic parent-before-child relative paths of nested subdirectories to create.
    pub(crate) subdirectories: Vec<String>,
    /// Deterministic sorted list of regular files to copy into the destination subtree.
    pub(crate) files: Vec<DiscoveredFolderCopyFile>,
}

/// Verified filesystem paths prepared for an in-place folder rename inside a vault.
pub(crate) struct ResolvedFolderRename {
    /// True when renaming changes only letter case of the same directory on a case-insensitive filesystem.
    pub(crate) is_case_only_same_dir: bool,
    /// Verified non-symlink source directory path inside the vault.
    pub(crate) source_absolute: PathBuf,
    /// Verified destination directory path inside the same parent directory.
    pub(crate) target_absolute: PathBuf,
}
