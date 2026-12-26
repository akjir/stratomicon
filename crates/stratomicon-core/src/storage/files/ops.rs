// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault file discovery, containment checks, bounded reads/writes, and file copy/move/delete ops.

use std::collections::HashMap;
use std::fs::{self, DirEntry, File, Metadata};
use std::io::{Error as IoError, ErrorKind, Read};
use std::path::{Path, PathBuf};

use stratomicon_library::{
    extract_relative_file_name, extract_relative_parent_folder, mime_type_for_path,
    system_time_to_unix_ms,
};
use stratomicon_plugin::{has_nom_extension, MAX_RAW_TEXT_FILE_BYTES, TEXT_SNIFF_BYTES};

use crate::error::CoreError;
use crate::fs_util::{read_regular_file_bounded_bytes, read_regular_file_bounded_utf8};
use crate::runtime::{RelativeFolderPath, RelativeVaultPath};

use super::types::{VaultFileEntry, MAX_VAULT_LISTED_FILES};

/// Builds a populated [`VaultFileEntry`] from on-disk metadata and optional indexed `.nom` details.
///
/// # Errors
///
/// Returns [`CoreError::Io`] if file metadata cannot be read.
pub(crate) fn build_vault_file_entry(
    entry_path: &Path,
    normalized_relative_path: &str,
    entity_id: Option<String>,
    entity_directive: Option<String>,
) -> Result<VaultFileEntry, CoreError> {
    let metadata = fs::symlink_metadata(entry_path)?;
    Ok(build_vault_file_entry_from_metadata(
        &metadata,
        normalized_relative_path,
        entity_id,
        entity_directive,
    ))
}

/// Discovers all non-hidden regular files in `vault_root`, associating indexed `.nom` IDs and directives.
///
/// # Errors
///
/// Returns [`CoreError`] when directory traversal or path validation fails.
pub(crate) fn discover_vault_files(
    vault_root: &Path,
    entity_meta_by_path: &HashMap<&str, (&str, &str)>,
) -> Result<Vec<VaultFileEntry>, CoreError> {
    discover_vault_files_scoped(vault_root, vault_root, true, entity_meta_by_path)
}

/// Discovers non-hidden regular files starting at `start_directory` inside `vault_root`,
/// optionally scanning only direct children when `recursive` is false.
///
/// # Errors
///
/// Returns [`CoreError`] when directory traversal or path validation fails.
pub(crate) fn discover_vault_files_scoped(
    vault_root: &Path,
    start_directory: &Path,
    recursive: bool,
    entity_meta_by_path: &HashMap<&str, (&str, &str)>,
) -> Result<Vec<VaultFileEntry>, CoreError> {
    let mut pending = vec![start_directory.to_path_buf()];
    let mut discovered = Vec::new();
    while let Some(directory) = pending.pop() {
        let mut child_dirs = Vec::new();
        scan_dir_for_entries(
            vault_root,
            &directory,
            entity_meta_by_path,
            None,
            &mut child_dirs,
            &mut discovered,
        )?;
        if recursive {
            pending.extend(child_dirs);
        }
    }

    discovered.sort_unstable_by(|left, right| left.relative_path.cmp(&right.relative_path));
    Ok(discovered)
}

/// Discovers all non-hidden regular files and directories in `vault_root` in one single directory walk.
///
/// # Errors
///
/// Returns [`CoreError`] when directory traversal, path validation, or vault file/folder bounds fail.
pub(crate) fn discover_vault_files_and_folders(
    vault_root: &Path,
    entity_meta_by_path: &HashMap<&str, (&str, &str)>,
    max_folders: usize,
) -> Result<(Vec<VaultFileEntry>, Vec<String>), CoreError> {
    let mut pending = vec![vault_root.to_path_buf()];
    let mut discovered_files = Vec::new();
    let mut discovered_folders = Vec::new();
    while let Some(directory) = pending.pop() {
        scan_dir_for_entries(
            vault_root,
            &directory,
            entity_meta_by_path,
            Some((&mut discovered_folders, max_folders)),
            &mut pending,
            &mut discovered_files,
        )?;
    }

    discovered_files.sort_unstable_by(|left, right| left.relative_path.cmp(&right.relative_path));
    discovered_folders.sort_unstable();
    Ok((discovered_files, discovered_folders))
}

