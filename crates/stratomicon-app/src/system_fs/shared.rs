// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Shared path validation, entry metadata normalization, bounded regular-file readers,
//! non-symlink-following deletion, and capability projection primitives for `context.systemFs`.

use std::collections::BTreeSet;
#[cfg(not(target_os = "android"))]
use std::ffi::OsStr;
#[cfg(not(target_os = "android"))]
use std::fs::{self, File, Metadata};
#[cfg(not(target_os = "android"))]
use std::io::{Error as IoError, ErrorKind, Read, Result as IoResult};
#[cfg(all(unix, not(target_os = "android")))]
use std::os::unix::fs::PermissionsExt;
#[cfg(windows)]
use std::os::windows::fs::MetadataExt;
#[cfg(windows)]
use std::path::Prefix;
#[cfg(not(target_os = "android"))]
use std::path::{Component, Path, PathBuf};
#[cfg(not(target_os = "android"))]
use std::sync::atomic::{AtomicBool, Ordering};

use stratomicon_core::PluginPermission;
#[cfg(not(target_os = "android"))]
use stratomicon_library::{
    is_forbidden_control_or_bidi, mime_type_for_path, split_file_name_stem_extension,
    system_time_to_unix_ms,
};

#[cfg(not(target_os = "android"))]
use crate::error::IpcError;

use super::dto::SystemFsCapabilitiesDto;
#[cfg(not(target_os = "android"))]
use super::dto::SystemFsEntryDto;

/// Maximum archive entries packed in a single `compressEntries` call.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_ARCHIVE_ENTRIES: usize = 20_000;

/// Maximum total uncompressed payload bytes packed by `compressEntries` (512 MiB).
#[cfg(not(target_os = "android"))]
pub(super) const MAX_ARCHIVE_INPUT_BYTES: u64 = 512 * 1024 * 1024;

/// Maximum batch source paths accepted in a single move, copy, delete, trash, or archive call.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_BATCH_PATHS: usize = 10_000;

/// Maximum entries returned by `listDirectory` before setting `truncated = true`.
#[cfg(not(target_os = "android"))]
pub(super) const MAX_DIR_ENTRIES: usize = 10_000;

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
        can_open_terminal: can_launch,
        can_open_with: can_launch,
        can_read,
        can_recents: can_read,
        can_trash,
        can_watch: can_read,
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
        permissions_text,
        size_bytes: if is_dir { 0 } else { metadata.len() },
        symlink_target,
    })
}

/// Allocates a non-colliding sibling copy name (`name (copy).ext`, `name (copy 2).ext`, ...) inside `target_dir`.
#[cfg(not(target_os = "android"))]
#[must_use]
pub(super) fn build_unique_collision_path(target_dir: &Path, file_name: &str) -> PathBuf {
    let (stem, extension_with_dot) = split_file_name_stem_extension(file_name);
    let first_candidate = target_dir.join(format!("{stem} (copy){extension_with_dot}"));
    if !path_exists_no_follow(&first_candidate) {
        return first_candidate;
    }
    for index in 2_u32..10_000_u32 {
        let candidate = target_dir.join(format!("{stem} (copy {index}){extension_with_dot}"));
        if !path_exists_no_follow(&candidate) {
            return candidate;
        }
    }
    target_dir.join(format!("{stem} (copy overflow){extension_with_dot}"))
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

/// Returns true when `path` represents a filesystem root (for example `/` or `C:\`).
#[cfg(not(target_os = "android"))]
#[must_use]
pub(super) fn is_filesystem_root(path: &Path) -> bool {
    path.parent().is_none()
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
        || base.as_bytes().split_last().is_some_and(|(&last, prefix)| {
            prefix.len() == 3
                && matches!(last, b'1'..=b'9')
                && (prefix.eq_ignore_ascii_case(b"COM") || prefix.eq_ignore_ascii_case(b"LPT"))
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

/// Opens a verified regular, non-symlink source file for bounded streaming reads.
///
/// # Errors
///
/// Returns [`IpcError`] when the path is missing, a symlink, not a regular file, or unreadable.
#[cfg(not(target_os = "android"))]
pub(super) fn open_verified_regular_file(source_path: &Path) -> Result<File, IpcError> {
    let link_metadata = fs::symlink_metadata(source_path).map_sysfs_io()?;
    if link_metadata.file_type().is_symlink() || !link_metadata.is_file() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let input = File::open(source_path).map_sysfs_io()?;
    let opened_metadata = input.metadata().map_sysfs_io()?;
    if !opened_metadata.is_file() {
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
    let file = File::open(path).ok()?;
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

/// Validates an absolute OS filesystem path rejecting NUL bytes, BiDi/control chars, and `..` traversal.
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
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    for component in path.components() {
        match component {
            Component::ParentDir => return Err(IpcError::SystemFsInvalidPath),
            #[cfg(windows)]
            Component::Prefix(prefix) if matches!(prefix.kind(), Prefix::DeviceNS(_)) => {
                return Err(IpcError::SystemFsInvalidPath);
            }
            _ => {}
        }
    }
    Ok(path.to_path_buf())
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
