// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structural vault folder lifecycle operations (streamed recursive copy, create, delete, move,
//! and rename) executed through [`MutationCoordinator`].

use std::collections::BTreeSet;
use std::fs;
use std::io::ErrorKind;
use std::path::PathBuf;

use stratomicon_library::nom_base::{parse_nom_base_str, serialize_nom_base_with_indent};
use stratomicon_library::{
    compose_renamed_folder_relative_path, is_taggable_media_path, is_valid_folder_name,
    rewrite_relative_path_prefix, NomUtcTimestamp,
};
use stratomicon_plugin::has_nom_extension;
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::events::{CoreEvent, VaultFileChangeKind};
use crate::index_health::{DirtyLedgerScope, IndexHealthStatus};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::revision::Revision;
use crate::runtime::{RelativeFolderPath, RelativeNomPath, RelativeVaultPath};
use crate::storage::file_tags::inspect_vault_image_tags_on_disk;
use crate::storage::files::{
    CopiedFolder, DeletedFolder, FileStore, RenamedFolder, MAX_COPY_FOLDER_BYTES,
    MAX_VAULT_BINARY_BYTES,
};
use crate::storage::index::{prepare_entity_rows, IndexService, PreparedEntityRows};

use super::super::coordinator::MutationCoordinator;
use super::super::types::{
    IndexHealthObserver, MutationKind, ObservedRevision, PersistedStage, PreparedStage,
    RevisionCheck, RevisionGuard, Stage4Outcome, WithIndexStatus,
};
use super::CopiedEntityMeta;

/// Completed Stage 4 output for recursively copying a vault folder.
struct CopiedFolderOutput {
    copied: CopiedFolder,
    created_entities: Vec<(String, String, CopiedEntityMeta)>,
    created_non_nom_files: Vec<(String, String)>,
    created_subdirectories: Vec<String>,
}

impl WithIndexStatus for CopiedFolderOutput {
    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.copied.index_status = status;
    }
}

/// Completed Stage 4 output for creating a new contained vault folder.
struct CreatedFolderOutput {
    folder_path: String,
    folders: Vec<String>,
}

impl WithIndexStatus for CreatedFolderOutput {
    fn set_index_status(&mut self, _status: IndexHealthStatus) {}
}

/// Immutable formatting, validation, and byte-budget context for streaming Stage 3 folder copy.
struct FolderCopyStreamContext<'a> {
    indent_width: usize,
    max_copy_bytes: u64,
    now_utc: NomUtcTimestamp,
    rulesets: &'a CompiledRegistry,
}

/// Persisted Stage 3 entry for one copied valid `.nom` file carrying pre-extracted `SQLite` rows.
struct PersistedCopiedNomFile {
    meta: CopiedEntityMeta,
    prepared_rows: PreparedEntityRows,
    relative_path: String,
    revision: String,
}

/// Persisted Stage 3 payload for recursively copying a vault folder.
struct PersistedFolderCopy {
    copied_file_count: usize,
    created_non_nom_files: Vec<(String, String)>,
    created_subdirectories: Vec<String>,
    nom_files: Vec<PersistedCopiedNomFile>,
    source_folder: RelativeFolderPath,
    target_folder: RelativeFolderPath,
}

/// Persisted Stage 3 payload for renaming or moving a vault folder.
struct PersistedFolderRelocation {
    noop_folders: Option<Vec<String>>,
    planned_updates: Vec<(String, RelativeNomPath)>,
    previous_folders: Vec<String>,
    source_folder: RelativeFolderPath,
    target_folder: RelativeFolderPath,
}

/// Lightweight Stage 1 file plan entry holding only paths and pre-allocated Base62 IDs (zero bytes buffered).
enum PlannedFolderCopyFile {
    Nom {
        entity_id: String,
        source_absolute: PathBuf,
        target_nom: RelativeNomPath,
    },
    NonNom {
        source_absolute: PathBuf,
        target: RelativeVaultPath,
    },
}

/// Validated Stage 1 plan for recursively copying a vault folder without buffering file payloads.
struct PreparedFolderCopy {
    files: Vec<PlannedFolderCopyFile>,
    source_folder: RelativeFolderPath,
    subdirectories: Vec<RelativeFolderPath>,
    target_folder: RelativeFolderPath,
}

/// Validated Stage 1 plan for renaming or moving a vault folder.
enum PreparedFolderRelocation {
    NoOp {
        folders: Vec<String>,
        source_folder: RelativeFolderPath,
        target_folder: RelativeFolderPath,
    },
    Relocate {
        current_folders: Vec<String>,
        is_move: bool,
        planned_updates: Vec<(String, RelativeNomPath)>,
        source_folder: RelativeFolderPath,
        target_folder: RelativeFolderPath,
    },
}

