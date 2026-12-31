// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared path validation, entry metadata normalization, bounded regular-file readers,
//! non-symlink-following deletion, and capability projection primitives for `context.systemFs`.

#[cfg(not(target_os = "android"))]
use std::collections::hash_map::RandomState;
use std::collections::BTreeSet;
#[cfg(not(target_os = "android"))]
use std::ffi::OsStr;
#[cfg(not(target_os = "android"))]
use std::fs::{self, File, Metadata, OpenOptions};
#[cfg(not(target_os = "android"))]
use std::hash::BuildHasher;
#[cfg(not(target_os = "android"))]
use std::io::{Error as IoError, ErrorKind, Read, Result as IoResult};
#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;
#[cfg(all(unix, not(target_os = "android")))]
use std::os::unix::fs::{MetadataExt, PermissionsExt};
#[cfg(windows)]
use std::os::windows::fs::MetadataExt;
#[cfg(windows)]
use std::path::Prefix;
#[cfg(not(target_os = "android"))]
use std::path::{Component, Path, PathBuf};
#[cfg(not(target_os = "android"))]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(not(target_os = "android"))]
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_core::PluginPermission;
#[cfg(not(target_os = "android"))]
use stratomicon_library::{
    is_forbidden_control_or_bidi, mime_type_for_path, split_file_name_stem_extension,
    system_time_to_unix_ms, truncate_utf8,
};

#[cfg(not(target_os = "android"))]
use crate::error::IpcError;
#[cfg(not(target_os = "android"))]
use crate::fs_open_flags::{
    apply_nofollow_directory_open_flags, apply_nofollow_nonblock_open_flags,
    apply_nonblock_open_flags, is_symlink_open_error, is_symlink_or_reparse_point,
};

use super::dto::SystemFsCapabilitiesDto;
#[cfg(not(target_os = "android"))]
use super::dto::SystemFsEntryDto;
#[cfg(not(target_os = "android"))]
use super::jobs::JobProgress;

/// Maximum directory nesting depth permitted for paths inside an extracted archive.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_ARCHIVE_DEPTH: usize = 64;

/// Maximum archive entries packed or extracted in a single archive operation.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_ARCHIVE_ENTRIES: usize = 20_000;

/// Maximum UTF-8 byte length permitted for a single relative entry path inside an archive.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_ARCHIVE_ENTRY_PATH_BYTES: usize = 2_048;

/// Maximum total uncompressed payload bytes extracted by `extractArchive` (512 MiB).
#[cfg(not(target_os = "android"))]
pub(super) const MAX_ARCHIVE_EXTRACT_BYTES: u64 = MAX_ARCHIVE_INPUT_BYTES;

/// Maximum total uncompressed payload bytes packed by `compressEntries` (512 MiB).
#[cfg(not(target_os = "android"))]
pub(super) const MAX_ARCHIVE_INPUT_BYTES: u64 = 512 * 1024 * 1024;

/// Maximum batch source paths accepted in a single move, copy, delete, trash, or archive call.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_BATCH_PATHS: usize = 10_000;

/// Maximum entries returned by `listDirectory` before setting `truncated = true`.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_DIR_ENTRIES: usize = 10_000;

/// Maximum top-level extracted entries serialized in `SystemFsExtractResultDto::entries`.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_EXTRACT_RESULT_ENTRIES: usize = 1_000;

/// Maximum directories visited during a single `measureDirectorySize` traversal.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_MEASURE_DIRS: usize = 50_000;

/// Maximum filesystem entries inspected during a single `measureDirectorySize` traversal.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_MEASURE_ENTRIES: usize = 250_000;

/// Maximum distinct Unix `(dev, ino)` hard-linked file identities tracked during `measureDirectorySize`.
#[cfg(all(unix, not(target_os = "android")))]
pub(super) const MAX_MEASURE_HARDLINK_TRACK: usize = 65_536;

/// Maximum recent file entries returned by `listRecents`.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_RECENTS: usize = 200;

/// Maximum matched entries returned by `searchDirectory`.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_SEARCH_RESULTS: usize = 2_000;

/// Maximum directories visited during a single `searchDirectory` traversal.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_SEARCH_VISITED_DIRS: usize = 20_000;

/// Maximum entries copied or removed in a single recursive tree traversal.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_TREE_OPERATIONS: usize = 100_000;

/// Shared 32 KiB streaming scratch buffer size for cancelable file copies and archive packing.
#[cfg(not(target_os = "android"))]
pub(super) const STREAM_BUFFER_BYTES: usize = 32 * 1024;

/// Windows hidden file attribute mask (`FILE_ATTRIBUTE_HIDDEN`).
#[cfg(windows)]
const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;

/// Maximum immediate children counted per directory during `statPath` metadata enrichment.
#[cfg(not(target_os = "android"))]
const MAX_CHILD_COUNT_SCAN: u64 = 1_000;

/// Exclusive upper bound for numbered copy collision probes (`(copy)`, `(copy 2)`..`(copy 9999)`).
#[cfg(not(target_os = "android"))]
const MAX_COPY_COLLISION_ATTEMPTS: u32 = 10_000;

/// Maximum UTF-8 byte length permitted for a single filename or folder segment.
#[cfg(not(target_os = "android"))]
const MAX_FILENAME_BYTES: usize = 255;

/// Maximum UTF-8 byte length permitted for an absolute OS filesystem path argument.
#[cfg(not(target_os = "android"))]
const MAX_SYSTEM_PATH_BYTES: usize = 4_096;

/// Normalized entry scheduled to be written into a `.zip` or `.tar.gz` archive.
#[cfg(not(target_os = "android"))]
pub(super) struct CollectedArchiveEntry {
    /// Forward-slash relative path inside the archive (directories end with `/`).
    pub(super) archive_name: String,
    /// Kind and payload metadata for this entry without dereferencing symlinks.
    pub(super) kind: CollectedEntryKind,
}

