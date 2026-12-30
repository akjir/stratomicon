// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Entity-blind `.nom` CRUD, schema introspection, folder lifecycle, and indexing on [`CoreBridge`].

use std::io::Error as IoError;

use stratomicon_core::{
    BuiltIndexRebuild, CoreApi, CoreError, CoreReadSession, DeleteBlockRequest, EntityFilter,
    IndexHealthSnapshot, IndexHealthStatus, IndexRepairAction, IndexRepairReport, IndexStats,
    LinkGraphRequest, PreparedIndexRebuild, RemoveEntityFieldRequest,
};

use crate::bridge::{CoreBridge, CoreBridgeError};
use crate::entities::{
    CreateEntityRequestDto, EntityDetailDto, EntityFilterDto, EntityPageDto, EntitySummaryDto,
    IndexHealthSnapshotDto, IndexRepairReportDto, IndexStatsDto, LinkGraphDto, LinkGraphRequestDto,
    RawNomSaveResultDto, RawNomValidationDto,
};
use crate::entity_patches::{
    AppendBlockRequestDto, DeleteBlockRequestDto, EntityMutationResultDto,
    InsertBlockAfterRequestDto, MoveBlockRequestDto, RemoveEntityFieldRequestDto,
    SetEntityFieldRequestDto, UpdateBlockRequestDto,
};
use crate::files::{CopiedFolderDto, DeletedFolderDto, RenamedFolderDto};
use crate::nom_ast::NomFileDto;
use crate::query::{QueryResultDto, VaultQueryDto};
use crate::ruleset_schema::ActiveSchemaDto;

impl CoreBridge {
    /// Appends a new Top-Level Block to an existing `.nom` entity enforcing `expected_revision` OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the change group rejects the step,
    /// `expected_revision` is invalid or stale, or validation/persistence fails.
    pub fn append_block(
        &self,
        request_dto: AppendBlockRequestDto,
    ) -> Result<EntityMutationResultDto, CoreBridgeError> {
        let request = request_dto.try_into_core()?;
        self.mutate_core("append_block", |api| api.append_block(&request))
            .map(EntityMutationResultDto::from)
    }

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