/// Ensures every ancestor directory of `target_relative` inside `vault_root` is non-symlinked
/// and canonically contained within `canonical_root`, creating missing subdirectories as needed.
///
/// # Errors
///
/// Returns [`CoreError::InvalidRelativeVaultPath`] on symlink/non-directory ancestor or containment escape,
/// or [`CoreError::Io`] on filesystem failure.
pub(crate) fn ensure_contained_target_parent(
    canonical_root: &Path,
    vault_root: &Path,
    target_relative: &str,
) -> Result<(), CoreError> {
    let parent_relative = extract_relative_parent_folder(target_relative);
    if parent_relative.is_empty() {
        return Ok(());
    }

    let mut current = vault_root.to_path_buf();
    for segment in parent_relative.split('/') {
        current.push(segment);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {
                fs::create_dir(&current)?;
            }
            Err(error) => return Err(CoreError::Io(error)),
        }
    }

    let canonical_parent = fs::canonicalize(&current)?;
    if !canonical_parent.starts_with(canonical_root) || !canonical_parent.is_dir() {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    Ok(())
}

/// Validates and prepares a non-existent contained file creation destination inside `vault_root`
/// using a pre-canonicalized `canonical_root`.
///
/// # Errors
///
/// Returns [`CoreError::TargetPathExists`] when the target already exists or
/// [`CoreError::InvalidRelativeVaultPath`] on symlink escape.
pub(crate) fn ensure_safe_create_target_with_root(
    canonical_root: &Path,
    vault_root: &Path,
    target_relative: &str,
) -> Result<PathBuf, CoreError> {
    ensure_contained_target_parent(canonical_root, vault_root, target_relative)?;
    let target_absolute = vault_root.join(target_relative);
    if fs::symlink_metadata(&target_absolute).is_ok() {
        return Err(CoreError::TargetPathExists);
    }
    Ok(target_absolute)
}

/// Validates and prepares a contained move destination path inside `vault_root` using a
/// pre-canonicalized `canonical_root`.
///
/// Rejects existing targets (except case-only renames resolving to the same canonical file on
/// case-insensitive filesystems) and rejects symlinked ancestor directories before and after
/// creating missing parent directories.
///
/// # Errors
///
/// Returns [`CoreError::TargetPathExists`] if the destination already exists,
/// [`CoreError::InvalidRelativeVaultPath`] on symlink escape, or [`CoreError::Io`] on OS errors.
pub(crate) fn ensure_safe_move_target_with_root(
    canonical_root: &Path,
    vault_root: &Path,
    source_absolute: &Path,
    source_relative: &str,
    target_relative: &str,
) -> Result<PathBuf, CoreError> {
    ensure_contained_target_parent(canonical_root, vault_root, target_relative)?;
    let target_absolute = vault_root.join(target_relative);

    if let Ok(target_metadata) = fs::symlink_metadata(&target_absolute) {
        if target_metadata.file_type().is_symlink() {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        if !is_case_only_same_file(
            source_absolute,
            source_relative,
            &target_absolute,
            target_relative,
        ) {
            return Err(CoreError::TargetPathExists);
        }
    }

    Ok(target_absolute)
}

/// Extracts the base file name segment from a normalized forward-slash relative path.
#[must_use]
pub(crate) fn extract_file_name(relative_path: &str) -> String {
    extract_relative_file_name(relative_path).to_owned()
}

/// Extracts the full normalized relative parent folder path (empty string at vault root).
#[must_use]
pub(crate) fn extract_folder_path(relative_path: &str) -> String {
    extract_relative_parent_folder(relative_path).to_owned()
}

/// Reads at most `max_bytes` from an already-validated regular non-symlink file path on disk.
///
/// # Errors
///
/// Returns [`CoreError`] when metadata checks fail, the file exceeds `max_bytes`, or reading fails.
pub(crate) fn read_bounded_bytes(path: &Path, max_bytes: usize) -> Result<Vec<u8>, CoreError> {
    read_regular_file_bounded_bytes(path, max_bytes, |length, max_length| {
        CoreError::RawTextFileTooLarge { length, max_length }
    })
}

/// Reads a bounded UTF-8 raw text file enforcing [`MAX_RAW_TEXT_FILE_BYTES`].
///
/// # Errors
///
/// Returns [`CoreError`] when size bounds, UTF-8 validity, or filesystem reading fails.
pub(crate) fn read_bounded_raw_text(path: &Path) -> Result<String, CoreError> {
    let max_bytes = usize::try_from(MAX_RAW_TEXT_FILE_BYTES).unwrap_or(2 * 1024 * 1024);
    read_regular_file_bounded_utf8(path, max_bytes, |length, max_length| {
        CoreError::RawTextFileTooLarge { length, max_length }
    })
}

/// Reads the leading [`TEXT_SNIFF_BYTES`] prefix and exact file size for classification with
/// symlink and post-open regular-file verification.
///
/// # Errors
///
/// Returns [`CoreError`] when opening, verifying, or reading the target file fails.
pub(crate) fn read_classification_sample(path: &Path) -> Result<(Vec<u8>, u64), CoreError> {
    let link_metadata = fs::symlink_metadata(path)?;
    let link_type = link_metadata.file_type();
    if link_type.is_symlink() || !link_type.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Classification target must be a regular non-symlink file.",
        )));
    }
    let file = File::open(path)?;
    let open_metadata = file.metadata()?;
    if !open_metadata.is_file() {
        return Err(CoreError::Io(IoError::new(
            ErrorKind::InvalidInput,
            "Classification target must be a regular file.",
        )));
    }
    let size_bytes = open_metadata.len();
    let sample_cap = usize::try_from(size_bytes)
        .unwrap_or(TEXT_SNIFF_BYTES)
        .min(TEXT_SNIFF_BYTES);
    let mut sample = Vec::with_capacity(sample_cap);
    let limit_u64 = u64::try_from(TEXT_SNIFF_BYTES).unwrap_or(u64::MAX);
    file.take(limit_u64).read_to_end(&mut sample)?;
    Ok((sample, size_bytes))
}

