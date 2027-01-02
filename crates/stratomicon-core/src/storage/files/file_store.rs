// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Encapsulated physical vault filesystem store ([`FileStore`]).
//!
//! All vault content reads, metadata checks, directory discovery, atomic writes, renames, moves,
//! and deletions execute through [`FileStore`] so higher services never perform unchecked
//! `std::fs` mutations against vault files.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Component, Path, PathBuf};
#[cfg(all(test, unix))]
use std::sync::atomic::AtomicBool;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;

use rayon::prelude::{IntoParallelRefIterator, ParallelIterator};
use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{parse_nom_base_str, serialize_nom_base};
use stratomicon_library::{
    is_forbidden_control_or_bidi, is_valid_folder_name, is_valid_relative_path_segment,
    rewrite_relative_path_prefix, PathExclusionSet, Sha256,
};
use stratomicon_plugin::{has_nom_extension, ActiveCoreVaultSeed, MAX_RAW_TEXT_FILE_BYTES};

use crate::error::CoreError;
use crate::fs_util::{
    ensure_non_symlink_directory, hash_regular_file_bounded_revision, is_symlink_file_type,
    is_symlink_or_reparse_point, read_regular_file_bounded_utf8, rename_with_retry,
    run_bounded_parallel, verify_expected_file_revision, write_bytes_atomically_new,
    write_utf8_atomically_checked, FileStatSignature,
};
use crate::logging::{DeferredLogQueue, LogLevel, LogSubsystem, PerfTraceSpan};
use crate::nom::CreateEntityRequest;
use crate::revision::Revision;
use crate::runtime::{
    strip_nom_extension, RelativeFolderPath, RelativeNomPath, RelativeVaultPath, VaultPath,
    EXTERNAL_PLUGINS_SUBDIRECTORY, INTERNAL_METADATA_DIRECTORY, NOM_EXTENSION,
};

#[cfg(all(test, unix))]
use super::folders::canonicalize_existing_target_parent_path_simulating_case_insensitive;
use super::folders::{
    canonicalize_existing_target_folder_parent, canonicalize_existing_target_parent_path,
    collect_contained_folder_copy_plan, delete_contained_vault_folder,
    prepare_contained_folder_copy, prepare_contained_folder_move, prepare_contained_folder_rename,
    rename_directory_on_disk, resolve_canonical_vault_folder_relative,
    verify_delete_folder_preconditions, verify_folder_copy_preconditions_without_mkdir,
    verify_folder_move_preconditions_without_mkdir,
};
use super::ops::{
    build_vault_file_entry, canonical_relative_path_with_root, discover_vault_files,
    discover_vault_files_and_folders, discover_vault_files_scoped, ensure_contained_target_parent,
    ensure_safe_create_target_with_root, ensure_safe_move_target_with_root,
    is_safe_contained_subdirectory, is_same_physical_file, is_strictly_contained_non_hidden_path,
    read_bounded_binary_bytes, read_bounded_bytes, read_classification_sample,
    resolve_contained_vault_file_with_root, verify_contained_target_parent_readonly,
    verify_move_target_without_mkdir,
};
#[cfg(all(test, unix))]
use super::ops::{
    is_same_physical_file_simulating_case_insensitive_mount,
    verify_move_target_without_mkdir_simulating_case_insensitive_mount,
};
use super::types::{
    ResolvedFolderCopyPlan, ResolvedFolderRename, VaultContainmentCheck, VaultFileEntry,
    MAX_VAULT_BINARY_BYTES, MAX_VAULT_STREAM_IMPORT_BYTES,
};

/// Chunk size used when streaming desktop regular files into staged vault temp files (`64 KiB`).
const STREAM_IMPORT_CHUNK_BYTES: usize = 64 * 1024;

/// Monotonic suffix sequence preventing temp-file name collisions during concurrent stream imports.
static STREAM_IMPORT_TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// RAII guard deleting a staged stream-import temp file unless explicitly disarmed after commit.
struct StreamTempFileGuard {
    path: PathBuf,
    remove_on_drop: bool,
}

impl StreamTempFileGuard {
    const fn new(path: PathBuf) -> Self {
        Self {
            path,
            remove_on_drop: true,
        }
    }

    const fn disarm(&mut self) {
        self.remove_on_drop = false;
    }
}

