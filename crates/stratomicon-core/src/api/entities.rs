// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade delegating `.nom` entity, folder, and index operations to
//! [`DocumentService`], [`QueryService`], and [`crate::services::VaultSession`].

use stratomicon_library::{is_valid_entity_id, sanitize_single_line_label};
use stratomicon_plugin::{DeclarativeViewSpec, PluginPermission};

use crate::api::CoreApi;
use crate::change_group::ChangeGroupStepOutcome;
use crate::error::CoreError;
use crate::index_health::IndexHealthSnapshot;
use crate::mutation::{MutationOrigin, PatchExecutionOptions};
use crate::nom::{
    AppendBlockRequest, CreateEntityRequest, DeleteBlockRequest, EntityDetail,
    EntityMutationResult, EntityPatchKind, EntitySummary, FileNode, IndexStats,
    InsertBlockAfterRequest, MoveBlockRequest, RawNomSaveResult, RawNomValidation,
    RemoveEntityFieldRequest, SetEntityFieldRequest, UpdateBlockRequest,
};
use crate::query_engine::{
    compile_declarative_view_query, DeclarativeViewQueryOverrides, QueryResult, VaultQuery,
};
use crate::revision::Revision;
use crate::services::change_group::{
    MAX_CHANGE_GROUP_ENTRY_IDENTIFIER_BYTES, MAX_CHANGE_GROUP_ENTRY_MESSAGE_BYTES,
};
use crate::services::{DocumentService, EventLogSink, QueryService, RecordedChangeGroupStep};
use crate::storage::files::{CopiedFolder, DeletedFolder, RenamedFolder};
use crate::storage::index::{
    BuiltIndexRebuild, EntityFilter, EntityPage, IndexRepairReport, LinkGraph, LinkGraphRequest,
    PreparedIndexRebuild,
};

impl CoreApi {
    /// Appends a new Top-Level Block to an existing `.nom` entity through `MutationCoordinator`
    /// with mandatory `expected_revision` OCC, `NOM Sync 1.0.0`, and Layer 2 ruleset validation.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the change group rejects the step,
    /// `expected_revision` is invalid or stale, or validation/persistence fails.
    pub fn append_block(
        &mut self,
        request: &AppendBlockRequest,
    ) -> Result<EntityMutationResult, CoreError> {
        let patch = EntityPatchKind::AppendBlock {
            block: request.block.clone(),
        };
        self.execute_entity_patch(
            &request.entity_id,
            &patch,
            &request.expected_revision,
            request.dry_run,
            request.change_group_id.as_deref(),
        )
    }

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
        let tab_width = self.settings.editor_format_options().tab_width;
        let retention_days = self.settings.tombstone_retention_days();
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

