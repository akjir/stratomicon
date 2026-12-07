// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Mutating desktop System-FS operations: create, rename, move, recursive copy,
//! permanent delete, and POSIX executable bit toggling (`system_fs:write`).

use std::fs::{self, File, OpenOptions};
use std::io::{Error as IoError, ErrorKind, Read, Write};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use crate::dto::{SystemFsBatchOutcomeDto, SystemFsEntryDto};
use crate::error::IpcError;

use super::shared::{
    build_system_fs_entry, build_unique_collision_path, check_not_cancelled, is_filesystem_root,
    map_io_error, path_exists_no_follow, validate_single_segment, validate_system_path,
    ConflictPolicy, MapSystemFsIo, MAX_BATCH_PATHS, STREAM_BUFFER_BYTES,
};

/// Maximum entries copied or removed in a single recursive tree traversal.
const MAX_TREE_OPERATIONS: usize = 100_000;

/// Prefix for hidden sibling staging and backup paths during atomic overwrite transfers.
const TRANSFER_TEMP_PREFIX: &str = ".stratomicon-transfer-";

/// Monotonic counter ensuring sibling staging and backup paths remain unique across threads.
static TEMP_TRANSFER_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Resolved target plan for a single copy or move entry without prematurely removing existing data.
enum PlannedTransferTarget {
    /// Destination path does not currently exist (or equals source).
    Direct(PathBuf),
    /// Existing non-directory destination path to swap atomically after staging succeeds.
    OverwriteExisting(PathBuf),
    /// Colliding entry skipped by [`ConflictPolicy::Skip`].
    Skip,
}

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

    let canonical_destination =
        fs::canonicalize(&destination_root).unwrap_or_else(|_| destination_root.clone());
    let mut scratch_buffer = vec![0_u8; STREAM_BUFFER_BYTES].into_boxed_slice();
    let mut outcomes = Vec::with_capacity(source_paths.len());
    for raw_source in source_paths {
        check_not_cancelled(cancel_flag)?;
        let outcome = copy_one_entry(
            raw_source,
            &destination_root,
            &canonical_destination,
            conflict_policy,
            cancel_flag,
            &mut scratch_buffer,
        )?;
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

    let canonical_destination =
        fs::canonicalize(&destination_root).unwrap_or_else(|_| destination_root.clone());
    let mut scratch_buffer = vec![0_u8; STREAM_BUFFER_BYTES].into_boxed_slice();
    let mut outcomes = Vec::with_capacity(source_paths.len());
    for raw_source in source_paths {
        check_not_cancelled(cancel_flag)?;
        let outcome = move_one_entry(
            raw_source,
            &destination_root,
            &canonical_destination,
            conflict_policy,
            cancel_flag,
            &mut scratch_buffer,
        )?;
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

/// Allocates a unique hidden sibling path in `directory` for staging or backup swaps.
fn allocate_sibling_temp_path(directory: &Path, role: &str) -> PathBuf {
    let sequence = TEMP_TRANSFER_COUNTER.fetch_add(1, Ordering::Relaxed);
    let process_id = std::process::id();
    directory.join(format!(
        "{TRANSFER_TEMP_PREFIX}{role}-{process_id}-{sequence}.tmp"
    ))
}

/// Copies a single file, symlink, or directory tree into `destination_root` under `conflict_policy`.
fn copy_one_entry(
    raw_source: &str,
    destination_root: &Path,
    canonical_destination: &Path,
    conflict_policy: ConflictPolicy,
    cancel_flag: &AtomicBool,
    scratch_buffer: &mut [u8],
) -> Result<SystemFsBatchOutcomeDto, IpcError> {
    let source = match validate_system_path(raw_source) {
        Ok(path) => path,
        Err(error) => return Ok(error_outcome(raw_source, &error)),
    };
    let Some(file_name) = source.file_name().and_then(|name| name.to_str()) else {
        return Ok(error_outcome(raw_source, &IpcError::SystemFsInvalidPath));
    };
    if is_path_same_or_descendant(&source, canonical_destination) {
        return Ok(error_outcome(raw_source, &IpcError::SystemFsInvalidPath));
    }

    let planned =
        match resolve_transfer_destination(&source, destination_root, file_name, conflict_policy) {
            Ok(plan) => plan,
            Err(error) => return Ok(error_outcome(raw_source, &error)),
        };

    match planned {
        PlannedTransferTarget::Skip => Ok(skipped_outcome(raw_source)),
        PlannedTransferTarget::Direct(destination) => {
            if source == destination {
                return Ok(ok_outcome(raw_source, &destination));
            }
            match copy_tree_no_follow(&source, &destination, cancel_flag, scratch_buffer) {
                Ok(()) => Ok(ok_outcome(raw_source, &destination)),
                Err(IpcError::SystemFsJobCancelled) => Err(IpcError::SystemFsJobCancelled),
                Err(error) => Ok(error_outcome(raw_source, &error)),
            }
        }
        PlannedTransferTarget::OverwriteExisting(destination) => copy_overwrite_staged(
            raw_source,
            &source,
            &destination,
            destination_root,
            cancel_flag,
            scratch_buffer,
        ),
    }
}

/// Stages a copy into a sibling path before atomically swapping over an existing target.
fn copy_overwrite_staged(
    raw_source: &str,
    source: &Path,
    destination: &Path,
    destination_root: &Path,
    cancel_flag: &AtomicBool,
    scratch_buffer: &mut [u8],
) -> Result<SystemFsBatchOutcomeDto, IpcError> {
    let staged_path = allocate_sibling_temp_path(destination_root, "copy");
    if let Err(error) = copy_tree_no_follow(source, &staged_path, cancel_flag, scratch_buffer) {
        remove_path_best_effort(&staged_path);
        return match error {
            IpcError::SystemFsJobCancelled => Err(IpcError::SystemFsJobCancelled),
            other => Ok(error_outcome(raw_source, &other)),
        };
    }
    match swap_staged_over_existing(&staged_path, destination, destination_root) {
        Ok(()) => Ok(ok_outcome(raw_source, destination)),
        Err(error) => {
            remove_path_best_effort(&staged_path);
            Ok(error_outcome(raw_source, &error))
        }
    }
}

/// Streams a regular file into a newly created destination file with cooperative cancellation.
fn copy_regular_file_cancelable(
    source: &Path,
    destination: &Path,
    cancel_flag: &AtomicBool,
    scratch_buffer: &mut [u8],
) -> Result<(), IpcError> {
    let mut input = File::open(source).map_sysfs_io()?;
    let source_metadata = input.metadata().map_sysfs_io()?;
    if !source_metadata.is_file() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
        .map_sysfs_io()?;

    loop {
        check_not_cancelled(cancel_flag)?;
        let read_count = input.read(scratch_buffer).map_sysfs_io()?;
        if read_count == 0 {
            break;
        }
        output
            .write_all(&scratch_buffer[..read_count])
            .map_sysfs_io()?;
    }
    let _ = output.set_permissions(source_metadata.permissions());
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

/// Iteratively copies a single file, symlink, or directory subtree without following symlinks.
fn copy_tree_no_follow(
    source_root: &Path,
    destination_root: &Path,
    cancel_flag: &AtomicBool,
    scratch_buffer: &mut [u8],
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
            copy_regular_file_cancelable(&source, &destination, cancel_flag, scratch_buffer)?;
            continue;
        }
        if file_type.is_dir() {
            fs::create_dir_all(&destination).map_sysfs_io()?;
            enqueue_directory_copy_children(&source, &destination, cancel_flag, &mut stack)?;
        }
    }
    Ok(())
}

/// Enqueues immediate children of `source_dir` onto the iterative copy stack with cancellation checks.
fn enqueue_directory_copy_children(
    source_dir: &Path,
    destination_dir: &Path,
    cancel_flag: &AtomicBool,
    stack: &mut Vec<(PathBuf, PathBuf)>,
) -> Result<(), IpcError> {
    let entries = fs::read_dir(source_dir).map_sysfs_io()?;
    for entry_result in entries {
        check_not_cancelled(cancel_flag)?;
        let entry = entry_result.map_sysfs_io()?;
        stack.push((entry.path(), destination_dir.join(entry.file_name())));
    }
    Ok(())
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
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            fs::remove_file(&child_path).map_sysfs_io()?;
        } else {
            stack.push((child_path, false));
        }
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

/// Returns true only when an OS `rename` error indicates a cross-device / cross-volume boundary.
fn is_cross_device_error(error: &IoError) -> bool {
    if error.kind() == ErrorKind::CrossesDevices {
        return true;
    }
    #[cfg(unix)]
    if error.raw_os_error() == Some(18) {
        return true;
    }
    #[cfg(windows)]
    if error.raw_os_error() == Some(17) {
        return true;
    }
    false
}

/// Returns true when `canonical_candidate` equals `ancestor` or sits inside `ancestor`,
/// without dereferencing symbolic links at `ancestor`.
fn is_path_same_or_descendant(ancestor: &Path, canonical_candidate: &Path) -> bool {
    let is_symlink =
        fs::symlink_metadata(ancestor).is_ok_and(|metadata| metadata.file_type().is_symlink());
    let resolved_ancestor = if is_symlink {
        match (ancestor.parent(), ancestor.file_name()) {
            (Some(parent), Some(name)) => fs::canonicalize(parent).map_or_else(
                |_| ancestor.to_path_buf(),
                |canonical_parent| canonical_parent.join(name),
            ),
            _ => ancestor.to_path_buf(),
        }
    } else {
        fs::canonicalize(ancestor).unwrap_or_else(|_| ancestor.to_path_buf())
    };
    canonical_candidate == resolved_ancestor || canonical_candidate.starts_with(&resolved_ancestor)
}

/// Executes a cross-device move by staging a copy into `destination_root`, swapping, and removing source.
fn move_cross_device_staged(
    raw_source: &str,
    source: &Path,
    destination: &Path,
    destination_root: &Path,
    backup_path: Option<&Path>,
    cancel_flag: &AtomicBool,
    scratch_buffer: &mut [u8],
) -> Result<SystemFsBatchOutcomeDto, IpcError> {
    let staged_path = allocate_sibling_temp_path(destination_root, "move");
    if let Err(error) = copy_tree_no_follow(source, &staged_path, cancel_flag, scratch_buffer) {
        remove_path_best_effort(&staged_path);
        if let Some(backup) = backup_path {
            let _ = fs::rename(backup, destination);
        }
        return match error {
            IpcError::SystemFsJobCancelled => Err(IpcError::SystemFsJobCancelled),
            other => Ok(error_outcome(raw_source, &other)),
        };
    }
    if let Err(io_error) = fs::rename(&staged_path, destination) {
        remove_path_best_effort(&staged_path);
        if let Some(backup) = backup_path {
            let _ = fs::rename(backup, destination);
        }
        return Ok(error_outcome(raw_source, &map_io_error(&io_error)));
    }
    if let Some(backup) = backup_path {
        remove_path_best_effort(backup);
    }
    match remove_entry_no_follow(source, cancel_flag) {
        Ok(()) => Ok(ok_outcome(raw_source, destination)),
        Err(IpcError::SystemFsJobCancelled) => Err(IpcError::SystemFsJobCancelled),
        Err(error) => Ok(error_outcome(raw_source, &error)),
    }
}

/// Moves one file, symlink, or directory into `destination_root` under `conflict_policy`.
fn move_one_entry(
    raw_source: &str,
    destination_root: &Path,
    canonical_destination: &Path,
    conflict_policy: ConflictPolicy,
    cancel_flag: &AtomicBool,
    scratch_buffer: &mut [u8],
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
    if is_path_same_or_descendant(&source, canonical_destination) {
        return Ok(error_outcome(raw_source, &IpcError::SystemFsInvalidPath));
    }

    let planned =
        match resolve_transfer_destination(&source, destination_root, file_name, conflict_policy) {
            Ok(plan) => plan,
            Err(error) => return Ok(error_outcome(raw_source, &error)),
        };

    match planned {
        PlannedTransferTarget::Skip => Ok(skipped_outcome(raw_source)),
        PlannedTransferTarget::Direct(destination) => {
            if source == destination {
                return Ok(ok_outcome(raw_source, &destination));
            }
            match fs::rename(&source, &destination) {
                Ok(()) => Ok(ok_outcome(raw_source, &destination)),
                Err(io_error) if is_cross_device_error(&io_error) => move_cross_device_staged(
                    raw_source,
                    &source,
                    &destination,
                    destination_root,
                    None,
                    cancel_flag,
                    scratch_buffer,
                ),
                Err(io_error) => Ok(error_outcome(raw_source, &map_io_error(&io_error))),
            }
        }
        PlannedTransferTarget::OverwriteExisting(destination) => move_overwrite_with_backup(
            raw_source,
            &source,
            &destination,
            destination_root,
            cancel_flag,
            scratch_buffer,
        ),
    }
}

/// Moves `source` over an existing non-directory `destination`, backing up `destination` first.
fn move_overwrite_with_backup(
    raw_source: &str,
    source: &Path,
    destination: &Path,
    destination_root: &Path,
    cancel_flag: &AtomicBool,
    scratch_buffer: &mut [u8],
) -> Result<SystemFsBatchOutcomeDto, IpcError> {
    if source == destination {
        return Ok(ok_outcome(raw_source, destination));
    }
    if let Err(io_error) = fs::symlink_metadata(source) {
        return Ok(error_outcome(raw_source, &map_io_error(&io_error)));
    }
    let backup_path = allocate_sibling_temp_path(destination_root, "backup");
    if let Err(io_error) = fs::rename(destination, &backup_path) {
        return Ok(error_outcome(raw_source, &map_io_error(&io_error)));
    }

    match fs::rename(source, destination) {
        Ok(()) => {
            remove_path_best_effort(&backup_path);
            Ok(ok_outcome(raw_source, destination))
        }
        Err(io_error) if is_cross_device_error(&io_error) => move_cross_device_staged(
            raw_source,
            source,
            destination,
            destination_root,
            Some(&backup_path),
            cancel_flag,
            scratch_buffer,
        ),
        Err(io_error) => {
            let _ = fs::rename(&backup_path, destination);
            Ok(error_outcome(raw_source, &map_io_error(&io_error)))
        }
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
    let root_metadata = fs::symlink_metadata(root).map_sysfs_io()?;
    if root_metadata.file_type().is_symlink() || !root_metadata.is_dir() {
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
        enqueue_directory_delete_children(&current, cancel_flag, &mut stack)?;
    }
    Ok(())
}

/// Removes a temporary staging or backup path on a best-effort basis without following symlinks.
fn remove_path_best_effort(path: &Path) {
    let never_cancelled = AtomicBool::new(false);
    let _ = remove_entry_no_follow(path, &never_cancelled);
}

/// Computes the transfer plan for a copy/move item without deleting existing targets prematurely.
fn resolve_transfer_destination(
    source: &Path,
    destination_root: &Path,
    file_name: &str,
    conflict_policy: ConflictPolicy,
) -> Result<PlannedTransferTarget, IpcError> {
    let direct_target = destination_root.join(file_name);
    if !path_exists_no_follow(&direct_target) {
        return Ok(PlannedTransferTarget::Direct(direct_target));
    }
    match conflict_policy {
        ConflictPolicy::Fail => Err(IpcError::SystemFsConflict),
        ConflictPolicy::Skip => Ok(PlannedTransferTarget::Skip),
        ConflictPolicy::Rename => Ok(PlannedTransferTarget::Direct(build_unique_collision_path(
            destination_root,
            file_name,
        ))),
        ConflictPolicy::Overwrite => {
            if source == direct_target {
                return Ok(PlannedTransferTarget::Direct(direct_target));
            }
            let existing = fs::symlink_metadata(&direct_target).map_sysfs_io()?;
            if existing.is_dir() && !existing.file_type().is_symlink() {
                return Err(IpcError::SystemFsConflict);
            }
            Ok(PlannedTransferTarget::OverwriteExisting(direct_target))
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

/// Atomically swaps `staged_path` onto `destination`, preserving and restoring `destination` on failure.
fn swap_staged_over_existing(
    staged_path: &Path,
    destination: &Path,
    destination_root: &Path,
) -> Result<(), IpcError> {
    let backup_path = allocate_sibling_temp_path(destination_root, "backup");
    let backed_up = match fs::rename(destination, &backup_path) {
        Ok(()) => true,
        Err(error) if error.kind() == ErrorKind::NotFound => false,
        Err(error) => return Err(map_io_error(&error)),
    };
    match fs::rename(staged_path, destination) {
        Ok(()) => {
            if backed_up {
                remove_path_best_effort(&backup_path);
            }
            Ok(())
        }
        Err(error) => {
            if backed_up {
                let _ = fs::rename(&backup_path, destination);
            }
            Err(map_io_error(&error))
        }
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
