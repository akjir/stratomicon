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

/// Serializable result returned by `setDefaultApp` after updating OS MIME association.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemDefaultAppDto {
    /// Verified host application identifier (`.desktop` entry ID on Linux).
    pub id: String,
    /// Always `true`, indicating this application is now the default handler for `mime_type`.
    pub is_default: bool,
    /// Bare `type/subtype` MIME essence whose default association was updated.
    pub mime_type: String,
    /// Human-readable application display name.
    pub name: String,
}

/// Serializable desktop storage or removable device descriptor returned by `listDevices`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemDeviceEntryDto {
    /// Available space in bytes for the unprivileged current user when mounted.
    pub available_bytes: Option<u64>,
    /// Transport bus classification (`"usb"`, `"nvme"`, `"sata"`, `"sd"`, `"network"`, `"virtual"`, or `"unknown"`).
    pub bus_type: String,
    /// True when the host supports safely ejecting or powering off this removable drive.
    pub can_eject: bool,
    /// True when the host supports mounting this unmounted volume.
    pub can_mount: bool,
    /// True when the host supports unmounting this currently mounted non-system volume.
    pub can_unmount: bool,
    /// Stable host-generated device identifier passed to `mountDevice`/`unmountDevice`/`ejectDevice`.
    pub device_id: String,
    /// Total free space in bytes on the filesystem when mounted.
    pub free_bytes: Option<u64>,
    /// Filesystem type string (for example `"ext4"`, `"vfat"`, `"exfat"`, `"ntfs"`).
    pub fs_type: Option<String>,
    /// True when the volume is currently mounted at `mount_path`.
    pub is_mounted: bool,
    /// True when the mounted volume or block device is read-only.
    pub is_read_only: bool,
    /// True when the host classifies this device or media as removable.
    pub is_removable: bool,
    /// Human-readable display label suitable for UI presentation.
    pub label: String,
    /// Optional hardware vendor and model string when reported by the OS.
    pub model: Option<String>,
    /// Canonical mount point directory path when mounted.
    pub mount_path: Option<String>,
    /// Total volume capacity in bytes when known.
    pub total_bytes: Option<u64>,
    /// Raw filesystem volume label when present.
    pub volume_label: Option<String>,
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

/// Serializable recursive folder size summary returned by `measureDirectorySize`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemDirectorySizeDto {
    /// Number of nested subdirectories traversed (excluding the measured root directory).
    pub directory_count: u64,
    /// Number of regular files counted (including hard-linked directory entries).
    pub file_count: u64,
    /// Normalized absolute path of the measured directory.
    pub path: String,
    /// Allocated disk usage in bytes on Unix (`st_blocks * 512`, hard-link deduplicated), or `None` on Windows.
    pub size_on_disk_bytes: Option<u64>,
    /// Number of symlinks or reparse points encountered without dereferencing.
    pub symlink_count: u64,
    /// Total logical size in bytes across regular files (Unix hard links deduplicated).
    pub total_bytes: u64,
    /// True when traversal stopped early at bounded entry or directory caps.
    pub truncated: bool,
    /// Number of subdirectories or entries skipped due to permission or I/O errors.
    pub unreadable_count: u64,
}

/// Serializable disk capacity and filesystem summary returned by `getDiskSpace`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemDiskSpaceDto {
    /// Available bytes usable by the unprivileged current user.
    pub available_bytes: u64,
    /// Total free bytes on the filesystem (including privileged reserved blocks).
    pub free_bytes: u64,
    /// Filesystem type identifier when resolvable (for example `"ext4"`, `"ntfs"`).
    pub fs_type: Option<String>,
    /// True when the backing mount is read-only.
    pub is_read_only: bool,
    /// Validated path queried for disk space.
    pub path: String,
    /// Total filesystem capacity in bytes.
    pub total_bytes: u64,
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
    /// True when POSIX mode editing (`setExecutable` / `setPermissions`) is supported and permitted.
    pub can_chmod: bool,
    /// True when archive compression (`compressEntries`) is supported and permitted.
    pub can_compress: bool,
    /// True when symbolic link creation (`createSymlink`) is supported and permitted.
    pub can_create_symlink: bool,
    /// True when querying disk space (`getDiskSpace`) is supported and permitted (`system_fs:read`).
    pub can_disk_space: bool,
    /// True when ejecting removable drives (`ejectDevice`) is supported and permitted (`system_devices:manage`).
    pub can_eject: bool,
    /// True when archive extraction (`extractArchive`) is supported and permitted.
    pub can_extract: bool,
    /// True when mounting unmounted volumes (`mountDevice`) is supported and permitted (`system_devices:manage`).
    pub can_mount_device: bool,
    /// True when launching a desktop terminal (`openTerminal`) is supported and permitted.
    pub can_open_terminal: bool,
    /// True when querying and launching OS apps (`listOpenWithApps`/`openWithApp`) is permitted.
    pub can_open_with: bool,
    /// True when reading host directories and metadata (`system_fs:read`) is supported and permitted.
    pub can_read: bool,
    /// True when enumerating storage and removable devices (`listDevices`) is permitted (`system_devices:read`).
    pub can_read_devices: bool,
    /// True when OS recent files (`listRecents`) are supported and permitted.
    pub can_recents: bool,
    /// True when setting default desktop file associations (`setDefaultApp`) is supported and permitted.
    pub can_set_default_app: bool,
    /// True when OS Trash operations (`system_fs:trash`) are supported and permitted.
    pub can_trash: bool,
    /// True when unmounting mounted volumes (`unmountDevice`) is supported and permitted (`system_devices:manage`).
    pub can_unmount: bool,
    /// True when live directory watching (`watchDirectory`) is supported and permitted.
    pub can_watch: bool,
    /// True when watching storage device hotplug changes (`watchDevices`) is permitted (`system_devices:read`).
    pub can_watch_devices: bool,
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

