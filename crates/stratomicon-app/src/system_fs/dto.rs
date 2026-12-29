// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Wire DTOs for the desktop `context.systemFs` host capability boundary (`STRAT-PLUGIN 0.3.0`).

use serde::{Deserialize, Serialize};

/// Serializable routing outcome returned by `plugin_resolve_system_file_open`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ResolvedSystemFileOpenDto {
    /// Out-of-vault file configured to open with the OS external opener.
    #[serde(rename_all = "camelCase")]
    ExternalOpen {
        /// Validated absolute OS path to launch externally.
        absolute_path: String,
        /// Base filename segment.
        file_name: String,
        /// Inferred MIME content type.
        mime_type: String,
    },
    /// Out-of-vault file routed to an active plugin `file_handler` with a single-file capability grant.
    #[serde(rename_all = "camelCase")]
    PluginHandled {
        /// Validated display path shown in read-only viewer chrome.
        display_path: String,
        /// Base filename segment.
        file_name: String,
        /// Unguessable single-file read-only capability token.
        grant_token: String,
        /// Inferred MIME content type.
        mime_type: String,
        /// Stable identifier of the winning active viewer plugin.
        plugin_id: String,
        /// Total number of matching sibling files available for navigation (`>= 1`).
        sibling_count: usize,
        /// Zero-based index of this file within the ordered sibling list (`0` when sole file).
        sibling_index: usize,
        /// Exact file byte length observed when minting the grant.
        size_bytes: u64,
        /// Declared `region window` slot identifier for the viewer plugin.
        window_slot: String,
    },
    /// Configured to `"none"`, hidden/excluded inside vault, or no active handler supports the file.
    Unhandled,
    /// Active vault file that must be delegated to `openVaultFile(relativePath, options)`.
    #[serde(rename_all = "camelCase")]
    VaultFile {
        /// Normalized forward-slash relative path inside the active vault.
        relative_path: String,
    },
}

/// Serializable base64 payload returned by `read_system_file_grant_base64`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFileBinaryDto {
    /// RFC 4648 base64 representation of the granted regular file bytes.
    pub bytes_base64: String,
    /// Base filename segment without directory prefix.
    pub file_name: String,
    /// Inferred MIME content type.
    pub mime_type: String,
    /// Exact byte length of the raw file.
    pub size_bytes: u64,
}

/// Serializable system application descriptor returned by `listOpenWithApps`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemAppInfoDto {
    /// Stable host-assigned application identifier (desktop ID or Windows ProgID/command key).
    pub id: String,
    /// True when this application is the OS default handler for the queried file.
    pub is_default: bool,
    /// Human-readable application display name.
    pub name: String,
}

/// Serializable directory listing snapshot returned by `listDirectory`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemDirListingDto {
    /// Immediate child entries of `path`, bounded by `MAX_DIR_ENTRIES`.
    pub entries: Vec<SystemFsEntryDto>,
    /// Parent directory path, or `None` when `path` is a filesystem root.
    pub parent_path: Option<String>,
    /// Normalized directory path that was listed.
    pub path: String,
    /// True when directory entries exceeded `MAX_DIR_ENTRIES` and were truncated.
    pub truncated: bool,
}

/// Serializable per-item result returned by batch transfer operations (`moveEntries`, `copyEntries`).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsBatchOutcomeDto {
    /// Resulting destination path on disk when the operation succeeded.
    pub destination_path: Option<String>,
    /// Machine-readable error code when `status == "error"`.
    pub error_code: Option<String>,
    /// Original source path submitted by the caller.
    pub source_path: String,
    /// Item outcome token (`"ok"`, `"skipped"`, or `"error"`).
    pub status: String,
}

/// Serializable capability snapshot returned by `getCapabilities` without throwing.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsCapabilitiesDto {
    /// True when POSIX executable bit toggling (`setExecutable`) is supported and permitted.
    pub can_chmod: bool,
    /// True when archive compression (`compressEntries`) is supported and permitted.
    pub can_compress: bool,
    /// True when launching a desktop terminal (`openTerminal`) is supported and permitted.
    pub can_open_terminal: bool,
    /// True when querying and launching OS apps (`listOpenWithApps`/`openWithApp`) is permitted.
    pub can_open_with: bool,
    /// True when reading host directories and metadata (`system_fs:read`) is supported and permitted.
    pub can_read: bool,
    /// True when OS recent files (`listRecents`) are supported and permitted.
    pub can_recents: bool,
    /// True when OS Trash operations (`system_fs:trash`) are supported and permitted.
    pub can_trash: bool,
    /// True when live directory watching (`watchDirectory`) is supported and permitted.
    pub can_watch: bool,
    /// True when host filesystem writes (`system_fs:write`) are supported and permitted.
    pub can_write: bool,
    /// Native OS path separator (`"/"` on Linux, `"\\"` on Windows).
    pub path_separator: String,
    /// Canonical lowercase platform identifier (`"linux"`, `"windows"`, or `"android"`).
    pub platform: String,
}

