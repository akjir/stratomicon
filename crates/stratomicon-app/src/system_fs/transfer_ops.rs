// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Cancelable batch file/directory copy and move operations with conflict policies and atomic
//! staged overwrites (`system_fs:write`).

use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::{Error as IoError, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use crate::error::IpcError;

use super::dto::SystemFsBatchOutcomeDto;
use super::shared::{
    build_unique_collision_path, check_not_cancelled, is_filesystem_root, map_io_error,
    path_exists_no_follow, validate_existing_target_dir, validate_system_path, ConflictPolicy,
    MapSystemFsIo, MAX_BATCH_PATHS, MAX_TREE_OPERATIONS, STREAM_BUFFER_BYTES,
};
use super::write_ops::remove_entry_no_follow;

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
            if paths_refer_to_same_entry(&source, &destination) {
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

/// Builds a batch `"error"` outcome item carrying a sanitized machine-readable code.
fn error_outcome(source_path: &str, error: &IpcError) -> SystemFsBatchOutcomeDto {
    SystemFsBatchOutcomeDto {
        destination_path: None,
        error_code: Some(error.code().to_owned()),
        source_path: source_path.to_owned(),
        status: "error".to_owned(),
    }
}

/// Compares two directory entry filenames using platform case sensitivity (case-folded on Windows).
#[cfg(windows)]
fn file_names_equal(left: &OsStr, right: &OsStr) -> bool {
    left.to_string_lossy().to_lowercase() == right.to_string_lossy().to_lowercase()
}

/// Compares two directory entry filenames strictly byte-for-byte on case-sensitive platforms.
#[cfg(not(windows))]
fn file_names_equal(left: &OsStr, right: &OsStr) -> bool {
    left == right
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
            if paths_refer_to_same_entry(&source, &destination) {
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
    if paths_refer_to_same_entry(source, destination) {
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

/// Returns true when `left` and `right` identify the same directory entry, resolving symlinks
/// in parent directories without dereferencing the leaf entry itself.
fn paths_refer_to_same_entry(left: &Path, right: &Path) -> bool {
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
            if paths_refer_to_same_entry(source, &direct_target) {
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

#[cfg(all(test, unix))]
mod tests {
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    #[test]
    fn self_move_through_parent_symlink_is_safe_noop_preserving_file_and_symlink_leaf() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "stratomicon-self-move-symlink-{}-{nanos}",
            std::process::id()
        ));
        let real_dir = root.join("real");
        let outside_dir = root.join("outside");
        fs::create_dir_all(&real_dir).expect("create real dir");
        fs::create_dir_all(&outside_dir).expect("create outside dir");

        let real_file = real_dir.join("note.txt");
        fs::write(&real_file, "precious-content").expect("seed real file");
        let outside_file = outside_dir.join("target.txt");
        fs::write(&outside_file, "outside-target").expect("seed outside file");
        let leaf_link = real_dir.join("alias-file");
        std::os::unix::fs::symlink(&outside_file, &leaf_link).expect("create leaf symlink");

        let parent_alias = root.join("alias-dir");
        std::os::unix::fs::symlink(&real_dir, &parent_alias).expect("create parent symlink");

        let cancel = AtomicBool::new(false);
        let source_through_symlink = parent_alias.join("note.txt");
        let outcomes = move_entries(
            &[source_through_symlink.to_string_lossy().into_owned()],
            real_dir.to_str().expect("utf8 real_dir"),
            ConflictPolicy::Overwrite,
            &cancel,
        )
        .expect("self-move through parent symlink must return outcomes");
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].status, "ok");
        assert_eq!(
            fs::read_to_string(&real_file).expect("file must remain intact"),
            "precious-content"
        );

        let symlink_through_parent = parent_alias.join("alias-file");
        let link_outcomes = move_entries(
            &[symlink_through_parent.to_string_lossy().into_owned()],
            real_dir.to_str().expect("utf8 real_dir"),
            ConflictPolicy::Overwrite,
            &cancel,
        )
        .expect("self-move of symlink leaf through parent symlink must succeed");
        assert_eq!(link_outcomes[0].status, "ok");
        assert!(
            fs::symlink_metadata(&leaf_link)
                .expect("leaf symlink metadata")
                .file_type()
                .is_symlink(),
            "leaf symlink must remain a symlink without dereferencing"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
