// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Vault folder lifecycle, directory/file listing, index rebuilds, and snapshots on [`VaultService`].

use std::fs;

use stratomicon_library::{compose_renamed_folder_relative_path, is_valid_folder_name};
use stratomicon_ruleset::CompiledRegistry;

use super::helpers::{
    discover_vault_folders, remove_file_if_exists, validate_descendant_folder_paths, VaultSnapshot,
};
use super::service::VaultService;
use crate::error::CoreError;
use crate::nom::IndexStats;
use crate::runtime::{RelativeFolderPath, INTERNAL_METADATA_DIRECTORY};
use crate::storage::files::{
    delete_contained_vault_folder, discover_vault_files, prepare_contained_folder_move,
    prepare_contained_folder_rename, rename_directory_on_disk, DeletedFolder, RenamedFolder,
    VaultFileEntry,
};
use crate::storage::index::{EntityFilter, VaultIndex};

impl VaultService {
    /// Creates a new directory inside the open vault and returns the refreshed folder list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the folder path is unsafe, already exists, or creation fails.
    pub fn create_folder(&mut self, raw_relative_path: &str) -> Result<Vec<String>, CoreError> {
        let folder_path = RelativeFolderPath::parse(raw_relative_path)?;
        let absolute_path = self.root_directory.join(folder_path.as_str());
        if absolute_path.exists() {
            return Err(CoreError::TargetPathExists);
        }
        fs::create_dir_all(&absolute_path)?;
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
        delete_contained_vault_folder(&self.root_directory, &folder, recursive)?;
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

    /// Lists all non-hidden regular files in the vault (including non-`.nom` files).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when directory scanning or index lookup fails.
    pub fn list_vault_files(&self) -> Result<Vec<VaultFileEntry>, CoreError> {
        let entities = self.index.list_entities(&EntityFilter::default())?;
        discover_vault_files(&self.root_directory, &entities)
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
        let resolved =
            prepare_contained_folder_move(&self.root_directory, &source_folder, &target_folder)?;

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

    /// Deletes the `SQLite` database file and rebuilds it completely from canonical `.nom` files.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if removing or rebuilding the index fails.
    pub fn rebuild_index(&mut self, registry: &CompiledRegistry) -> Result<IndexStats, CoreError> {
        let database_path = self.index.database_path().to_path_buf();
        let placeholder_path = self
            .root_directory
            .join(INTERNAL_METADATA_DIRECTORY)
            .join("rebuild-staging.sqlite3");

        let staging_index = VaultIndex::open(placeholder_path.clone())?;
        let previous_index = std::mem::replace(&mut self.index, staging_index);
        drop(previous_index);

        remove_file_if_exists(&database_path)?;
        let mut rebuilt_index = VaultIndex::open(database_path)?;
        let stats = rebuilt_index.rebuild_from_vault_directory(&self.root_directory, registry)?;
        let old_staging = std::mem::replace(&mut self.index, rebuilt_index);
        drop(old_staging);
        remove_file_if_exists(&placeholder_path)?;
        Ok(stats)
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
        let resolved =
            prepare_contained_folder_rename(&self.root_directory, &source_folder, &target_folder)?;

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

    /// Returns a full list snapshot and index stats for the currently open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] if querying the index fails.
    pub fn snapshot(&self) -> Result<VaultSnapshot, CoreError> {
        let entities = self.index.list_entities(&EntityFilter::default())?;
        let files = discover_vault_files(&self.root_directory, &entities)?;
        let folders = self.list_folders()?;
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