impl<R: RevisionGuard, H: IndexHealthObserver> MutationCoordinator<'_, R, H> {
    /// Recursively copies a vault folder to `target_relative_path` through the five-stage pipeline,
    /// planning paths and fresh Base62 entity IDs in Stage 1 without buffering payloads in RAM,
    /// streaming each file one-by-one in Stage 3 with compact [`PreparedEntityRows`] extraction,
    /// and indexing them in Stage 4.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when paths are invalid/excluded, copying into self/descendant, source
    /// is missing, target collides, symlinks appear, bounds are exceeded, or I/O fails.
    pub(crate) fn copy_folder(
        &mut self,
        source_relative_path: &str,
        target_relative_path: &str,
        indent_width: usize,
    ) -> Result<CopiedFolder, CoreError> {
        self.copy_folder_with_policy(
            source_relative_path,
            target_relative_path,
            indent_width,
            MAX_COPY_FOLDER_BYTES,
            |files, target_folder| files.delete_folder(target_folder, true),
        )
    }

    /// Creates a new non-hidden folder inside the open vault through the five-stage pipeline.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the folder path is unsafe, symlinked, already exists, or creation fails.
    pub(crate) fn create_folder(&mut self, relative_path: &str) -> Result<Vec<String>, CoreError> {
        let parsed_folder = RelativeFolderPath::parse(relative_path)?;
        let check = RevisionCheck::MustNotExist;
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, _index, _rulesets| {
                let normalized_folder =
                    files.canonicalize_existing_target_folder_parent(&parsed_folder)?;
                let exists = files.verify_create_folder_parent_and_exists(&normalized_folder)?;
                let observed = if exists {
                    ObservedRevision::ExistingNonRegular
                } else {
                    ObservedRevision::absent()
                };
                Ok(PreparedStage::new(
                    normalized_folder.as_str().to_owned(),
                    observed,
                    normalized_folder,
                ))
            },
            |files, folder_path| {
                files.create_folder(&folder_path)?;
                Ok(PersistedStage::committed(folder_path))
            },
            |files, _index, _rulesets, folder_path| {
                let folder_str = folder_path.as_str().to_owned();
                let folders = files
                    .discover_folders()
                    .unwrap_or_else(|_| best_effort_folders_with_created(files, &folder_str));
                Stage4Outcome::Synced(CreatedFolderOutput {
                    folder_path: folder_str,
                    folders,
                })
            },
            |sink, created| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "folder.create",
                    None,
                    |fields| {
                        fields.insert("path".to_owned(), created.folder_path.clone());
                    },
                );
                sink.emit(CoreEvent::FolderCreated {
                    relative_path: created.folder_path.clone(),
                });
            },
        )?;
        Ok(output.folders)
    }

    /// Deletes a contained folder inside the open vault through the five-stage pipeline, cleaning up
    /// indexed descendant `.nom` entities and emitting [`CoreEvent::FolderDeleted`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the folder is invalid, missing, non-empty (when `!recursive`), or fails.
    pub(crate) fn delete_folder(
        &mut self,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolder, CoreError> {
        let check = RevisionCheck::FolderMutation;
        self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, _index, _rulesets| {
                let requested_folder = RelativeFolderPath::parse(relative_path)?;
                let folder = files.resolve_canonical_folder_relative_path(&requested_folder)?;
                files.verify_delete_folder_preconditions(&folder, recursive)?;
                let target_path = folder.as_str().to_owned();
                Ok(PreparedStage::new(
                    target_path.clone(),
                    ObservedRevision::ExistingNonRegular,
                    folder,
                )
                .with_dirty_scope(DirtyLedgerScope::FolderPrefix(target_path)))
            },
            |files, folder| {
                files.delete_folder(&folder, recursive)?;
                Ok(PersistedStage::committed(folder))
            },
            |files, index, _rulesets, folder| {
                let relative_path = folder.as_str().to_owned();
                let delete_result = index.delete_entities_in_folder(folder.as_str());
                let tag_delete_result = if delete_result.is_ok() && !index.is_degraded() {
                    index.delete_vault_file_tags_under_folder(folder.as_str())
                } else {
                    Ok(())
                };
                let folders = files
                    .discover_folders()
                    .unwrap_or_else(|_| files.discover_folders_best_effort());
                match (delete_result, tag_delete_result) {
                    (Ok(deleted_entity_count), Ok(())) => Stage4Outcome::Synced(DeletedFolder {
                        deleted_entity_count,
                        folders,
                        index_status: index.health_status(),
                        relative_path,
                    }),
                    (Err(error), _) => Stage4Outcome::CommittedWithIndexError {
                        error,
                        output: DeletedFolder {
                            deleted_entity_count: 0,
                            folders,
                            index_status: IndexHealthStatus::Dirty,
                            relative_path,
                        },
                    },
                    (Ok(deleted_entity_count), Err(error)) => {
                        Stage4Outcome::CommittedWithIndexError {
                            error,
                            output: DeletedFolder {
                                deleted_entity_count,
                                folders,
                                index_status: IndexHealthStatus::Dirty,
                                relative_path,
                            },
                        }
                    }
                }
            },
            |sink, deleted| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "folder.delete",
                    None,
                    |fields| {
                        fields.insert("path".to_owned(), deleted.relative_path.clone());
                        fields.insert("recursive".to_owned(), recursive.to_string());
                        fields.insert(
                            "deleted_entities".to_owned(),
                            deleted.deleted_entity_count.to_string(),
                        );
                    },
                );
                sink.emit(CoreEvent::FolderDeleted {
                    relative_path: deleted.relative_path.clone(),
                });
            },
        )
    }

    /// Moves a vault folder to `new_relative_path` through the five-stage pipeline, updating indexed
    /// descendant `.nom` paths atomically with disk rollback on index failure.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path, move into self, collision, or disk/index failure.
    pub(crate) fn move_folder(
        &mut self,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolder, CoreError> {
        let source_folder = RelativeFolderPath::parse(old_relative_path)?;
        let target_folder = RelativeFolderPath::parse(new_relative_path)?;
        self.relocate_folder(&source_folder, &target_folder, true, "folder.move")
    }

    /// Renames a folder in place inside the open vault through the five-stage pipeline, updating
    /// indexed descendant `.nom` paths atomically with disk rollback on index failure.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid folder path/name, collision, or disk/index failure.
    pub(crate) fn rename_folder(
        &mut self,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolder, CoreError> {
        let requested_source = RelativeFolderPath::parse(old_relative_path)?;
        let trimmed_name = new_name.trim();
        if !is_valid_folder_name(trimmed_name) {
            return Err(CoreError::InvalidFolderName);
        }
        let source_folder = match self
            .files()
            .resolve_canonical_folder_relative_path(&requested_source)
        {
            Ok(resolved) => resolved,
            Err(CoreError::FolderNotFound) => requested_source,
            Err(error) => return Err(error),
        };
        let target_raw = compose_renamed_folder_relative_path(source_folder.as_str(), trimmed_name)
            .ok_or(CoreError::InvalidFolderName)?;
        let target_folder =
            RelativeFolderPath::parse(&target_raw).map_err(|_| CoreError::InvalidFolderName)?;
        self.relocate_folder(&source_folder, &target_folder, false, "folder.rename")
    }

    /// Parameterized recursive folder copy enforcing `max_copy_bytes` during Stage 3 streaming and
    /// inspecting `rollback_cleanup` + on-disk existence on mid-copy failure.
    fn copy_folder_with_policy<CleanupFn>(
        &mut self,
        source_relative_path: &str,
        target_relative_path: &str,
        indent_width: usize,
        max_copy_bytes: u64,
        rollback_cleanup: CleanupFn,
    ) -> Result<CopiedFolder, CoreError>
    where
        CleanupFn: FnOnce(&FileStore, &RelativeFolderPath) -> Result<(), CoreError>,
    {
        let check = RevisionCheck::FolderMutation;
        let now_utc = self.now_utc();
        let rulesets = self.rulesets();
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, index, _rulesets| {
                let parsed_source = RelativeFolderPath::parse(source_relative_path)?;
                let parsed_target = RelativeFolderPath::parse(target_relative_path)?;
                let source_folder = files.resolve_canonical_folder_relative_path(&parsed_source)?;
                let target_folder =
                    files.canonicalize_existing_target_folder_parent(&parsed_target)?;
                files.verify_folder_copy_preconditions(&source_folder, &target_folder)?;

                let discovered = files.collect_folder_copy_plan(&source_folder, &target_folder)?;
                let mut subdirectories = Vec::with_capacity(discovered.subdirectories.len());
                for subdir in discovered.subdirectories {
                    subdirectories.push(RelativeFolderPath::parse(&subdir)?);
                }

                let mut planned_files = Vec::with_capacity(discovered.files.len());
                let mut allocated_ids: BTreeSet<String> = BTreeSet::new();

                for entry in discovered.files {
                    let target_vault = RelativeVaultPath::parse(&entry.target_relative)?;
                    if has_nom_extension(target_vault.as_str()) {
                        let target_nom = RelativeNomPath::parse(target_vault.as_str())?;
                        let entity_id = allocate_batch_unique_entity_id(index, &mut allocated_ids)?;
                        planned_files.push(PlannedFolderCopyFile::Nom {
                            entity_id,
                            source_absolute: entry.source_absolute,
                            target_nom,
                        });
                    } else {
                        planned_files.push(PlannedFolderCopyFile::NonNom {
                            source_absolute: entry.source_absolute,
                            target: target_vault,
                        });
                    }
                }

                let target_path = target_folder.as_str().to_owned();
                Ok(PreparedStage::new(
                    target_path.clone(),
                    ObservedRevision::ExistingNonRegular,
                    PreparedFolderCopy {
                        files: planned_files,
                        source_folder,
                        subdirectories,
                        target_folder,
                    },
                )
                .with_dirty_scope(DirtyLedgerScope::FolderPrefix(target_path)))
            },
            |files, prepared| {
                files.prepare_folder_copy_for_write(
                    &prepared.source_folder,
                    &prepared.target_folder,
                )?;
                files.create_folder(&prepared.target_folder)?;

                let rollback_target = prepared.target_folder.clone();
                let stream_context = FolderCopyStreamContext {
                    indent_width,
                    max_copy_bytes,
                    now_utc,
                    rulesets,
                };
                match persist_copied_folder_contents(files, &stream_context, prepared) {
                    Ok(persisted) => Ok(PersistedStage::committed(persisted)),
                    Err(error) => {
                        let cleanup_result = rollback_cleanup(files, &rollback_target);
                        finalize_failed_folder_copy(files, &rollback_target, error, &cleanup_result)
                    }
                }
            },
            |files, index, _rulesets, persisted| {
                let PersistedFolderCopy {
                    copied_file_count,
                    created_non_nom_files,
                    created_subdirectories,
                    nom_files,
                    source_folder,
                    target_folder,
                } = persisted;
                let mut copied_entity_count: usize = 0;
                let mut created_entities = Vec::with_capacity(nom_files.len());
                let mut index_error: Option<CoreError> = None;

                for nom_file in nom_files {
                    if index_error.is_none() {
                        match index.upsert_prepared_entity(&nom_file.prepared_rows) {
                            Ok(()) => {
                                copied_entity_count = copied_entity_count.saturating_add(1);
                            }
                            Err(error) => {
                                index_error = Some(error);
                            }
                        }
                    }
                    created_entities.push((
                        nom_file.relative_path,
                        nom_file.revision,
                        nom_file.meta,
                    ));
                }

                if index_error.is_none() && !index.is_degraded() {
                    for (copied_path, _) in &created_non_nom_files {
                        if is_taggable_media_path(copied_path) {
                            if let Ok(prepared) =
                                inspect_vault_image_tags_on_disk(files, copied_path)
                            {
                                if let Err(error) = index.upsert_vault_file_tags(&prepared) {
                                    index_error = Some(error);
                                    break;
                                }
                            }
                        }
                    }
                }

                let folders = files.discover_folders().unwrap_or_else(|_| {
                    best_effort_folders_with_created(files, target_folder.as_str())
                });
                let copied = CopiedFolder {
                    copied_entity_count,
                    copied_file_count,
                    folders,
                    index_status: if let Some(ref error) = index_error {
                        if matches!(error, CoreError::IndexDegraded) {
                            IndexHealthStatus::Degraded
                        } else {
                            IndexHealthStatus::Dirty
                        }
                    } else {
                        index.health_status()
                    },
                    new_relative_path: target_folder.as_str().to_owned(),
                    old_relative_path: source_folder.as_str().to_owned(),
                };
                let stage_output = CopiedFolderOutput {
                    copied,
                    created_entities,
                    created_non_nom_files,
                    created_subdirectories,
                };
                match index_error {
                    None => Stage4Outcome::Synced(stage_output),
                    Some(error) => Stage4Outcome::CommittedWithIndexError {
                        error,
                        output: stage_output,
                    },
                }
            },
            |sink, output| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "folder.copy",
                    None,
                    |fields| {
                        fields.insert(
                            "source_path".to_owned(),
                            output.copied.old_relative_path.clone(),
                        );
                        fields.insert(
                            "target_path".to_owned(),
                            output.copied.new_relative_path.clone(),
                        );
                        fields.insert(
                            "copied_files".to_owned(),
                            output.copied.copied_file_count.to_string(),
                        );
                        fields.insert(
                            "copied_entities".to_owned(),
                            output.copied.copied_entity_count.to_string(),
                        );
                    },
                );
                sink.emit(CoreEvent::FolderCreated {
                    relative_path: output.copied.new_relative_path.clone(),
                });
                for subdir in &output.created_subdirectories {
                    sink.emit(CoreEvent::FolderCreated {
                        relative_path: subdir.clone(),
                    });
                }
                for (relative_path, revision, meta) in &output.created_entities {
                    sink.emit(CoreEvent::EntityCreated {
                        block_count: Some(meta.block_count),
                        entity_directive: meta.entity_directive.clone(),
                        entity_id: meta.entity_id.clone(),
                        modified: Some(meta.modified.clone()),
                        relative_path: relative_path.clone(),
                        revision: Some(revision.clone()),
                        title: meta.title.clone(),
                    });
                }
                for (relative_path, revision) in &output.created_non_nom_files {
                    sink.emit(CoreEvent::VaultFileChanged {
                        change_kind: VaultFileChangeKind::Created,
                        relative_path: relative_path.clone(),
                        revision: Some(revision.clone()),
                    });
                }
            },
        )?;
        Ok(output.copied)
    }

    /// Shared five-stage folder move/rename implementation preserving the Stage 3 disk commit point
    /// and recording both folder prefixes in the recovery ledger if `SQLite` updates fail.
    fn relocate_folder(
        &mut self,
        source_folder: &RelativeFolderPath,
        target_folder: &RelativeFolderPath,
        is_move: bool,
        log_event_name: &'static str,
    ) -> Result<RenamedFolder, CoreError> {
        let check = RevisionCheck::FolderMutation;
        self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, index, _rulesets| {
                let effective_source =
                    match files.resolve_canonical_folder_relative_path(source_folder) {
                        Ok(resolved) => resolved,
                        Err(CoreError::FolderNotFound) => source_folder.clone(),
                        Err(error) => return Err(error),
                    };
                let effective_target = if is_move {
                    files.canonicalize_existing_target_folder_parent(target_folder)?
                } else {
                    target_folder.clone()
                };
                if is_move {
                    files.verify_folder_move_preconditions(&effective_source, &effective_target)?;
                } else {
                    let _ = files.prepare_folder_rename(&effective_source, &effective_target)?;
                }
                let target_path = effective_target.as_str().to_owned();
                if effective_source == effective_target {
                    let folders = files.discover_folders()?;
                    return Ok(PreparedStage::new(
                        target_path,
                        ObservedRevision::ExistingNonRegular,
                        PreparedFolderRelocation::NoOp {
                            folders,
                            source_folder: effective_source,
                            target_folder: effective_target,
                        },
                    ));
                }

                let current_folders = files.discover_folders()?;
                FileStore::validate_descendant_folder_paths(
                    &current_folders,
                    effective_source.as_str(),
                    effective_target.as_str(),
                )?;
                let planned_updates = match index
                    .plan_folder_prefix_rename(effective_source.as_str(), effective_target.as_str())
                {
                    Ok(updates) => updates,
                    Err(CoreError::IndexDegraded) => Vec::new(),
                    Err(error) => return Err(error),
                };
                let dirty_scope = DirtyLedgerScope::FolderPrefixes(
                    effective_source.as_str().to_owned(),
                    effective_target.as_str().to_owned(),
                );
                Ok(PreparedStage::new(
                    target_path,
                    ObservedRevision::ExistingNonRegular,
                    PreparedFolderRelocation::Relocate {
                        current_folders,
                        is_move,
                        planned_updates,
                        source_folder: effective_source,
                        target_folder: effective_target,
                    },
                )
                .with_dirty_scope(dirty_scope))
            },
            |files, prepared| match prepared {
                PreparedFolderRelocation::NoOp {
                    folders,
                    source_folder,
                    target_folder,
                } => Ok(PersistedStage::no_disk_commit(PersistedFolderRelocation {
                    noop_folders: Some(folders),
                    planned_updates: Vec::new(),
                    previous_folders: Vec::new(),
                    source_folder,
                    target_folder,
                })),
                PreparedFolderRelocation::Relocate {
                    current_folders,
                    is_move,
                    planned_updates,
                    source_folder,
                    target_folder,
                } => {
                    let resolved = if is_move {
                        files.prepare_folder_move_for_write(&source_folder, &target_folder)?
                    } else {
                        files.prepare_folder_rename(&source_folder, &target_folder)?
                    };
                    files.rename_folder_on_disk(&resolved)?;
                    Ok(PersistedStage::committed(PersistedFolderRelocation {
                        noop_folders: None,
                        planned_updates,
                        previous_folders: current_folders,
                        source_folder,
                        target_folder,
                    }))
                }
            },
            |files, index, rulesets, persisted| {
                let PersistedFolderRelocation {
                    noop_folders,
                    planned_updates,
                    previous_folders,
                    source_folder,
                    target_folder,
                } = persisted;
                if let Some(folders) = noop_folders {
                    return Stage4Outcome::Synced(RenamedFolder {
                        folders,
                        index_status: index.health_status(),
                        moved_entity_count: 0,
                        new_relative_path: target_folder.as_str().to_owned(),
                        old_relative_path: source_folder.as_str().to_owned(),
                    });
                }
                let used_reconcile = !index.is_degraded()
                    && index.has_dirty_overlap_for_folder_relocation(
                        source_folder.as_str(),
                        target_folder.as_str(),
                    );
                let index_update_result = if index.is_degraded() {
                    Err(CoreError::IndexDegraded)
                } else if used_reconcile {
                    index.reconcile_folder_relocation(&source_folder, &target_folder, rulesets)
                } else {
                    index
                        .apply_folder_prefix_rename(&planned_updates)
                        .map(|()| planned_updates.len())
                };
                let tag_rename_result =
                    if index_update_result.is_ok() && !index.is_degraded() && !used_reconcile {
                        index.rename_vault_file_tags_folder(
                            source_folder.as_str(),
                            target_folder.as_str(),
                        )
                    } else {
                        Ok(())
                    };
                let folders = files.discover_folders().unwrap_or_else(|_| {
                    derive_relocated_folders(
                        &previous_folders,
                        source_folder.as_str(),
                        target_folder.as_str(),
                    )
                });
                match (index_update_result, tag_rename_result) {
                    (Ok(moved_entity_count), Ok(())) => Stage4Outcome::Synced(RenamedFolder {
                        folders,
                        index_status: index.health_status(),
                        moved_entity_count,
                        new_relative_path: target_folder.as_str().to_owned(),
                        old_relative_path: source_folder.as_str().to_owned(),
                    }),
                    (Err(error), _) => {
                        let status = if matches!(error, CoreError::IndexDegraded) {
                            IndexHealthStatus::Degraded
                        } else {
                            IndexHealthStatus::Dirty
                        };
                        Stage4Outcome::CommittedWithIndexError {
                            error,
                            output: RenamedFolder {
                                folders,
                                index_status: status,
                                moved_entity_count: 0,
                                new_relative_path: target_folder.as_str().to_owned(),
                                old_relative_path: source_folder.as_str().to_owned(),
                            },
                        }
                    }
                    (Ok(moved_entity_count), Err(error)) => {
                        Stage4Outcome::CommittedWithIndexError {
                            error,
                            output: RenamedFolder {
                                folders,
                                index_status: IndexHealthStatus::Dirty,
                                moved_entity_count,
                                new_relative_path: target_folder.as_str().to_owned(),
                                old_relative_path: source_folder.as_str().to_owned(),
                            },
                        }
                    }
                }
            },
            |sink, renamed| {
                if renamed.old_relative_path == renamed.new_relative_path {
                    return;
                }
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    log_event_name,
                    None,
                    |fields| {
                        fields.insert("old_path".to_owned(), renamed.old_relative_path.clone());
                        fields.insert("new_path".to_owned(), renamed.new_relative_path.clone());
                        fields.insert(
                            "moved_entities".to_owned(),
                            renamed.moved_entity_count.to_string(),
                        );
                    },
                );
                sink.emit(CoreEvent::FolderRenamed {
                    new_relative_path: renamed.new_relative_path.clone(),
                    old_relative_path: renamed.old_relative_path.clone(),
                });
            },
        )
    }
}

