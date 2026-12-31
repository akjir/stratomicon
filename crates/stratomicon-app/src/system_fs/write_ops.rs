// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Direct desktop System-FS mutations: create file/directory, rename, permanent delete
//! (with Windows directory symlink/junction safety), and POSIX executable bit toggling (`system_fs:write`).

use std::fs::{self, FileType, OpenOptions};
#[cfg(windows)]
use std::io::ErrorKind;
#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, PermissionsExt};
#[cfg(windows)]
use std::os::windows::fs::FileTypeExt;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use crate::error::IpcError;
#[cfg(target_os = "linux")]
use crate::fs_open_flags::apply_nofollow_path_open_flags;
use crate::fs_open_flags::is_symlink_or_reparse_point;

use super::dto::{
    SystemFsCreateSymlinkOptionsDto, SystemFsEntryDto, SystemFsPermissionsOptionsDto,
};
use super::jobs::JobProgress;
#[cfg(unix)]
use super::shared::open_verified_regular_file;
use super::shared::{
    build_system_fs_entry, check_not_cancelled, generate_temp_entropy_token, is_filesystem_root,
    map_io_error, open_verified_directory, path_exists_no_follow, paths_refer_to_same_entry,
    prescan_tree_entry, publish_file_no_overwrite, validate_existing_target_dir,
    validate_single_segment, validate_symlink_target, validate_system_path,
    verify_directory_identity, DirectoryIdentity, MapSystemFsIo, VerifiedDirectory,
    MAX_BATCH_PATHS, MAX_TREE_OPERATIONS,
};

/// Monotonic sequence counter guaranteeing unique temporary sibling names during two-step case renames.
static TEMP_RENAME_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Post-order iterative permission update item pairing a directory path with its traversal phase.
enum ChmodStackItem {
    /// Previously verified directory ready for permission update after all children were processed.
    ApplyDirectory {
        identity: DirectoryIdentity,
        path: PathBuf,
    },
    /// Directory not yet opened or enumerated; must be verified before updating children.
    Expand(PathBuf),
}

/// Post-order iterative deletion work item pairing a directory path with its traversal phase.
enum DeleteStackItem {
    /// Directory not yet opened or enumerated; must be verified before reading children.
    Expand(PathBuf),
    /// Previously verified directory ready for `fs::remove_dir` after all children were deleted.
    Remove {
        identity: DirectoryIdentity,
        path: PathBuf,
    },
}

/// Validated permission update plan derived from [`SystemFsPermissionsOptionsDto`].
#[derive(Clone, Copy, Debug)]
struct PermissionChangePlan {
    #[cfg(unix)]
    dir_mode: Option<u32>,
    #[cfg(unix)]
    file_mode: Option<u32>,
    readonly: Option<bool>,
    recursive: bool,
}