/// Kind of normalized entry collected for archival without dereferencing symlinks.
#[cfg(not(target_os = "android"))]
pub(super) enum CollectedEntryKind {
    /// Empty or parent directory entry (`archive_name` ends with `/`).
    Directory,
    /// Regular file entry backed by an on-disk path.
    File {
        /// Recorded regular file byte length.
        size_bytes: u64,
        /// Verified absolute path on disk.
        source_path: PathBuf,
    },
    /// Symbolic link storing its raw target text without following the link.
    Symlink {
        /// Raw symlink target string returned by `fs::read_link`.
        target_text: String,
    },
}

/// Collision resolution strategy for batch file move and copy operations.
#[cfg(not(target_os = "android"))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ConflictPolicy {
    /// Fail the colliding item with `"system_fs_conflict"`.
    Fail,
    /// Overwrite an existing file target (existing directories still fail safely).
    Overwrite,
    /// Allocate a non-colliding sibling name such as `name (copy).ext`.
    Rename,
    /// Skip the colliding item and record `"skipped"` in the batch outcome.
    Skip,
}

#[cfg(not(target_os = "android"))]
impl ConflictPolicy {
    /// Parses an optional wire conflict-policy token (`"fail"`, `"rename"`, `"overwrite"`, `"skip"`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::SystemFsInvalidPath`] when an unrecognized token is supplied.
    pub(super) fn parse(raw: Option<&str>) -> Result<Self, IpcError> {
        let Some(token) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
            return Ok(Self::Fail);
        };
        match token {
            "fail" => Ok(Self::Fail),
            "overwrite" => Ok(Self::Overwrite),
            "rename" => Ok(Self::Rename),
            "skip" => Ok(Self::Skip),
            _ => Err(IpcError::SystemFsInvalidPath),
        }
    }
}

/// Platform-specific identity token for a verified real directory (`(dev, ino)` on Unix).
#[cfg(not(target_os = "android"))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct DirectoryIdentity {
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}

#[cfg(all(unix, not(target_os = "android")))]
impl DirectoryIdentity {
    /// Returns true when `metadata` matches this captured directory identity.
    #[must_use]
    pub(super) fn matches_metadata(self, metadata: &Metadata) -> bool {
        metadata.dev() == self.device && metadata.ino() == self.inode
    }
}

/// Extension trait mapping `std::io::Result<T>` into sanitized desktop System-FS [`IpcError`] values.
#[cfg(not(target_os = "android"))]
pub(super) trait MapSystemFsIo<T> {
    /// Maps an I/O error into [`IpcError::SystemFsNotFound`], [`IpcError::SystemFsConflict`], or [`IpcError::SystemFsOperationFailed`].
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when the underlying I/O call returned `Err`.
    fn map_sysfs_io(self) -> Result<T, IpcError>;
}

#[cfg(not(target_os = "android"))]
impl<T> MapSystemFsIo<T> for IoResult<T> {
    fn map_sysfs_io(self) -> Result<T, IpcError> {
        self.map_err(|error| map_io_error(&error))
    }
}

/// Open handle to a verified non-symlink directory pinning its identity during child traversal.
#[cfg(not(target_os = "android"))]
pub(crate) struct VerifiedDirectory {
    #[cfg(any(unix, windows))]
    handle: File,
    identity: DirectoryIdentity,
    path: PathBuf,
    #[cfg(target_os = "linux")]
    proc_directory_path: Option<PathBuf>,
}

#[cfg(not(target_os = "android"))]
impl VerifiedDirectory {
    /// Returns the safest child path for immediate I/O while this verified handle remains open.
    #[must_use]
    pub(super) fn child_io_path(&self, file_name: &OsStr) -> PathBuf {
        #[cfg(target_os = "linux")]
        if let Some(proc_directory) = self.proc_directory_path.as_deref() {
            return proc_directory.join(file_name);
        }
        self.path.join(file_name)
    }

    /// Returns the logical filesystem path for a direct child entry of this directory.
    #[must_use]
    pub(super) fn child_logical_path(&self, file_name: &OsStr) -> PathBuf {
        self.path.join(file_name)
    }

    /// Returns the verified directory identity captured when this handle was opened.
    #[must_use]
    pub(super) const fn identity(&self) -> DirectoryIdentity {
        self.identity
    }

    /// Reads metadata directly from the pinned open directory handle (`fstat`) without re-resolving the path.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when reading handle metadata fails.
    #[cfg(unix)]
    pub(super) fn metadata(&self) -> Result<Metadata, IpcError> {
        self.handle.metadata().map_sysfs_io()
    }

    /// Returns the logical filesystem path of this verified directory.
    #[must_use]
    pub(super) fn path(&self) -> &Path {
        &self.path
    }

    /// Enumerates immediate entries of this verified directory via its pinned handle when supported.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when directory enumeration fails.
    pub(super) fn read_dir(&self) -> Result<fs::ReadDir, IpcError> {
        #[cfg(target_os = "linux")]
        if let Some(proc_directory) = self.proc_directory_path.as_deref() {
            return fs::read_dir(proc_directory).map_sysfs_io();
        }
        fs::read_dir(&self.path).map_sysfs_io()
    }

    /// Updates permissions on this verified open directory handle via `fchmod` without following symlinks.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError`] when updating directory permissions fails.
    #[cfg(unix)]
    pub(super) fn set_permissions(&self, permissions: fs::Permissions) -> Result<(), IpcError> {
        self.handle.set_permissions(permissions).map_sysfs_io()
    }

    /// Re-verifies that the directory path still points to this exact non-symlink directory.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::SystemFsInvalidPath`] if the path was swapped to a symlink or another entry.
    pub(crate) fn verify_path_unchanged(&self) -> Result<(), IpcError> {
        #[cfg(any(unix, windows))]
        {
            let handle_metadata = self.handle.metadata().map_sysfs_io()?;
            if is_symlink_or_reparse_point(&handle_metadata) || !handle_metadata.is_dir() {
                return Err(IpcError::SystemFsInvalidPath);
            }
        }
        verify_directory_identity(&self.path, self.identity)
    }
}

