// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Companion `.xmp` sidecar resolution, on-disk tag inspection, and best-effort sidecar move,
//! copy, and delete operations paired with taggable media file lifecycle mutations.

use std::fs;
use std::path::{Path, PathBuf};

use stratomicon_library::{
    extract_tags_from_xmp_bytes, fallback_xmp_sidecar_path, is_taggable_media_path,
    preferred_xmp_sidecar_path, resolve_paired_media_for_xmp, MAX_XMP_PACKET_BYTES,
};

use crate::error::CoreError;
use crate::fs_util::{
    is_symlink_or_reparse_point, read_regular_file_bounded_bytes, remove_file_if_exists,
    rename_with_retry, write_bytes_atomically, FileStatSignature,
};
use crate::runtime::RelativeVaultPath;
use crate::storage::files::FileStore;

use super::containers::extract_embedded_image_tags_streaming;
use super::types::{FileTagSource, PreparedVaultFileTags};

/// Best-effort companion `.xmp` sidecar copy paired with a copied taggable media file.
pub(crate) fn copy_companion_sidecar_if_present(
    files: &FileStore,
    source_image_rel: &str,
    target_image_rel: &str,
) -> Option<String> {
    if !is_taggable_media_path(source_image_rel) || !is_taggable_media_path(target_image_rel) {
        return None;
    }
    let (_, source_sidecar_abs, _) = resolve_existing_sidecar_for_image(files, source_image_rel)?;
    let bytes = read_regular_file_bounded_bytes(
        &source_sidecar_abs,
        MAX_XMP_PACKET_BYTES,
        |length, max_length| CoreError::RawTextFileTooLarge { length, max_length },
    )
    .ok()?;
    let target_sidecar_rel = preferred_xmp_sidecar_path(target_image_rel);
    let target_validated = RelativeVaultPath::parse(&target_sidecar_rel).ok()?;
    if files
        .ensure_file_not_excluded(target_validated.as_str())
        .is_err()
    {
        return None;
    }
    let target_image_validated = RelativeVaultPath::parse(target_image_rel).ok()?;
    let target_image_abs = files.resolve_contained_file(&target_image_validated).ok()?;
    let target_sidecar_abs = target_image_abs
        .parent()?
        .join(Path::new(target_validated.as_str()).file_name()?);
    if fs::symlink_metadata(&target_sidecar_abs).is_ok() {
        return None;
    }
    write_bytes_atomically(
        &target_sidecar_abs,
        ".stratomicon-xmp-",
        ".tmp",
        &bytes,
        false,
        CoreError::InvalidRelativeVaultPath,
    )
    .ok()?;
    Some(target_sidecar_rel)
}

/// Best-effort companion `.xmp` sidecar deletion paired with a deleted taggable media file.
pub(crate) fn delete_companion_sidecar_if_present(
    files: &FileStore,
    deleted_image_rel: &str,
) -> Option<String> {
    if !is_taggable_media_path(deleted_image_rel) {
        return None;
    }
    let (sidecar_rel, sidecar_abs, _) =
        resolve_existing_sidecar_for_image(files, deleted_image_rel)?;
    if remove_file_if_exists(&sidecar_abs).is_ok() {
        Some(sidecar_rel)
    } else {
        None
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

/// Best-effort companion `.xmp` sidecar move paired with a moved/renamed taggable media file.
pub(crate) fn move_companion_sidecar_if_present(
    files: &FileStore,
    old_image_rel: &str,
    new_image_rel: &str,
) -> Option<String> {
    if !is_taggable_media_path(old_image_rel) || !is_taggable_media_path(new_image_rel) {
        return None;
    }
    let old_preferred = preferred_xmp_sidecar_path(old_image_rel);
    let (old_sidecar_rel, old_sidecar_abs, _) =
        resolve_existing_sidecar_for_image(files, old_image_rel)?;
    let new_sidecar_rel = if old_sidecar_rel == old_preferred {
        preferred_xmp_sidecar_path(new_image_rel)
    } else {
        fallback_xmp_sidecar_path(new_image_rel)
            .unwrap_or_else(|| preferred_xmp_sidecar_path(new_image_rel))
    };
    let new_validated = RelativeVaultPath::parse(&new_sidecar_rel).ok()?;
    if files
        .ensure_file_not_excluded(new_validated.as_str())
        .is_err()
    {
        return None;
    }
    let new_image_validated = RelativeVaultPath::parse(new_image_rel).ok()?;
    let new_image_abs = files.resolve_contained_file(&new_image_validated).ok()?;
    let new_sidecar_abs = new_image_abs
        .parent()?
        .join(Path::new(new_validated.as_str()).file_name()?);

    if fs::symlink_metadata(&new_sidecar_abs).is_ok()
        && !FileStore::is_same_physical_file(&old_sidecar_abs, &new_sidecar_abs)
    {
        return None;
    }
    match rename_with_retry(&old_sidecar_abs, &new_sidecar_abs) {
        Ok(()) => Some(new_sidecar_rel),
        Err(_) => None,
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
