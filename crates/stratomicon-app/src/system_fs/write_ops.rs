// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Mutating desktop System-FS operations: create, rename, move, recursive copy,
//! permanent delete, and POSIX executable bit toggling (`system_fs:write`).

use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;

use crate::dto::{SystemFsBatchOutcomeDto, SystemFsEntryDto};
use crate::error::IpcError;

use super::shared::{
    build_system_fs_entry, build_unique_collision_path, check_not_cancelled, is_filesystem_root,
    path_exists_no_follow, validate_single_segment, validate_system_path, ConflictPolicy,
    MapSystemFsIo, MAX_BATCH_PATHS,
};

/// Maximum entries copied or removed in a single recursive tree traversal.
const MAX_TREE_OPERATIONS: usize = 100_000;

/// Recursively copies `source_paths` into `target_dir` without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError`] when `target_dir` is invalid/missing, batch size exceeds bounds, or cancelled.
pub(super) fn copy_entries(
    source_paths: &[String],
    target_dir: &str,
    conflict_policy: ConflictPolicy,
    cancel_flag: &AtomicBool,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    let destination_root = validate_existing_target_dir(target_dir)?;
    if source_paths.len() > MAX_BATCH_PATHS {
        return Err(IpcError::SystemFsInvalidPath);
    }

    let mut outcomes = Vec::with_capacity(source_paths.len());
    for raw_source in source_paths {
        check_not_cancelled(cancel_flag)?;
        let outcome = copy_one_entry(raw_source, &destination_root, conflict_policy, cancel_flag)?;
        outcomes.push(outcome);
    }
    Ok(outcomes)
}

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

/// Moves `source_paths` into `target_dir`, falling back to recursive copy-and-remove across volumes.
///
/// # Errors
///
/// Returns [`IpcError`] when `target_dir` is invalid/missing, batch size exceeds bounds, or cancelled.
pub(super) fn move_entries(
    source_paths: &[String],
    target_dir: &str,
    conflict_policy: ConflictPolicy,
    cancel_flag: &AtomicBool,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    let destination_root = validate_existing_target_dir(target_dir)?;
    if source_paths.len() > MAX_BATCH_PATHS {
        return Err(IpcError::SystemFsInvalidPath);
    }

    let mut outcomes = Vec::with_capacity(source_paths.len());
    for raw_source in source_paths {
        check_not_cancelled(cancel_flag)?;
        let outcome = move_one_entry(raw_source, &destination_root, conflict_policy, cancel_flag)?;
        outcomes.push(outcome);
    }
    Ok(outcomes)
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
        return Err(IpcError::SystemFsConflict);
    }
    fs::rename(&source, &target).map_sysfs_io()?;
    build_system_fs_entry(&target, true)
}