/// Allocates a Base62 entity ID unique against both `SQLite` and already-allocated IDs in this batch.
fn allocate_batch_unique_entity_id(
    index: &IndexService,
    allocated_ids: &mut BTreeSet<String>,
) -> Result<String, CoreError> {
    for _ in 0..32 {
        let candidate = index.allocate_unique_entity_id()?;
        if allocated_ids.insert(candidate.clone()) {
            return Ok(candidate);
        }
    }
    Err(CoreError::DuplicateEntityId)
}

/// Builds a best-effort sorted folder list guaranteeing `created_folder` and its ancestor prefixes
/// appear when full folder discovery failed after Stage 3 already created the directory on disk.
fn best_effort_folders_with_created(files: &FileStore, created_folder: &str) -> Vec<String> {
    let mut folders: BTreeSet<String> = files.discover_folders_best_effort().into_iter().collect();
    insert_folder_and_ancestors(&mut folders, created_folder);
    folders.into_iter().collect()
}

/// Derives the post-relocation sorted folder list from Stage 1's snapshot when post-commit
/// `discover_folders()` fails (for example due to unrelated unreadable dirs or folder bounds).
fn derive_relocated_folders(
    previous_folders: &[String],
    source_folder: &str,
    target_folder: &str,
) -> Vec<String> {
    let mut derived = BTreeSet::new();
    for folder in previous_folders {
        if let Some(rewritten) = rewrite_relative_path_prefix(folder, source_folder, target_folder)
        {
            derived.insert(rewritten);
        } else {
            derived.insert(folder.clone());
        }
    }
    insert_folder_and_ancestors(&mut derived, target_folder);
    derived.into_iter().collect()
}

