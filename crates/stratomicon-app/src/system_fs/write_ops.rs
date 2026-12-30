// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Direct desktop System-FS mutations: create file/directory, rename, permanent delete
//! (with Windows directory symlink/junction safety), and POSIX executable bit toggling (`system_fs:write`).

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
#[cfg(unix)]
use super::shared::open_verified_regular_file;
use super::shared::{
    build_system_fs_entry, check_not_cancelled, generate_temp_entropy_token, is_filesystem_root,
    map_io_error, open_verified_directory, path_exists_no_follow, paths_refer_to_same_entry,
    validate_existing_target_dir, validate_single_segment, validate_system_path,
    verify_directory_identity, DirectoryIdentity, MapSystemFsIo, VerifiedDirectory,
    MAX_BATCH_PATHS, MAX_TREE_OPERATIONS,
};

/// Monotonic sequence counter guaranteeing unique temporary sibling names during two-step case renames.
static TEMP_RENAME_COUNTER: AtomicU64 = AtomicU64::new(1);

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
    remove_entry_no_follow_with_limit(root, cancel_flag, MAX_TREE_OPERATIONS)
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

/// Removes immediate files/symlinks via a verified open directory handle and enqueues child
/// directories onto the post-order delete stack while enforcing `max_operations` bounds.
fn enqueue_directory_delete_children(
    verified_directory: &VerifiedDirectory,
    cancel_flag: &AtomicBool,
    max_operations: usize,
    operations: &mut usize,
    stack: &mut Vec<DeleteStackItem>,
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
            remove_leaf_or_symlink(&child_io_path, child_type)?;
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

/// Iteratively removes a file, symlink, or directory subtree bounded by `max_operations` without
/// following symlinks or traversing swapped directories.
fn remove_entry_no_follow_with_limit(
    root: &Path,
    cancel_flag: &AtomicBool,
    max_operations: usize,
) -> Result<(), IpcError> {
    let root_metadata = fs::symlink_metadata(root).map_sysfs_io()?;
    let root_type = root_metadata.file_type();
    if is_non_traversable_leaf(root_type) {
        return remove_leaf_or_symlink(root, root_type);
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
        let _ = remove_entry_no_follow(&work, &cancel);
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
            remove_entry_no_follow_with_limit(&exact_directory, &cancel, leaf_limit).is_ok(),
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
        let result = remove_entry_no_follow_with_limit(&overflow_directory, &cancel, leaf_limit);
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
        let wide_result = remove_entry_no_follow_with_limit(&wide_directory, &cancel, 5);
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
            remove_entry_no_follow_with_limit(&exact_directory, &cancel, 4).is_ok(),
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
}