/// Resolves and canonicalizes an existing regular non-symlink file strictly contained inside
/// `canonical_root` using a pre-canonicalized vault root.
///
/// # Errors
///
/// Returns [`CoreError::FileNotFound`] if missing or [`CoreError::InvalidRelativeVaultPath`] on escape or symlink.
pub(crate) fn resolve_contained_vault_file_with_root(
    canonical_root: &Path,
    vault_root: &Path,
    relative_path: &RelativeVaultPath,
) -> Result<PathBuf, CoreError> {
    let candidate = vault_root.join(relative_path.as_str());
    let link_metadata = match fs::symlink_metadata(&candidate) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Err(CoreError::FileNotFound),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if link_metadata.file_type().is_symlink() || !link_metadata.file_type().is_file() {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    let canonical_target = fs::canonicalize(&candidate)?;
    if !canonical_target.starts_with(canonical_root) || !canonical_target.is_file() {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    Ok(canonical_target)
}

/// Builds a [`VaultFileEntry`] directly from an already-read [`Metadata`] without an extra syscall.
fn build_vault_file_entry_from_metadata(
    metadata: &Metadata,
    normalized_relative_path: &str,
    entity_id: Option<String>,
    entity_directive: Option<String>,
) -> VaultFileEntry {
    let is_nom = has_nom_extension(normalized_relative_path);
    let is_hidden = normalized_relative_path
        .split('/')
        .any(|segment| segment.starts_with('.'));
    VaultFileEntry {
        created_at_ms: metadata.created().ok().and_then(system_time_to_unix_ms),
        entity_directive,
        entity_id,
        file_name: extract_file_name(normalized_relative_path),
        is_hidden,
        is_nom,
        mime_type: mime_type_for_path(normalized_relative_path).to_owned(),
        modified_at_ms: metadata.modified().ok().and_then(system_time_to_unix_ms),
        relative_path: normalized_relative_path.to_owned(),
        size_bytes: metadata.len(),
    }
}

/// Dispatches one directory child entry during unified vault file and folder discovery.
fn handle_discovered_entry(
    vault_root: &Path,
    entry: &DirEntry,
    entity_meta_by_path: &HashMap<&str, (&str, &str)>,
    folders_collector: Option<(&mut Vec<String>, usize)>,
    pending: &mut Vec<PathBuf>,
    discovered_files: &mut Vec<VaultFileEntry>,
) -> Result<(), CoreError> {
    let file_type = entry.file_type()?;
    if file_type.is_symlink() {
        return Ok(());
    }
    let file_name = entry.file_name();
    let Some(name_str) = file_name.to_str() else {
        return Ok(());
    };
    if name_str.starts_with('.') {
        return Ok(());
    }
    let entry_path = entry.path();
    if file_type.is_dir() {
        if let Some((folders, max_folders)) = folders_collector {
            return record_discovered_folder_entry(
                vault_root,
                entry_path,
                folders,
                max_folders,
                pending,
            );
        }
        pending.push(entry_path);
    } else if file_type.is_file() {
        record_discovered_file(
            vault_root,
            entry,
            &entry_path,
            entity_meta_by_path,
            discovered_files,
        )?;
    }
    Ok(())
}

/// Records one discovered regular vault file while enforcing [`MAX_VAULT_LISTED_FILES`] and reusing `DirEntry::metadata`.
fn record_discovered_file(
    vault_root: &Path,
    entry: &DirEntry,
    entry_path: &Path,
    entity_meta_by_path: &HashMap<&str, (&str, &str)>,
    discovered: &mut Vec<VaultFileEntry>,
) -> Result<(), CoreError> {
    if discovered.len() >= MAX_VAULT_LISTED_FILES {
        return Err(CoreError::VaultFileLimitExceeded {
            max_files: MAX_VAULT_LISTED_FILES,
        });
    }
    let relative = entry_path
        .strip_prefix(vault_root)
        .map_err(|_| CoreError::InvalidRelativeVaultPath)?;
    let Some(relative_str) = relative.to_str() else {
        return Ok(());
    };
    let Ok(validated) = RelativeVaultPath::parse(relative_str) else {
        return Ok(());
    };
    let normalized = validated.as_str();
    let (entity_id, entity_directive) = match entity_meta_by_path.get(normalized) {
        Some((id, directive)) => (Some((*id).to_owned()), Some((*directive).to_owned())),
        None => (None, None),
    };
    let metadata = entry.metadata()?;
    discovered.push(build_vault_file_entry_from_metadata(
        &metadata,
        normalized,
        entity_id,
        entity_directive,
    ));
    Ok(())
}

/// Validates and records one discovered subdirectory when collecting folders in a unified walk.
fn record_discovered_folder_entry(
    vault_root: &Path,
    entry_path: PathBuf,
    folders: &mut Vec<String>,
    max_folders: usize,
    pending: &mut Vec<PathBuf>,
) -> Result<(), CoreError> {
    let Ok(relative) = entry_path.strip_prefix(vault_root) else {
        return Ok(());
    };
    let Some(relative_str) = relative.to_str() else {
        return Ok(());
    };
    let Ok(validated) = RelativeFolderPath::parse(relative_str) else {
        return Ok(());
    };
    if folders.len() >= max_folders {
        return Err(CoreError::VaultFileLimitExceeded {
            max_files: max_folders,
        });
    }
    folders.push(validated.as_str().to_owned());
    pending.push(entry_path);
    Ok(())
}

/// Scans direct children of `directory`, queuing subdirectories (optionally recording them) and recording regular files.
fn scan_dir_for_entries(
    vault_root: &Path,
    directory: &Path,
    entity_meta_by_path: &HashMap<&str, (&str, &str)>,
    mut folders_collector: Option<(&mut Vec<String>, usize)>,
    pending: &mut Vec<PathBuf>,
    discovered_files: &mut Vec<VaultFileEntry>,
) -> Result<(), CoreError> {
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let folders_slot = folders_collector
            .as_mut()
            .map(|(folders, max_folders)| (&mut **folders, *max_folders));
        handle_discovered_entry(
            vault_root,
            &entry,
            entity_meta_by_path,
            folders_slot,
            pending,
            discovered_files,
        )?;
    }
    Ok(())
}

/// Verifies every existing ancestor directory of `target_relative` inside `vault_root` is a
/// non-symlinked directory canonically contained inside `canonical_root` without creating any
/// missing subdirectories on disk.
///
/// # Errors
///
/// Returns [`CoreError::InvalidRelativeVaultPath`] on symlink/non-directory ancestor or containment
/// escape, or [`CoreError::Io`] on filesystem metadata failure.
pub(crate) fn verify_contained_target_parent_readonly(
    canonical_root: &Path,
    vault_root: &Path,
    target_relative: &str,
) -> Result<(), CoreError> {
    let parent_relative = extract_relative_parent_folder(target_relative);
    if parent_relative.is_empty() {
        return Ok(());
    }

    let mut current = vault_root.to_path_buf();
    let mut deepest_existing: Option<PathBuf> = None;
    for segment in parent_relative.split('/') {
        current.push(segment);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
                deepest_existing = Some(current.clone());
            }
            Err(error) if error.kind() == ErrorKind::NotFound => break,
            Err(error) => return Err(CoreError::Io(error)),
        }
    }

    if let Some(existing_parent) = deepest_existing {
        let canonical_parent = fs::canonicalize(&existing_parent)?;
        if !canonical_parent.starts_with(canonical_root) || !canonical_parent.is_dir() {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
    }
    Ok(())
}