/// Enforces `max_copy_bytes` on cumulative streamed bytes during recursive folder copying.
fn ensure_copy_folder_byte_budget(total_bytes: u64, max_copy_bytes: u64) -> Result<(), CoreError> {
    if total_bytes > max_copy_bytes {
        return Err(CoreError::BinaryFileTooLarge {
            length: usize::try_from(total_bytes).unwrap_or(usize::MAX),
            max_length: usize::try_from(max_copy_bytes).unwrap_or(usize::MAX),
        });
    }
    Ok(())
}

/// Inspects rollback deletion status and on-disk target existence after a mid-copy Stage 3 failure.
///
/// If cleanup fails or uncleaned leftovers remain on disk, returns
/// [`PersistedStage::AbortedWithDirtyLeftovers`] so the coordinator keeps `FolderPrefix` dirty in
/// the durable recovery ledger instead of rolling back the pending ledger marker.
fn finalize_failed_folder_copy(
    files: &FileStore,
    target_folder: &RelativeFolderPath,
    error: CoreError,
    cleanup_result: &Result<(), CoreError>,
) -> Result<PersistedStage<PersistedFolderCopy>, CoreError> {
    let cleanup_failed = matches!(
        cleanup_result,
        Err(cleanup_error) if !matches!(cleanup_error, CoreError::FolderNotFound)
    );
    let target_still_exists = target_folder_exists_or_unverifiable(files, target_folder);
    if cleanup_failed || target_still_exists {
        return Ok(PersistedStage::aborted_with_dirty_leftovers(error));
    }
    Err(error)
}

