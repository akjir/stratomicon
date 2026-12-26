// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Direct desktop System-FS mutations: create file/directory, rename, permanent delete
//! (with Windows directory symlink/junction safety), and POSIX executable bit toggling (`system_fs:write`).

#[cfg(unix)]
use std::fs::File;
use std::fs::{self, FileType, OpenOptions};
#[cfg(windows)]
use std::io::ErrorKind;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
#[cfg(windows)]
use std::os::windows::fs::FileTypeExt;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use crate::error::IpcError;

use super::dto::SystemFsEntryDto;
use super::shared::{
    build_system_fs_entry, check_not_cancelled, is_filesystem_root, map_io_error,
    path_exists_no_follow, paths_refer_to_same_entry, validate_existing_target_dir,
    validate_single_segment, validate_system_path, MapSystemFsIo, MAX_BATCH_PATHS,
    MAX_TREE_OPERATIONS,
};

/// Monotonic sequence counter guaranteeing unique temporary sibling names during two-step case renames.
static TEMP_RENAME_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Creates a single new child directory under `parent_path` without overwriting existing entries.
///
/// # Errors
///
/// Returns [`IpcError`] when paths or `name` are invalid, parent is missing, target collides, or I/O fails.
pub(super) fn create_directory(
    parent_path: &str,
    name: &str,
) -> Result<SystemFsEntryDto, IpcError> {
    let parent = validate_existing_target_dir(parent_path)?;
    let segment = validate_single_segment(name)?;
    let target = parent.join(segment);
    if path_exists_no_follow(&target) {
        return Err(IpcError::SystemFsConflict);
    }
    fs::create_dir(&target).map_sysfs_io()?;
    build_system_fs_entry(&target, true)
}

/// Creates a single new empty file under `parent_path` atomically without overwriting existing entries.
///
/// # Errors
///
/// Returns [`IpcError`] when paths or `name` are invalid, parent is missing, target collides, or I/O fails.
pub(super) fn create_file(parent_path: &str, name: &str) -> Result<SystemFsEntryDto, IpcError> {
    let parent = validate_existing_target_dir(parent_path)?;
    let segment = validate_single_segment(name)?;
    let target = parent.join(segment);
    let _file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map_sysfs_io()?;
    build_system_fs_entry(&target, false)
}

