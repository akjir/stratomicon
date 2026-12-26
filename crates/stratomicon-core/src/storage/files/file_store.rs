// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Encapsulated physical vault filesystem store ([`FileStore`]).
//!
//! All vault content reads, metadata checks, directory discovery, atomic writes, renames, moves,
//! and deletions execute through [`FileStore`] so higher services never perform unchecked
//! `std::fs` mutations against vault files.

use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{parse_nom_base_str, serialize_nom_base};
use stratomicon_library::{
    is_forbidden_control_or_bidi, is_valid_folder_name, rewrite_relative_path_prefix,
};
use stratomicon_plugin::ActiveCoreVaultSeed;

use crate::error::CoreError;
use crate::fs_util::{
    hash_regular_file_revision, read_regular_file_bounded_utf8, rename_with_retry,
    verify_expected_file_revision, write_bytes_atomically_new, write_utf8_atomically,
    write_utf8_atomically_checked, FileStatSignature,
};
use crate::nom::CreateEntityRequest;
use crate::revision::Revision;
use crate::runtime::{
    strip_nom_extension, RelativeFolderPath, RelativeNomPath, RelativeVaultPath, VaultPath,
    EXTERNAL_PLUGINS_SUBDIRECTORY, INTERNAL_METADATA_DIRECTORY, NOM_EXTENSION,
};

use super::folders::{
    delete_contained_vault_folder, prepare_contained_folder_move, prepare_contained_folder_rename,
    rename_directory_on_disk, verify_delete_folder_preconditions,
    verify_folder_move_preconditions_without_mkdir,
};
use super::ops::{
    build_vault_file_entry, discover_vault_files, discover_vault_files_and_folders,
    discover_vault_files_scoped, ensure_contained_target_parent,
    ensure_safe_create_target_with_root, ensure_safe_move_target_with_root, read_bounded_bytes,
    read_bounded_raw_text, read_classification_sample, resolve_contained_vault_file_with_root,
    verify_contained_target_parent_readonly, verify_move_target_without_mkdir,
};
use super::types::{ResolvedFolderRename, VaultFileEntry};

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
    root_directory: PathBuf,
    vault_path: VaultPath,
}

