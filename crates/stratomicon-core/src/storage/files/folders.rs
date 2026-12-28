// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Contained vault folder move, rename, case-sensitivity collision, and safe deletion operations.

use std::fs::{self, FileType};
use std::io::{Error as IoError, ErrorKind};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_library::{extract_relative_file_name, is_valid_relative_path_segment};

use crate::error::CoreError;
use crate::fs_util::{
    is_symlink_file_type, is_symlink_or_reparse_point, rename_with_retry,
    segments_eq_case_insensitive,
};
use crate::runtime::RelativeFolderPath;

use super::ops::{
    canonical_relative_path_with_root, ensure_contained_target_parent,
    is_strictly_contained_non_hidden_path, resolve_deepest_existing_contained_parent_readonly,
};
use super::types::{
    DiscoveredFolderCopyFile, ResolvedFolderCopyPlan, ResolvedFolderRename, MAX_COPY_FOLDER_BYTES,
    MAX_COPY_FOLDER_FILES,
};

/// Canonicalizes any existing ancestor directory segments of `target_folder` to match their true
/// on-disk casing while keeping non-existent intermediate segments and the leaf segment unchanged.
///
/// # Errors
///
/// Returns [`CoreError::InvalidRelativeFolderPath`] if the canonicalized path fails validation.
pub(crate) fn canonicalize_existing_target_folder_parent(
    canonical_root: &Path,
    vault_root: &Path,
    target_folder: &RelativeFolderPath,
) -> Result<RelativeFolderPath, CoreError> {
    let resolved = canonicalize_existing_target_parent_path(
        canonical_root,
        vault_root,
        target_folder.as_str(),
    );
    RelativeFolderPath::parse(&resolved)
}

/// Canonicalizes any existing ancestor directory segments of `relative_path` (all segments before
/// the final leaf segment) to match their true on-disk casing while keeping non-existent
/// intermediate segments and the leaf segment unchanged.
#[must_use]
pub(crate) fn canonicalize_existing_target_parent_path(
    canonical_root: &Path,
    vault_root: &Path,
    relative_path: &str,
) -> String {
    canonicalize_target_parent_segments(canonical_root, vault_root, relative_path, |_, _| None)
}

/// Test-only Unix helper that canonicalizes existing ancestor directory segments while simulating
/// case-insensitive parent directory resolution when the exact-case segment is absent on disk.
#[cfg(all(test, unix))]
#[must_use]
pub(crate) fn canonicalize_existing_target_parent_path_simulating_case_insensitive(
    canonical_root: &Path,
    vault_root: &Path,
    relative_path: &str,
) -> String {
    canonicalize_target_parent_segments(
        canonical_root,
        vault_root,
        relative_path,
        find_simulated_case_insensitive_directory_segment,
    )
}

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

