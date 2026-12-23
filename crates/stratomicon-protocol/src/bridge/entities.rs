// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind `.nom` CRUD, schema introspection, folder lifecycle, and indexing on [`CoreBridge`].

use stratomicon_core::{CoreApi, CoreReadSession, EntityFilter};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::entities::{
    CreateEntityRequestDto, EntityDetailDto, EntityFilterDto, EntityPageDto, EntitySummaryDto,
    IndexHealthSnapshotDto, IndexRepairReportDto, IndexStatsDto, RawNomSaveResultDto,
    RawNomValidationDto,
};
use crate::files::{DeletedFolderDto, RenamedFolderDto};
use crate::nom_ast::NomFileDto;
use crate::ruleset_schema::ActiveSchemaDto;

impl CoreBridge {
    /// Creates a new `.nom` entity in the open vault and returns its resolved detail view.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, validation fails, or persistence fails.
    pub fn create_entity(
        &self,
        request_dto: CreateEntityRequestDto,
    ) -> Result<EntityDetailDto, CoreBridgeError> {
        let request = request_dto.try_into_core()?;
        self.mutate_core("create_entity", |api| api.create_entity(&request))
            .map(EntityDetailDto::from)
    }

    /// Creates a new folder inside the open vault and returns the refreshed folder list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the folder path is unsafe, or creation fails.
    pub fn create_folder(&self, relative_path: &str) -> Result<Vec<String>, CoreBridgeError> {
        self.mutate_core("create_folder", |api| api.create_folder(relative_path))
    }

    /// Deletes a `.nom` entity from disk and returns refreshed index statistics.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `expected_revision` is invalid or stale,
    /// the entity is missing, or deletion fails.
    pub fn delete_entity(
        &self,
        entity_id: &str,
        expected_revision: Option<&str>,
    ) -> Result<IndexStatsDto, CoreBridgeError> {
        self.mutate_core("delete_entity", |api| {
            api.delete_entity(entity_id, expected_revision)
        })
        .map(IndexStatsDto::from)
    }

    /// Deletes a folder inside the active vault (`recursive = false` requires empty).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the folder is invalid/non-empty, or deletion fails.
    pub fn delete_folder(
        &self,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolderDto, CoreBridgeError> {
        self.mutate_core("delete_folder", |api| {
            api.delete_folder(relative_path, recursive)
        })
        .map(DeletedFolderDto::from)
    }

    /// Returns the read-only active `STRAT-RULESET 0.5.0` schema across all active plugin rulesets.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_active_schema(&self) -> Result<ActiveSchemaDto, CoreBridgeError> {
        self.read_parallel(
            "get_active_schema",
            |read| Ok(ActiveSchemaDto::from(read.ruleset_registry().as_ref())),
            |core| Ok(ActiveSchemaDto::from(core.ruleset_registry())),
        )
    }

    /// Loads one `.nom` entity together with live backlinks, outgoing links, and Layer 2 validation.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or the entity cannot be loaded.
    pub fn get_entity(&self, entity_id: &str) -> Result<EntityDetailDto, CoreBridgeError> {
        self.read_parallel(
            "get_entity",
            |read| read.get_entity(entity_id),
            |core| core.get_entity(entity_id),
        )
        .map(EntityDetailDto::from)
    }

    /// Returns the active vault's observable `SQLite` index consistency status and pending recovery report.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or locking fails.
    pub fn get_index_health(&self) -> Result<IndexHealthSnapshotDto, CoreBridgeError> {
        self.read_parallel(
            "get_index_health",
            CoreReadSession::get_index_health,
            CoreApi::get_index_health,
        )
        .map(IndexHealthSnapshotDto::from)
    }

    /// Lists or searches indexed `.nom` entities matching `filter_dto`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or filtering fails.
    pub fn list_entities(
        &self,
        filter_dto: EntityFilterDto,
    ) -> Result<Vec<EntitySummaryDto>, CoreBridgeError> {
        let filter = EntityFilter::from(filter_dto);
        let summaries = self.read_parallel(
            "list_entities",
            |read| read.list_entities(&filter),
            |core| core.list_entities(&filter),
        )?;
        Ok(summaries.into_iter().map(EntitySummaryDto::from).collect())
    }

    /// Lists or searches indexed `.nom` entities matching `filter_dto` with pagination metadata.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the cursor is invalid, or filtering fails.
    pub fn list_entities_page(
        &self,
        filter_dto: EntityFilterDto,
    ) -> Result<EntityPageDto, CoreBridgeError> {
        let filter = EntityFilter::from(filter_dto);
        self.read_parallel(
            "list_entities_page",
            |read| read.list_entities_page(&filter),
            |core| core.list_entities_page(&filter),
        )
        .map(EntityPageDto::from)
    }

    /// Lists all non-hidden relative folder paths currently present in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or folder listing fails.
    pub fn list_folders(&self) -> Result<Vec<String>, CoreBridgeError> {
        self.read_parallel(
            "list_folders",
            CoreReadSession::list_folders,
            CoreApi::list_folders,
        )
    }

    /// Moves or renames a `.nom` file on disk while preserving its stable Base62 entity ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `expected_revision` is invalid or stale,
    /// the path is unsafe, or moving fails.
    pub fn move_entity(
        &self,
        entity_id: &str,
        new_relative_path: &str,
        expected_revision: Option<&str>,
    ) -> Result<EntityDetailDto, CoreBridgeError> {
        self.mutate_core("move_entity", |api| {
            api.move_entity(entity_id, new_relative_path, expected_revision)
        })
        .map(EntityDetailDto::from)
    }