/// Toggles POSIX executable bits (`0o111`) on Unix; returns unsupported error on Windows.
///
/// # Errors
///
/// Returns [`IpcError::SystemFsUnsupported`] on Windows or [`IpcError`] when `chmod` fails.
#[cfg(unix)]
pub(super) fn set_executable(
    raw_path: &str,
    executable: bool,
) -> Result<SystemFsEntryDto, IpcError> {
    use std::os::unix::fs::PermissionsExt;

    let path = validate_system_path(raw_path)?;
    let metadata = fs::symlink_metadata(&path).map_sysfs_io()?;
    if metadata.file_type().is_symlink() || metadata.is_dir() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let mut permissions = metadata.permissions();
    let mode = permissions.mode();
    let updated_mode = if executable {
        mode | 0o111
    } else {
        mode & !0o111
    };
    permissions.set_mode(updated_mode);
    fs::set_permissions(&path, permissions).map_sysfs_io()?;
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

/// Copies a single file, symlink, or directory tree into `destination_root` under `conflict_policy`.
fn copy_one_entry(
    raw_source: &str,
    destination_root: &Path,
    conflict_policy: ConflictPolicy,
    cancel_flag: &AtomicBool,
) -> Result<SystemFsBatchOutcomeDto, IpcError> {
    let source = match validate_system_path(raw_source) {
        Ok(path) => path,
        Err(error) => return Ok(error_outcome(raw_source, &error)),
    };
    let Some(file_name) = source.file_name().and_then(|name| name.to_str()) else {
        return Ok(error_outcome(raw_source, &IpcError::SystemFsInvalidPath));
    };
    if is_path_same_or_descendant(&source, destination_root) {
        return Ok(error_outcome(raw_source, &IpcError::SystemFsInvalidPath));
    }

    let destination =
        match resolve_transfer_destination(&source, destination_root, file_name, conflict_policy) {
            Ok(Some(path)) => path,
            Ok(None) => return Ok(skipped_outcome(raw_source)),
            Err(error) => return Ok(error_outcome(raw_source, &error)),
        };

    match copy_tree_no_follow(&source, &destination, cancel_flag) {
        Ok(()) => Ok(ok_outcome(raw_source, &destination)),
        Err(IpcError::SystemFsJobCancelled) => Err(IpcError::SystemFsJobCancelled),
        Err(error) => Ok(error_outcome(raw_source, &error)),
    }
}

/// Iteratively copies a single file, symlink, or directory subtree without following symlinks.
fn copy_tree_no_follow(
    source_root: &Path,
    destination_root: &Path,
    cancel_flag: &AtomicBool,
) -> Result<(), IpcError> {
    let mut stack = vec![(source_root.to_path_buf(), destination_root.to_path_buf())];
    let mut operations = 0_usize;

    while let Some((source, destination)) = stack.pop() {
        check_not_cancelled(cancel_flag)?;
        operations = operations.saturating_add(1);
        if operations > MAX_TREE_OPERATIONS {
            return Err(IpcError::SystemFsOperationFailed);
        }

        let metadata = fs::symlink_metadata(&source).map_sysfs_io()?;
        let file_type = metadata.file_type();
        if file_type.is_symlink() {
            copy_symlink_entry(&source, &destination)?;
            continue;
        }
        if file_type.is_file() {
            fs::copy(&source, &destination).map_sysfs_io()?;
            continue;
        }
        if file_type.is_dir() {
            fs::create_dir_all(&destination).map_sysfs_io()?;
            enqueue_directory_copy_children(&source, &destination, &mut stack)?;
        }
    }
    Ok(())
}

/// Copies a symbolic link itself without dereferencing its target on Unix platforms.
#[cfg(unix)]
fn copy_symlink_entry(source: &Path, destination: &Path) -> Result<(), IpcError> {
    let target = fs::read_link(source).map_sysfs_io()?;
    if path_exists_no_follow(destination) {
        fs::remove_file(destination).map_sysfs_io()?;
    }
    std::os::unix::fs::symlink(target, destination).map_sysfs_io()
}

/// Rejects raw symlink duplication safely on non-Unix targets where symlink creation requires privilege.
#[cfg(not(unix))]
fn copy_symlink_entry(_source: &Path, _destination: &Path) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnsupported)
}

/// Enqueues immediate children of `source_dir` onto the iterative copy stack.
fn enqueue_directory_copy_children(
    source_dir: &Path,
    destination_dir: &Path,
    stack: &mut Vec<(PathBuf, PathBuf)>,
) -> Result<(), IpcError> {
    let entries = fs::read_dir(source_dir).map_sysfs_io()?;
    for entry_result in entries {
        let entry = entry_result.map_sysfs_io()?;
        stack.push((entry.path(), destination_dir.join(entry.file_name())));
    }
    Ok(())
}

/// Builds a batch `"error"` outcome item carrying a sanitized machine-readable code.
fn error_outcome(source_path: &str, error: &IpcError) -> SystemFsBatchOutcomeDto {
    SystemFsBatchOutcomeDto {
        destination_path: None,
        error_code: Some(error.code().to_owned()),
        source_path: source_path.to_owned(),
        status: "error".to_owned(),
    }
}

/// Returns true when `candidate` equals `ancestor` or sits inside `ancestor`.
fn is_path_same_or_descendant(ancestor: &Path, candidate: &Path) -> bool {
    let canonical_ancestor = fs::canonicalize(ancestor).unwrap_or_else(|_| ancestor.to_path_buf());
    let canonical_candidate =
        fs::canonicalize(candidate).unwrap_or_else(|_| candidate.to_path_buf());
    canonical_candidate == canonical_ancestor
        || canonical_candidate.starts_with(&canonical_ancestor)
}

