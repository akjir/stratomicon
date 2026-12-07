// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind `.nom` CRUD, schema introspection, folder lifecycle, and indexing on [`CoreBridge`].

use stratomicon_core::EntityFilter;

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::entities::{
    CreateEntityRequestDto, EntityDetailDto, EntityFilterDto, EntitySummaryDto, IndexStatsDto,
    NomFileDto, RawNomSaveResultDto, RawNomValidationDto,
};
use crate::files::{DeletedFolderDto, RenamedFolderDto};
use crate::ruleset::ActiveSchemaDto;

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
        let detail = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.create_entity(&request))?
        };
        Ok(EntityDetailDto::from(detail))
    }

    /// Creates a new folder inside the open vault and returns the refreshed folder list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the folder path is unsafe, or creation fails.
    pub fn create_folder(&self, relative_path: &str) -> Result<Vec<String>, CoreBridgeError> {
        let mut core = self.lock_core()?;
        Ok(core.with_mutation_source(self.source, |api| api.create_folder(relative_path))?)
    }

    /// Deletes a `.nom` entity from disk and returns refreshed index statistics.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the entity is missing, or deletion fails.
    pub fn delete_entity(&self, entity_id: &str) -> Result<IndexStatsDto, CoreBridgeError> {
        let stats = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.delete_entity(entity_id))?
        };
        Ok(IndexStatsDto::from(stats))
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
        let deleted = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.delete_folder(relative_path, recursive)
            })?
        };
        Ok(DeletedFolderDto::from(deleted))
    }

    /// Returns the read-only active `STRAT-RULESET 0.5.0` schema across all active plugin rulesets.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError::StateUnavailable`] if the internal state lock is poisoned.
    pub fn get_active_schema(&self) -> Result<ActiveSchemaDto, CoreBridgeError> {
        let core = self.lock_core()?;
        Ok(ActiveSchemaDto::from(core.ruleset_registry()))
    }

    /// Loads one `.nom` entity together with live backlinks, outgoing links, and Layer 2 validation.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or the entity cannot be loaded.
    pub fn get_entity(&self, entity_id: &str) -> Result<EntityDetailDto, CoreBridgeError> {
        let detail = {
            let core = self.lock_core()?;
            core.get_entity(entity_id)?
        };
        Ok(EntityDetailDto::from(detail))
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
        let summaries = {
            let core = self.lock_core()?;
            core.list_entities(&filter)?
        };
        Ok(summaries.into_iter().map(EntitySummaryDto::from).collect())
    }

    /// Lists all non-hidden relative folder paths currently present in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open or folder listing fails.
    pub fn list_folders(&self) -> Result<Vec<String>, CoreBridgeError> {
        let core = self.lock_core()?;
        Ok(core.list_folders()?)
    }

    /// Moves or renames a `.nom` file on disk while preserving its stable Base62 entity ID.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the path is unsafe, or moving fails.
    pub fn move_entity(
        &self,
        entity_id: &str,
        new_relative_path: &str,
    ) -> Result<EntityDetailDto, CoreBridgeError> {
        let detail = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.move_entity(entity_id, new_relative_path)
            })?
        };
        Ok(EntityDetailDto::from(detail))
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
        let moved = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.move_folder(old_relative_path, new_relative_path)
            })?
        };
        Ok(RenamedFolderDto::from(moved))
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
        let deleted = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.plugin_delete_folder(plugin_id, relative_path, recursive)
            })?
        };
        Ok(DeletedFolderDto::from(deleted))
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
        let moved = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.plugin_move_folder(plugin_id, old_relative_path, new_relative_path)
            })?
        };
        Ok(RenamedFolderDto::from(moved))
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
        let renamed = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.plugin_rename_folder(plugin_id, old_relative_path, new_name)
            })?
        };
        Ok(RenamedFolderDto::from(renamed))
    }

    /// Rebuilds the disposable `SQLite` index in a staging database off-lock and commits it atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the vault switches mid-flight, or rebuilding fails.
    pub fn rebuild_index(&self) -> Result<IndexStatsDto, CoreBridgeError> {
        let prepared = {
            let core = self.lock_core()?;
            core.prepare_index_rebuild()?
        };
        let built = prepared.build_staging()?;
        let stats = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.commit_index_rebuild(built))?
        };
        Ok(IndexStatsDto::from(stats))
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
        let renamed = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.rename_folder(old_relative_path, new_name)
            })?
        };
        Ok(RenamedFolderDto::from(renamed))
    }

    /// Saves a structured `.nom` entity AST to disk and updates the `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when validation, reconciliation, or persistence fails.
    pub fn save_entity(&self, file_dto: NomFileDto) -> Result<EntityDetailDto, CoreBridgeError> {
        let file = file_dto.try_into_core()?;
        let detail = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.save_entity(&file))?
        };
        Ok(EntityDetailDto::from(detail))
    }

    /// Parses and saves raw `.nom` text directly, preserving entity identity.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] on syntax errors, mismatched IDs, or persistence failures.
    pub fn save_raw_nom(
        &self,
        entity_id: &str,
        raw_source: &str,
    ) -> Result<EntityDetailDto, CoreBridgeError> {
        let detail = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| api.save_raw_nom(entity_id, raw_source))?
        };
        Ok(EntityDetailDto::from(detail))
    }

    /// Saves raw `.nom` text to an existing vault `.nom` file even when syntax or validation fails.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the path is invalid or missing, or disk writes fail.
    pub fn save_raw_nom_file(
        &self,
        relative_path: &str,
        raw_source: &str,
    ) -> Result<RawNomSaveResultDto, CoreBridgeError> {
        let result = {
            let mut core = self.lock_core()?;
            core.with_mutation_source(self.source, |api| {
                api.save_raw_nom_file(relative_path, raw_source)
            })?
        };
        Ok(RawNomSaveResultDto::from(result))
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
        let diagnostic = {
            let core = self.lock_core()?;
            core.validate_raw_nom(relative_path, raw_source)?
        };
        Ok(RawNomValidationDto::from(diagnostic))
    }
}
