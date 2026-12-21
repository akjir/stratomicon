// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault folder lifecycle, directory/file listing, atomic index rebuilds, and snapshots on [`VaultService`].

use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use stratomicon_library::{compose_renamed_folder_relative_path, is_valid_folder_name};
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::nom::IndexStats;
use crate::runtime::{RelativeFolderPath, INTERNAL_METADATA_DIRECTORY};
use crate::storage::files::{
    delete_contained_vault_folder, discover_vault_files, discover_vault_files_and_folders,
    ensure_contained_target_parent, prepare_contained_folder_move, prepare_contained_folder_rename,
    rename_directory_on_disk, DeletedFolder, RenamedFolder, ResolvedFolderRename, VaultFileEntry,
};
use crate::storage::index::VaultIndex;

use super::helpers::{
    discover_vault_folders, remove_file_if_exists, remove_sqlite_sidecar_files,
    validate_descendant_folder_paths, VaultSnapshot, MAX_VAULT_FOLDERS,
};
use super::service::VaultService;

/// Monotonic sequence counter disambiguating staging `SQLite` rebuild filenames within a process.
static REBUILD_STAGING_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// Off-lock staging rebuild plan capturing vault paths, active rulesets, and consistency tokens.
pub struct PreparedIndexRebuild {
    content_revision: u64,
    database_path: PathBuf,
    root_directory: PathBuf,
    rulesets: Arc<CompiledRegistry>,
    staging_path: PathBuf,
    vault_epoch: u64,
}

impl PreparedIndexRebuild {
    /// Captures an immutable off-lock staging rebuild plan for an open vault.
    pub(crate) fn new(
        vault_epoch: u64,
        content_revision: u64,
        root_directory: PathBuf,
        database_path: PathBuf,
        rulesets: Arc<CompiledRegistry>,
    ) -> Self {
        let sequence = REBUILD_STAGING_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let staging_path = root_directory
            .join(INTERNAL_METADATA_DIRECTORY)
            .join(format!(
                "rebuild-staging-{}-{sequence}.sqlite3",
                process::id()
            ));
        Self {
            content_revision,
            database_path,
            root_directory,
            rulesets,
            staging_path,
            vault_epoch,
        }
    }

    /// Executes the full parallel `.nom` scan and `SQLite` staging build completely off-lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when scanning, parsing, building, or finalizing the staging database fails,
    /// removing any temporary staging files before returning.
    pub fn build_staging(self) -> Result<BuiltIndexRebuild, CoreError> {
        cleanup_sqlite_files(&self.staging_path);
        let mut staging_index = VaultIndex::open(self.staging_path.clone())?;
        let stats = match staging_index
            .rebuild_from_vault_directory(&self.root_directory, self.rulesets.as_ref())
        {
            Ok(stats) => stats,
            Err(error) => {
                drop(staging_index);
                cleanup_sqlite_files(&self.staging_path);
                return Err(error);
            }
        };
        if let Err(error) = staging_index.finalize_for_rename() {
            cleanup_sqlite_files(&self.staging_path);
            return Err(error);
        }
        Ok(BuiltIndexRebuild {
            committed: false,
            content_revision: self.content_revision,
            database_path: self.database_path,
            staging_path: self.staging_path,
            stats,
            vault_epoch: self.vault_epoch,
        })
    }

    /// Returns the vault lifecycle epoch captured when this rebuild plan was prepared.
    #[must_use]
    pub const fn vault_epoch(&self) -> u64 {
        self.vault_epoch
    }
}

/// Completed off-lock staging `SQLite` database ready for atomic commit onto [`crate::CoreApi`].
///
/// Dropping this handle without committing automatically deletes temporary staging files on disk.
pub struct BuiltIndexRebuild {
    committed: bool,
    content_revision: u64,
    database_path: PathBuf,
    staging_path: PathBuf,
    stats: IndexStats,
    vault_epoch: u64,
}