/// Moves one file, symlink, or directory into `destination_root` under `conflict_policy`.
fn move_one_entry(
    raw_source: &str,
    destination_root: &Path,
    conflict_policy: ConflictPolicy,
    cancel_flag: &AtomicBool,
) -> Result<SystemFsBatchOutcomeDto, IpcError> {
    let source = match validate_system_path(raw_source) {
        Ok(path) => path,
        Err(error) => return Ok(error_outcome(raw_source, &error)),
    };
    if is_filesystem_root(&source) {
        return Ok(error_outcome(raw_source, &IpcError::SystemFsInvalidPath));
    }
    let Some(file_name) = source.file_name().and_then(|name| name.to_str()) else {
        return Ok(error_outcome(raw_source, &IpcError::SystemFsInvalidPath));
    };
    if is_path_same_or_descendant(&source, destination_root) {
        return Ok(error_outcome(raw_source, &IpcError::SystemFsInvalidPath));
    }

    let destination =
        match resolve_transfer_destination(&source, destination_root, file_name, conflict_policy) {
            Ok(Some(path)) => path,
            Ok(None) => return Ok(skipped_outcome(raw_source)),
            Err(error) => return Ok(error_outcome(raw_source, &error)),
        };
    if source == destination {
        return Ok(ok_outcome(raw_source, &destination));
    }

    if fs::rename(&source, &destination).is_ok() {
        return Ok(ok_outcome(raw_source, &destination));
    }
    match copy_tree_no_follow(&source, &destination, cancel_flag) {
        Ok(()) => match remove_entry_no_follow(&source, cancel_flag) {
            Ok(()) => Ok(ok_outcome(raw_source, &destination)),
            Err(IpcError::SystemFsJobCancelled) => Err(IpcError::SystemFsJobCancelled),
            Err(error) => Ok(error_outcome(raw_source, &error)),
        },
        Err(IpcError::SystemFsJobCancelled) => Err(IpcError::SystemFsJobCancelled),
        Err(error) => Ok(error_outcome(raw_source, &error)),
    }
}

/// Builds a batch `"ok"` outcome item.
fn ok_outcome(source_path: &str, destination: &Path) -> SystemFsBatchOutcomeDto {
    SystemFsBatchOutcomeDto {
        destination_path: Some(destination.to_string_lossy().into_owned()),
        error_code: None,
        source_path: source_path.to_owned(),
        status: "ok".to_owned(),
    }
}

/// Iteratively removes a file, symlink, or directory subtree without following symlinks.
fn remove_entry_no_follow(root: &Path, cancel_flag: &AtomicBool) -> Result<(), IpcError> {
    let root_meta = fs::symlink_metadata(root).map_sysfs_io()?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        return fs::remove_file(root).map_sysfs_io();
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
        enqueue_directory_delete_children(&current, &mut stack)?;
    }
    Ok(())
}

/// Removes immediate files/symlinks and enqueues child directories onto the post-order delete stack.
fn enqueue_directory_delete_children(
    directory: &Path,
    stack: &mut Vec<(PathBuf, bool)>,
) -> Result<(), IpcError> {
    let entries = fs::read_dir(directory).map_sysfs_io()?;
    for entry_result in entries {
        let entry = entry_result.map_sysfs_io()?;
        let child_path = entry.path();
        let metadata = fs::symlink_metadata(&child_path).map_sysfs_io()?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            fs::remove_file(&child_path).map_sysfs_io()?;
        } else {
            stack.push((child_path, false));
        }
    }
    Ok(())
}

/// Computes the target path for a copy/move item according to `conflict_policy`.
fn resolve_transfer_destination(
    source: &Path,
    destination_root: &Path,
    file_name: &str,
    conflict_policy: ConflictPolicy,
) -> Result<Option<PathBuf>, IpcError> {
    let direct_target = destination_root.join(file_name);
    if !path_exists_no_follow(&direct_target) {
        return Ok(Some(direct_target));
    }
    match conflict_policy {
        ConflictPolicy::Fail => Err(IpcError::SystemFsConflict),
        ConflictPolicy::Skip => Ok(None),
        ConflictPolicy::Rename => Ok(Some(build_unique_collision_path(
            destination_root,
            file_name,
        ))),
        ConflictPolicy::Overwrite => {
            if source == direct_target {
                return Ok(Some(direct_target));
            }
            let existing = fs::symlink_metadata(&direct_target).map_sysfs_io()?;
            if existing.is_dir() && !existing.file_type().is_symlink() {
                return Err(IpcError::SystemFsConflict);
            }
            fs::remove_file(&direct_target).map_sysfs_io()?;
            Ok(Some(direct_target))
        }
    }
}

/// Builds a batch `"skipped"` outcome item.
fn skipped_outcome(source_path: &str) -> SystemFsBatchOutcomeDto {
    SystemFsBatchOutcomeDto {
        destination_path: None,
        error_code: None,
        source_path: source_path.to_owned(),
        status: "skipped".to_owned(),
    }
}

/// Validates that `raw_dir` is a safe absolute path referring to an existing directory.
fn validate_existing_target_dir(raw_dir: &str) -> Result<PathBuf, IpcError> {
    let path = validate_system_path(raw_dir)?;
    let metadata = fs::metadata(&path).map_sysfs_io()?;
    if !metadata.is_dir() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    Ok(path)
}
