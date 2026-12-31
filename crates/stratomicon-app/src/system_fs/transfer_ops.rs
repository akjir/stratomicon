// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Cancelable batch file/directory copy and move operations with conflict policies and atomic
//! staged overwrites (`system_fs:write`).

use std::fs::{self, OpenOptions};
use std::io::{Error as IoError, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use crate::error::IpcError;

use super::dto::SystemFsBatchOutcomeDto;
use super::jobs::JobProgress;
use super::shared::{
    build_unique_collision_path, check_not_cancelled, generate_temp_entropy_token,
    is_filesystem_root, map_io_error, open_verified_directory, open_verified_regular_file,
    path_exists_no_follow, paths_refer_to_same_entry, prescan_tree_entry,
    publish_file_no_overwrite, validate_existing_target_dir, validate_system_path, ConflictPolicy,
    MapSystemFsIo, VerifiedDirectory, MAX_BATCH_PATHS, MAX_TREE_OPERATIONS, STREAM_BUFFER_BYTES,
};
use super::write_ops::remove_entry_no_follow;

/// Maximum sibling staging or backup path allocation attempts before failing with conflict.
const MAX_TEMP_ALLOCATION_ATTEMPTS: usize = 64;

/// Prefix for hidden sibling staging and backup paths during atomic overwrite transfers.
const TRANSFER_TEMP_PREFIX: &str = ".stratomicon-transfer-";

/// Monotonic counter ensuring sibling staging and backup paths remain unique across threads.
static TEMP_TRANSFER_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Bounded pre-scan totals collected before running `copy_entries` with determinate progress.
struct CopyPrescanPlan {
    per_source: Vec<(u64, u64)>,
    total_bytes: u64,
    total_items: u64,
}

/// Error returned by [`copy_tree_no_follow`] tracking whether this call created the root destination.
enum CopyTreeError {
    /// Operation failed after zero or more entries were created.
    Failed { error: IpcError, root_created: bool },
    /// Atomic creation of the destination root entry collided with a pre-existing sibling.
    RootAlreadyExists,
}

/// Error returned by [`copy_regular_file_cancelable`] distinguishing pre-existing destination collisions.
enum FileCopyError {
    /// `OpenOptions::create_new(true)` collided with an existing entry without modifying it.
    DestinationAlreadyExists,
    /// Copy failed either before or after the destination file was created.
    Failed {
        destination_created: bool,
        error: IpcError,
    },
}

/// Mutable transfer execution state shared across iterative copy/move helpers.
struct TransferContext<'a> {
    cancel_flag: &'a AtomicBool,
    progress: &'a mut JobProgress,
    scratch_buffer: &'a mut [u8],
}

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
    progress: &mut JobProgress,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    let destination_root = validate_existing_target_dir(target_dir)?;
    if source_paths.len() > MAX_BATCH_PATHS {
        return Err(IpcError::SystemFsInvalidPath);
    }

    let prescan = if progress.is_enabled() {
        let plan = prescan_copy_sources(source_paths, cancel_flag, progress)?;
        match &plan {
            Some(scanned) => {
                progress.begin_running(Some(scanned.total_items), Some(scanned.total_bytes));
            }
            None => progress.begin_running(None, None),
        }
        plan
    } else {
        None
    };

    let canonical_destination =
        fs::canonicalize(&destination_root).unwrap_or_else(|_| destination_root.clone());
    let mut scratch_buffer = vec![0_u8; STREAM_BUFFER_BYTES].into_boxed_slice();
    let mut context = TransferContext {
        cancel_flag,
        progress,
        scratch_buffer: &mut scratch_buffer,
    };
    let mut outcomes = Vec::with_capacity(source_paths.len());
    for (index, raw_source) in source_paths.iter().enumerate() {
        check_not_cancelled(context.cancel_flag)?;
        let items_before = context.progress.items_done();
        let bytes_before = context.progress.bytes_done();
        let outcome = copy_one_entry(
            raw_source,
            &destination_root,
            &canonical_destination,
            conflict_policy,
            &mut context,
        )?;
        if let Some(ref scanned) = prescan {
            let (planned_items, planned_bytes) = scanned.per_source[index];
            let done_items = context.progress.items_done().saturating_sub(items_before);
            let done_bytes = context.progress.bytes_done().saturating_sub(bytes_before);
            if outcome.status != "ok" || done_items == 0 {
                context.progress.reconcile_untransferred_entry(
                    planned_items.saturating_sub(done_items),
                    planned_bytes.saturating_sub(done_bytes),
                );
            } else if done_items < planned_items || done_bytes < planned_bytes {
                context.progress.reconcile_shrunk_totals(
                    planned_items.saturating_sub(done_items),
                    planned_bytes.saturating_sub(done_bytes),
                );
            }
        }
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
    progress: &mut JobProgress,
) -> Result<Vec<SystemFsBatchOutcomeDto>, IpcError> {
    let destination_root = validate_existing_target_dir(target_dir)?;
    if source_paths.len() > MAX_BATCH_PATHS {
        return Err(IpcError::SystemFsInvalidPath);
    }

    if progress.is_enabled() {
        let total_items = u64::try_from(source_paths.len()).unwrap_or(u64::MAX);
        progress.begin_running(Some(total_items), None);
    }

    let canonical_destination =
        fs::canonicalize(&destination_root).unwrap_or_else(|_| destination_root.clone());
    let mut scratch_buffer = vec![0_u8; STREAM_BUFFER_BYTES].into_boxed_slice();
    let mut context = TransferContext {
        cancel_flag,
        progress,
        scratch_buffer: &mut scratch_buffer,
    };
    let mut outcomes = Vec::with_capacity(source_paths.len());
    for raw_source in source_paths {
        check_not_cancelled(context.cancel_flag)?;
        let outcome = move_one_entry(
            raw_source,
            &destination_root,
            &canonical_destination,
            conflict_policy,
            &mut context,
        )?;
        outcomes.push(outcome);
    }
    Ok(outcomes)
}

