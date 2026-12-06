// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault file discovery, containment checks, bounded reads/writes, and file copy/move/delete ops.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use stratomicon_library::{
    extract_relative_file_name, extract_relative_parent_folder, mime_type_for_path,
    system_time_to_unix_ms,
};
use stratomicon_plugin::{
    has_nom_extension, ResolvedSyncRules, MAX_RAW_TEXT_FILE_BYTES, TEXT_SNIFF_BYTES,
};

use super::types::{
    MovedVaultFile, RawTextFileDetail, VaultFileEntry, MAX_VAULT_BINARY_BYTES,
    MAX_VAULT_LISTED_FILES,
};
use crate::error::CoreError;
use crate::nom::EntitySummary;
use crate::runtime::RelativeVaultPath;
use crate::storage::fs_util::write_utf8_atomically;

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
    let metadata = fs::metadata(entry_path)?;
    let is_nom = has_nom_extension(normalized_relative_path);
    let is_hidden = normalized_relative_path
        .split('/')
        .any(|segment| segment.starts_with('.'));
    Ok(VaultFileEntry {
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
    })
}

/// Copies a non-`.nom` regular file strictly inside `vault_root` without overwriting existing targets.
///
/// # Errors
///
/// Returns [`CoreError`] when either path targets `.nom`, source is missing or symlinked, target
/// exists or escapes containment, size exceeds [`MAX_VAULT_BINARY_BYTES`], or disk I/O fails.
pub(crate) fn copy_non_nom_vault_file(
    vault_root: &Path,
    source: &RelativeVaultPath,
    target: &RelativeVaultPath,
) -> Result<VaultFileEntry, CoreError> {
    if has_nom_extension(source.as_str()) || has_nom_extension(target.as_str()) {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    if source == target {
        return Err(CoreError::TargetPathExists);
    }
    let source_absolute = resolve_contained_vault_file(vault_root, source)?;
    let target_absolute = ensure_safe_create_target(vault_root, target.as_str())?;
    let bytes = read_bounded_bytes(&source_absolute, MAX_VAULT_BINARY_BYTES)?;
    write_bytes_atomically(&target_absolute, &bytes)?;
    build_vault_file_entry(&target_absolute, target.as_str(), None, None)
}

/// Deletes a non-`.nom` or unindexed regular file strictly contained inside `vault_root`.
///
/// # Errors
///
/// Returns [`CoreError::FileNotFound`], [`CoreError::InvalidRelativeVaultPath`], or [`CoreError::Io`].
pub(crate) fn delete_contained_vault_file(
    vault_root: &Path,
    target: &RelativeVaultPath,
) -> Result<(), CoreError> {
    let absolute_path = resolve_contained_vault_file(vault_root, target)?;
    fs::remove_file(&absolute_path)?;
    Ok(())
}

/// Discovers all non-hidden regular files in `vault_root`, associating indexed `.nom` IDs and directives.
///
/// # Errors
///
/// Returns [`CoreError`] when directory traversal or path validation fails.
pub(crate) fn discover_vault_files(
    vault_root: &Path,
    entities: &[EntitySummary],
) -> Result<Vec<VaultFileEntry>, CoreError> {
    let mut entity_meta_by_path = HashMap::with_capacity(entities.len());
    for summary in entities {
        entity_meta_by_path.insert(
            summary.relative_path.as_str(),
            (summary.id.as_str(), summary.directive.as_str()),
        );
    }

    let mut pending = vec![vault_root.to_path_buf()];
    let mut discovered = Vec::new();
    while let Some(directory) = pending.pop() {
        scan_dir_for_files(
            vault_root,
            &directory,
            &entity_meta_by_path,
            &mut pending,
            &mut discovered,
        )?;
    }

    discovered.sort_by(|left, right| left.relative_path.cmp(&right.relative_path));
    Ok(discovered)
}

/// Validates and prepares a non-existent contained file creation destination inside `vault_root`.
///
/// # Errors
///
/// Returns [`CoreError::TargetPathExists`] when the target already exists or
/// [`CoreError::InvalidRelativeVaultPath`] on symlink escape.
pub(crate) fn ensure_safe_create_target(
    vault_root: &Path,
    target_relative: &str,
) -> Result<PathBuf, CoreError> {
    let canonical_root = fs::canonicalize(vault_root)?;
    let target_absolute = vault_root.join(target_relative);
    if fs::symlink_metadata(&target_absolute).is_ok() {
        return Err(CoreError::TargetPathExists);
    }
    ensure_contained_target_parent(&canonical_root, vault_root, target_relative)?;
    Ok(target_absolute)
}

/// Validates and prepares a contained move destination path inside `vault_root`.
///
/// Rejects existing targets (except case-only renames resolving to the same canonical file on
/// case-insensitive filesystems) and rejects symlinked ancestor directories before and after
/// creating missing parent directories.
///
/// # Errors
///
/// Returns [`CoreError::TargetPathExists`] if the destination already exists,
/// [`CoreError::InvalidRelativeVaultPath`] on symlink escape, or [`CoreError::Io`] on OS errors.
pub(crate) fn ensure_safe_move_target(
    vault_root: &Path,
    source_absolute: &Path,
    source_relative: &str,
    target_relative: &str,
) -> Result<PathBuf, CoreError> {
    let canonical_root = fs::canonicalize(vault_root)?;
    let target_absolute = vault_root.join(target_relative);

    if let Ok(target_metadata) = fs::symlink_metadata(&target_absolute) {
        if target_metadata.file_type().is_symlink() {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        let is_case_only_same_file = source_relative != target_relative
            && source_relative.eq_ignore_ascii_case(target_relative)
            && fs::canonicalize(&target_absolute).ok() == Some(source_absolute.to_path_buf());
        if !is_case_only_same_file {
            return Err(CoreError::TargetPathExists);
        }
    }

    ensure_contained_target_parent(&canonical_root, vault_root, target_relative)?;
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

/// Moves or renames a non-`.nom` regular file strictly inside `vault_root`.
///
/// # Errors
///
/// Returns [`CoreError`] when either path targets `.nom`, the source is missing or symlinked,
/// the target already exists or escapes containment, or the rename fails.
pub(crate) fn move_non_nom_vault_file(
    vault_root: &Path,
    source: &RelativeVaultPath,
    target: &RelativeVaultPath,
) -> Result<MovedVaultFile, CoreError> {
    if has_nom_extension(source.as_str()) || has_nom_extension(target.as_str()) {
        return Err(CoreError::InvalidRelativeVaultPath);
    }

    let source_absolute = resolve_contained_vault_file(vault_root, source)?;
    if source == target {
        let size_bytes = fs::metadata(&source_absolute)?.len();
        return Ok(MovedVaultFile {
            entity: None,
            entity_id: None,
            file_name: extract_file_name(target.as_str()),
            is_nom: false,
            new_relative_path: target.as_str().to_owned(),
            old_relative_path: source.as_str().to_owned(),
            size_bytes,
        });
    }

    let target_absolute = ensure_safe_move_target(
        vault_root,
        &source_absolute,
        source.as_str(),
        target.as_str(),
    )?;
    fs::rename(&source_absolute, &target_absolute)?;
    let size_bytes = fs::metadata(&target_absolute)?.len();

    Ok(MovedVaultFile {
        entity: None,
        entity_id: None,
        file_name: extract_file_name(target.as_str()),
        is_nom: false,
        new_relative_path: target.as_str().to_owned(),
        old_relative_path: source.as_str().to_owned(),
        size_bytes,
    })
}

/// Moves or renames an unindexed invalid `.nom` file strictly inside `vault_root`.
///
/// # Errors
///
/// Returns [`CoreError`] when either path is non-`.nom`, the source is missing or symlinked,
/// the target already exists or escapes containment, or the rename fails.
pub(crate) fn move_unindexed_nom_vault_file(
    vault_root: &Path,
    source: &RelativeVaultPath,
    target: &RelativeVaultPath,
) -> Result<MovedVaultFile, CoreError> {
    if !has_nom_extension(source.as_str()) || !has_nom_extension(target.as_str()) {
        return Err(CoreError::InvalidRelativeNomPath);
    }

    let source_absolute = resolve_contained_vault_file(vault_root, source)?;
    if source == target {
        let size_bytes = fs::metadata(&source_absolute)?.len();
        return Ok(MovedVaultFile {
            entity: None,
            entity_id: None,
            file_name: extract_file_name(target.as_str()),
            is_nom: true,
            new_relative_path: target.as_str().to_owned(),
            old_relative_path: source.as_str().to_owned(),
            size_bytes,
        });
    }

    let target_absolute = ensure_safe_move_target(
        vault_root,
        &source_absolute,
        source.as_str(),
        target.as_str(),
    )?;
    fs::rename(&source_absolute, &target_absolute)?;
    let size_bytes = fs::metadata(&target_absolute)?.len();

    Ok(MovedVaultFile {
        entity: None,
        entity_id: None,
        file_name: extract_file_name(target.as_str()),
        is_nom: true,
        new_relative_path: target.as_str().to_owned(),
        old_relative_path: source.as_str().to_owned(),
        size_bytes,
    })
}

/// Reads at most `max_bytes` from an already-validated file path on disk.
///
/// # Errors
///
/// Returns [`CoreError`] when metadata checks fail, the file exceeds `max_bytes`, or reading fails.
pub(crate) fn read_bounded_bytes(path: &Path, max_bytes: usize) -> Result<Vec<u8>, CoreError> {
    let metadata = fs::metadata(path)?;
    let length = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if length > max_bytes {
        return Err(CoreError::RawTextFileTooLarge {
            length,
            max_length: max_bytes,
        });
    }
    Ok(fs::read(path)?)
}

/// Reads a bounded UTF-8 raw text file enforcing [`MAX_RAW_TEXT_FILE_BYTES`].
///
/// # Errors
///
/// Returns [`CoreError`] when size bounds, UTF-8 validity, or filesystem reading fails.
pub(crate) fn read_bounded_raw_text(path: &Path) -> Result<String, CoreError> {
    let max_bytes = usize::try_from(MAX_RAW_TEXT_FILE_BYTES).unwrap_or(2 * 1024 * 1024);
    let metadata = fs::metadata(path)?;
    let length = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if length > max_bytes {
        return Err(CoreError::RawTextFileTooLarge {
            length,
            max_length: max_bytes,
        });
    }
    Ok(fs::read_to_string(path)?)
}

/// Reads the leading [`TEXT_SNIFF_BYTES`] prefix and exact file size for classification.
///
/// # Errors
///
/// Returns [`CoreError`] when opening or reading the target file fails.
pub(crate) fn read_classification_sample(path: &Path) -> Result<(Vec<u8>, u64), CoreError> {
    let metadata = fs::metadata(path)?;
    let size_bytes = metadata.len();
    let sample_cap = usize::try_from(size_bytes)
        .unwrap_or(TEXT_SNIFF_BYTES)
        .min(TEXT_SNIFF_BYTES);
    let mut sample = vec![0_u8; sample_cap];
    let mut file = File::open(path)?;
    let bytes_read = file.read(&mut sample)?;
    sample.truncate(bytes_read);
    Ok((sample, size_bytes))
}

/// Resolves and canonicalizes an existing regular non-symlink file strictly contained inside `vault_root`.
///
/// # Errors
///
/// Returns [`CoreError::FileNotFound`] if missing or [`CoreError::InvalidRelativeVaultPath`] on escape or symlink.
pub(crate) fn resolve_contained_vault_file(
    vault_root: &Path,
    relative_path: &RelativeVaultPath,
) -> Result<PathBuf, CoreError> {
    let canonical_root = fs::canonicalize(vault_root)?;
    let candidate = vault_root.join(relative_path.as_str());
    let link_metadata = match fs::symlink_metadata(&candidate) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Err(CoreError::FileNotFound),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if link_metadata.file_type().is_symlink() {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    let canonical_target = fs::canonicalize(&candidate)?;
    if !canonical_target.starts_with(&canonical_root) || !canonical_target.is_file() {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    Ok(canonical_target)
}

/// Validates and atomically writes an unmodified raw UTF-8 text file inside `vault_root`.
///
/// # Errors
///
/// Returns [`CoreError`] when the path targets `.nom`, violates bounds or containment, or I/O fails.
pub(crate) fn save_raw_text_in_vault(
    vault_root: &Path,
    raw_relative_path: &str,
    content: &str,
    sync_rules: ResolvedSyncRules,
) -> Result<RawTextFileDetail, CoreError> {
    let relative_path = RelativeVaultPath::parse(raw_relative_path)?;
    if has_nom_extension(relative_path.as_str()) {
        return Err(CoreError::InvalidRawTextPath);
    }

    let max_bytes = usize::try_from(MAX_RAW_TEXT_FILE_BYTES).unwrap_or(2 * 1024 * 1024);
    if content.len() > max_bytes {
        return Err(CoreError::RawTextFileTooLarge {
            length: content.len(),
            max_length: max_bytes,
        });
    }
    if content.as_bytes().contains(&0) {
        return Err(CoreError::RawTextInvalidContent);
    }

    let target_path = resolve_contained_vault_file(vault_root, &relative_path)?;
    write_raw_text_atomically(&target_path, content)?;

    Ok(RawTextFileDetail {
        content: content.to_owned(),
        file_name: extract_file_name(relative_path.as_str()),
        relative_path: relative_path.as_str().to_owned(),
        size_bytes: u64::try_from(content.len()).unwrap_or(u64::MAX),
        sync_rules,
    })
}

/// Ensures every ancestor directory of `target_relative` inside `vault_root` is non-symlinked
/// and canonically contained within `canonical_root`, creating missing subdirectories as needed.
pub(super) fn ensure_contained_target_parent(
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

/// Records one discovered regular vault file while enforcing [`MAX_VAULT_LISTED_FILES`].
fn record_discovered_file(
    vault_root: &Path,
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

    discovered.push(build_vault_file_entry(
        entry_path,
        normalized,
        entity_id,
        entity_directive,
    )?);
    Ok(())
}

/// Scans direct children of `directory`, queuing subdirectories and recording regular files.
fn scan_dir_for_files(
    vault_root: &Path,
    directory: &Path,
    entity_meta_by_path: &HashMap<&str, (&str, &str)>,
    pending: &mut Vec<PathBuf>,
    discovered: &mut Vec<VaultFileEntry>,
) -> Result<(), CoreError> {
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') {
            continue;
        }
        let entry_path = entry.path();
        if file_type.is_dir() {
            pending.push(entry_path);
        } else if file_type.is_file() {
            record_discovered_file(vault_root, &entry_path, entity_meta_by_path, discovered)?;
        }
    }
    Ok(())
}

/// Writes binary bytes to `target_path` via a sibling temporary file and atomic rename.
fn write_bytes_atomically(target_path: &Path, bytes: &[u8]) -> Result<(), CoreError> {
    let Some(parent) = target_path.parent() else {
        return Err(CoreError::InvalidRelativeVaultPath);
    };
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    let temp_path = parent.join(format!(
        ".stratomicon-copy-{}-{stamp}.tmp",
        std::process::id()
    ));
    let mut file = File::options()
        .write(true)
        .create_new(true)
        .open(&temp_path)?;
    if let Err(error) = file.write_all(bytes).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&temp_path);
        return Err(CoreError::Io(error));
    }
    drop(file);
    if let Err(error) = fs::rename(&temp_path, target_path) {
        let _ = fs::remove_file(&temp_path);
        return Err(CoreError::Io(error));
    }
    Ok(())
}

/// Writes UTF-8 content to `target_path` via a sibling temporary file and atomic rename.
fn write_raw_text_atomically(target_path: &Path, content: &str) -> Result<(), CoreError> {
    write_utf8_atomically(
        target_path,
        "stratomicon-raw-tmp",
        "",
        content,
        false,
        CoreError::InvalidRelativeVaultPath,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