    /// Moves a folder inside the active vault to `new_relative_path`, updating nested `.nom` index paths.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, paths are unsafe, or moving fails.
    pub fn move_folder(
        &self,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolderDto, CoreBridgeError> {
        self.mutate_core("move_folder", |api| {
            api.move_folder(old_relative_path, new_relative_path)
        })
        .map(RenamedFolderDto::from)
    }

    /// Deletes a vault folder on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write` or deletion fails.
    pub fn plugin_delete_folder(
        &self,
        plugin_id: &str,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolderDto, CoreBridgeError> {
        self.mutate_core("plugin_delete_folder", |api| {
            api.plugin_delete_folder(plugin_id, relative_path, recursive)
        })
        .map(DeletedFolderDto::from)
    }

    /// Moves a folder inside the active vault on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write` or moving fails.
    pub fn plugin_move_folder(
        &self,
        plugin_id: &str,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolderDto, CoreBridgeError> {
        self.mutate_core("plugin_move_folder", |api| {
            api.plugin_move_folder(plugin_id, old_relative_path, new_relative_path)
        })
        .map(RenamedFolderDto::from)
    }

    /// Renames a folder inside the active vault on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write` or renaming fails.
    pub fn plugin_rename_folder(
        &self,
        plugin_id: &str,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolderDto, CoreBridgeError> {
        self.mutate_core("plugin_rename_folder", |api| {
            api.plugin_rename_folder(plugin_id, old_relative_path, new_name)
        })
        .map(RenamedFolderDto::from)
    }

    /// Rebuilds the disposable `SQLite` index in a staging database off-lock and commits it atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the vault switches mid-flight, or rebuilding fails.
    pub fn rebuild_index(&self) -> Result<IndexStatsDto, CoreBridgeError> {
        let prepared = self.mutate_core("begin_index_rebuild", CoreApi::begin_index_rebuild)?;
        let vault_epoch = prepared.vault_epoch();
        let built = match prepared.build_staging() {
            Ok(built) => built,
            Err(error) => {
                let _ = self.mutate_core("fail_index_rebuild", |api| {
                    api.fail_index_rebuild(vault_epoch, &error);
                    Ok(())
                });
                return Err(CoreBridgeError::Core(error));
            }
        };
        self.mutate_core("commit_index_rebuild", |api| {
            api.commit_index_rebuild(built)
        })
        .map(IndexStatsDto::from)
    }

    /// Repairs pending dirty `SQLite` index paths (single-file/prefix repair) or escalates to a full
    /// atomic staging rebuild (`force_rebuild = true` always performs a full rebuild).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or repair and fallback rebuild both fail.
    pub fn repair_index(
        &self,
        force_rebuild: bool,
    ) -> Result<IndexRepairReportDto, CoreBridgeError> {
        self.mutate_core("repair_index", |api| api.repair_index(force_rebuild))
            .map(IndexRepairReportDto::from)
    }

    /// Renames a folder in place inside the active vault while updating nested `.nom` index paths.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, paths are invalid, targets collide, or renaming fails.
    pub fn rename_folder(
        &self,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolderDto, CoreBridgeError> {
        self.mutate_core("rename_folder", |api| {
            api.rename_folder(old_relative_path, new_name)
        })
        .map(RenamedFolderDto::from)
    }

    /// Saves a structured `.nom` entity AST to disk after verifying `expected_revision` and updates
    /// the `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when `expected_revision` is invalid or stale, validation fails,
    /// or persistence fails.
    pub fn save_entity(
        &self,
        file_dto: NomFileDto,
        expected_revision: &str,
    ) -> Result<EntityDetailDto, CoreBridgeError> {
        let file = file_dto.try_into_core()?;
        self.mutate_core("save_entity", |api| {
            api.save_entity(&file, expected_revision)
        })
        .map(EntityDetailDto::from)
    }

    /// Parses and saves raw `.nom` text directly, preserving entity identity and enforcing
    /// `expected_revision`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on invalid or stale revision, syntax errors, mismatched IDs,
    /// or persistence failures.
    pub fn save_raw_nom(
        &self,
        entity_id: &str,
        raw_source: &str,
        expected_revision: &str,
    ) -> Result<EntityDetailDto, CoreBridgeError> {
        self.mutate_core("save_raw_nom", |api| {
            api.save_raw_nom(entity_id, raw_source, expected_revision)
        })
        .map(EntityDetailDto::from)
    }

    /// Saves raw `.nom` text to an existing vault `.nom` file even when syntax or validation fails,
    /// enforcing `expected_revision`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `expected_revision` is invalid or stale,
    /// the path is invalid, or disk writes fail.
    pub fn save_raw_nom_file(
        &self,
        relative_path: &str,
        raw_source: &str,
        expected_revision: &str,
    ) -> Result<RawNomSaveResultDto, CoreBridgeError> {
        self.mutate_core("save_raw_nom_file", |api| {
            api.save_raw_nom_file(relative_path, raw_source, expected_revision)
        })
        .map(RawNomSaveResultDto::from)
    }

    /// Validates raw `.nom` text against grammar, bounds, and vault ID uniqueness without disk writes.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `relative_path` is invalid, or locking fails.
    pub fn validate_raw_nom(
        &self,
        relative_path: Option<&str>,
        raw_source: &str,
    ) -> Result<RawNomValidationDto, CoreBridgeError> {
        self.read_parallel(
            "validate_raw_nom",
            |read| read.validate_raw_nom(relative_path, raw_source),
            |core| core.validate_raw_nom(relative_path, raw_source),
        )
        .map(RawNomValidationDto::from)
    }
}