impl Drop for StreamTempFileGuard {
    fn drop(&mut self) {
        if self.remove_on_drop {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Maximum number of non-hidden directories scanned inside a single vault.
pub(crate) const MAX_VAULT_FOLDERS: usize = 50_000;

/// Fallback filename stem used when creating an entity with an empty or unsanitizable title.
const DEFAULT_UNTITLED_STEM: &str = "Untitled";

/// Maximum UTF-8 byte length for a filename stem derived from a requested entity title.
const MAX_DERIVED_FILENAME_STEM_BYTES: usize = 200;

/// Encapsulates all contained physical filesystem operations for one open Stratomicon vault.
///
/// Higher-level services (`QueryService`, `DocumentService`, `MutationCoordinator`, `VaultSession`)
/// delegate all disk reads, containment validation, atomic writes, moves, renames, and deletions
/// to [`FileStore`].
pub(crate) struct FileStore {
    canonical_root: PathBuf,
    exclusions: Arc<PathExclusionSet>,
    log_queue: Option<DeferredLogQueue>,
    root_directory: PathBuf,
    #[cfg(all(test, unix))]
    simulate_case_insensitive_mount: AtomicBool,
    #[cfg(all(test, unix))]
    simulate_case_insensitive_parent_lookup: AtomicBool,
    vault_path: VaultPath,
}

impl FileStore {
    /// Opens and canonicalizes a vault root directory, ensuring `.stratomicon/` and
    /// `.stratomicon/plugins/` exist and optionally seeding starter `.nom` files when empty.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `raw_vault_path` is invalid, directory setup fails, or seeding fails.
    #[cfg(test)]
    pub(crate) fn open(
        raw_vault_path: &str,
        core_seeds: &[ActiveCoreVaultSeed],
    ) -> Result<Self, CoreError> {
        Self::open_with_exclusions(
            raw_vault_path,
            core_seeds,
            Arc::new(PathExclusionSet::empty()),
        )
    }

    /// Opens and canonicalizes a vault root directory with compiled vault-level path exclusions.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `raw_vault_path` is invalid, directory setup fails, or seeding fails.
    pub(crate) fn open_with_exclusions(
        raw_vault_path: &str,
        core_seeds: &[ActiveCoreVaultSeed],
        exclusions: Arc<PathExclusionSet>,
    ) -> Result<Self, CoreError> {
        let vault_path = VaultPath::parse(raw_vault_path)?;
        let root_directory = PathBuf::from(vault_path.as_str());
        ensure_vault_directories(&root_directory)?;
        let canonical_root = fs::canonicalize(&root_directory)?;

        if !core_seeds.is_empty() && !directory_has_nom_files(&canonical_root, &root_directory)? {
            seed_vault_from_core_plugins(&canonical_root, &root_directory, core_seeds)?;
        }

        Ok(Self {
            canonical_root,
            exclusions,
            log_queue: None,
            root_directory,
            #[cfg(all(test, unix))]
            simulate_case_insensitive_mount: AtomicBool::new(false),
            #[cfg(all(test, unix))]
            simulate_case_insensitive_parent_lookup: AtomicBool::new(false),
            vault_path,
        })
    }

    /// Clones this [`FileStore`] handle with an updated immutable [`PathExclusionSet`].
    #[must_use]
    pub(crate) fn with_exclusions(&self, exclusions: Arc<PathExclusionSet>) -> Self {
        Self {
            canonical_root: self.canonical_root.clone(),
            exclusions,
            log_queue: self.log_queue.clone(),
            root_directory: self.root_directory.clone(),
            #[cfg(all(test, unix))]
            simulate_case_insensitive_mount: AtomicBool::new(
                self.simulate_case_insensitive_mount.load(Ordering::Relaxed),
            ),
            #[cfg(all(test, unix))]
            simulate_case_insensitive_parent_lookup: AtomicBool::new(
                self.simulate_case_insensitive_parent_lookup
                    .load(Ordering::Relaxed),
            ),
            vault_path: self.vault_path.clone(),
        }
    }

    /// Attaches an optional [`DeferredLogQueue`] for gated `Trace` diagnostic timing spans.
    #[must_use]
    pub(crate) fn with_log_queue(mut self, log_queue: Option<DeferredLogQueue>) -> Self {
        self.log_queue = log_queue;
        self
    }

    /// Rejects `relative_folder` with [`CoreError::PathExcluded`] when matched by active exclusions.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::PathExcluded`] when `relative_folder` is excluded.
    pub(crate) fn ensure_dir_not_excluded(&self, relative_folder: &str) -> Result<(), CoreError> {
        if self.exclusions.is_dir_excluded(relative_folder) {
            return Err(CoreError::PathExcluded);
        }
        Ok(())
    }

    /// Rejects `relative_path` with [`CoreError::PathExcluded`] when matched by active exclusions.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::PathExcluded`] when `relative_path` is excluded.
    pub(crate) fn ensure_file_not_excluded(&self, relative_path: &str) -> Result<(), CoreError> {
        if self.exclusions.is_file_excluded(relative_path) {
            return Err(CoreError::PathExcluded);
        }
        Ok(())
    }

    /// Borrows the active compiled vault-level path exclusion matcher.
    #[must_use]
    pub(crate) fn exclusions(&self) -> &PathExclusionSet {
        self.exclusions.as_ref()
    }

    /// Clones the shared [`Arc`] handle to the active vault-level path exclusion matcher.
    #[must_use]
    pub(crate) fn exclusions_arc(&self) -> Arc<PathExclusionSet> {
        Arc::clone(&self.exclusions)
    }

    // --- Path, metadata, and read-only operations ---

    /// Resolves a validated relative `.nom` path against this vault's root directory.
    #[must_use]
    pub(crate) fn absolute_path_for_nom(&self, relative_path: &RelativeNomPath) -> PathBuf {
        self.root_directory.join(relative_path.as_str())
    }

    /// Builds a [`VaultFileEntry`] for an on-disk file at `relative_path`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Io`] when metadata cannot be read.
    pub(crate) fn build_file_entry(
        absolute_path: &Path,
        normalized_relative_path: &str,
        entity_id: Option<String>,
        entity_directive: Option<String>,
    ) -> Result<VaultFileEntry, CoreError> {
        build_vault_file_entry(
            absolute_path,
            normalized_relative_path,
            entity_id,
            entity_directive,
        )
    }

    /// Derives the normalized forward-slash vault-relative path for a canonicalized on-disk file,
    /// preserving the true on-disk casing beneath this vault's canonical root.
    #[must_use]
    pub(crate) fn canonical_relative_path(&self, canonical_target: &Path) -> Option<String> {
        canonical_relative_path_with_root(&self.canonical_root, canonical_target)
    }

    /// Returns the pre-canonicalized vault root directory path for containment verification.
    #[must_use]
    pub(crate) fn canonical_root(&self) -> &Path {
        self.canonical_root.as_path()
    }

    /// Canonicalizes any existing ancestor directory segments of `target_folder` to match their
    /// true on-disk casing while preserving non-existent segments and the leaf segment.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeFolderPath`] if canonicalization fails validation.
    pub(crate) fn canonicalize_existing_target_folder_parent(
        &self,
        target_folder: &RelativeFolderPath,
    ) -> Result<RelativeFolderPath, CoreError> {
        #[cfg(all(test, unix))]
        if self
            .simulate_case_insensitive_parent_lookup
            .load(Ordering::Relaxed)
        {
            let resolved = canonicalize_existing_target_parent_path_simulating_case_insensitive(
                &self.canonical_root,
                &self.root_directory,
                target_folder.as_str(),
            );
            return RelativeFolderPath::parse(&resolved);
        }
        canonicalize_existing_target_folder_parent(
            &self.canonical_root,
            &self.root_directory,
            target_folder,
        )
    }

    /// Canonicalizes any existing ancestor directory segments of `relative_path` (all segments
    /// before the final leaf segment) to match their true on-disk casing while preserving
    /// non-existent segments and the leaf segment.
    #[must_use]
    pub(crate) fn canonicalize_existing_target_parent_path(&self, relative_path: &str) -> String {
        #[cfg(all(test, unix))]
        if self
            .simulate_case_insensitive_parent_lookup
            .load(Ordering::Relaxed)
        {
            return canonicalize_existing_target_parent_path_simulating_case_insensitive(
                &self.canonical_root,
                &self.root_directory,
                relative_path,
            );
        }
        canonicalize_existing_target_parent_path(
            &self.canonical_root,
            &self.root_directory,
            relative_path,
        )
    }

    /// Discovers all non-hidden regular files in the vault, associating indexed `.nom` metadata.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning or bounds validation fails.
    pub(crate) fn discover_files(
        &self,
        entity_meta_by_path: &HashMap<&str, (&str, &str)>,
    ) -> Result<Vec<VaultFileEntry>, CoreError> {
        let span = self.start_trace_span();
        let result = discover_vault_files(
            &self.canonical_root,
            &self.root_directory,
            MAX_VAULT_FOLDERS,
            entity_meta_by_path,
            self.exclusions.as_ref(),
        );
        if let Ok(entries) = &result {
            self.finish_discover_trace(span, "all", entries.len());
        }
        result
    }

    /// Discovers non-hidden regular files under an optional validated `folder_prefix` (or vault root),
    /// scanning only direct children when `recursive` is false.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `folder_prefix` is invalid, excluded, symlinked, escapes containment, or I/O fails.
    pub(crate) fn discover_files_scoped(
        &self,
        folder_prefix: Option<&str>,
        recursive: bool,
        entity_meta_by_path: &HashMap<&str, (&str, &str)>,
    ) -> Result<Vec<VaultFileEntry>, CoreError> {
        let span = self.start_trace_span();
        let result =
            self.discover_files_scoped_inner(folder_prefix, recursive, entity_meta_by_path);
        if let Ok(entries) = &result {
            let mode = if recursive {
                "scoped_recursive"
            } else {
                "scoped_shallow"
            };
            self.finish_discover_trace(span, mode, entries.len());
        }
        result
    }

    /// Inner implementation of [`Self::discover_files_scoped`].
    fn discover_files_scoped_inner(
        &self,
        folder_prefix: Option<&str>,
        recursive: bool,
        entity_meta_by_path: &HashMap<&str, (&str, &str)>,
    ) -> Result<Vec<VaultFileEntry>, CoreError> {
        let Some(raw_prefix) = folder_prefix
            .map(str::trim)
            .filter(|value| !value.is_empty())
        else {
            return discover_vault_files_scoped(
                &self.canonical_root,
                &self.root_directory,
                &self.root_directory,
                recursive,
                MAX_VAULT_FOLDERS,
                entity_meta_by_path,
                self.exclusions.as_ref(),
            );
        };
        let validated = RelativeFolderPath::parse(raw_prefix)?;
        self.ensure_dir_not_excluded(validated.as_str())?;
        let mut current = self.root_directory.clone();
        for segment in validated.as_str().split('/') {
            current.push(segment);
            match fs::symlink_metadata(&current) {
                Ok(metadata) => {
                    if is_symlink_or_reparse_point(&metadata) || !metadata.is_dir() {
                        return Err(CoreError::InvalidRelativeFolderPath);
                    }
                }
                Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
                Err(error) => return Err(CoreError::Io(error)),
            }
        }
        let canonical_dir = match fs::canonicalize(&current) {
            Ok(path) => path,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(CoreError::Io(error)),
        };
        let canonical_metadata = match fs::symlink_metadata(&canonical_dir) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(CoreError::Io(error)),
        };
        if !is_strictly_contained_non_hidden_path(&self.canonical_root, &canonical_dir)
            || is_symlink_or_reparse_point(&canonical_metadata)
            || !canonical_metadata.file_type().is_dir()
        {
            return Err(CoreError::InvalidRelativeFolderPath);
        }
        if let Some(canonical_relative) = self.canonical_relative_path(&canonical_dir) {
            self.ensure_dir_not_excluded(&canonical_relative)?;
        }
        discover_vault_files_scoped(
            &self.canonical_root,
            &self.root_directory,
            &current,
            recursive,
            MAX_VAULT_FOLDERS,
            entity_meta_by_path,
            self.exclusions.as_ref(),
        )
    }

    /// Discovers all non-hidden regular files and folders in one unified directory walk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning or file/folder limits fail.
    pub(crate) fn discover_files_and_folders(
        &self,
        entity_meta_by_path: &HashMap<&str, (&str, &str)>,
    ) -> Result<(Vec<VaultFileEntry>, Vec<String>), CoreError> {
        let span = self.start_trace_span();
        let result = discover_vault_files_and_folders(
            &self.canonical_root,
            &self.root_directory,
            entity_meta_by_path,
            MAX_VAULT_FOLDERS,
            self.exclusions.as_ref(),
        );
        if let Ok((entries, _)) = &result {
            self.finish_discover_trace(span, "files_and_folders", entries.len());
        }
        result
    }

    /// Discovers all non-hidden relative folder paths currently present inside the vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory traversal or folder bounds fail.
    pub(crate) fn discover_folders(&self) -> Result<Vec<String>, CoreError> {
        discover_vault_folders(
            &self.canonical_root,
            &self.root_directory,
            self.exclusions.as_ref(),
        )
    }

    /// Discovers readable non-hidden relative folder paths best-effort, skipping unreadable
    /// subdirectories and capping cleanly at [`MAX_VAULT_FOLDERS`] without failing committed writes.
    #[must_use]
    pub(crate) fn discover_folders_best_effort(&self) -> Vec<String> {
        discover_vault_folders_best_effort(
            &self.canonical_root,
            &self.root_directory,
            self.exclusions.as_ref(),
        )
    }

    /// Returns true when every segment of `relative_path` still matches an exact on-disk directory
    /// entry spelling beneath this vault root (conservatively returning true if a directory cannot
    /// be enumerated).
    #[must_use]
    pub(crate) fn has_exact_on_disk_spelling(&self, relative_path: &str) -> bool {
        let mut parent = self.root_directory.clone();
        for segment in relative_path.split('/') {
            let Ok(entries) = fs::read_dir(&parent) else {
                return true;
            };
            let mut found_exact = false;
            for entry_result in entries {
                let Ok(entry) = entry_result else {
                    continue;
                };
                if entry.file_name().to_str() == Some(segment) {
                    found_exact = true;
                    break;
                }
            }
            if !found_exact {
                return false;
            }
            parent.push(segment);
        }
        true
    }

    /// Checks whether a validated absolute desktop path resides inside this open vault root.
    ///
    /// Inspects lexical containment before canonicalizing existing ancestor directories so
    /// vault-internal symlinks cannot escape as outside paths and external directory symlinks
    /// targeting `.stratomicon/` or `core.excluded_paths` never leak file existence.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::FileNotFound`] when an in-vault, non-hidden, non-excluded target is
    /// missing, or [`CoreError::Io`] on unexpected filesystem errors.
    pub(crate) fn inspect_system_path_containment(
        &self,
        absolute_path: &Path,
    ) -> Result<VaultContainmentCheck, CoreError> {
        let relative_tail = self
            .strip_vault_prefix_lexical(absolute_path)
            .or_else(|| self.strip_vault_prefix_via_canonical_ancestor(absolute_path));
        let Some(relative_tail) = relative_tail else {
            return Ok(VaultContainmentCheck::OutsideVault);
        };

        let mut segments = Vec::new();
        for component in relative_tail.components() {
            let Component::Normal(segment) = component else {
                return Ok(VaultContainmentCheck::InternalOrExcluded);
            };
            let Some(segment_text) = segment.to_str() else {
                return Ok(VaultContainmentCheck::InternalOrExcluded);
            };
            if segment_text.is_empty() || segment_text.starts_with('.') {
                return Ok(VaultContainmentCheck::InternalOrExcluded);
            }
            segments.push(segment_text);
        }
        if segments.is_empty() {
            return Ok(VaultContainmentCheck::InternalOrExcluded);
        }

        let candidate_relative = segments.join("/");
        if self.exclusions.is_file_excluded(&candidate_relative) {
            return Ok(VaultContainmentCheck::InternalOrExcluded);
        }

        let Ok(validated) = RelativeVaultPath::parse(&candidate_relative) else {
            return Ok(VaultContainmentCheck::UnsafeVaultSymlink);
        };

        match self.resolve_contained_file(&validated) {
            Ok(_) => Ok(VaultContainmentCheck::VaultFile {
                relative_path: validated.as_str().to_owned(),
            }),
            Err(CoreError::PathExcluded) => Ok(VaultContainmentCheck::InternalOrExcluded),
            Err(CoreError::InvalidRelativeVaultPath) => {
                Ok(VaultContainmentCheck::UnsafeVaultSymlink)
            }
            Err(error) => Err(error),
        }
    }

    /// Strips `canonical_root` or `root_directory` lexically without dereferencing symlinks.
    fn strip_vault_prefix_lexical(&self, absolute_path: &Path) -> Option<PathBuf> {
        absolute_path
            .strip_prefix(&self.canonical_root)
            .or_else(|_| absolute_path.strip_prefix(&self.root_directory))
            .ok()
            .map(Path::to_path_buf)
    }

    /// Canonicalizes the deepest existing ancestor of `absolute_path`, re-appends any trailing
    /// segments, and strips `canonical_root` when the resolved path lands inside the vault.
    fn strip_vault_prefix_via_canonical_ancestor(&self, absolute_path: &Path) -> Option<PathBuf> {
        let mut current = absolute_path.parent()?;
        let mut tail_components = vec![absolute_path.file_name()?.to_os_string()];
        while !current.exists() {
            let Some(segment) = current.file_name() else {
                break;
            };
            tail_components.push(segment.to_os_string());
            let Some(parent) = current.parent() else {
                break;
            };
            current = parent;
        }
        let mut resolved = fs::canonicalize(current).ok()?;
        for segment in tail_components.into_iter().rev() {
            resolved.push(segment);
        }
        resolved
            .strip_prefix(&self.canonical_root)
            .ok()
            .map(Path::to_path_buf)
    }

    /// Returns true when `left` and `right` refer to the exact same physical file on disk.
    #[must_use]
    pub(crate) fn is_same_physical_file(left: &Path, right: &Path) -> bool {
        is_same_physical_file(left, right)
    }

    /// Prepares a validated in-place folder rename without mutating the filesystem.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the folder is missing, symlinked, or collides with an existing entry.
    pub(crate) fn prepare_folder_rename(
        &self,
        source_folder: &RelativeFolderPath,
        target_folder: &RelativeFolderPath,
    ) -> Result<ResolvedFolderRename, CoreError> {
        self.ensure_folder_subtree_has_no_exclusions(source_folder, Some(target_folder))?;
        prepare_contained_folder_rename(
            &self.canonical_root,
            &self.root_directory,
            source_folder,
            target_folder,
        )
    }

    /// Reads at most `max_bytes` from an already-validated regular non-symlink binary file on disk,
    /// returning [`CoreError::BinaryFileTooLarge`] when the file exceeds `max_bytes`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file is missing, symlinked, oversized, or unreadable.
    pub(crate) fn read_bounded_binary_bytes(
        absolute_path: &Path,
        max_bytes: usize,
    ) -> Result<Vec<u8>, CoreError> {
        read_bounded_binary_bytes(absolute_path, max_bytes)
    }

    /// Reads at most `max_bytes` from an already-validated regular non-symlink file on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the file is missing, symlinked, oversized, or unreadable.
    pub(crate) fn read_bounded_bytes(
        absolute_path: &Path,
        max_bytes: usize,
    ) -> Result<Vec<u8>, CoreError> {
        read_bounded_bytes(absolute_path, max_bytes)
    }

    /// Reads a bounded regular non-symlink `.nom` file enforcing [`MAX_FILE_BYTES`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::NomFileTooLarge`] or [`CoreError::Io`] on bound or I/O failure.
    pub(crate) fn read_bounded_nom_at(absolute_path: &Path) -> Result<String, CoreError> {
        read_bounded_nom_file(absolute_path)
    }

    /// Reads the leading sniff sample and byte size for non-`.nom` file classification.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Io`] when opening or reading the target regular file fails.
    pub(crate) fn read_classification_sample(
        absolute_path: &Path,
    ) -> Result<(Vec<u8>, u64), CoreError> {
        read_classification_sample(absolute_path)
    }

    /// Resolves an existing contained vault folder and recovers its true on-disk segment casing.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::FolderNotFound`], [`CoreError::InvalidRelativeFolderPath`], or
    /// [`CoreError::Io`].
    pub(crate) fn resolve_canonical_folder_relative_path(
        &self,
        folder_path: &RelativeFolderPath,
    ) -> Result<RelativeFolderPath, CoreError> {
        self.ensure_dir_not_excluded(folder_path.as_str())?;
        let resolved = resolve_canonical_vault_folder_relative(
            &self.canonical_root,
            &self.root_directory,
            folder_path,
        )?;
        self.ensure_dir_not_excluded(resolved.as_str())?;
        Ok(resolved)
    }

    /// Resolves and canonicalizes an existing regular non-symlink file strictly inside the vault.
    /// Resolves an existing non-symlinked vault folder strictly inside the vault root while
    /// enforcing `core.excluded_paths` before touching disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::PathExcluded`] when excluded, [`CoreError::FolderNotFound`] when
    /// missing, or [`CoreError::InvalidRelativeFolderPath`] when symlinked or escaping containment.
    pub(crate) fn resolve_contained_directory(
        &self,
        relative_folder: &RelativeFolderPath,
    ) -> Result<PathBuf, CoreError> {
        self.ensure_dir_not_excluded(relative_folder.as_str())?;
        let mut current = self.root_directory.clone();
        for segment in relative_folder.as_str().split('/') {
            current.push(segment);
            let metadata = match fs::symlink_metadata(&current) {
                Ok(meta) => meta,
                Err(error) if error.kind() == ErrorKind::NotFound => {
                    return Err(CoreError::FolderNotFound);
                }
                Err(error) => return Err(CoreError::Io(error)),
            };
            if is_symlink_or_reparse_point(&metadata) {
                return Err(CoreError::InvalidRelativeFolderPath);
            }
            if !metadata.is_dir() {
                return Err(CoreError::FolderNotFound);
            }
        }
        let canonical = fs::canonicalize(&current)?;
        if !canonical.starts_with(&self.canonical_root) {
            return Err(CoreError::InvalidRelativeFolderPath);
        }
        if let Some(canonical_relative) = self.canonical_relative_path(&canonical) {
            self.ensure_dir_not_excluded(&canonical_relative)?;
        }
        Ok(canonical)
    }

    ///
    /// # Errors
    ///
    /// Returns [`CoreError::PathExcluded`] when excluded, [`CoreError::FileNotFound`] when missing,
    /// or [`CoreError::InvalidRelativeVaultPath`] when symlinked or escaping containment.
    pub(crate) fn resolve_contained_file(
        &self,
        relative_path: &RelativeVaultPath,
    ) -> Result<PathBuf, CoreError> {
        self.ensure_file_not_excluded(relative_path.as_str())?;
        let canonical_target = resolve_contained_vault_file_with_root(
            &self.canonical_root,
            &self.root_directory,
            relative_path,
        )?;
        if let Some(canonical_relative) = self.canonical_relative_path(&canonical_target) {
            self.ensure_file_not_excluded(&canonical_relative)?;
        }
        Ok(canonical_target)
    }

    /// Resolves an existing contained file and reports whether it refers to the same physical
    /// file on disk as `compare_to`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::FileNotFound`] when missing or [`CoreError::InvalidRelativeVaultPath`]
    /// when symlinked or escaping containment.
    pub(crate) fn resolve_contained_file_with_identity(
        &self,
        relative_path: &RelativeVaultPath,
        compare_to: &Path,
    ) -> Result<(PathBuf, bool), CoreError> {
        let resolved = self.resolve_contained_file(relative_path)?;
        #[cfg(all(test, unix))]
        let same_physical = if self.simulate_case_insensitive_mount.load(Ordering::Relaxed) {
            is_same_physical_file_simulating_case_insensitive_mount(&resolved, compare_to)
        } else {
            is_same_physical_file(&resolved, compare_to)
        };
        #[cfg(not(all(test, unix)))]
        let same_physical = is_same_physical_file(&resolved, compare_to);
        Ok((resolved, same_physical))
    }

    /// Resolves and canonicalizes an existing regular non-symlink `.nom` file strictly inside the vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::FileNotFound`] or [`CoreError::InvalidRelativeVaultPath`] on failure.
    pub(crate) fn resolve_contained_nom_file(
        &self,
        relative_path: &RelativeNomPath,
    ) -> Result<PathBuf, CoreError> {
        let vault_path = RelativeVaultPath::parse(relative_path.as_str())?;
        self.resolve_contained_file(&vault_path)
    }

    /// Resolves an existing contained `.nom` file and reports whether it refers to the same
    /// physical file on disk as `compare_to`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::FileNotFound`] or [`CoreError::InvalidRelativeVaultPath`] on failure.
    pub(crate) fn resolve_contained_nom_file_with_identity(
        &self,
        relative_path: &RelativeNomPath,
        compare_to: &Path,
    ) -> Result<(PathBuf, bool), CoreError> {
        let vault_path = RelativeVaultPath::parse(relative_path.as_str())?;
        self.resolve_contained_file_with_identity(&vault_path, compare_to)
    }

    /// Computes the canonical `sha256:<64-lowercase-hex>` [`Revision`] for an existing regular
    /// `.nom` file at `absolute_path` enforcing [`MAX_FILE_BYTES`], returning `Ok(None)` when missing.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::NomFileTooLarge`] when exceeding [`MAX_FILE_BYTES`], or
    /// [`CoreError::Io`] when `absolute_path` is symlinked, non-regular, or unreadable.
    pub(crate) fn hash_nom_file_at(absolute_path: &Path) -> Result<Option<Revision>, CoreError> {
        hash_regular_file_bounded_revision(absolute_path, MAX_FILE_BYTES, |length, max_length| {
            CoreError::NomFileTooLarge { length, max_length }
        })
    }

    /// Computes the canonical `sha256:<64-lowercase-hex>` [`Revision`] for an existing regular
    /// raw text file at `absolute_path` enforcing [`MAX_RAW_TEXT_FILE_BYTES`], returning `Ok(None)`
    /// when missing.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::RawTextFileTooLarge`] when exceeding [`MAX_RAW_TEXT_FILE_BYTES`], or
    /// [`CoreError::Io`] when `absolute_path` is symlinked, non-regular, or unreadable.
    pub(crate) fn hash_raw_text_file_at(
        absolute_path: &Path,
    ) -> Result<Option<Revision>, CoreError> {
        hash_regular_file_bounded_revision(
            absolute_path,
            max_raw_text_file_bytes(),
            |length, max_length| CoreError::RawTextFileTooLarge { length, max_length },
        )
    }

    /// Computes the canonical `sha256:<64-lowercase-hex>` [`Revision`] for an existing regular
    /// generic vault file at `absolute_path` enforcing [`MAX_VAULT_BINARY_BYTES`], returning
    /// `Ok(None)` when missing.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::BinaryFileTooLarge`] when exceeding [`MAX_VAULT_BINARY_BYTES`], or
    /// [`CoreError::Io`] when `absolute_path` is symlinked, non-regular, or unreadable.
    pub(crate) fn hash_vault_file_at(absolute_path: &Path) -> Result<Option<Revision>, CoreError> {
        hash_regular_file_bounded_revision(
            absolute_path,
            MAX_VAULT_BINARY_BYTES,
            |length, max_length| CoreError::BinaryFileTooLarge { length, max_length },
        )
    }

    /// Resolves either the caller-requested relative path or `<sanitized_title>.nom` at vault root.
    ///
    /// Does not reject existing target paths early so Stage 2 [`crate::mutation`] `MustNotExist`
    /// verification handles collisions uniformly.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeNomPath`] when the resulting path is invalid.
    pub(crate) fn resolve_create_nom_path(
        request: &CreateEntityRequest,
    ) -> Result<RelativeNomPath, CoreError> {
        if let Some(raw_relative) = &request.relative_path {
            let trimmed = raw_relative.trim();
            if !trimmed.is_empty() {
                return RelativeNomPath::parse(trimmed);
            }
        }

        let stem = derive_filename_stem_from_title(&request.title);
        let candidate = format!("{stem}{NOM_EXTENSION}");
        RelativeNomPath::parse(&candidate)
    }

    /// Returns the filesystem root directory of this vault.
    #[must_use]
    pub(crate) fn root_directory(&self) -> &Path {
        self.root_directory.as_path()
    }

    /// Enables or disables test-only Android/case-insensitive-mount inode alias simulation for
    /// this [`FileStore`] instance on case-sensitive Unix filesystems.
    #[cfg(all(test, unix))]
    pub(crate) fn set_simulate_case_insensitive_mount(&self, enabled: bool) {
        self.simulate_case_insensitive_mount
            .store(enabled, Ordering::Relaxed);
    }

    /// Enables or disables test-only simulated case-insensitive parent-directory lookup for
    /// target-path canonicalization on case-sensitive Unix filesystems.
    #[cfg(all(test, unix))]
    pub(crate) fn set_simulate_case_insensitive_parent_lookup(&self, enabled: bool) {
        self.simulate_case_insensitive_parent_lookup
            .store(enabled, Ordering::Relaxed);
    }

    /// Reads the filesystem `(mtime_ns, size_bytes)` signature for `absolute_path`.
    #[must_use]
    pub(crate) fn stat_signature_at(absolute_path: &Path) -> FileStatSignature {
        FileStatSignature::from_path(absolute_path)
    }

    /// Returns the byte length of `absolute_path` via `symlink_metadata`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Io`] when metadata lookup fails.
    pub(crate) fn file_size_bytes_at(absolute_path: &Path) -> Result<u64, CoreError> {
        Ok(fs::symlink_metadata(absolute_path)?.len())
    }

    /// Validates that every descendant folder path under `old_folder` remains valid after prefix rewrite.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeFolderPath`] when any rewritten descendant exceeds bounds.
    pub(crate) fn validate_descendant_folder_paths(
        all_folders: &[String],
        old_folder: &str,
        new_folder: &str,
    ) -> Result<(), CoreError> {
        for folder in all_folders {
            if let Some(rewritten) = rewrite_relative_path_prefix(folder, old_folder, new_folder) {
                let _ = RelativeFolderPath::parse(&rewritten)?;
            }
        }
        Ok(())
    }

    /// Returns the validated [`VaultPath`] of this open vault.
    #[must_use]
    pub(crate) const fn vault_path(&self) -> &VaultPath {
        &self.vault_path
    }

    /// Verifies folder creation parent containment read-only without creating directories on disk
    /// and reports whether an entry already exists at `folder_path`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeFolderPath`] or [`CoreError::Io`] on ancestor escape or I/O failure.
    pub(crate) fn verify_create_folder_parent_and_exists(
        &self,
        folder_path: &RelativeFolderPath,
    ) -> Result<bool, CoreError> {
        self.ensure_dir_not_excluded(folder_path.as_str())?;
        let canonical_parent_target =
            self.canonicalize_existing_target_parent_path(folder_path.as_str());
        self.ensure_dir_not_excluded(&canonical_parent_target)?;
        verify_contained_target_parent_readonly(
            &self.canonical_root,
            &self.root_directory,
            folder_path.as_str(),
        )
        .map_err(map_folder_parent_error)?;
        let absolute_path = self.root_directory.join(folder_path.as_str());
        Ok(fs::symlink_metadata(&absolute_path).is_ok())
    }

    /// Verifies file creation parent containment read-only without creating missing parent
    /// directories on disk and reports whether an entry already exists at `target_relative`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::PathExcluded`], [`CoreError::InvalidRelativeVaultPath`], or [`CoreError::Io`].
    pub(crate) fn verify_create_target_parent_and_exists(
        &self,
        target_relative: &str,
    ) -> Result<bool, CoreError> {
        self.ensure_file_not_excluded(target_relative)?;
        let canonical_parent_target =
            self.canonicalize_existing_target_parent_path(target_relative);
        self.ensure_file_not_excluded(&canonical_parent_target)?;
        verify_contained_target_parent_readonly(
            &self.canonical_root,
            &self.root_directory,
            target_relative,
        )?;
        let absolute_path = self.root_directory.join(target_relative);
        Ok(fs::symlink_metadata(&absolute_path).is_ok())
    }

    /// Verifies folder deletion preconditions without mutating the filesystem.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::PathExcluded`], [`CoreError::FolderNotFound`],
    /// [`CoreError::FolderNotEmpty`], or [`CoreError::InvalidRelativeFolderPath`].
    pub(crate) fn verify_delete_folder_preconditions(
        &self,
        folder_path: &RelativeFolderPath,
        recursive: bool,
    ) -> Result<(), CoreError> {
        self.ensure_folder_subtree_has_no_exclusions(folder_path, None)?;
        verify_delete_folder_preconditions(
            &self.canonical_root,
            &self.root_directory,
            folder_path,
            recursive,
        )
    }

    /// Collects every contained non-hidden subdirectory and regular file inside `source_folder`
    /// for recursive copy into `target_folder`, enforcing containment, symlink, and size bounds.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when paths are excluded, symlinked, invalid, or exceed copy bounds.
    pub(crate) fn collect_folder_copy_plan(
        &self,
        source_folder: &RelativeFolderPath,
        target_folder: &RelativeFolderPath,
    ) -> Result<ResolvedFolderCopyPlan, CoreError> {
        self.ensure_folder_subtree_has_no_exclusions(source_folder, Some(target_folder))?;
        collect_contained_folder_copy_plan(
            &self.canonical_root,
            &self.root_directory,
            source_folder,
            target_folder,
            MAX_VAULT_FOLDERS,
        )
    }

    /// Verifies folder copy preconditions without creating missing parent directories on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on exclusion, self/descendant copy, missing source, collision, or containment escape.
    pub(crate) fn verify_folder_copy_preconditions(
        &self,
        source_folder: &RelativeFolderPath,
        target_folder: &RelativeFolderPath,
    ) -> Result<(), CoreError> {
        self.ensure_folder_subtree_has_no_exclusions(source_folder, Some(target_folder))?;
        verify_folder_copy_preconditions_without_mkdir(
            &self.canonical_root,
            &self.root_directory,
            source_folder,
            target_folder,
        )
    }

    /// Validates source containment, creates missing target parent directories, and rejects collisions
    /// immediately before writing a copied folder tree.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on exclusion, self/descendant copy, missing source, collision, or containment escape.
    pub(crate) fn prepare_folder_copy_for_write(
        &self,
        source_folder: &RelativeFolderPath,
        target_folder: &RelativeFolderPath,
    ) -> Result<(), CoreError> {
        self.ensure_folder_subtree_has_no_exclusions(source_folder, Some(target_folder))?;
        prepare_contained_folder_copy(
            &self.canonical_root,
            &self.root_directory,
            source_folder,
            target_folder,
        )
    }

    /// Verifies folder move preconditions without creating missing parent directories on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on exclusion, self-move, missing source, collision, or containment escape.
    pub(crate) fn verify_folder_move_preconditions(
        &self,
        source_folder: &RelativeFolderPath,
        target_folder: &RelativeFolderPath,
    ) -> Result<(), CoreError> {
        self.ensure_folder_subtree_has_no_exclusions(source_folder, Some(target_folder))?;
        verify_folder_move_preconditions_without_mkdir(
            &self.canonical_root,
            &self.root_directory,
            source_folder,
            target_folder,
        )
    }

    /// Verifies file move preconditions without creating missing parent directories on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::PathExcluded`], [`CoreError::TargetPathExists`], or [`CoreError::InvalidRelativeVaultPath`].
    pub(crate) fn verify_move_target_preconditions(
        &self,
        source_canonical: &Path,
        source_relative: &str,
        target_relative: &str,
    ) -> Result<(), CoreError> {
        self.ensure_file_not_excluded(source_relative)?;
        self.ensure_file_not_excluded(target_relative)?;
        let canonical_parent_target =
            self.canonicalize_existing_target_parent_path(target_relative);
        self.ensure_file_not_excluded(&canonical_parent_target)?;
        #[cfg(all(test, unix))]
        if self.simulate_case_insensitive_mount.load(Ordering::Relaxed) {
            return verify_move_target_without_mkdir_simulating_case_insensitive_mount(
                &self.canonical_root,
                &self.root_directory,
                source_canonical,
                source_relative,
                target_relative,
            );
        }
        verify_move_target_without_mkdir(
            &self.canonical_root,
            &self.root_directory,
            source_canonical,
            source_relative,
            target_relative,
        )
    }

    // --- Stage 3 physical persistence operations ---

    /// Creates a contained directory inside the vault after ensuring non-symlinked ancestors.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when excluded, ancestors escape containment, the folder already exists, or creation fails.
    pub(crate) fn create_folder(&self, folder_path: &RelativeFolderPath) -> Result<(), CoreError> {
        self.ensure_dir_not_excluded(folder_path.as_str())?;
        let canonical_parent_target =
            self.canonicalize_existing_target_parent_path(folder_path.as_str());
        self.ensure_dir_not_excluded(&canonical_parent_target)?;
        ensure_contained_target_parent(
            &self.canonical_root,
            &self.root_directory,
            folder_path.as_str(),
        )
        .map_err(map_folder_parent_error)?;
        let absolute_path = self.root_directory.join(folder_path.as_str());
        if fs::symlink_metadata(&absolute_path).is_ok() {
            return Err(CoreError::TargetPathExists);
        }
        if let Err(error) = fs::create_dir(&absolute_path) {
            if error.kind() == ErrorKind::AlreadyExists {
                return Err(CoreError::TargetPathExists);
            }
            return Err(CoreError::Io(error));
        }
        let canonical_created = fs::canonicalize(&absolute_path)?;
        if !is_strictly_contained_non_hidden_path(&self.canonical_root, &canonical_created)
            || !canonical_created.is_dir()
        {
            return Err(CoreError::InvalidRelativeFolderPath);
        }
        Ok(())
    }

    /// Deletes a contained regular file inside the vault after verifying an optional pre-commit
    /// expected revision immediately before unlinking.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::RevisionConflict`] when `expected` is provided and the file changed or
    /// vanished, [`CoreError::FileNotFound`] when missing without `expected`, or containment/I/O errors.
    pub(crate) fn delete_contained_file_checked(
        &self,
        relative_path: &RelativeVaultPath,
        expected: Option<&Revision>,
    ) -> Result<(), CoreError> {
        let absolute_path = match self.resolve_contained_file(relative_path) {
            Ok(path) => path,
            Err(CoreError::FileNotFound) => {
                if let Some(expected_revision) = expected {
                    return Err(CoreError::RevisionConflict {
                        current_revision: None,
                        expected_revision: expected_revision.as_str().to_owned(),
                        target: relative_path.as_str().to_owned(),
                    });
                }
                return Err(CoreError::FileNotFound);
            }
            Err(error) => return Err(error),
        };
        self.remove_resolved_file_checked(&absolute_path, relative_path.as_str(), expected)
    }

    /// Deletes a contained non-symlink vault folder (`recursive = false` requires empty).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when missing, non-empty, symlinked, or deletion fails.
    pub(crate) fn delete_folder(
        &self,
        folder_path: &RelativeFolderPath,
        recursive: bool,
    ) -> Result<(), CoreError> {
        self.ensure_folder_subtree_has_no_exclusions(folder_path, None)?;
        delete_contained_vault_folder(
            &self.canonical_root,
            &self.root_directory,
            folder_path,
            recursive,
        )
    }

    /// Ensures safe contained parent directories exist and returns the non-existent target path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::PathExcluded`], [`CoreError::TargetPathExists`], or [`CoreError::InvalidRelativeVaultPath`].
    pub(crate) fn prepare_create_target_for_write(
        &self,
        target_relative: &str,
    ) -> Result<PathBuf, CoreError> {
        self.ensure_file_not_excluded(target_relative)?;
        let canonical_parent_target =
            self.canonicalize_existing_target_parent_path(target_relative);
        self.ensure_file_not_excluded(&canonical_parent_target)?;
        ensure_safe_create_target_with_root(
            &self.canonical_root,
            &self.root_directory,
            target_relative,
        )
    }

    /// Ensures safe contained target parent directories exist and validates folder move paths.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on exclusion, containment, collision, or I/O failure.
    pub(crate) fn prepare_folder_move_for_write(
        &self,
        source_folder: &RelativeFolderPath,
        target_folder: &RelativeFolderPath,
    ) -> Result<ResolvedFolderRename, CoreError> {
        self.ensure_folder_subtree_has_no_exclusions(source_folder, Some(target_folder))?;
        prepare_contained_folder_move(
            &self.canonical_root,
            &self.root_directory,
            source_folder,
            target_folder,
        )
    }

    /// Ensures safe contained parent directories exist and returns the validated move destination path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::PathExcluded`], [`CoreError::TargetPathExists`], or [`CoreError::InvalidRelativeVaultPath`].
    pub(crate) fn prepare_move_target_for_write(
        &self,
        source_canonical: &Path,
        source_relative: &str,
        target_relative: &str,
    ) -> Result<PathBuf, CoreError> {
        self.ensure_file_not_excluded(source_relative)?;
        self.ensure_file_not_excluded(target_relative)?;
        let canonical_parent_target =
            self.canonicalize_existing_target_parent_path(target_relative);
        self.ensure_file_not_excluded(&canonical_parent_target)?;
        ensure_safe_move_target_with_root(
            &self.canonical_root,
            &self.root_directory,
            source_canonical,
            source_relative,
            target_relative,
        )
    }

    /// Removes a previously resolved regular file from disk after verifying vault-root containment
    /// and an optional pre-commit expected revision immediately prior to unlinking.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::RevisionConflict`], [`CoreError::InvalidRelativeVaultPath`], or [`CoreError::Io`].
    pub(crate) fn remove_resolved_file_checked(
        &self,
        absolute_path: &Path,
        target_relative: &str,
        expected: Option<&Revision>,
    ) -> Result<(), CoreError> {
        self.ensure_file_not_excluded(target_relative)?;
        self.ensure_within_vault_root_and_not_excluded(absolute_path, false)?;
        if let Some(expected_revision) = expected {
            verify_expected_vault_file_revision(absolute_path, target_relative, expected_revision)?;
        }
        fs::remove_file(absolute_path)?;
        Ok(())
    }

    /// Renames a validated file on disk after verifying an optional pre-commit expected revision
    /// on the source file immediately before `rename`, returning its updated [`FileStatSignature`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::RevisionConflict`], [`CoreError::InvalidRelativeVaultPath`], or [`CoreError::Io`].
    pub(crate) fn rename_file_checked(
        &self,
        source_absolute: &Path,
        source_relative: &str,
        target_absolute: &Path,
        expected: Option<&Revision>,
    ) -> Result<FileStatSignature, CoreError> {
        self.ensure_file_not_excluded(source_relative)?;
        self.ensure_within_vault_root_and_not_excluded(source_absolute, false)?;
        self.ensure_within_vault_root_and_not_excluded(target_absolute, false)?;
        if let Some(expected_revision) = expected {
            verify_expected_vault_file_revision(
                source_absolute,
                source_relative,
                expected_revision,
            )?;
        }
        rename_with_retry(source_absolute, target_absolute)?;
        Ok(FileStatSignature::from_path(target_absolute))
    }

    /// Renames a validated directory on disk (including two-step case-only renames).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when containment verification or directory rename fails.
    pub(crate) fn rename_folder_on_disk(
        &self,
        resolved: &ResolvedFolderRename,
    ) -> Result<(), CoreError> {
        self.ensure_within_vault_root_and_not_excluded(&resolved.source_absolute, true)?;
        self.ensure_within_vault_root_and_not_excluded(&resolved.target_absolute, true)?;
        rename_directory_on_disk(
            &resolved.source_absolute,
            &resolved.target_absolute,
            resolved.is_case_only_same_dir,
        )
    }

    /// Atomically overwrites an existing vault file with raw `bytes` after pre-commit SHA-256
    /// revision verification against `expected`, returning its updated [`FileStatSignature`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::RevisionConflict`] if the file changed or vanished before commit, or
    /// containment/I/O errors.
    pub(crate) fn write_bytes_atomically_checked(
        &self,
        target_absolute: &Path,
        target_relative: &str,
        bytes: &[u8],
        expected: &Revision,
    ) -> Result<FileStatSignature, CoreError> {
        self.ensure_file_not_excluded(target_relative)?;
        self.ensure_within_vault_root_and_not_excluded(target_absolute, false)?;
        crate::fs_util::write_bytes_atomically_checked(
            target_absolute,
            "stratomicon-restore-tmp",
            ".tmp",
            bytes,
            false,
            CoreError::InvalidRelativeVaultPath,
            |path| verify_expected_vault_file_revision(path, target_relative, expected),
        )?;
        Ok(FileStatSignature::from_path(target_absolute))
    }

    /// Atomically writes copied binary bytes to a new `target_absolute` enforcing `MustNotExist`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::TargetPathExists`] if the destination appeared concurrently, or
    /// containment/I/O errors.
    pub(crate) fn write_copied_bytes_atomically_new(
        &self,
        target_absolute: &Path,
        bytes: &[u8],
    ) -> Result<(), CoreError> {
        self.ensure_within_vault_root_and_not_excluded(target_absolute, false)?;
        write_bytes_atomically_new(
            target_absolute,
            "stratomicon-copy",
            ".tmp",
            bytes,
            false,
            CoreError::InvalidRelativeVaultPath,
        )
    }

    /// Streams bytes from `source_file` in bounded `64 KiB` chunks into a sibling temp file inside
    /// the vault, enforces `max_bytes`, computes the streaming SHA-256 [`Revision`], and commits
    /// `target_absolute` atomically enforcing `MustNotExist`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::BinaryFileTooLarge`] when streamed bytes exceed `max_bytes` (cleaning up
    /// the temp file), [`CoreError::TargetPathExists`] when the target exists, or containment/I/O errors.
    pub(crate) fn write_streamed_file_atomically_new(
        &self,
        target_absolute: &Path,
        source_file: &mut File,
        max_bytes: u64,
    ) -> Result<(u64, Revision), CoreError> {
        let span = self.start_trace_span();
        self.ensure_within_vault_root_and_not_excluded(target_absolute, false)?;
        let parent = target_absolute
            .parent()
            .ok_or(CoreError::InvalidRelativeVaultPath)?;
        let effective_max = max_bytes.min(MAX_VAULT_STREAM_IMPORT_BYTES);
        let source_metadata = source_file.metadata()?;
        if !source_metadata.file_type().is_file() {
            return Err(CoreError::Io(std::io::Error::new(
                ErrorKind::InvalidInput,
                "Stream import source must be a regular file.",
            )));
        }
        if source_metadata.len() > effective_max {
            return Err(CoreError::BinaryFileTooLarge {
                length: usize::try_from(source_metadata.len()).unwrap_or(usize::MAX),
                max_length: usize::try_from(effective_max).unwrap_or(usize::MAX),
            });
        }

        let mut temp_guard_and_file = None;
        for _ in 0..32 {
            let seq = STREAM_IMPORT_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
            let candidate = parent.join(format!(
                ".stratomicon-import-{}-{seq}.tmp",
                std::process::id()
            ));
            match OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&candidate)
            {
                Ok(file) => {
                    temp_guard_and_file = Some((StreamTempFileGuard::new(candidate), file));
                    break;
                }
                Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
                Err(error) => return Err(CoreError::Io(error)),
            }
        }
        let Some((mut temp_guard, mut temp_file)) = temp_guard_and_file else {
            return Err(CoreError::Io(std::io::Error::new(
                ErrorKind::AlreadyExists,
                "Failed to allocate unique temporary import file.",
            )));
        };

        let mut buffer = vec![0_u8; STREAM_IMPORT_CHUNK_BYTES];
        let mut hasher = Sha256::new();
        let mut total_bytes: u64 = 0;

        loop {
            let bytes_read = match source_file.read(&mut buffer) {
                Ok(count) => count,
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(error) => return Err(CoreError::Io(error)),
            };
            if bytes_read == 0 {
                break;
            }
            let chunk = &buffer[..bytes_read];
            total_bytes = total_bytes.saturating_add(u64::try_from(bytes_read).unwrap_or(u64::MAX));
            if total_bytes > effective_max {
                drop(temp_file);
                return Err(CoreError::BinaryFileTooLarge {
                    length: usize::try_from(total_bytes).unwrap_or(usize::MAX),
                    max_length: usize::try_from(effective_max).unwrap_or(usize::MAX),
                });
            }
            temp_file.write_all(chunk)?;
            hasher.update(chunk);
        }

        temp_file.sync_all()?;
        drop(temp_file);

        match fs::hard_link(&temp_guard.path, target_absolute) {
            Ok(()) => {
                let _ = fs::remove_file(&temp_guard.path);
                temp_guard.disarm();
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                return Err(CoreError::TargetPathExists);
            }
            Err(error)
                if matches!(
                    error.kind(),
                    ErrorKind::Unsupported | ErrorKind::PermissionDenied
                ) =>
            {
                match fs::symlink_metadata(target_absolute) {
                    Ok(_) => return Err(CoreError::TargetPathExists),
                    Err(meta_err) if meta_err.kind() == ErrorKind::NotFound => {}
                    Err(meta_err) => return Err(CoreError::Io(meta_err)),
                }
                rename_with_retry(&temp_guard.path, target_absolute)?;
                temp_guard.disarm();
            }
            Err(error) => return Err(CoreError::Io(error)),
        }

        if let Some(queue) = self.log_queue.as_ref() {
            span.finish_with(|duration_us, duration_ms| {
                let _ = queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Core,
                    "files.stream_import",
                    None,
                    |fields| {
                        fields.insert("bytes".to_owned(), total_bytes.to_string());
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                    },
                );
            });
        }

        let revision = Revision::from_sha256_hex(&hasher.finalize_hex());
        Ok((total_bytes, revision))
    }

