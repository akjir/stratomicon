// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Contained vault folder move, rename, case-sensitivity collision, and safe deletion operations.

use std::fs::{self, FileType};
use std::io::{Error as IoError, ErrorKind};
#[cfg(windows)]
use std::os::windows::fs::FileTypeExt;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_library::extract_relative_file_name;

use crate::error::CoreError;
use crate::fs_util::rename_with_retry;
use crate::runtime::RelativeFolderPath;

use super::ops::{ensure_contained_target_parent, verify_contained_target_parent_readonly};
use super::types::ResolvedFolderRename;

/// Deletes a contained non-symlink vault folder (`recursive = false` rejects non-empty folders).
///
/// Never follows symlinks during recursive deletion (removes symlink entries themselves).
///
/// # Errors
///
/// Returns [`CoreError`] when the folder is missing, symlinked, non-empty (when `!recursive`), or I/O fails.
pub(crate) fn delete_contained_vault_folder(
    canonical_root: &Path,
    vault_root: &Path,
    folder_path: &RelativeFolderPath,
    recursive: bool,
) -> Result<(), CoreError> {
    let (source_absolute, _) =
        resolve_contained_vault_folder(canonical_root, vault_root, folder_path)?;
    if !recursive {
        if fs::read_dir(&source_absolute)?.next().is_some() {
            return Err(CoreError::FolderNotEmpty);
        }
        fs::remove_dir(&source_absolute)?;
        return Ok(());
    }
    remove_directory_tree_no_follow(&source_absolute)
}

/// Validates source containment, creates missing target parents safely, and rejects target collisions
/// before moving a folder anywhere inside `vault_root`.
///
/// # Errors
///
/// Returns [`CoreError::FolderMoveIntoSelf`], [`CoreError::FolderNotFound`],
/// [`CoreError::FolderAlreadyExists`], [`CoreError::TargetPathIsFile`],
/// [`CoreError::InvalidRelativeFolderPath`], or [`CoreError::Io`].
pub(crate) fn prepare_contained_folder_move(
    canonical_root: &Path,
    vault_root: &Path,
    source_folder: &RelativeFolderPath,
    target_folder: &RelativeFolderPath,
) -> Result<ResolvedFolderRename, CoreError> {
    if is_folder_descendant_with_case(
        target_folder.as_str(),
        source_folder.as_str(),
        cfg!(windows),
    ) {
        return Err(CoreError::FolderMoveIntoSelf);
    }
    let (source_absolute, canonical_source) =
        resolve_contained_vault_folder(canonical_root, vault_root, source_folder)?;
    let target_absolute = vault_root.join(target_folder.as_str());
    if source_folder == target_folder {
        return Ok(ResolvedFolderRename {
            is_case_only_same_dir: false,
            source_absolute,
            target_absolute,
        });
    }

    ensure_contained_target_parent(canonical_root, vault_root, target_folder.as_str())?;
    let Some(target_parent) = target_absolute.parent() else {
        return Err(CoreError::InvalidRelativeFolderPath);
    };
    let source_name = extract_relative_file_name(source_folder.as_str());
    let target_name = extract_relative_file_name(target_folder.as_str());
    let same_parent = source_absolute
        .parent()
        .and_then(|parent| fs::canonicalize(parent).ok())
        == fs::canonicalize(target_parent).ok();
    let is_case_only_same_dir = if same_parent {
        inspect_direct_folder_rename_target(
            &canonical_source,
            source_name,
            target_name,
            &target_absolute,
        )?
    } else {
        match fs::symlink_metadata(&target_absolute) {
            Ok(metadata) => return Err(classify_file_type_conflict(metadata.file_type())),
            Err(error) if error.kind() == ErrorKind::NotFound => false,
            Err(error) => return Err(CoreError::Io(error)),
        }
    };
    ensure_no_case_insensitive_sibling_conflict(target_parent, &canonical_source, target_name)?;

    Ok(ResolvedFolderRename {
        is_case_only_same_dir,
        source_absolute,
        target_absolute,
    })
}

