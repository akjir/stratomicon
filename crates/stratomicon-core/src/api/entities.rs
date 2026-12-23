// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating `.nom` entity, folder, and index operations to
//! [`DocumentService`], [`QueryService`], and [`crate::services::VaultSession`].

use stratomicon_plugin::PluginPermission;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::index_health::IndexHealthSnapshot;
use crate::mutation::MutationOrigin;
use crate::nom::{
    CreateEntityRequest, EntityDetail, EntitySummary, FileNode, IndexStats, RawNomSaveResult,
    RawNomValidation,
};
use crate::revision::Revision;
use crate::services::{DocumentService, QueryService};
use crate::storage::files::{DeletedFolder, RenamedFolder};
use crate::storage::index::{
    BuiltIndexRebuild, EntityFilter, EntityPage, IndexRepairReport, PreparedIndexRebuild,
};

impl CoreApi {
    /// Transitions the active vault index into [`crate::IndexHealthStatus::Rebuilding`], records
    /// the durable rebuild marker, emits [`crate::CoreEvent::IndexHealthChanged`], and captures an
    /// immutable off-lock staging rebuild plan.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is currently open.
    pub fn begin_index_rebuild(&mut self) -> Result<PreparedIndexRebuild, CoreError> {
        self.vault_session.begin_index_rebuild(
            self.events.content_revision(),
            &self.plugins,
            &mut self.events,
            &mut self.logging,
            self.active_source,
        )
    }

    /// Atomically commits a finalized off-lock staging index rebuild after verifying the active
    /// vault lifecycle epoch still matches, catching up any concurrent edits incrementally.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::StaleVaultEpoch`] when the vault closed or switched during rebuild,
    /// [`CoreError::VaultNotOpen`] when no vault is open, or [`CoreError`] if swapping fails.
    pub fn commit_index_rebuild(
        &mut self,
        built: BuiltIndexRebuild,
    ) -> Result<IndexStats, CoreError> {
        self.vault_session.commit_index_rebuild(
            built,
            &self.plugins,
            &mut self.events,
            &mut self.logging,
            self.active_source,
        )
    }

    /// Creates a new `.nom` entity in the open vault and returns its resolved detail view.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the request fails Layer 1 or matched Layer 2
    /// `Error` validation, or persistence fails.
    pub fn create_entity(
        &mut self,
        request: &CreateEntityRequest,
    ) -> Result<EntityDetail, CoreError> {
        let tab_width = self.config.editor_format_options().tab_width;
        let retention_days = self.config.tombstone_retention_days();
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::create_entity(&mut coordinator, request, tab_width, retention_days)
    }

    /// Creates a new folder inside the open vault and returns the refreshed relative folder list.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the folder path is invalid, or creation fails.
    pub fn create_folder(&mut self, relative_path: &str) -> Result<Vec<String>, CoreError> {
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::create_folder(&mut coordinator, relative_path)
    }

    /// Deletes a `.nom` entity from disk and removes it from the disposable `SQLite` index.
    ///
    /// When `expected_revision` is supplied, deletion fails with [`CoreError::RevisionConflict`]
    /// if the file changed or vanished since it was read.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `expected_revision` is invalid or stale, the
    /// entity is missing, or deletion fails.
    pub fn delete_entity(
        &mut self,
        entity_id: &str,
        expected_revision: Option<&str>,
    ) -> Result<IndexStats, CoreError> {
        let parsed_revision = Revision::parse_optional(expected_revision)?;
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::delete_entity(&mut coordinator, entity_id, parsed_revision.as_ref())
    }

    /// Deletes a folder inside the open vault (`recursive = false` requires empty), cleans up indexed
    /// descendant `.nom` entities, and emits [`crate::CoreEvent::FolderDeleted`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the folder is invalid, missing, non-empty (when `!recursive`), or fails.
    pub fn delete_folder(
        &mut self,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolder, CoreError> {
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::delete_folder(&mut coordinator, relative_path, recursive)
    }

    /// Marks the active vault index [`crate::IndexHealthStatus::Degraded`] when an off-lock
    /// staging rebuild fails for `vault_epoch`.
    pub fn fail_index_rebuild(&mut self, vault_epoch: u64, error: &CoreError) {
        self.vault_session.fail_index_rebuild(
            vault_epoch,
            error,
            &mut self.events,
            &mut self.logging,
            self.active_source,
        );
    }

    /// Loads one entity together with live backlinks, outgoing links, Layer 2 validation, and stats.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or the entity cannot be loaded.
    pub fn get_entity(&self, entity_id: &str) -> Result<EntityDetail, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        DocumentService::get_entity(open_vault, entity_id, self.plugins.ruleset_registry())
    }