    /// Atomically overwrites an existing `.nom` file at `target_absolute` after pre-commit SHA-256
    /// revision verification against `expected`, returning its updated [`FileStatSignature`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::RevisionConflict`] if the file changed or vanished before commit, or
    /// containment/I/O errors.
    pub(crate) fn write_nom_atomically_checked(
        &self,
        target_absolute: &Path,
        target_relative: &str,
        content: &str,
        expected: &Revision,
    ) -> Result<FileStatSignature, CoreError> {
        self.ensure_file_not_excluded(target_relative)?;
        self.ensure_within_vault_root_and_not_excluded(target_absolute, false)?;
        write_utf8_atomically_checked(
            target_absolute,
            "stratomicon-nom-tmp",
            ".nom",
            content,
            false,
            CoreError::InvalidRelativeNomPath,
            |path| {
                verify_expected_file_revision(
                    path,
                    target_relative,
                    expected,
                    MAX_FILE_BYTES,
                    |length, max_length| CoreError::NomFileTooLarge { length, max_length },
                )
            },
        )?;
        Ok(FileStatSignature::from_path(target_absolute))
    }

    /// Atomically creates a brand-new `.nom` file at `target_absolute` enforcing `MustNotExist`,
    /// returning its [`FileStatSignature`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::TargetPathExists`] when the target already exists, or containment/I/O errors.
    pub(crate) fn write_nom_atomically_new(
        &self,
        target_absolute: &Path,
        content: &str,
    ) -> Result<FileStatSignature, CoreError> {
        self.ensure_within_vault_root_and_not_excluded(target_absolute, false)?;
        write_bytes_atomically_new(
            target_absolute,
            "stratomicon-nom-tmp",
            ".nom",
            content.as_bytes(),
            false,
            CoreError::InvalidRelativeNomPath,
        )?;
        Ok(FileStatSignature::from_path(target_absolute))
    }