/// Computes capability flags reflecting both the active OS platform and approved plugin permissions.
#[must_use]
pub fn build_capabilities(approved: &BTreeSet<PluginPermission>) -> SystemFsCapabilitiesDto {
    let is_linux = cfg!(target_os = "linux");
    let is_windows = cfg!(target_os = "windows");
    let is_desktop = is_linux || is_windows;
    let can_read = is_desktop && approved.contains(&PluginPermission::SystemFsRead);
    let can_write = is_desktop && approved.contains(&PluginPermission::SystemFsWrite);
    let can_trash = is_desktop && approved.contains(&PluginPermission::SystemFsTrash);
    let can_launch = is_desktop && approved.contains(&PluginPermission::OsLaunch);
    let can_read_devices = is_desktop && approved.contains(&PluginPermission::SystemDevicesRead);
    let can_manage_devices =
        is_desktop && approved.contains(&PluginPermission::SystemDevicesManage);

    let platform = if is_windows {
        "windows"
    } else if is_linux {
        "linux"
    } else {
        "android"
    };
    let path_separator = if is_windows { "\\" } else { "/" };

    SystemFsCapabilitiesDto {
        can_chmod: is_linux && can_write,
        can_compress: can_write,
        can_create_symlink: can_write,
        can_disk_space: can_read,
        can_eject: can_manage_devices,
        can_extract: can_write,
        can_mount_device: is_linux && can_manage_devices,
        can_open_terminal: can_launch,
        can_open_with: can_launch,
        can_read,
        can_read_devices,
        can_recents: can_read,
        can_set_default_app: is_linux && can_launch,
        can_trash,
        can_unmount: can_manage_devices,
        can_watch: can_read,
        can_watch_devices: can_read_devices,
        can_write,
        path_separator: path_separator.to_owned(),
        platform: platform.to_owned(),
    }
}

/// Builds a normalized [`SystemFsEntryDto`] from `fs::symlink_metadata` without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsNotFound`] or [`IpcError::SystemFsOperationFailed`] when `lstat` fails.
#[cfg(not(target_os = "android"))]
pub(super) fn build_system_fs_entry(
    path: &Path,
    count_children: bool,
) -> Result<SystemFsEntryDto, IpcError> {
    let metadata = fs::symlink_metadata(path).map_sysfs_io()?;
    let file_type = metadata.file_type();
    let is_symlink = file_type.is_symlink();
    let is_dir = !is_symlink && file_type.is_dir();
    let name = extract_entry_name(path);
    let extension = if is_dir {
        String::new()
    } else {
        extract_lowercase_extension(&name)
    };
    let symlink_target = if is_symlink {
        fs::read_link(path)
            .ok()
            .map(|target| target.to_string_lossy().into_owned())
    } else {
        None
    };
    let child_count = if is_dir && count_children {
        count_directory_children_bounded(path)
    } else {
        None
    };
    let mime_type = if is_dir || is_symlink {
        String::new()
    } else {
        mime_type_for_path(&name).to_owned()
    };

    #[cfg(unix)]
    let permissions_mode = Some(metadata.permissions().mode() & 0o7777);
    #[cfg(not(unix))]
    let permissions_mode = None;

    #[cfg(unix)]
    let permissions_text = Some(format_unix_permissions_text(&metadata));
    #[cfg(not(unix))]
    let permissions_text = None;

    Ok(SystemFsEntryDto {
        child_count,
        created_at_ms: metadata.created().ok().and_then(system_time_to_unix_ms),
        extension,
        is_dir,
        is_executable: is_entry_executable(&metadata, is_dir || is_symlink),
        is_hidden: is_entry_hidden(&name, &metadata),
        is_readonly: metadata.permissions().readonly(),
        is_symlink,
        mime_type,
        modified_at_ms: metadata.modified().ok().and_then(system_time_to_unix_ms),
        name,
        path: path.to_string_lossy().into_owned(),
        permissions_mode,
        permissions_text,
        size_bytes: if is_dir { 0 } else { metadata.len() },
        symlink_target,
    })
}

/// Allocates a non-colliding sibling copy name (`name (copy).ext`, `name (copy 2).ext`, ...) inside `target_dir`.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsConflict`] when all bounded copy-suffix candidates already exist.
#[cfg(not(target_os = "android"))]
pub(super) fn build_unique_collision_path(
    target_dir: &Path,
    file_name: &str,
) -> Result<PathBuf, IpcError> {
    let (stem, extension_with_dot) = split_file_name_stem_extension(file_name);
    let first_name = format_bounded_collision_name(stem, " (copy)", extension_with_dot);
    if first_name.len() <= MAX_FILENAME_BYTES {
        let first_candidate = target_dir.join(first_name);
        if !path_exists_no_follow(&first_candidate) {
            return Ok(first_candidate);
        }
    }
    for index in 2_u32..MAX_COPY_COLLISION_ATTEMPTS {
        let suffix = format!(" (copy {index})");
        let candidate_name = format_bounded_collision_name(stem, &suffix, extension_with_dot);
        if candidate_name.len() <= MAX_FILENAME_BYTES {
            let candidate = target_dir.join(candidate_name);
            if !path_exists_no_follow(&candidate) {
                return Ok(candidate);
            }
        }
    }
    Err(IpcError::SystemFsConflict)
}

/// Returns [`IpcError::SystemFsJobCancelled`] when `cancel_flag` has been raised.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsJobCancelled`] if cancelled.
#[cfg(not(target_os = "android"))]
pub(super) fn check_not_cancelled(cancel_flag: &AtomicBool) -> Result<(), IpcError> {
    if cancel_flag.load(Ordering::SeqCst) {
        Err(IpcError::SystemFsJobCancelled)
    } else {
        Ok(())
    }
}