impl BuiltIndexRebuild {
    /// Returns the vault content revision captured when this rebuild started.
    #[must_use]
    pub(crate) const fn content_revision(&self) -> u64 {
        self.content_revision
    }

    /// Returns the target live `SQLite` index path.
    #[must_use]
    pub(crate) fn database_path(&self) -> &Path {
        self.database_path.as_path()
    }

    /// Marks the staging file as atomically moved into place so `Drop` skips cleanup.
    pub(crate) const fn mark_committed(&mut self) {
        self.committed = true;
    }

    /// Returns the temporary staging `SQLite` path on disk.
    #[must_use]
    pub(crate) fn staging_path(&self) -> &Path {
        self.staging_path.as_path()
    }

    /// Returns aggregate entity, block, and link counts produced by the staging build.
    #[must_use]
    pub const fn stats(&self) -> &IndexStats {
        &self.stats
    }

    /// Returns the vault lifecycle epoch captured when this rebuild started.
    #[must_use]
    pub const fn vault_epoch(&self) -> u64 {
        self.vault_epoch
    }
}

impl Drop for BuiltIndexRebuild {
    fn drop(&mut self) {
        if !self.committed {
            cleanup_sqlite_files(&self.staging_path);
        }
    }
}

impl VaultService {
    /// Creates a new directory inside the open vault after rejecting symlinked ancestors and
    /// returns the refreshed folder list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the folder path is unsafe, symlinked, already exists, or creation fails.
    pub fn create_folder(&mut self, raw_relative_path: &str) -> Result<Vec<String>, CoreError> {
        let folder_path = RelativeFolderPath::parse(raw_relative_path)?;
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
        self.list_folders()
    }

