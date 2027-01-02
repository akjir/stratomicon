// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Companion `.xmp` sidecar resolution, on-disk tag inspection, and best-effort sidecar move,
//! copy, and delete operations paired with taggable media file lifecycle mutations.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use stratomicon_library::{
    extract_relative_file_name, extract_relative_parent_folder, extract_tags_from_xmp_bytes,
    fallback_xmp_sidecar_path, fallback_xmp_sidecar_path_for_file, is_taggable_media_path,
    is_valid_relative_path_segment, is_xmp_sidecar_path, join_relative_path,
    preferred_xmp_sidecar_path, resolve_paired_file_for_xmp, resolve_paired_media_for_xmp,
    split_file_name_stem_extension, strip_xmp_sidecar_extension, MAX_XMP_PACKET_BYTES,
};

use crate::error::CoreError;
use crate::fs_util::{
    is_symlink_file_type, is_symlink_or_reparse_point, read_regular_file_bounded_bytes,
    remove_file_if_exists, rename_with_retry, write_bytes_atomically_new, FileStatSignature,
};
use crate::revision::Revision;
use crate::runtime::RelativeVaultPath;
use crate::storage::files::{FileStore, MAX_VAULT_LISTED_FILES};

use super::containers::extract_embedded_image_tags_streaming;
use super::types::{FileTagSource, PreparedVaultFileTags};

/// Classification distinguishing preferred `<file>.xmp` from fallback `<stem>.xmp` companions.
#[derive(Clone, Copy, Eq, PartialEq)]
enum CompanionSidecarKind {
    Fallback,
    Preferred,
}

/// Best-effort outcome of copying companion `.xmp` sidecar(s) alongside a copied vault file.
pub(crate) struct CompanionSidecarCopyOutcome {
    pub(crate) copied: Vec<(String, String)>,
    pub(crate) failure: Option<CoreError>,
}

/// Best-effort outcome of deleting companion `.xmp` sidecar(s) alongside a deleted vault file.
pub(crate) struct CompanionSidecarDeleteOutcome {
    pub(crate) deleted: Vec<String>,
    pub(crate) failure: Option<CoreError>,
}

/// Best-effort outcome of moving companion `.xmp` sidecar(s) alongside a moved/renamed vault file.
pub(crate) struct CompanionSidecarMoveOutcome {
    pub(crate) failure: Option<CoreError>,
    pub(crate) moved: Vec<(String, String)>,
}

/// Resolved contained regular companion `.xmp` sidecar on disk.
struct ResolvedCompanionSidecar {
    absolute_path: PathBuf,
    kind: CompanionSidecarKind,
    relative_path: String,
}

/// Best-effort companion `.xmp` sidecar copy paired with any copied non-`.xmp` vault file.
pub(crate) fn copy_companion_sidecars_if_present(
    files: &FileStore,
    source_file_rel: &str,
    target_file_rel: &str,
) -> CompanionSidecarCopyOutcome {
    if is_xmp_sidecar_path(source_file_rel) || is_xmp_sidecar_path(target_file_rel) {
        return CompanionSidecarCopyOutcome {
            copied: Vec::new(),
            failure: None,
        };
    }
    let companions = resolve_companion_sidecars_for_file(files, source_file_rel, None);
    let Some(primary_companion) = companions.into_iter().next() else {
        return CompanionSidecarCopyOutcome {
            copied: Vec::new(),
            failure: None,
        };
    };

    match copy_single_companion_sidecar(files, &primary_companion.absolute_path, target_file_rel) {
        Ok(Some(copied_pair)) => CompanionSidecarCopyOutcome {
            copied: vec![copied_pair],
            failure: None,
        },
        Ok(None) => CompanionSidecarCopyOutcome {
            copied: Vec::new(),
            failure: None,
        },
        Err(error) => CompanionSidecarCopyOutcome {
            copied: Vec::new(),
            failure: Some(error),
        },
    }
}