/// Mixes OS-seeded `RandomState` entropy with process ID, timestamp, and `sequence` to generate
/// an unpredictable 64-bit token for sibling temporary filenames.
#[cfg(not(target_os = "android"))]
#[must_use]
pub(super) fn generate_temp_entropy_token(sequence: u64) -> u64 {
    let process_id = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0_u128, |duration| duration.as_nanos());
    RandomState::new().hash_one((process_id, sequence, nanos))
}

/// Returns true when `path` represents a filesystem root (for example `/` or `C:\`).
#[cfg(not(target_os = "android"))]
#[must_use]
pub(super) fn is_filesystem_root(path: &Path) -> bool {
    path.parent().is_none()
}

/// Returns true when a raw Windows path targets an NT device, named-pipe, or non-disk verbatim
/// namespace (for example `\\.\pipe\...`, `\\?\pipe\...`, `\\?\GLOBALROOT\...`, `//?/pipe/...`,
/// `\\?\UNC\?\...`, or forward-slash verbatim paths).
#[cfg(not(target_os = "android"))]
#[must_use]
pub(super) fn is_forbidden_windows_namespace_path(raw: &str) -> bool {
    let starts_with_two_separators = matches!(raw.as_bytes(), [b'/' | b'\\', b'/' | b'\\', ..]);
    if !starts_with_two_separators {
        return false;
    }
    let Some(after_prefix) = raw.get(2..) else {
        return true;
    };
    let first_segment = after_prefix.split(['/', '\\']).next().unwrap_or("");
    if first_segment.is_empty() || first_segment == "." {
        return true;
    }
    if first_segment != "?" {
        return false;
    }
    let Some(verbatim_tail) = raw.strip_prefix(r"\\?\") else {
        return true;
    };
    if verbatim_tail.contains('/') {
        return true;
    }
    if matches!(
        verbatim_tail.as_bytes(),
        [drive, b':', b'\\', ..] if drive.is_ascii_alphabetic()
    ) {
        return false;
    }
    if let Some(unc_tail) = verbatim_tail.strip_prefix(r"UNC\") {
        let mut parts = unc_tail.split('\\');
        let server = parts.next().unwrap_or("");
        let share = parts.next().unwrap_or("");
        return server.is_empty()
            || server == "."
            || server == "?"
            || share.is_empty()
            || share == "."
            || share == "?";
    }
    true
}

/// Returns true when a single filename segment is forbidden or reserved on Windows filesystems.
#[cfg(not(target_os = "android"))]
#[must_use]
pub(super) fn is_forbidden_windows_segment(raw: &str) -> bool {
    if raw.ends_with('.') || raw.ends_with(' ') {
        return true;
    }
    if raw
        .bytes()
        .any(|byte| matches!(byte, b'<' | b'>' | b':' | b'"' | b'|' | b'?' | b'*'))
    {
        return true;
    }
    let base = raw.split('.').next().unwrap_or(raw).trim_end();
    base.eq_ignore_ascii_case("CON")
        || base.eq_ignore_ascii_case("PRN")
        || base.eq_ignore_ascii_case("AUX")
        || base.eq_ignore_ascii_case("NUL")
        || base.eq_ignore_ascii_case("CONIN$")
        || base.eq_ignore_ascii_case("CONOUT$")
        || base.get(..3).is_some_and(|prefix| {
            (prefix.eq_ignore_ascii_case("COM") || prefix.eq_ignore_ascii_case("LPT"))
                && matches!(
                    base.get(3..).unwrap_or_default(),
                    "1" | "2"
                        | "3"
                        | "4"
                        | "5"
                        | "6"
                        | "7"
                        | "8"
                        | "9"
                        | "\u{00B9}"
                        | "\u{00B2}"
                        | "\u{00B3}"
                )
        })
}

/// Returns true when a raw OS filename begins with `.` without allocating UTF-8 strings.
#[cfg(not(target_os = "android"))]
#[must_use]
pub(super) fn is_hidden_entry_name(file_name: &OsStr) -> bool {
    file_name.as_encoded_bytes().starts_with(b".")
}

/// Maps a standard I/O error reference into a sanitized [`IpcError`] variant.
#[cfg(not(target_os = "android"))]
#[must_use]
pub(super) fn map_io_error(error: &IoError) -> IpcError {
    match error.kind() {
        ErrorKind::NotFound => IpcError::SystemFsNotFound,
        ErrorKind::AlreadyExists => IpcError::SystemFsConflict,
        _ => IpcError::SystemFsOperationFailed,
    }
}

/// Opens a verified real, non-symlink directory without following symlinks or reparse points.
///
/// # Errors
///
/// Returns [`IpcError`] when `directory_path` is missing, a symlink/reparse point, not a
/// directory, swapped mid-open, or unreadable.
#[cfg(not(target_os = "android"))]
pub(super) fn open_verified_directory(
    directory_path: &Path,
) -> Result<VerifiedDirectory, IpcError> {
    let link_metadata = fs::symlink_metadata(directory_path).map_sysfs_io()?;
    if is_symlink_or_reparse_point(&link_metadata) || !link_metadata.is_dir() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let mut open_options = OpenOptions::new();
    open_options.read(true);
    apply_nofollow_directory_open_flags(&mut open_options);

    let handle = match open_options.open(directory_path) {
        Ok(file) => file,
        Err(error) if is_symlink_open_error(&error) || error.kind() == ErrorKind::NotADirectory => {
            return Err(IpcError::SystemFsInvalidPath);
        }
        Err(error) => return Err(map_io_error(&error)),
    };
    let opened_metadata = handle.metadata().map_sysfs_io()?;
    if is_symlink_or_reparse_point(&opened_metadata) || !opened_metadata.is_dir() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    #[cfg(unix)]
    if link_metadata.dev() != opened_metadata.dev() || link_metadata.ino() != opened_metadata.ino()
    {
        return Err(IpcError::SystemFsInvalidPath);
    }

    #[cfg(unix)]
    let identity = DirectoryIdentity {
        device: opened_metadata.dev(),
        inode: opened_metadata.ino(),
    };
    #[cfg(not(unix))]
    let identity = DirectoryIdentity {};

    #[cfg(target_os = "linux")]
    let proc_directory_path = resolve_verified_proc_directory_path(&handle, identity);

    Ok(VerifiedDirectory {
        #[cfg(any(unix, windows))]
        handle,
        identity,
        path: directory_path.to_path_buf(),
        #[cfg(target_os = "linux")]
        proc_directory_path,
    })
}

