// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Companion `.xmp` sidecar resolution, on-disk tag inspection, and best-effort sidecar move,
//! copy, and delete operations paired with taggable media file lifecycle mutations.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use stratomicon_library::{
    extract_tags_from_xmp_bytes, fallback_xmp_sidecar_path, is_taggable_media_path,
    preferred_xmp_sidecar_path, resolve_paired_media_for_xmp, MAX_XMP_PACKET_BYTES,
};

use crate::error::CoreError;
use crate::fs_util::{
    is_symlink_or_reparse_point, read_regular_file_bounded_bytes, remove_file_if_exists,
    rename_with_retry, write_bytes_atomically_new, FileStatSignature,
};
use crate::runtime::RelativeVaultPath;
use crate::storage::files::FileStore;

use super::containers::extract_embedded_image_tags_streaming;
use super::types::{FileTagSource, PreparedVaultFileTags};

/// Best-effort companion `.xmp` sidecar copy paired with a copied taggable media file.
///
/// # Errors
///
/// Returns [`CoreError`] when containment fails, the target sidecar path is symlinked or a
/// non-regular entry, or atomic sidecar creation fails.
pub(crate) fn copy_companion_sidecar_if_present(
    files: &FileStore,
    source_image_rel: &str,
    target_image_rel: &str,
) -> Result<Option<String>, CoreError> {
    if !is_taggable_media_path(source_image_rel) || !is_taggable_media_path(target_image_rel) {
        return Ok(None);
    }
    let Some((_, source_sidecar_abs, _)) =
        resolve_existing_sidecar_for_image(files, source_image_rel)
    else {
        return Ok(None);
    };
    let bytes = read_regular_file_bounded_bytes(
        &source_sidecar_abs,
        MAX_XMP_PACKET_BYTES,
        |length, max_length| CoreError::RawTextFileTooLarge { length, max_length },
    )?;
    let target_sidecar_rel = preferred_xmp_sidecar_path(target_image_rel);
    let target_validated = RelativeVaultPath::parse(&target_sidecar_rel)?;
    if files
        .ensure_file_not_excluded(target_validated.as_str())
        .is_err()
    {
        return Ok(None);
    }
    let target_image_validated = RelativeVaultPath::parse(target_image_rel)?;
    let target_image_abs = files.resolve_contained_file(&target_image_validated)?;
    let target_sidecar_abs = target_image_abs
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
        Ok(()) => Ok(Some(target_sidecar_rel)),
        Err(CoreError::TargetPathExists) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Best-effort companion `.xmp` sidecar deletion paired with a deleted taggable media file.
///
/// # Errors
///
/// Returns [`CoreError`] when containment fails, the resolved sidecar became a symlink or
/// non-regular entry, or file removal fails.
pub(crate) fn delete_companion_sidecar_if_present(
    files: &FileStore,
    deleted_image_rel: &str,
) -> Result<Option<String>, CoreError> {
    if !is_taggable_media_path(deleted_image_rel) {
        return Ok(None);
    }
    let Some((sidecar_rel, sidecar_abs, _)) =
        resolve_existing_sidecar_for_image(files, deleted_image_rel)
    else {
        return Ok(None);
    };
    files.ensure_within_vault_root_and_not_excluded(&sidecar_abs, false)?;
    match fs::symlink_metadata(&sidecar_abs) {
        Ok(meta) if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() => {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        Ok(_) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(CoreError::Io(error)),
    }
    remove_file_if_exists(&sidecar_abs)?;
    Ok(Some(sidecar_rel))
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
///
/// # Errors
///
/// Returns [`CoreError`] when containment fails, the target sidecar path is symlinked or a
/// non-regular entry, or the rename fails.
pub(crate) fn move_companion_sidecar_if_present(
    files: &FileStore,
    old_image_rel: &str,
    new_image_rel: &str,
) -> Result<Option<String>, CoreError> {
    if !is_taggable_media_path(old_image_rel) || !is_taggable_media_path(new_image_rel) {
        return Ok(None);
    }
    let old_preferred = preferred_xmp_sidecar_path(old_image_rel);
    let Some((old_sidecar_rel, old_sidecar_abs, _)) =
        resolve_existing_sidecar_for_image(files, old_image_rel)
    else {
        return Ok(None);
    };
    let new_sidecar_rel = if old_sidecar_rel == old_preferred {
        preferred_xmp_sidecar_path(new_image_rel)
    } else {
        fallback_xmp_sidecar_path(new_image_rel)
            .unwrap_or_else(|| preferred_xmp_sidecar_path(new_image_rel))
    };
    let new_validated = RelativeVaultPath::parse(&new_sidecar_rel)?;
    if files
        .ensure_file_not_excluded(new_validated.as_str())
        .is_err()
    {
        return Ok(None);
    }
    let new_image_validated = RelativeVaultPath::parse(new_image_rel)?;
    let new_image_abs = files.resolve_contained_file(&new_image_validated)?;
    let new_sidecar_abs = new_image_abs
        .parent()
        .ok_or(CoreError::InvalidRelativeVaultPath)?
        .join(
            Path::new(new_validated.as_str())
                .file_name()
                .ok_or(CoreError::InvalidRelativeVaultPath)?,
        );
    files.ensure_within_vault_root_and_not_excluded(&old_sidecar_abs, false)?;
    files.ensure_within_vault_root_and_not_excluded(&new_sidecar_abs, false)?;

    match fs::symlink_metadata(&new_sidecar_abs) {
        Ok(meta) => {
            if is_symlink_or_reparse_point(&meta) || !meta.file_type().is_file() {
                return Err(CoreError::InvalidRelativeVaultPath);
            }
            if !FileStore::is_same_physical_file(&old_sidecar_abs, &new_sidecar_abs) {
                return Ok(None);
            }
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(CoreError::Io(error)),
    }
    rename_with_retry(&old_sidecar_abs, &new_sidecar_abs)?;
    Ok(Some(new_sidecar_rel))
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

        let copied = copy_companion_sidecar_if_present(&files, "src.jpg", "copied.jpg")
            .expect("copy companion sidecar");
        assert_eq!(copied.as_deref(), Some("copied.jpg.xmp"));
        assert!(vault_root.join("copied.jpg.xmp").is_file());

        fs::write(vault_root.join("moved.jpg"), b"jpg").expect("write moved image");
        let moved = move_companion_sidecar_if_present(&files, "copied.jpg", "moved.jpg")
            .expect("move companion sidecar");
        assert_eq!(moved.as_deref(), Some("moved.jpg.xmp"));
        assert!(!vault_root.join("copied.jpg.xmp").exists());
        assert!(vault_root.join("moved.jpg.xmp").is_file());

        let deleted = delete_companion_sidecar_if_present(&files, "moved.jpg")
            .expect("delete companion sidecar");
        assert_eq!(deleted.as_deref(), Some("moved.jpg.xmp"));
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

        let copy_err = copy_companion_sidecar_if_present(&files, "src.jpg", "dst.jpg")
            .expect_err("copy must reject symlink target sidecar");
        assert!(
            matches!(copy_err, CoreError::InvalidRelativeVaultPath),
            "expected InvalidRelativeVaultPath on symlink copy target, got {copy_err:?}"
        );

        let move_err = move_companion_sidecar_if_present(&files, "src.jpg", "dst.jpg")
            .expect_err("move must reject symlink target sidecar");
        assert!(
            matches!(move_err, CoreError::InvalidRelativeVaultPath),
            "expected InvalidRelativeVaultPath on symlink move target, got {move_err:?}"
        );

        assert_eq!(
            fs::read(&outside).expect("read outside sentinel"),
            b"outside-sentinel",
            "outside target must stay untouched"
        );
        let _ = fs::remove_dir_all(&workspace);
    }
}