/// Serializable options accepted by `compressEntries`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsCompressOptionsDto {
    /// Archive format (`"zip"` default, or `"tar.gz"`).
    #[serde(default)]
    pub format: Option<String>,
    /// Optional caller-supplied job identifier for cancellation via `cancelJob`.
    #[serde(default)]
    pub job_id: Option<String>,
}

/// Serializable options accepted by `deletePermanently`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsDeleteOptionsDto {
    /// Optional caller-supplied job identifier for cancellation via `cancelJob`.
    #[serde(default)]
    pub job_id: Option<String>,
}

/// Serializable metadata for a single OS filesystem entry (file, directory, or symlink).
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsEntryDto {
    /// Bounded immediate child count for directories (`None` for non-directories or unreadable dirs).
    pub child_count: Option<u64>,
    /// Creation time in Unix epoch milliseconds when reported by the OS.
    pub created_at_ms: Option<i64>,
    /// Lowercase file extension without leading dot (empty string for directories or extensionless files).
    pub extension: String,
    /// True when the entry is a directory (symlinks report `false` unless inspected explicitly).
    pub is_dir: bool,
    /// True when POSIX executable mode bits are set (always `false` on Windows).
    pub is_executable: bool,
    /// True when the entry is hidden (leading `.` on Unix or hidden attribute on Windows).
    pub is_hidden: bool,
    /// True when OS permissions mark the entry read-only.
    pub is_readonly: bool,
    /// True when the entry itself is a symbolic link.
    pub is_symlink: bool,
    /// Inferred MIME type string (empty string for directories).
    pub mime_type: String,
    /// Last modification time in Unix epoch milliseconds when reported by the OS.
    pub modified_at_ms: Option<i64>,
    /// Final entry filename or root label.
    pub name: String,
    /// Absolute OS path of the entry.
    pub path: String,
    /// Human-readable permission string (for example `"rwxr-xr-x"` on Unix, `None` on Windows).
    pub permissions_text: Option<String>,
    /// Entry size in bytes (`0` for directories).
    pub size_bytes: u64,
    /// Link target string when `is_symlink` is true.
    pub symlink_target: Option<String>,
}

/// Serializable options accepted by `listDirectory`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsListOptionsDto {
    /// Include dot-prefixed or OS-hidden entries when true.
    #[serde(default)]
    pub include_hidden: bool,
}

/// Serializable options accepted by `listRecents`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsRecentsOptionsDto {
    /// Maximum number of recent items to return (clamped to `<= 200`).
    #[serde(default)]
    pub limit: Option<usize>,
}

/// Serializable options accepted by `searchDirectory`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsSearchOptionsDto {
    /// Optional lowercase file extensions filter without leading dots.
    #[serde(default)]
    pub extensions: Vec<String>,
    /// Include hidden files and folders during traversal when true.
    #[serde(default)]
    pub include_hidden: bool,
    /// Optional caller-supplied job identifier for cancellation via `cancelJob`.
    #[serde(default)]
    pub job_id: Option<String>,
    /// Maximum matched entries to collect before stopping traversal.
    #[serde(default)]
    pub max_results: Option<usize>,
    /// Case-insensitive filename substring query.
    #[serde(default)]
    pub query: String,
}

/// Serializable options accepted by `moveEntries` and `copyEntries`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsTransferOptionsDto {
    /// Collision resolution policy: `"fail"` (default), `"rename"`, `"overwrite"`, or `"skip"`.
    #[serde(default)]
    pub conflict_policy: Option<String>,
    /// Optional caller-supplied job identifier for cancellation via `cancelJob`.
    #[serde(default)]
    pub job_id: Option<String>,
}

/// Serializable OS place entry (Home, Known Folders, mounts, or drive roots) returned by `listPlaces`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemPlaceEntryDto {
    /// Shell icon token (`"home"`, `"folder"`, `"documents"`, `"download"`, `"music"`, `"image"`, `"video"`, `"hard-drive"`).
    pub icon: String,
    /// Stable identifier for UI keying and deduplication.
    pub id: String,
    /// Semantic place kind (`"home"`, `"user_dir"`, `"drive"`, or `"mount"`).
    pub kind: String,
    /// Sentence-case display label.
    pub label: String,
    /// Absolute OS directory path.
    pub path: String,
}

/// Serializable OS Trash / Recycle Bin entry returned by `listTrash`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemTrashEntryDto {
    /// Deletion timestamp in Unix epoch milliseconds when available.
    pub deleted_at_ms: Option<i64>,
    /// Stable host-assigned trash entry identifier passed to `restoreTrashEntries`.
    pub id: String,
    /// True when the trashed entry is a directory.
    pub is_dir: bool,
    /// Original base filename.
    pub name: String,
    /// Original full path prior to deletion.
    pub original_path: String,
    /// Entry size in bytes (`0` when unknown or for directories).
    pub size_bytes: u64,
    /// Current path or identifier inside OS Trash storage.
    pub trash_path: String,
}
