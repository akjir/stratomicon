// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault file discovery, containment checks, bounded reads/writes, and file copy/move/delete ops.

use std::collections::{HashMap, HashSet};
#[cfg(unix)]
use std::ffi::OsStr;
use std::fs::{self, Metadata};
use std::io::{ErrorKind, Read};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

use rayon::prelude::{IntoParallelRefIterator, ParallelIterator};
use stratomicon_library::{
    extract_relative_file_name, extract_relative_parent_folder, is_valid_relative_path_segment,
    is_xmp_sidecar_path, mime_type_for_path, split_file_name_stem_extension,
    strip_xmp_sidecar_extension, system_time_to_unix_ms, PathExclusionSet,
};
use stratomicon_plugin::{has_nom_extension, TEXT_SNIFF_BYTES};

use crate::error::CoreError;
use crate::fs_util::{
    canonicalize_contained_regular_file_retrying, is_symlink_file_type,
    is_symlink_or_reparse_point, open_regular_file_nofollow, read_regular_file_bounded_bytes,
    retry_windows_transient_io, run_bounded_parallel, segments_eq_case_insensitive,
    strip_path_prefix_with_case,
};
use crate::runtime::{RelativeFolderPath, RelativeVaultPath, MAX_RELATIVE_PATH_BYTES};

use super::types::{VaultFileEntry, MAX_VAULT_LISTED_FILES};

/// Mutable buffers updated while scanning one verified contained directory.
struct DirectoryScanBuffers<'a> {
    discovered_files: &'a mut Vec<VaultFileEntry>,
    discovered_folders: &'a mut Vec<String>,
    local_visited_folders: &'a mut usize,
    pending: &'a mut Vec<(PathBuf, String)>,
}

/// Traversal mode controlling folder collection and recursion bounds during vault discovery.
#[derive(Clone, Copy)]
enum DirectoryScanMode {
    CollectFilesAndFolders { max_folders: usize },
    RecursiveFilesOnly { max_folders: usize },
    ShallowFilesOnly,
}

/// Shared atomic counters enforcing file and folder limits across parallel subtree workers.
struct DiscoveryLimits {
    files: AtomicUsize,
    folders: AtomicUsize,
}

/// Shared read-only traversal context passed through vault entry discovery helpers.
struct EntryScanContext<'a> {
    canonical_root: &'a Path,
    entity_meta_by_path: &'a HashMap<&'a str, (&'a str, &'a str)>,
    exclusions: &'a PathExclusionSet,
    vault_root: &'a Path,
}

/// Controls how discovered subdirectories are tracked and bounded during vault entry scans.
#[cfg(test)]
enum FolderTracking<'a> {
    Collect {
        folders: &'a mut Vec<String>,
        max_folders: usize,
    },
    Ignore,
}

/// Output collected by one parallel subtree worker during multi-folder vault discovery.
struct SubtreeDiscoveryOutput {
    files: Vec<VaultFileEntry>,
    folders: Vec<String>,
}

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