/// Validates source containment and checks for exact or case-insensitive sibling conflicts before
/// renaming a folder inside `vault_root`.
///
/// # Errors
///
/// Returns [`CoreError::FolderNotFound`], [`CoreError::FolderAlreadyExists`],
/// [`CoreError::TargetPathIsFile`], [`CoreError::InvalidRelativeFolderPath`], or [`CoreError::Io`].
pub(crate) fn prepare_contained_folder_rename(
    canonical_root: &Path,
    vault_root: &Path,
    source_folder: &RelativeFolderPath,
    target_folder: &RelativeFolderPath,
) -> Result<ResolvedFolderRename, CoreError> {
    let (source_absolute, canonical_source) =
        resolve_contained_vault_folder(canonical_root, vault_root, source_folder)?;
    let target_absolute = vault_root.join(target_folder.as_str());
    if source_folder == target_folder {
        return Ok(ResolvedFolderRename {
            is_case_only_same_dir: false,
            source_absolute,
            target_absolute,
        });
    }

    let Some(parent_directory) = source_absolute.parent() else {
        return Err(CoreError::InvalidRelativeFolderPath);
    };
    let source_name = extract_relative_file_name(source_folder.as_str());
    let target_name = extract_relative_file_name(target_folder.as_str());
    let is_case_only_same_dir = inspect_direct_folder_rename_target(
        &canonical_source,
        source_name,
        target_name,
        &target_absolute,
    )?;
    ensure_no_case_insensitive_sibling_conflict(parent_directory, &canonical_source, target_name)?;

    Ok(ResolvedFolderRename {
        is_case_only_same_dir,
        source_absolute,
        target_absolute,
    })
}

/// Renames a verified directory on disk, using a reversible two-step sibling rename for case-only
/// renames on case-insensitive filesystems.
///
/// # Errors
///
/// Returns [`CoreError::FolderNotFound`], [`CoreError::FolderAlreadyExists`],
/// [`CoreError::TargetPathIsFile`], [`CoreError::InvalidRelativeFolderPath`], or [`CoreError::Io`].
pub(crate) fn rename_directory_on_disk(
    source_absolute: &Path,
    target_absolute: &Path,
    use_two_step_case_rename: bool,
) -> Result<(), CoreError> {
    if !use_two_step_case_rename {
        return rename_with_retry(source_absolute, target_absolute)
            .map_err(|error| map_folder_rename_io_error(error, target_absolute));
    }

    let Some(parent_directory) = source_absolute.parent() else {
        return Err(CoreError::InvalidRelativeFolderPath);
    };
    let temporary_path = allocate_temp_folder_rename_path(parent_directory)?;
    rename_with_retry(source_absolute, &temporary_path)
        .map_err(|error| map_folder_rename_io_error(error, target_absolute))?;
    if let Err(error) = rename_with_retry(&temporary_path, target_absolute) {
        let _ = rename_with_retry(&temporary_path, source_absolute);
        return Err(map_folder_rename_io_error(error, target_absolute));
    }
    Ok(())
}

/// Validates folder deletion preconditions without modifying disk (`recursive = false` rejects non-empty folders).
///
/// # Errors
///
/// Returns [`CoreError::FolderNotFound`], [`CoreError::FolderNotEmpty`],
/// [`CoreError::InvalidRelativeFolderPath`], or [`CoreError::Io`].
pub(crate) fn verify_delete_folder_preconditions(
    canonical_root: &Path,
    vault_root: &Path,
    folder_path: &RelativeFolderPath,
    recursive: bool,
) -> Result<(), CoreError> {
    let (source_absolute, _) =
        resolve_contained_vault_folder(canonical_root, vault_root, folder_path)?;
    if !recursive && fs::read_dir(&source_absolute)?.next().is_some() {
        return Err(CoreError::FolderNotEmpty);
    }
    Ok(())
}