/// Permanently deletes files, symlinks, and directory subtrees without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError`] when any path is invalid, a root directory, missing, cancelled, or I/O fails.
pub(super) fn delete_permanently(
    paths: &[String],
    cancel_flag: &AtomicBool,
) -> Result<(), IpcError> {
    if paths.len() > MAX_BATCH_PATHS {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let mut validated = Vec::with_capacity(paths.len());
    for raw_path in paths {
        let path = validate_system_path(raw_path)?;
        if is_filesystem_root(&path) {
            return Err(IpcError::SystemFsInvalidPath);
        }
        validated.push(path);
    }

    for target in validated {
        check_not_cancelled(cancel_flag)?;
        remove_entry_no_follow(&target, cancel_flag)?;
    }
    Ok(())
}

/// Iteratively removes a file, symlink (including Windows directory symlinks/junctions), or
/// directory subtree without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError`] on missing entry, cancellation, traversal cap overflow, or I/O failure.
pub(super) fn remove_entry_no_follow(
    root: &Path,
    cancel_flag: &AtomicBool,
) -> Result<(), IpcError> {
    let root_metadata = fs::symlink_metadata(root).map_sysfs_io()?;
    let root_type = root_metadata.file_type();
    if is_non_traversable_leaf(root_type) {
        return remove_leaf_or_symlink(root, root_type);
    }

    let mut stack = vec![(root.to_path_buf(), false)];
    let mut operations = 0_usize;

    while let Some((current, expanded)) = stack.pop() {
        check_not_cancelled(cancel_flag)?;
        operations = operations.saturating_add(1);
        if operations > MAX_TREE_OPERATIONS {
            return Err(IpcError::SystemFsOperationFailed);
        }
        if expanded {
            fs::remove_dir(&current).map_sysfs_io()?;
            continue;
        }
        stack.push((current.clone(), true));
        enqueue_directory_delete_children(&current, cancel_flag, &mut stack)?;
    }
    Ok(())
}

/// Renames one file, symlink, or folder in place without overwriting colliding siblings.
///
/// # Errors
///
/// Returns [`IpcError`] when `raw_path` or `new_name` is invalid, missing, colliding, or I/O fails.
pub(super) fn rename_entry(raw_path: &str, new_name: &str) -> Result<SystemFsEntryDto, IpcError> {
    let source = validate_system_path(raw_path)?;
    let segment = validate_single_segment(new_name)?;
    let parent = source.parent().ok_or(IpcError::SystemFsInvalidPath)?;
    if !path_exists_no_follow(&source) {
        return Err(IpcError::SystemFsNotFound);
    }
    let target = parent.join(segment);
    if source == target {
        return build_system_fs_entry(&source, true);
    }
    if path_exists_no_follow(&target) {
        if !paths_refer_to_same_entry(&source, &target) {
            return Err(IpcError::SystemFsConflict);
        }
        rename_via_temp_sibling(parent, &source, &target)?;
    } else {
        fs::rename(&source, &target).map_sysfs_io()?;
    }
    build_system_fs_entry(&target, true)
}

/// Toggles POSIX executable bits (`0o111`) on Unix using an open file handle; returns unsupported on Windows.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsUnsupported`] on Windows or [`IpcError`] when `chmod` fails.
#[cfg(unix)]
pub(super) fn set_executable(
    raw_path: &str,
    executable: bool,
) -> Result<SystemFsEntryDto, IpcError> {
    let path = validate_system_path(raw_path)?;
    let link_metadata = fs::symlink_metadata(&path).map_sysfs_io()?;
    if link_metadata.file_type().is_symlink() || !link_metadata.is_file() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let file = File::open(&path).map_sysfs_io()?;
    let opened_metadata = file.metadata().map_sysfs_io()?;
    if !opened_metadata.is_file() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let mut permissions = opened_metadata.permissions();
    let mode = permissions.mode();
    let updated_mode = if executable {
        mode | 0o111
    } else {
        mode & !0o111
    };
    permissions.set_mode(updated_mode);
    file.set_permissions(permissions).map_sysfs_io()?;
    build_system_fs_entry(&path, false)
}

/// Returns [`IpcError::SystemFsUnsupported`] for POSIX executable toggles on non-Unix platforms.
///
/// # Errors
///
/// Always returns [`IpcError::SystemFsUnsupported`].
#[cfg(not(unix))]
pub(super) fn set_executable(
    raw_path: &str,
    _executable: bool,
) -> Result<SystemFsEntryDto, IpcError> {
    let _ = validate_system_path(raw_path)?;
    Err(IpcError::SystemFsUnsupported)
}

/// Removes immediate files/symlinks and enqueues child directories onto the post-order delete stack.
fn enqueue_directory_delete_children(
    directory: &Path,
    cancel_flag: &AtomicBool,
    stack: &mut Vec<(PathBuf, bool)>,
) -> Result<(), IpcError> {
    let entries = fs::read_dir(directory).map_sysfs_io()?;
    for entry_result in entries {
        check_not_cancelled(cancel_flag)?;
        let entry = entry_result.map_sysfs_io()?;
        let child_path = entry.path();
        let metadata = fs::symlink_metadata(&child_path).map_sysfs_io()?;
        let child_type = metadata.file_type();
        if is_non_traversable_leaf(child_type) {
            remove_leaf_or_symlink(&child_path, child_type)?;
        } else {
            stack.push((child_path, false));
        }
    }
    Ok(())
}

/// Returns true when `file_type` should be unlinked directly without recursing into children.
fn is_non_traversable_leaf(file_type: FileType) -> bool {
    file_type.is_symlink() || is_windows_symlink_dir(file_type) || !file_type.is_dir()
}

/// Returns true on Windows when `file_type` is a directory symlink or NTFS junction.
#[cfg(windows)]
fn is_windows_symlink_dir(file_type: FileType) -> bool {
    file_type.is_symlink_dir()
}

/// Always false on non-Windows targets where symlinks are removed via `fs::remove_file`.
#[cfg(not(windows))]
const fn is_windows_symlink_dir(_file_type: FileType) -> bool {
    false
}

/// Removes a non-directory entry or symlink using `remove_dir` for Windows directory symlinks/junctions.
fn remove_leaf_or_symlink(path: &Path, file_type: FileType) -> Result<(), IpcError> {
    if is_windows_symlink_dir(file_type) {
        return fs::remove_dir(path).map_sysfs_io();
    }
    #[cfg(windows)]
    {
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::PermissionDenied => {
                if !file_type.is_symlink() {
                    if let Ok(metadata) = fs::symlink_metadata(path) {
                        let permissions = metadata.permissions();
                        if permissions.readonly() {
                            update_windows_readonly_attribute(path, permissions, false);
                            return fs::remove_file(path).map_sysfs_io();
                        }
                    }
                }
                Err(map_io_error(&error))
            }
            Err(error) => Err(map_io_error(&error)),
        }
    }
    #[cfg(not(windows))]
    {
        fs::remove_file(path).map_sysfs_io()
    }
}

/// Updates the Windows DOS read-only file attribute (`FILE_ATTRIBUTE_READONLY`) without altering ACLs.
#[cfg(windows)]
fn update_windows_readonly_attribute(
    path: &Path,
    mut permissions: fs::Permissions,
    readonly: bool,
) {
    permissions.set_readonly(readonly);
    let _ = fs::set_permissions(path, permissions);
}

/// Performs a two-step sibling rename (`source -> temp -> target`) with rollback so case-only
/// renames succeed on case-insensitive filesystems such as Windows NTFS without colliding.
pub(super) fn rename_via_temp_sibling(
    parent: &Path,
    source: &Path,
    target: &Path,
) -> Result<(), IpcError> {
    let pid = process::id();
    let mut temp_path = None;
    for _ in 0..64_u32 {
        let sequence = TEMP_RENAME_COUNTER.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".stratomicon-rename-{pid}-{sequence}.tmp"));
        if !path_exists_no_follow(&candidate) {
            temp_path = Some(candidate);
            break;
        }
    }
    let temp_path = temp_path.ok_or(IpcError::SystemFsConflict)?;
    fs::rename(source, &temp_path).map_sysfs_io()?;
    if let Err(error) = fs::rename(&temp_path, target) {
        let _ = fs::rename(&temp_path, source);
        return Err(map_io_error(&error));
    }
    Ok(())
}
