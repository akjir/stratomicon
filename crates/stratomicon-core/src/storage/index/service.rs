// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Encapsulated disposable `SQLite` index service ([`IndexService`]) separating read-only query
//! operations from index write, swap, and rebuild mutations.

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::Arc;

use stratomicon_library::nom_base::FileNode;
use stratomicon_library::{generate_unique_entity_id, is_valid_entity_id};
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::fs_util::FileStatSignature;
use crate::nom::{BacklinkEntry, EntitySummary, IndexStats, OutgoingLinkEntry};
use crate::runtime::{RelativeNomPath, INTERNAL_METADATA_DIRECTORY};

use super::rebuild::{
    cleanup_sqlite_files, next_staging_sequence, remove_sqlite_sidecar_files, PreparedIndexRebuild,
};
use super::schema::{EntityFilter, EntityPathMetadata, INDEX_FILE_NAME};
use super::store::VaultIndex;

/// Encapsulates all disposable `SQLite` index queries and mutations for a single open vault.
///
/// Read methods take `&self` exclusively (serving `QueryService`, `DocumentService` reads, and
/// Stage 1 validation), while index mutations take `&mut self` (invoked from Stage 4 of
/// `MutationCoordinator` and `VaultSession` rebuild/lifecycle transitions).
pub(crate) struct IndexService {
    index: VaultIndex,
}

impl IndexService {
    /// Opens or initializes the disposable `SQLite` index for `vault_root` and runs incremental sync.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when opening, migrating, or synchronizing `SQLite` fails.
    pub(crate) fn open_and_sync(
        vault_root: &Path,
        registry: &CompiledRegistry,
    ) -> Result<Self, CoreError> {
        let database_path = vault_root
            .join(INTERNAL_METADATA_DIRECTORY)
            .join(INDEX_FILE_NAME);
        let mut index = VaultIndex::open(database_path)?;
        let _ = index.sync_from_vault_directory(vault_root, registry)?;
        Ok(Self { index })
    }

    // --- Read-only index queries (`&self`) ---

    /// Generates a vault-unique 10-character Base62 `<entity_id>` against the current index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::DuplicateEntityId`] when collision-free allocation exhausts attempts.
    pub(crate) fn allocate_unique_entity_id(&self) -> Result<String, CoreError> {
        generate_unique_entity_id(|candidate| {
            self.index
                .find_relative_path(candidate)
                .ok()
                .flatten()
                .is_some()
        })
        .ok_or(CoreError::DuplicateEntityId)
    }

    /// Looks up the stable entity ID associated with a normalized relative `.nom` path.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when the `SQLite` query fails.
    pub(crate) fn find_entity_id_by_path(
        &self,
        relative_path: &str,
    ) -> Result<Option<String>, CoreError> {
        self.index.find_entity_id_by_path(relative_path)
    }

    /// Looks up the current relative `.nom` path for a stable entity ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the `SQLite` lookup or path normalization fails.
    pub(crate) fn find_relative_path(
        &self,
        entity_id: &str,
    ) -> Result<Option<RelativeNomPath>, CoreError> {
        self.index.find_relative_path(entity_id)
    }

    /// Lists all incoming backlinks targeting `target_entity_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when the `SQLite` query fails.
    pub(crate) fn get_backlinks(
        &self,
        target_entity_id: &str,
    ) -> Result<Vec<BacklinkEntry>, CoreError> {
        self.index.get_backlinks(target_entity_id)
    }

    /// Lists all outgoing links emitted by `source_entity_id` with live target resolution.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when the `SQLite` query fails.
    pub(crate) fn get_outgoing_links(
        &self,
        source_entity_id: &str,
    ) -> Result<Vec<OutgoingLinkEntry>, CoreError> {
        self.index.get_outgoing_links(source_entity_id)
    }

    /// Computes aggregate entity, per-directive, block, and link counts from the index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when the `SQLite` aggregation fails.
    pub(crate) fn get_stats(&self) -> Result<IndexStats, CoreError> {
        self.index.get_stats()
    }

    /// Lists all indexed entities up to [`super::MAX_VAULT_FILES`] for full vault snapshots.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when the `SQLite` query fails.
    pub(crate) fn list_all_entities(&self) -> Result<Vec<EntitySummary>, CoreError> {
        self.index.list_all_entities()
    }

    /// Lists or searches indexed entities matching `filter`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when the `SQLite` query fails.
    pub(crate) fn list_entities(
        &self,
        filter: &EntityFilter,
    ) -> Result<Vec<EntitySummary>, CoreError> {
        self.index.list_entities(filter)
    }

    /// Lists lightweight `(relative_path, id, directive)` metadata for every indexed `.nom` entity.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when the `SQLite` query fails.
    pub(crate) fn list_entity_path_metadata(&self) -> Result<Vec<EntityPathMetadata>, CoreError> {
        self.index.list_entity_path_metadata()
    }