/// Inserts `folder_path` and every non-empty ancestor folder prefix into `target`.
fn insert_folder_and_ancestors(target: &mut BTreeSet<String>, folder_path: &str) {
    let mut prefix = String::new();
    for segment in folder_path.split('/') {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(segment);
        target.insert(prefix.clone());
    }
}

/// Streams planned subdirectories and files one-by-one into an empty target folder, enforcing
/// cumulative `max_copy_bytes` and pre-extracting compact [`PreparedEntityRows`] per `.nom` file
/// so raw buffers and parsed ASTs drop immediately after each file.
fn persist_copied_folder_contents(
    files: &FileStore,
    context: &FolderCopyStreamContext<'_>,
    prepared: PreparedFolderCopy,
) -> Result<PersistedFolderCopy, CoreError> {
    let PreparedFolderCopy {
        files: planned_files,
        source_folder,
        subdirectories,
        target_folder,
    } = prepared;

    let mut created_subdirectories = Vec::with_capacity(subdirectories.len());
    for subdir in &subdirectories {
        files.create_folder(subdir)?;
        created_subdirectories.push(subdir.as_str().to_owned());
    }

    let copied_file_count = planned_files.len();
    let mut nom_files = Vec::new();
    let mut created_non_nom_files = Vec::new();
    let mut cumulative_bytes: u64 = 0;

    for file_plan in planned_files {
        match file_plan {
            PlannedFolderCopyFile::Nom {
                entity_id,
                source_absolute,
                target_nom,
            } => {
                let raw_source = FileStore::read_bounded_nom_at(&source_absolute)?;
                cumulative_bytes = cumulative_bytes
                    .saturating_add(u64::try_from(raw_source.len()).unwrap_or(u64::MAX));
                ensure_copy_folder_byte_budget(cumulative_bytes, context.max_copy_bytes)?;

                if let Ok(mut parsed) = parse_nom_base_str(&raw_source) {
                    parsed.entity.id.clone_from(&entity_id);
                    parsed.entity.modified = context.now_utc;
                    let formatted = serialize_nom_base_with_indent(&parsed, context.indent_width)?;
                    let target_absolute =
                        files.prepare_create_target_for_write(target_nom.as_str())?;
                    let stat = files.write_nom_atomically_new(&target_absolute, &formatted)?;
                    let revision = Revision::from_bytes(formatted.as_bytes()).into_string();
                    let prepared_rows = prepare_entity_rows(
                        &target_nom,
                        &parsed,
                        context.rulesets,
                        stat,
                        &revision,
                    );
                    let meta = CopiedEntityMeta {
                        block_count: parsed.entity.blocks.len(),
                        entity_directive: parsed.entity.directive.clone(),
                        entity_id,
                        modified: parsed.entity.modified.to_string(),
                        title: target_nom.title().to_owned(),
                    };
                    nom_files.push(PersistedCopiedNomFile {
                        meta,
                        prepared_rows,
                        relative_path: target_nom.as_str().to_owned(),
                        revision,
                    });
                } else {
                    let target_absolute =
                        files.prepare_create_target_for_write(target_nom.as_str())?;
                    let _ = files.write_nom_atomically_new(&target_absolute, &raw_source)?;
                    let revision = Revision::from_bytes(raw_source.as_bytes()).into_string();
                    created_non_nom_files.push((target_nom.as_str().to_owned(), revision));
                }
            }
            PlannedFolderCopyFile::NonNom {
                source_absolute,
                target,
            } => {
                let bytes =
                    FileStore::read_bounded_binary_bytes(&source_absolute, MAX_VAULT_BINARY_BYTES)?;
                cumulative_bytes =
                    cumulative_bytes.saturating_add(u64::try_from(bytes.len()).unwrap_or(u64::MAX));
                ensure_copy_folder_byte_budget(cumulative_bytes, context.max_copy_bytes)?;

                let target_absolute = files.prepare_create_target_for_write(target.as_str())?;
                files.write_copied_bytes_atomically_new(&target_absolute, &bytes)?;
                let revision = Revision::from_bytes(&bytes).into_string();
                created_non_nom_files.push((target.as_str().to_owned(), revision));
            }
        }
    }

    Ok(PersistedFolderCopy {
        copied_file_count,
        created_non_nom_files,
        created_subdirectories,
        nom_files,
        source_folder,
        target_folder,
    })
}