    /// Deletes a contained vault folder (requiring empty when `!recursive`) and removes any indexed
    /// descendant `.nom` entities from `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the folder is invalid, missing, non-empty (if `!recursive`), or fails I/O.
    pub fn delete_folder(
        &mut self,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolder, CoreError> {
        let folder = RelativeFolderPath::parse(relative_path)?;
        delete_contained_vault_folder(
            &self.canonical_root,
            &self.root_directory,
            &folder,
            recursive,
        )?;
        let deleted_entity_count = self.index.delete_entities_in_folder(folder.as_str())?;
        Ok(DeletedFolder {
            deleted_entity_count,
            folders: self.list_folders()?,
            relative_path: folder.as_str().to_owned(),
        })
    }

    /// Lists all non-hidden relative folder paths currently present in the vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory traversal or path validation fails.
    pub fn list_folders(&self) -> Result<Vec<String>, CoreError> {
        discover_vault_folders(&self.root_directory)
    }

    /// Lists all non-hidden regular files in the vault (including non-`.nom` files) with complete
    /// indexed `.nom` entity metadata for vaults of any size.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning or index lookup fails.
    pub fn list_vault_files(&self) -> Result<Vec<VaultFileEntry>, CoreError> {
        let metadata = self.index.list_entity_path_metadata()?;
        let mut entity_meta_by_path = HashMap::with_capacity(metadata.len());
        for entry in &metadata {
            entity_meta_by_path.insert(
                entry.relative_path.as_str(),
                (entry.id.as_str(), entry.directive.as_str()),
            );
        }
        discover_vault_files(&self.root_directory, &entity_meta_by_path)
    }

    /// Moves a vault folder to a new relative vault path, updating all indexed descendant `.nom` paths
    /// atomically while preserving stable entity identifiers and interlinks.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when either path is invalid, moving into self, source is missing, target
    /// collides, or disk/index updates fail.
    pub fn move_folder(
        &mut self,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolder, CoreError> {
        let source_folder = RelativeFolderPath::parse(old_relative_path)?;
        let target_folder = RelativeFolderPath::parse(new_relative_path)?;
        let resolved = prepare_contained_folder_move(
            &self.canonical_root,
            &self.root_directory,
            &source_folder,
            &target_folder,
        )?;
        self.commit_validated_folder_rename(&source_folder, &target_folder, &resolved)
    }

    /// Atomically replaces the live `SQLite` database with a finalized staging file and reopens it,
    /// preserving and restoring the previous checkpointed live database if swapping or reopening fails.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the target database path no longer matches or swapping fails.
    pub(crate) fn swap_built_staging_index(
        &mut self,
        database_path: &Path,
        staging_path: &Path,
    ) -> Result<(), CoreError> {
        if self.index.database_path() != database_path {
            return Err(CoreError::StaleVaultEpoch);
        }
        let placeholder = VaultIndex::open_in_memory()?;
        let previous_index = std::mem::replace(&mut self.index, placeholder);
        let _ = previous_index.finalize_for_rename();

        let sequence = REBUILD_STAGING_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let backup_path = database_path.with_file_name(format!(
            ".index-swap-backup-{}-{sequence}.sqlite3",
            process::id()
        ));
        let had_live_db = match fs::rename(database_path, &backup_path) {
            Ok(()) => true,
            Err(error) if error.kind() == ErrorKind::NotFound => false,
            Err(error) => {
                if let Ok(restored) = VaultIndex::open(database_path.to_path_buf()) {
                    self.index = restored;
                }
                return Err(CoreError::Io(error));
            }
        };

        if let Err(rename_error) = fs::rename(staging_path, database_path) {
            cleanup_sqlite_files(staging_path);
            self.restore_live_index_from_backup(database_path, &backup_path, had_live_db);
            return Err(CoreError::Io(rename_error));
        }

        let _ = remove_sqlite_sidecar_files(database_path);
        match VaultIndex::open(database_path.to_path_buf()) {
            Ok(opened) => {
                self.index = opened;
                cleanup_sqlite_files(&backup_path);
                Ok(())
            }
            Err(open_error) => {
                cleanup_sqlite_files(database_path);
                self.restore_live_index_from_backup(database_path, &backup_path, had_live_db);
                Err(open_error)
            }
        }
    }

    /// Incrementally synchronizes any files modified since the last index sync and returns fresh stats.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when scanning or updating the `SQLite` index fails.
    pub(crate) fn sync_index_incremental(
        &mut self,
        registry: &CompiledRegistry,
    ) -> Result<IndexStats, CoreError> {
        self.index
            .sync_from_vault_directory(&self.root_directory, registry)?;
        self.index.get_stats()
    }

    /// Renames a folder in place inside the open vault, updating all indexed descendant `.nom` paths
    /// atomically while preserving every stable entity identifier and interlink.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the source path is invalid, symlinked, or missing, `new_name` is
    /// invalid, a folder or file with the target name already exists, or persistence fails.
    pub fn rename_folder(
        &mut self,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolder, CoreError> {
        let source_folder = RelativeFolderPath::parse(old_relative_path)?;
        let trimmed_name = new_name.trim();
        if !is_valid_folder_name(trimmed_name) {
            return Err(CoreError::InvalidFolderName);
        }
        let target_raw = compose_renamed_folder_relative_path(source_folder.as_str(), trimmed_name)
            .ok_or(CoreError::InvalidFolderName)?;
        let target_folder =
            RelativeFolderPath::parse(&target_raw).map_err(|_| CoreError::InvalidFolderName)?;
        let resolved = prepare_contained_folder_rename(
            &self.canonical_root,
            &self.root_directory,
            &source_folder,
            &target_folder,
        )?;
        self.commit_validated_folder_rename(&source_folder, &target_folder, &resolved)
    }

    /// Executes post-validation descendant path checks, disk rename, `SQLite` prefix update,
    /// and disk rollback on index failure shared by [`Self::move_folder`] and [`Self::rename_folder`].
    fn commit_validated_folder_rename(
        &mut self,
        source_folder: &RelativeFolderPath,
        target_folder: &RelativeFolderPath,
        resolved: &ResolvedFolderRename,
    ) -> Result<RenamedFolder, CoreError> {
        if source_folder == target_folder {
            return Ok(RenamedFolder {
                folders: self.list_folders()?,
                moved_entity_count: 0,
                new_relative_path: target_folder.as_str().to_owned(),
                old_relative_path: source_folder.as_str().to_owned(),
            });
        }

        let current_folders = self.list_folders()?;
        validate_descendant_folder_paths(
            &current_folders,
            source_folder.as_str(),
            target_folder.as_str(),
        )?;
        let planned_updates = self
            .index
            .plan_folder_prefix_rename(source_folder.as_str(), target_folder.as_str())?;

        rename_directory_on_disk(
            &resolved.source_absolute,
            &resolved.target_absolute,
            resolved.is_case_only_same_dir,
        )?;
        if let Err(index_error) = self.index.apply_folder_prefix_rename(&planned_updates) {
            let _ = rename_directory_on_disk(
                &resolved.target_absolute,
                &resolved.source_absolute,
                resolved.is_case_only_same_dir,
            );
            return Err(index_error);
        }

        Ok(RenamedFolder {
            folders: self.list_folders()?,
            moved_entity_count: planned_updates.len(),
            new_relative_path: target_folder.as_str().to_owned(),
            old_relative_path: source_folder.as_str().to_owned(),
        })
    }

    /// Restores the backed-up live `SQLite` database file and reopens `self.index` after a failed swap.
    fn restore_live_index_from_backup(
        &mut self,
        database_path: &Path,
        backup_path: &Path,
        had_live_db: bool,
    ) {
        if !had_live_db {
            return;
        }
        let _ = fs::rename(backup_path, database_path);
        if let Ok(restored) = VaultIndex::open(database_path.to_path_buf()) {
            self.index = restored;
        }
    }

    /// Returns a complete untruncated snapshot and index stats for the currently open vault using
    /// a single directory walk for files and folders.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if querying the index or scanning the vault fails.
    pub fn snapshot(&self) -> Result<VaultSnapshot, CoreError> {
        let entities = self.index.list_all_entities()?;
        let mut entity_meta_by_path = HashMap::with_capacity(entities.len());
        for summary in &entities {
            entity_meta_by_path.insert(
                summary.relative_path.as_str(),
                (summary.id.as_str(), summary.directive.as_str()),
            );
        }
        let (files, folders) = discover_vault_files_and_folders(
            &self.root_directory,
            &entity_meta_by_path,
            MAX_VAULT_FOLDERS,
        )?;
        let stats = self.index.get_stats()?;
        Ok(VaultSnapshot {
            entities,
            files,
            folders,
            stats,
            vault_path: self.vault_path.as_str().to_owned(),
        })
    }

    /// Re-indexes all vault `.nom` files in place when active plugin rulesets change (updating `FieldRef` links).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if scanning or updating the `SQLite` index fails.
    pub(crate) fn refresh_index_for_ruleset_change(
        &mut self,
        registry: &CompiledRegistry,
    ) -> Result<IndexStats, CoreError> {
        self.index
            .rebuild_from_vault_directory(&self.root_directory, registry)
    }
}

/// Best-effort removes a staging `SQLite` file and its optional `-wal`/`-shm` sidecars.
fn cleanup_sqlite_files(database_path: &Path) {
    let _ = remove_file_if_exists(database_path);
    let _ = remove_sqlite_sidecar_files(database_path);
}

/// Maps parent-directory containment errors from `ensure_contained_target_parent` into folder errors.
fn map_folder_parent_error(error: CoreError) -> CoreError {
    match error {
        CoreError::InvalidRelativeVaultPath => CoreError::InvalidRelativeFolderPath,
        other => other,
    }
}