/// Collects every non-hidden contained subdirectory and regular file inside `source_folder` for
/// recursive copying into `target_folder`, rejecting symlinks/reparse points and enforcing file,
/// folder, and cumulative byte bounds.
///
/// # Errors
///
/// Returns [`CoreError`] when symlinks/reparse points appear inside the source subtree, paths are
/// invalid, or folder/file/byte limits are exceeded.
pub(crate) fn collect_contained_folder_copy_plan(
    canonical_root: &Path,
    vault_root: &Path,
    source_folder: &RelativeFolderPath,
    target_folder: &RelativeFolderPath,
    max_folders: usize,
) -> Result<ResolvedFolderCopyPlan, CoreError> {
    let (_source_absolute, canonical_source) =
        resolve_contained_vault_folder(canonical_root, vault_root, source_folder)?;
    let mut subdirectories: Vec<String> = Vec::new();
    let mut files: Vec<DiscoveredFolderCopyFile> = Vec::new();
    let mut total_bytes: u64 = 0;
    let mut visited_folders: usize = 0;
    let mut stack: Vec<(PathBuf, String)> = vec![(canonical_source, String::new())];

    while let Some((current_dir, rel_suffix)) = stack.pop() {
        let mut dir_entries = Vec::new();
        for entry_result in fs::read_dir(&current_dir)? {
            dir_entries.push(entry_result?);
        }
        dir_entries.sort_by_key(fs::DirEntry::file_name);

        let mut child_dirs = Vec::new();
        for entry in dir_entries {
            let file_name = entry.file_name();
            let Some(name_str) = file_name.to_str() else {
                return Err(CoreError::InvalidRelativeVaultPath);
            };
            if name_str.starts_with('.') {
                continue;
            }
            if !is_valid_relative_path_segment(name_str) {
                return Err(CoreError::InvalidRelativeVaultPath);
            }
            let entry_path = entry.path();
            let metadata = fs::symlink_metadata(&entry_path)?;
            if is_symlink_or_reparse_point(&metadata) {
                return Err(CoreError::InvalidRelativeVaultPath);
            }
            let child_suffix = if rel_suffix.is_empty() {
                name_str.to_owned()
            } else {
                format!("{rel_suffix}/{name_str}")
            };
            let target_rel = format!("{}/{child_suffix}", target_folder.as_str());

            if metadata.is_dir() {
                visited_folders = visited_folders.saturating_add(1);
                if visited_folders > max_folders {
                    return Err(CoreError::VaultFileLimitExceeded {
                        max_files: max_folders,
                    });
                }
                let canonical_dir = fs::canonicalize(&entry_path)?;
                if !is_strictly_contained_non_hidden_path(canonical_root, &canonical_dir)
                    || !canonical_dir.is_dir()
                {
                    return Err(CoreError::InvalidRelativeFolderPath);
                }
                let validated_sub = RelativeFolderPath::parse(&target_rel)?;
                subdirectories.push(validated_sub.as_str().to_owned());
                child_dirs.push((canonical_dir, child_suffix));
            } else if metadata.is_file() {
                if files.len() >= MAX_COPY_FOLDER_FILES {
                    return Err(CoreError::VaultFileLimitExceeded {
                        max_files: MAX_COPY_FOLDER_FILES,
                    });
                }
                total_bytes = total_bytes.saturating_add(metadata.len());
                if total_bytes > MAX_COPY_FOLDER_BYTES {
                    return Err(CoreError::BinaryFileTooLarge {
                        length: usize::try_from(total_bytes).unwrap_or(usize::MAX),
                        max_length: usize::try_from(MAX_COPY_FOLDER_BYTES).unwrap_or(usize::MAX),
                    });
                }
                let canonical_file = fs::canonicalize(&entry_path)?;
                if !is_strictly_contained_non_hidden_path(canonical_root, &canonical_file)
                    || !canonical_file.is_file()
                {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
                files.push(DiscoveredFolderCopyFile {
                    source_absolute: canonical_file,
                    target_relative: target_rel,
                });
            } else {
                return Err(CoreError::InvalidRelativeVaultPath);
            }
        }
        for child in child_dirs.into_iter().rev() {
            stack.push(child);
        }
    }

    Ok(ResolvedFolderCopyPlan {
        subdirectories,
        files,
    })
}

/// Validates folder copy preconditions without creating missing target parent directories on disk.
///
/// # Errors
///
/// Returns [`CoreError::FolderMoveIntoSelf`], [`CoreError::FolderNotFound`],
/// [`CoreError::FolderAlreadyExists`], [`CoreError::TargetPathIsFile`],
/// [`CoreError::InvalidRelativeFolderPath`], or [`CoreError::Io`].
pub(crate) fn verify_folder_copy_preconditions_without_mkdir(
    canonical_root: &Path,
    vault_root: &Path,
    source_folder: &RelativeFolderPath,
    target_folder: &RelativeFolderPath,
) -> Result<(), CoreError> {
    if source_folder == target_folder {
        return Err(CoreError::FolderAlreadyExists);
    }
    if is_folder_descendant_with_case(
        target_folder.as_str(),
        source_folder.as_str(),
        cfg!(windows),
    ) {
        return Err(CoreError::FolderMoveIntoSelf);
    }
    let (_source_absolute, canonical_source) =
        resolve_contained_vault_folder(canonical_root, vault_root, source_folder)?;
    ensure_target_parent_not_within_source(
        canonical_root,
        vault_root,
        &canonical_source,
        target_folder.as_str(),
    )?;
    let target_absolute = vault_root.join(target_folder.as_str());
    let Some(target_parent) = target_absolute.parent() else {
        return Err(CoreError::InvalidRelativeFolderPath);
    };
    if fs::symlink_metadata(target_parent).is_err() {
        return Ok(());
    }
    let target_name = extract_relative_file_name(target_folder.as_str());
    ensure_no_copy_target_conflict(target_parent, &target_absolute, target_name)
}

/// Validates source containment, creates missing target parents safely, and rejects target collisions
/// before copying a folder into `target_folder`.
///
/// # Errors
///
/// Returns [`CoreError::FolderMoveIntoSelf`], [`CoreError::FolderNotFound`],
/// [`CoreError::FolderAlreadyExists`], [`CoreError::TargetPathIsFile`],
/// [`CoreError::InvalidRelativeFolderPath`], or [`CoreError::Io`].
pub(crate) fn prepare_contained_folder_copy(
    canonical_root: &Path,
    vault_root: &Path,
    source_folder: &RelativeFolderPath,
    target_folder: &RelativeFolderPath,
) -> Result<(), CoreError> {
    if source_folder == target_folder {
        return Err(CoreError::FolderAlreadyExists);
    }
    if is_folder_descendant_with_case(
        target_folder.as_str(),
        source_folder.as_str(),
        cfg!(windows),
    ) {
        return Err(CoreError::FolderMoveIntoSelf);
    }
    let (_source_absolute, canonical_source) =
        resolve_contained_vault_folder(canonical_root, vault_root, source_folder)?;
    ensure_target_parent_not_within_source(
        canonical_root,
        vault_root,
        &canonical_source,
        target_folder.as_str(),
    )?;
    ensure_contained_target_parent(canonical_root, vault_root, target_folder.as_str()).map_err(
        |error| match error {
            CoreError::InvalidRelativeVaultPath => CoreError::InvalidRelativeFolderPath,
            other => other,
        },
    )?;
    let target_absolute = vault_root.join(target_folder.as_str());
    let Some(target_parent) = target_absolute.parent() else {
        return Err(CoreError::InvalidRelativeFolderPath);
    };
    let target_name = extract_relative_file_name(target_folder.as_str());
    ensure_no_copy_target_conflict(target_parent, &target_absolute, target_name)
}

/// Rejects any exact or case-insensitive sibling collision at `target_absolute` for folder copy.
fn ensure_no_copy_target_conflict(
    parent_directory: &Path,
    target_absolute: &Path,
    target_name: &str,
) -> Result<(), CoreError> {
    match fs::symlink_metadata(target_absolute) {
        Ok(metadata) => {
            if is_symlink_or_reparse_point(&metadata) {
                return Err(CoreError::InvalidRelativeFolderPath);
            }
            return Err(classify_file_type_conflict(metadata.file_type()));
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(CoreError::Io(error)),
    }
    for entry_result in fs::read_dir(parent_directory)? {
        let entry = entry_result?;
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !segments_eq_case_insensitive(name_str, target_name) {
            continue;
        }
        let file_type = entry.file_type()?;
        if is_symlink_file_type(file_type) {
            return Err(CoreError::InvalidRelativeFolderPath);
        }
        #[cfg(windows)]
        if fs::symlink_metadata(entry.path())
            .is_ok_and(|metadata| is_symlink_or_reparse_point(&metadata))
        {
            return Err(CoreError::InvalidRelativeFolderPath);
        }
        return Err(classify_file_type_conflict(file_type));
    }
    Ok(())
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

    ensure_target_parent_not_within_source(
        canonical_root,
        vault_root,
        &canonical_source,
        target_folder.as_str(),
    )?;
    ensure_contained_target_parent(canonical_root, vault_root, target_folder.as_str()).map_err(
        |error| match error {
            CoreError::InvalidRelativeVaultPath => CoreError::InvalidRelativeFolderPath,
            other => other,
        },
    )?;
    let Some(target_parent) = target_absolute.parent() else {
        return Err(CoreError::InvalidRelativeFolderPath);
    };
    let source_name = extract_relative_file_name(source_folder.as_str());
    let target_name = extract_relative_file_name(target_folder.as_str());
    let same_parent = source_absolute
        .parent()
        .is_some_and(|parent| is_same_physical_directory(parent, target_parent));
    let is_case_only_same_dir = if same_parent {
        inspect_direct_folder_rename_target(
            &canonical_source,
            source_name,
            target_name,
            &target_absolute,
        )?
    } else {
        match fs::symlink_metadata(&target_absolute) {
            Ok(metadata) => {
                if is_symlink_or_reparse_point(&metadata) {
                    return Err(CoreError::InvalidRelativeFolderPath);
                }
                return Err(classify_file_type_conflict(metadata.file_type()));
            }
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

/// Resolves an existing contained vault folder and recovers its true on-disk segment casing on
/// both Windows (`NTFS`) and Unix case-insensitive mounts (`Android FUSE/vfat`, `casefold`).
///
/// # Errors
///
/// Returns [`CoreError::FolderNotFound`], [`CoreError::InvalidRelativeFolderPath`], or
/// [`CoreError::Io`].
pub(crate) fn resolve_canonical_vault_folder_relative(
    canonical_root: &Path,
    vault_root: &Path,
    folder_path: &RelativeFolderPath,
) -> Result<RelativeFolderPath, CoreError> {
    let (_joined, canonical_folder) =
        resolve_contained_vault_folder(canonical_root, vault_root, folder_path)?;
    let initial_relative = canonical_relative_path_with_root(canonical_root, &canonical_folder)
        .unwrap_or_else(|| folder_path.as_str().to_owned());
    let mut current_dir = vault_root.to_path_buf();
    let mut resolved_segments = Vec::new();
    for segment in initial_relative.split('/') {
        let candidate_path = current_dir.join(segment);
        let resolved_segment = resolve_directory_segment_casing(
            canonical_root,
            &current_dir,
            &candidate_path,
            segment,
        );
        current_dir.push(&resolved_segment);
        resolved_segments.push(resolved_segment);
    }
    RelativeFolderPath::parse(&resolved_segments.join("/"))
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

    ensure_target_parent_not_within_source(
        canonical_root,
        vault_root,
        &canonical_source,
        target_folder.as_str(),
    )?;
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
        .is_some_and(|parent| is_same_physical_directory(parent, target_parent));
    if same_parent {
        let _ = inspect_direct_folder_rename_target(
            &canonical_source,
            source_name,
            target_name,
            &target_absolute,
        )?;
    } else {
        match fs::symlink_metadata(&target_absolute) {
            Ok(metadata) => {
                if is_symlink_or_reparse_point(&metadata) {
                    return Err(CoreError::InvalidRelativeFolderPath);
                }
                return Err(classify_file_type_conflict(metadata.file_type()));
            }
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

/// Canonicalizes all existing leading directory segments of `relative_path` before the leaf.
fn canonicalize_target_parent_segments<F>(
    canonical_root: &Path,
    vault_root: &Path,
    relative_path: &str,
    on_missing_segment: F,
) -> String
where
    F: Fn(&Path, &str) -> Option<String>,
{
    let segments: Vec<&str> = relative_path.split('/').collect();
    if segments.len() <= 1 {
        return relative_path.to_owned();
    }

    let mut current_dir = vault_root.to_path_buf();
    let mut resolved_segments = Vec::with_capacity(segments.len());
    let mut still_existing = true;
    for segment in &segments[..segments.len() - 1] {
        if !still_existing {
            resolved_segments.push((*segment).to_owned());
            continue;
        }
        let candidate_path = current_dir.join(segment);
        match fs::symlink_metadata(&candidate_path) {
            Ok(metadata) if !is_symlink_or_reparse_point(&metadata) && metadata.is_dir() => {
                let canonical_segment = resolve_directory_segment_casing(
                    canonical_root,
                    &current_dir,
                    &candidate_path,
                    segment,
                );
                current_dir.push(&canonical_segment);
                resolved_segments.push(canonical_segment);
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                if let Some(simulated_segment) = on_missing_segment(&current_dir, segment) {
                    current_dir.push(&simulated_segment);
                    resolved_segments.push(simulated_segment);
                } else {
                    still_existing = false;
                    resolved_segments.push((*segment).to_owned());
                }
            }
            _ => {
                still_existing = false;
                resolved_segments.push((*segment).to_owned());
            }
        }
    }
    if let Some(leaf_segment) = segments.last() {
        resolved_segments.push((*leaf_segment).to_owned());
    }
    resolved_segments.join("/")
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

/// Rejects any distinct sibling in `parent_directory` whose name matches `target_name`
/// case-insensitively, rejecting symlinks and Windows reparse points before canonicalizing.
fn ensure_no_case_insensitive_sibling_conflict(
    parent_directory: &Path,
    canonical_source: &Path,
    target_name: &str,
) -> Result<(), CoreError> {
    for entry_result in fs::read_dir(parent_directory)? {
        let entry = entry_result?;
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !segments_eq_case_insensitive(name_str, target_name) {
            continue;
        }
        let file_type = entry.file_type()?;
        if is_symlink_file_type(file_type) {
            return Err(CoreError::InvalidRelativeFolderPath);
        }
        #[cfg(windows)]
        if fs::symlink_metadata(entry.path())
            .is_ok_and(|metadata| is_symlink_or_reparse_point(&metadata))
        {
            return Err(CoreError::InvalidRelativeFolderPath);
        }
        if is_same_physical_directory(&entry.path(), canonical_source) {
            continue;
        }
        return Err(classify_file_type_conflict(file_type));
    }
    Ok(())
}

/// Verifies every existing ancestor of `target_relative` is contained and does not resolve
/// inside `canonical_source` before any missing parent directories are created on disk.
fn ensure_target_parent_not_within_source(
    canonical_root: &Path,
    vault_root: &Path,
    canonical_source: &Path,
    target_relative: &str,
) -> Result<(), CoreError> {
    let deepest_existing_parent = resolve_deepest_existing_contained_parent_readonly(
        canonical_root,
        vault_root,
        target_relative,
    )
    .map_err(|error| match error {
        CoreError::InvalidRelativeVaultPath => CoreError::InvalidRelativeFolderPath,
        other => other,
    })?;
    if let Some(canonical_existing_parent) = deepest_existing_parent {
        if is_path_within_physical_directory(
            &canonical_existing_parent,
            canonical_source,
            canonical_root,
        ) {
            return Err(CoreError::FolderMoveIntoSelf);
        }
    }
    Ok(())
}

/// Locates a unique non-symlink child directory matching `segment` case-insensitively on Unix tests.
#[cfg(all(test, unix))]
fn find_simulated_case_insensitive_directory_segment(
    parent_directory: &Path,
    segment: &str,
) -> Option<String> {
    let entries = fs::read_dir(parent_directory).ok()?;
    let mut matched: Option<String> = None;
    for entry_result in entries {
        let Ok(entry) = entry_result else {
            continue;
        };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if is_symlink_file_type(file_type) || !file_type.is_dir() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(entry_name) = file_name.to_str() else {
            continue;
        };
        if entry_name == segment {
            return Some(entry_name.to_owned());
        }
        if segments_eq_case_insensitive(entry_name, segment) {
            if matched.is_some() {
                return None;
            }
            matched = Some(entry_name.to_owned());
        }
    }
    matched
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
    if is_symlink_or_reparse_point(&target_metadata) {
        return Err(CoreError::InvalidRelativeFolderPath);
    }
    let is_case_only_same_dir = source_name != target_name
        && segments_eq_case_insensitive(source_name, target_name)
        && is_same_physical_directory(target_absolute, canonical_source);
    if is_case_only_same_dir {
        return Ok(true);
    }
    Err(classify_file_type_conflict(target_metadata.file_type()))
}

/// Returns true when `candidate` lies strictly beneath `ancestor` on `/` segment boundaries,
/// optionally folding Unicode case for case-insensitive filesystems such as Windows NTFS.
fn is_folder_descendant_with_case(candidate: &str, ancestor: &str, ignore_case: bool) -> bool {
    let mut candidate_segments = candidate.split('/');
    for ancestor_segment in ancestor.split('/') {
        let Some(candidate_segment) = candidate_segments.next() else {
            return false;
        };
        let matches = if ignore_case {
            segments_eq_case_insensitive(candidate_segment, ancestor_segment)
        } else {
            candidate_segment == ancestor_segment
        };
        if !matches {
            return false;
        }
    }
    candidate_segments.next().is_some()
}

/// Returns true when `candidate` equals or lies inside `target_dir` by path prefix or physical
/// directory identity, stopping ancestor inspection at `stop_root`.
fn is_path_within_physical_directory(
    candidate: &Path,
    target_dir: &Path,
    stop_root: &Path,
) -> bool {
    if candidate.starts_with(target_dir) {
        return true;
    }
    for ancestor in candidate.ancestors() {
        if ancestor == stop_root {
            break;
        }
        if is_same_physical_directory(ancestor, target_dir) {
            return true;
        }
        if is_same_physical_directory(ancestor, stop_root) {
            break;
        }
    }
    false
}

/// Returns true when `left` and `right` refer to the exact same physical non-symlink directory.
fn is_same_physical_directory(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    let (Ok(left_meta), Ok(right_meta)) = (fs::symlink_metadata(left), fs::symlink_metadata(right))
    else {
        return false;
    };
    if is_symlink_or_reparse_point(&left_meta)
        || is_symlink_or_reparse_point(&right_meta)
        || !left_meta.is_dir()
        || !right_meta.is_dir()
    {
        return false;
    }
    #[cfg(unix)]
    {
        left_meta.dev() == right_meta.dev() && left_meta.ino() == right_meta.ino()
    }
    #[cfg(not(unix))]
    {
        match (fs::canonicalize(left), fs::canonicalize(right)) {
            (Ok(left_canonical), Ok(right_canonical)) => left_canonical == right_canonical,
            _ => false,
        }
    }
}

/// Translates OS rename errors into typed folder-rename conflict or missing-folder errors.
fn map_folder_rename_io_error(error: IoError, target_absolute: &Path) -> CoreError {
    if error.kind() == ErrorKind::NotFound {
        return CoreError::FolderNotFound;
    }
    if error.kind() == ErrorKind::AlreadyExists {
        return fs::symlink_metadata(target_absolute).map_or(
            CoreError::FolderAlreadyExists,
            |metadata| {
                if is_symlink_or_reparse_point(&metadata) {
                    CoreError::InvalidRelativeFolderPath
                } else {
                    classify_file_type_conflict(metadata.file_type())
                }
            },
        );
    }
    CoreError::Io(error)
}

/// Removes a verified non-symlink directory tree via Rust's CVE-2022-21658-hardened `fs::remove_dir_all`.
fn remove_directory_tree_no_follow(root: &Path) -> Result<(), CoreError> {
    let metadata = fs::symlink_metadata(root)?;
    if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
        return Err(CoreError::InvalidRelativeFolderPath);
    }
    fs::remove_dir_all(root)?;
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
                if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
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
    if !is_strictly_contained_non_hidden_path(canonical_root, &canonical_folder)
        || !canonical_folder.is_dir()
    {
        return Err(CoreError::InvalidRelativeFolderPath);
    }
    Ok((current, canonical_folder))
}

/// Resolves the true on-disk directory entry name inside `parent_directory` matching `segment`.
///
/// Prefers an exact segment spelling match whenever present (protecting case-sensitive filesystems)
/// and falls back to case-insensitive physical directory identity matching on case-insensitive mounts.
fn resolve_directory_segment_casing(
    canonical_root: &Path,
    parent_directory: &Path,
    candidate_path: &Path,
    segment: &str,
) -> String {
    if let Ok(canonical_candidate) = fs::canonicalize(candidate_path) {
        if let Some(canonical_relative) =
            canonical_relative_path_with_root(canonical_root, &canonical_candidate)
        {
            let canonical_leaf = extract_relative_file_name(&canonical_relative);
            if canonical_leaf != segment && segments_eq_case_insensitive(canonical_leaf, segment) {
                return canonical_leaf.to_owned();
            }
        }
    }
    let Ok(entries) = fs::read_dir(parent_directory) else {
        return segment.to_owned();
    };
    let mut case_match: Option<String> = None;
    for entry_result in entries {
        let Ok(entry) = entry_result else {
            continue;
        };
        let file_name = entry.file_name();
        let Some(entry_name) = file_name.to_str() else {
            continue;
        };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if is_symlink_file_type(file_type) || !file_type.is_dir() {
            continue;
        }
        if entry_name == segment {
            return segment.to_owned();
        }
        if case_match.is_none()
            && segments_eq_case_insensitive(entry_name, segment)
            && is_same_physical_directory(&entry.path(), candidate_path)
        {
            case_match = Some(entry_name.to_owned());
        }
    }
    case_match.unwrap_or_else(|| segment.to_owned())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-folders-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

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

    #[test]
    fn is_folder_descendant_with_case_detects_unicode_case_folded_self_moves() {
        assert!(is_folder_descendant_with_case("Äpfel/sub", "äpfel", true));
        assert!(is_folder_descendant_with_case(
            "Äpfel/Nested/Sub",
            "äpfel",
            true
        ));
        assert!(is_folder_descendant_with_case(
            "STRASSE/sub",
            "straße",
            true
        ));
        assert!(!is_folder_descendant_with_case(
            "ÄpfelTwo/sub",
            "äpfel",
            true
        ));
    }

    #[cfg(unix)]
    #[test]
    fn remove_directory_tree_no_follow_must_never_follow_root_symlink() {
        use std::os::unix::fs::symlink;

        let workspace = unique_temp_dir("remove-tree-symlink");
        let outside_dir = workspace.join("outside");
        let link_root = workspace.join("link_root");
        fs::create_dir_all(&outside_dir).expect("create outside dir");
        let precious = outside_dir.join("precious.txt");
        fs::write(&precious, "keep me").expect("write precious file");
        symlink(&outside_dir, &link_root).expect("create symlink root");

        let result = remove_directory_tree_no_follow(&link_root);
        assert!(
            result.is_err(),
            "remove_directory_tree_no_follow must reject symlink root"
        );
        assert!(
            precious.exists(),
            "external file inside symlink target must never be deleted"
        );

        let _ = fs::remove_dir_all(&workspace);
    }

    #[cfg(unix)]
    #[test]
    fn sibling_conflict_check_rejects_case_colliding_symlink_pointing_to_source() {
        use std::os::unix::fs::symlink;

        let vault_root = unique_temp_dir("sibling-symlink-to-source");
        let source_dir = vault_root.join("a");
        fs::create_dir_all(&source_dir).expect("create source folder");
        symlink(&source_dir, vault_root.join("b")).expect("create symlink to source");
        let canonical_source = fs::canonicalize(&source_dir).expect("canonicalize source");

        assert!(matches!(
            ensure_no_case_insensitive_sibling_conflict(&vault_root, &canonical_source, "B"),
            Err(CoreError::InvalidRelativeFolderPath)
        ));

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[cfg(unix)]
    #[test]
    fn remove_directory_tree_no_follow_unlinks_nested_symlink_without_touching_outside_target() {
        use std::os::unix::fs::symlink;

        let workspace = unique_temp_dir("remove-tree-nested-symlink");
        let outside_dir = workspace.join("outside");
        let target_dir = workspace.join("target");
        fs::create_dir_all(&outside_dir).expect("create outside dir");
        fs::create_dir_all(target_dir.join("nested")).expect("create target dir");
        let precious = outside_dir.join("precious.txt");
        fs::write(&precious, "keep me").expect("write precious file");
        symlink(&outside_dir, target_dir.join("nested").join("escape")).expect("symlink nested");

        remove_directory_tree_no_follow(&target_dir).expect("remove real folder tree");
        assert!(!target_dir.exists());
        assert!(
            precious.exists(),
            "external file referenced by nested symlink must remain untouched"
        );

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn ensure_target_parent_not_within_source_blocks_canonical_self_move_before_mkdir() {
        let vault_root = unique_temp_dir("canonical-self-move");
        let source_dir = vault_root.join("projects");
        fs::create_dir_all(&source_dir).expect("create projects dir");
        let canonical_root = fs::canonicalize(&vault_root).expect("canonicalize root");
        let canonical_source = fs::canonicalize(&source_dir).expect("canonicalize source");

        assert!(matches!(
            ensure_target_parent_not_within_source(
                &canonical_root,
                &vault_root,
                &canonical_source,
                "projects/nested/sub"
            ),
            Err(CoreError::FolderMoveIntoSelf)
        ));
        assert!(
            !source_dir.join("nested").exists(),
            "canonical self-move check must not create orphan subdirectories"
        );
        assert!(
            ensure_target_parent_not_within_source(
                &canonical_root,
                &vault_root,
                &canonical_source,
                "PROJECTS"
            )
            .is_ok(),
            "root-level sibling rename must remain allowed"
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn folder_rename_and_sibling_checks_fold_ntfs_unicode_equivalents() {
        let directory = unique_temp_dir("unicode-sibling-conflict");
        fs::create_dir_all(directory.join("other")).expect("create other dir");
        let canonical_other = fs::canonicalize(directory.join("other")).expect("canonical other");

        for (existing_name, colliding_target) in
            [("ς", "Σ"), ("ſ", "S"), ("µ", "Μ"), ("straße", "STRASSE")]
        {
            let existing_dir = directory.join(existing_name);
            fs::create_dir_all(&existing_dir).expect("create existing unicode dir");
            let canonical_existing =
                fs::canonicalize(&existing_dir).expect("canonicalize existing unicode dir");

            assert!(
                matches!(
                    ensure_no_case_insensitive_sibling_conflict(
                        &directory,
                        &canonical_other,
                        colliding_target,
                    ),
                    Err(CoreError::FolderAlreadyExists)
                ),
                "sibling `{existing_name}` must conflict with `{colliding_target}`"
            );
            assert_eq!(
                inspect_direct_folder_rename_target(
                    &canonical_existing,
                    existing_name,
                    colliding_target,
                    &existing_dir,
                )
                .ok(),
                Some(true),
                "direct case-only rename `{existing_name}` -> `{colliding_target}` must be allowed"
            );
            fs::remove_dir(&existing_dir).expect("remove existing unicode dir");
        }

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn resolve_canonical_vault_folder_relative_and_target_parent_preserve_exact_casing() {
        let vault_root = unique_temp_dir("canonical-folder-casing");
        fs::create_dir_all(vault_root.join("Notes/Sub")).expect("create Notes/Sub");
        fs::create_dir_all(vault_root.join("Archive")).expect("create Archive");
        let canonical_root = fs::canonicalize(&vault_root).expect("canonicalize vault root");

        let folder = RelativeFolderPath::parse("Notes/Sub").expect("parse folder");
        let resolved =
            resolve_canonical_vault_folder_relative(&canonical_root, &vault_root, &folder)
                .expect("resolve Notes/Sub");
        assert_eq!(resolved.as_str(), "Notes/Sub");

        let missing = RelativeFolderPath::parse("Missing/Sub").expect("parse missing");
        assert!(matches!(
            resolve_canonical_vault_folder_relative(&canonical_root, &vault_root, &missing),
            Err(CoreError::FolderNotFound)
        ));

        let target = RelativeFolderPath::parse("Archive/Nested/Leaf").expect("parse target");
        let normalized_target =
            canonicalize_existing_target_folder_parent(&canonical_root, &vault_root, &target)
                .expect("canonicalize target parent");
        assert_eq!(normalized_target.as_str(), "Archive/Nested/Leaf");

        // Coexisting case-differing siblings on case-sensitive filesystems must not be conflated.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            fs::create_dir_all(vault_root.join("notes/sub")).expect("create lowercase notes/sub");
            let lower = RelativeFolderPath::parse("notes/sub").expect("parse lowercase");
            let lower_resolved =
                resolve_canonical_vault_folder_relative(&canonical_root, &vault_root, &lower)
                    .expect("resolve lowercase notes/sub");
            assert_eq!(lower_resolved.as_str(), "notes/sub");

            symlink(vault_root.join("Notes"), vault_root.join("LinkNotes"))
                .expect("create folder symlink");
            let link_folder = RelativeFolderPath::parse("LinkNotes").expect("parse symlink folder");
            assert!(matches!(
                resolve_canonical_vault_folder_relative(&canonical_root, &vault_root, &link_folder),
                Err(CoreError::InvalidRelativeFolderPath)
            ));
        }

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[cfg(unix)]
    #[test]
    fn folder_checks_use_physical_identity_when_canonicalize_differs_from_source_spelling() {
        use std::os::unix::fs::symlink;

        let workspace = unique_temp_dir("folder-physical-identity");
        let real_vault = workspace.join("real");
        let alias_vault = workspace.join("alias");
        let real_projects = real_vault.join("projects");
        let real_sub = real_projects.join("sub");
        fs::create_dir_all(&real_sub).expect("create real/projects/sub");
        symlink(&real_vault, &alias_vault).expect("symlink alias -> real");

        let canonical_real_vault = fs::canonicalize(&real_vault).expect("canonical real vault");
        let alias_projects = alias_vault.join("projects");

        // Simulates Android FUSE/vfat where realpath preserves caller casing (`real/projects` vs `alias/projects`)
        // even though both paths refer to the exact same physical directory inode.
        assert_eq!(
            inspect_direct_folder_rename_target(
                &alias_projects,
                "projects",
                "PROJECTS",
                &real_projects,
            )
            .ok(),
            Some(true),
            "inspect_direct_folder_rename_target must match physical directory identity"
        );
        assert!(
            ensure_no_case_insensitive_sibling_conflict(
                &real_vault,
                &alias_projects,
                "PROJECTS",
            )
            .is_ok(),
            "ensure_no_case_insensitive_sibling_conflict must skip self via physical directory identity"
        );
        assert!(
            matches!(
                ensure_target_parent_not_within_source(
                    &canonical_real_vault,
                    &real_vault,
                    &alias_projects,
                    "projects/sub/child",
                ),
                Err(CoreError::FolderMoveIntoSelf)
            ),
            "ensure_target_parent_not_within_source must detect self-move via physical directory identity"
        );

        let _ = fs::remove_dir_all(&workspace);
    }
}