    /// Returns the active vault's observable `SQLite` index consistency status and pending recovery report.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is currently open.
    pub fn get_index_health(&self) -> Result<IndexHealthSnapshot, CoreError> {
        self.vault_session.get_index_health()
    }

    /// Lists or searches indexed entities matching `filter`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or the index query fails.
    pub fn list_entities(&self, filter: &EntityFilter) -> Result<Vec<EntitySummary>, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        QueryService::new(open_vault).list_entities(filter)
    }

    /// Lists or searches indexed entities matching `filter` with pagination metadata.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the cursor is malformed, or the index query fails.
    pub fn list_entities_page(&self, filter: &EntityFilter) -> Result<EntityPage, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        QueryService::new(open_vault).list_entities_page(filter)
    }

    /// Lists all non-hidden relative folder paths currently present in the open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or folder discovery fails.
    pub fn list_folders(&self) -> Result<Vec<String>, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        QueryService::new(open_vault).list_folders()
    }

    /// Moves or renames a `.nom` file on disk while preserving its stable Base62 entity ID.
    ///
    /// When `expected_revision` is supplied, the move fails with [`CoreError::RevisionConflict`]
    /// if the source file changed or vanished since it was read.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `expected_revision` is invalid or stale, the
    /// path is unsafe, or moving fails.
    pub fn move_entity(
        &mut self,
        entity_id: &str,
        new_relative_path: &str,
        expected_revision: Option<&str>,
    ) -> Result<EntityDetail, CoreError> {
        let parsed_revision = Revision::parse_optional(expected_revision)?;
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::move_entity(
            &mut coordinator,
            entity_id,
            new_relative_path,
            parsed_revision.as_ref(),
        )
    }

    /// Moves a folder inside the open vault to `new_relative_path`, updating nested `.nom` index
    /// entries while preserving stable entity identifiers and emitting [`crate::CoreEvent::FolderRenamed`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, paths are invalid, moving into self, target collides, or I/O fails.
    pub fn move_folder(
        &mut self,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolder, CoreError> {
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::move_folder(&mut coordinator, old_relative_path, new_relative_path)
    }

    /// Deletes a vault folder on behalf of `plugin_id` after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`, or deletion fails.
    pub fn plugin_delete_folder(
        &mut self,
        plugin_id: &str,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolder, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        let origin = MutationOrigin::plugin(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::delete_folder(&mut coordinator, relative_path, recursive)
    }

    /// Moves a vault folder on behalf of `plugin_id` after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`, or moving fails.
    pub fn plugin_move_folder(
        &mut self,
        plugin_id: &str,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolder, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        let origin = MutationOrigin::plugin(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::move_folder(&mut coordinator, old_relative_path, new_relative_path)
    }

    /// Renames a folder inside the open vault on behalf of `plugin_id` after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`, or renaming fails.
    pub fn plugin_rename_folder(
        &mut self,
        plugin_id: &str,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolder, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        let origin = MutationOrigin::plugin(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::rename_folder(&mut coordinator, old_relative_path, new_name)
    }

    /// Captures an immutable off-lock staging rebuild plan for the active open vault.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is currently open.
    pub fn prepare_index_rebuild(&self) -> Result<PreparedIndexRebuild, CoreError> {
        self.vault_session
            .prepare_index_rebuild(self.events.content_revision(), &self.plugins)
    }

    /// Rebuilds the disposable `SQLite` index atomically from canonical `.nom` files.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or rebuilding fails.
    pub fn rebuild_index(&mut self) -> Result<IndexStats, CoreError> {
        let prepared = self.begin_index_rebuild()?;
        let vault_epoch = prepared.vault_epoch();
        let built = match prepared.build_staging() {
            Ok(built) => built,
            Err(error) => {
                self.fail_index_rebuild(vault_epoch, &error);
                return Err(error);
            }
        };
        self.commit_index_rebuild(built)
    }

    /// Repairs pending dirty `SQLite` index paths (targeted single-file/prefix repair) or escalates
    /// automatically to a full atomic staging rebuild (`force_rebuild = true` always rebuilds).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open, or [`CoreError`] when repair
    /// and fallback rebuild both fail (leaving the index in [`crate::IndexHealthStatus::Degraded`]).
    pub fn repair_index(&mut self, force_rebuild: bool) -> Result<IndexRepairReport, CoreError> {
        self.vault_session.repair_index(
            force_rebuild,
            &self.plugins,
            &mut self.events,
            &mut self.logging,
            self.active_source,
        )
    }

    /// Renames a folder in place inside the open vault, updating nested `.nom` index entries
    /// while preserving stable entity identifiers and emitting [`crate::CoreEvent::FolderRenamed`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, paths or folder name are invalid, a folder or
    /// file with the target name already exists, or renaming fails.
    pub fn rename_folder(
        &mut self,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolder, CoreError> {
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::rename_folder(&mut coordinator, old_relative_path, new_name)
    }

    /// Reconciles, validates (Layer 1 + active Layer 2 `Error` rules), verifies `expected_revision`
    /// under optimistic concurrency control, serializes, and saves a structured [`FileNode`] to disk
    /// and updates `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `expected_revision` is malformed or stale
    /// ([`CoreError::RevisionConflict`]), validation fails, or persistence fails.
    pub fn save_entity(
        &mut self,
        file: &FileNode,
        expected_revision: &str,
    ) -> Result<EntityDetail, CoreError> {
        let parsed_revision = Revision::parse(expected_revision)?;
        let tab_width = self.config.editor_format_options().tab_width;
        let retention_days = self.config.tombstone_retention_days();
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::save_entity(
            &mut coordinator,
            file,
            &parsed_revision,
            tab_width,
            retention_days,
        )
    }

    /// Parses and saves raw `.nom` text directly while preserving entity identity (Layer-1-gated,
    /// non-blocking on Layer 2) and enforcing `expected_revision` under optimistic concurrency control.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `expected_revision` is malformed or stale,
    /// Layer 1 syntax or ID check fails, or persistence fails.
    pub fn save_raw_nom(
        &mut self,
        entity_id: &str,
        raw_source: &str,
        expected_revision: &str,
    ) -> Result<EntityDetail, CoreError> {
        let parsed_revision = Revision::parse(expected_revision)?;
        let tab_width = self.config.editor_format_options().tab_width;
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::save_raw_nom(
            &mut coordinator,
            entity_id,
            raw_source,
            &parsed_revision,
            tab_width,
        )
    }

    /// Saves raw `.nom` text to an existing vault `.nom` file even when Layer 1 syntax fails,
    /// enforcing `expected_revision` under optimistic concurrency control and returning either the
    /// valid entity detail (with non-blocking Layer 2 diagnostics) or a highlightable
    /// [`crate::NomDiagnostic`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `expected_revision` is malformed or stale, the
    /// path is invalid, or persistence fails.
    pub fn save_raw_nom_file(
        &mut self,
        relative_path: &str,
        raw_source: &str,
        expected_revision: &str,
    ) -> Result<RawNomSaveResult, CoreError> {
        let parsed_revision = Revision::parse(expected_revision)?;
        let format_options = self.config.editor_format_options();
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::save_raw_nom_file(
            &mut coordinator,
            relative_path,
            raw_source,
            &parsed_revision,
            format_options,
        )
    }

    /// Validates raw `.nom` text against Layer 1 grammar, vault entity-ID uniqueness, active
    /// Layer 2 rulesets, and isolated `ruleset` authoring checks without disk writes.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, `relative_path` is invalid, or index lookup fails.
    pub fn validate_raw_nom(
        &self,
        relative_path: Option<&str>,
        raw_source: &str,
    ) -> Result<RawNomValidation, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        DocumentService::validate_raw_nom(
            open_vault,
            relative_path,
            raw_source,
            self.plugins.ruleset_registry(),
        )
    }
}