/// Serializable options accepted by `createSymlink`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsCreateSymlinkOptionsDto {
    /// Target kind hint for Windows symlinks: `"auto"` (default), `"file"`, or `"directory"`.
    #[serde(default)]
    pub target_kind: Option<String>,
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
    /// Numeric POSIX permission bits (`mode & 0o7777` on Unix, `None` on Windows).
    pub permissions_mode: Option<u32>,
    /// Human-readable permission string (for example `"rwxr-xr-x"` on Unix, `None` on Windows).
    pub permissions_text: Option<String>,
    /// Entry size in bytes (`0` for directories).
    pub size_bytes: u64,
    /// Link target string when `is_symlink` is true.
    pub symlink_target: Option<String>,
}

/// Serializable options accepted by `extractArchive`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsExtractOptionsDto {
    /// Collision resolution policy: `"fail"` (default), `"rename"`, `"overwrite"`, or `"skip"`.
    #[serde(default)]
    pub conflict_policy: Option<String>,
    /// Optional explicit archive format (`"zip"`, `"tar.gz"`, `"tgz"`, or `"tar"`). Auto-detected when omitted.
    #[serde(default)]
    pub format: Option<String>,
    /// Optional caller-supplied job identifier for cancellation via `cancelJob`.
    #[serde(default)]
    pub job_id: Option<String>,
    /// Subfolder creation policy: `"never"` (default), `"always"`, or `"auto"`.
    #[serde(default)]
    pub subfolder_mode: Option<String>,
}

/// Serializable extraction summary returned by `extractArchive`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsExtractResultDto {
    /// Absolute path of the directory containing the extracted entries.
    pub destination_path: String,
    /// Sorted top-level extracted entries inside `destination_path`, bounded by `MAX_EXTRACT_RESULT_ENTRIES`.
    pub entries: Vec<SystemFsEntryDto>,
    /// Number of directories created or materialized during extraction.
    pub extracted_dirs: usize,
    /// Number of regular files written into `destination_path`.
    pub extracted_files: usize,
    /// Number of entries skipped due to conflict policy or unsupported symlink/hardlink/special types.
    pub skipped_entries: usize,
    /// Total uncompressed regular-file bytes written into `destination_path`.
    pub total_bytes: u64,
    /// True when top-level extracted entries exceeded `MAX_EXTRACT_RESULT_ENTRIES` and were truncated.
    pub truncated: bool,
}

/// Canonical operation kind for tracked desktop System-FS jobs.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SystemFsJobOperation {
    /// Archive creation (`compressEntries`).
    Compress,
    /// File or directory tree copy (`copyEntries`).
    Copy,
    /// Permanent deletion (`deletePermanently`).
    Delete,
    /// Archive extraction (`extractArchive`).
    Extract,
    /// Recursive directory size measurement (`measureDirectorySize`).
    Measure,
    /// File or directory tree move (`moveEntries`).
    Move,
    /// Recursive directory search (`searchDirectory`).
    Search,
    /// File or directory permission update (`setPermissions`).
    SetPermissions,
}

/// Lifecycle phase emitted by desktop System-FS job progress updates.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SystemFsJobPhase {
    /// Job aborted via explicit cancellation, permission revocation, or vault close.
    Cancelled,
    /// Job finished cleanly.
    Completed,
    /// Job aborted due to a validation or filesystem I/O error.
    Failed,
    /// Actively executing filesystem work.
    Running,
    /// Collecting bounded source tree totals before mutating disk.
    Scanning,
}