/// Validates folder move preconditions without creating missing target parent directories on disk.
///
/// # Errors
///
/// Returns [`CoreError::FolderMoveIntoSelf`], [`CoreError::FolderNotFound`],
/// [`CoreError::FolderAlreadyExists`], [`CoreError::TargetPathIsFile`],
/// [`CoreError::InvalidRelativeFolderPath`], or [`CoreError::Io`].
pub(crate) fn verify_folder_move_preconditions_without_mkdir(
    canonical_root: &Path,
    vault_root: &Path,
    source_folder: &RelativeFolderPath,
    target_folder: &RelativeFolderPath,
) -> Result<(), CoreError> {
    if is_folder_descendant_with_case(
        target_folder.as_str(),
        source_folder.as_str(),
        cfg!(windows),
    ) {
        return Err(CoreError::FolderMoveIntoSelf);
    }
    let (source_absolute, canonical_source) =
        resolve_contained_vault_folder(canonical_root, vault_root, source_folder)?;
    if source_folder == target_folder {
        return Ok(());
    }

    verify_contained_target_parent_readonly(canonical_root, vault_root, target_folder.as_str())
        .map_err(|error| match error {
            CoreError::InvalidRelativeVaultPath => CoreError::InvalidRelativeFolderPath,
            other => other,
        })?;
    let target_absolute = vault_root.join(target_folder.as_str());
    let Some(target_parent) = target_absolute.parent() else {
        return Err(CoreError::InvalidRelativeFolderPath);
    };
    if fs::symlink_metadata(target_parent).is_err() {
        return Ok(());
    }
    let source_name = extract_relative_file_name(source_folder.as_str());
    let target_name = extract_relative_file_name(target_folder.as_str());
    let same_parent = source_absolute
        .parent()
        .and_then(|parent| fs::canonicalize(parent).ok())
        == fs::canonicalize(target_parent).ok();
    if same_parent {
        let _ = inspect_direct_folder_rename_target(
            &canonical_source,
            source_name,
            target_name,
            &target_absolute,
        )?;
    } else {
        match fs::symlink_metadata(&target_absolute) {
            Ok(metadata) => return Err(classify_file_type_conflict(metadata.file_type())),
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(CoreError::Io(error)),
        }
    }
    ensure_no_case_insensitive_sibling_conflict(target_parent, &canonical_source, target_name)
}

/// Allocates a non-existent hidden temporary sibling path for two-step case-only folder renames.
fn allocate_temp_folder_rename_path(parent_directory: &Path) -> Result<PathBuf, CoreError> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    for attempt in 0..32_u32 {
        let candidate =
            parent_directory.join(format!(".stratomicon-folder-rename-{stamp}-{attempt}"));
        match fs::symlink_metadata(&candidate) {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(candidate),
            Ok(_) => {}
            Err(error) => return Err(CoreError::Io(error)),
        }
    }
    Err(CoreError::FolderAlreadyExists)
}

/// Maps an existing target entry's [`FileType`] into a specific folder-rename conflict error.
fn classify_file_type_conflict(file_type: FileType) -> CoreError {
    if file_type.is_symlink() {
        CoreError::InvalidRelativeFolderPath
    } else if file_type.is_dir() {
        CoreError::FolderAlreadyExists
    } else if file_type.is_file() {
        CoreError::TargetPathIsFile
    } else {
        CoreError::InvalidRelativeFolderPath
    }
}

/// Removes direct non-directory children and symlinks (including Windows directory symlinks and
/// NTFS junctions) of `directory` and queues real subdirectories onto `stack`.
fn enqueue_directory_children_for_removal(
    directory: &Path,
    stack: &mut Vec<(PathBuf, bool)>,
) -> Result<(), CoreError> {
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let path = entry.path();
        let file_type = entry.file_type()?;
        if is_non_traversable_leaf(file_type) {
            remove_leaf_or_symlink(&path, file_type)?;
        } else {
            stack.push((path, false));
        }
    }
    Ok(())
}