/// Validates a contained move destination path inside `vault_root` without creating missing parent
/// directories on disk.
///
/// # Errors
///
/// Returns [`CoreError::TargetPathExists`] if the destination already exists (other than a
/// case-only rename of the same canonical file), [`CoreError::InvalidRelativeVaultPath`] on
/// symlink escape, or [`CoreError::Io`] on OS errors.
pub(crate) fn verify_move_target_without_mkdir(
    canonical_root: &Path,
    vault_root: &Path,
    source_absolute: &Path,
    source_relative: &str,
    target_relative: &str,
) -> Result<(), CoreError> {
    verify_contained_target_parent_readonly(canonical_root, vault_root, target_relative)?;
    let target_absolute = vault_root.join(target_relative);

    if let Ok(target_metadata) = fs::symlink_metadata(&target_absolute) {
        if target_metadata.file_type().is_symlink() {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        if !is_case_only_same_file(
            source_absolute,
            source_relative,
            &target_absolute,
            target_relative,
        ) {
            return Err(CoreError::TargetPathExists);
        }
    }

    Ok(())
}

/// Returns true when `source_relative` and `target_relative` differ only in Unicode case and
/// resolve to the exact same canonical file on a case-insensitive filesystem.
fn is_case_only_same_file(
    source_absolute: &Path,
    source_relative: &str,
    target_absolute: &Path,
    target_relative: &str,
) -> bool {
    source_relative != target_relative
        && source_relative.to_lowercase() == target_relative.to_lowercase()
        && fs::canonicalize(target_absolute).ok().as_deref() == Some(source_absolute)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn extract_folder_path_handles_root_single_and_deep_relative_paths() {
        assert_eq!(extract_folder_path("file.pdf"), "");
        assert_eq!(extract_folder_path(""), "");
        assert_eq!(extract_folder_path("docs/manual.pdf"), "docs");
        assert_eq!(
            extract_folder_path("notes/daily/friday/file.pdf"),
            "notes/daily/friday"
        );
    }

    #[test]
    fn is_case_only_same_file_handles_unicode_case_folding_and_rejects_distinct_files() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-case-rename-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        let file_a = dir.join("äpfel.nom");
        let file_b = dir.join("birnen.nom");
        fs::write(&file_a, "a").expect("write file_a");
        fs::write(&file_b, "b").expect("write file_b");
        let canonical_a = fs::canonicalize(&file_a).expect("canonicalize file_a");

        assert!(is_case_only_same_file(
            &canonical_a,
            "notes/äpfel.nom",
            &file_a,
            "notes/Äpfel.nom"
        ));
        assert!(!is_case_only_same_file(
            &canonical_a,
            "notes/äpfel.nom",
            &file_a,
            "notes/äpfel.nom"
        ));
        assert!(!is_case_only_same_file(
            &canonical_a,
            "notes/äpfel.nom",
            &file_b,
            "notes/Äpfel.nom"
        ));

        let _ = fs::remove_dir_all(&dir);
    }
}