/// Serializable progress snapshot streamed over `stratomicon://system-fs-job-progress`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsJobProgressDto {
    /// Total payload bytes processed so far (`0` for item-only operations).
    pub bytes_done: u64,
    /// Determinate total payload bytes when known (`None` while scanning or indeterminate).
    pub bytes_total: Option<u64>,
    /// Sanitized active path or archive entry currently being processed (`None` on terminal phases).
    pub current_path: Option<String>,
    /// Sanitized machine-readable error code when `phase` is `Cancelled` or `Failed`.
    pub error_code: Option<String>,
    /// True when neither determinate bytes nor determinate item totals are established yet.
    pub indeterminate: bool,
    /// Number of filesystem entries or scanned search entries processed so far.
    pub items_done: u64,
    /// Determinate total item count when known (`None` while scanning or indeterminate).
    pub items_total: Option<u64>,
    /// Caller-supplied job identifier scoped to `plugin_id`.
    pub job_id: String,
    /// Canonical operation kind (`compress`, `copy`, `delete`, `extract`, `measure`, `move`, `search`, `set_permissions`).
    pub operation: SystemFsJobOperation,
    /// Current lifecycle phase (`scanning`, `running`, `completed`, `cancelled`, `failed`).
    pub phase: SystemFsJobPhase,
    /// Verified owning plugin identifier used by the host App Shell to enforce strict isolation.
    pub plugin_id: String,
}

/// Serializable options accepted by `listDirectory`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsListOptionsDto {
    /// Include dot-prefixed or OS-hidden entries when true.
    #[serde(default)]
    pub include_hidden: bool,
}

/// Serializable options accepted by `measureDirectorySize`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsMeasureOptionsDto {
    /// Optional caller-supplied job identifier for cancellation via `cancelJob`.
    #[serde(default)]
    pub job_id: Option<String>,
}

/// Serializable options accepted by `setPermissions`.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemFsPermissionsOptionsDto {
    /// Optional POSIX mode bits (`0o000..=0o777`) applied to enclosed regular files when `recursive` is true.
    #[serde(default)]
    pub file_mode: Option<u32>,
    /// Optional caller-supplied job identifier for cancelling recursive updates via `cancelJob`.
    #[serde(default)]
    pub job_id: Option<String>,
    /// Optional exact POSIX mode bits (`0o000..=0o777`) applied on Unix (unsupported on Windows).
    #[serde(default)]
    pub mode: Option<u32>,
    /// Optional OS read-only attribute toggle (Windows `FILE_ATTRIBUTE_READONLY`; Linux fallback when `mode` is omitted).
    #[serde(default)]
    pub readonly: Option<bool>,
    /// Apply permission changes recursively across a directory subtree without following symlinks.
    #[serde(default)]
    pub recursive: bool,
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
    /// Available bytes usable by the unprivileged current user when resolvable.
    pub available_bytes: Option<u64>,
    /// Transport bus classification (`"usb"`, `"nvme"`, `"sata"`, `"sd"`, `"network"`, `"virtual"`, `"unknown"`), when known.
    pub bus_type: Option<String>,
    /// True when this place maps to a removable device that can be ejected.
    pub can_eject: bool,
    /// True when this place maps to a mounted non-system volume that can be unmounted.
    pub can_unmount: bool,
    /// Stable host-generated device identifier matching `listDevices()` when backed by a known device.
    pub device_id: Option<String>,
    /// Total free bytes on the backing filesystem when resolvable.
    pub free_bytes: Option<u64>,
    /// Filesystem type string (for example `"ext4"`, `"vfat"`, `"exfat"`, `"ntfs"`) when resolvable.
    pub fs_type: Option<String>,
    /// Shell icon token (`"home"`, `"folder"`, `"documents"`, `"download"`, `"music"`, `"image"`, `"video"`, `"hard-drive"`).
    pub icon: String,
    /// Stable identifier for UI keying and deduplication.
    pub id: String,
    /// True when the backing mount is read-only.
    pub is_read_only: bool,
    /// True when the backing device or media is removable.
    pub is_removable: bool,
    /// Semantic place kind (`"home"`, `"user_dir"`, `"drive"`, or `"mount"`).
    pub kind: String,
    /// Sentence-case display label.
    pub label: String,
    /// Absolute OS directory path.
    pub path: String,
    /// Total capacity in bytes of the backing filesystem when resolvable.
    pub total_bytes: Option<u64>,
    /// Raw filesystem volume label when available.
    pub volume_label: Option<String>,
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