    /// Atomically overwrites an existing non-`.nom` raw text file at `target_absolute` after
    /// pre-commit SHA-256 revision verification against `expected`, returning its [`FileStatSignature`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::RevisionConflict`] if the file changed or vanished before commit, or
    /// containment/I/O errors.
    pub(crate) fn write_raw_text_atomically_checked(
        &self,
        target_absolute: &Path,
        target_relative: &str,
        content: &str,
        expected: &Revision,
    ) -> Result<FileStatSignature, CoreError> {
        self.ensure_file_not_excluded(target_relative)?;
        self.ensure_within_vault_root_and_not_excluded(target_absolute, false)?;
        write_utf8_atomically_checked(
            target_absolute,
            "stratomicon-raw-tmp",
            "",
            content,
            false,
            CoreError::InvalidRelativeVaultPath,
            |path| {
                verify_expected_file_revision(
                    path,
                    target_relative,
                    expected,
                    max_raw_text_file_bytes(),
                    |length, max_length| CoreError::RawTextFileTooLarge { length, max_length },
                )
            },
        )?;
        Ok(FileStatSignature::from_path(target_absolute))
    }

    /// Rejects folder delete, rename, or move operations when the source folder, target folder, or
    /// any descendant inside the source subtree is excluded (or would become excluded under `target_folder`).
    fn ensure_folder_subtree_has_no_exclusions(
        &self,
        source_folder: &RelativeFolderPath,
        target_folder: Option<&RelativeFolderPath>,
    ) -> Result<(), CoreError> {
        self.ensure_dir_not_excluded(source_folder.as_str())?;
        if let Some(target) = target_folder {
            self.ensure_dir_not_excluded(target.as_str())?;
            let canonical_target_parent =
                self.canonicalize_existing_target_parent_path(target.as_str());
            self.ensure_dir_not_excluded(&canonical_target_parent)?;
        }
        if self.exclusions.is_empty() {
            return Ok(());
        }

        let source_root = self.root_directory.join(source_folder.as_str());
        if let Ok(canonical_source) = fs::canonicalize(&source_root) {
            if let Some(canonical_relative) = self.canonical_relative_path(&canonical_source) {
                self.ensure_dir_not_excluded(&canonical_relative)?;
            }
        }
        if !is_safe_contained_subdirectory(
            &self.canonical_root,
            &self.root_directory,
            &source_root,
        )? {
            return Ok(());
        }

        let mut pending = vec![source_root];
        let mut visited_folders: usize = 0;
        while let Some(directory) = pending.pop() {
            if !is_safe_contained_subdirectory(
                &self.canonical_root,
                &self.root_directory,
                &directory,
            )? {
                continue;
            }
            let entries = match fs::read_dir(&directory) {
                Ok(entries) => entries,
                Err(error) if error.kind() == ErrorKind::NotFound => continue,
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
                let entry_path = entry.path();
                let Ok(relative) = entry_path.strip_prefix(&self.root_directory) else {
                    continue;
                };
                let Some(relative_str) = relative.to_str() else {
                    continue;
                };
                if file_type.is_dir() {
                    let Ok(validated) = RelativeFolderPath::parse(relative_str) else {
                        continue;
                    };
                    self.ensure_dir_not_excluded(validated.as_str())?;
                    if let Some(target) = target_folder {
                        if let Some(rewritten) = rewrite_relative_path_prefix(
                            validated.as_str(),
                            source_folder.as_str(),
                            target.as_str(),
                        ) {
                            self.ensure_dir_not_excluded(&rewritten)?;
                        }
                    }
                    if visited_folders >= MAX_VAULT_FOLDERS {
                        return Err(CoreError::VaultFileLimitExceeded {
                            max_files: MAX_VAULT_FOLDERS,
                        });
                    }
                    visited_folders += 1;
                    pending.push(entry_path);
                } else if file_type.is_file() {
                    let Ok(validated) = RelativeVaultPath::parse(relative_str) else {
                        continue;
                    };
                    self.ensure_file_not_excluded(validated.as_str())?;
                    if let Some(target) = target_folder {
                        if let Some(rewritten) = rewrite_relative_path_prefix(
                            validated.as_str(),
                            source_folder.as_str(),
                            target.as_str(),
                        ) {
                            self.ensure_file_not_excluded(&rewritten)?;
                        }
                    }
                }
            }
        }
        Ok(())
    }