/// Derives the normalized forward-slash vault-relative path for `canonical_target` relative to
/// `canonical_root`, preserving the true on-disk casing of `canonical_target`.
#[must_use]
pub(crate) fn canonical_relative_path_with_root(
    canonical_root: &Path,
    canonical_target: &Path,
) -> Option<String> {
    let stripped = strip_path_prefix_with_case(canonical_target, canonical_root, true)?;
    let mut parts = Vec::new();
    for component in stripped.components() {
        match component {
            Component::Normal(segment) => {
                let text = segment.to_str()?;
                if text.starts_with('.') {
                    return None;
                }
                parts.push(text);
            }
            _ => return None,
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

/// Discovers all non-hidden regular files in `vault_root`, associating indexed `.nom` IDs and directives.
///
/// # Errors
///
/// Returns [`CoreError`] when directory traversal or path validation fails.
pub(crate) fn discover_vault_files(
    canonical_root: &Path,
    vault_root: &Path,
    max_folders: usize,
    entity_meta_by_path: &HashMap<&str, (&str, &str)>,
    exclusions: &PathExclusionSet,
) -> Result<Vec<VaultFileEntry>, CoreError> {
    discover_vault_files_scoped(
        canonical_root,
        vault_root,
        vault_root,
        true,
        max_folders,
        entity_meta_by_path,
        exclusions,
    )
}

/// Discovers all non-hidden regular files and directories in `vault_root` in one single
/// parallelized directory walk.
///
/// # Errors
///
/// Returns [`CoreError`] when directory traversal, path validation, or vault file/folder bounds fail.
pub(crate) fn discover_vault_files_and_folders(
    canonical_root: &Path,
    vault_root: &Path,
    entity_meta_by_path: &HashMap<&str, (&str, &str)>,
    max_folders: usize,
    exclusions: &PathExclusionSet,
) -> Result<(Vec<VaultFileEntry>, Vec<String>), CoreError> {
    let context = EntryScanContext {
        canonical_root,
        entity_meta_by_path,
        exclusions,
        vault_root,
    };
    discover_vault_entries_with_mode(
        &context,
        vault_root,
        DirectoryScanMode::CollectFilesAndFolders { max_folders },
    )
}

/// Discovers non-hidden regular files starting at `start_directory` inside `vault_root`,
/// optionally scanning only direct children when `recursive` is false.
///
/// # Errors
///
/// Returns [`CoreError`] when directory traversal, path validation, or folder bounds fail.
pub(crate) fn discover_vault_files_scoped(
    canonical_root: &Path,
    vault_root: &Path,
    start_directory: &Path,
    recursive: bool,
    max_folders: usize,
    entity_meta_by_path: &HashMap<&str, (&str, &str)>,
    exclusions: &PathExclusionSet,
) -> Result<Vec<VaultFileEntry>, CoreError> {
    let context = EntryScanContext {
        canonical_root,
        entity_meta_by_path,
        exclusions,
        vault_root,
    };
    let mode = if recursive {
        DirectoryScanMode::RecursiveFilesOnly { max_folders }
    } else {
        DirectoryScanMode::ShallowFilesOnly
    };
    let (discovered, _) = discover_vault_entries_with_mode(&context, start_directory, mode)?;
    Ok(discovered)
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
                if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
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
    if !is_strictly_contained_non_hidden_path(canonical_root, &canonical_parent)
        || !canonical_parent.is_dir()
    {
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
    if let Ok(metadata) = fs::symlink_metadata(&target_absolute) {
        if is_symlink_or_reparse_point(&metadata) {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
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
        if is_symlink_or_reparse_point(&target_metadata) {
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

/// Verifies that a queued non-root `directory` still exists as a real non-symlink directory
/// canonically contained within `canonical_root`, returning `Ok(false)` to skip vanished,
/// symlink-swapped, or escaped directories without failing the scan.
///
/// # Errors
///
/// Returns [`CoreError::Io`] on non-`NotFound` metadata or canonicalization failures.
pub(crate) fn is_safe_contained_subdirectory(
    canonical_root: &Path,
    vault_root: &Path,
    directory: &Path,
) -> Result<bool, CoreError> {
    if directory == vault_root {
        return Ok(true);
    }
    let metadata = match fs::symlink_metadata(directory) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(CoreError::Io(error)),
    };
    if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_dir() {
        return Ok(false);
    }
    let canonical_directory = match fs::canonicalize(directory) {
        Ok(path) => path,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(CoreError::Io(error)),
    };
    Ok(is_strictly_contained_non_hidden_path(
        canonical_root,
        &canonical_directory,
    ))
}

/// Returns true when `left` and `right` refer to the exact same directory entry on disk.
///
/// On Unix, detects case-insensitive filesystem aliases (such as Android FUSE/vfat where
/// `realpath` preserves caller casing) via `(dev, ino)` equality while rejecting distinct hard
/// links (`alpha.nom` vs `beta.nom`, or case-differing hard links coexisting in the same
/// directory on case-sensitive filesystems). On non-Unix, compares canonical non-symlink paths.
#[must_use]
pub(crate) fn is_same_physical_file(left: &Path, right: &Path) -> bool {
    if left == right {
        return true;
    }
    let (Ok(left_meta), Ok(right_meta)) = (fs::symlink_metadata(left), fs::symlink_metadata(right))
    else {
        return false;
    };
    if is_symlink_or_reparse_point(&left_meta) || is_symlink_or_reparse_point(&right_meta) {
        return false;
    }
    #[cfg(unix)]
    {
        if left_meta.dev() != right_meta.dev() || left_meta.ino() != right_meta.ino() {
            return false;
        }
        let (Ok(left_canonical), Ok(right_canonical)) =
            (fs::canonicalize(left), fs::canonicalize(right))
        else {
            return false;
        };
        if left_canonical == right_canonical {
            return true;
        }
        is_same_unix_case_alias(&left_canonical, &right_canonical, left_meta.nlink())
    }
    #[cfg(not(unix))]
    {
        match (fs::canonicalize(left), fs::canonicalize(right)) {
            (Ok(left_canonical), Ok(right_canonical)) => left_canonical == right_canonical,
            _ => false,
        }
    }
}

/// Test-only Unix helper simulating a case-insensitive mount (such as Android `FUSE`/`vfat`) on
/// case-sensitive Linux filesystems when unit tests opt into cross-directory hard-link aliases.
#[cfg(all(test, unix))]
#[must_use]
pub(crate) fn is_same_physical_file_simulating_case_insensitive_mount(
    left: &Path,
    right: &Path,
) -> bool {
    if is_same_physical_file(left, right) {
        return true;
    }
    let (Ok(left_meta), Ok(right_meta)) = (fs::symlink_metadata(left), fs::symlink_metadata(right))
    else {
        return false;
    };
    if is_symlink_or_reparse_point(&left_meta)
        || is_symlink_or_reparse_point(&right_meta)
        || left_meta.dev() != right_meta.dev()
        || left_meta.ino() != right_meta.ino()
    {
        return false;
    }
    let (Ok(left_canonical), Ok(right_canonical)) =
        (fs::canonicalize(left), fs::canonicalize(right))
    else {
        return false;
    };
    let mut left_components = left_canonical.components();
    let mut right_components = right_canonical.components();
    loop {
        match (left_components.next(), right_components.next()) {
            (Some(left_component), Some(right_component)) => {
                if left_component == right_component {
                    continue;
                }
                let (Component::Normal(left_name), Component::Normal(right_name)) =
                    (left_component, right_component)
                else {
                    return false;
                };
                let (Some(left_text), Some(right_text)) = (left_name.to_str(), right_name.to_str())
                else {
                    return false;
                };
                if !segments_eq_case_insensitive(left_text, right_text) {
                    return false;
                }
            }
            (None, None) => return true,
            _ => return false,
        }
    }
}

/// Returns true when `canonical_path` lies strictly beneath `canonical_root` with normal,
/// valid UTF-8, non-hidden (non-dot-prefixed) components.
#[must_use]
pub(crate) fn is_strictly_contained_non_hidden_path(
    canonical_root: &Path,
    canonical_path: &Path,
) -> bool {
    let Ok(relative) = canonical_path.strip_prefix(canonical_root) else {
        return false;
    };
    let mut component_count: usize = 0;
    for component in relative.components() {
        match component {
            Component::Normal(part) => {
                let Some(text) = part.to_str() else {
                    return false;
                };
                if text.starts_with('.') {
                    return false;
                }
                component_count += 1;
            }
            _ => return false,
        }
    }
    component_count > 0
}

/// Reads at most `max_bytes` from an already-validated regular non-symlink binary file on disk,
/// returning [`CoreError::BinaryFileTooLarge`] when the file exceeds `max_bytes`.
///
/// # Errors
///
/// Returns [`CoreError`] when metadata checks fail, the file exceeds `max_bytes`, or reading fails.
pub(crate) fn read_bounded_binary_bytes(
    path: &Path,
    max_bytes: usize,
) -> Result<Vec<u8>, CoreError> {
    read_regular_file_bounded_bytes(path, max_bytes, |length, max_length| {
        CoreError::BinaryFileTooLarge { length, max_length }
    })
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

/// Reads the leading [`TEXT_SNIFF_BYTES`] prefix and exact file size for classification with
/// no-follow regular-file open verification.
///
/// # Errors
///
/// Returns [`CoreError`] when opening, verifying, or reading the target file fails.
pub(crate) fn read_classification_sample(path: &Path) -> Result<(Vec<u8>, u64), CoreError> {
    let (file, open_metadata) = open_regular_file_nofollow(path)?;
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
/// Walks every ancestor segment with `symlink_metadata` before probing the leaf so intermediate
/// directory symlinks neither bypass hidden `.stratomicon/` isolation nor leak external file
/// existence.
///
/// # Errors
///
/// Returns [`CoreError::FileNotFound`] if missing or [`CoreError::InvalidRelativeVaultPath`] on
/// escape, hidden segment, symlink, or non-regular target.
pub(crate) fn resolve_contained_vault_file_with_root(
    canonical_root: &Path,
    vault_root: &Path,
    relative_path: &RelativeVaultPath,
) -> Result<PathBuf, CoreError> {
    let mut current = vault_root.to_path_buf();
    let mut segments = relative_path.as_str().split('/').peekable();
    let mut leaf_seen = false;
    while let Some(segment) = segments.next() {
        current.push(segment);
        if segments.peek().is_none() {
            leaf_seen = true;
            break;
        }
        let metadata = match retry_windows_transient_io(|| fs::symlink_metadata(&current)) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                return Err(CoreError::FileNotFound);
            }
            Err(error) => return Err(CoreError::Io(error)),
        };
        if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
    }
    if !leaf_seen {
        return Err(CoreError::InvalidRelativeVaultPath);
    }

    let (canonical_target, _) =
        canonicalize_contained_regular_file_retrying(&current, |canonical| {
            is_strictly_contained_non_hidden_path(canonical_root, canonical)
        })?;
    Ok(canonical_target)
}

/// Verifies every existing ancestor directory of `target_relative` inside `vault_root` without
/// creating directories on disk, returning the canonicalized deepest existing parent (or `None`
/// when no parent segments exist yet or the target sits at vault root).
///
/// # Errors
///
/// Returns [`CoreError::InvalidRelativeVaultPath`] on symlink/non-directory ancestor or containment
/// escape, or [`CoreError::Io`] on filesystem metadata failure.
pub(crate) fn resolve_deepest_existing_contained_parent_readonly(
    canonical_root: &Path,
    vault_root: &Path,
    target_relative: &str,
) -> Result<Option<PathBuf>, CoreError> {
    let parent_relative = extract_relative_parent_folder(target_relative);
    if parent_relative.is_empty() {
        return Ok(None);
    }

    let mut current = vault_root.to_path_buf();
    let mut deepest_existing: Option<PathBuf> = None;
    for segment in parent_relative.split('/') {
        current.push(segment);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => {
                if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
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
        if !is_strictly_contained_non_hidden_path(canonical_root, &canonical_parent)
            || !canonical_parent.is_dir()
        {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        return Ok(Some(canonical_parent));
    }
    Ok(None)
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
    let _ = resolve_deepest_existing_contained_parent_readonly(
        canonical_root,
        vault_root,
        target_relative,
    )?;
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
    verify_move_target_without_mkdir_with_identity(
        canonical_root,
        vault_root,
        source_absolute,
        source_relative,
        target_relative,
        is_same_physical_file,
    )
}

/// Test-only Unix variant of [`verify_move_target_without_mkdir`] simulating a case-insensitive
/// mount (such as Android `FUSE`/`vfat` or Windows `NTFS`) on case-sensitive Linux filesystems.
#[cfg(all(test, unix))]
pub(crate) fn verify_move_target_without_mkdir_simulating_case_insensitive_mount(
    canonical_root: &Path,
    vault_root: &Path,
    source_absolute: &Path,
    source_relative: &str,
    target_relative: &str,
) -> Result<(), CoreError> {
    verify_move_target_without_mkdir_with_identity(
        canonical_root,
        vault_root,
        source_absolute,
        source_relative,
        target_relative,
        is_same_physical_file_simulating_case_insensitive_mount,
    )
}

/// Builds a [`VaultFileEntry`] directly from an already-validated relative path, file name, and
/// regular-file [`Metadata`] without redundant path splitting or `String` cloning.
fn build_discovered_vault_file_entry(
    metadata: &Metadata,
    relative_path: String,
    file_name: String,
    is_nom: bool,
    entity_id: Option<String>,
    entity_directive: Option<String>,
) -> VaultFileEntry {
    VaultFileEntry {
        created_at_ms: metadata.created().ok().and_then(system_time_to_unix_ms),
        entity_directive,
        entity_id,
        file_name,
        is_hidden: false,
        is_nom,
        is_sidecar: false,
        mime_type: mime_type_for_path(&relative_path).to_owned(),
        modified_at_ms: metadata.modified().ok().and_then(system_time_to_unix_ms),
        relative_path,
        size_bytes: metadata.len(),
    }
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
        is_sidecar: false,
        mime_type: mime_type_for_path(normalized_relative_path).to_owned(),
        modified_at_ms: metadata.modified().ok().and_then(system_time_to_unix_ms),
        relative_path: normalized_relative_path.to_owned(),
        size_bytes: metadata.len(),
    }
}

/// Unified single-pass vault file/folder discovery engine parallelizing across top-level
/// subdirectories with bounded `rayon` workers whenever `>= 2` subdirectories exist.
fn discover_vault_entries_with_mode(
    context: &EntryScanContext<'_>,
    start_directory: &Path,
    mode: DirectoryScanMode,
) -> Result<(Vec<VaultFileEntry>, Vec<String>), CoreError> {
    let start_rel = derive_relative_folder_prefix(context.vault_root, start_directory);
    let mut discovered_files = Vec::new();
    let mut discovered_folders = Vec::new();
    let mut visited_folders: usize = 0;
    let mut top_subdirs: Vec<(PathBuf, String)> = Vec::new();

    let mut buffers = DirectoryScanBuffers {
        discovered_files: &mut discovered_files,
        discovered_folders: &mut discovered_folders,
        local_visited_folders: &mut visited_folders,
        pending: &mut top_subdirs,
    };
    scan_directory_with_rel(
        context,
        start_directory,
        &start_rel,
        mode,
        None,
        &mut buffers,
    )?;

    if !matches!(mode, DirectoryScanMode::ShallowFilesOnly) {
        if top_subdirs.len() == 1 {
            let mut sequential_buffers = DirectoryScanBuffers {
                discovered_files: &mut discovered_files,
                discovered_folders: &mut discovered_folders,
                local_visited_folders: &mut visited_folders,
                pending: &mut top_subdirs,
            };
            while let Some((subdir_path, subdir_rel)) = sequential_buffers.pending.pop() {
                scan_directory_with_rel(
                    context,
                    &subdir_path,
                    &subdir_rel,
                    mode,
                    None,
                    &mut sequential_buffers,
                )?;
            }
        } else if top_subdirs.len() >= 2 {
            top_subdirs.sort_unstable_by(|left, right| left.1.cmp(&right.1));
            let limits = DiscoveryLimits {
                files: AtomicUsize::new(discovered_files.len()),
                folders: AtomicUsize::new(visited_folders),
            };
            let results: Vec<Result<SubtreeDiscoveryOutput, CoreError>> =
                run_bounded_parallel(|| {
                    top_subdirs
                        .par_iter()
                        .map(|(subdir_path, subdir_rel)| {
                            scan_subtree_entries(context, subdir_path, subdir_rel, mode, &limits)
                        })
                        .collect()
                });
            let mut outputs = Vec::with_capacity(results.len());
            let mut extra_files: usize = 0;
            let mut extra_folders: usize = 0;
            for result in results {
                let output = result?;
                extra_files = extra_files.saturating_add(output.files.len());
                extra_folders = extra_folders.saturating_add(output.folders.len());
                outputs.push(output);
            }
            discovered_files.reserve_exact(extra_files);
            discovered_folders.reserve_exact(extra_folders);
            for output in outputs {
                discovered_files.extend(output.files);
                discovered_folders.extend(output.folders);
            }
        }
    }

    discovered_files.sort_unstable_by(|left, right| left.relative_path.cmp(&right.relative_path));
    mark_paired_xmp_sidecars(&mut discovered_files);
    if matches!(mode, DirectoryScanMode::CollectFilesAndFolders { .. }) {
        discovered_folders.sort_unstable();
    }
    Ok((discovered_files, discovered_folders))
}

/// Derives the normalized forward-slash relative prefix for `directory` beneath `vault_root`.
fn derive_relative_folder_prefix(vault_root: &Path, directory: &Path) -> String {
    if directory == vault_root {
        return String::new();
    }
    directory
        .strip_prefix(vault_root)
        .ok()
        .and_then(Path::to_str)
        .and_then(|raw| RelativeFolderPath::parse(raw).ok())
        .map_or_else(String::new, |parsed| parsed.as_str().to_owned())
}

/// Joins a validated non-hidden `parent_rel` (empty at vault root) and validated segment
/// `name_str`, enforcing [`MAX_RELATIVE_PATH_BYTES`] before allocating.
fn join_child_relative_path(parent_rel: &str, name_str: &str) -> Option<String> {
    let total_len = parent_rel
        .len()
        .saturating_add(usize::from(!parent_rel.is_empty()))
        .saturating_add(name_str.len());
    if total_len > MAX_RELATIVE_PATH_BYTES {
        return None;
    }
    if parent_rel.is_empty() {
        return Some(name_str.to_owned());
    }
    let mut joined = String::with_capacity(total_len);
    joined.push_str(parent_rel);
    joined.push('/');
    joined.push_str(name_str);
    Some(joined)
}

/// Checks a non-mutating upper-bound limit before issuing per-file metadata syscalls.
fn check_limit_before_stat(
    atomic: Option<&AtomicUsize>,
    local_count: usize,
    max_items: usize,
) -> Result<(), CoreError> {
    let reached = match atomic {
        Some(counter) => counter.load(Ordering::Relaxed) >= max_items,
        None => local_count >= max_items,
    };
    if reached {
        return Err(CoreError::VaultFileLimitExceeded {
            max_files: max_items,
        });
    }
    Ok(())
}

/// Atomically reserves one file or folder slot below `max_items` across parallel workers.
fn reserve_discovery_slot(
    atomic: Option<&AtomicUsize>,
    local_count: &mut usize,
    max_items: usize,
) -> Result<(), CoreError> {
    if let Some(counter) = atomic {
        if counter.fetch_add(1, Ordering::Relaxed) >= max_items {
            return Err(CoreError::VaultFileLimitExceeded {
                max_files: max_items,
            });
        }
    } else {
        if *local_count >= max_items {
            return Err(CoreError::VaultFileLimitExceeded {
                max_files: max_items,
            });
        }
        *local_count += 1;
    }
    Ok(())
}

/// Scans one top-level subdirectory subtree completely inside a parallel `rayon` worker.
fn scan_subtree_entries(
    context: &EntryScanContext<'_>,
    root_subdir: &Path,
    root_rel: &str,
    mode: DirectoryScanMode,
    limits: &DiscoveryLimits,
) -> Result<SubtreeDiscoveryOutput, CoreError> {
    let mut pending = vec![(root_subdir.to_path_buf(), root_rel.to_owned())];
    let mut files = Vec::new();
    let mut folders = Vec::new();
    let mut local_visited_folders: usize = 0;

    let mut buffers = DirectoryScanBuffers {
        discovered_files: &mut files,
        discovered_folders: &mut folders,
        local_visited_folders: &mut local_visited_folders,
        pending: &mut pending,
    };
    while let Some((directory, rel_prefix)) = buffers.pending.pop() {
        scan_directory_with_rel(
            context,
            &directory,
            &rel_prefix,
            mode,
            Some(limits),
            &mut buffers,
        )?;
    }
    Ok(SubtreeDiscoveryOutput { files, folders })
}

/// Scans direct children of `directory` (with pre-validated `parent_rel`), re-verifying non-root
/// containment before reading and avoiding redundant per-file `PathBuf` or path-parse allocations.
fn scan_directory_with_rel(
    context: &EntryScanContext<'_>,
    directory: &Path,
    parent_rel: &str,
    mode: DirectoryScanMode,
    limits: Option<&DiscoveryLimits>,
    buffers: &mut DirectoryScanBuffers<'_>,
) -> Result<(), CoreError> {
    if !is_safe_contained_subdirectory(context.canonical_root, context.vault_root, directory)? {
        return Ok(());
    }
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if directory != context.vault_root && error.kind() == ErrorKind::NotFound => {
            return Ok(());
        }
        Err(error) => return Err(CoreError::Io(error)),
    };
    for entry_result in entries {
        let entry = match entry_result {
            Ok(entry) => entry,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(CoreError::Io(error)),
        };
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(CoreError::Io(error)),
        };
        if is_symlink_file_type(file_type) {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !is_valid_relative_path_segment(name_str) {
            continue;
        }
        if file_type.is_dir() {
            let max_folders = match mode {
                DirectoryScanMode::CollectFilesAndFolders { max_folders }
                | DirectoryScanMode::RecursiveFilesOnly { max_folders } => max_folders,
                DirectoryScanMode::ShallowFilesOnly => continue,
            };
            let Some(child_rel) = join_child_relative_path(parent_rel, name_str) else {
                continue;
            };
            if !context.exclusions.is_empty() && context.exclusions.is_dir_excluded(&child_rel) {
                continue;
            }
            reserve_discovery_slot(
                limits.map(|shared| &shared.folders),
                buffers.local_visited_folders,
                max_folders,
            )?;
            if matches!(mode, DirectoryScanMode::CollectFilesAndFolders { .. }) {
                buffers.discovered_folders.push(child_rel.clone());
            }
            buffers.pending.push((entry.path(), child_rel));
        } else if file_type.is_file() {
            let Some(relative_path) = join_child_relative_path(parent_rel, name_str) else {
                continue;
            };
            if !context.exclusions.is_empty() && context.exclusions.is_file_excluded(&relative_path)
            {
                continue;
            }
            check_limit_before_stat(
                limits.map(|shared| &shared.files),
                buffers.discovered_files.len(),
                MAX_VAULT_LISTED_FILES,
            )?;
            let metadata = match entry.metadata() {
                Ok(metadata) => metadata,
                Err(error) if error.kind() == ErrorKind::NotFound => continue,
                Err(error) => return Err(CoreError::Io(error)),
            };
            if is_symlink_or_reparse_point(&metadata) || !metadata.file_type().is_file() {
                continue;
            }
            let mut local_files_len = buffers.discovered_files.len();
            reserve_discovery_slot(
                limits.map(|shared| &shared.files),
                &mut local_files_len,
                MAX_VAULT_LISTED_FILES,
            )?;
            let is_nom = has_nom_extension(name_str);
            let (entity_id, entity_directive) = if is_nom && !context.entity_meta_by_path.is_empty()
            {
                match context.entity_meta_by_path.get(relative_path.as_str()) {
                    Some((id, directive)) => {
                        (Some((*id).to_owned()), Some((*directive).to_owned()))
                    }
                    None => (None, None),
                }
            } else {
                (None, None)
            };
            buffers
                .discovered_files
                .push(build_discovered_vault_file_entry(
                    &metadata,
                    relative_path,
                    name_str.to_owned(),
                    is_nom,
                    entity_id,
                    entity_directive,
                ));
        }
    }
    Ok(())
}

/// Marks `.xmp` entries that pair unambiguously with any discovered sibling non-`.xmp` vault file
/// (via preferred `<file>.xmp` or unambiguous fallback `<stem>.xmp`) as `is_sidecar = true` in a
/// single `O(N)` pass without cloning non-sidecar paths.
fn mark_paired_xmp_sidecars(entries: &mut [VaultFileEntry]) {
    let has_any_xmp = entries
        .iter()
        .any(|entry| is_xmp_sidecar_path(&entry.relative_path));
    if !has_any_xmp {
        return;
    }

    let sidecar_indices: Vec<usize> = {
        let mut exact_paths: HashSet<&str> = HashSet::with_capacity(entries.len());
        let mut lower_path_counts: HashMap<String, usize> = HashMap::with_capacity(entries.len());
        let mut stem_counts: HashMap<(&str, String), usize> = HashMap::new();

        for entry in entries.iter() {
            if is_xmp_sidecar_path(&entry.relative_path) {
                continue;
            }
            let relative = entry.relative_path.as_str();
            exact_paths.insert(relative);
            *lower_path_counts
                .entry(relative.to_lowercase())
                .or_insert(0) += 1;

            let parent = extract_relative_parent_folder(relative);
            let file_name = extract_relative_file_name(relative);
            let (stem, extension) = split_file_name_stem_extension(file_name);
            if !stem.is_empty() && !extension.is_empty() {
                *stem_counts
                    .entry((parent, stem.to_lowercase()))
                    .or_insert(0) += 1;
            }
        }

        let mut matched = Vec::new();
        for (index, entry) in entries.iter().enumerate() {
            let Some(base) = strip_xmp_sidecar_extension(&entry.relative_path) else {
                continue;
            };
            if exact_paths.contains(base) {
                matched.push(index);
                continue;
            }
            let base_lower = base.to_lowercase();
            match lower_path_counts.get(&base_lower).copied().unwrap_or(0) {
                1 => {
                    matched.push(index);
                    continue;
                }
                count if count > 1 => continue,
                _ => {}
            }
            let parent = extract_relative_parent_folder(base);
            let base_name_lower = extract_relative_file_name(base).to_lowercase();
            if stem_counts.get(&(parent, base_name_lower)) == Some(&1) {
                matched.push(index);
            }
        }
        matched
    };

    for index in sidecar_indices {
        entries[index].is_sidecar = true;
    }
}

/// Returns true when `parent_directory` lists both `left_name` and `right_name` as distinct
/// entries, or conservatively returns true if the directory cannot be inspected.
#[cfg(unix)]
fn directory_contains_both_entries(
    parent_directory: &Path,
    left_name: &OsStr,
    right_name: &OsStr,
) -> bool {
    let Ok(entries) = fs::read_dir(parent_directory) else {
        return true;
    };
    let mut found_left = false;
    let mut found_right = false;
    for entry_result in entries {
        let Ok(entry) = entry_result else {
            return true;
        };
        let entry_name = entry.file_name();
        if entry_name == left_name {
            found_left = true;
        } else if entry_name == right_name {
            found_right = true;
        }
        if found_left && found_right {
            return true;
        }
    }
    false
}

/// Scans direct children of `directory`, re-verifying non-root containment before reading and
/// skipping vanished entries from concurrent writers.
#[cfg(test)]
fn scan_dir_for_entries(
    context: &EntryScanContext<'_>,
    directory: &Path,
    folder_tracking: &mut FolderTracking<'_>,
    pending: &mut Vec<PathBuf>,
    discovered_files: &mut Vec<VaultFileEntry>,
) -> Result<(), CoreError> {
    let parent_rel = derive_relative_folder_prefix(context.vault_root, directory);
    let (mode, mut local_folders_count) = match folder_tracking {
        FolderTracking::Collect {
            folders,
            max_folders,
        } => (
            DirectoryScanMode::CollectFilesAndFolders {
                max_folders: *max_folders,
            },
            folders.len(),
        ),
        FolderTracking::Ignore => (DirectoryScanMode::ShallowFilesOnly, 0),
    };
    let mut paired_pending = Vec::new();
    let mut collected_folders = Vec::new();
    let mut buffers = DirectoryScanBuffers {
        discovered_files,
        discovered_folders: &mut collected_folders,
        local_visited_folders: &mut local_folders_count,
        pending: &mut paired_pending,
    };
    scan_directory_with_rel(context, directory, &parent_rel, mode, None, &mut buffers)?;
    for (path, _) in paired_pending {
        pending.push(path);
    }
    if let FolderTracking::Collect { folders, .. } = folder_tracking {
        folders.extend(collected_folders);
    }
    Ok(())
}

/// Returns true when `source_relative` and `target_relative` share the exact same parent folder
/// path, differ only in leaf Unicode case, and resolve to the exact same physical file.
fn is_case_only_same_file(
    source_absolute: &Path,
    source_relative: &str,
    target_absolute: &Path,
    target_relative: &str,
) -> bool {
    is_case_only_same_file_with_identity(
        source_absolute,
        source_relative,
        target_absolute,
        target_relative,
        is_same_physical_file,
    )
}

/// Evaluates leaf case-only same-file move aliasing using the supplied physical-identity predicate.
fn is_case_only_same_file_with_identity(
    source_absolute: &Path,
    source_relative: &str,
    target_absolute: &Path,
    target_relative: &str,
    same_physical_file: impl Fn(&Path, &Path) -> bool,
) -> bool {
    if extract_relative_parent_folder(source_relative)
        != extract_relative_parent_folder(target_relative)
    {
        return false;
    }
    let source_name = extract_relative_file_name(source_relative);
    let target_name = extract_relative_file_name(target_relative);
    source_name != target_name
        && segments_eq_case_insensitive(source_name, target_name)
        && same_physical_file(source_absolute, target_absolute)
}

/// Returns true when two canonicalized Unix paths with identical `(dev, ino)` have matching
/// component counts under full Unicode case folding, share identical non-symlink parent
/// directories at every case-differing ancestor, and do not coexist as distinct hard links on
/// a case-sensitive filesystem.
#[cfg(unix)]
fn is_same_unix_case_alias(left_canonical: &Path, right_canonical: &Path, left_nlink: u64) -> bool {
    let mut left_components = left_canonical.components().peekable();
    let mut right_components = right_canonical.components().peekable();
    let mut left_prefix = PathBuf::new();
    let mut right_prefix = PathBuf::new();
    loop {
        match (left_components.next(), right_components.next()) {
            (Some(left_component), Some(right_component)) => {
                let left_has_more = left_components.peek().is_some();
                let right_has_more = right_components.peek().is_some();
                if left_has_more != right_has_more {
                    return false;
                }
                let is_leaf = !left_has_more;
                let parent_before_left = (!is_leaf).then(|| left_prefix.clone());
                let parent_before_right = (!is_leaf).then(|| right_prefix.clone());
                left_prefix.push(left_component.as_os_str());
                right_prefix.push(right_component.as_os_str());
                if left_component == right_component {
                    continue;
                }
                let (Component::Normal(left_name), Component::Normal(right_name)) =
                    (left_component, right_component)
                else {
                    return false;
                };
                let (Some(left_text), Some(right_text)) = (left_name.to_str(), right_name.to_str())
                else {
                    return false;
                };
                if !segments_eq_case_insensitive(left_text, right_text) {
                    return false;
                }
                if !is_leaf {
                    if !same_unix_non_symlink_directory(&left_prefix, &right_prefix) {
                        return false;
                    }
                    if let Some(parent_before) = parent_before_left.as_deref() {
                        if directory_contains_both_entries(parent_before, left_name, right_name) {
                            return false;
                        }
                    }
                    if let Some(parent_before) = parent_before_right
                        .as_deref()
                        .filter(|right_parent| parent_before_left.as_deref() != Some(*right_parent))
                    {
                        if directory_contains_both_entries(parent_before, left_name, right_name) {
                            return false;
                        }
                    }
                }
            }
            (None, None) => break,
            _ => return false,
        }
    }
    if left_nlink > 1 {
        if let (Some(left_parent), Some(left_name), Some(right_name)) = (
            left_canonical.parent(),
            left_canonical.file_name(),
            right_canonical.file_name(),
        ) {
            if left_name != right_name {
                if directory_contains_both_entries(left_parent, left_name, right_name) {
                    return false;
                }
                if let Some(right_parent) = right_canonical
                    .parent()
                    .filter(|parent| *parent != left_parent)
                {
                    if directory_contains_both_entries(right_parent, left_name, right_name) {
                        return false;
                    }
                }
            }
        }
    }
    true
}

/// Returns true when `left` and `right` are both non-symlink Unix directories sharing `(dev, ino)`.
#[cfg(unix)]
fn same_unix_non_symlink_directory(left: &Path, right: &Path) -> bool {
    let (Ok(left_meta), Ok(right_meta)) = (fs::symlink_metadata(left), fs::symlink_metadata(right))
    else {
        return false;
    };
    !is_symlink_or_reparse_point(&left_meta)
        && !is_symlink_or_reparse_point(&right_meta)
        && left_meta.file_type().is_dir()
        && right_meta.file_type().is_dir()
        && left_meta.dev() == right_meta.dev()
        && left_meta.ino() == right_meta.ino()
}

/// Validates a contained move destination path inside `vault_root` without creating missing parent
/// directories on disk, using `same_physical_file` for case-only self-rename detection.
fn verify_move_target_without_mkdir_with_identity(
    canonical_root: &Path,
    vault_root: &Path,
    source_absolute: &Path,
    source_relative: &str,
    target_relative: &str,
    same_physical_file: impl Fn(&Path, &Path) -> bool,
) -> Result<(), CoreError> {
    verify_contained_target_parent_readonly(canonical_root, vault_root, target_relative)?;
    let target_absolute = vault_root.join(target_relative);

    if let Ok(target_metadata) = fs::symlink_metadata(&target_absolute) {
        if is_symlink_or_reparse_point(&target_metadata) {
            return Err(CoreError::InvalidRelativeVaultPath);
        }
        if !is_case_only_same_file_with_identity(
            source_absolute,
            source_relative,
            &target_absolute,
            target_relative,
            same_physical_file,
        ) {
            return Err(CoreError::TargetPathExists);
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-ops-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn canonical_relative_path_with_root_preserves_canonical_case_across_platforms() {
        assert_eq!(
            canonical_relative_path_with_root(
                Path::new("/vault/root"),
                Path::new("/vault/root/Notes/Alpha.nom")
            ),
            Some("Notes/Alpha.nom".to_owned())
        );
        assert_eq!(
            canonical_relative_path_with_root(
                Path::new(r"\\?\C:\vault"),
                Path::new(r"\\?\C:\Vault\Notes\Alpha.nom")
            ),
            Some("Notes/Alpha.nom".to_owned())
        );
        assert_eq!(
            canonical_relative_path_with_root(
                Path::new("/vault"),
                Path::new("/vault/.stratomicon/config.nom")
            ),
            None
        );
    }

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
        let dir = unique_temp_dir("case-rename");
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

    #[cfg(unix)]
    #[test]
    fn resolve_contained_file_rejects_intermediate_symlink_and_avoids_existence_oracle() {
        use std::os::unix::fs::symlink;

        let workspace = unique_temp_dir("intermediate-symlink");
        let vault_root = workspace.join("vault");
        let outside_dir = workspace.join("outside");
        let internal_dir = vault_root.join(".stratomicon");
        fs::create_dir_all(&internal_dir).expect("create internal dir");
        fs::create_dir_all(&outside_dir).expect("create outside dir");
        fs::write(internal_dir.join("config.nom"), "internal").expect("write internal config");
        fs::write(outside_dir.join("present.txt"), "secret").expect("write outside file");
        symlink(&internal_dir, vault_root.join("alias")).expect("symlink internal dir");
        symlink(&outside_dir, vault_root.join("escape_dir")).expect("symlink outside dir");
        let canonical_root = fs::canonicalize(&vault_root).expect("canonicalize vault root");

        let alias_config = RelativeVaultPath::parse("alias/config.nom").expect("valid path");
        assert!(matches!(
            resolve_contained_vault_file_with_root(&canonical_root, &vault_root, &alias_config),
            Err(CoreError::InvalidRelativeVaultPath)
        ));

        let escape_missing = RelativeVaultPath::parse("escape_dir/missing.txt").expect("valid");
        let escape_present = RelativeVaultPath::parse("escape_dir/present.txt").expect("valid");
        assert!(matches!(
            resolve_contained_vault_file_with_root(&canonical_root, &vault_root, &escape_missing),
            Err(CoreError::InvalidRelativeVaultPath)
        ));
        assert!(matches!(
            resolve_contained_vault_file_with_root(&canonical_root, &vault_root, &escape_present),
            Err(CoreError::InvalidRelativeVaultPath)
        ));

        let _ = fs::remove_dir_all(&workspace);
    }

    #[cfg(unix)]
    #[test]
    fn discovery_skips_posix_entries_with_backslashes_or_outer_whitespace() {
        let vault_root = unique_temp_dir("posix-invalid-names");
        fs::create_dir_all(&vault_root).expect("create vault dir");
        fs::write(vault_root.join("notes\\phantom.txt"), "backslash").expect("write backslash");
        fs::write(vault_root.join("dup.txt "), "trailing space").expect("write trailing space");
        fs::write(vault_root.join(" leading.txt"), "leading space").expect("write leading space");
        fs::write(vault_root.join("dup.txt"), "real").expect("write real");
        fs::create_dir_all(vault_root.join(" spaced ")).expect("create spaced dir");
        fs::create_dir_all(vault_root.join("dir\\backslash")).expect("create backslash dir");

        let canonical_root = fs::canonicalize(&vault_root).expect("canonicalize vault root");
        let empty_meta = HashMap::new();
        let empty_exclusions = PathExclusionSet::empty();
        let (files, folders) = discover_vault_files_and_folders(
            &canonical_root,
            &vault_root,
            &empty_meta,
            100,
            &empty_exclusions,
        )
        .expect("discover files and folders");
        let file_paths: Vec<&str> = files
            .iter()
            .map(|entry| entry.relative_path.as_str())
            .collect();
        assert_eq!(file_paths, vec!["dup.txt"]);
        assert_eq!(folders, Vec::<String>::new());

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[cfg(unix)]
    #[test]
    fn is_same_physical_file_rejects_distinct_hard_links_and_cross_directory_links() {
        let workspace = unique_temp_dir("hard-link-identity");
        let first_dir = workspace.join("notes");
        let second_dir = workspace.join("archive");
        fs::create_dir_all(&first_dir).expect("create first dir");
        fs::create_dir_all(&second_dir).expect("create second dir");

        let alpha = workspace.join("alpha.nom");
        let beta = workspace.join("beta.nom");
        let upper_alpha = workspace.join("Alpha.nom");
        fs::write(&alpha, "NOM 1.0.0\n").expect("write alpha");
        fs::hard_link(&alpha, &beta).expect("hard link beta");
        fs::hard_link(&alpha, &upper_alpha).expect("hard link upper alpha");

        let first_file = first_dir.join("shared.nom");
        let second_file = second_dir.join("shared.nom");
        fs::write(&first_file, "NOM 1.0.0\n").expect("write first file");
        fs::hard_link(&first_file, &second_file).expect("hard link across distinct dirs");

        assert!(is_same_physical_file(&alpha, &alpha));
        assert!(
            !is_same_physical_file(&alpha, &beta),
            "distinctly named hard links must never be treated as the same file"
        );
        assert!(
            !is_same_physical_file(&alpha, &upper_alpha),
            "coexisting case-differing hard links must never be treated as the same file"
        );
        assert!(
            !is_same_physical_file(&first_file, &second_file),
            "hard links across distinct directories must never match"
        );

        let _ = fs::remove_dir_all(&workspace);
    }

    #[cfg(unix)]
    #[test]
    fn scan_dir_for_entries_rejects_symlink_swapped_queued_directory() {
        use std::os::unix::fs::symlink;

        let workspace = unique_temp_dir("toctou-dir-swap");
        let vault_root = workspace.join("vault");
        let outside_dir = workspace.join("outside");
        let internal_dir = vault_root.join(".stratomicon");
        fs::create_dir_all(&internal_dir).expect("create internal dir");
        fs::create_dir_all(outside_dir.join("secret_sub")).expect("create outside subdir");
        fs::write(outside_dir.join("secret.txt"), "confidential").expect("write outside txt");
        fs::write(outside_dir.join("secret.nom"), "NOM 1.0.0\n").expect("write outside nom");
        fs::write(internal_dir.join("config.nom"), "NOM 1.0.0\n").expect("write internal nom");

        let swapped_outside = vault_root.join("swapped_outside");
        let swapped_internal = vault_root.join("swapped_internal");
        symlink(&outside_dir, &swapped_outside).expect("symlink outside");
        symlink(&internal_dir, &swapped_internal).expect("symlink internal");

        let canonical_root = fs::canonicalize(&vault_root).expect("canonicalize vault root");
        let empty_meta = HashMap::new();
        let empty_exclusions = PathExclusionSet::empty();
        let context = EntryScanContext {
            canonical_root: &canonical_root,
            entity_meta_by_path: &empty_meta,
            exclusions: &empty_exclusions,
            vault_root: &vault_root,
        };
        let mut pending = Vec::new();
        let mut files = Vec::new();
        let mut folders = Vec::new();
        let mut tracking = FolderTracking::Collect {
            folders: &mut folders,
            max_folders: 100,
        };
        scan_dir_for_entries(
            &context,
            &swapped_outside,
            &mut tracking,
            &mut pending,
            &mut files,
        )
        .expect("scan swapped outside dir");
        scan_dir_for_entries(
            &context,
            &swapped_internal,
            &mut tracking,
            &mut pending,
            &mut files,
        )
        .expect("scan swapped internal dir");

        assert!(
            files.is_empty(),
            "symlink-swapped directories must not leak files: {files:?}"
        );
        assert!(
            folders.is_empty(),
            "symlink-swapped directories must not leak folders: {folders:?}"
        );
        assert!(
            pending.is_empty(),
            "symlink-swapped directories must not queue subdirectories: {pending:?}"
        );

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn scan_dir_for_entries_skips_vanished_subdirectory() {
        let vault_root = unique_temp_dir("vanished-dir");
        fs::create_dir_all(&vault_root).expect("create vault root");
        let vanished_subdir = vault_root.join("deleted_concurrently");

        let canonical_root = fs::canonicalize(&vault_root).expect("canonicalize vault root");
        let empty_meta = HashMap::new();
        let empty_exclusions = PathExclusionSet::empty();
        let context = EntryScanContext {
            canonical_root: &canonical_root,
            entity_meta_by_path: &empty_meta,
            exclusions: &empty_exclusions,
            vault_root: &vault_root,
        };
        let mut pending = Vec::new();
        let mut files = Vec::new();
        let mut folders = Vec::new();
        let mut ignore_tracking = FolderTracking::Ignore;
        let result = scan_dir_for_entries(
            &context,
            &vanished_subdir,
            &mut ignore_tracking,
            &mut pending,
            &mut files,
        );
        assert!(
            result.is_ok(),
            "vanished non-root subdirectory must be skipped cleanly, got {result:?}"
        );
        let mut collect_tracking = FolderTracking::Collect {
            folders: &mut folders,
            max_folders: 10,
        };
        let collect_result = scan_dir_for_entries(
            &context,
            &vanished_subdir,
            &mut collect_tracking,
            &mut pending,
            &mut files,
        );
        assert!(collect_result.is_ok());
        assert_eq!(folders, Vec::<String>::new());

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn is_case_only_same_file_rejects_parent_folder_case_mismatch() {
        let directory = unique_temp_dir("parent-case-rename");
        fs::create_dir_all(&directory).expect("create temp dir");
        let file_alpha = directory.join("äpfel.nom");
        fs::write(&file_alpha, "a").expect("write file_alpha");
        let canonical_alpha = fs::canonicalize(&file_alpha).expect("canonicalize file_alpha");

        assert!(
            !is_case_only_same_file(
                &canonical_alpha,
                "notes/äpfel.nom",
                &file_alpha,
                "NOTES/äpfel.nom"
            ),
            "parent folder casing mismatch must not be treated as a case-only file rename"
        );
        assert!(
            !is_case_only_same_file(
                &canonical_alpha,
                "notes/äpfel.nom",
                &file_alpha,
                "NOTES/Äpfel.nom"
            ),
            "parent and leaf casing change must not be treated as a case-only file rename"
        );

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn is_case_only_same_file_folds_ntfs_unicode_equivalents() {
        let directory = unique_temp_dir("unicode-case-file");
        fs::create_dir_all(&directory).expect("create temp dir");
        let file_sigma = directory.join("ς.nom");
        fs::write(&file_sigma, "a").expect("write file_sigma");
        let canonical_sigma = fs::canonicalize(&file_sigma).expect("canonicalize file_sigma");

        for (source_path, target_path) in [
            ("notes/ς.nom", "notes/Σ.nom"),
            ("notes/ſ.nom", "notes/S.nom"),
            ("notes/µ.nom", "notes/Μ.nom"),
            ("notes/straße.nom", "notes/STRASSE.nom"),
        ] {
            assert!(
                is_case_only_same_file(&canonical_sigma, source_path, &file_sigma, target_path),
                "expected case-only equivalence for `{source_path}` -> `{target_path}`"
            );
        }

        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn discover_vault_files_scoped_enforces_folder_bounds_and_skips_deep_paths() {
        let vault_root = unique_temp_dir("scoped-folder-bounds");
        fs::create_dir_all(vault_root.join("dir_one")).expect("create dir_one");
        fs::create_dir_all(vault_root.join("dir_two")).expect("create dir_two");
        fs::write(vault_root.join("dir_one").join("a.txt"), "a").expect("write a.txt");
        let canonical_root = fs::canonicalize(&vault_root).expect("canonicalize vault root");
        let empty_meta = HashMap::new();
        let empty_exclusions = PathExclusionSet::empty();

        // Exact N=2 folders must succeed.
        let exact = discover_vault_files_scoped(
            &canonical_root,
            &vault_root,
            &vault_root,
            true,
            2,
            &empty_meta,
            &empty_exclusions,
        )
        .expect("exact folder limit must succeed");
        assert_eq!(exact.len(), 1);

        // N+1=3 folders must fail cleanly with VaultFileLimitExceeded.
        fs::create_dir_all(vault_root.join("dir_three")).expect("create dir_three");
        let overflow = discover_vault_files_scoped(
            &canonical_root,
            &vault_root,
            &vault_root,
            true,
            2,
            &empty_meta,
            &empty_exclusions,
        );
        assert!(
            matches!(
                overflow,
                Err(CoreError::VaultFileLimitExceeded { max_files: 2 })
            ),
            "exceeding max_folders in scoped file discovery must fail cleanly, got {overflow:?}"
        );

        // Non-recursive scan at vault root must not fail on subdirectory count.
        let shallow = discover_vault_files_scoped(
            &canonical_root,
            &vault_root,
            &vault_root,
            false,
            2,
            &empty_meta,
            &empty_exclusions,
        )
        .expect("non-recursive scan must not descend into subdirectories");
        assert!(
            shallow.is_empty(),
            "non-recursive scan at root must skip nested files: {shallow:?}"
        );

        // Directories deeper than MAX_RELATIVE_PATH_BYTES must not be descended into.
        let mut deep_path = vault_root.clone();
        for index in 0..55_usize {
            deep_path.push(format!("folder_{index:013}"));
        }
        fs::create_dir_all(&deep_path).expect("create deep unindexable folder");
        fs::write(deep_path.join("too_deep.txt"), "ignored").expect("write too_deep.txt");
        let bounded = discover_vault_files_scoped(
            &canonical_root,
            &vault_root,
            &vault_root,
            true,
            100,
            &empty_meta,
            &empty_exclusions,
        )
        .expect("discovery with deep unindexable folder must succeed");
        assert_eq!(bounded.len(), 1);
        assert_eq!(bounded[0].relative_path, "dir_one/a.txt");

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[cfg(unix)]
    #[test]
    fn is_same_physical_file_rejects_hard_links_in_case_differing_parent_directories() {
        let workspace = unique_temp_dir("case-parent-hard-links");
        let lower_dir = workspace.join("notes");
        let upper_dir = workspace.join("Notes");
        fs::create_dir_all(&lower_dir).expect("create notes dir");
        fs::create_dir_all(&upper_dir).expect("create Notes dir");

        // Case 1: identical leaf name in distinct case-differing directories.
        let lower_same_leaf = lower_dir.join("shared.nom");
        let upper_same_leaf = upper_dir.join("shared.nom");
        fs::write(&lower_same_leaf, "NOM 1.0.0\n").expect("write lower_same_leaf");
        fs::hard_link(&lower_same_leaf, &upper_same_leaf).expect("hard link same leaf");
        assert!(
            !is_same_physical_file(&lower_same_leaf, &upper_same_leaf),
            "hard links in distinct case-differing parent directories must never match"
        );

        // Case 2: case-differing leaf names in distinct case-differing directories.
        let lower_diff_leaf = lower_dir.join("alpha.nom");
        let upper_diff_leaf = upper_dir.join("Alpha.nom");
        fs::write(&lower_diff_leaf, "NOM 1.0.0\n").expect("write lower_diff_leaf");
        fs::hard_link(&lower_diff_leaf, &upper_diff_leaf).expect("hard link diff leaf");
        assert!(
            !is_same_physical_file(&lower_diff_leaf, &upper_diff_leaf),
            "case-differing hard links across distinct case-differing parent directories must never match"
        );

        let _ = fs::remove_dir_all(&workspace);
    }

    #[cfg(unix)]
    #[test]
    fn is_case_only_same_file_uses_physical_identity_and_rejects_same_dir_hard_links() {
        use std::os::unix::fs::symlink;

        let workspace = unique_temp_dir("case-only-physical-file");
        let real_dir = workspace.join("real");
        let alias_dir = workspace.join("alias");
        fs::create_dir_all(&real_dir).expect("create real dir");
        symlink(&real_dir, &alias_dir).expect("symlink alias -> real");

        let real_file = real_dir.join("alpha.nom");
        let alias_file = alias_dir.join("alpha.nom");
        fs::write(&real_file, "NOM 1.0.0\n").expect("write real alpha.nom");

        // Simulates Android/case-insensitive Unix where realpath preserves caller casing
        // and does not byte-match source_absolute, yet both point to the same physical file.
        assert!(
            is_case_only_same_file(&alias_file, "alpha.nom", &real_file, "Alpha.nom"),
            "case-only file rename must recognize physical identity even when canonicalize string differs"
        );

        // Distinct coexisting hard links in the same directory on case-sensitive Unix must still be rejected.
        let hard_link_upper = real_dir.join("Alpha.nom");
        fs::hard_link(&real_file, &hard_link_upper).expect("hard link Alpha.nom");
        let canonical_lower = fs::canonicalize(&real_file).expect("canonical lower");
        assert!(
            !is_case_only_same_file(&canonical_lower, "alpha.nom", &hard_link_upper, "Alpha.nom"),
            "coexisting hard links in the same directory must not be treated as a case-only rename"
        );

        let _ = fs::remove_dir_all(&workspace);
    }
}