/// Opens a verified regular, non-symlink source file for bounded streaming reads without
/// following symlinks or blocking on special files.
///
/// # Errors
///
/// Returns [`IpcError`] when the path is missing, a symlink, not a regular file, swapped mid-open,
/// or unreadable.
#[cfg(not(target_os = "android"))]
pub(super) fn open_verified_regular_file(source_path: &Path) -> Result<File, IpcError> {
    let link_metadata = fs::symlink_metadata(source_path).map_sysfs_io()?;
    if is_symlink_or_reparse_point(&link_metadata) || !link_metadata.is_file() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let mut open_options = OpenOptions::new();
    open_options.read(true);
    apply_nofollow_nonblock_open_flags(&mut open_options);

    let input = match open_options.open(source_path) {
        Ok(file) => file,
        Err(error) if is_symlink_open_error(&error) => return Err(IpcError::SystemFsInvalidPath),
        Err(error) => return Err(map_io_error(&error)),
    };
    let opened_metadata = input.metadata().map_sysfs_io()?;
    if is_symlink_or_reparse_point(&opened_metadata) || !opened_metadata.is_file() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    #[cfg(unix)]
    if link_metadata.dev() != opened_metadata.dev() || link_metadata.ino() != opened_metadata.ino()
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok(input)
}