    /// Defense-in-depth prefix and exclusion check guaranteeing every physical write targets an
    /// allowed non-excluded path inside this open vault.
    pub(crate) fn ensure_within_vault_root_and_not_excluded(
        &self,
        path: &Path,
        is_dir: bool,
    ) -> Result<(), CoreError> {
        let stripped = path
            .strip_prefix(&self.canonical_root)
            .or_else(|_| path.strip_prefix(&self.root_directory))
            .map_err(|_| CoreError::InvalidRelativeVaultPath)?;
        if self.exclusions.is_empty() {
            return Ok(());
        }
        let mut parts = Vec::new();
        for component in stripped.components() {
            if let std::path::Component::Normal(segment) = component {
                if let Some(text) = segment.to_str() {
                    parts.push(text);
                }
            }
        }
        if !parts.is_empty() {
            let relative = parts.join("/");
            if self.exclusions.is_path_excluded(&relative, is_dir) {
                return Err(CoreError::PathExcluded);
            }
        }
        Ok(())
    }

    /// Emits a gated `Trace` timing event for directory discovery operations.
    fn finish_discover_trace(&self, span: PerfTraceSpan, mode: &'static str, file_count: usize) {
        if let Some(queue) = self.log_queue.as_ref() {
            span.finish_with(|duration_us, duration_ms| {
                let _ = queue.record_lazy(
                    LogLevel::Trace,
                    LogSubsystem::Core,
                    "files.discover",
                    None,
                    |fields| {
                        fields.insert("duration_ms".to_owned(), duration_ms);
                        fields.insert("duration_us".to_owned(), duration_us.to_string());
                        fields.insert("files".to_owned(), file_count.to_string());
                        fields.insert("mode".to_owned(), mode.to_owned());
                    },
                );
            });
        }
    }