/// Returns true when `candidate` lies strictly beneath `ancestor` on a `/` boundary,
/// optionally folding ASCII case for case-insensitive filesystems such as Windows NTFS.
fn is_folder_descendant_with_case(
    candidate: &str,
    ancestor: &str,
    ignore_ascii_case: bool,
) -> bool {
    if !ignore_ascii_case {
        return candidate
            .strip_prefix(ancestor)
            .is_some_and(|remainder| remainder.starts_with('/'));
    }
    let Some((prefix, remainder)) = candidate.split_at_checked(ancestor.len()) else {
        return false;
    };
    prefix.eq_ignore_ascii_case(ancestor) && remainder.starts_with('/')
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
fn remove_leaf_or_symlink(path: &Path, file_type: FileType) -> Result<(), CoreError> {
    if is_windows_symlink_dir(file_type) {
        fs::remove_dir(path)?;
    } else {
        fs::remove_file(path)?;
    }
    Ok(())
}

/// Rejects any distinct sibling in `parent_directory` whose name matches `target_name` case-insensitively.
fn ensure_no_case_insensitive_sibling_conflict(
    parent_directory: &Path,
    canonical_source: &Path,
    target_name: &str,
) -> Result<(), CoreError> {
    let target_lower = target_name.to_lowercase();
    for entry_result in fs::read_dir(parent_directory)? {
        let entry = entry_result?;
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if name_str.to_lowercase() != target_lower {
            continue;
        }
        if fs::canonicalize(entry.path()).ok().as_deref() == Some(canonical_source) {
            continue;
        }
        return Err(classify_file_type_conflict(entry.file_type()?));
    }
    Ok(())
}

/// Inspects `target_absolute` directly and returns whether it is the same directory differing only in case.
fn inspect_direct_folder_rename_target(
    canonical_source: &Path,
    source_name: &str,
    target_name: &str,
    target_absolute: &Path,
) -> Result<bool, CoreError> {
    let target_metadata = match fs::symlink_metadata(target_absolute) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if target_metadata.file_type().is_symlink() {
        return Err(CoreError::InvalidRelativeFolderPath);
    }
    let is_case_only_same_dir = source_name != target_name
        && source_name.to_lowercase() == target_name.to_lowercase()
        && fs::canonicalize(target_absolute).ok().as_deref() == Some(canonical_source);
    if is_case_only_same_dir {
        return Ok(true);
    }
    Err(classify_file_type_conflict(target_metadata.file_type()))
}

/// Translates OS rename errors into typed folder-rename conflict or missing-folder errors.
fn map_folder_rename_io_error(error: IoError, target_absolute: &Path) -> CoreError {
    if error.kind() == ErrorKind::NotFound {
        return CoreError::FolderNotFound;
    }
    if error.kind() == ErrorKind::AlreadyExists {
        return fs::symlink_metadata(target_absolute)
            .map_or(CoreError::FolderAlreadyExists, |metadata| {
                classify_file_type_conflict(metadata.file_type())
            });
    }
    CoreError::Io(error)
}

/// Iteratively removes a directory tree without ever following symbolic links.
fn remove_directory_tree_no_follow(root: &Path) -> Result<(), CoreError> {
    let mut stack = vec![(root.to_path_buf(), false)];
    while let Some((current, visited)) = stack.pop() {
        if visited {
            fs::remove_dir(&current)?;
            continue;
        }
        stack.push((current.clone(), true));
        enqueue_directory_children_for_removal(&current, &mut stack)?;
    }
    Ok(())
}

/// Resolves an existing non-symlink directory strictly contained inside `canonical_root`.
fn resolve_contained_vault_folder(
    canonical_root: &Path,
    vault_root: &Path,
    folder_path: &RelativeFolderPath,
) -> Result<(PathBuf, PathBuf), CoreError> {
    let mut current = vault_root.to_path_buf();
    for segment in folder_path.as_str().split('/') {
        current.push(segment);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(CoreError::InvalidRelativeFolderPath);
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Err(CoreError::FolderNotFound);
            }
            Err(error) => return Err(CoreError::Io(error)),
        }
    }

    let canonical_folder = fs::canonicalize(&current)?;
    if !canonical_folder.starts_with(canonical_root)
        || canonical_folder == canonical_root
        || !canonical_folder.is_dir()
    {
        return Err(CoreError::InvalidRelativeFolderPath);
    }
    Ok((current, canonical_folder))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_folder_descendant_with_case_detects_case_sensitive_and_windows_self_moves() {
        assert!(is_folder_descendant_with_case(
            "projects/sub",
            "projects",
            false
        ));
        assert!(is_folder_descendant_with_case(
            "projects/sub/deep",
            "projects",
            false
        ));
        assert!(!is_folder_descendant_with_case(
            "PROJECTS/sub",
            "projects",
            false
        ));
        assert!(!is_folder_descendant_with_case(
            "projects-two/sub",
            "projects",
            false
        ));
        assert!(!is_folder_descendant_with_case(
            "projects", "projects", false
        ));

        assert!(is_folder_descendant_with_case(
            "PROJECTS/sub",
            "projects",
            true
        ));
        assert!(is_folder_descendant_with_case(
            "Projects/Sub/Deep",
            "projects/sub",
            true
        ));
        assert!(!is_folder_descendant_with_case(
            "PROJECTS-two/sub",
            "projects",
            true
        ));
        assert!(!is_folder_descendant_with_case(
            "PROJECTS", "projects", true
        ));
        assert!(!is_folder_descendant_with_case("pro", "projects", true));
        assert!(!is_folder_descendant_with_case("ä/sub", "a", true));
    }
}