    /// Removes one Top-Level Block from an existing `.nom` entity and writes its `NOM Sync 1.0.0`
    /// `deleted` tombstone through `MutationCoordinator` with mandatory `expected_revision` OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the change group rejects the step,
    /// `expected_revision` is invalid or stale, the block is missing, or validation/persistence fails.
    pub fn delete_block(
        &mut self,
        request: &DeleteBlockRequest,
    ) -> Result<EntityMutationResult, CoreError> {
        let patch = EntityPatchKind::DeleteBlock {
            block_id: request.block_id.clone(),
        };
        self.execute_entity_patch(
            &request.entity_id,
            &patch,
            &request.expected_revision,
            request.dry_run,
            request.change_group_id.as_deref(),
        )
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

    /// Marks the active vault index [`crate::IndexHealthStatus::Degraded`] when the off-lock
    /// staging rebuild identified by `(vault_epoch, rebuild_id)` fails and no peer rebuild
    /// remains in flight or has already committed.
    pub fn fail_index_rebuild_for_token(
        &mut self,
        vault_epoch: u64,
        rebuild_id: Option<u64>,
        error: &CoreError,
    ) {
        self.vault_session.fail_index_rebuild_for_token(
            vault_epoch,
            rebuild_id,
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

    /// Queries the entity-blind global vault link graph or a local `N`-hop neighborhood around
    /// `request.center_entity_id` over the disposable `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open, [`CoreError::IndexDegraded`]
    /// when the index is degraded or rebuilding, [`CoreError::InvalidIdentifier`] or
    /// [`CoreError::InvalidQuery`] on invalid request parameters, [`CoreError::EntityNotFound`]
    /// when `center_entity_id` is absent, or [`CoreError::IndexFailure`] on `SQLite` errors.
    pub fn get_link_graph(&self, request: &LinkGraphRequest) -> Result<LinkGraph, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        QueryService::new(open_vault).get_link_graph(request)
    }

    /// Inserts a new Top-Level Block immediately after `after_block_id` through
    /// `MutationCoordinator` with mandatory `expected_revision` OCC, `NOM Sync 1.0.0`, and ruleset validation.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the change group rejects the step,
    /// `expected_revision` is invalid or stale, `after_block_id` is missing, or validation fails.
    pub fn insert_block_after(
        &mut self,
        request: &InsertBlockAfterRequest,
    ) -> Result<EntityMutationResult, CoreError> {
        let patch = EntityPatchKind::InsertBlockAfter {
            after_block_id: request.after_block_id.clone(),
            block: request.block.clone(),
        };
        self.execute_entity_patch(
            &request.entity_id,
            &patch,
            &request.expected_revision,
            request.dry_run,
            request.change_group_id.as_deref(),
        )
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

    /// Moves one Top-Level Block deterministically to a new position or after another block through
    /// `MutationCoordinator` with mandatory `expected_revision` OCC and `NOM Sync 1.0.0` reconciliation.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the change group rejects the step,
    /// `expected_revision` is invalid or stale, the block/position is invalid, or persistence fails.
    pub fn move_block(
        &mut self,
        request: &MoveBlockRequest,
    ) -> Result<EntityMutationResult, CoreError> {
        let patch = EntityPatchKind::MoveBlock {
            block_id: request.block_id.clone(),
            target: request.target.clone(),
        };
        self.execute_entity_patch(
            &request.entity_id,
            &patch,
            &request.expected_revision,
            request.dry_run,
            request.change_group_id.as_deref(),
        )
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

    /// Recursively copies a folder inside the open vault to `target_relative_path`, assigning fresh
    /// Base62 entity IDs to copied `.nom` entities and indexing them in `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, paths are invalid/excluded, copying into self
    /// or a descendant, target collides, symlinks appear, bounds are exceeded, or I/O fails.
    pub fn copy_folder(
        &mut self,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<CopiedFolder, CoreError> {
        let tab_width = self.settings.editor_format_options().tab_width;
        let origin = MutationOrigin::from_active_source(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::copy_folder(
            &mut coordinator,
            source_relative_path,
            target_relative_path,
            tab_width,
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

    /// Recursively copies a vault folder on behalf of `plugin_id` after enforcing `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the plugin is missing, disabled, lacks `file:write`, or copying fails.
    pub fn plugin_copy_folder(
        &mut self,
        plugin_id: &str,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<CopiedFolder, CoreError> {
        self.plugins
            .require_permission(plugin_id, PluginPermission::FileWrite)?;
        let tab_width = self.settings.editor_format_options().tab_width;
        let origin = MutationOrigin::plugin(self.active_source);
        let mut coordinator = self.mutation_coordinator(origin)?;
        DocumentService::copy_folder(
            &mut coordinator,
            source_relative_path,
            target_relative_path,
            tab_width,
        )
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

    /// Compiles a validated declarative view and optional runtime overrides into a Step 14
    /// [`VaultQuery`] and executes it against the active vault's disposable `SQLite` index.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when view validation, query compilation, vault state, or index
    /// execution fails (including [`CoreError::IndexDegraded`] when the index is degraded).
    pub fn query_declarative_view(
        &self,
        view: &DeclarativeViewSpec,
        overrides: &DeclarativeViewQueryOverrides,
    ) -> Result<QueryResult, CoreError> {
        let query = compile_declarative_view_query(view, overrides)?;
        self.query_vault(&query)
    }

    /// Executes a structured, schema-aware [`VaultQuery`] over the active vault's disposable
    /// `SQLite` index without exposing raw SQL.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::VaultNotOpen`] when no vault is open, [`CoreError::IndexDegraded`]
    /// when the index is degraded or rebuilding, [`CoreError::InvalidQuery`] when query syntax or
    /// resource bounds fail, or [`CoreError::IndexFailure`] on `SQLite` errors.
    pub fn query_vault(&self, query: &VaultQuery) -> Result<QueryResult, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        QueryService::new(open_vault).query_vault(query, self.plugins.ruleset_registry())
    }

    /// Rebuilds the disposable `SQLite` index atomically from canonical `.nom` files.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or rebuilding fails.
    pub fn rebuild_index(&mut self) -> Result<IndexStats, CoreError> {
        let prepared = self.begin_index_rebuild()?;
        let vault_epoch = prepared.vault_epoch();
        let rebuild_id = prepared.rebuild_id();
        let built = match prepared.build_staging() {
            Ok(built) => built,
            Err(error) => {
                self.fail_index_rebuild_for_token(vault_epoch, rebuild_id, &error);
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

    /// Removes one direct entity field through `MutationCoordinator` with mandatory
    /// `expected_revision` OCC, rejecting in Stage 1 if an active ruleset requires the field.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the change group rejects the step,
    /// `expected_revision` is invalid or stale, the field is missing, or ruleset validation fails.
    pub fn remove_entity_field(
        &mut self,
        request: &RemoveEntityFieldRequest,
    ) -> Result<EntityMutationResult, CoreError> {
        let patch = EntityPatchKind::RemoveEntityField {
            field: request.field.clone(),
        };
        self.execute_entity_patch(
            &request.entity_id,
            &patch,
            &request.expected_revision,
            request.dry_run,
            request.change_group_id.as_deref(),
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
        self.save_entity_in_group(file, expected_revision, None)
    }

    /// Reconciles, validates, verifies `expected_revision`, and persists (or previews when attached
    /// to a `dry_run` change group) a structured [`FileNode`], recording the step when
    /// `change_group_id` is supplied.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the change group rejects the step,
    /// `expected_revision` is invalid or stale, validation fails, or persistence fails.
    pub fn save_entity_in_group(
        &mut self,
        file: &FileNode,
        expected_revision: &str,
        change_group_id: Option<&str>,
    ) -> Result<EntityDetail, CoreError> {
        let vault_epoch = self.vault_session.vault_epoch();
        let group_dry_run = match change_group_id {
            Some(group_id) => self.change_groups.prepare_step(group_id, vault_epoch)?,
            None => false,
        };
        let parsed_revision = match Revision::parse(expected_revision) {
            Ok(revision) => revision,
            Err(error) => {
                if let Some(group_id) = change_group_id {
                    self.record_failed_group_step(
                        group_id,
                        FailedGroupStepContext {
                            before_revision: None,
                            block_id: None,
                            entity_id: &file.entity.id,
                            field_name: None,
                            operation: "save_entity",
                        },
                        &error,
                    );
                }
                return Err(error);
            }
        };
        let tab_width = self.settings.editor_format_options().tab_width;
        let retention_days = self.settings.tombstone_retention_days();
        let origin = MutationOrigin::from_active_source(self.active_source);
        let options = PatchExecutionOptions {
            change_group_id,
            dry_run: group_dry_run,
            indent_width: tab_width,
            retention_days,
        };
        let result = {
            let mut coordinator = self.mutation_coordinator(origin)?;
            DocumentService::save_entity_with_options(
                &mut coordinator,
                file,
                &parsed_revision,
                options,
            )
        };
        if let Some(group_id) = change_group_id {
            match &result {
                Ok(detail) => {
                    let outcome = if group_dry_run {
                        ChangeGroupStepOutcome::Previewed
                    } else {
                        ChangeGroupStepOutcome::Committed
                    };
                    self.record_group_step(
                        group_id,
                        RecordedChangeGroupStep {
                            after_revision: Some(detail.revision.clone()),
                            before_revision: Some(parsed_revision.as_str().to_owned()),
                            block_id: None,
                            conflict_current_revision: None,
                            entity_id: detail.file.entity.id.clone(),
                            error_code: None,
                            error_message: None,
                            field_name: None,
                            operation: "save_entity".to_owned(),
                            outcome,
                            relative_path: Some(detail.relative_path.clone()),
                            track_affected_entity: true,
                        },
                    );
                }
                Err(error) => {
                    self.record_failed_group_step(
                        group_id,
                        FailedGroupStepContext {
                            before_revision: Some(parsed_revision.as_str()),
                            block_id: None,
                            entity_id: &file.entity.id,
                            field_name: None,
                            operation: "save_entity",
                        },
                        error,
                    );
                }
            }
        }
        result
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
        let tab_width = self.settings.editor_format_options().tab_width;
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
        let format_options = self.settings.editor_format_options();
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

    /// Sets or updates a single direct entity field through `MutationCoordinator` with mandatory
    /// `expected_revision` OCC, `NOM Sync 1.0.0`, and Layer 2 ruleset validation.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the change group rejects the step,
    /// `expected_revision` is invalid or stale, or validation/persistence fails.
    pub fn set_entity_field(
        &mut self,
        request: &SetEntityFieldRequest,
    ) -> Result<EntityMutationResult, CoreError> {
        let patch = EntityPatchKind::SetEntityField {
            field: request.field.clone(),
            value: request.value.clone(),
        };
        self.execute_entity_patch(
            &request.entity_id,
            &patch,
            &request.expected_revision,
            request.dry_run,
            request.change_group_id.as_deref(),
        )
    }

    /// Updates targeted fields, children, or directive of one existing Top-Level Block through
    /// `MutationCoordinator` with mandatory `expected_revision` OCC and `NOM Sync 1.0.0` reconciliation.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open, the change group rejects the step,
    /// `expected_revision` is invalid or stale, the block is missing, or validation fails.
    pub fn update_block(
        &mut self,
        request: &UpdateBlockRequest,
    ) -> Result<EntityMutationResult, CoreError> {
        let patch = EntityPatchKind::UpdateBlock {
            block_id: request.block_id.clone(),
            changes: request.changes.clone(),
        };
        self.execute_entity_patch(
            &request.entity_id,
            &patch,
            &request.expected_revision,
            request.dry_run,
            request.change_group_id.as_deref(),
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

    /// Lists all indexed `.nom` entities up to `MAX_VAULT_FILES` without applying the search cap.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when no vault is open or the index query fails.
    pub(crate) fn list_all_entities(&self) -> Result<Vec<EntitySummary>, CoreError> {
        let open_vault = self.vault_session.open_vault_ref()?;
        QueryService::new(open_vault).list_all_entities()
    }

    /// Shared orchestrator executing any fine-grained entity patch through `MutationCoordinator`
    /// with change-group pre-validation, dry-run enforcement, and audit recording.
    fn execute_entity_patch(
        &mut self,
        entity_id: &str,
        patch: &EntityPatchKind,
        expected_revision: &str,
        request_dry_run: bool,
        change_group_id: Option<&str>,
    ) -> Result<EntityMutationResult, CoreError> {
        let vault_epoch = self.vault_session.vault_epoch();
        let group_dry_run = match change_group_id {
            Some(group_id) => self.change_groups.prepare_step(group_id, vault_epoch)?,
            None => false,
        };
        let effective_dry_run = request_dry_run || group_dry_run;
        let operation_name = patch.operation_name();
        let parsed_revision = match Revision::parse(expected_revision) {
            Ok(revision) => revision,
            Err(error) => {
                if let Some(group_id) = change_group_id {
                    self.record_failed_group_step(
                        group_id,
                        FailedGroupStepContext {
                            before_revision: None,
                            block_id: patch.requested_block_id(),
                            entity_id,
                            field_name: patch.requested_field_name(),
                            operation: operation_name,
                        },
                        &error,
                    );
                }
                return Err(error);
            }
        };
        let tab_width = self.settings.editor_format_options().tab_width;
        let retention_days = self.settings.tombstone_retention_days();
        let origin = MutationOrigin::from_active_source(self.active_source);
        let options = PatchExecutionOptions {
            change_group_id,
            dry_run: effective_dry_run,
            indent_width: tab_width,
            retention_days,
        };
        let result = {
            let mut coordinator = self.mutation_coordinator(origin)?;
            DocumentService::apply_entity_patch(
                &mut coordinator,
                entity_id,
                patch,
                &parsed_revision,
                options,
            )
        };
        if let Some(group_id) = change_group_id {
            match &result {
                Ok(mutation) => {
                    let outcome = if mutation.dry_run {
                        ChangeGroupStepOutcome::Previewed
                    } else {
                        ChangeGroupStepOutcome::Committed
                    };
                    self.record_group_step(
                        group_id,
                        RecordedChangeGroupStep {
                            after_revision: Some(mutation.revision.clone()),
                            before_revision: Some(mutation.previous_revision.clone()),
                            block_id: mutation.affected_block_id.clone(),
                            conflict_current_revision: None,
                            entity_id: mutation.entity_id.clone(),
                            error_code: None,
                            error_message: None,
                            field_name: mutation.affected_field_name.clone(),
                            operation: mutation.operation.clone(),
                            outcome,
                            relative_path: Some(mutation.relative_path.clone()),
                            track_affected_entity: true,
                        },
                    );
                }
                Err(error) => {
                    self.record_failed_group_step(
                        group_id,
                        FailedGroupStepContext {
                            before_revision: Some(parsed_revision.as_str()),
                            block_id: patch.requested_block_id(),
                            entity_id,
                            field_name: patch.requested_field_name(),
                            operation: operation_name,
                        },
                        error,
                    );
                }
            }
        }
        result
    }

    /// Records a failed mutation or dry-run validation/conflict error into an active change group.
    fn record_failed_group_step(
        &mut self,
        change_group_id: &str,
        context: FailedGroupStepContext<'_>,
        error: &CoreError,
    ) {
        let (conflict_current_revision, relative_path) = match error {
            CoreError::RevisionConflict {
                current_revision,
                target,
                ..
            } => (current_revision.clone(), Some(target.clone())),
            _ => (None, None),
        };
        let entity_id_is_valid = is_valid_entity_id(context.entity_id);
        let sanitized_entity_id = if entity_id_is_valid {
            context.entity_id.to_owned()
        } else {
            sanitize_single_line_label(context.entity_id, MAX_CHANGE_GROUP_ENTRY_IDENTIFIER_BYTES)
        };
        self.record_group_step(
            change_group_id,
            RecordedChangeGroupStep {
                after_revision: None,
                before_revision: context.before_revision.map(str::to_owned),
                block_id: context.block_id.map(|raw| {
                    sanitize_single_line_label(raw, MAX_CHANGE_GROUP_ENTRY_IDENTIFIER_BYTES)
                }),
                conflict_current_revision,
                entity_id: sanitized_entity_id,
                error_code: Some(error.code().to_owned()),
                error_message: Some(sanitize_single_line_label(
                    &error.to_string(),
                    MAX_CHANGE_GROUP_ENTRY_MESSAGE_BYTES,
                )),
                field_name: context.field_name.map(|raw| {
                    sanitize_single_line_label(raw, MAX_CHANGE_GROUP_ENTRY_IDENTIFIER_BYTES)
                }),
                operation: context.operation.to_owned(),
                outcome: ChangeGroupStepOutcome::Failed,
                relative_path,
                track_affected_entity: entity_id_is_valid,
            },
        );
    }

    /// Appends a single step entry to `change_group_id` and emits `CoreEvent::ChangeGroupUpdated`.
    fn record_group_step(&mut self, change_group_id: &str, step: RecordedChangeGroupStep) {
        let vault_epoch = self.vault_session.vault_epoch();
        let source = self.active_source;
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            source,
        );
        self.change_groups
            .record_step(change_group_id, step, &mut sink);
    }
}

/// Borrowed metadata recorded when a mutation step inside a change group fails.
#[derive(Clone, Copy)]
struct FailedGroupStepContext<'a> {
    before_revision: Option<&'a str>,
    block_id: Option<&'a str>,
    entity_id: &'a str,
    field_name: Option<&'a str>,
    operation: &'a str,
}