/// Best-effort companion `.xmp` sidecar deletion paired with any deleted non-`.xmp` vault file.
pub(crate) fn delete_companion_sidecars_if_present(
    files: &FileStore,
    deleted_file_rel: &str,
) -> CompanionSidecarDeleteOutcome {
    if is_xmp_sidecar_path(deleted_file_rel) {
        return CompanionSidecarDeleteOutcome {
            deleted: Vec::new(),
            failure: None,
        };
    }
    let companions = resolve_companion_sidecars_for_file(files, deleted_file_rel, None);
    let mut deleted = Vec::with_capacity(companions.len());
    let mut first_failure: Option<CoreError> = None;

    for companion in companions {
        match delete_single_companion_sidecar(files, &companion) {
            Ok(Some(removed_rel)) => deleted.push(removed_rel),
            Ok(None) => {}
            Err(error) => {
                if first_failure.is_none() {
                    first_failure = Some(error);
                }
            }
        }
    }

    CompanionSidecarDeleteOutcome {
        deleted,
        failure: first_failure,
    }
}

/// Extracts tags and stat metadata for one vault image directly from disk (sidecar overrides
/// embedded XMP, using streaming chunk-seeking reads so multi-MB pixel streams are never loaded).
pub(crate) fn extract_vault_image_tags_from_paths(
    image_abs: &Path,
    image_rel: &str,
    image_stat: FileStatSignature,
    sidecar: Option<(&Path, &str, FileStatSignature)>,
) -> PreparedVaultFileTags {
    if let Some((sidecar_abs, sidecar_rel, sidecar_stat)) = sidecar {
        let tags = read_xmp_sidecar_tags_lossy(sidecar_abs);
        return PreparedVaultFileTags {
            file_stat: image_stat,
            relative_path: image_rel.to_owned(),
            relative_path_lower: image_rel.to_lowercase(),
            sidecar_path: Some(sidecar_rel.to_owned()),
            sidecar_stat: Some(sidecar_stat),
            source: FileTagSource::Sidecar,
            tags,
        };
    }

    let embedded_tags = extract_embedded_image_tags_streaming(image_abs, image_rel);
    let source = if embedded_tags.is_empty() {
        FileTagSource::None
    } else {
        FileTagSource::Embedded
    };
    PreparedVaultFileTags {
        file_stat: image_stat,
        relative_path: image_rel.to_owned(),
        relative_path_lower: image_rel.to_lowercase(),
        sidecar_path: None,
        sidecar_stat: None,
        source,
        tags: embedded_tags,
    }
}