/// Allocates an unpredictable non-colliding hidden sibling path in `directory` for staging or
/// backup swaps.
fn allocate_sibling_temp_path(directory: &Path, role: &str) -> Result<PathBuf, IpcError> {
    let process_id = std::process::id();
    for _ in 0..MAX_TEMP_ALLOCATION_ATTEMPTS {
        let sequence = TEMP_TRANSFER_COUNTER.fetch_add(1, Ordering::Relaxed);
        let entropy = generate_temp_entropy_token(sequence);
        let candidate = directory.join(format!(
            "{TRANSFER_TEMP_PREFIX}{role}-{process_id}-{entropy:016x}-{sequence}.tmp"
        ));
        if !path_exists_no_follow(&candidate) {
            return Ok(candidate);
        }
    }
    Err(IpcError::SystemFsConflict)
}

/// Stages a direct copy into a sibling path before publishing it to a non-existent `destination`.
fn copy_direct_staged(
    raw_source: &str,
    source: &Path,
    destination: &Path,
    destination_root: &Path,
    context: &mut TransferContext<'_>,
) -> Result<SystemFsBatchOutcomeDto, IpcError> {
    let staged_path = match stage_copy_in_sibling_temp(source, destination_root, "copy", context) {
        Ok(path) => path,
        Err(IpcError::SystemFsJobCancelled) => return Err(IpcError::SystemFsJobCancelled),
        Err(error) => return Ok(error_outcome(raw_source, &error)),
    };
    match publish_file_no_overwrite(&staged_path, destination) {
        Ok(()) => Ok(ok_outcome(raw_source, destination)),
        Err(error) => {
            remove_path_best_effort(&staged_path);
            Ok(error_outcome(raw_source, &error))
        }
    }
}

/// Copies a verified source directory node atomically into `destination` and enqueues its children.
fn copy_directory_node(
    source: &Path,
    destination: &Path,
    is_root: bool,
    root_created: &mut bool,
    operations: usize,
    stack: &mut Vec<(PathBuf, PathBuf, bool)>,
    context: &mut TransferContext<'_>,
) -> Result<(), CopyTreeError> {
    let verified_source =
        open_verified_directory(source).map_err(|error| CopyTreeError::Failed {
            error,
            root_created: *root_created,
        })?;
    match fs::create_dir(destination) {
        Ok(()) => {
            if is_root {
                *root_created = true;
            }
            context.progress.advance_items(1, Some(source));
        }
        Err(io_error) if io_error.kind() == ErrorKind::AlreadyExists && is_root => {
            return Err(CopyTreeError::RootAlreadyExists);
        }
        Err(io_error) => {
            return Err(CopyTreeError::Failed {
                error: map_io_error(&io_error),
                root_created: *root_created,
            });
        }
    }
    enqueue_directory_copy_children(
        &verified_source,
        destination,
        context.cancel_flag,
        operations,
        stack,
    )
    .map_err(|error| CopyTreeError::Failed {
        error,
        root_created: *root_created,
    })
}

/// Copies a regular file node into `destination`, updating `root_created` for root staging writes.
fn copy_file_node(
    source: &Path,
    destination: &Path,
    is_root: bool,
    root_created: &mut bool,
    context: &mut TransferContext<'_>,
) -> Result<(), CopyTreeError> {
    match copy_regular_file_cancelable(source, destination, context) {
        Ok(()) => {
            if is_root {
                *root_created = true;
            }
            context.progress.advance_items(1, Some(source));
            Ok(())
        }
        Err(FileCopyError::DestinationAlreadyExists) if is_root => {
            Err(CopyTreeError::RootAlreadyExists)
        }
        Err(FileCopyError::DestinationAlreadyExists) => Err(CopyTreeError::Failed {
            error: IpcError::SystemFsConflict,
            root_created: *root_created,
        }),
        Err(FileCopyError::Failed {
            destination_created,
            error,
        }) => Err(CopyTreeError::Failed {
            error,
            root_created: *root_created || (is_root && destination_created),
        }),
    }
}

/// Copies a single file, symlink, or directory tree into `destination_root` under `conflict_policy`.
fn copy_one_entry(
    raw_source: &str,
    destination_root: &Path,
    canonical_destination: &Path,
    conflict_policy: ConflictPolicy,
    context: &mut TransferContext<'_>,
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
    if let Err(io_error) = fs::symlink_metadata(&source) {
        return Ok(error_outcome(raw_source, &map_io_error(&io_error)));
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
            copy_direct_staged(raw_source, &source, &destination, destination_root, context)
        }
        PlannedTransferTarget::OverwriteExisting(destination) => {
            copy_overwrite_staged(raw_source, &source, &destination, destination_root, context)
        }
    }
}