    /// Plans and validates relative-path updates for all indexed `.nom` files under `old_folder`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidRelativeNomPath`] or [`CoreError::IndexFailure`].
    pub(crate) fn plan_folder_prefix_rename(
        &self,
        old_folder: &str,
        new_folder: &str,
    ) -> Result<Vec<(String, RelativeNomPath)>, CoreError> {
        self.index.plan_folder_prefix_rename(old_folder, new_folder)
    }

    /// Captures an immutable off-lock staging rebuild plan for this open vault index.
    #[must_use]
    pub(crate) fn prepare_rebuild(
        &self,
        vault_epoch: u64,
        content_revision: u64,
        root_directory: PathBuf,
        rulesets: Arc<CompiledRegistry>,
    ) -> PreparedIndexRebuild {
        PreparedIndexRebuild::new(
            vault_epoch,
            content_revision,
            root_directory,
            self.index.database_path().to_path_buf(),
            rulesets,
        )
    }

    /// Validates `entity_id` syntax and returns its indexed relative path or [`CoreError::EntityNotFound`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::InvalidIdentifier`], [`CoreError::EntityNotFound`], or [`CoreError::IndexFailure`].
    pub(crate) fn require_relative_path(
        &self,
        entity_id: &str,
    ) -> Result<RelativeNomPath, CoreError> {
        if !is_valid_entity_id(entity_id) {
            return Err(CoreError::InvalidIdentifier);
        }
        self.index
            .find_relative_path(entity_id)?
            .ok_or(CoreError::EntityNotFound)
    }

    // --- Index write and lifecycle mutations (`&mut self`) ---

    /// Applies pre-validated `(entity_id, new_relative_path)` rewrites inside one atomic transaction.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when the `SQLite` transaction fails.
    pub(crate) fn apply_folder_prefix_rename(
        &mut self,
        updates: &[(String, RelativeNomPath)],
    ) -> Result<(), CoreError> {
        self.index.apply_folder_prefix_rename(updates)
    }

    /// Removes all indexed entities located directly or recursively inside `folder_prefix`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when `SQLite` fails to delete matching rows.
    pub(crate) fn delete_entities_in_folder(
        &mut self,
        folder_prefix: &str,
    ) -> Result<usize, CoreError> {
        self.index.delete_entities_in_folder(folder_prefix)
    }

    /// Removes a single entity and its cascaded field, block, and link rows from the index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when `SQLite` fails to delete the rows.
    pub(crate) fn delete_entity(&mut self, entity_id: &str) -> Result<(), CoreError> {
        self.index.delete_entity(entity_id)
    }

    /// Rebuilds the disposable `SQLite` cache completely from `vault_root` in place.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when scanning or updating `SQLite` fails.
    pub(crate) fn rebuild_from_vault_directory(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
    ) -> Result<IndexStats, CoreError> {
        self.index
            .rebuild_from_vault_directory(vault_root, registry)
    }

    /// Atomically replaces the live `SQLite` database with a finalized staging file and reopens it,
    /// restoring the previous checkpointed live database if swapping or reopening fails.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`], [`CoreError::Io`], or [`CoreError::IndexFailure`].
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

        let sequence = next_staging_sequence();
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
    /// Returns [`CoreError`] when scanning or updating `SQLite` fails.
    pub(crate) fn sync_from_vault_directory(
        &mut self,
        vault_root: &Path,
        registry: &CompiledRegistry,
    ) -> Result<IndexStats, CoreError> {
        self.index.sync_from_vault_directory(vault_root, registry)
    }

    /// Releases unused `SQLite` page cache memory and passively checkpoints WAL frames.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when `SQLite` fails to run memory trim pragmas.
    pub(crate) fn trim_memory(&mut self) -> Result<(), CoreError> {
        self.index.trim_memory()
    }

    /// Updates an indexed entity's `relative_path`, `title_plain`, and file stat signature in place.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when the `SQLite` update fails.
    pub(crate) fn update_entity_path(
        &mut self,
        entity_id: &str,
        new_relative_path: &RelativeNomPath,
        stat: FileStatSignature,
    ) -> Result<(), CoreError> {
        self.index
            .update_entity_path(entity_id, new_relative_path, stat)
    }

    /// Inserts or replaces a single entity, its fields, block tree, and extracted links atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::IndexFailure`] when the `SQLite` update fails.
    pub(crate) fn upsert_entity(
        &mut self,
        relative_path: &RelativeNomPath,
        file: &FileNode,
        registry: &CompiledRegistry,
        stat: FileStatSignature,
    ) -> Result<(), CoreError> {
        self.index
            .upsert_entity(relative_path, file, registry, stat)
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
}