/// Returns `true` when `target_folder` still exists on disk or cannot be confirmed absent.
fn target_folder_exists_or_unverifiable(
    files: &FileStore,
    target_folder: &RelativeFolderPath,
) -> bool {
    let target_path = files.root_directory().join(target_folder.as_str());
    match fs::symlink_metadata(&target_path) {
        Ok(_) => true,
        Err(io_error) => io_error.kind() != ErrorKind::NotFound,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::io::ErrorKind;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use stratomicon_ruleset::CompiledRegistry;

    use crate::error::CoreError;
    use crate::events::{CoreEvent, CoreEventEnvelope, EventBus, EventReplay, MutationSource};
    use crate::index_health::{IndexHealthStatus, INDEX_RECOVERY_LEDGER_FILE_NAME};
    use crate::logging::{LogLevel, LogStore};
    use crate::nom::CreateEntityRequest;
    use crate::storage::index::EntityFilter;
    use crate::storage::vault::OpenVault;

    use super::super::super::coordinator::MutationCoordinator;
    use super::super::super::types::MutationOrigin;

    static TEST_VAULT_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_vault(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| duration.as_nanos());
        let sequence = TEST_VAULT_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "stratomicon-folder-ops-{label}-{}-{nanos}-{sequence}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("temp vault dir");
        dir
    }

    fn events_since(bus: &EventBus, last_seq: u64) -> Result<Vec<CoreEventEnvelope>, &'static str> {
        match bus.events_since(last_seq) {
            EventReplay::Events(items) => Ok(items),
            EventReplay::ResyncRequired { reason, .. } => Err(reason),
        }
    }

    #[test]
    fn streamed_folder_copy_assigns_unique_ids_indexes_via_prepared_rows_and_cleans_up_on_byte_cap()
    {
        let vault_dir = unique_temp_vault("streamed-copy-budget");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        let one = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: Vec::new(),
                relative_path: Some("Src/One.nom".to_owned()),
                title: "One".to_owned(),
            },
            4,
            30,
        )
        .expect("create Src/One.nom");
        let two = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: Vec::new(),
                relative_path: Some("Src/Sub/Two.nom".to_owned()),
                title: "Two".to_owned(),
            },
            4,
            30,
        )
        .expect("create Src/Sub/Two.nom");
        fs::write(vault_dir.join("Src/Broken.nom"), "not valid nom {{{")
            .expect("write Src/Broken.nom");
        fs::write(vault_dir.join("Src/Sub/blob.bin"), vec![0xAB; 512])
            .expect("write Src/Sub/blob.bin");

        let copied = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .copy_folder_with_policy("Src", "Cloned", 4, 8_192, |files, target| {
            files.delete_folder(target, true)
        })
        .expect("streamed copy within budget must succeed");

        assert_eq!(copied.copied_file_count, 4);
        assert_eq!(copied.copied_entity_count, 2);
        assert_eq!(copied.index_status, IndexHealthStatus::Current);

        let entities = open_vault
            .index()
            .list_entities(&EntityFilter::default())
            .expect("list entities");
        assert_eq!(entities.len(), 4);
        let cloned_one = entities
            .iter()
            .find(|entity| entity.relative_path == "Cloned/One.nom")
            .expect("Cloned/One.nom indexed");
        let cloned_two = entities
            .iter()
            .find(|entity| entity.relative_path == "Cloned/Sub/Two.nom")
            .expect("Cloned/Sub/Two.nom indexed");
        assert_ne!(cloned_one.id, one.file.entity.id);
        assert_ne!(cloned_two.id, two.file.entity.id);
        assert_ne!(cloned_one.id, cloned_two.id);
        assert_eq!(
            fs::read(vault_dir.join("Cloned/Sub/blob.bin")).expect("read blob"),
            vec![0xAB; 512]
        );

        // Streamed byte budget exceeded mid-copy: aborts with BinaryFileTooLarge and cleans up target.
        let one_len = u64::try_from(one.raw_nom.len()).unwrap_or(64);
        let tight_budget = one_len.saturating_add(16);
        let over_budget = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .copy_folder_with_policy("Src", "TooBig", 4, tight_budget, |files, target| {
            files.delete_folder(target, true)
        });
        assert!(
            matches!(over_budget, Err(CoreError::BinaryFileTooLarge { .. })),
            "expected BinaryFileTooLarge on mid-stream budget exceed, got: {over_budget:?}"
        );
        assert!(
            !vault_dir.join("TooBig").exists(),
            "successful rollback must remove partial target folder"
        );
        assert_eq!(
            open_vault.index().health_status(),
            IndexHealthStatus::Current,
            "clean rollback must leave index Current"
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn failed_folder_copy_rollback_or_leftovers_keep_prefix_dirty_in_recovery_ledger() {
        let vault_dir = unique_temp_vault("partial-rollback-dirty-ledger");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        logger.configure_from_settings(true, LogLevel::Debug, true);

        let first = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .create_entity(
            &CreateEntityRequest {
                attributes: BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: Vec::new(),
                relative_path: Some("Src/Alpha.nom".to_owned()),
                title: "Alpha".to_owned(),
            },
            4,
            30,
        )
        .expect("create Src/Alpha.nom");
        fs::write(vault_dir.join("Src/Large.bin"), vec![0xCD; 512]).expect("write Src/Large.bin");

        let seq_before = events.current_seq();
        let tight_budget = u64::try_from(first.raw_nom.len())
            .unwrap_or(64)
            .saturating_add(16);

        // Case 1: Rollback delete returns an I/O error leaving partial target on disk.
        let failed = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .copy_folder_with_policy(
            "Src",
            "LeftoverErr",
            4,
            tight_budget,
            |_files, _target| {
                Err(CoreError::Io(std::io::Error::new(
                    ErrorKind::PermissionDenied,
                    "simulated rollback failure",
                )))
            },
        );
        assert!(matches!(failed, Err(CoreError::BinaryFileTooLarge { .. })));
        assert!(
            vault_dir.join("LeftoverErr/Alpha.nom").exists(),
            "first streamed file must exist as leftover on disk"
        );

        let health = open_vault.index().health_snapshot();
        assert_eq!(health.status, IndexHealthStatus::Dirty);
        assert!(
            health
                .dirty_prefixes
                .iter()
                .any(|prefix| prefix == "LeftoverErr"),
            "failed rollback must retain FolderPrefix in dirty_prefixes: {:?}",
            health.dirty_prefixes
        );

        let ledger = fs::read_to_string(
            vault_dir
                .join(".stratomicon")
                .join(INDEX_RECOVERY_LEDGER_FILE_NAME),
        )
        .expect("read recovery ledger");
        assert!(ledger.contains("LeftoverErr"));

        let emitted = events_since(&events, seq_before).expect("event replay without resync");
        assert!(emitted.iter().any(|env| matches!(
            &env.event,
            CoreEvent::IndexHealthChanged { health }
                if health.status == IndexHealthStatus::Dirty
                    && health.dirty_prefixes.iter().any(|prefix| prefix == "LeftoverErr")
        )));

        // Case 2: Even if rollback closure reports Ok(()), lingering target directory on disk keeps prefix dirty.
        let silent_leftover = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .copy_folder_with_policy(
            "Src",
            "LeftoverSilent",
            4,
            tight_budget,
            |_files, _target| Ok(()),
        );
        assert!(matches!(
            silent_leftover,
            Err(CoreError::BinaryFileTooLarge { .. })
        ));
        let health_after = open_vault.index().health_snapshot();
        assert!(
            health_after
                .dirty_prefixes
                .iter()
                .any(|prefix| prefix == "LeftoverSilent"),
            "lingering target directory must retain FolderPrefix in dirty_prefixes: {:?}",
            health_after.dirty_prefixes
        );

        let _ = fs::remove_dir_all(&vault_dir);
    }
}