/// Stages a copy into a sibling path before atomically swapping over an existing target.
fn copy_overwrite_staged(
    raw_source: &str,
    source: &Path,
    destination: &Path,
    destination_root: &Path,
    context: &mut TransferContext<'_>,
) -> Result<SystemFsBatchOutcomeDto, IpcError> {
    let staged_path = match stage_copy_in_sibling_temp(source, destination_root, "copy", context) {
        Ok(path) => path,
        Err(IpcError::SystemFsJobCancelled) => return Err(IpcError::SystemFsJobCancelled),
        Err(error) => return Ok(error_outcome(raw_source, &error)),
    };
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
    context: &mut TransferContext<'_>,
) -> Result<(), FileCopyError> {
    let mut input = open_verified_regular_file(source).map_err(|error| FileCopyError::Failed {
        destination_created: false,
        error,
    })?;
    let source_metadata =
        input
            .metadata()
            .map_sysfs_io()
            .map_err(|error| FileCopyError::Failed {
                destination_created: false,
                error,
            })?;
    let mut output = match OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)
    {
        Ok(file) => file,
        Err(io_error) if io_error.kind() == ErrorKind::AlreadyExists => {
            return Err(FileCopyError::DestinationAlreadyExists);
        }
        Err(io_error) => {
            return Err(FileCopyError::Failed {
                destination_created: false,
                error: map_io_error(&io_error),
            });
        }
    };

    loop {
        if let Err(error) = check_not_cancelled(context.cancel_flag) {
            return Err(FileCopyError::Failed {
                destination_created: true,
                error,
            });
        }
        let read_count = input
            .read(context.scratch_buffer)
            .map_sysfs_io()
            .map_err(|error| FileCopyError::Failed {
                destination_created: true,
                error,
            })?;
        if read_count == 0 {
            break;
        }
        output
            .write_all(&context.scratch_buffer[..read_count])
            .map_sysfs_io()
            .map_err(|error| FileCopyError::Failed {
                destination_created: true,
                error,
            })?;
        let written_bytes = u64::try_from(read_count).unwrap_or(0);
        context.progress.advance_bytes(written_bytes, Some(source));
    }
    let _ = output.set_permissions(source_metadata.permissions());
    Ok(())
}

/// Copies a symbolic link itself without dereferencing its target or overwriting existing targets.
#[cfg(unix)]
fn copy_symlink_entry(source: &Path, destination: &Path) -> Result<(), IpcError> {
    let target = fs::read_link(source).map_sysfs_io()?;
    std::os::unix::fs::symlink(target, destination).map_sysfs_io()
}

/// Rejects raw symlink duplication safely on non-Unix targets where symlink creation requires privilege.
#[cfg(not(unix))]
fn copy_symlink_entry(_source: &Path, _destination: &Path) -> Result<(), IpcError> {
    Err(IpcError::SystemFsUnsupported)
}

/// Copies a symlink node into `destination`, distinguishing root collisions from other failures.
fn copy_symlink_node(
    source: &Path,
    destination: &Path,
    is_root: bool,
    root_created: &mut bool,
    progress: &mut JobProgress,
) -> Result<(), CopyTreeError> {
    match copy_symlink_entry(source, destination) {
        Ok(()) => {
            if is_root {
                *root_created = true;
            }
            progress.advance_items(1, Some(source));
            Ok(())
        }
        Err(IpcError::SystemFsConflict) if is_root => Err(CopyTreeError::RootAlreadyExists),
        Err(error) => Err(CopyTreeError::Failed {
            error,
            root_created: *root_created,
        }),
    }
}

/// Iteratively copies a single file, symlink, or directory subtree without following symlinks.
fn copy_tree_no_follow(
    source_root: &Path,
    destination_root: &Path,
    context: &mut TransferContext<'_>,
) -> Result<(), CopyTreeError> {
    let mut stack = vec![(
        source_root.to_path_buf(),
        destination_root.to_path_buf(),
        true,
    )];
    let mut operations = 0_usize;
    let mut root_created = false;

    while let Some((source, destination, is_root)) = stack.pop() {
        if let Err(error) = check_not_cancelled(context.cancel_flag) {
            return Err(CopyTreeError::Failed {
                error,
                root_created,
            });
        }
        operations = operations.saturating_add(1);
        if operations > MAX_TREE_OPERATIONS {
            return Err(CopyTreeError::Failed {
                error: IpcError::SystemFsOperationFailed,
                root_created,
            });
        }

        let metadata = fs::symlink_metadata(&source)
            .map_sysfs_io()
            .map_err(|error| CopyTreeError::Failed {
                error,
                root_created,
            })?;
        let file_type = metadata.file_type();
        if file_type.is_symlink() {
            copy_symlink_node(
                &source,
                &destination,
                is_root,
                &mut root_created,
                context.progress,
            )?;
        } else if file_type.is_file() {
            copy_file_node(&source, &destination, is_root, &mut root_created, context)?;
        } else if file_type.is_dir() {
            copy_directory_node(
                &source,
                &destination,
                is_root,
                &mut root_created,
                operations,
                &mut stack,
                context,
            )?;
        } else {
            return Err(CopyTreeError::Failed {
                error: IpcError::SystemFsUnsupported,
                root_created,
            });
        }
    }
    Ok(())
}