/// Reads tags for one contained vault image from disk using `files` (used on degraded fallback,
/// post-mutation re-indexing, and external watcher reconciliation).
///
/// # Errors
///
/// Returns [`CoreError`] when `image_rel` is invalid, excluded, not a taggable image, or missing.
pub(crate) fn inspect_vault_image_tags_on_disk(
    files: &FileStore,
    image_rel: &str,
) -> Result<PreparedVaultFileTags, CoreError> {
    let validated = RelativeVaultPath::parse(image_rel)?;
    files.ensure_file_not_excluded(validated.as_str())?;
    if !is_taggable_media_path(validated.as_str()) {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    let image_abs = files.resolve_contained_file(&validated)?;
    let image_meta = fs::symlink_metadata(&image_abs)?;
    if is_symlink_or_reparse_point(&image_meta) || !image_meta.file_type().is_file() {
        return Err(CoreError::InvalidRelativeVaultPath);
    }
    let image_stat = FileStatSignature::from_metadata(&image_meta);
    let sidecar = resolve_existing_sidecar_for_image(files, validated.as_str());
    let sidecar_ref = sidecar
        .as_ref()
        .map(|(rel, abs, stat)| (abs.as_path(), rel.as_str(), *stat));
    Ok(extract_vault_image_tags_from_paths(
        &image_abs,
        validated.as_str(),
        image_stat,
        sidecar_ref,
    ))
}

/// Returns true when `xmp_relative_path` is an `.xmp` file that currently pairs on disk with a
/// non-excluded, non-symlink sibling vault file (preferred `<file>.xmp` or unambiguous `<stem>.xmp`).
#[must_use]
pub(crate) fn is_paired_xmp_sidecar_on_disk(files: &FileStore, xmp_relative_path: &str) -> bool {
    let Some(base) = strip_xmp_sidecar_extension(xmp_relative_path) else {
        return false;
    };
    if let Ok(base_rel) = RelativeVaultPath::parse(base) {
        if files.ensure_file_not_excluded(base_rel.as_str()).is_ok()
            && files.resolve_contained_file(&base_rel).is_ok()
        {
            return true;
        }
    }
    let parent_rel = extract_relative_parent_folder(xmp_relative_path);
    let Some(parent_abs) = resolve_contained_parent_dir(files, parent_rel) else {
        return false;
    };
    let siblings = collect_non_excluded_dir_sibling_paths(files, &parent_abs, parent_rel);
    resolve_paired_file_for_xmp(xmp_relative_path, siblings.iter().map(String::as_str)).is_some()
}

/// Best-effort companion `.xmp` sidecar move paired with any moved/renamed non-`.xmp` vault file.
///
/// Preferred `<file>.xmp` moves to `<new_file>.xmp`. Unambiguous fallback `<stem>.xmp` moves to
/// `<new_stem>.xmp` when unambiguous in the destination folder, or upgrades to `<new_file>.xmp`
/// when another file at the destination already shares `<new_stem>` or the target has no extension.
pub(crate) fn move_companion_sidecars_if_present(
    files: &FileStore,
    old_file_rel: &str,
    new_file_rel: &str,
) -> CompanionSidecarMoveOutcome {
    if is_xmp_sidecar_path(old_file_rel) || is_xmp_sidecar_path(new_file_rel) {
        return CompanionSidecarMoveOutcome {
            failure: None,
            moved: Vec::new(),
        };
    }
    let ignore_moved_target = (extract_relative_parent_folder(old_file_rel)
        == extract_relative_parent_folder(new_file_rel))
    .then(|| extract_relative_file_name(new_file_rel));
    let companions = resolve_companion_sidecars_for_file(files, old_file_rel, ignore_moved_target);
    if companions.is_empty() {
        return CompanionSidecarMoveOutcome {
            failure: None,
            moved: Vec::new(),
        };
    }
    let new_file_abs = match RelativeVaultPath::parse(new_file_rel)
        .and_then(|validated| files.resolve_contained_file(&validated))
    {
        Ok(path) => path,
        Err(error) => {
            return CompanionSidecarMoveOutcome {
                failure: Some(error),
                moved: Vec::new(),
            };
        }
    };
    let Some(dest_dir) = new_file_abs.parent() else {
        return CompanionSidecarMoveOutcome {
            failure: Some(CoreError::InvalidRelativeVaultPath),
            moved: Vec::new(),
        };
    };

    let mut moved = Vec::with_capacity(companions.len());
    let mut first_failure: Option<CoreError> = None;

    for companion in companions {
        match move_single_companion_sidecar(files, &companion, new_file_rel, dest_dir) {
            Ok(Some(moved_pair)) => moved.push(moved_pair),
            Ok(None) => {}
            Err(error) => {
                if first_failure.is_none() {
                    first_failure = Some(error);
                }
            }
        }
    }

    CompanionSidecarMoveOutcome {
        failure: first_failure,
        moved,
    }
}

/// Resolves an existing regular non-symlink companion `.xmp` sidecar for `image_rel`, preferring
/// `<image>.<ext>.xmp` over an unambiguous fallback `<stem>.xmp`.
pub(crate) fn resolve_existing_sidecar_for_image(
    files: &FileStore,
    image_rel: &str,
) -> Option<(String, PathBuf, FileStatSignature)> {
    let preferred_rel = preferred_xmp_sidecar_path(image_rel);
    if let Some(found) = probe_contained_regular_sidecar(files, &preferred_rel) {
        return Some(found);
    }
    let fallback_rel = fallback_xmp_sidecar_path(image_rel)?;
    // Ensure the fallback `<stem>.xmp` unambiguously pairs with `image_rel` (no sibling stem clash).
    let paired = resolve_paired_media_for_xmp(&fallback_rel, |candidate| {
        if candidate == image_rel {
            return true;
        }
        RelativeVaultPath::parse(candidate)
            .ok()
            .and_then(|rel| files.resolve_contained_file(&rel).ok())
            .is_some()
    });
    if paired.as_deref() != Some(image_rel) {
        return None;
    }
    probe_contained_regular_sidecar(files, &fallback_rel)
}

/// Collects contained non-hidden, non-excluded, non-symlink regular file relative paths directly
/// inside `parent_abs` (bounded by [`MAX_VAULT_LISTED_FILES`]).
fn collect_non_excluded_dir_sibling_paths(
    files: &FileStore,
    parent_abs: &Path,
    parent_rel: &str,
) -> Vec<String> {
    let Ok(entries) = fs::read_dir(parent_abs) else {
        return Vec::new();
    };
    let mut siblings = Vec::new();
    for entry_result in entries {
        if siblings.len() >= MAX_VAULT_LISTED_FILES {
            break;
        }
        let Ok(entry) = entry_result else {
            continue;
        };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if is_symlink_file_type(file_type) || !file_type.is_file() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !is_valid_relative_path_segment(name_str) {
            continue;
        }
        let rel = join_relative_path(parent_rel, name_str);
        if files.ensure_file_not_excluded(&rel).is_err() {
            continue;
        }
        siblings.push(rel);
    }
    siblings
}

/// Copies one verified companion `.xmp` sidecar to `<target_file_rel>.xmp` without overwriting.
fn copy_single_companion_sidecar(
    files: &FileStore,
    source_sidecar_abs: &Path,
    target_file_rel: &str,
) -> Result<Option<(String, String)>, CoreError> {
    let bytes = read_regular_file_bounded_bytes(
        source_sidecar_abs,
        MAX_XMP_PACKET_BYTES,
        |length, max_length| CoreError::RawTextFileTooLarge { length, max_length },
    )?;
    let target_sidecar_rel = preferred_xmp_sidecar_path(target_file_rel);
    let target_validated = RelativeVaultPath::parse(&target_sidecar_rel)?;
    if files
        .ensure_file_not_excluded(target_validated.as_str())
        .is_err()
    {
        return Ok(None);
    }
    let target_file_validated = RelativeVaultPath::parse(target_file_rel)?;
    let target_file_abs = files.resolve_contained_file(&target_file_validated)?;
    let target_sidecar_abs = target_file_abs
        .parent()
        .ok_or(CoreError::InvalidRelativeVaultPath)?
        .join(
            Path::new(target_validated.as_str())
                .file_name()
                .ok_or(CoreError::InvalidRelativeVaultPath)?,
        );
    files.ensure_within_vault_root_and_not_excluded(&target_sidecar_abs, false)?;
    match fs::symlink_metadata(&target_sidecar_abs) {
        Ok(meta) if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() => {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        Ok(_) => return Ok(None),
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(CoreError::Io(error)),
    }
    match write_bytes_atomically_new(
        &target_sidecar_abs,
        ".stratomicon-xmp-",
        ".tmp",
        &bytes,
        false,
        CoreError::InvalidRelativeVaultPath,
    ) {
        Ok(()) => {
            let revision = Revision::from_bytes(&bytes).into_string();
            Ok(Some((target_sidecar_rel, revision)))
        }
        Err(CoreError::TargetPathExists) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Deletes one verified companion `.xmp` sidecar on disk after containment and symlink checks.
fn delete_single_companion_sidecar(
    files: &FileStore,
    companion: &ResolvedCompanionSidecar,
) -> Result<Option<String>, CoreError> {
    files.ensure_within_vault_root_and_not_excluded(&companion.absolute_path, false)?;
    match fs::symlink_metadata(&companion.absolute_path) {
        Ok(meta) if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() => {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(CoreError::Io(error)),
    }
    remove_file_if_exists(&companion.absolute_path)?;
    Ok(Some(companion.relative_path.clone()))
}

/// Returns true when no other regular non-`.xmp` file inside `dir_abs` competes with `owner_file_rel`
/// for the fallback `<stem>.xmp` sidecar name.
///
/// Checks stem equality in memory before issuing any path or filesystem calls so large folders
/// pay zero extra syscalls for unrelated sibling entries.
fn is_fallback_sidecar_unambiguous_in_dir(
    files: &FileStore,
    owner_file_rel: &str,
    dir_abs: &Path,
    ignore_sibling_name: Option<&str>,
) -> bool {
    let owner_name = extract_relative_file_name(owner_file_rel);
    let (owner_stem, owner_ext) = split_file_name_stem_extension(owner_name);
    if owner_stem.is_empty() || owner_ext.is_empty() {
        return false;
    }
    let owner_stem_lower = owner_stem.to_lowercase();
    let owner_parent = extract_relative_parent_folder(owner_file_rel);
    let Ok(entries) = fs::read_dir(dir_abs) else {
        return false;
    };
    let mut owner_abs: Option<PathBuf> = None;
    let mut inspected: usize = 0;
    for entry_result in entries {
        inspected = inspected.saturating_add(1);
        if inspected > MAX_VAULT_LISTED_FILES {
            return false;
        }
        let Ok(entry) = entry_result else {
            continue;
        };
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if is_symlink_file_type(file_type) || !file_type.is_file() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !is_valid_relative_path_segment(name_str) || is_xmp_sidecar_path(name_str) {
            continue;
        }
        if name_str == owner_name || ignore_sibling_name == Some(name_str) {
            continue;
        }

        // Fast in-memory stem check before any syscall or exclusion allocation.
        let matches_extensionless =
            names_match_case_insensitive(name_str, owner_stem, &owner_stem_lower);
        let (other_stem, other_ext) = split_file_name_stem_extension(name_str);
        let matches_other_stem = !other_stem.is_empty()
            && !other_ext.is_empty()
            && names_match_case_insensitive(other_stem, owner_stem, &owner_stem_lower);
        if !matches_extensionless && !matches_other_stem {
            continue;
        }

        let owner_path = owner_abs.get_or_insert_with(|| dir_abs.join(owner_name));
        if FileStore::is_same_physical_file(&entry.path(), owner_path) {
            continue;
        }
        let candidate_rel = join_relative_path(owner_parent, name_str);
        if files.ensure_file_not_excluded(&candidate_rel).is_err() {
            continue;
        }
        return false;
    }
    true
}

/// Moves one verified companion `.xmp` sidecar to its resolved destination path beside `new_file_rel`.
fn move_single_companion_sidecar(
    files: &FileStore,
    companion: &ResolvedCompanionSidecar,
    new_file_rel: &str,
    dest_dir: &Path,
) -> Result<Option<(String, String)>, CoreError> {
    let new_sidecar_rel = match companion.kind {
        CompanionSidecarKind::Preferred => preferred_xmp_sidecar_path(new_file_rel),
        CompanionSidecarKind::Fallback => {
            if let Some(candidate_fallback) = fallback_xmp_sidecar_path_for_file(new_file_rel) {
                if is_fallback_sidecar_unambiguous_in_dir(files, new_file_rel, dest_dir, None) {
                    candidate_fallback
                } else {
                    preferred_xmp_sidecar_path(new_file_rel)
                }
            } else {
                preferred_xmp_sidecar_path(new_file_rel)
            }
        }
    };
    let new_validated = RelativeVaultPath::parse(&new_sidecar_rel)?;
    if files
        .ensure_file_not_excluded(new_validated.as_str())
        .is_err()
    {
        return Ok(None);
    }
    let new_sidecar_abs = dest_dir.join(
        Path::new(new_validated.as_str())
            .file_name()
            .ok_or(CoreError::InvalidRelativeVaultPath)?,
    );
    files.ensure_within_vault_root_and_not_excluded(&companion.absolute_path, false)?;
    files.ensure_within_vault_root_and_not_excluded(&new_sidecar_abs, false)?;

    match fs::symlink_metadata(&new_sidecar_abs) {
        Ok(meta) => {
            if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() {
                return Err(CoreError::InvalidRelativeVaultPath);
            }
            if !FileStore::is_same_physical_file(&companion.absolute_path, &new_sidecar_abs) {
                return Ok(None);
            }
            if companion.relative_path == new_sidecar_rel {
                return Ok(None);
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(CoreError::Io(error)),
    }
    rename_with_retry(&companion.absolute_path, &new_sidecar_abs)?;
    Ok(Some((companion.relative_path.clone(), new_sidecar_rel)))
}

/// Compares `left` and `right` case-insensitively with a zero-allocation ASCII fast path.
fn names_match_case_insensitive(left: &str, right: &str, right_lower: &str) -> bool {
    if left == right {
        return true;
    }
    if left.is_ascii() && right.is_ascii() {
        return left.eq_ignore_ascii_case(right);
    }
    left.to_lowercase() == right_lower
}

/// Probes `relative_path` (plus uppercase `.XMP` on Unix when `relative_path` ends with `.xmp`)
/// as a contained, non-excluded regular non-symlink sidecar file.
fn probe_contained_regular_sidecar_case_tolerant(
    files: &FileStore,
    relative_path: &str,
) -> Option<(String, PathBuf, FileStatSignature)> {
    if let Some(found) = probe_contained_regular_sidecar(files, relative_path) {
        return Some(found);
    }
    #[cfg(unix)]
    if let Some(stem) = relative_path.strip_suffix(".xmp") {
        let upper = format!("{stem}.XMP");
        return probe_contained_regular_sidecar(files, &upper);
    }
    None
}

/// Resolves all contained regular companion `.xmp` sidecars paired with `file_rel` (preferred
/// `<file>.xmp` first, then unambiguous fallback `<stem>.xmp`), using `O(1)` `stat` fast paths
/// and reading the parent directory only when a fallback `<stem>.xmp` actually exists on disk.
fn resolve_companion_sidecars_for_file(
    files: &FileStore,
    file_rel: &str,
    ignore_moved_sibling_name: Option<&str>,
) -> Vec<ResolvedCompanionSidecar> {
    if is_xmp_sidecar_path(file_rel) {
        return Vec::new();
    }
    let mut resolved = Vec::new();

    let preferred_rel = preferred_xmp_sidecar_path(file_rel);
    if let Some((canonical_rel, abs, _)) =
        probe_contained_regular_sidecar_case_tolerant(files, &preferred_rel)
    {
        resolved.push(ResolvedCompanionSidecar {
            absolute_path: abs,
            kind: CompanionSidecarKind::Preferred,
            relative_path: canonical_rel,
        });
    }

    if let Some(fallback_rel) = fallback_xmp_sidecar_path_for_file(file_rel) {
        if let Some((canonical_rel, abs, _)) =
            probe_contained_regular_sidecar_case_tolerant(files, &fallback_rel)
        {
            let already_seen = resolved.iter().any(|existing| {
                existing.relative_path == canonical_rel
                    || FileStore::is_same_physical_file(&existing.absolute_path, &abs)
            });
            if !already_seen
                && abs.parent().is_some_and(|dir| {
                    is_fallback_sidecar_unambiguous_in_dir(
                        files,
                        file_rel,
                        dir,
                        ignore_moved_sibling_name,
                    )
                })
            {
                resolved.push(ResolvedCompanionSidecar {
                    absolute_path: abs,
                    kind: CompanionSidecarKind::Fallback,
                    relative_path: canonical_rel,
                });
            }
        }
    }

    resolved
}

/// Resolves a contained non-symlink parent directory inside `files` (`""` resolves to vault root).
fn resolve_contained_parent_dir(files: &FileStore, parent_rel: &str) -> Option<PathBuf> {
    if parent_rel.is_empty() {
        return Some(files.canonical_root().to_path_buf());
    }
    let parsed = crate::runtime::RelativeFolderPath::parse(parent_rel).ok()?;
    files.resolve_contained_directory(&parsed).ok()
}

/// Checks whether `relative_path` exists as a contained regular non-excluded file and returns its
/// `(relative_path, absolute_path, stat)`.
fn probe_contained_regular_sidecar(
    files: &FileStore,
    relative_path: &str,
) -> Option<(String, PathBuf, FileStatSignature)> {
    let validated = RelativeVaultPath::parse(relative_path).ok()?;
    files.ensure_file_not_excluded(validated.as_str()).ok()?;
    let abs = files.resolve_contained_file(&validated).ok()?;
    let meta = fs::symlink_metadata(&abs).ok()?;
    if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() {
        return None;
    }
    let canonical_rel = files
        .canonical_relative_path(&abs)
        .unwrap_or_else(|| validated.as_str().to_owned());
    Some((canonical_rel, abs, FileStatSignature::from_metadata(&meta)))
}

/// Reads an `.xmp` sidecar file boundedly and extracts tags leniently (never failing indexing).
fn read_xmp_sidecar_tags_lossy(sidecar_abs: &Path) -> Vec<String> {
    let Ok(bytes) =
        read_regular_file_bounded_bytes(sidecar_abs, MAX_XMP_PACKET_BYTES, |length, max_length| {
            CoreError::RawTextFileTooLarge { length, max_length }
        })
    else {
        return Vec::new();
    };
    extract_tags_from_xmp_bytes(&bytes).map_or_else(|_| Vec::new(), |parsed| parsed.tags)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static SIDECAR_TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = SIDECAR_TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-sidecar-ops-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn copy_move_and_delete_companion_sidecar_lifecycle() {
        let workspace = unique_temp_dir("sidecar-lifecycle");
        let vault_root = workspace.join("vault");
        fs::create_dir_all(&vault_root).expect("create vault dir");

        let files = FileStore::open(vault_root.to_str().expect("utf8"), &[]).expect("open store");
        fs::write(vault_root.join("src.jpg"), b"jpg").expect("write src image");
        fs::write(vault_root.join("src.jpg.xmp"), b"<x:xmpmeta/>").expect("write src sidecar");
        fs::write(vault_root.join("copied.jpg"), b"jpg").expect("write copied image");

        let copied = copy_companion_sidecars_if_present(&files, "src.jpg", "copied.jpg");
        assert!(copied.failure.is_none());
        assert_eq!(copied.copied.len(), 1);
        assert_eq!(copied.copied[0].0, "copied.jpg.xmp");
        assert!(vault_root.join("copied.jpg.xmp").is_file());

        fs::write(vault_root.join("moved.jpg"), b"jpg").expect("write moved image");
        let moved = move_companion_sidecars_if_present(&files, "copied.jpg", "moved.jpg");
        assert!(moved.failure.is_none());
        assert_eq!(
            moved.moved,
            vec![("copied.jpg.xmp".to_owned(), "moved.jpg.xmp".to_owned())]
        );
        assert!(!vault_root.join("copied.jpg.xmp").exists());
        assert!(vault_root.join("moved.jpg.xmp").is_file());

        let deleted = delete_companion_sidecars_if_present(&files, "moved.jpg");
        assert!(deleted.failure.is_none());
        assert_eq!(deleted.deleted, vec!["moved.jpg.xmp".to_owned()]);
        assert!(!vault_root.join("moved.jpg.xmp").exists());

        let _ = fs::remove_dir_all(&workspace);
    }

    #[cfg(unix)]
    #[test]
    fn copy_and_move_companion_sidecar_reject_symlinked_targets() {
        use std::os::unix::fs::symlink;

        let workspace = unique_temp_dir("symlink-reject");
        let vault_root = workspace.join("vault");
        let outside = workspace.join("outside.xmp");
        fs::create_dir_all(&vault_root).expect("create vault dir");
        fs::write(&outside, b"outside-sentinel").expect("write outside sentinel");

        let files = FileStore::open(vault_root.to_str().expect("utf8"), &[]).expect("open store");
        fs::write(vault_root.join("src.jpg"), b"jpg").expect("write src image");
        fs::write(vault_root.join("src.jpg.xmp"), b"<x:xmpmeta/>").expect("write src sidecar");
        fs::write(vault_root.join("dst.jpg"), b"jpg").expect("write dst image");
        symlink(&outside, vault_root.join("dst.jpg.xmp")).expect("create target symlink");

        let copy_outcome = copy_companion_sidecars_if_present(&files, "src.jpg", "dst.jpg");
        assert!(
            matches!(
                copy_outcome.failure,
                Some(CoreError::InvalidRelativeVaultPath)
            ),
            "expected InvalidRelativeVaultPath on symlink copy target, got {:?}",
            copy_outcome.failure
        );

        let move_outcome = move_companion_sidecars_if_present(&files, "src.jpg", "dst.jpg");
        assert!(
            matches!(
                move_outcome.failure,
                Some(CoreError::InvalidRelativeVaultPath)
            ),
            "expected InvalidRelativeVaultPath on symlink move target, got {:?}",
            move_outcome.failure
        );

        assert_eq!(
            fs::read(&outside).expect("read outside sentinel"),
            b"outside-sentinel",
            "outside target must stay untouched"
        );
        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn universal_companion_sidecar_follows_arbitrary_files_and_upgrades_ambiguous_fallback_target()
    {
        let workspace = unique_temp_dir("universal-companion");
        let vault_root = workspace.join("vault");
        fs::create_dir_all(vault_root.join("inbox")).expect("create inbox dir");
        fs::create_dir_all(vault_root.join("archive")).expect("create archive dir");

        let files = FileStore::open(vault_root.to_str().expect("utf8"), &[]).expect("open store");

        // 1. Arbitrary PDF with fallback <stem>.xmp moved into archive/ where report.jpg already exists:
        //    must upgrade moved sidecar to archive/report.pdf.xmp so it stays unambiguous.
        fs::write(vault_root.join("inbox/report.xmp"), b"<x:xmpmeta/>")
            .expect("write fallback sidecar");
        fs::write(vault_root.join("archive/report.jpg"), b"jpg").expect("write competing sibling");
        fs::write(vault_root.join("archive/report.pdf"), b"%PDF-1.7")
            .expect("write moved pdf destination");

        let move_outcome =
            move_companion_sidecars_if_present(&files, "inbox/report.pdf", "archive/report.pdf");
        assert!(
            move_outcome.failure.is_none(),
            "unexpected move failure: {:?}",
            move_outcome.failure
        );
        assert_eq!(
            move_outcome.moved,
            vec![(
                "inbox/report.xmp".to_owned(),
                "archive/report.pdf.xmp".to_owned()
            )]
        );
        assert!(!vault_root.join("inbox/report.xmp").exists());
        assert!(vault_root.join("archive/report.pdf.xmp").is_file());

        // 2. Copying arbitrary PDF copies its companion sidecar too.
        fs::write(vault_root.join("archive/report-copy.pdf"), b"%PDF-1.7")
            .expect("write copied pdf");
        let copy_outcome = copy_companion_sidecars_if_present(
            &files,
            "archive/report.pdf",
            "archive/report-copy.pdf",
        );
        assert!(copy_outcome.failure.is_none());
        assert_eq!(copy_outcome.copied.len(), 1);
        assert_eq!(copy_outcome.copied[0].0, "archive/report-copy.pdf.xmp");
        assert!(vault_root.join("archive/report-copy.pdf.xmp").is_file());

        // 3. Deleting arbitrary PDF deletes its companion sidecar too.
        let delete_outcome =
            delete_companion_sidecars_if_present(&files, "archive/report-copy.pdf");
        assert!(delete_outcome.failure.is_none());
        assert_eq!(
            delete_outcome.deleted,
            vec!["archive/report-copy.pdf.xmp".to_owned()]
        );
        assert!(!vault_root.join("archive/report-copy.pdf.xmp").exists());

        // 4. Moving an .xmp file itself never moves a chained .xmp.xmp file.
        fs::write(vault_root.join("inbox/solo.xmp.xmp"), b"<x:xmpmeta/>")
            .expect("write chained xmp");
        fs::write(vault_root.join("archive/solo.xmp"), b"<x:xmpmeta/>")
            .expect("write moved solo xmp");
        let chained =
            move_companion_sidecars_if_present(&files, "inbox/solo.xmp", "archive/solo.xmp");
        assert_eq!(chained.moved, Vec::new());
        assert!(chained.failure.is_none());
        assert!(vault_root.join("inbox/solo.xmp.xmp").is_file());

        // 5. Same-folder case-only rename with a fallback `<stem>.xmp` must not treat the already
        //    renamed target as a competing sibling.
        fs::write(vault_root.join("inbox/casefile.pdf"), b"%PDF-1.7")
            .expect("write renamed lowercase pdf");
        fs::write(vault_root.join("inbox/CaseFile.xmp"), b"<x:xmpmeta/>")
            .expect("write uppercase fallback sidecar");
        let case_move =
            move_companion_sidecars_if_present(&files, "inbox/CaseFile.pdf", "inbox/casefile.pdf");
        assert!(
            case_move.failure.is_none(),
            "case-only rename must not fail: {:?}",
            case_move.failure
        );
        assert_eq!(
            case_move.moved,
            vec![(
                "inbox/CaseFile.xmp".to_owned(),
                "inbox/casefile.xmp".to_owned()
            )]
        );
        assert!(vault_root.join("inbox/casefile.xmp").is_file());

        let _ = fs::remove_dir_all(&workspace);
    }
}