    /// Starts a zero-alloc [`PerfTraceSpan`] gated by this store's optional [`DeferredLogQueue`].
    fn start_trace_span(&self) -> PerfTraceSpan {
        self.log_queue.as_ref().map_or_else(
            || PerfTraceSpan::start_if(false),
            DeferredLogQueue::start_trace_span,
        )
    }
}

/// Ensures the vault root, `.stratomicon/`, and `.stratomicon/plugins/` directories exist
/// without traversing symlinked internal metadata directories.
///
/// # Errors
///
/// Returns [`CoreError::Io`] if directory creation fails or an internal metadata directory is
/// symlinked or not a directory.
pub(crate) fn ensure_vault_directories(vault_root: &Path) -> Result<(), CoreError> {
    fs::create_dir_all(vault_root)?;
    let internal_dir = vault_root.join(INTERNAL_METADATA_DIRECTORY);
    ensure_non_symlink_directory(
        &internal_dir,
        "Vault metadata directory must be a non-symlink directory.",
    )?;
    let external_plugins_dir = internal_dir.join(EXTERNAL_PLUGINS_SUBDIRECTORY);
    ensure_non_symlink_directory(
        &external_plugins_dir,
        "Vault external plugins directory must be a non-symlink directory.",
    )?;
    Ok(())
}

/// Derives a safe cross-platform readable `.nom` filename stem from an arbitrary title string.
///
/// Rejects control and Unicode `BiDi` scalars, trims leading/trailing dots and spaces, and falls
/// back to [`DEFAULT_UNTITLED_STEM`] for empty stems or Windows reserved DOS device names.
fn derive_filename_stem_from_title(raw_title: &str) -> String {
    let capacity = raw_title.len().min(MAX_DERIVED_FILENAME_STEM_BYTES);
    let mut sanitized = String::with_capacity(capacity);
    let mut previous_was_space = true;

    for character in raw_title.chars() {
        let is_forbidden = is_forbidden_control_or_bidi(character)
            || matches!(
                character,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'
            );
        if is_forbidden || character.is_whitespace() {
            if !previous_was_space && sanitized.len() < MAX_DERIVED_FILENAME_STEM_BYTES {
                sanitized.push(' ');
                previous_was_space = true;
            }
            continue;
        }
        if sanitized.len() + character.len_utf8() > MAX_DERIVED_FILENAME_STEM_BYTES {
            break;
        }
        sanitized.push(character);
        previous_was_space = false;
    }

    let cleaned = sanitized.trim().trim_matches(['.', ' ']).trim();
    if cleaned.is_empty() || !is_valid_folder_name(cleaned) {
        DEFAULT_UNTITLED_STEM.to_owned()
    } else {
        cleaned.to_owned()
    }
}

/// Checks whether `vault_root` already contains at least one indexable non-hidden `.nom` file.
fn directory_has_nom_files(canonical_root: &Path, vault_root: &Path) -> Result<bool, CoreError> {
    directory_has_nom_files_bounded(canonical_root, vault_root, MAX_VAULT_FOLDERS)
}