/// Returns true when `path` exists on disk (including broken symlinks) without following symlinks.
#[cfg(not(target_os = "android"))]
#[must_use]
pub(super) fn path_exists_no_follow(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// Returns true when `left` and `right` identify the same directory entry, resolving symlinks
/// in parent directories without dereferencing the leaf entry itself.
#[cfg(not(target_os = "android"))]
#[must_use]
pub(super) fn paths_refer_to_same_entry(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    let (Some(left_parent), Some(left_name)) = (left.parent(), left.file_name()) else {
        return false;
    };
    let (Some(right_parent), Some(right_name)) = (right.parent(), right.file_name()) else {
        return false;
    };
    let Ok(canonical_left_parent) = fs::canonicalize(left_parent) else {
        return false;
    };
    let Ok(canonical_right_parent) = fs::canonicalize(right_parent) else {
        return false;
    };
    canonical_left_parent == canonical_right_parent && file_names_equal(left_name, right_name)
}

/// Scans a single filesystem entry or directory subtree without following symlinks, counting
/// items and regular-file bytes up to `remaining_budget` entries for determinate job progress.
///
/// Missing or unreadable nodes count as `(1, 0)` so real execution preserves exact error outcomes;
/// exceeding `remaining_budget` returns `Ok(None)` so callers degrade cleanly to indeterminate.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsJobCancelled`] immediately if `cancel_flag` is raised.
#[cfg(not(target_os = "android"))]
pub(super) fn prescan_tree_entry(
    root: &Path,
    remaining_budget: usize,
    cancel_flag: &AtomicBool,
    discovered_items: &mut u64,
    discovered_bytes: &mut u64,
    progress: &mut JobProgress,
) -> Result<Option<(u64, u64)>, IpcError> {
    if remaining_budget == 0 {
        return Ok(None);
    }
    check_not_cancelled(cancel_flag)?;
    let Ok(root_metadata) = fs::symlink_metadata(root) else {
        *discovered_items = discovered_items.saturating_add(1);
        progress.record_scan_discovery(*discovered_items, *discovered_bytes, Some(root));
        return Ok(Some((1, 0)));
    };
    if is_symlink_or_reparse_point(&root_metadata) || !root_metadata.is_dir() {
        let size = if root_metadata.file_type().is_file() {
            root_metadata.len()
        } else {
            0
        };
        *discovered_items = discovered_items.saturating_add(1);
        *discovered_bytes = discovered_bytes.saturating_add(size);
        progress.record_scan_discovery(*discovered_items, *discovered_bytes, Some(root));
        return Ok(Some((1, size)));
    }

    let mut stack = vec![root.to_path_buf()];
    let mut entry_items = 0_u64;
    let mut entry_bytes = 0_u64;
    let mut visited = 0_usize;

    while let Some(current_directory) = stack.pop() {
        check_not_cancelled(cancel_flag)?;
        visited = visited.saturating_add(1);
        if visited > remaining_budget {
            return Ok(None);
        }
        entry_items = entry_items.saturating_add(1);
        *discovered_items = discovered_items.saturating_add(1);
        progress.record_scan_discovery(
            *discovered_items,
            *discovered_bytes,
            Some(&current_directory),
        );

        let Ok(verified_dir) = open_verified_directory(&current_directory) else {
            continue;
        };
        let Ok(entries) = verified_dir.read_dir() else {
            continue;
        };
        for item_result in entries {
            check_not_cancelled(cancel_flag)?;
            if verified_dir.verify_path_unchanged().is_err() {
                break;
            }
            let Ok(item) = item_result else {
                continue;
            };
            let file_name = item.file_name();
            let child_io_path = verified_dir.child_io_path(&file_name);
            let Ok(child_metadata) = fs::symlink_metadata(&child_io_path) else {
                continue;
            };
            if is_symlink_or_reparse_point(&child_metadata) || !child_metadata.is_dir() {
                visited = visited.saturating_add(1);
                if visited > remaining_budget {
                    return Ok(None);
                }
                let size = if child_metadata.file_type().is_file() {
                    child_metadata.len()
                } else {
                    0
                };
                entry_items = entry_items.saturating_add(1);
                entry_bytes = entry_bytes.saturating_add(size);
                *discovered_items = discovered_items.saturating_add(1);
                *discovered_bytes = discovered_bytes.saturating_add(size);
                progress.record_scan_discovery_with_path(
                    *discovered_items,
                    *discovered_bytes,
                    || verified_dir.child_logical_path(&file_name),
                );
            } else {
                if visited.saturating_add(stack.len()) >= remaining_budget {
                    return Ok(None);
                }
                stack.push(verified_dir.child_logical_path(&file_name));
            }
        }
    }

    Ok(Some((entry_items, entry_bytes)))
}

/// Publishes `source_path` to `destination_path` without overwriting an existing destination.
///
/// On Unix regular non-symlink files, uses atomic `fs::hard_link` plus `fs::remove_file` so a
/// concurrently created destination fails with [`IpcError::SystemFsConflict`] instead of being
/// silently clobbered, falling back to verified non-overwrite `fs::rename` on `EXDEV`/`Unsupported`
/// or for directories, symlinks, and non-Unix targets.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsConflict`] when `destination_path` already exists, or another
/// mapped [`IpcError`] on I/O failure.
#[cfg(not(target_os = "android"))]
pub(super) fn publish_file_no_overwrite(
    source_path: &Path,
    destination_path: &Path,
) -> Result<(), IpcError> {
    #[cfg(unix)]
    {
        let source_metadata = fs::symlink_metadata(source_path).map_sysfs_io()?;
        if !is_symlink_or_reparse_point(&source_metadata) && source_metadata.is_file() {
            match fs::hard_link(source_path, destination_path) {
                Ok(()) => {
                    if let Err(remove_error) = fs::remove_file(source_path) {
                        if remove_error.kind() != ErrorKind::NotFound {
                            let _ = fs::remove_file(destination_path);
                            return Err(map_io_error(&remove_error));
                        }
                    }
                    return Ok(());
                }
                Err(io_error) if io_error.kind() == ErrorKind::AlreadyExists => {
                    return Err(IpcError::SystemFsConflict);
                }
                Err(io_error)
                    if matches!(
                        io_error.kind(),
                        ErrorKind::CrossesDevices
                            | ErrorKind::Unsupported
                            | ErrorKind::PermissionDenied
                    ) || io_error.raw_os_error() == Some(18) => {}
                Err(io_error) => return Err(map_io_error(&io_error)),
            }
        }
    }
    if path_exists_no_follow(destination_path) {
        return Err(IpcError::SystemFsConflict);
    }
    fs::rename(source_path, destination_path).map_sysfs_io()
}

/// Reads a regular file into memory strictly bounded by `max_bytes`, following symlinks so
/// symlinked Linux XDG metadata files (`.desktop`, `mimeapps.list`, `user-dirs.dirs`,
/// `recently-used.xbel`) work on NixOS, Flatpak, and dotfile setups.
#[cfg(not(target_os = "android"))]
pub(super) fn read_bounded_follow_symlinks(path: &Path, max_bytes: usize) -> Option<Vec<u8>> {
    let metadata = fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let max_bytes_u64 = u64::try_from(max_bytes).ok()?;
    if metadata.len() > max_bytes_u64 {
        return None;
    }
    let mut open_options = OpenOptions::new();
    open_options.read(true);
    apply_nonblock_open_flags(&mut open_options);
    let file = open_options.open(path).ok()?;
    let opened_metadata = file.metadata().ok()?;
    if !opened_metadata.is_file() || opened_metadata.len() > max_bytes_u64 {
        return None;
    }
    let initial_capacity = usize::try_from(opened_metadata.len())
        .unwrap_or(max_bytes)
        .min(max_bytes);
    let mut bytes = Vec::with_capacity(initial_capacity);
    file.take(max_bytes_u64.saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > max_bytes {
        return None;
    }
    Some(bytes)
}

/// Validates that `raw_directory` is a safe absolute path referring to an existing directory.
///
/// # Errors
///
/// Returns [`IpcError`] when `raw_directory` fails validation, does not exist, or is not a directory.
#[cfg(not(target_os = "android"))]
pub(super) fn validate_existing_target_dir(raw_directory: &str) -> Result<PathBuf, IpcError> {
    let path = validate_system_path(raw_directory)?;
    let metadata = fs::metadata(&path).map_sysfs_io()?;
    if !metadata.is_dir() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok(path)
}

/// Validates a non-empty single file or folder name rejecting separators, traversal, and control chars.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] when `raw` fails safety checks.
#[cfg(not(target_os = "android"))]
pub(super) fn validate_single_segment(raw: &str) -> Result<&str, IpcError> {
    if raw.is_empty()
        || raw.len() > MAX_FILENAME_BYTES
        || raw == "."
        || raw == ".."
        || raw.contains('\0')
        || raw.contains('/')
        || raw.contains('\\')
        || raw.chars().any(is_forbidden_control_or_bidi)
        || (cfg!(windows) && is_forbidden_windows_segment(raw))
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok(raw)
}

/// Validates a symbolic link target string, permitting validated absolute paths or safe relative
/// targets while rejecting NUL/control/BiDi characters, oversized strings, and forbidden Windows
/// device/pipe or drive-relative prefixes.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] when `raw` fails safety checks.
#[cfg(not(target_os = "android"))]
pub(super) fn validate_symlink_target(raw: &str) -> Result<PathBuf, IpcError> {
    if raw.is_empty()
        || raw.len() > MAX_SYSTEM_PATH_BYTES
        || raw.contains('\0')
        || raw.chars().any(is_forbidden_control_or_bidi)
        || (cfg!(windows) && is_forbidden_windows_namespace_path(raw))
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let path = Path::new(raw);
    if path.is_absolute() {
        return validate_system_path(raw);
    }
    if path
        .components()
        .any(|component| matches!(component, Component::Prefix(_) | Component::RootDir))
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok(path.to_path_buf())
}

/// Validates and normalizes an absolute OS filesystem path rejecting NUL bytes, BiDi/control chars,
/// `.`/`..` segments, Windows NT device/pipe namespaces, and trailing non-root separators.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] when `raw` is empty, relative, oversized, or unsafe.
#[cfg(not(target_os = "android"))]
pub(super) fn validate_system_path(raw: &str) -> Result<PathBuf, IpcError> {
    if raw.is_empty()
        || raw.len() > MAX_SYSTEM_PATH_BYTES
        || raw.contains('\0')
        || raw.chars().any(is_forbidden_control_or_bidi)
        || has_forbidden_raw_dot_segment(raw)
        || (cfg!(windows) && is_forbidden_windows_namespace_path(raw))
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir | Component::CurDir => return Err(IpcError::SystemFsInvalidPath),
            Component::Normal(segment) if segment == "." || segment == ".." => {
                return Err(IpcError::SystemFsInvalidPath);
            }
            #[cfg(windows)]
            Component::Prefix(prefix) if is_forbidden_windows_prefix(prefix.kind()) => {
                return Err(IpcError::SystemFsInvalidPath);
            }
            valid => normalized.push(valid),
        }
    }
    Ok(normalized)
}