    /// Removes one Top-Level Block and writes its `NOM Sync 1.0.0` tombstone enforcing `expected_revision` OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `expected_revision` is invalid or stale,
    /// the block is missing, or validation/persistence fails.
    pub fn delete_block(
        &self,
        request_dto: DeleteBlockRequestDto,
    ) -> Result<EntityMutationResultDto, CoreBridgeError> {
        let request = DeleteBlockRequest::from(request_dto);
        self.mutate_core("delete_block", |api| api.delete_block(&request))
            .map(EntityMutationResultDto::from)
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

    /// Queries the entity-blind global vault link graph or a local `N`-hop neighborhood over the
    /// parallel read pool without contending on the single-writer mutex.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the index is degraded or rebuilding,
    /// request parameters are invalid, the center entity is missing, or querying fails.
    pub fn get_link_graph(
        &self,
        request_dto: LinkGraphRequestDto,
    ) -> Result<LinkGraphDto, CoreBridgeError> {
        let request = LinkGraphRequest::from(request_dto);
        self.read_parallel(
            "get_link_graph",
            |read| read.get_link_graph(&request),
            |core| core.get_link_graph(&request),
        )
        .map(LinkGraphDto::from)
    }

    /// Inserts a new Top-Level Block immediately after `after_block_id` enforcing `expected_revision` OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `expected_revision` is invalid or stale,
    /// `after_block_id` is missing, or validation/persistence fails.
    pub fn insert_block_after(
        &self,
        request_dto: InsertBlockAfterRequestDto,
    ) -> Result<EntityMutationResultDto, CoreBridgeError> {
        let request = request_dto.try_into_core()?;
        self.mutate_core("insert_block_after", |api| api.insert_block_after(&request))
            .map(EntityMutationResultDto::from)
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

    /// Moves one Top-Level Block deterministically enforcing `expected_revision` OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `expected_revision` is invalid or stale,
    /// the block or target position is invalid, or persistence fails.
    pub fn move_block(
        &self,
        request_dto: MoveBlockRequestDto,
    ) -> Result<EntityMutationResultDto, CoreBridgeError> {
        let request = request_dto.try_into_core()?;
        self.mutate_core("move_block", |api| api.move_block(&request))
            .map(EntityMutationResultDto::from)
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

    /// Recursively copies a folder inside the active vault to `target_relative_path`, assigning
    /// fresh Base62 entity IDs to copied `.nom` entities.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, paths are unsafe/excluded, or copying fails.
    pub fn copy_folder(
        &self,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<CopiedFolderDto, CoreBridgeError> {
        self.mutate_core("copy_folder", |api| {
            api.copy_folder(source_relative_path, target_relative_path)
        })
        .map(CopiedFolderDto::from)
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

    /// Recursively copies a folder inside the active vault on behalf of an active plugin holding `file:write`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the plugin lacks `file:write` or copying fails.
    pub fn plugin_copy_folder(
        &self,
        plugin_id: &str,
        source_relative_path: &str,
        target_relative_path: &str,
    ) -> Result<CopiedFolderDto, CoreBridgeError> {
        self.mutate_core("plugin_copy_folder", |api| {
            api.plugin_copy_folder(plugin_id, source_relative_path, target_relative_path)
        })
        .map(CopiedFolderDto::from)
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

    /// Executes a structured, schema-aware vault query over the parallel read-only `SQLite` WAL pool.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the index is degraded or rebuilding,
    /// the query is invalid or exceeds resource bounds, or `SQLite` execution fails.
    pub fn query_vault(&self, query_dto: VaultQueryDto) -> Result<QueryResultDto, CoreBridgeError> {
        let query = query_dto.try_into_core()?;
        self.read_parallel(
            "query_vault",
            |read| read.query_vault(&query),
            |core| core.query_vault(&query),
        )
        .map(QueryResultDto::from)
    }

    /// Rebuilds the disposable `SQLite` index in a staging database off-lock and commits it atomically.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the vault switches mid-flight, or rebuilding fails.
    pub fn rebuild_index(&self) -> Result<IndexStatsDto, CoreBridgeError> {
        let _rebuild_guard = self.lock_index_rebuild();
        let prepared = self.mutate_core("begin_index_rebuild", CoreApi::begin_index_rebuild)?;
        let (stats, _health) =
            self.execute_prepared_index_rebuild(prepared, PreparedIndexRebuild::build_staging)?;
        Ok(IndexStatsDto::from(stats))
    }

    /// Repairs pending dirty `SQLite` index paths (single-file/prefix repair) or escalates to a full
    /// atomic staging rebuild off the [`CoreApi`] writer lock (`force_rebuild = true` always performs
    /// an off-lock full rebuild).
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, the vault switches mid-flight, or repair
    /// and fallback rebuild both fail.
    pub fn repair_index(
        &self,
        force_rebuild: bool,
    ) -> Result<IndexRepairReportDto, CoreBridgeError> {
        let _rebuild_guard = self.lock_index_rebuild();
        let plan = self.mutate_core("repair_index", |api| {
            let needs_off_lock_rebuild = if force_rebuild {
                true
            } else {
                let health = api.get_index_health()?;
                matches!(
                    health.status,
                    IndexHealthStatus::Degraded | IndexHealthStatus::Rebuilding
                ) || health.full_rebuild_required
            };
            if needs_off_lock_rebuild {
                api.begin_index_rebuild()
                    .map(IndexRepairPlan::OffLockRebuild)
            } else {
                api.repair_index(false).map(IndexRepairPlan::Completed)
            }
        })?;
        match plan {
            IndexRepairPlan::Completed(report) => Ok(IndexRepairReportDto::from(report)),
            IndexRepairPlan::OffLockRebuild(prepared) => {
                let (stats, health) = self.execute_prepared_index_rebuild(
                    prepared,
                    PreparedIndexRebuild::build_staging,
                )?;
                Ok(IndexRepairReportDto::from(IndexRepairReport {
                    action: IndexRepairAction::FullRebuild,
                    health,
                    repaired_paths: Vec::new(),
                    stats,
                }))
            }
        }
    }

    /// Removes one direct entity field enforcing `expected_revision` OCC and Layer 2 rulesets.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `expected_revision` is invalid or stale,
    /// the field is missing, or ruleset validation fails.
    pub fn remove_entity_field(
        &self,
        request_dto: RemoveEntityFieldRequestDto,
    ) -> Result<EntityMutationResultDto, CoreBridgeError> {
        let request = RemoveEntityFieldRequest::from(request_dto);
        self.mutate_core("remove_entity_field", |api| {
            api.remove_entity_field(&request)
        })
        .map(EntityMutationResultDto::from)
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
        self.save_entity_in_group(file_dto, expected_revision, None)
    }

    /// Saves a structured `.nom` entity AST (or previews inside a `dry_run` change group)
    /// enforcing `expected_revision` OCC and recording the step under optional `change_group_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when the change group rejects the step, `expected_revision` is
    /// invalid or stale, validation fails, or persistence fails.
    pub fn save_entity_in_group(
        &self,
        file_dto: NomFileDto,
        expected_revision: &str,
        change_group_id: Option<&str>,
    ) -> Result<EntityDetailDto, CoreBridgeError> {
        let file = file_dto.try_into_core()?;
        self.mutate_core("save_entity", |api| {
            api.save_entity_in_group(&file, expected_revision, change_group_id)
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

    /// Sets or updates a single direct entity field enforcing `expected_revision` OCC and Layer 2 rulesets.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `expected_revision` is invalid or stale,
    /// or validation/persistence fails.
    pub fn set_entity_field(
        &self,
        request_dto: SetEntityFieldRequestDto,
    ) -> Result<EntityMutationResultDto, CoreBridgeError> {
        let request = request_dto.try_into_core()?;
        self.mutate_core("set_entity_field", |api| api.set_entity_field(&request))
            .map(EntityMutationResultDto::from)
    }

    /// Updates targeted fields, children, or directive of one Top-Level Block enforcing `expected_revision` OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreBridgeError`] when no vault is open, `expected_revision` is invalid or stale,
    /// the block is missing, or validation/persistence fails.
    pub fn update_block(
        &self,
        request_dto: UpdateBlockRequestDto,
    ) -> Result<EntityMutationResultDto, CoreBridgeError> {
        let request = request_dto.try_into_core()?;
        self.mutate_core("update_block", |api| api.update_block(&request))
            .map(EntityMutationResultDto::from)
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

    /// Runs a prepared off-lock staging rebuild guarded by [`ActiveIndexRebuildGuard`] so panics
    /// or build failures always clear `in_flight_rebuilds` and update index health cleanly.
    fn execute_prepared_index_rebuild<F>(
        &self,
        prepared: PreparedIndexRebuild,
        build_staging: F,
    ) -> Result<(IndexStats, IndexHealthSnapshot), CoreBridgeError>
    where
        F: FnOnce(PreparedIndexRebuild) -> Result<BuiltIndexRebuild, CoreError>,
    {
        let vault_epoch = prepared.vault_epoch();
        let rebuild_id = prepared.rebuild_id();
        let mut guard = ActiveIndexRebuildGuard::new(self, vault_epoch, rebuild_id);
        let built = match build_staging(prepared) {
            Ok(built) => built,
            Err(error) => {
                let _ = self.mutate_core("fail_index_rebuild", |api| {
                    api.fail_index_rebuild_for_token(vault_epoch, rebuild_id, &error);
                    Ok(())
                });
                guard.disarm();
                return Err(CoreBridgeError::Core(error));
            }
        };
        let commit_result = self.mutate_core("commit_index_rebuild", |api| {
            let stats = api.commit_index_rebuild(built)?;
            let health = api.get_index_health()?;
            Ok((stats, health))
        });
        guard.disarm();
        commit_result
    }
}

/// RAII cleanup guard ensuring an off-lock index rebuild panic unwind clears `in_flight_rebuilds`
/// and transitions index health cleanly instead of stranding the vault in `Rebuilding`.
struct ActiveIndexRebuildGuard<'a> {
    armed: bool,
    bridge: &'a CoreBridge,
    rebuild_id: Option<u64>,
    vault_epoch: u64,
}

impl<'a> ActiveIndexRebuildGuard<'a> {
    const fn new(bridge: &'a CoreBridge, vault_epoch: u64, rebuild_id: Option<u64>) -> Self {
        Self {
            armed: true,
            bridge,
            rebuild_id,
            vault_epoch,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for ActiveIndexRebuildGuard<'_> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let error = CoreError::IndexFailure(Box::new(IoError::other(
            "Index rebuild aborted unexpectedly.",
        )));
        let _ = self.bridge.mutate_core("abort_index_rebuild", |api| {
            api.fail_index_rebuild_for_token(self.vault_epoch, self.rebuild_id, &error);
            Ok(())
        });
    }
}

/// Dispatch decision computed under one short [`CoreApi`] write lock inside [`CoreBridge::repair_index`].
enum IndexRepairPlan {
    Completed(IndexRepairReport),
    OffLockRebuild(PreparedIndexRebuild),
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::panic::{self, AssertUnwindSafe};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_core::{MutationSource, RuntimeMode};

    use super::*;

    static ENTITIES_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_entities_test_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = ENTITIES_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "stratomicon-bridge-entities-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ))
    }

    #[test]
    fn rebuild_index_panic_unwind_releases_rebuilding_state_and_allows_repair_recovery() {
        let vault_dir = unique_entities_test_vault("rebuild-panic-unwind");
        fs::create_dir_all(&vault_dir).expect("create temp vault dir");

        let bridge = CoreBridge::new(RuntimeMode::LocalVault, MutationSource::Ui);
        bridge
            .open_vault(vault_dir.to_str().expect("utf8 path"), false)
            .expect("open vault");
        let _ = bridge
            .create_entity(CreateEntityRequestDto {
                attributes: BTreeMap::new(),
                blocks: Vec::new(),
                directive: "note".to_owned(),
                fields: Vec::new(),
                relative_path: Some("Alpha.nom".to_owned()),
                title: "Alpha".to_owned(),
            })
            .expect("create Alpha");

        let prepared = bridge
            .mutate_core("begin_index_rebuild", CoreApi::begin_index_rebuild)
            .expect("begin index rebuild");
        assert_eq!(
            bridge
                .get_index_health()
                .expect("health while rebuilding")
                .status,
            "rebuilding"
        );

        let caught = panic::catch_unwind(AssertUnwindSafe(|| {
            let _ = bridge.execute_prepared_index_rebuild(prepared, |_| {
                panic::resume_unwind(Box::new("simulated off-lock index staging panic"))
            });
        }));
        assert!(caught.is_err(), "simulated staging panic must unwind");

        let health_after = bridge
            .get_index_health()
            .expect("health after staging panic");
        assert_eq!(
            health_after.status, "degraded",
            "RAII guard must clear in_flight_rebuilds and mark index degraded instead of stranding Rebuilding"
        );

        let report = bridge
            .repair_index(false)
            .expect("repair_index(false) must escalate off-lock and recover cleanly");
        assert_eq!(report.action, "full_rebuild");
        assert_eq!(report.health.status, "current");
        assert_eq!(report.stats.entity_count, 1);

        let rebuilt = bridge
            .rebuild_index()
            .expect("subsequent rebuild_index must succeed");
        assert_eq!(rebuilt.entity_count, 1);

        let _ = bridge.close_vault();
        let _ = fs::remove_dir_all(&vault_dir);
    }
}