/// Checks whether `vault_root` already contains an indexable non-hidden `.nom` file within `max_folders`.
fn directory_has_nom_files_bounded(
    canonical_root: &Path,
    vault_root: &Path,
    max_folders: usize,
) -> Result<bool, CoreError> {
    let mut pending = vec![vault_root.to_path_buf()];
    let mut visited_folders: usize = 0;
    while let Some(directory) = pending.pop() {
        if scan_dir_for_any_nom(
            canonical_root,
            vault_root,
            &directory,
            max_folders,
            &mut visited_folders,
            &mut pending,
        )? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Discovers all non-hidden directories inside `vault_root` sorted lexicographically,
/// parallelizing across top-level subdirectories when `>= 2` subdirectories exist.
fn discover_vault_folders(
    canonical_root: &Path,
    vault_root: &Path,
    exclusions: &PathExclusionSet,
) -> Result<Vec<String>, CoreError> {
    let mut top_subdirs = Vec::new();
    let mut discovered = Vec::new();
    scan_dir_for_folders(
        canonical_root,
        vault_root,
        exclusions,
        vault_root,
        &mut top_subdirs,
        &mut discovered,
    )?;

    if top_subdirs.len() == 1 {
        while let Some(directory) = top_subdirs.pop() {
            scan_dir_for_folders(
                canonical_root,
                vault_root,
                exclusions,
                &directory,
                &mut top_subdirs,
                &mut discovered,
            )?;
        }
    } else if top_subdirs.len() >= 2 {
        top_subdirs.sort_unstable();
        let total_folders = AtomicUsize::new(discovered.len());
        let results: Vec<Result<Vec<String>, CoreError>> = run_bounded_parallel(|| {
            top_subdirs
                .par_iter()
                .map(|subdir| {
                    scan_subtree_for_folders(
                        canonical_root,
                        vault_root,
                        exclusions,
                        subdir,
                        &total_folders,
                    )
                })
                .collect()
        });
        let mut chunks = Vec::with_capacity(results.len());
        let mut extra_count: usize = 0;
        for result in results {
            let chunk = result?;
            extra_count = extra_count.saturating_add(chunk.len());
            chunks.push(chunk);
        }
        discovered.reserve(extra_count);
        for chunk in chunks {
            discovered.extend(chunk);
        }
    }

    discovered.sort_unstable();
    Ok(discovered)
}

/// Scans one top-level subdirectory subtree for nested folders enforcing [`MAX_VAULT_FOLDERS`].
fn scan_subtree_for_folders(
    canonical_root: &Path,
    vault_root: &Path,
    exclusions: &PathExclusionSet,
    root_subdir: &Path,
    total_folders: &AtomicUsize,
) -> Result<Vec<String>, CoreError> {
    let mut pending = vec![root_subdir.to_path_buf()];
    let mut local_folders = Vec::new();
    while let Some(directory) = pending.pop() {
        if !is_safe_contained_subdirectory(canonical_root, vault_root, &directory)? {
            continue;
        }
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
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
            if is_symlink_file_type(file_type) || !file_type.is_dir() {
                continue;
            }
            let file_name = entry.file_name();
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            if !is_valid_relative_path_segment(name_str) {
                continue;
            }
            let entry_path = entry.path();
            let Ok(relative) = entry_path.strip_prefix(vault_root) else {
                continue;
            };
            let Some(relative_str) = relative.to_str() else {
                continue;
            };
            let Ok(validated) = RelativeFolderPath::parse(relative_str) else {
                continue;
            };
            if exclusions.is_dir_excluded(validated.as_str()) {
                continue;
            }
            if total_folders.fetch_add(1, Ordering::Relaxed) >= MAX_VAULT_FOLDERS {
                return Err(CoreError::VaultFileLimitExceeded {
                    max_files: MAX_VAULT_FOLDERS,
                });
            }
            local_folders.push(validated.as_str().to_owned());
            pending.push(entry_path);
        }
    }
    Ok(local_folders)
}

/// Discovers readable non-hidden directories inside `vault_root` best-effort, skipping unreadable,
/// excluded, symlinked, or escaped subdirectories and stopping cleanly at [`MAX_VAULT_FOLDERS`].
fn discover_vault_folders_best_effort(
    canonical_root: &Path,
    vault_root: &Path,
    exclusions: &PathExclusionSet,
) -> Vec<String> {
    let mut pending = vec![vault_root.to_path_buf()];
    let mut discovered = Vec::new();
    while let Some(directory) = pending.pop() {
        if discovered.len() >= MAX_VAULT_FOLDERS {
            break;
        }
        if !is_safe_contained_subdirectory(canonical_root, vault_root, &directory).unwrap_or(false)
        {
            continue;
        }
        let Ok(entries) = fs::read_dir(&directory) else {
            continue;
        };
        for entry_result in entries {
            if discovered.len() >= MAX_VAULT_FOLDERS {
                break;
            }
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
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            if !is_valid_relative_path_segment(name_str) {
                continue;
            }
            let entry_path = entry.path();
            let Ok(relative) = entry_path.strip_prefix(vault_root) else {
                continue;
            };
            let Some(relative_str) = relative.to_str() else {
                continue;
            };
            let Ok(validated) = RelativeFolderPath::parse(relative_str) else {
                continue;
            };
            if exclusions.is_dir_excluded(validated.as_str()) {
                continue;
            }
            discovered.push(validated.as_str().to_owned());
            pending.push(entry_path);
        }
    }
    discovered.sort_unstable();
    discovered
}

/// Returns true when `entry` is an indexable regular non-symlink `.nom` file within relative-path bounds.
fn is_indexable_nom_candidate(
    vault_root: &Path,
    entry: &fs::DirEntry,
    entry_path: &Path,
) -> Result<bool, CoreError> {
    let Ok(relative) = entry_path.strip_prefix(vault_root) else {
        return Ok(false);
    };
    let Some(relative_str) = relative.to_str() else {
        return Ok(false);
    };
    if RelativeNomPath::parse(relative_str).is_err() {
        return Ok(false);
    }
    let metadata = match entry.metadata() {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(CoreError::Io(error)),
    };
    Ok(!is_symlink_or_reparse_point(&metadata) && metadata.file_type().is_file())
}

/// Maps parent-directory containment errors from `ops` into folder-specific errors.
fn map_folder_parent_error(error: CoreError) -> CoreError {
    match error {
        CoreError::InvalidRelativeVaultPath => CoreError::InvalidRelativeFolderPath,
        other => other,
    }
}

/// Returns [`MAX_RAW_TEXT_FILE_BYTES`] converted safely into `usize`.
fn max_raw_text_file_bytes() -> usize {
    usize::try_from(MAX_RAW_TEXT_FILE_BYTES).unwrap_or(2 * 1024 * 1024)
}

/// Validates a subdirectory's relative path and queues it while enforcing `max_folders`.
fn queue_bounded_subdir(
    vault_root: &Path,
    entry_path: PathBuf,
    max_folders: usize,
    visited_folders: &mut usize,
    pending: &mut Vec<PathBuf>,
) -> Result<(), CoreError> {
    let Ok(relative) = entry_path.strip_prefix(vault_root) else {
        return Ok(());
    };
    let Some(relative_str) = relative.to_str() else {
        return Ok(());
    };
    if RelativeFolderPath::parse(relative_str).is_err() {
        return Ok(());
    }
    if *visited_folders >= max_folders {
        return Err(CoreError::VaultFileLimitExceeded {
            max_files: max_folders,
        });
    }
    *visited_folders += 1;
    pending.push(entry_path);
    Ok(())
}

/// Reads a bounded regular non-symlink `.nom` file from disk enforcing [`MAX_FILE_BYTES`].
fn read_bounded_nom_file(path: &Path) -> Result<String, CoreError> {
    read_regular_file_bounded_utf8(path, MAX_FILE_BYTES, |length, max_length| {
        CoreError::NomFileTooLarge { length, max_length }
    })
}

/// Validates and records one discovered folder path enforcing [`MAX_VAULT_FOLDERS`].
fn record_discovered_folder(
    vault_root: &Path,
    exclusions: &PathExclusionSet,
    entry_path: PathBuf,
    pending: &mut Vec<PathBuf>,
    discovered: &mut Vec<String>,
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
    if exclusions.is_dir_excluded(validated.as_str()) {
        return Ok(());
    }
    if discovered.len() >= MAX_VAULT_FOLDERS {
        return Err(CoreError::VaultFileLimitExceeded {
            max_files: MAX_VAULT_FOLDERS,
        });
    }
    discovered.push(validated.as_str().to_owned());
    pending.push(entry_path);
    Ok(())
}

/// Scans one verified contained directory for any indexable non-hidden `.nom` file, queueing
/// bounded subdirectories while skipping vanished or symlink-swapped entries.
fn scan_dir_for_any_nom(
    canonical_root: &Path,
    vault_root: &Path,
    directory: &Path,
    max_folders: usize,
    visited_folders: &mut usize,
    pending: &mut Vec<PathBuf>,
) -> Result<bool, CoreError> {
    if !is_safe_contained_subdirectory(canonical_root, vault_root, directory)? {
        return Ok(false);
    }
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if directory != vault_root && error.kind() == ErrorKind::NotFound => {
            return Ok(false);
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
        let entry_path = entry.path();
        if file_type.is_dir() {
            queue_bounded_subdir(
                vault_root,
                entry_path,
                max_folders,
                visited_folders,
                pending,
            )?;
        } else if file_type.is_file()
            && strip_nom_extension(name_str).is_some()
            && is_indexable_nom_candidate(vault_root, &entry, &entry_path)?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Scans one verified contained directory for non-hidden child folders, enforcing
/// [`MAX_VAULT_FOLDERS`] and skipping vanished or excluded entries.
fn scan_dir_for_folders(
    canonical_root: &Path,
    vault_root: &Path,
    exclusions: &PathExclusionSet,
    directory: &Path,
    pending: &mut Vec<PathBuf>,
    discovered: &mut Vec<String>,
) -> Result<(), CoreError> {
    if !is_safe_contained_subdirectory(canonical_root, vault_root, directory)? {
        return Ok(());
    }
    let entries = match fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if directory != vault_root && error.kind() == ErrorKind::NotFound => {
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
        if is_symlink_file_type(file_type) || !file_type.is_dir() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if !is_valid_relative_path_segment(name_str) {
            continue;
        }
        record_discovered_folder(vault_root, exclusions, entry.path(), pending, discovered)?;
    }
    Ok(())
}

/// Validates and writes active Core plugin starter `.nom` seeds into an empty `vault_root`
/// without traversing symlinked subdirectories or overwriting existing files.
fn seed_vault_from_core_plugins(
    canonical_root: &Path,
    vault_root: &Path,
    seeds: &[ActiveCoreVaultSeed],
) -> Result<(), CoreError> {
    for seed in seeds {
        let validated_target = RelativeNomPath::parse(&seed.target)?;
        let parsed = parse_nom_base_str(&seed.raw_nom)?;
        let canonical = serialize_nom_base(&parsed)?;
        let target_path = ensure_safe_create_target_with_root(
            canonical_root,
            vault_root,
            validated_target.as_str(),
        )?;
        write_bytes_atomically_new(
            &target_path,
            "stratomicon-nom-tmp",
            ".nom",
            canonical.as_bytes(),
            false,
            CoreError::InvalidRelativeNomPath,
        )?;
    }
    Ok(())
}

/// Verifies `expected` against `target_path` using `.nom` or generic vault binary byte bounds.
fn verify_expected_vault_file_revision(
    target_path: &Path,
    target_relative: &str,
    expected: &Revision,
) -> Result<(), CoreError> {
    if has_nom_extension(target_relative) {
        verify_expected_file_revision(
            target_path,
            target_relative,
            expected,
            MAX_FILE_BYTES,
            |length, max_length| CoreError::NomFileTooLarge { length, max_length },
        )
    } else {
        verify_expected_file_revision(
            target_path,
            target_relative,
            expected,
            MAX_VAULT_BINARY_BYTES,
            |length, max_length| CoreError::BinaryFileTooLarge { length, max_length },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derive_filename_stem_strips_bidi_controls_trailing_dots_and_windows_device_names() {
        assert_eq!(
            derive_filename_stem_from_title("Hello\u{202E}World\u{0085}Note"),
            "Hello World Note"
        );
        assert_eq!(
            derive_filename_stem_from_title("  ...Quarterly Report...  "),
            "Quarterly Report"
        );
        assert_eq!(derive_filename_stem_from_title("...   ..."), "Untitled");

        for reserved in [
            "CON",
            "con",
            "PRN",
            "aux",
            "NUL",
            "COM1",
            "com9",
            "LPT1",
            "lpt9",
            "CON.notes",
            "nul.draft",
        ] {
            assert_eq!(
                derive_filename_stem_from_title(reserved),
                "Untitled",
                "reserved Windows device title `{reserved}` must fall back to Untitled"
            );
        }

        assert_eq!(derive_filename_stem_from_title("Console"), "Console");
        assert_eq!(derive_filename_stem_from_title("COM0"), "COM0");
    }

    #[cfg(unix)]
    #[test]
    fn ensure_vault_directories_rejects_symlinked_internal_and_plugins_directories() {
        use std::os::unix::fs::symlink;
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-ensure-vault-dirs-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let outside = root.join("outside");
        let vault_with_symlink_internal = root.join("vault-symlink-internal");
        let vault_with_symlink_plugins = root.join("vault-symlink-plugins");
        fs::create_dir_all(&outside).expect("create outside dir");
        fs::create_dir_all(&vault_with_symlink_internal).expect("create vault 1");
        fs::create_dir_all(vault_with_symlink_plugins.join(INTERNAL_METADATA_DIRECTORY))
            .expect("create vault 2 internal dir");

        symlink(
            &outside,
            vault_with_symlink_internal.join(INTERNAL_METADATA_DIRECTORY),
        )
        .expect("symlink .stratomicon");
        symlink(
            &outside,
            vault_with_symlink_plugins
                .join(INTERNAL_METADATA_DIRECTORY)
                .join(EXTERNAL_PLUGINS_SUBDIRECTORY),
        )
        .expect("symlink .stratomicon/plugins");

        assert!(
            matches!(
                ensure_vault_directories(&vault_with_symlink_internal),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "ensure_vault_directories must reject symlinked .stratomicon"
        );
        assert!(
            !outside.join(EXTERNAL_PLUGINS_SUBDIRECTORY).exists(),
            "ensure_vault_directories must not create plugins inside symlinked target"
        );
        assert!(
            matches!(
                ensure_vault_directories(&vault_with_symlink_plugins),
                Err(CoreError::Io(ref error)) if error.kind() == ErrorKind::InvalidInput
            ),
            "ensure_vault_directories must reject symlinked .stratomicon/plugins"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn discover_files_scoped_rejects_intermediate_symlink_and_avoids_oracle() {
        use std::os::unix::fs::symlink;
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let workspace = std::env::temp_dir().join(format!(
            "stratomicon-discover-scoped-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let vault_dir = workspace.join("vault");
        let outside_dir = workspace.join("outside");
        fs::create_dir_all(&vault_dir).expect("create vault dir");
        fs::create_dir_all(outside_dir.join("present_dir")).expect("create outside subdir");

        let store =
            FileStore::open(vault_dir.to_str().expect("utf8 path"), &[]).expect("open file store");
        fs::write(
            vault_dir
                .join(INTERNAL_METADATA_DIRECTORY)
                .join(EXTERNAL_PLUGINS_SUBDIRECTORY)
                .join("secret.txt"),
            "hidden",
        )
        .expect("write internal secret");
        symlink(
            vault_dir.join(INTERNAL_METADATA_DIRECTORY),
            vault_dir.join("alias"),
        )
        .expect("symlink internal dir");
        symlink(&outside_dir, vault_dir.join("escape_dir")).expect("symlink outside dir");

        let empty_metadata = HashMap::new();
        assert!(matches!(
            store.discover_files_scoped(Some("alias/plugins"), true, &empty_metadata),
            Err(CoreError::InvalidRelativeFolderPath)
        ));
        assert!(matches!(
            store.discover_files_scoped(Some("escape_dir/missing_dir"), true, &empty_metadata),
            Err(CoreError::InvalidRelativeFolderPath)
        ));
        assert!(matches!(
            store.discover_files_scoped(Some("escape_dir/present_dir"), true, &empty_metadata),
            Err(CoreError::InvalidRelativeFolderPath)
        ));

        let _ = fs::remove_dir_all(&workspace);
    }

    #[cfg(unix)]
    #[test]
    fn seed_vault_from_core_plugins_rejects_symlinked_seed_subdirectory() {
        use std::os::unix::fs::symlink;
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let workspace = std::env::temp_dir().join(format!(
            "stratomicon-seed-symlink-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let vault_dir = workspace.join("vault");
        let outside_dir = workspace.join("outside");
        fs::create_dir_all(&vault_dir).expect("create vault dir");
        fs::create_dir_all(&outside_dir).expect("create outside dir");
        let victim = outside_dir.join("Core architecture.nom");
        fs::write(&victim, "original outside content").expect("write victim");
        symlink(&outside_dir, vault_dir.join("projects")).expect("symlink projects dir");

        let seed = ActiveCoreVaultSeed {
            plugin_id: "app-docs".to_owned(),
            raw_nom: "NOM 1.0.0\n\ndocument 4sEeD00001 2026-12-06T12:00:00Z {\n}\n".to_owned(),
            source: "seeds/core-architecture.nom".to_owned(),
            target: "projects/Core architecture.nom".to_owned(),
        };
        let result = FileStore::open(vault_dir.to_str().expect("utf8 path"), &[seed]);
        assert!(
            matches!(result, Err(CoreError::InvalidRelativeVaultPath)),
            "seeding through symlinked subdirectory must fail with InvalidRelativeVaultPath"
        );
        assert_eq!(
            fs::read_to_string(&victim).expect("read untouched victim"),
            "original outside content"
        );

        let root_link_vault = workspace.join("vault-root-link");
        fs::create_dir_all(&root_link_vault).expect("create root link vault");
        symlink(&victim, root_link_vault.join("Welcome.nom")).expect("symlink root seed file");
        let root_seed = ActiveCoreVaultSeed {
            plugin_id: "app-docs".to_owned(),
            raw_nom: "NOM 1.0.0\n\ndocument 4sEeD00002 2026-12-06T12:00:00Z {\n}\n".to_owned(),
            source: "seeds/welcome.nom".to_owned(),
            target: "Welcome.nom".to_owned(),
        };
        let root_result =
            FileStore::open(root_link_vault.to_str().expect("utf8 path"), &[root_seed]);
        assert!(
            matches!(root_result, Err(CoreError::InvalidRelativeVaultPath)),
            "seeding onto root symlink target must fail with InvalidRelativeVaultPath"
        );
        assert_eq!(
            fs::read_to_string(&victim).expect("read untouched victim after root link"),
            "original outside content"
        );

        let _ = fs::remove_dir_all(&workspace);
    }

    #[cfg(unix)]
    #[test]
    fn discover_vault_folders_skips_posix_backslashes_and_outer_whitespace() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let vault_dir = std::env::temp_dir().join(format!(
            "stratomicon-folder-discovery-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(vault_dir.join("valid")).expect("create valid dir");
        fs::create_dir_all(vault_dir.join(" spaced ")).expect("create spaced dir");
        fs::create_dir_all(vault_dir.join("a\\b")).expect("create backslash dir");

        let canonical_root = fs::canonicalize(&vault_dir).expect("canonicalize vault dir");
        let empty_exclusions = PathExclusionSet::empty();
        let discovered = discover_vault_folders(&canonical_root, &vault_dir, &empty_exclusions)
            .expect("discover folders");
        assert_eq!(discovered, vec!["valid".to_owned()]);

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[cfg(unix)]
    #[test]
    fn folder_and_nom_presence_walkers_reject_symlink_swapped_directories() {
        use std::os::unix::fs::symlink;
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let workspace = std::env::temp_dir().join(format!(
            "stratomicon-filestore-swap-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let vault_root = workspace.join("vault");
        let outside_dir = workspace.join("outside");
        fs::create_dir_all(&vault_root).expect("create vault root");
        fs::create_dir_all(outside_dir.join("secret_sub")).expect("create outside subdir");
        fs::write(outside_dir.join("secret.nom"), "NOM 1.0.0\n").expect("write outside nom");
        let swapped = vault_root.join("swapped");
        symlink(&outside_dir, &swapped).expect("symlink outside dir");

        let canonical_root = fs::canonicalize(&vault_root).expect("canonicalize vault root");
        let mut nom_pending = Vec::new();
        let mut visited_folders: usize = 0;
        assert!(
            !scan_dir_for_any_nom(
                &canonical_root,
                &vault_root,
                &swapped,
                MAX_VAULT_FOLDERS,
                &mut visited_folders,
                &mut nom_pending,
            )
            .expect("scan swapped nom dir"),
            "scan_dir_for_any_nom must reject symlink-swapped subdirectory"
        );
        assert!(
            nom_pending.is_empty(),
            "symlink-swapped nom dir must not queue pending dirs: {nom_pending:?}"
        );

        let empty_exclusions = PathExclusionSet::empty();
        let mut folder_pending = Vec::new();
        let mut folders = Vec::new();
        scan_dir_for_folders(
            &canonical_root,
            &vault_root,
            &empty_exclusions,
            &swapped,
            &mut folder_pending,
            &mut folders,
        )
        .expect("scan swapped folder dir");
        assert!(
            folders.is_empty(),
            "scan_dir_for_folders must not disclose symlink-swapped subdirs: {folders:?}"
        );
        assert!(
            folder_pending.is_empty(),
            "symlink-swapped folder dir must not queue pending dirs: {folder_pending:?}"
        );

        let best_effort_folders =
            discover_vault_folders_best_effort(&canonical_root, &vault_root, &empty_exclusions);
        assert!(
            best_effort_folders.is_empty(),
            "discover_vault_folders_best_effort must not disclose symlinked subdirs: {best_effort_folders:?}"
        );

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn folder_and_nom_walkers_skip_vanished_subdirectories() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let vault_root = std::env::temp_dir().join(format!(
            "stratomicon-filestore-vanished-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&vault_root).expect("create vault root");
        let vanished_subdir = vault_root.join("deleted_concurrently");

        let canonical_root = fs::canonicalize(&vault_root).expect("canonicalize vault root");
        let empty_exclusions = PathExclusionSet::empty();
        let mut pending = Vec::new();
        let mut folders = Vec::new();
        let folder_result = scan_dir_for_folders(
            &canonical_root,
            &vault_root,
            &empty_exclusions,
            &vanished_subdir,
            &mut pending,
            &mut folders,
        );
        assert!(
            folder_result.is_ok(),
            "scan_dir_for_folders must skip vanished subdir, got {folder_result:?}"
        );

        let mut visited_folders: usize = 0;
        let nom_result = scan_dir_for_any_nom(
            &canonical_root,
            &vault_root,
            &vanished_subdir,
            MAX_VAULT_FOLDERS,
            &mut visited_folders,
            &mut pending,
        );
        assert!(
            matches!(nom_result, Ok(false)),
            "scan_dir_for_any_nom must skip vanished subdir, got {nom_result:?}"
        );

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn directory_has_nom_files_skips_paths_beyond_max_relative_bytes_and_preserves_seeding() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let vault_root = std::env::temp_dir().join(format!(
            "stratomicon-deep-nom-seed-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let mut deep_path = vault_root.clone();
        // 55 segments of 20 ASCII chars = 1154 bytes (> MAX_RELATIVE_PATH_BYTES = 1024).
        for index in 0..55_usize {
            deep_path.push(format!("folder_{index:013}"));
        }
        fs::create_dir_all(&deep_path).expect("create deep unindexable folder");
        fs::write(deep_path.join("unreachable.nom"), "NOM 1.0.0\n").expect("write deep nom");

        let seed = ActiveCoreVaultSeed {
            plugin_id: "app-docs".to_owned(),
            raw_nom: "NOM 1.0.0\n\ndocument 4sEeD00001 2026-12-06T12:00:00Z {\n}\n".to_owned(),
            source: "seeds/welcome.nom".to_owned(),
            target: "Welcome.nom".to_owned(),
        };
        let store = FileStore::open(vault_root.to_str().expect("utf8 path"), &[seed])
            .expect("open file store");
        let files = store
            .discover_files(&HashMap::new())
            .expect("discover files");
        assert!(
            vault_root.join("Welcome.nom").exists(),
            "unindexable deep .nom beyond MAX_RELATIVE_PATH_BYTES must not suppress vault seeding"
        );
        assert_eq!(files.len(), 1);

        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn directory_has_nom_files_bounded_enforces_exact_folder_limit_and_nom_path_limit() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        static TEST_DIR_SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_DIR_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let vault_root = std::env::temp_dir().join(format!(
            "stratomicon-nom-folder-limit-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(vault_root.join("one")).expect("create one");
        fs::create_dir_all(vault_root.join("two")).expect("create two");
        let canonical_root = fs::canonicalize(&vault_root).expect("canonicalize vault root");

        assert!(
            !directory_has_nom_files_bounded(&canonical_root, &vault_root, 2)
                .expect("exact N=2 folders without .nom must return Ok(false)")
        );

        fs::create_dir_all(vault_root.join("three")).expect("create three");
        let overflow = directory_has_nom_files_bounded(&canonical_root, &vault_root, 2);
        assert!(
            matches!(
                overflow,
                Err(CoreError::VaultFileLimitExceeded { max_files: 2 })
            ),
            "N+1 folders must trigger VaultFileLimitExceeded, got {overflow:?}"
        );

        // Folder just under 1024 bytes containing a .nom file whose full relative path exceeds 1024 bytes.
        let boundary_vault = std::env::temp_dir().join(format!(
            "stratomicon-nom-boundary-limit-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let mut boundary_dir = boundary_vault.clone();
        // 50 segments of 19 chars + 49 slashes = 999 bytes (valid RelativeFolderPath <= 1024).
        for index in 0..50_usize {
            boundary_dir.push(format!("segment_{index:011}"));
        }
        fs::create_dir_all(&boundary_dir).expect("create 999-byte boundary dir");
        // 999 + 1 ('/') + 26 = 1026 bytes (> MAX_RELATIVE_PATH_BYTES = 1024).
        fs::write(
            boundary_dir.join("exceeds_path_limit_123.nom"),
            "NOM 1.0.0\n",
        )
        .expect("write 1026-byte nom file");
        let canonical_boundary =
            fs::canonicalize(&boundary_vault).expect("canonicalize boundary vault");
        assert!(
            !directory_has_nom_files(&canonical_boundary, &boundary_vault)
                .expect("scan boundary vault"),
            ".nom file exceeding MAX_RELATIVE_PATH_BYTES inside a valid folder must be ignored"
        );

        let _ = fs::remove_dir_all(&boundary_vault);
        let _ = fs::remove_dir_all(&vault_root);
    }

    #[test]
    fn discover_files_and_folders_matches_separate_walks_across_parallel_subtrees_and_exclusions() {
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::time::{SystemTime, UNIX_EPOCH};

        static PARITY_SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = PARITY_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let workspace = std::env::temp_dir().join(format!(
            "stratomicon-single-pass-parity-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        let vault_root = workspace.join("vault");

        for subdir in [
            "alpha/nested",
            "beta",
            "gamma/deep/leaf",
            "ignored_dir/sub",
            "media",
        ] {
            fs::create_dir_all(vault_root.join(subdir)).expect("create vault subdir");
        }
        fs::write(vault_root.join("Root.nom"), "NOM 1.0.0\n").expect("write root nom");
        fs::write(vault_root.join("alpha").join("One.nom"), "NOM 1.0.0\n").expect("write One.nom");
        fs::write(
            vault_root.join("alpha").join("nested").join("note.txt"),
            "text",
        )
        .expect("write note.txt");
        fs::write(vault_root.join("beta").join("Two.nom"), "NOM 1.0.0\n").expect("write Two.nom");
        fs::write(
            vault_root
                .join("gamma")
                .join("deep")
                .join("leaf")
                .join("doc.md"),
            "# md",
        )
        .expect("write doc.md");
        fs::write(
            vault_root.join("ignored_dir").join("sub").join("skip.nom"),
            "NOM 1.0.0\n",
        )
        .expect("write excluded nom");
        fs::write(vault_root.join("media").join("photo.jpg"), b"jpeg").expect("write photo.jpg");
        fs::write(
            vault_root.join("media").join("photo.jpg.xmp"),
            b"<x:xmpmeta/>",
        )
        .expect("write photo.jpg.xmp");

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let outside_dir = workspace.join("outside");
            fs::create_dir_all(&outside_dir).expect("create outside dir");
            fs::write(outside_dir.join("secret.txt"), "outside").expect("write outside secret");
            symlink(&outside_dir, vault_root.join("linked_dir")).expect("symlink outside dir");
            symlink(
                outside_dir.join("secret.txt"),
                vault_root.join("beta").join("linked_file.txt"),
            )
            .expect("symlink outside file");
        }

        let exclusions = Arc::new(PathExclusionSet::new(&["ignored_dir".to_owned()]));
        let store = FileStore::open_with_exclusions(
            vault_root.to_str().expect("utf8 path"),
            &[],
            exclusions,
        )
        .expect("open file store");

        let mut entity_meta: HashMap<&str, (&str, &str)> = HashMap::new();
        entity_meta.insert("Root.nom", ("4rOoT00001", "document"));
        entity_meta.insert("alpha/One.nom", ("5oNe000002", "document"));
        entity_meta.insert("beta/Two.nom", ("6tWo000003", "record"));

        let (combined_files, combined_folders) = store
            .discover_files_and_folders(&entity_meta)
            .expect("single-pass discover_files_and_folders");
        let separate_files = store.discover_files(&entity_meta).expect("discover_files");
        let separate_folders = store.discover_folders().expect("discover_folders");

        assert_eq!(
            combined_files, separate_files,
            "single-pass files must match discover_files identically"
        );
        assert_eq!(
            combined_folders, separate_folders,
            "single-pass folders must match discover_folders identically"
        );
        assert!(
            !combined_folders
                .iter()
                .any(|folder| folder.starts_with("ignored_dir")),
            "excluded folder subtree must be omitted: {combined_folders:?}"
        );
        assert!(
            !combined_files
                .iter()
                .any(|entry| entry.relative_path.contains("linked_")
                    || entry.relative_path.contains("ignored_dir")),
            "symlinks and excluded files must be omitted: {combined_files:?}"
        );
        let sidecar = combined_files
            .iter()
            .find(|entry| entry.relative_path == "media/photo.jpg.xmp")
            .expect("paired xmp sidecar present");
        assert!(sidecar.is_sidecar, "paired .xmp sidecar must be flagged");

        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn write_streamed_file_atomically_new_fast_fails_oversized_without_temp_files() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let workspace = std::env::temp_dir().join(format!(
            "stratomicon-stream-import-fast-fail-{}-{nanos}",
            std::process::id()
        ));
        let vault_root = workspace.join("vault");
        fs::create_dir_all(&vault_root).expect("create vault root");
        let store =
            FileStore::open(vault_root.to_str().expect("utf8"), &[]).expect("open file store");

        let payload = vec![0x5Au8; 256];
        let source_path = workspace.join("source.bin");
        fs::write(&source_path, &payload).expect("write source file");

        let target_path = store.canonical_root().join("imported.bin");
        let mut source_file = File::open(&source_path).expect("open source file");
        let err = store
            .write_streamed_file_atomically_new(&target_path, &mut source_file, 128)
            .expect_err("oversized regular source must fast-fail");
        assert!(
            matches!(
                err,
                CoreError::BinaryFileTooLarge {
                    length: 256,
                    max_length: 128
                }
            ),
            "expected BinaryFileTooLarge(256, 128), got {err:?}"
        );
        assert!(!target_path.exists(), "target file must not be created");
        let leftover_temps = fs::read_dir(store.canonical_root())
            .expect("read vault dir")
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| name.starts_with(".stratomicon-import-"))
            })
            .count();
        assert_eq!(leftover_temps, 0, "fast-fail must leave zero temp files");

        let mut source_file = File::open(&source_path).expect("reopen source file");
        let (written_bytes, revision) = store
            .write_streamed_file_atomically_new(&target_path, &mut source_file, 1024)
            .expect("valid stream import succeeds");
        assert_eq!(written_bytes, 256);
        assert_eq!(revision, Revision::from_bytes(&payload));
        assert_eq!(fs::read(&target_path).expect("read target"), payload);

        let _ = fs::remove_dir_all(&workspace);
    }
}