/// Verifies that `path` still refers to a non-symlink directory matching `expected` identity.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsInvalidPath`] when `path` was replaced by a symlink, non-directory,
/// or different directory inode.
#[cfg(not(target_os = "android"))]
pub(super) fn verify_directory_identity(
    path: &Path,
    expected: DirectoryIdentity,
) -> Result<(), IpcError> {
    let link_metadata = fs::symlink_metadata(path).map_sysfs_io()?;
    if is_symlink_or_reparse_point(&link_metadata) || !link_metadata.is_dir() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    #[cfg(unix)]
    if link_metadata.dev() != expected.device || link_metadata.ino() != expected.inode {
        return Err(IpcError::SystemFsInvalidPath);
    }
    #[cfg(not(unix))]
    let _ = expected;
    Ok(())
}

/// Counts immediate children of `directory`, bounded by [`MAX_CHILD_COUNT_SCAN`].
#[cfg(not(target_os = "android"))]
fn count_directory_children_bounded(directory: &Path) -> Option<u64> {
    let entries = fs::read_dir(directory).ok()?;
    let mut count = 0_u64;
    for entry_result in entries {
        if entry_result.is_ok() {
            count = count.saturating_add(1);
            if count >= MAX_CHILD_COUNT_SCAN {
                break;
            }
        }
    }
    Some(count)
}

/// Extracts the display name of an entry path, falling back to the full path string for roots.
#[cfg(not(target_os = "android"))]
fn extract_entry_name(path: &Path) -> String {
    path.file_name().map_or_else(
        || path.to_string_lossy().into_owned(),
        |segment| segment.to_string_lossy().into_owned(),
    )
}

/// Extracts a lowercase file extension without leading dot (empty string for dotfiles or no dot).
#[cfg(not(target_os = "android"))]
fn extract_lowercase_extension(file_name: &str) -> String {
    let (_, extension_with_dot) = split_file_name_stem_extension(file_name);
    extension_with_dot
        .trim_start_matches('.')
        .to_ascii_lowercase()
}

/// Compares two directory entry filenames using platform case sensitivity (case-folded on Windows).
#[cfg(windows)]
fn file_names_equal(left: &OsStr, right: &OsStr) -> bool {
    left.to_string_lossy().to_lowercase() == right.to_string_lossy().to_lowercase()
}

/// Compares two directory entry filenames strictly byte-for-byte on case-sensitive platforms.
#[cfg(all(not(windows), not(target_os = "android")))]
fn file_names_equal(left: &OsStr, right: &OsStr) -> bool {
    left == right
}

/// Builds a copy-collision filename bounded to [`MAX_FILENAME_BYTES`] along valid UTF-8 boundaries.
#[cfg(not(target_os = "android"))]
fn format_bounded_collision_name(stem: &str, suffix: &str, extension_with_dot: &str) -> String {
    let max_extension_bytes = MAX_FILENAME_BYTES.saturating_sub(suffix.len());
    let bounded_extension = if extension_with_dot.len() > max_extension_bytes {
        let truncated =
            truncate_utf8(extension_with_dot, max_extension_bytes).trim_end_matches(['.', ' ']);
        if truncated == "." {
            ""
        } else {
            truncated
        }
    } else {
        extension_with_dot
    };
    let stem_budget = MAX_FILENAME_BYTES.saturating_sub(suffix.len() + bounded_extension.len());
    let bounded_stem = if stem.len() > stem_budget {
        truncate_utf8(stem, stem_budget).trim_end_matches(['.', ' '])
    } else {
        stem
    };
    let effective_suffix = if bounded_stem.is_empty() {
        suffix.trim_start()
    } else {
        suffix
    };
    let mut candidate = String::with_capacity(
        bounded_stem.len() + effective_suffix.len() + bounded_extension.len(),
    );
    candidate.push_str(bounded_stem);
    candidate.push_str(effective_suffix);
    candidate.push_str(bounded_extension);
    candidate
}

/// Formats Unix rwx permission triplets (`rwxr-xr-x`).
#[cfg(all(unix, not(target_os = "android")))]
fn format_unix_permissions_text(metadata: &Metadata) -> String {
    let mode = metadata.permissions().mode();
    let bits = [
        (0o400, 'r'),
        (0o200, 'w'),
        (0o100, 'x'),
        (0o040, 'r'),
        (0o020, 'w'),
        (0o010, 'x'),
        (0o004, 'r'),
        (0o002, 'w'),
        (0o001, 'x'),
    ];
    let mut text = String::with_capacity(9);
    for (mask, glyph) in bits {
        text.push(if (mode & mask) != 0 { glyph } else { '-' });
    }
    text
}