/// Enqueues immediate children of `verified_source` onto the iterative copy stack with cancellation
/// and operation-cap checks.
fn enqueue_directory_copy_children(
    verified_source: &VerifiedDirectory,
    destination_directory: &Path,
    cancel_flag: &AtomicBool,
    operations: usize,
    stack: &mut Vec<(PathBuf, PathBuf, bool)>,
) -> Result<(), IpcError> {
    let entries = verified_source.read_dir()?;
    for entry_result in entries {
        check_not_cancelled(cancel_flag)?;
        verified_source.verify_path_unchanged()?;
        if operations.saturating_add(stack.len()) >= MAX_TREE_OPERATIONS {
            return Err(IpcError::SystemFsOperationFailed);
        }
        let entry = entry_result.map_sysfs_io()?;
        let file_name = entry.file_name();
        stack.push((
            verified_source.child_logical_path(&file_name),
            destination_directory.join(file_name),
            false,
        ));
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
    context: &mut TransferContext<'_>,
) -> Result<SystemFsBatchOutcomeDto, IpcError> {
    let items_before = context.progress.items_done();
    let bytes_before = context.progress.bytes_done();
    let planned_subtree = if context.progress.is_enabled() {
        let mut scan_items = 0_u64;
        let mut scan_bytes = 0_u64;
        let mut silent_scan = JobProgress::disabled();
        let scanned = prescan_tree_entry(
            source,
            MAX_TREE_OPERATIONS,
            context.cancel_flag,
            &mut scan_items,
            &mut scan_bytes,
            &mut silent_scan,
        )?;
        if let Some((subtree_items, subtree_bytes)) = scanned {
            context
                .progress
                .add_dynamic_totals(subtree_items.saturating_sub(1), subtree_bytes);
        }
        scanned
    } else {
        None
    };

    let staged_path = match stage_copy_in_sibling_temp(source, destination_root, "move", context) {
        Ok(path) => path,
        Err(error) => {
            if let Some(backup) = backup_path {
                let _ = fs::rename(backup, destination);
            }
            if let Some((planned_items, planned_bytes)) = planned_subtree {
                let done_items = context.progress.items_done().saturating_sub(items_before);
                let done_bytes = context.progress.bytes_done().saturating_sub(bytes_before);
                context.progress.reconcile_untransferred_entry(
                    planned_items.saturating_sub(done_items),
                    planned_bytes.saturating_sub(done_bytes),
                );
            }
            return match error {
                IpcError::SystemFsJobCancelled => Err(IpcError::SystemFsJobCancelled),
                other => Ok(error_outcome(raw_source, &other)),
            };
        }
    };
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
    let mut silent_cleanup = JobProgress::disabled();
    match remove_entry_no_follow(source, context.cancel_flag, &mut silent_cleanup) {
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
    context: &mut TransferContext<'_>,
) -> Result<SystemFsBatchOutcomeDto, IpcError> {
    let source = match validate_system_path(raw_source) {
        Ok(path) => path,
        Err(error) => {
            context
                .progress
                .advance_items_with_label(1, Some(raw_source));
            return Ok(error_outcome(raw_source, &error));
        }
    };
    if is_filesystem_root(&source) {
        context.progress.advance_items(1, Some(&source));
        return Ok(error_outcome(raw_source, &IpcError::SystemFsInvalidPath));
    }
    let Some(file_name) = source.file_name().and_then(|name| name.to_str()) else {
        context.progress.advance_items(1, Some(&source));
        return Ok(error_outcome(raw_source, &IpcError::SystemFsInvalidPath));
    };
    if is_path_same_or_descendant(&source, canonical_destination) {
        context.progress.advance_items(1, Some(&source));
        return Ok(error_outcome(raw_source, &IpcError::SystemFsInvalidPath));
    }
    if let Err(io_error) = fs::symlink_metadata(&source) {
        context.progress.advance_items(1, Some(&source));
        return Ok(error_outcome(raw_source, &map_io_error(&io_error)));
    }

    let planned =
        match resolve_transfer_destination(&source, destination_root, file_name, conflict_policy) {
            Ok(plan) => plan,
            Err(error) => {
                context.progress.advance_items(1, Some(&source));
                return Ok(error_outcome(raw_source, &error));
            }
        };

    match planned {
        PlannedTransferTarget::Skip => {
            context.progress.advance_items(1, Some(&source));
            Ok(skipped_outcome(raw_source))
        }
        PlannedTransferTarget::Direct(destination) => {
            if paths_refer_to_same_entry(&source, &destination) {
                context.progress.advance_items(1, Some(&source));
                return Ok(ok_outcome(raw_source, &destination));
            }
            match fs::rename(&source, &destination) {
                Ok(()) => {
                    context.progress.advance_items(1, Some(&source));
                    Ok(ok_outcome(raw_source, &destination))
                }
                Err(io_error) if is_cross_device_error(&io_error) => move_cross_device_staged(
                    raw_source,
                    &source,
                    &destination,
                    destination_root,
                    None,
                    context,
                ),
                Err(io_error) => {
                    context.progress.advance_items(1, Some(&source));
                    Ok(error_outcome(raw_source, &map_io_error(&io_error)))
                }
            }
        }
        PlannedTransferTarget::OverwriteExisting(destination) => {
            move_overwrite_with_backup(raw_source, &source, &destination, destination_root, context)
        }
    }
}

/// Moves `source` over an existing non-directory `destination`, backing up `destination` first.
fn move_overwrite_with_backup(
    raw_source: &str,
    source: &Path,
    destination: &Path,
    destination_root: &Path,
    context: &mut TransferContext<'_>,
) -> Result<SystemFsBatchOutcomeDto, IpcError> {
    if paths_refer_to_same_entry(source, destination) {
        context.progress.advance_items(1, Some(source));
        return Ok(ok_outcome(raw_source, destination));
    }
    if let Err(io_error) = fs::symlink_metadata(source) {
        context.progress.advance_items(1, Some(source));
        return Ok(error_outcome(raw_source, &map_io_error(&io_error)));
    }
    let backup_path = match allocate_sibling_temp_path(destination_root, "backup") {
        Ok(path) => path,
        Err(error) => {
            context.progress.advance_items(1, Some(source));
            return Ok(error_outcome(raw_source, &error));
        }
    };
    if let Err(io_error) = fs::rename(destination, &backup_path) {
        context.progress.advance_items(1, Some(source));
        return Ok(error_outcome(raw_source, &map_io_error(&io_error)));
    }

    match fs::rename(source, destination) {
        Ok(()) => {
            remove_path_best_effort(&backup_path);
            context.progress.advance_items(1, Some(source));
            Ok(ok_outcome(raw_source, destination))
        }
        Err(io_error) if is_cross_device_error(&io_error) => move_cross_device_staged(
            raw_source,
            source,
            destination,
            destination_root,
            Some(&backup_path),
            context,
        ),
        Err(io_error) => {
            let _ = fs::rename(&backup_path, destination);
            context.progress.advance_items(1, Some(source));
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

/// Runs a bounded non-symlink pre-scan over `source_paths` returning total items, total bytes,
/// and per-source `(items, bytes)` pairs, or `Ok(None)` when exceeding [`MAX_TREE_OPERATIONS`].
fn prescan_copy_sources(
    source_paths: &[String],
    cancel_flag: &AtomicBool,
    progress: &mut JobProgress,
) -> Result<Option<CopyPrescanPlan>, IpcError> {
    prescan_copy_sources_with_limit(source_paths, cancel_flag, progress, MAX_TREE_OPERATIONS)
}

/// Runs a bounded non-symlink pre-scan over `source_paths` capped at `max_entries`.
fn prescan_copy_sources_with_limit(
    source_paths: &[String],
    cancel_flag: &AtomicBool,
    progress: &mut JobProgress,
    max_entries: usize,
) -> Result<Option<CopyPrescanPlan>, IpcError> {
    progress.begin_scanning();
    let mut per_source = Vec::with_capacity(source_paths.len());
    let mut discovered_items = 0_u64;
    let mut discovered_bytes = 0_u64;
    let mut remaining_budget = max_entries;

    for raw_source in source_paths {
        check_not_cancelled(cancel_flag)?;
        let Ok(source) = validate_system_path(raw_source) else {
            if remaining_budget == 0 {
                return Ok(None);
            }
            remaining_budget = remaining_budget.saturating_sub(1);
            discovered_items = discovered_items.saturating_add(1);
            per_source.push((1, 0));
            continue;
        };
        let Some((items, bytes)) = prescan_tree_entry(
            &source,
            remaining_budget,
            cancel_flag,
            &mut discovered_items,
            &mut discovered_bytes,
            progress,
        )?
        else {
            return Ok(None);
        };
        let consumed = usize::try_from(items).unwrap_or(remaining_budget);
        remaining_budget = remaining_budget.saturating_sub(consumed);
        per_source.push((items, bytes));
    }
    Ok(Some(CopyPrescanPlan {
        per_source,
        total_bytes: discovered_bytes,
        total_items: discovered_items,
    }))
}

/// Removes a temporary staging or backup path on a best-effort basis without following symlinks.
fn remove_path_best_effort(path: &Path) {
    let never_cancelled = AtomicBool::new(false);
    let mut silent = JobProgress::disabled();
    let _ = remove_entry_no_follow(path, &never_cancelled, &mut silent);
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
        )?)),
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

/// Stages a complete copy of `source` into an unpredictable newly created sibling path under
/// `destination_root`, retrying on atomic root-creation collisions without deleting pre-existing entries.
fn stage_copy_in_sibling_temp(
    source: &Path,
    destination_root: &Path,
    role: &str,
    context: &mut TransferContext<'_>,
) -> Result<PathBuf, IpcError> {
    for _ in 0..MAX_TEMP_ALLOCATION_ATTEMPTS {
        let staged_path = allocate_sibling_temp_path(destination_root, role)?;
        match copy_tree_no_follow(source, &staged_path, context) {
            Ok(()) => return Ok(staged_path),
            Err(CopyTreeError::RootAlreadyExists) => {}
            Err(CopyTreeError::Failed {
                error,
                root_created,
            }) => {
                if root_created {
                    remove_path_best_effort(&staged_path);
                }
                return Err(error);
            }
        }
    }
    Err(IpcError::SystemFsConflict)
}

/// Atomically swaps `staged_path` onto `destination`, preserving and restoring `destination` on failure.
fn swap_staged_over_existing(
    staged_path: &Path,
    destination: &Path,
    destination_root: &Path,
) -> Result<(), IpcError> {
    let backup_path = allocate_sibling_temp_path(destination_root, "backup")?;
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

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static TEMP_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_transfer_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-transfer-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create temp root");
        root
    }

    #[cfg(unix)]
    #[test]
    fn self_move_through_parent_symlink_is_safe_noop_preserving_file_and_symlink_leaf() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-self-move-symlink-{}-{nanos}-{sequence}",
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
            &mut JobProgress::disabled(),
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
            &mut JobProgress::disabled(),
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

    #[cfg(unix)]
    #[test]
    fn copy_and_cross_device_move_reject_unix_sockets_without_deleting_source() {
        use std::os::unix::net::UnixListener;

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = TEMP_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-special-transfer-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let source_dir = root.join("src");
        let destination_dir = root.join("dst");
        fs::create_dir_all(&source_dir).expect("create src");
        fs::create_dir_all(&destination_dir).expect("create dst");

        let keep_file = source_dir.join("keep.txt");
        fs::write(&keep_file, "precious").expect("write keep.txt");
        let socket_path = source_dir.join("ipc.sock");
        let _listener = UnixListener::bind(&socket_path).expect("bind unix socket");
        let cancel = AtomicBool::new(false);

        let socket_copy_outcomes = copy_entries(
            &[socket_path.to_string_lossy().into_owned()],
            destination_dir.to_str().expect("utf8 dst"),
            ConflictPolicy::Fail,
            &cancel,
            &mut JobProgress::disabled(),
        )
        .expect("copy_entries on socket returns outcome");
        assert_eq!(
            socket_copy_outcomes[0].status, "error",
            "copying a Unix socket must fail instead of falsely reporting ok"
        );
        assert_eq!(
            socket_copy_outcomes[0].error_code.as_deref(),
            Some("system_fs_unsupported")
        );
        assert!(
            !path_exists_no_follow(&destination_dir.join("ipc.sock")),
            "failed socket copy must not create destination entry"
        );

        let tree_copy_outcomes = copy_entries(
            &[source_dir.to_string_lossy().into_owned()],
            destination_dir.to_str().expect("utf8 dst"),
            ConflictPolicy::Fail,
            &cancel,
            &mut JobProgress::disabled(),
        )
        .expect("copy_entries on directory containing socket returns outcome");
        assert_eq!(
            tree_copy_outcomes[0].status, "error",
            "copying a directory containing a Unix socket must fail"
        );
        assert_eq!(
            tree_copy_outcomes[0].error_code.as_deref(),
            Some("system_fs_unsupported")
        );

        let mut scratch_buffer = vec![0_u8; STREAM_BUFFER_BYTES];
        let mut disabled_progress = JobProgress::disabled();
        let mut move_context = TransferContext {
            cancel_flag: &cancel,
            progress: &mut disabled_progress,
            scratch_buffer: &mut scratch_buffer,
        };
        let moved_destination = destination_dir.join("moved-src");
        let move_outcome = move_cross_device_staged(
            source_dir.to_str().expect("utf8 src"),
            &source_dir,
            &moved_destination,
            &destination_dir,
            None,
            &mut move_context,
        )
        .expect("move_cross_device_staged returns outcome");
        assert_eq!(
            move_outcome.status, "error",
            "cross-device move of directory containing Unix socket must fail"
        );
        assert_eq!(
            move_outcome.error_code.as_deref(),
            Some("system_fs_unsupported")
        );
        assert!(
            path_exists_no_follow(&socket_path),
            "source Unix socket must survive failed cross-device move"
        );
        assert!(
            keep_file.is_file(),
            "source sibling file must survive failed cross-device move"
        );
        assert!(
            !path_exists_no_follow(&moved_destination),
            "destination directory must not be published on failed move"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn staged_copy_must_not_follow_temp_symlink_or_delete_colliding_staging_entry() {
        let root = unique_transfer_temp_dir("stage-bug");
        let source_directory = root.join("src").join("folder");
        let destination_directory = root.join("dst");
        let victim_directory = root.join("victim");
        fs::create_dir_all(&source_directory).expect("create src folder");
        fs::create_dir_all(&destination_directory).expect("create dst");
        fs::create_dir_all(&victim_directory).expect("create victim");
        fs::write(source_directory.join("payload.txt"), "injected").expect("write payload");
        fs::write(destination_directory.join("folder"), "existing-file")
            .expect("write existing file");

        let process_id = std::process::id();
        let start = TEMP_TRANSFER_COUNTER.load(Ordering::Relaxed);
        for sequence in start..start + 16 {
            let link = destination_directory.join(format!(
                "{TRANSFER_TEMP_PREFIX}copy-{process_id}-{sequence}.tmp"
            ));
            std::os::unix::fs::symlink(&victim_directory, &link).expect("plant symlink");
        }
        let cancel = AtomicBool::new(false);
        let _ = copy_entries(
            &[source_directory.to_string_lossy().into_owned()],
            destination_directory.to_str().expect("utf8 dst"),
            ConflictPolicy::Overwrite,
            &cancel,
            &mut JobProgress::disabled(),
        );
        assert!(
            !victim_directory.join("payload.txt").exists(),
            "copy must never write into symlinked victim_dir"
        );

        let source_file = root.join("src").join("doc.txt");
        fs::write(&source_file, "new").expect("write source file");
        fs::write(destination_directory.join("doc.txt"), "old").expect("write existing doc");
        let start_second = TEMP_TRANSFER_COUNTER.load(Ordering::Relaxed);
        let mut planted = Vec::new();
        for sequence in start_second..start_second + 16 {
            let pre_existing = destination_directory.join(format!(
                "{TRANSFER_TEMP_PREFIX}copy-{process_id}-{sequence}.tmp"
            ));
            fs::create_dir_all(&pre_existing).expect("create planted dir");
            fs::write(pre_existing.join("precious.txt"), "keep").expect("write precious");
            planted.push(pre_existing);
        }
        let _ = copy_entries(
            &[source_file.to_string_lossy().into_owned()],
            destination_directory.to_str().expect("utf8 dst"),
            ConflictPolicy::Overwrite,
            &cancel,
            &mut JobProgress::disabled(),
        );
        assert!(
            planted
                .iter()
                .all(|directory| directory.join("precious.txt").is_file()),
            "copy overwrite must never delete a pre-existing colliding staging directory"
        );
        assert_eq!(
            fs::read_to_string(destination_directory.join("doc.txt"))
                .expect("read overwritten doc"),
            "new"
        );

        let direct_symlink = destination_directory.join("direct-link-target");
        std::os::unix::fs::symlink(&victim_directory, &direct_symlink)
            .expect("create direct symlink");
        let mut scratch_buffer = vec![0_u8; STREAM_BUFFER_BYTES];
        let mut disabled_progress = JobProgress::disabled();
        let mut direct_context = TransferContext {
            cancel_flag: &cancel,
            progress: &mut disabled_progress,
            scratch_buffer: &mut scratch_buffer,
        };
        let direct_result =
            copy_tree_no_follow(&source_directory, &direct_symlink, &mut direct_context);
        assert!(
            matches!(direct_result, Err(CopyTreeError::RootAlreadyExists)),
            "copy_tree_no_follow must fail atomically with RootAlreadyExists on symlinked dir target"
        );
        assert!(
            !victim_directory.join("payload.txt").exists(),
            "direct copy_tree_no_follow must never write through symlinked target directory"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn copy_and_move_entries_report_not_found_for_missing_source_in_target_dir() {
        let root = unique_transfer_temp_dir("missing-self");
        let missing = root.join("does-not-exist.txt");
        let cancel = AtomicBool::new(false);

        for policy in [
            ConflictPolicy::Fail,
            ConflictPolicy::Overwrite,
            ConflictPolicy::Rename,
            ConflictPolicy::Skip,
        ] {
            let copy_outcomes = copy_entries(
                &[missing.to_string_lossy().into_owned()],
                root.to_str().expect("utf8 root"),
                policy,
                &cancel,
                &mut JobProgress::disabled(),
            )
            .expect("copy_entries returns outcome");
            assert_eq!(copy_outcomes[0].status, "error", "policy={policy:?}");
            assert_eq!(
                copy_outcomes[0].error_code.as_deref(),
                Some("system_fs_not_found"),
                "policy={policy:?}"
            );

            let move_outcomes = move_entries(
                &[missing.to_string_lossy().into_owned()],
                root.to_str().expect("utf8 root"),
                policy,
                &cancel,
                &mut JobProgress::disabled(),
            )
            .expect("move_entries returns outcome");
            assert_eq!(move_outcomes[0].status, "error", "policy={policy:?}");
            assert_eq!(
                move_outcomes[0].error_code.as_deref(),
                Some("system_fs_not_found"),
                "policy={policy:?}"
            );
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn failed_direct_directory_copy_must_not_leave_partial_destination_tree() {
        use std::os::unix::net::UnixListener;

        let root = unique_transfer_temp_dir("partial-copy");
        let source_directory = root.join("src");
        let destination_directory = root.join("dst");
        fs::create_dir_all(&source_directory).expect("create src");
        fs::create_dir_all(&destination_directory).expect("create dst");
        fs::write(source_directory.join("keep.txt"), "data").expect("write keep.txt");
        let _listener =
            UnixListener::bind(source_directory.join("ipc.sock")).expect("bind unix socket");

        let cancel = AtomicBool::new(false);
        let outcomes = copy_entries(
            &[source_directory.to_string_lossy().into_owned()],
            destination_directory.to_str().expect("utf8 dst"),
            ConflictPolicy::Fail,
            &cancel,
            &mut JobProgress::disabled(),
        )
        .expect("copy_entries returns outcome");
        assert_eq!(outcomes[0].status, "error");
        assert_eq!(
            outcomes[0].error_code.as_deref(),
            Some("system_fs_unsupported")
        );
        assert!(
            !path_exists_no_follow(&destination_directory.join("src")),
            "failed direct copy must not leave partial directory at destination"
        );

        let cancelled = AtomicBool::new(true);
        let cancelled_result = copy_entries(
            &[source_directory
                .join("keep.txt")
                .to_string_lossy()
                .into_owned()],
            destination_directory.to_str().expect("utf8 dst"),
            ConflictPolicy::Fail,
            &cancelled,
            &mut JobProgress::disabled(),
        );
        assert!(matches!(
            cancelled_result,
            Err(IpcError::SystemFsJobCancelled)
        ));
        assert!(
            !path_exists_no_follow(&destination_directory.join("keep.txt")),
            "cancelled direct copy must not leave partial file at destination"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn cross_device_move_and_prescan_cap_fallback_emit_consistent_progress() {
        use std::sync::{Arc, Mutex};
        use std::time::Duration;

        use super::super::dto::{SystemFsJobOperation, SystemFsJobPhase, SystemFsJobProgressDto};

        let root = unique_transfer_temp_dir("exdev-progress");
        let source_dir = root.join("src-tree");
        let destination_dir = root.join("dst");
        fs::create_dir_all(&source_dir).expect("create src-tree");
        fs::create_dir_all(&destination_dir).expect("create dst");

        let payload_a = vec![b'a'; STREAM_BUFFER_BYTES + 4_096];
        let payload_b = vec![b'b'; 2_048];
        fs::write(source_dir.join("big.bin"), &payload_a).expect("write big.bin");
        fs::write(source_dir.join("small.bin"), &payload_b).expect("write small.bin");
        let expected_bytes = u64::try_from(payload_a.len() + payload_b.len()).expect("bytes u64");

        // 1. Pre-scan cap overflow degrades cleanly to Ok(None) indeterminate without failing.
        let cancel = AtomicBool::new(false);
        let cap_events: Arc<Mutex<Vec<SystemFsJobProgressDto>>> = Arc::new(Mutex::new(Vec::new()));
        let cap_sink = Arc::clone(&cap_events);
        let mut cap_progress = JobProgress::for_test(
            "files-plugin",
            "copy-cap",
            SystemFsJobOperation::Copy,
            Duration::ZERO,
            Arc::new(move |event| cap_sink.lock().expect("lock").push(event)),
        );
        let capped = prescan_copy_sources_with_limit(
            &[source_dir.to_string_lossy().into_owned()],
            &cancel,
            &mut cap_progress,
            2,
        )
        .expect("cap overflow must return Ok(None), not Err");
        assert!(
            capped.is_none(),
            "3-entry tree (dir + 2 files) must return None when pre-scan cap is 2"
        );

        // 2. Cross-device staged move dynamically expands totals and streams determinate chunks.
        let move_events: Arc<Mutex<Vec<SystemFsJobProgressDto>>> = Arc::new(Mutex::new(Vec::new()));
        let move_sink = Arc::clone(&move_events);
        let mut move_progress = JobProgress::for_test(
            "files-plugin",
            "move-exdev",
            SystemFsJobOperation::Move,
            Duration::ZERO,
            Arc::new(move |event| move_sink.lock().expect("lock").push(event)),
        );
        move_progress.begin_running(Some(1), None);

        let mut scratch_buffer = vec![0_u8; STREAM_BUFFER_BYTES];
        let mut context = TransferContext {
            cancel_flag: &cancel,
            progress: &mut move_progress,
            scratch_buffer: &mut scratch_buffer,
        };
        let moved_destination = destination_dir.join("src-tree");
        let outcome = move_cross_device_staged(
            source_dir.to_str().expect("utf8 src"),
            &source_dir,
            &moved_destination,
            &destination_dir,
            None,
            &mut context,
        )
        .expect("cross-device move succeeds");
        assert_eq!(outcome.status, "ok");
        move_progress.finish(&Ok::<(), IpcError>(()));

        let recorded = move_events.lock().expect("lock").clone();
        assert_eq!(recorded[0].phase, SystemFsJobPhase::Running);
        assert_eq!(recorded[0].items_total, Some(1));
        assert_eq!(recorded[0].bytes_total, None);
        assert!(
            recorded
                .iter()
                .any(|event| event.phase == SystemFsJobPhase::Running
                    && event.bytes_done > 0
                    && event.bytes_done < expected_bytes),
            "multi-chunk cross-device move must stream intermediate byte progress"
        );
        let last = recorded.last().expect("final event");
        assert_eq!(last.phase, SystemFsJobPhase::Completed);
        assert!(!last.indeterminate);
        assert_eq!(last.items_done, 3);
        assert_eq!(last.items_total, Some(3));
        assert_eq!(last.bytes_done, expected_bytes);
        assert_eq!(last.bytes_total, Some(expected_bytes));
        assert!(!source_dir.exists());
        assert!(moved_destination.join("big.bin").is_file());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn copy_direct_staged_rejects_existing_destination_without_clobbering_or_leaking_temp() {
        let root = unique_transfer_temp_dir("direct-no-clobber");
        let source_directory = root.join("src");
        let destination_directory = root.join("dst");
        fs::create_dir_all(&source_directory).expect("create src");
        fs::create_dir_all(&destination_directory).expect("create dst");

        let source_file = source_directory.join("report.txt");
        let destination_file = destination_directory.join("report.txt");
        fs::write(&source_file, "incoming-copy").expect("write source");
        fs::write(&destination_file, "existing-sentinel").expect("write destination");

        let cancel = AtomicBool::new(false);
        let mut scratch_buffer = vec![0_u8; STREAM_BUFFER_BYTES];
        let mut progress = JobProgress::disabled();
        let mut context = TransferContext {
            cancel_flag: &cancel,
            progress: &mut progress,
            scratch_buffer: &mut scratch_buffer,
        };
        let outcome = copy_direct_staged(
            source_file.to_str().expect("utf8 source"),
            &source_file,
            &destination_file,
            &destination_directory,
            &mut context,
        )
        .expect("copy_direct_staged returns batch outcome");
        assert_eq!(outcome.status, "error");
        assert_eq!(outcome.error_code.as_deref(), Some("system_fs_conflict"));
        assert_eq!(
            fs::read_to_string(&destination_file).expect("read destination"),
            "existing-sentinel"
        );
        let remaining_entries: Vec<String> = fs::read_dir(&destination_directory)
            .expect("read dst")
            .map(|entry| {
                entry
                    .expect("dir entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert_eq!(remaining_entries, vec!["report.txt"]);

        let _ = fs::remove_dir_all(&root);
    }
}