impl FileStore {
    /// Opens and canonicalizes a vault root directory, ensuring `.stratomicon/` and
    /// `.stratomicon/plugins/` exist and optionally seeding starter `.nom` files when empty.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `raw_vault_path` is invalid, directory setup fails, or seeding fails.
    pub(crate) fn open(
        raw_vault_path: &str,
        core_seeds: &[ActiveCoreVaultSeed],
    ) -> Result<Self, CoreError> {
        let vault_path = VaultPath::parse(raw_vault_path)?;
        let root_directory = PathBuf::from(vault_path.as_str());
        ensure_vault_directories(&root_directory)?;
        let canonical_root = fs::canonicalize(&root_directory)?;

        if !core_seeds.is_empty() && !directory_has_nom_files(&root_directory)? {
            seed_vault_from_core_plugins(&root_directory, core_seeds)?;
        }

        Ok(Self {
            canonical_root,
            root_directory,
            vault_path,
        })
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

    /// Discovers all non-hidden regular files in the vault, associating indexed `.nom` metadata.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning or bounds validation fails.
    pub(crate) fn discover_files(
        &self,
        entity_meta_by_path: &HashMap<&str, (&str, &str)>,
    ) -> Result<Vec<VaultFileEntry>, CoreError> {
        discover_vault_files(&self.root_directory, entity_meta_by_path)
    }

    /// Discovers non-hidden regular files under an optional validated `folder_prefix` (or vault root),
    /// scanning only direct children when `recursive` is false.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `folder_prefix` is invalid, symlinked, escapes containment, or I/O fails.
    pub(crate) fn discover_files_scoped(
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
                &self.root_directory,
                &self.root_directory,
                recursive,
                entity_meta_by_path,
            );
        };
        let validated = RelativeFolderPath::parse(raw_prefix)?;
        let candidate = self.root_directory.join(validated.as_str());
        let metadata = match fs::symlink_metadata(&candidate) {
            Ok(meta) => meta,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(CoreError::Io(error)),
        };
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(CoreError::InvalidRelativeFolderPath);
        }
        let canonical_dir = fs::canonicalize(&candidate)?;
        if !canonical_dir.starts_with(&self.canonical_root) || !canonical_dir.is_dir() {
            return Err(CoreError::InvalidRelativeFolderPath);
        }
        discover_vault_files_scoped(
            &self.root_directory,
            &candidate,
            recursive,
            entity_meta_by_path,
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
        discover_vault_files_and_folders(
            &self.root_directory,
            entity_meta_by_path,
            MAX_VAULT_FOLDERS,
        )
    }

    /// Discovers all non-hidden relative folder paths currently present inside the vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory traversal or folder bounds fail.
    pub(crate) fn discover_folders(&self) -> Result<Vec<String>, CoreError> {
        discover_vault_folders(&self.root_directory)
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
        prepare_contained_folder_rename(
            &self.canonical_root,
            &self.root_directory,
            source_folder,
            target_folder,
        )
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

    /// Reads a bounded UTF-8 raw text file from an already-validated regular vault path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on bound, UTF-8, or I/O failure.
    pub(crate) fn read_bounded_raw_text(absolute_path: &Path) -> Result<String, CoreError> {
        read_bounded_raw_text(absolute_path)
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

    /// Resolves and canonicalizes an existing regular non-symlink file strictly inside the vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::FileNotFound`] when missing or [`CoreError::InvalidRelativeVaultPath`]
    /// when symlinked or escaping containment.
    pub(crate) fn resolve_contained_file(
        &self,
        relative_path: &RelativeVaultPath,
    ) -> Result<PathBuf, CoreError> {
        resolve_contained_vault_file_with_root(
            &self.canonical_root,
            &self.root_directory,
            relative_path,
        )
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

    /// Computes the canonical `sha256:<64-lowercase-hex>` [`Revision`] for an existing regular file
    /// at `absolute_path`, returning `Ok(None)` when the path does not exist.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Io`] when `absolute_path` is symlinked, non-regular, or unreadable.
    pub(crate) fn hash_regular_file_at(
        absolute_path: &Path,
    ) -> Result<Option<Revision>, CoreError> {
        hash_regular_file_revision(absolute_path)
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
    /// Returns [`CoreError::InvalidRelativeVaultPath`] or [`CoreError::Io`] on ancestor escape or I/O failure.
    pub(crate) fn verify_create_target_parent_and_exists(
        &self,
        target_relative: &str,
    ) -> Result<bool, CoreError> {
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
    /// Returns [`CoreError::FolderNotFound`], [`CoreError::FolderNotEmpty`], or
    /// [`CoreError::InvalidRelativeFolderPath`].
    pub(crate) fn verify_delete_folder_preconditions(
        &self,
        folder_path: &RelativeFolderPath,
        recursive: bool,
    ) -> Result<(), CoreError> {
        verify_delete_folder_preconditions(
            &self.canonical_root,
            &self.root_directory,
            folder_path,
            recursive,
        )
    }

    /// Verifies folder move preconditions without creating missing parent directories on disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on self-move, missing source, collision, or containment escape.
    pub(crate) fn verify_folder_move_preconditions(
        &self,
        source_folder: &RelativeFolderPath,
        target_folder: &RelativeFolderPath,
    ) -> Result<(), CoreError> {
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
    /// Returns [`CoreError::TargetPathExists`] or [`CoreError::InvalidRelativeVaultPath`].
    pub(crate) fn verify_move_target_preconditions(
        &self,
        source_canonical: &Path,
        source_relative: &str,
        target_relative: &str,
    ) -> Result<(), CoreError> {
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
    /// Returns [`CoreError`] when ancestors escape containment, the folder already exists, or creation fails.
    pub(crate) fn create_folder(&self, folder_path: &RelativeFolderPath) -> Result<(), CoreError> {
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
        if !canonical_created.starts_with(&self.canonical_root) || !canonical_created.is_dir() {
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
    /// Returns [`CoreError::TargetPathExists`] or [`CoreError::InvalidRelativeVaultPath`].
    pub(crate) fn prepare_create_target_for_write(
        &self,
        target_relative: &str,
    ) -> Result<PathBuf, CoreError> {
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
    /// Returns [`CoreError`] on containment, collision, or I/O failure.
    pub(crate) fn prepare_folder_move_for_write(
        &self,
        source_folder: &RelativeFolderPath,
        target_folder: &RelativeFolderPath,
    ) -> Result<ResolvedFolderRename, CoreError> {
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
    /// Returns [`CoreError::TargetPathExists`] or [`CoreError::InvalidRelativeVaultPath`].
    pub(crate) fn prepare_move_target_for_write(
        &self,
        source_canonical: &Path,
        source_relative: &str,
        target_relative: &str,
    ) -> Result<PathBuf, CoreError> {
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
        self.ensure_within_vault_root(absolute_path)?;
        if let Some(expected_revision) = expected {
            verify_expected_file_revision(absolute_path, target_relative, expected_revision)?;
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
        self.ensure_within_vault_root(source_absolute)?;
        self.ensure_within_vault_root(target_absolute)?;
        if let Some(expected_revision) = expected {
            verify_expected_file_revision(source_absolute, source_relative, expected_revision)?;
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
        self.ensure_within_vault_root(&resolved.source_absolute)?;
        self.ensure_within_vault_root(&resolved.target_absolute)?;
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
        self.ensure_within_vault_root(target_absolute)?;
        crate::fs_util::write_bytes_atomically_checked(
            target_absolute,
            "stratomicon-restore-tmp",
            ".tmp",
            bytes,
            false,
            CoreError::InvalidRelativeVaultPath,
            |path| verify_expected_file_revision(path, target_relative, expected),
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
        self.ensure_within_vault_root(target_absolute)?;
        write_bytes_atomically_new(
            target_absolute,
            "stratomicon-copy",
            ".tmp",
            bytes,
            false,
            CoreError::InvalidRelativeVaultPath,
        )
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
        self.ensure_within_vault_root(target_absolute)?;
        write_utf8_atomically_checked(
            target_absolute,
            "stratomicon-nom-tmp",
            ".nom",
            content,
            false,
            CoreError::InvalidRelativeNomPath,
            |path| verify_expected_file_revision(path, target_relative, expected),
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
        self.ensure_within_vault_root(target_absolute)?;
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
        self.ensure_within_vault_root(target_absolute)?;
        write_utf8_atomically_checked(
            target_absolute,
            "stratomicon-raw-tmp",
            "",
            content,
            false,
            CoreError::InvalidRelativeVaultPath,
            |path| verify_expected_file_revision(path, target_relative, expected),
        )?;
        Ok(FileStatSignature::from_path(target_absolute))
    }

    /// Defense-in-depth prefix check guaranteeing every physical write targets this open vault.
    fn ensure_within_vault_root(&self, path: &Path) -> Result<(), CoreError> {
        if path.starts_with(&self.canonical_root) || path.starts_with(&self.root_directory) {
            return Ok(());
        }
        Err(CoreError::InvalidRelativeVaultPath)
    }
}

/// Ensures the vault root, `.stratomicon/`, and `.stratomicon/plugins/` directories exist.
///
/// # Errors
///
/// Returns [`CoreError::Io`] if directory creation fails.
pub(crate) fn ensure_vault_directories(vault_root: &Path) -> Result<(), CoreError> {
    fs::create_dir_all(vault_root)?;
    let internal_dir = vault_root.join(INTERNAL_METADATA_DIRECTORY);
    fs::create_dir_all(&internal_dir)?;
    fs::create_dir_all(internal_dir.join(EXTERNAL_PLUGINS_SUBDIRECTORY))?;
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

/// Checks whether `vault_root` already contains at least one non-hidden `.nom` file.
fn directory_has_nom_files(vault_root: &Path) -> Result<bool, CoreError> {
    let mut pending = vec![vault_root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        if scan_dir_for_any_nom(&directory, &mut pending)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Discovers all non-hidden directories inside `vault_root` sorted lexicographically.
fn discover_vault_folders(vault_root: &Path) -> Result<Vec<String>, CoreError> {
    let mut pending = vec![vault_root.to_path_buf()];
    let mut discovered = Vec::new();
    while let Some(directory) = pending.pop() {
        scan_dir_for_folders(vault_root, &directory, &mut pending, &mut discovered)?;
    }
    discovered.sort_unstable();
    Ok(discovered)
}

/// Maps parent-directory containment errors from `ops` into folder-specific errors.
fn map_folder_parent_error(error: CoreError) -> CoreError {
    match error {
        CoreError::InvalidRelativeVaultPath => CoreError::InvalidRelativeFolderPath,
        other => other,
    }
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
    if discovered.len() >= MAX_VAULT_FOLDERS {
        return Err(CoreError::VaultFileLimitExceeded {
            max_files: MAX_VAULT_FOLDERS,
        });
    }
    discovered.push(validated.as_str().to_owned());
    pending.push(entry_path);
    Ok(())
}

/// Scans one directory for any non-hidden `.nom` file, queueing subdirectories.
fn scan_dir_for_any_nom(directory: &Path, pending: &mut Vec<PathBuf>) -> Result<bool, CoreError> {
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
        if file_type.is_dir() {
            pending.push(entry.path());
        } else if file_type.is_file() && strip_nom_extension(name_str).is_some() {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Scans one directory for non-hidden child folders, enforcing [`MAX_VAULT_FOLDERS`].
fn scan_dir_for_folders(
    vault_root: &Path,
    directory: &Path,
    pending: &mut Vec<PathBuf>,
    discovered: &mut Vec<String>,
) -> Result<(), CoreError> {
    for entry_result in fs::read_dir(directory)? {
        let entry = entry_result?;
        let file_type = entry.file_type()?;
        if file_type.is_symlink() || !file_type.is_dir() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name_str) = file_name.to_str() else {
            continue;
        };
        if name_str.starts_with('.') {
            continue;
        }
        record_discovered_folder(vault_root, entry.path(), pending, discovered)?;
    }
    Ok(())
}

/// Validates and writes active Core plugin starter `.nom` seeds into an empty `vault_root`.
fn seed_vault_from_core_plugins(
    vault_root: &Path,
    seeds: &[ActiveCoreVaultSeed],
) -> Result<(), CoreError> {
    for seed in seeds {
        let validated_target = RelativeNomPath::parse(&seed.target)?;
        let parsed = parse_nom_base_str(&seed.raw_nom)?;
        let canonical = serialize_nom_base(&parsed)?;
        let target_path = vault_root.join(validated_target.as_str());
        if let Some(parent_directory) = target_path.parent() {
            fs::create_dir_all(parent_directory)?;
        }
        write_nom_file_atomically(&target_path, &canonical)?;
    }
    Ok(())
}

/// Atomically writes UTF-8 `.nom` content via sibling temporary file rename.
fn write_nom_file_atomically(target_path: &Path, content: &str) -> Result<(), CoreError> {
    write_utf8_atomically(
        target_path,
        "stratomicon-nom-tmp",
        ".nom",
        content,
        true,
        CoreError::InvalidRelativeNomPath,
    )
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
}