/// Returns true when `raw` contains any literal `.` or `..` path segment.
#[cfg(not(target_os = "android"))]
fn has_forbidden_raw_dot_segment(raw: &str) -> bool {
    if cfg!(windows) {
        raw.split(['/', '\\'])
            .any(|segment| segment == "." || segment == "..")
    } else {
        raw.split('/')
            .any(|segment| segment == "." || segment == "..")
    }
}

/// Returns true when a regular file has any POSIX execute bit set.
#[cfg(all(unix, not(target_os = "android")))]
fn is_entry_executable(metadata: &Metadata, is_dir_or_symlink: bool) -> bool {
    !is_dir_or_symlink && (metadata.permissions().mode() & 0o111) != 0
}

/// Returns false for POSIX executable bit checks on non-Unix targets.
#[cfg(all(not(unix), not(target_os = "android")))]
const fn is_entry_executable(_metadata: &Metadata, _is_dir_or_symlink: bool) -> bool {
    false
}

/// Returns true when an entry is hidden according to platform conventions.
#[cfg(windows)]
fn is_entry_hidden(name: &str, metadata: &Metadata) -> bool {
    name.starts_with('.') || (metadata.file_attributes() & FILE_ATTRIBUTE_HIDDEN) != 0
}

/// Returns true when an entry name starts with a dot on Unix platforms.
#[cfg(all(not(windows), not(target_os = "android")))]
fn is_entry_hidden(name: &str, _metadata: &Metadata) -> bool {
    name.starts_with('.')
}

/// Returns true when a parsed Windows path prefix targets a device or non-disk verbatim namespace.
#[cfg(windows)]
fn is_forbidden_windows_prefix(kind: Prefix<'_>) -> bool {
    match kind {
        Prefix::DeviceNS(_) | Prefix::Verbatim(_) => true,
        Prefix::UNC(server, _) | Prefix::VerbatimUNC(server, _) => {
            server.is_empty() || server == "?" || server == "."
        }
        Prefix::Disk(_) | Prefix::VerbatimDisk(_) => false,
    }
}

/// Resolves `/proc/self/fd/<descriptor>` for an open directory handle when procfs matches `expected`.
#[cfg(target_os = "linux")]
fn resolve_verified_proc_directory_path(
    handle: &File,
    expected: DirectoryIdentity,
) -> Option<PathBuf> {
    let candidate = PathBuf::from(format!("/proc/self/fd/{}", handle.as_raw_fd()));
    let metadata = fs::metadata(&candidate).ok()?;
    if metadata.is_dir() && metadata.dev() == expected.device && metadata.ino() == expected.inode {
        Some(candidate)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    #[cfg(all(unix, not(target_os = "android")))]
    use std::sync::atomic::AtomicU64;

    #[cfg(all(unix, not(target_os = "android")))]
    use super::*;

    #[cfg(all(unix, not(target_os = "android")))]
    static SHARED_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    #[cfg(all(unix, not(target_os = "android")))]
    fn unique_shared_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = SHARED_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-sysfs-shared-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create temp dir");
        root
    }

    #[cfg(all(unix, not(target_os = "android")))]
    #[test]
    fn publish_file_no_overwrite_prevents_clobbering_under_concurrent_unix_race() {
        use std::sync::Arc;
        use std::thread;

        let root = unique_shared_temp_dir("no-clobber-race");
        let target = root.join("target.txt");
        let existing_source = root.join("existing-source.txt");
        fs::write(&target, "existing-sentinel").expect("write target");
        fs::write(&existing_source, "new-data").expect("write source");

        // Direct collision must fail with SystemFsConflict leaving both files intact.
        assert!(matches!(
            publish_file_no_overwrite(&existing_source, &target),
            Err(IpcError::SystemFsConflict)
        ));
        assert_eq!(
            fs::read_to_string(&target).expect("read target"),
            "existing-sentinel"
        );
        assert_eq!(
            fs::read_to_string(&existing_source).expect("read source"),
            "new-data"
        );

        let _ = fs::remove_file(&target);
        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = Arc::clone(&stop);
        let worker_target = target.clone();
        let creator = thread::spawn(move || {
            while !worker_stop.load(Ordering::Acquire) {
                let _ = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&worker_target)
                    .and_then(|mut file| std::io::Write::write_all(&mut file, b"racer-sentinel"));
                thread::yield_now();
            }
        });

        let mut clobbered_racer = false;
        for iteration in 0..400_u32 {
            let staged = root.join(format!("staged-{iteration}.tmp"));
            fs::write(&staged, "staged-payload").expect("write staged file");
            let _ = fs::remove_file(&target);
            match publish_file_no_overwrite(&staged, &target) {
                Ok(()) => {
                    assert!(
                        !path_exists_no_follow(&staged),
                        "successful publish must unlink source"
                    );
                    if let Ok(content) = fs::read_to_string(&target) {
                        if content != "staged-payload" && content != "racer-sentinel" {
                            clobbered_racer = true;
                            break;
                        }
                    }
                }
                Err(IpcError::SystemFsConflict) => {
                    assert!(
                        path_exists_no_follow(&staged),
                        "conflict must preserve staged source file"
                    );
                    let content = fs::read_to_string(&target).unwrap_or_default();
                    if content == "staged-payload" {
                        clobbered_racer = true;
                        break;
                    }
                    let _ = fs::remove_file(&staged);
                }
                Err(other) => {
                    stop.store(true, Ordering::Release);
                    let _ = creator.join();
                    let _ = fs::remove_dir_all(&root);
                    assert!(
                        matches!(other, IpcError::SystemFsConflict),
                        "unexpected publish_file_no_overwrite error: {other:?}"
                    );
                    return;
                }
            }
        }

        stop.store(true, Ordering::Release);
        creator.join().expect("join creator thread");
        let _ = fs::remove_dir_all(&root);
        assert!(
            !clobbered_racer,
            "publish_file_no_overwrite must never silently overwrite a concurrently created target"
        );
    }
}