impl PermissionChangePlan {
    /// Validates permission options and enforces platform-specific POSIX vs Windows rules.
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::SystemFsInvalidPath`] for invalid/conflicting options or
    /// [`IpcError::SystemFsUnsupported`] when POSIX modes are requested on non-Unix platforms.
    fn from_options(options: &SystemFsPermissionsOptionsDto) -> Result<Self, IpcError> {
        if options.mode.is_none() && options.readonly.is_none() {
            return Err(IpcError::SystemFsInvalidPath);
        }
        if options.mode.is_some() && options.readonly.is_some() {
            return Err(IpcError::SystemFsInvalidPath);
        }
        if options.mode.is_some_and(|bits| bits > 0o777)
            || options.file_mode.is_some_and(|bits| bits > 0o777)
        {
            return Err(IpcError::SystemFsInvalidPath);
        }
        if options.file_mode.is_some() && (!options.recursive || options.mode.is_none()) {
            return Err(IpcError::SystemFsInvalidPath);
        }
        #[cfg(not(unix))]
        if options.mode.is_some() || options.file_mode.is_some() {
            return Err(IpcError::SystemFsUnsupported);
        }
        Ok(Self {
            #[cfg(unix)]
            dir_mode: options.mode,
            #[cfg(unix)]
            file_mode: options.file_mode.or(options.mode),
            readonly: options.readonly,
            recursive: options.recursive,
        })
    }
}

/// Validated Windows target-kind hint for symbolic link creation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum SymlinkTargetKind {
    Auto,
    Directory,
    File,
}

impl SymlinkTargetKind {
    /// Parses an optional wire target-kind token (`"auto"`, `"file"`, `"directory"`).
    ///
    /// # Errors
    ///
    /// Returns [`IpcError::SystemFsInvalidPath`] for unrecognized tokens.
    fn parse(raw: Option<&str>) -> Result<Self, IpcError> {
        let Some(token) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
            return Ok(Self::Auto);
        };
        match token {
            "auto" => Ok(Self::Auto),
            "directory" => Ok(Self::Directory),
            "file" => Ok(Self::File),
            _ => Err(IpcError::SystemFsInvalidPath),
        }
    }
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

/// Creates a new symbolic link under `parent_path` without overwriting existing entries.
///
/// # Errors
///
/// Returns [`IpcError`] when paths, `name`, `target_path`, or options are invalid, the link
/// already exists, or OS symlink creation fails.
pub(super) fn create_symlink(
    parent_path: &str,
    name: &str,
    target_path: &str,
    options: &SystemFsCreateSymlinkOptionsDto,
) -> Result<SystemFsEntryDto, IpcError> {
    let parent = validate_existing_target_dir(parent_path)?;
    let segment = validate_single_segment(name)?;
    let target = validate_symlink_target(target_path)?;
    let target_kind = SymlinkTargetKind::parse(options.target_kind.as_deref())?;
    let link_path = parent.join(segment);
    if path_exists_no_follow(&link_path) {
        return Err(IpcError::SystemFsConflict);
    }
    create_platform_symlink(&parent, &target, &link_path, target_kind)?;
    build_system_fs_entry(&link_path, false)
}

/// Permanently deletes files, symlinks, and directory subtrees without following symlinks.
///
/// # Errors
///
/// Returns [`IpcError`] when any path is invalid, a root directory, missing, cancelled, or I/O fails.
pub(super) fn delete_permanently(
    paths: &[String],
    cancel_flag: &AtomicBool,
    progress: &mut JobProgress,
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

    if progress.is_enabled() {
        match prescan_delete_targets(&validated, cancel_flag, progress)? {
            Some((total_items, total_bytes)) => {
                progress.begin_running(Some(total_items), Some(total_bytes));
            }
            None => progress.begin_running(None, None),
        }
    }

    for target in validated {
        check_not_cancelled(cancel_flag)?;
        remove_entry_no_follow(&target, cancel_flag, progress)?;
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
    progress: &mut JobProgress,
) -> Result<(), IpcError> {
    remove_entry_no_follow_with_limit(root, cancel_flag, MAX_TREE_OPERATIONS, progress)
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
        publish_file_no_overwrite(&source, &target)?;
    }
    build_system_fs_entry(&target, true)
}

/// Performs a two-step sibling rename (`source -> temp -> target`) with rollback so case-only
/// renames succeed on case-insensitive filesystems such as Windows NTFS without colliding.
pub(super) fn rename_via_temp_sibling(
    parent: &Path,
    source: &Path,
    target: &Path,
) -> Result<(), IpcError> {
    let process_id = process::id();
    let mut temporary_path = None;
    for _ in 0..64_u32 {
        let sequence = TEMP_RENAME_COUNTER.fetch_add(1, Ordering::Relaxed);
        let entropy = generate_temp_entropy_token(sequence);
        let candidate = parent.join(format!(
            ".stratomicon-rename-{process_id}-{entropy:016x}-{sequence}.tmp"
        ));
        if !path_exists_no_follow(&candidate) {
            temporary_path = Some(candidate);
            break;
        }
    }
    let temporary_path = temporary_path.ok_or(IpcError::SystemFsConflict)?;
    fs::rename(source, &temporary_path).map_sysfs_io()?;
    if let Err(error) = fs::rename(&temporary_path, target) {
        let _ = fs::rename(&temporary_path, source);
        return Err(map_io_error(&error));
    }
    Ok(())
}

/// Toggles POSIX executable bits (owner plus permission classes holding read access) on Unix
/// using a verified file handle; returns unsupported on Windows.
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
    let file = open_verified_regular_file(&path)?;
    let opened_metadata = file.metadata().map_sysfs_io()?;
    let mut permissions = opened_metadata.permissions();
    let mode = permissions.mode();
    let execute_mask = 0o100 | ((mode & 0o444) >> 2);
    let updated_mode = if executable {
        mode | execute_mask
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

/// Updates file or directory permissions without following symlinks, supporting full 9-bit POSIX
/// modes on Linux, Windows read-only attributes, and bounded cancelable recursive directory trees.
///
/// # Errors
///
/// Returns [`IpcError`] on unsupported platform options, invalid/symlink path, cancellation, cap
/// overflow, or permission failure.
pub(super) fn set_permissions(
    raw_path: &str,
    options: &SystemFsPermissionsOptionsDto,
    cancel_flag: &AtomicBool,
) -> Result<SystemFsEntryDto, IpcError> {
    set_permissions_with_limit(raw_path, options, cancel_flag, MAX_TREE_OPERATIONS)
}

/// Updates permissions on a verified non-symlink directory without following symlinks.
#[cfg(unix)]
fn apply_directory_permissions_no_follow(
    path: &Path,
    expected_identity: Option<DirectoryIdentity>,
    plan: PermissionChangePlan,
) -> Result<(), IpcError> {
    match open_verified_directory(path) {
        Ok(verified_directory) => {
            if let Some(expected) = expected_identity {
                if verified_directory.identity() != expected {
                    return Err(IpcError::SystemFsInvalidPath);
                }
            }
            let existing_metadata = verified_directory.metadata()?;
            let updated_mode = compute_unix_updated_mode(
                existing_metadata.permissions().mode(),
                plan.dir_mode,
                plan.readonly,
            );
            verified_directory.set_permissions(fs::Permissions::from_mode(updated_mode))
        }
        #[cfg(target_os = "linux")]
        Err(IpcError::SystemFsOperationFailed) => apply_linux_opath_permissions(
            path,
            true,
            expected_identity,
            plan.dir_mode,
            plan.readonly,
        ),
        Err(error) => Err(error),
    }
}

/// Updates Windows read-only attribute on a verified non-symlink directory.
#[cfg(not(unix))]
fn apply_directory_permissions_no_follow(
    path: &Path,
    _expected_identity: Option<DirectoryIdentity>,
    plan: PermissionChangePlan,
) -> Result<(), IpcError> {
    apply_windows_readonly_no_follow(path, true, plan.readonly)
}

/// Updates permissions on a verified non-symlink regular file without following symlinks.
#[cfg(unix)]
fn apply_file_permissions_no_follow(
    path: &Path,
    plan: PermissionChangePlan,
) -> Result<(), IpcError> {
    match open_verified_regular_file(path) {
        Ok(file) => {
            let opened_metadata = file.metadata().map_sysfs_io()?;
            let mut permissions = opened_metadata.permissions();
            let updated_mode =
                compute_unix_updated_mode(permissions.mode(), plan.file_mode, plan.readonly);
            permissions.set_mode(updated_mode);
            file.set_permissions(permissions).map_sysfs_io()
        }
        #[cfg(target_os = "linux")]
        Err(IpcError::SystemFsOperationFailed) => {
            apply_linux_opath_permissions(path, false, None, plan.file_mode, plan.readonly)
        }
        Err(error) => Err(error),
    }
}

/// Updates Windows read-only attribute on a verified non-symlink regular file.
#[cfg(not(unix))]
fn apply_file_permissions_no_follow(
    path: &Path,
    plan: PermissionChangePlan,
) -> Result<(), IpcError> {
    apply_windows_readonly_no_follow(path, false, plan.readonly)
}

/// Recovers permissions on an unreadable (`0o000`) regular file or directory on Linux using an
/// `O_PATH | O_NOFOLLOW` descriptor verified by `(dev, ino)` and `/proc/self/fd/<fd>`.
#[cfg(target_os = "linux")]
fn apply_linux_opath_permissions(
    path: &Path,
    expect_dir: bool,
    expected_identity: Option<DirectoryIdentity>,
    target_mode: Option<u32>,
    readonly: Option<bool>,
) -> Result<(), IpcError> {
    let link_metadata = fs::symlink_metadata(path).map_sysfs_io()?;
    let matches_kind = if expect_dir {
        link_metadata.is_dir()
    } else {
        link_metadata.is_file()
    };
    if is_symlink_or_reparse_point(&link_metadata) || !matches_kind {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let mut open_options = OpenOptions::new();
    open_options.read(true);
    if !apply_nofollow_path_open_flags(&mut open_options) {
        return Err(IpcError::SystemFsOperationFailed);
    }
    let handle = open_options.open(path).map_sysfs_io()?;
    let opened_metadata = handle.metadata().map_sysfs_io()?;
    let opened_matches_kind = if expect_dir {
        opened_metadata.is_dir()
    } else {
        opened_metadata.is_file()
    };
    if is_symlink_or_reparse_point(&opened_metadata)
        || !opened_matches_kind
        || opened_metadata.dev() != link_metadata.dev()
        || opened_metadata.ino() != link_metadata.ino()
        || expected_identity.is_some_and(|expected| !expected.matches_metadata(&opened_metadata))
    {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let updated_mode =
        compute_unix_updated_mode(opened_metadata.permissions().mode(), target_mode, readonly);
    let proc_fd_path = PathBuf::from(format!("/proc/self/fd/{}", handle.as_raw_fd()));
    fs::set_permissions(&proc_fd_path, fs::Permissions::from_mode(updated_mode)).map_sysfs_io()
}

/// Applies recursive permission updates in post-order across a verified directory tree.
fn apply_recursive_permissions(
    root: &Path,
    plan: PermissionChangePlan,
    cancel_flag: &AtomicBool,
    max_operations: usize,
) -> Result<(), IpcError> {
    let mut stack = vec![ChmodStackItem::Expand(root.to_path_buf())];
    let mut operations = 0_usize;

    while let Some(item) = stack.pop() {
        check_not_cancelled(cancel_flag)?;
        operations = operations.saturating_add(1);
        if operations > max_operations {
            return Err(IpcError::SystemFsOperationFailed);
        }
        match item {
            ChmodStackItem::ApplyDirectory { identity, path } => {
                apply_directory_permissions_no_follow(&path, Some(identity), plan)?;
            }
            ChmodStackItem::Expand(current) => {
                let verified_directory = open_verified_directory(&current)?;
                let identity = verified_directory.identity();
                stack.push(ChmodStackItem::ApplyDirectory {
                    identity,
                    path: current,
                });
                enqueue_directory_chmod_children(
                    &verified_directory,
                    plan,
                    cancel_flag,
                    max_operations,
                    &mut operations,
                    &mut stack,
                )?;
            }
        }
    }
    Ok(())
}

/// Updates Windows `FILE_ATTRIBUTE_READONLY` on a verified non-symlink file or directory.
#[cfg(not(unix))]
fn apply_windows_readonly_no_follow(
    path: &Path,
    expect_dir: bool,
    readonly: Option<bool>,
) -> Result<(), IpcError> {
    let Some(readonly_flag) = readonly else {
        return Err(IpcError::SystemFsInvalidPath);
    };
    let link_metadata = fs::symlink_metadata(path).map_sysfs_io()?;
    let matches_kind = if expect_dir {
        link_metadata.is_dir()
    } else {
        link_metadata.is_file()
    };
    if is_symlink_or_reparse_point(&link_metadata) || !matches_kind {
        return Err(IpcError::SystemFsInvalidPath);
    }
    let mut permissions = link_metadata.permissions();
    permissions.set_readonly(readonly_flag);
    fs::set_permissions(path, permissions).map_sysfs_io()
}

/// Computes the target 9-bit POSIX mode from explicit `target_mode` or `readonly` fallback.
#[cfg(unix)]
const fn compute_unix_updated_mode(
    existing_mode: u32,
    target_mode: Option<u32>,
    readonly: Option<bool>,
) -> u32 {
    if let Some(bits) = target_mode {
        return bits & 0o777;
    }
    match readonly {
        Some(true) => (existing_mode & 0o777) & !0o222,
        Some(false) => (existing_mode & 0o777) | 0o200,
        None => existing_mode & 0o777,
    }
}

/// Creates a Unix symbolic link without following or validating existence of `target`.
#[cfg(unix)]
fn create_platform_symlink(
    parent: &Path,
    target: &Path,
    link_path: &Path,
    target_kind: SymlinkTargetKind,
) -> Result<(), IpcError> {
    let _ = (parent, target_kind);
    std::os::unix::fs::symlink(target, link_path).map_sysfs_io()
}

/// Creates a Windows file or directory symbolic link selecting `symlink_dir` vs `symlink_file`.
#[cfg(windows)]
fn create_platform_symlink(
    parent: &Path,
    target: &Path,
    link_path: &Path,
    target_kind: SymlinkTargetKind,
) -> Result<(), IpcError> {
    let use_directory_symlink = match target_kind {
        SymlinkTargetKind::Directory => true,
        SymlinkTargetKind::File => false,
        SymlinkTargetKind::Auto => {
            let resolved = if target.is_absolute() {
                target.to_path_buf()
            } else {
                parent.join(target)
            };
            fs::metadata(&resolved).is_ok_and(|metadata| metadata.is_dir())
        }
    };
    if use_directory_symlink {
        std::os::windows::fs::symlink_dir(target, link_path).map_sysfs_io()
    } else {
        std::os::windows::fs::symlink_file(target, link_path).map_sysfs_io()
    }
}

/// Applies file permissions to immediate children of a verified directory and enqueues child
/// directories while enforcing `max_operations` bounds and skipping symlinks.
fn enqueue_directory_chmod_children(
    verified_directory: &VerifiedDirectory,
    plan: PermissionChangePlan,
    cancel_flag: &AtomicBool,
    max_operations: usize,
    operations: &mut usize,
    stack: &mut Vec<ChmodStackItem>,
) -> Result<(), IpcError> {
    let entries = verified_directory.read_dir()?;
    for entry_result in entries {
        check_not_cancelled(cancel_flag)?;
        verified_directory.verify_path_unchanged()?;
        let entry = entry_result.map_sysfs_io()?;
        let file_name = entry.file_name();
        let child_io_path = verified_directory.child_io_path(&file_name);
        let metadata = fs::symlink_metadata(&child_io_path).map_sysfs_io()?;
        if is_symlink_or_reparse_point(&metadata) {
            continue;
        }
        if metadata.is_dir() {
            if operations.saturating_add(stack.len()) >= max_operations {
                return Err(IpcError::SystemFsOperationFailed);
            }
            stack.push(ChmodStackItem::Expand(
                verified_directory.child_logical_path(&file_name),
            ));
        } else if metadata.is_file() {
            *operations = operations.saturating_add(1);
            if *operations > max_operations {
                return Err(IpcError::SystemFsOperationFailed);
            }
            apply_file_permissions_no_follow(&child_io_path, plan)?;
        }
    }
    Ok(())
}

/// Removes immediate files/symlinks via a verified open directory handle and enqueues child
/// directories onto the post-order delete stack while enforcing `max_operations` bounds.
fn enqueue_directory_delete_children(
    verified_directory: &VerifiedDirectory,
    cancel_flag: &AtomicBool,
    max_operations: usize,
    operations: &mut usize,
    stack: &mut Vec<DeleteStackItem>,
    progress: &mut JobProgress,
) -> Result<(), IpcError> {
    let entries = verified_directory.read_dir()?;
    for entry_result in entries {
        check_not_cancelled(cancel_flag)?;
        verified_directory.verify_path_unchanged()?;
        let entry = entry_result.map_sysfs_io()?;
        let file_name = entry.file_name();
        let child_io_path = verified_directory.child_io_path(&file_name);
        let metadata = fs::symlink_metadata(&child_io_path).map_sysfs_io()?;
        let child_type = metadata.file_type();
        if is_non_traversable_leaf(child_type) {
            *operations = operations.saturating_add(1);
            if *operations > max_operations {
                return Err(IpcError::SystemFsOperationFailed);
            }
            let leaf_bytes = if child_type.is_file() {
                metadata.len()
            } else {
                0
            };
            remove_leaf_or_symlink(&child_io_path, child_type)?;
            progress.advance_items_and_bytes_with_path(1, leaf_bytes, || {
                verified_directory.child_logical_path(&file_name)
            });
        } else {
            if operations.saturating_add(stack.len()) >= max_operations {
                return Err(IpcError::SystemFsOperationFailed);
            }
            stack.push(DeleteStackItem::Expand(
                verified_directory.child_logical_path(&file_name),
            ));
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

/// Scans validated permanent-delete targets without following symlinks up to [`MAX_TREE_OPERATIONS`].
fn prescan_delete_targets(
    targets: &[PathBuf],
    cancel_flag: &AtomicBool,
    progress: &mut JobProgress,
) -> Result<Option<(u64, u64)>, IpcError> {
    progress.begin_scanning();
    let mut discovered_items = 0_u64;
    let mut discovered_bytes = 0_u64;
    let mut remaining_budget = MAX_TREE_OPERATIONS;

    for target in targets {
        check_not_cancelled(cancel_flag)?;
        let Some((items, _)) = prescan_tree_entry(
            target,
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
    }
    Ok(Some((discovered_items, discovered_bytes)))
}

/// Iteratively removes a file, symlink, or directory subtree bounded by `max_operations` without
/// following symlinks or traversing swapped directories.
fn remove_entry_no_follow_with_limit(
    root: &Path,
    cancel_flag: &AtomicBool,
    max_operations: usize,
    progress: &mut JobProgress,
) -> Result<(), IpcError> {
    let root_metadata = fs::symlink_metadata(root).map_sysfs_io()?;
    let root_type = root_metadata.file_type();
    if is_non_traversable_leaf(root_type) {
        let leaf_bytes = if root_type.is_file() {
            root_metadata.len()
        } else {
            0
        };
        remove_leaf_or_symlink(root, root_type)?;
        progress.advance_items_and_bytes(1, leaf_bytes, Some(root));
        return Ok(());
    }

    let mut stack = vec![DeleteStackItem::Expand(root.to_path_buf())];
    let mut operations = 0_usize;

    while let Some(item) = stack.pop() {
        check_not_cancelled(cancel_flag)?;
        operations = operations.saturating_add(1);
        if operations > max_operations {
            return Err(IpcError::SystemFsOperationFailed);
        }
        match item {
            DeleteStackItem::Remove { identity, path } => {
                verify_directory_identity(&path, identity)?;
                fs::remove_dir(&path).map_sysfs_io()?;
                progress.advance_items(1, Some(&path));
            }
            DeleteStackItem::Expand(current) => {
                let verified_directory = open_verified_directory(&current)?;
                let identity = verified_directory.identity();
                stack.push(DeleteStackItem::Remove {
                    identity,
                    path: current,
                });
                enqueue_directory_delete_children(
                    &verified_directory,
                    cancel_flag,
                    max_operations,
                    &mut operations,
                    &mut stack,
                    progress,
                )?;
            }
        }
    }
    Ok(())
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

/// Updates permissions on a verified file or directory under an explicit `max_operations` cap.
fn set_permissions_with_limit(
    raw_path: &str,
    options: &SystemFsPermissionsOptionsDto,
    cancel_flag: &AtomicBool,
    max_operations: usize,
) -> Result<SystemFsEntryDto, IpcError> {
    let path = validate_system_path(raw_path)?;
    let plan = PermissionChangePlan::from_options(options)?;
    check_not_cancelled(cancel_flag)?;

    let root_metadata = fs::symlink_metadata(&path).map_sysfs_io()?;
    if is_symlink_or_reparse_point(&root_metadata) {
        return Err(IpcError::SystemFsInvalidPath);
    }
    if root_metadata.is_dir() {
        if plan.recursive {
            apply_recursive_permissions(&path, plan, cancel_flag, max_operations)?;
        } else {
            apply_directory_permissions_no_follow(&path, None, plan)?;
        }
        return build_system_fs_entry(&path, true);
    }
    if !root_metadata.is_file() {
        return Err(IpcError::SystemFsInvalidPath);
    }
    apply_file_permissions_no_follow(&path, plan)?;
    build_system_fs_entry(&path, false)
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

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicU64;
    #[cfg(unix)]
    use std::sync::Arc;
    #[cfg(unix)]
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static WRITE_OPS_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_write_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after epoch")
            .as_nanos();
        let sequence = WRITE_OPS_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-write-ops-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&root).expect("create temp dir");
        root
    }

    #[cfg(unix)]
    #[test]
    fn remove_entry_no_follow_must_not_traverse_sibling_swapped_to_symlink() {
        use std::os::unix::fs::symlink;

        let root = unique_write_temp_dir("del-toctou");
        let outside = root.join("outside");
        let work = root.join("work");
        let aside = root.join("aside");
        fs::create_dir_all(&outside).expect("create outside");
        fs::create_dir_all(&aside).expect("create aside");
        let precious = outside.join("precious.txt");
        fs::write(&precious, "do-not-delete").expect("write precious");

        let first_branch = work.join("dir_a");
        let second_branch = work.join("dir_b");
        fs::create_dir_all(&first_branch).expect("create dir_a");
        fs::create_dir_all(&second_branch).expect("create dir_b");
        for directory in [&first_branch, &second_branch] {
            for index in 0..400_u32 {
                fs::write(directory.join(format!("f-{index}.txt")), "x").expect("seed file");
            }
        }

        let stop = Arc::new(AtomicBool::new(false));
        let stop_background = Arc::clone(&stop);
        let first_branch_background = first_branch.clone();
        let second_branch_background = second_branch.clone();
        let outside_background = outside.clone();
        let aside_background = aside.clone();
        let swapper = thread::spawn(move || {
            while !stop_background.load(Ordering::Relaxed) {
                let first_started =
                    fs::read_dir(&first_branch_background).map_or(0, Iterator::count) < 400;
                let second_started =
                    fs::read_dir(&second_branch_background).map_or(0, Iterator::count) < 400;
                if first_started && !second_started {
                    if fs::rename(&second_branch_background, aside_background.join("b")).is_ok() {
                        let _ = symlink(&outside_background, &second_branch_background);
                    }
                    break;
                }
                if second_started && !first_started {
                    if fs::rename(&first_branch_background, aside_background.join("a")).is_ok() {
                        let _ = symlink(&outside_background, &first_branch_background);
                    }
                    break;
                }
            }
        });

        let cancel = AtomicBool::new(false);
        let _ = remove_entry_no_follow(&work, &cancel, &mut JobProgress::disabled());
        stop.store(true, Ordering::Relaxed);
        swapper.join().expect("join swapper");

        assert!(
            precious.is_file(),
            "outside/precious.txt must survive symlink swap during recursive delete"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn remove_entry_no_follow_enforces_max_tree_operations_for_leaf_files() {
        assert_eq!(MAX_TREE_OPERATIONS, 100_000);
        let root = unique_write_temp_dir("del-cap");
        let leaf_limit = 22_usize;
        let cancel = AtomicBool::new(false);

        let exact_directory = root.join("exact");
        fs::create_dir_all(&exact_directory).expect("create exact dir");
        // Expand (1) + 20 regular leaf files (20) + remove_dir (1) = 22 operations.
        for index in 0..20_usize {
            fs::write(exact_directory.join(format!("f-{index}")), b"").expect("write exact leaf");
        }
        assert!(
            remove_entry_no_follow_with_limit(
                &exact_directory,
                &cancel,
                leaf_limit,
                &mut JobProgress::disabled(),
            )
            .is_ok(),
            "deleting exact operation budget of leaf files must succeed"
        );
        assert!(!path_exists_no_follow(&exact_directory));

        let overflow_directory = root.join("overflow");
        fs::create_dir_all(&overflow_directory).expect("create overflow dir");
        // Expand (1) + 21 regular leaf files (21) + remove_dir (1) = 23 > 22 operations.
        for index in 0..21_usize {
            fs::write(overflow_directory.join(format!("f-{index}")), b"")
                .expect("write overflow leaf");
        }
        let result = remove_entry_no_follow_with_limit(
            &overflow_directory,
            &cancel,
            leaf_limit,
            &mut JobProgress::disabled(),
        );
        let _ = fs::remove_dir_all(&root);
        assert!(
            matches!(result, Err(IpcError::SystemFsOperationFailed)),
            "deleting > limit leaf files must stop at cap, got: {result:?}"
        );
    }

    #[test]
    fn remove_entry_no_follow_with_limit_caps_wide_subdirectory_stack_and_permits_exact_fit() {
        let root = unique_write_temp_dir("del-wide-cap");
        let wide_directory = root.join("wide");
        fs::create_dir_all(&wide_directory).expect("create wide dir");
        for index in 0..10_usize {
            fs::create_dir(wide_directory.join(format!("sub-{index}"))).expect("create subdir");
        }

        let cancel = AtomicBool::new(false);
        let wide_result = remove_entry_no_follow_with_limit(
            &wide_directory,
            &cancel,
            5,
            &mut JobProgress::disabled(),
        );
        assert!(
            matches!(wide_result, Err(IpcError::SystemFsOperationFailed)),
            "wide directory exceeding operation/stack cap must fail immediately, got: {wide_result:?}"
        );

        let exact_directory = root.join("exact");
        fs::create_dir_all(&exact_directory).expect("create exact dir");
        fs::write(exact_directory.join("one.txt"), "1").expect("write one");
        fs::write(exact_directory.join("two.txt"), "2").expect("write two");
        // Expand (1) + 2 leaf files (2) + remove_dir (1) = 4 operations.
        assert!(
            remove_entry_no_follow_with_limit(
                &exact_directory,
                &cancel,
                4,
                &mut JobProgress::disabled(),
            )
            .is_ok(),
            "exact operation limit must succeed"
        );
        assert!(!path_exists_no_follow(&exact_directory));

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn open_verified_directory_rejects_symlinks_and_regular_files() {
        use std::os::unix::fs::symlink;

        let root = unique_write_temp_dir("verified-dir");
        let real_directory = root.join("real");
        let regular_file = root.join("file.txt");
        let symlink_directory = root.join("link-dir");
        fs::create_dir_all(&real_directory).expect("create real dir");
        fs::write(&regular_file, "payload").expect("write file");
        symlink(&real_directory, &symlink_directory).expect("create dir symlink");

        assert!(open_verified_directory(&real_directory).is_ok());
        assert!(
            matches!(
                open_verified_directory(&symlink_directory),
                Err(IpcError::SystemFsInvalidPath)
            ),
            "symlink to directory must be rejected"
        );
        assert!(
            matches!(
                open_verified_directory(&regular_file),
                Err(IpcError::SystemFsInvalidPath)
            ),
            "regular file must be rejected"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_via_temp_sibling_uses_entropy_and_avoids_predictable_temp_collisions() {
        let root = unique_write_temp_dir("rename-entropy");
        let source = root.join("readme.txt");
        let target = root.join("README.txt");
        fs::write(&source, "important").expect("write source");

        let process_id = process::id();
        let start = TEMP_RENAME_COUNTER.load(Ordering::Relaxed);
        let mut planted = Vec::new();
        for sequence in start..start + 16 {
            let predictable = root.join(format!(".stratomicon-rename-{process_id}-{sequence}.tmp"));
            fs::write(&predictable, "pre-existing").expect("plant predictable sibling");
            planted.push(predictable);
        }

        rename_via_temp_sibling(&root, &source, &target)
            .expect("rename_via_temp_sibling must succeed with entropy-hardened temp name");
        assert_eq!(
            fs::read_to_string(&target).expect("read renamed target"),
            "important"
        );
        assert!(
            planted.iter().all(|path| path.is_file()),
            "pre-existing predictable sibling files must remain untouched"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn create_symlink_supports_absolute_relative_and_dangling_targets_and_rejects_conflicts() {
        let root = unique_write_temp_dir("create-symlink");
        let root_str = root.to_str().expect("utf8 root");
        let target_file = root.join("target.txt");
        fs::write(&target_file, "hello").expect("write target");

        let abs_link = create_symlink(
            root_str,
            "abs-link",
            target_file.to_str().expect("utf8 target"),
            &SystemFsCreateSymlinkOptionsDto::default(),
        )
        .expect("create absolute symlink");
        assert!(abs_link.is_symlink);
        assert!(!abs_link.is_dir);
        assert_eq!(
            abs_link.symlink_target.as_deref(),
            target_file.to_str(),
            "symlink_target must preserve raw target"
        );

        let rel_link = create_symlink(
            root_str,
            "rel-link",
            "../dangling/file.txt",
            &SystemFsCreateSymlinkOptionsDto {
                target_kind: Some("file".to_owned()),
            },
        )
        .expect("create relative dangling symlink");
        assert!(rel_link.is_symlink);
        assert_eq!(
            rel_link.symlink_target.as_deref(),
            Some("../dangling/file.txt")
        );

        // Colliding link path must fail with SystemFsConflict.
        assert!(matches!(
            create_symlink(
                root_str,
                "abs-link",
                "other.txt",
                &SystemFsCreateSymlinkOptionsDto::default(),
            ),
            Err(IpcError::SystemFsConflict)
        ));

        // Invalid names, targets, and target_kind values must fail with SystemFsInvalidPath.
        assert!(matches!(
            create_symlink(
                root_str,
                "bad/name",
                "target.txt",
                &SystemFsCreateSymlinkOptionsDto::default(),
            ),
            Err(IpcError::SystemFsInvalidPath)
        ));
        assert!(matches!(
            create_symlink(
                root_str,
                "bad-target",
                "has\0nul",
                &SystemFsCreateSymlinkOptionsDto::default(),
            ),
            Err(IpcError::SystemFsInvalidPath)
        ));
        assert!(matches!(
            create_symlink(
                root_str,
                "bad-kind",
                "target.txt",
                &SystemFsCreateSymlinkOptionsDto {
                    target_kind: Some("pipe".to_owned()),
                },
            ),
            Err(IpcError::SystemFsInvalidPath)
        ));

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn set_permissions_updates_files_dirs_recursive_trees_and_recovers_zero_mode_safely() {
        use std::os::unix::fs::symlink;

        let root = unique_write_temp_dir("set-permissions");
        let cancel = AtomicBool::new(false);

        let file_path = root.join("script.sh");
        fs::write(&file_path, "#!/bin/sh\n").expect("write script");
        let updated = set_permissions(
            file_path.to_str().expect("utf8 file"),
            &SystemFsPermissionsOptionsDto {
                mode: Some(0o750),
                ..SystemFsPermissionsOptionsDto::default()
            },
            &cancel,
        )
        .expect("set 0o750 on regular file");
        assert_eq!(updated.permissions_mode, Some(0o750));
        assert_eq!(updated.permissions_text.as_deref(), Some("rwxr-x---"));
        assert!(updated.is_executable);

        // Lock file down to 0o000, then recover back to 0o644 via O_PATH + /proc/self/fd on Linux.
        let locked = set_permissions(
            file_path.to_str().expect("utf8 file"),
            &SystemFsPermissionsOptionsDto {
                mode: Some(0o000),
                ..SystemFsPermissionsOptionsDto::default()
            },
            &cancel,
        )
        .expect("set 0o000 on regular file");
        assert_eq!(locked.permissions_mode, Some(0o000));
        #[cfg(target_os = "linux")]
        {
            let recovered = set_permissions(
                file_path.to_str().expect("utf8 file"),
                &SystemFsPermissionsOptionsDto {
                    mode: Some(0o644),
                    ..SystemFsPermissionsOptionsDto::default()
                },
                &cancel,
            )
            .expect("recover 0o000 regular file on Linux");
            assert_eq!(recovered.permissions_mode, Some(0o644));

            // Lock a directory to 0o000 and recover it back to 0o755 via O_PATH + /proc/self/fd.
            let locked_dir = root.join("locked-dir");
            fs::create_dir(&locked_dir).expect("create locked dir");
            let locked_dir_entry = set_permissions(
                locked_dir.to_str().expect("utf8 locked dir"),
                &SystemFsPermissionsOptionsDto {
                    mode: Some(0o000),
                    ..SystemFsPermissionsOptionsDto::default()
                },
                &cancel,
            )
            .expect("lock directory to 0o000");
            assert_eq!(locked_dir_entry.permissions_mode, Some(0o000));
            let recovered_dir = set_permissions(
                locked_dir.to_str().expect("utf8 locked dir"),
                &SystemFsPermissionsOptionsDto {
                    mode: Some(0o755),
                    ..SystemFsPermissionsOptionsDto::default()
                },
                &cancel,
            )
            .expect("recover 0o000 directory on Linux");
            assert_eq!(recovered_dir.permissions_mode, Some(0o755));
        }

        // Recursive directory permissions with post-order directory lockdown and symlink skip.
        let outside_file = root.join("outside.txt");
        fs::write(&outside_file, "keep-0600").expect("write outside");
        fs::set_permissions(&outside_file, fs::Permissions::from_mode(0o600)).expect("chmod 0600");

        let tree = root.join("tree");
        let child_dir = tree.join("sub");
        fs::create_dir_all(&child_dir).expect("create tree/sub");
        let child_file = child_dir.join("leaf.txt");
        fs::write(&child_file, "leaf").expect("write leaf");
        let inner_link = child_dir.join("outside-link");
        symlink(&outside_file, &inner_link).expect("create inner symlink");

        let tree_entry = set_permissions(
            tree.to_str().expect("utf8 tree"),
            &SystemFsPermissionsOptionsDto {
                file_mode: Some(0o444),
                job_id: None,
                mode: Some(0o555),
                readonly: None,
                recursive: true,
            },
            &cancel,
        )
        .expect("recursive post-order lockdown must succeed");
        assert_eq!(tree_entry.permissions_mode, Some(0o555));
        assert_eq!(
            fs::symlink_metadata(&child_dir)
                .expect("stat sub")
                .permissions()
                .mode()
                & 0o777,
            0o555
        );
        assert_eq!(
            fs::symlink_metadata(&child_file)
                .expect("stat leaf")
                .permissions()
                .mode()
                & 0o777,
            0o444
        );
        assert_eq!(
            fs::symlink_metadata(&outside_file)
                .expect("stat outside")
                .permissions()
                .mode()
                & 0o777,
            0o600,
            "recursive chmod must never dereference symlinks"
        );

        // Restore write bits so cleanup can delete tree cleanly.
        let restored_tree = set_permissions(
            tree.to_str().expect("utf8 tree"),
            &SystemFsPermissionsOptionsDto {
                file_mode: Some(0o644),
                job_id: None,
                mode: Some(0o755),
                readonly: None,
                recursive: true,
            },
            &cancel,
        )
        .expect("restore recursive tree permissions");
        assert_eq!(restored_tree.permissions_mode, Some(0o755));

        // Reject root symlinks, special bits (> 0o777), empty options, conflicting mode+readonly, and cap overflow.
        assert!(matches!(
            set_permissions(
                inner_link.to_str().expect("utf8 link"),
                &SystemFsPermissionsOptionsDto {
                    mode: Some(0o644),
                    ..SystemFsPermissionsOptionsDto::default()
                },
                &cancel,
            ),
            Err(IpcError::SystemFsInvalidPath)
        ));
        for invalid in [
            SystemFsPermissionsOptionsDto::default(),
            SystemFsPermissionsOptionsDto {
                mode: Some(0o4755),
                ..SystemFsPermissionsOptionsDto::default()
            },
            SystemFsPermissionsOptionsDto {
                mode: Some(0o644),
                readonly: Some(true),
                ..SystemFsPermissionsOptionsDto::default()
            },
            SystemFsPermissionsOptionsDto {
                file_mode: Some(0o644),
                mode: Some(0o755),
                recursive: false,
                ..SystemFsPermissionsOptionsDto::default()
            },
        ] {
            assert!(
                matches!(
                    set_permissions(file_path.to_str().expect("utf8 file"), &invalid, &cancel),
                    Err(IpcError::SystemFsInvalidPath)
                ),
                "expected SystemFsInvalidPath for invalid options: {invalid:?}"
            );
        }

        // Verify readonly fallback works on Unix when mode is omitted.
        let ro_entry = set_permissions(
            file_path.to_str().expect("utf8 file"),
            &SystemFsPermissionsOptionsDto {
                readonly: Some(true),
                ..SystemFsPermissionsOptionsDto::default()
            },
            &cancel,
        )
        .expect("readonly fallback true");
        assert!(ro_entry.is_readonly);

        // Verify recursive cap overflow and cancellation.
        assert!(matches!(
            set_permissions_with_limit(
                tree.to_str().expect("utf8 tree"),
                &SystemFsPermissionsOptionsDto {
                    mode: Some(0o755),
                    recursive: true,
                    ..SystemFsPermissionsOptionsDto::default()
                },
                &cancel,
                2,
            ),
            Err(IpcError::SystemFsOperationFailed)
        ));
        let cancelled = AtomicBool::new(true);
        assert!(matches!(
            set_permissions(
                file_path.to_str().expect("utf8 file"),
                &SystemFsPermissionsOptionsDto {
                    mode: Some(0o644),
                    ..SystemFsPermissionsOptionsDto::default()
                },
                &cancelled,
            ),
            Err(IpcError::SystemFsJobCancelled)
        ));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_entry_renames_regular_files_and_dirs_without_clobbering_collisions() {
        let root = unique_write_temp_dir("rename-no-clobber");
        let source_file = root.join("alpha.txt");
        let colliding_file = root.join("beta.txt");
        fs::write(&source_file, "alpha-body").expect("write alpha");
        fs::write(&colliding_file, "beta-body").expect("write beta");

        assert!(matches!(
            rename_entry(source_file.to_str().expect("utf8 alpha"), "beta.txt"),
            Err(IpcError::SystemFsConflict)
        ));
        assert_eq!(
            fs::read_to_string(&source_file).expect("read alpha"),
            "alpha-body"
        );
        assert_eq!(
            fs::read_to_string(&colliding_file).expect("read beta"),
            "beta-body"
        );

        let renamed = rename_entry(source_file.to_str().expect("utf8 alpha"), "gamma.txt")
            .expect("non-colliding file rename must succeed");
        assert_eq!(renamed.name, "gamma.txt");
        assert!(!path_exists_no_follow(&source_file));
        assert_eq!(
            fs::read_to_string(root.join("gamma.txt")).expect("read gamma"),
            "alpha-body"
        );

        let source_directory = root.join("folder-a");
        fs::create_dir(&source_directory).expect("create folder-a");
        let renamed_directory =
            rename_entry(source_directory.to_str().expect("utf8 folder"), "folder-b")
                .expect("directory rename must succeed");
        assert!(renamed_directory.is_dir);
        assert_eq!(renamed_directory.name, "folder-b");
        assert!(root.join("folder-b").is_dir());

        let _ = fs::remove_dir_all(&root);
    }
}
