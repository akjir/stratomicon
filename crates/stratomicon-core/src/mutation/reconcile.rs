// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! External filesystem change reconciliation executed through [`MutationCoordinator`].
//!
//! External changes (from a local filesystem watcher or `WebDAV` sync) run Stage 1 (inspect and
//! classify), Stage 2 (revision check hook), an explicit Stage 3 no-op (never rewriting disk),
//! Stage 4 (`SQLite` index update), and Stage 5 (`EventBus` publication).

use std::collections::BTreeSet;
use std::io::ErrorKind;
use std::path::Path;

use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_library::{
    is_taggable_media_path, is_xmp_sidecar_path, resolve_paired_media_for_xmp,
};
use stratomicon_plugin::has_nom_extension;

use crate::error::CoreError;
use crate::events::{
    CoreEvent, ExternalFileReconcileOutcome, ExternalVaultChangeBatch,
    ExternalVaultReconcileReport, VaultFileChangeKind, MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS,
};
use crate::fs_util::FileStatSignature;
use crate::index_health::{DirtyLedgerScope, IndexHealthStatus};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::nom::IndexStats;
use crate::revision::Revision;
use crate::runtime::{RelativeFolderPath, RelativeNomPath, RelativeVaultPath};
use crate::storage::file_tags::{inspect_vault_image_tags_on_disk, VaultFileTagDetail};
use crate::storage::files::FileStore;
use crate::storage::index::IndexService;

use super::coordinator::MutationCoordinator;
use super::helpers::has_distinct_live_duplicate_nom;
use super::types::{
    IndexHealthObserver, MutationKind, ObservedRevision, PersistedStage, PreparedStage,
    RevisionCheck, RevisionGuard, Stage4Outcome, WithIndexStatus,
};

/// Planned Stage 1 reconciliation action derived from inspecting disk and `SQLite` without writing.
enum PreparedExternalReconcile {
    DeleteIndexedNom {
        entity_id: String,
        relative_path: String,
    },
    InvalidateIndexedNom {
        existing_id: Option<String>,
        relative_path: String,
        revision: Option<String>,
    },
    NonNomFileChanged {
        change_kind: VaultFileChangeKind,
        relative_path: String,
    },
    Unchanged,
    UpsertNom {
        entity_directive: String,
        entity_id: String,
        file: Box<FileNode>,
        previous_path: Option<RelativeNomPath>,
        relative_path: RelativeNomPath,
        replaced_entity: Option<(String, String)>,
        revision: String,
        stat: FileStatSignature,
    },
}

/// Minimal entity delta metadata captured during external `.nom` reconciliation.
struct ReconciledEntityDelta {
    block_count: Option<usize>,
    entity_directive: String,
    modified: Option<String>,
    title: String,
}

/// Metadata recorded when external reconciliation invalidates an unreadable or duplicate `.nom` file.
struct InvalidatedNomInfo {
    evicted_entity_id: Option<String>,
}

/// Internal Stage 4 result pairing the public reconciliation outcome with observed delta metadata.
struct ReconciledExternalOutput {
    entity_delta: Option<ReconciledEntityDelta>,
    invalidated_nom: Option<InvalidatedNomInfo>,
    outcome: ExternalFileReconcileOutcome,
    replaced_entity: Option<(String, String)>,
    revision: Option<String>,
    updated_file_tags: Vec<VaultFileTagDetail>,
}

impl WithIndexStatus for ReconciledExternalOutput {
    fn set_index_status(&mut self, _status: IndexHealthStatus) {}
}

/// Internal Stage 4 result for external folder creation/deletion events.
struct ReconciledFolderOutput {
    emitted: bool,
    relative_path: String,
}

impl WithIndexStatus for ReconciledFolderOutput {
    fn set_index_status(&mut self, _status: IndexHealthStatus) {}
}

/// Internal Stage 4 result for an incremental full-vault external rescan.
struct ReconciledVaultRescanOutput {
    emit_event: bool,
    index_changed: bool,
    stats: IndexStats,
}

impl WithIndexStatus for ReconciledVaultRescanOutput {
    fn set_index_status(&mut self, _status: IndexHealthStatus) {}
}

impl<R: RevisionGuard, H: IndexHealthObserver> MutationCoordinator<'_, R, H> {
    /// Reconciles a coalesced batch of external filesystem changes (folders and files), ordering
    /// existing files before missing paths so external moves emit [`CoreEvent::EntityMoved`] and
    /// escalating bursts or large folder deletions cleanly to [`Self::reconcile_external_vault_rescan`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when `SQLite` index queries or updates fail structurally (for example
    /// [`CoreError::IndexDegraded`]). Transient per-file OS sharing locks are collected into
    /// [`ExternalVaultReconcileReport::retry_paths`] so unaffected paths still reconcile.
    pub(crate) fn reconcile_external_changes(
        &mut self,
        batch: &ExternalVaultChangeBatch,
    ) -> Result<ExternalVaultReconcileReport, CoreError> {
        if batch.is_empty() {
            return Ok(ExternalVaultReconcileReport::default());
        }

        let created_folders: BTreeSet<String> = batch
            .created_folders
            .iter()
            .filter_map(|raw| RelativeFolderPath::parse(raw).ok())
            .map(|folder| folder.as_str().to_owned())
            .collect();
        let mut deleted_folders: BTreeSet<String> = batch
            .deleted_folders
            .iter()
            .filter_map(|raw| RelativeFolderPath::parse(raw).ok())
            .map(|folder| folder.as_str().to_owned())
            .collect();
        let unique_files: BTreeSet<String> = batch
            .file_paths
            .iter()
            .filter_map(|raw| RelativeVaultPath::parse(raw).ok())
            .map(|path| path.as_str().to_owned())
            .collect();

        let total_unique = created_folders
            .len()
            .saturating_add(deleted_folders.len())
            .saturating_add(unique_files.len());
        if batch.rescan_vault || total_unique > MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS {
            return self.reconcile_external_vault_rescan(true);
        }

        let mut report = ExternalVaultReconcileReport::default();

        for folder_path in &created_folders {
            if self.reconcile_external_folder_created(folder_path)? {
                report.folders_created = report.folders_created.saturating_add(1);
            }
        }

        let mut existing_files = Vec::new();
        let mut missing_files = Vec::new();
        for relative_path in unique_files {
            let Ok(validated) = RelativeVaultPath::parse(&relative_path) else {
                continue;
            };
            match self.files().resolve_contained_file(&validated) {
                Ok(_) => existing_files.push(relative_path),
                Err(CoreError::PathExcluded) => {
                    if has_nom_extension(&relative_path) {
                        missing_files.push(relative_path);
                    }
                }
                Err(CoreError::Io(io_error)) if is_transient_watch_io_error(&io_error) => {
                    report.retry_paths.push(relative_path);
                }
                Err(_) => missing_files.push(relative_path),
            }
        }

        // Reconcile existing files first so external moves (`old.nom` -> `new.nom`) update the
        // existing `entity_id` row and emit `EntityMoved` before `old.nom` is checked for deletion.
        for relative_path in existing_files {
            self.apply_batch_file_reconcile(&relative_path, &mut report)?;
        }

        for relative_path in missing_files {
            if !has_nom_extension(&relative_path) {
                if let Ok(folder) = RelativeFolderPath::parse(&relative_path) {
                    if !self.files().exclusions().is_dir_excluded(folder.as_str()) {
                        if self.files().resolve_contained_directory(&folder).is_ok() {
                            // Path is a live directory, never emit a non-.nom file deletion.
                            continue;
                        }
                        if !self
                            .index()
                            .list_entity_path_metadata_in_folder(folder.as_str())?
                            .is_empty()
                        {
                            deleted_folders.insert(folder.as_str().to_owned());
                            continue;
                        }
                    }
                }
            }
            self.apply_batch_file_reconcile(&relative_path, &mut report)?;
        }

        if !deleted_folders.is_empty() {
            let mut verified_deleted_folders: Vec<(String, Vec<String>)> = Vec::new();
            let mut seen_child_paths: BTreeSet<String> = BTreeSet::new();
            let mut total_deleted_entities = 0usize;
            for folder_str in &deleted_folders {
                let Ok(folder) = RelativeFolderPath::parse(folder_str) else {
                    continue;
                };
                if self.files().exclusions().is_dir_excluded(folder.as_str()) {
                    continue;
                }
                if self.files().resolve_contained_directory(&folder).is_ok() {
                    continue;
                }
                let children: Vec<String> = self
                    .index()
                    .list_entity_path_metadata_in_folder(folder.as_str())?
                    .into_iter()
                    .map(|entry| entry.relative_path)
                    .filter(|child_path| seen_child_paths.insert(child_path.clone()))
                    .collect();
                total_deleted_entities = total_deleted_entities.saturating_add(children.len());
                if total_deleted_entities > MAX_EXTERNAL_INCREMENTAL_BATCH_PATHS {
                    return self.reconcile_external_vault_rescan(true);
                }
                verified_deleted_folders.push((folder.as_str().to_owned(), children));
            }
            for (folder_path, child_paths) in verified_deleted_folders {
                for child_path in child_paths {
                    self.apply_batch_file_reconcile(&child_path, &mut report)?;
                }
                if self.reconcile_external_folder_deleted(&folder_path)? {
                    report.folders_deleted = report.folders_deleted.saturating_add(1);
                }
            }
        }

        Ok(report)
    }

    /// Reconciles an externally created, modified, moved, or deleted vault file against disk and
    /// `SQLite` through the five-stage pipeline without rewriting the external file back to disk.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is unsafe, Stage 2 rejects the reconciliation, or
    /// `SQLite` index synchronization fails.
    pub(crate) fn reconcile_external_file_change(
        &mut self,
        relative_path: &str,
    ) -> Result<ExternalFileReconcileOutcome, CoreError> {
        let check = RevisionCheck::ExternalReconciliation;
        let result = self.run_five_stage_pipeline(
            MutationKind::ExternalReconciliation,
            &check,
            |files, index, _rulesets| prepare_external_reconcile(files, index, relative_path),
            |_files, prepared| {
                // Stage 3 is an explicit no-op: external changes are already on disk and must
                // never be rewritten unnecessarily.
                Ok(PersistedStage::no_disk_commit(prepared))
            },
            |files, index, rulesets, plan| match plan {
                PreparedExternalReconcile::Unchanged => {
                    Stage4Outcome::Synced(ReconciledExternalOutput {
                        entity_delta: None,
                        invalidated_nom: None,
                        outcome: ExternalFileReconcileOutcome::Unchanged,
                        replaced_entity: None,
                        revision: None,
                        updated_file_tags: Vec::new(),
                    })
                }
                PreparedExternalReconcile::DeleteIndexedNom {
                    entity_id,
                    relative_path,
                } => match index.delete_entity(&entity_id) {
                    Ok(()) => Stage4Outcome::Synced(ReconciledExternalOutput {
                        entity_delta: None,
                        invalidated_nom: None,
                        outcome: ExternalFileReconcileOutcome::EntityDeleted {
                            entity_id,
                            relative_path,
                        },
                        replaced_entity: None,
                        revision: None,
                        updated_file_tags: Vec::new(),
                    }),
                    Err(error) => Stage4Outcome::Failed(error),
                },
                PreparedExternalReconcile::InvalidateIndexedNom {
                    existing_id,
                    relative_path,
                    revision,
                } => {
                    if let Some(ref id) = existing_id {
                        if let Err(error) = index.delete_entity(id) {
                            return Stage4Outcome::Failed(error);
                        }
                    }
                    Stage4Outcome::Synced(ReconciledExternalOutput {
                        entity_delta: None,
                        invalidated_nom: Some(InvalidatedNomInfo {
                            evicted_entity_id: existing_id,
                        }),
                        outcome: ExternalFileReconcileOutcome::FileChanged {
                            change_kind: VaultFileChangeKind::Modified,
                            relative_path,
                        },
                        replaced_entity: None,
                        revision,
                        updated_file_tags: Vec::new(),
                    })
                }
                PreparedExternalReconcile::NonNomFileChanged {
                    change_kind,
                    relative_path,
                } => {
                    let updated_file_tags =
                        reconcile_non_nom_image_tags(files, index, &relative_path, change_kind);
                    Stage4Outcome::Synced(ReconciledExternalOutput {
                        entity_delta: None,
                        invalidated_nom: None,
                        outcome: ExternalFileReconcileOutcome::FileChanged {
                            change_kind,
                            relative_path,
                        },
                        replaced_entity: None,
                        revision: None,
                        updated_file_tags,
                    })
                }
                PreparedExternalReconcile::UpsertNom {
                    entity_directive,
                    entity_id,
                    file,
                    previous_path,
                    relative_path,
                    replaced_entity,
                    revision,
                    stat,
                } => {
                    let evicted_id = replaced_entity
                        .as_ref()
                        .map(|(replaced_id, _)| replaced_id.as_str());
                    if let Err(error) = index.upsert_entity_replacing(
                        &relative_path,
                        &file,
                        rulesets,
                        stat,
                        &revision,
                        evicted_id,
                    ) {
                        return Stage4Outcome::Failed(error);
                    }
                    let entity_delta = ReconciledEntityDelta {
                        block_count: Some(file.entity.blocks.len()),
                        entity_directive: entity_directive.clone(),
                        modified: Some(file.entity.modified.to_string()),
                        title: relative_path.title().to_owned(),
                    };
                    let path_string = relative_path.as_str().to_owned();
                    let outcome = match previous_path {
                        None => ExternalFileReconcileOutcome::EntityCreated {
                            entity_directive,
                            entity_id,
                            relative_path: path_string,
                        },
                        Some(old_path) if old_path.as_str() != relative_path.as_str() => {
                            ExternalFileReconcileOutcome::EntityMoved {
                                entity_id,
                                new_relative_path: path_string,
                                old_relative_path: old_path.as_str().to_owned(),
                            }
                        }
                        Some(_) => ExternalFileReconcileOutcome::EntityUpdated {
                            entity_id,
                            relative_path: path_string,
                        },
                    };
                    Stage4Outcome::Synced(ReconciledExternalOutput {
                        entity_delta: Some(entity_delta),
                        invalidated_nom: None,
                        outcome,
                        replaced_entity,
                        revision: Some(revision),
                        updated_file_tags: Vec::new(),
                    })
                }
            },
            |sink, reconciled| {
                if let Some((replaced_id, replaced_path)) = &reconciled.replaced_entity {
                    sink.emit(CoreEvent::EntityDeleted {
                        entity_id: replaced_id.clone(),
                        relative_path: replaced_path.clone(),
                    });
                }
                if let Some(invalidated) = &reconciled.invalidated_nom {
                    if let ExternalFileReconcileOutcome::FileChanged { relative_path, .. } =
                        &reconciled.outcome
                    {
                        sink.record_log_lazy(
                            LogLevel::Warn,
                            &LogSource::CoreSubsystem(LogSubsystem::Nom),
                            "reconcile.nom_invalidated",
                            None,
                            |fields| {
                                fields.insert("path".to_owned(), relative_path.clone());
                                if let Some(id) = &invalidated.evicted_entity_id {
                                    fields.insert("evicted_entity_id".to_owned(), id.clone());
                                }
                            },
                        );
                    }
                }
                match &reconciled.outcome {
                    ExternalFileReconcileOutcome::EntityCreated {
                        entity_directive,
                        entity_id,
                        relative_path,
                    } => {
                        sink.record_log_lazy(
                            LogLevel::Debug,
                            &LogSource::CoreSubsystem(LogSubsystem::Index),
                            "reconcile.applied",
                            None,
                            |fields| {
                                fields.insert("path".to_owned(), relative_path.clone());
                                fields.insert("outcome".to_owned(), "entity_created".to_owned());
                                fields.insert("entity_id".to_owned(), entity_id.clone());
                            },
                        );
                        let delta = reconciled.entity_delta.as_ref();
                        sink.emit(CoreEvent::EntityCreated {
                            block_count: delta.and_then(|item| item.block_count),
                            entity_directive: entity_directive.clone(),
                            entity_id: entity_id.clone(),
                            modified: delta.and_then(|item| item.modified.clone()),
                            relative_path: relative_path.clone(),
                            revision: reconciled.revision.clone(),
                            title: delta.map_or_default(|item| item.title.clone()),
                        });
                    }
                    ExternalFileReconcileOutcome::EntityDeleted {
                        entity_id,
                        relative_path,
                    } => {
                        sink.record_log_lazy(
                            LogLevel::Debug,
                            &LogSource::CoreSubsystem(LogSubsystem::Index),
                            "reconcile.applied",
                            None,
                            |fields| {
                                fields.insert("path".to_owned(), relative_path.clone());
                                fields.insert("outcome".to_owned(), "entity_deleted".to_owned());
                                fields.insert("entity_id".to_owned(), entity_id.clone());
                            },
                        );
                        sink.emit(CoreEvent::EntityDeleted {
                            entity_id: entity_id.clone(),
                            relative_path: relative_path.clone(),
                        });
                    }
                    ExternalFileReconcileOutcome::EntityMoved {
                        entity_id,
                        new_relative_path,
                        old_relative_path,
                    } => {
                        sink.record_log_lazy(
                            LogLevel::Debug,
                            &LogSource::CoreSubsystem(LogSubsystem::Index),
                            "reconcile.applied",
                            None,
                            |fields| {
                                fields.insert("path".to_owned(), new_relative_path.clone());
                                fields.insert("old_path".to_owned(), old_relative_path.clone());
                                fields.insert("outcome".to_owned(), "entity_moved".to_owned());
                                fields.insert("entity_id".to_owned(), entity_id.clone());
                            },
                        );
                        let title = reconciled
                            .entity_delta
                            .as_ref()
                            .map_or_default(|item| item.title.clone());
                        sink.emit(CoreEvent::EntityMoved {
                            entity_id: entity_id.clone(),
                            new_relative_path: new_relative_path.clone(),
                            old_relative_path: old_relative_path.clone(),
                            title,
                        });
                    }
                    ExternalFileReconcileOutcome::EntityUpdated {
                        entity_id,
                        relative_path,
                    } => {
                        sink.record_log_lazy(
                            LogLevel::Debug,
                            &LogSource::CoreSubsystem(LogSubsystem::Index),
                            "reconcile.applied",
                            None,
                            |fields| {
                                fields.insert("path".to_owned(), relative_path.clone());
                                fields.insert("outcome".to_owned(), "entity_updated".to_owned());
                                fields.insert("entity_id".to_owned(), entity_id.clone());
                            },
                        );
                        let delta = reconciled.entity_delta.as_ref();
                        sink.emit(CoreEvent::EntityUpdated {
                            block_count: delta.and_then(|item| item.block_count),
                            entity_directive: delta
                                .map_or_default(|item| item.entity_directive.clone()),
                            entity_id: entity_id.clone(),
                            modified: delta.and_then(|item| item.modified.clone()),
                            relative_path: relative_path.clone(),
                            revision: reconciled.revision.clone(),
                            title: delta.map_or_default(|item| item.title.clone()),
                        });
                    }
                    ExternalFileReconcileOutcome::FileChanged {
                        change_kind,
                        relative_path,
                    } => {
                        if reconciled.invalidated_nom.is_none() {
                            sink.record_log_lazy(
                                LogLevel::Debug,
                                &LogSource::CoreSubsystem(LogSubsystem::Index),
                                "reconcile.applied",
                                None,
                                |fields| {
                                    fields.insert("path".to_owned(), relative_path.clone());
                                    fields.insert(
                                        "outcome".to_owned(),
                                        match change_kind {
                                            VaultFileChangeKind::Created => "file_created",
                                            VaultFileChangeKind::Deleted => "file_deleted",
                                            VaultFileChangeKind::Modified => "file_modified",
                                        }
                                        .to_owned(),
                                    );
                                },
                            );
                        }
                        sink.emit(CoreEvent::VaultFileChanged {
                            change_kind: *change_kind,
                            relative_path: relative_path.clone(),
                            revision: reconciled.revision.clone(),
                        });
                        for detail in &reconciled.updated_file_tags {
                            sink.emit(CoreEvent::VaultFileTagsUpdated {
                                relative_path: detail.relative_path.clone(),
                                sidecar_path: detail.sidecar_path.clone(),
                                source: detail.source,
                                tags: detail.tags.clone(),
                            });
                        }
                    }
                    ExternalFileReconcileOutcome::Unchanged => {}
                }
            },
        )?;
        Ok(result.outcome)
    }

    /// Runs a parallel incremental `SQLite` rescan against disk and emits [`CoreEvent::IndexRebuilt`]
    /// when indexed `.nom` files changed or `force_emit_event` is true (for example after an OS
    /// watcher overflow or bulk non-`.nom` change burst).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the index is degraded or incremental scanning fails.
    pub(crate) fn reconcile_external_vault_rescan(
        &mut self,
        force_emit_event: bool,
    ) -> Result<ExternalVaultReconcileReport, CoreError> {
        let check = RevisionCheck::ExternalReconciliation;
        let output = self.run_five_stage_pipeline(
            MutationKind::ExternalReconciliation,
            &check,
            |_files, index, _rulesets| {
                if index.is_degraded() {
                    return Err(CoreError::IndexDegraded);
                }
                Ok(PreparedStage::new(
                    String::new(),
                    ObservedRevision::UncheckedExisting,
                    (),
                ))
            },
            |_files, ()| Ok(PersistedStage::no_disk_commit(())),
            |files, index, rulesets, ()| match index
                .sync_from_vault_directory_reporting_changes(files.root_directory(), rulesets)
            {
                Ok((stats, index_changed)) => Stage4Outcome::Synced(ReconciledVaultRescanOutput {
                    emit_event: index_changed || force_emit_event,
                    index_changed,
                    stats,
                }),
                Err(error) => Stage4Outcome::Failed(error),
            },
            |sink, reconciled| {
                if !reconciled.emit_event {
                    return;
                }
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Index),
                    "reconcile.vault_rescan",
                    None,
                    |fields| {
                        fields.insert(
                            "index_changed".to_owned(),
                            reconciled.index_changed.to_string(),
                        );
                        fields.insert(
                            "entities".to_owned(),
                            reconciled.stats.entity_count.to_string(),
                        );
                    },
                );
                sink.emit(CoreEvent::IndexRebuilt {
                    stats: reconciled.stats.clone(),
                });
            },
        )?;
        Ok(ExternalVaultReconcileReport {
            rescan_performed: output.emit_event,
            ..ExternalVaultReconcileReport::default()
        })
    }

    /// Reconciles one file path inside a coalesced batch, recording transient OS I/O locks into
    /// `report.retry_paths` and skipping invalid/excluded paths without aborting remaining work.
    fn apply_batch_file_reconcile(
        &mut self,
        relative_path: &str,
        report: &mut ExternalVaultReconcileReport,
    ) -> Result<(), CoreError> {
        match self.reconcile_external_file_change(relative_path) {
            Ok(outcome) => {
                record_reconcile_outcome(report, &outcome);
                Ok(())
            }
            Err(CoreError::Io(io_error)) if is_transient_watch_io_error(&io_error) => {
                report.retry_paths.push(relative_path.to_owned());
                Ok(())
            }
            Err(
                CoreError::InvalidRelativeVaultPath
                | CoreError::InvalidRelativeNomPath
                | CoreError::PathExcluded,
            ) => Ok(()),
            Err(error) => Err(error),
        }
    }

    /// Emits [`CoreEvent::FolderCreated`] when `relative_folder` resolves to a valid contained,
    /// non-excluded, non-symlink directory on disk.
    fn reconcile_external_folder_created(
        &mut self,
        relative_folder: &str,
    ) -> Result<bool, CoreError> {
        let check = RevisionCheck::ExternalReconciliation;
        let output = self.run_five_stage_pipeline(
            MutationKind::ExternalReconciliation,
            &check,
            |files, _index, _rulesets| {
                let Ok(folder) = RelativeFolderPath::parse(relative_folder) else {
                    return Ok(PreparedStage::new(
                        String::new(),
                        ObservedRevision::absent(),
                        None,
                    ));
                };
                match files.resolve_contained_directory(&folder) {
                    Ok(canonical) => {
                        let resolved_relative = files
                            .canonical_relative_path(&canonical)
                            .unwrap_or_else(|| folder.as_str().to_owned());
                        if files.exclusions().is_dir_excluded(&resolved_relative) {
                            return Ok(PreparedStage::new(
                                resolved_relative,
                                ObservedRevision::absent(),
                                None,
                            ));
                        }
                        Ok(PreparedStage::new(
                            resolved_relative.clone(),
                            ObservedRevision::ExistingNonRegular,
                            Some(resolved_relative),
                        ))
                    }
                    Err(
                        CoreError::FolderNotFound
                        | CoreError::InvalidRelativeFolderPath
                        | CoreError::PathExcluded,
                    ) => Ok(PreparedStage::new(
                        folder.as_str().to_owned(),
                        ObservedRevision::absent(),
                        None,
                    )),
                    Err(error) => Err(error),
                }
            },
            |_files, prepared| Ok(PersistedStage::no_disk_commit(prepared)),
            |_files, _index, _rulesets, maybe_folder| match maybe_folder {
                Some(relative_path) => Stage4Outcome::Synced(ReconciledFolderOutput {
                    emitted: true,
                    relative_path,
                }),
                None => Stage4Outcome::Synced(ReconciledFolderOutput {
                    emitted: false,
                    relative_path: String::new(),
                }),
            },
            |sink, reconciled| {
                if !reconciled.emitted {
                    return;
                }
                sink.record_log_lazy(
                    LogLevel::Debug,
                    &LogSource::CoreSubsystem(LogSubsystem::Index),
                    "reconcile.folder_created",
                    None,
                    |fields| {
                        fields.insert("path".to_owned(), reconciled.relative_path.clone());
                    },
                );
                sink.emit(CoreEvent::FolderCreated {
                    relative_path: reconciled.relative_path.clone(),
                });
            },
        )?;
        Ok(output.emitted)
    }

    /// Emits [`CoreEvent::FolderDeleted`] after verifying `relative_folder` is no longer a live
    /// contained directory on disk.
    fn reconcile_external_folder_deleted(
        &mut self,
        relative_folder: &str,
    ) -> Result<bool, CoreError> {
        let check = RevisionCheck::ExternalReconciliation;
        let output = self.run_five_stage_pipeline(
            MutationKind::ExternalReconciliation,
            &check,
            |files, _index, _rulesets| {
                let Ok(folder) = RelativeFolderPath::parse(relative_folder) else {
                    return Ok(PreparedStage::new(
                        String::new(),
                        ObservedRevision::absent(),
                        None,
                    ));
                };
                if files.exclusions().is_dir_excluded(folder.as_str()) {
                    return Ok(PreparedStage::new(
                        folder.as_str().to_owned(),
                        ObservedRevision::absent(),
                        None,
                    ));
                }
                if files.resolve_contained_directory(&folder).is_ok() {
                    return Ok(PreparedStage::new(
                        folder.as_str().to_owned(),
                        ObservedRevision::ExistingNonRegular,
                        None,
                    ));
                }
                let path_string = folder.as_str().to_owned();
                Ok(PreparedStage::new(
                    path_string.clone(),
                    ObservedRevision::absent(),
                    Some(path_string),
                ))
            },
            |_files, prepared| Ok(PersistedStage::no_disk_commit(prepared)),
            |_files, _index, _rulesets, maybe_folder| match maybe_folder {
                Some(relative_path) => Stage4Outcome::Synced(ReconciledFolderOutput {
                    emitted: true,
                    relative_path,
                }),
                None => Stage4Outcome::Synced(ReconciledFolderOutput {
                    emitted: false,
                    relative_path: String::new(),
                }),
            },
            |sink, reconciled| {
                if !reconciled.emitted {
                    return;
                }
                sink.record_log_lazy(
                    LogLevel::Debug,
                    &LogSource::CoreSubsystem(LogSubsystem::Index),
                    "reconcile.folder_deleted",
                    None,
                    |fields| {
                        fields.insert("path".to_owned(), reconciled.relative_path.clone());
                    },
                );
                sink.emit(CoreEvent::FolderDeleted {
                    relative_path: reconciled.relative_path.clone(),
                });
            },
        )?;
        Ok(output.emitted)
    }
}

/// Re-indexes affected vault image tags in `SQLite` when an image or `.xmp` sidecar changes
/// externally, returning updated tag details for `VaultFileTagsUpdated` publication.
fn reconcile_non_nom_image_tags(
    files: &FileStore,
    index: &mut IndexService,
    relative_path: &str,
    change_kind: VaultFileChangeKind,
) -> Vec<VaultFileTagDetail> {
    if index.is_degraded() {
        return Vec::new();
    }
    let mut updated = Vec::new();
    if is_taggable_media_path(relative_path) {
        if change_kind == VaultFileChangeKind::Deleted {
            let _ = index.delete_vault_file_tags(relative_path);
        } else if let Ok(prepared) = inspect_vault_image_tags_on_disk(files, relative_path) {
            let detail = prepared.to_detail();
            if index.upsert_vault_file_tags(&prepared).is_ok() {
                updated.push(detail);
            }
        }
        return updated;
    }

    if is_xmp_sidecar_path(relative_path) {
        let mut affected = index
            .find_image_paths_referencing_sidecar(relative_path)
            .unwrap_or_default();
        if let Some(paired) = resolve_paired_media_for_xmp(relative_path, |candidate| {
            RelativeVaultPath::parse(candidate)
                .ok()
                .and_then(|rel| files.resolve_contained_file(&rel).ok())
                .is_some()
        }) {
            if !affected.iter().any(|existing| existing == &paired) {
                affected.push(paired);
            }
        }
        for image_rel in affected {
            if let Ok(prepared) = inspect_vault_image_tags_on_disk(files, &image_rel) {
                let detail = prepared.to_detail();
                if index.upsert_vault_file_tags(&prepared).is_ok() {
                    updated.push(detail);
                }
            }
        }
    }
    updated
}

/// Builds a Stage 1 plan for a missing `.nom` file, deleting any indexed row or healing the path.
fn plan_missing_nom_reconcile(
    existing_indexed: Option<(String, String)>,
    path_str: String,
) -> PreparedStage<PreparedExternalReconcile> {
    if let Some((existing_id, indexed_path)) = existing_indexed {
        return PreparedStage::new(
            indexed_path.clone(),
            ObservedRevision::absent(),
            PreparedExternalReconcile::DeleteIndexedNom {
                entity_id: existing_id,
                relative_path: indexed_path.clone(),
            },
        )
        .with_dirty_scope(DirtyLedgerScope::SinglePath(indexed_path));
    }
    PreparedStage::new(
        path_str.clone(),
        ObservedRevision::absent(),
        PreparedExternalReconcile::Unchanged,
    )
    .with_dirty_scope(DirtyLedgerScope::SinglePath(path_str))
}

/// Inspects an externally changed `.nom` file read-only without following symlinks.
fn prepare_external_nom_reconcile(
    files: &FileStore,
    index: &IndexService,
    relative_path: &RelativeNomPath,
) -> Result<PreparedStage<PreparedExternalReconcile>, CoreError> {
    let requested_path_str = relative_path.as_str().to_owned();
    let canonical_file = match files.resolve_contained_nom_file(relative_path) {
        Ok(path) => path,
        Err(CoreError::FileNotFound | CoreError::PathExcluded) => {
            let existing = index
                .find_entity_id_by_path(&requested_path_str)?
                .map(|entity_id| (entity_id, requested_path_str.clone()));
            return Ok(plan_missing_nom_reconcile(existing, requested_path_str));
        }
        Err(CoreError::InvalidRelativeVaultPath | CoreError::InvalidRelativeNomPath) => {
            if let Some(existing_id) = index.find_entity_id_by_path(&requested_path_str)? {
                return Ok(PreparedStage::new(
                    requested_path_str.clone(),
                    ObservedRevision::absent(),
                    PreparedExternalReconcile::InvalidateIndexedNom {
                        existing_id: Some(existing_id),
                        relative_path: requested_path_str.clone(),
                        revision: None,
                    },
                )
                .with_dirty_scope(DirtyLedgerScope::SinglePath(requested_path_str)));
            }
            return Ok(PreparedStage::new(
                requested_path_str.clone(),
                ObservedRevision::absent(),
                PreparedExternalReconcile::Unchanged,
            )
            .with_dirty_scope(DirtyLedgerScope::SinglePath(requested_path_str)));
        }
        Err(error) => return Err(error),
    };

    let stat = FileStore::stat_signature_at(&canonical_file);
    let resolved_identity =
        resolve_reconcile_nom_identity(files, index, relative_path, &canonical_file)?;
    let effective_nom = resolved_identity.effective_path;
    let existing_indexed = resolved_identity.indexed_identity;
    let existing_revision = resolved_identity.indexed_revision;
    let path_str = effective_nom.as_str().to_owned();
    let existing_id_at_path = existing_indexed.as_ref().map(|(id, _)| id.clone());
    let invalidate_scope = match &existing_indexed {
        Some((_, indexed_path)) if indexed_path != &path_str => {
            DirtyLedgerScope::PairPaths(indexed_path.clone(), path_str.clone())
        }
        _ => DirtyLedgerScope::SinglePath(path_str.clone()),
    };

    let raw_nom = match FileStore::read_bounded_nom_at(&canonical_file) {
        Ok(raw) => raw,
        Err(CoreError::Io(error)) if error.kind() == ErrorKind::NotFound => {
            return Ok(plan_missing_nom_reconcile(existing_indexed, path_str));
        }
        Err(CoreError::NomFileTooLarge { .. }) => {
            return Ok(PreparedStage::new(
                path_str.clone(),
                ObservedRevision::UncheckedExisting,
                PreparedExternalReconcile::InvalidateIndexedNom {
                    existing_id: existing_id_at_path,
                    relative_path: path_str,
                    revision: None,
                },
            )
            .with_dirty_scope(invalidate_scope));
        }
        Err(CoreError::Io(error))
            if matches!(
                error.kind(),
                ErrorKind::InvalidData | ErrorKind::InvalidInput
            ) =>
        {
            return Ok(PreparedStage::new(
                path_str.clone(),
                ObservedRevision::UncheckedExisting,
                PreparedExternalReconcile::InvalidateIndexedNom {
                    existing_id: existing_id_at_path,
                    relative_path: path_str,
                    revision: None,
                },
            )
            .with_dirty_scope(invalidate_scope));
        }
        Err(error) => return Err(error),
    };
    let file_revision = Revision::from_bytes(raw_nom.as_bytes());
    let observed = ObservedRevision::present(file_revision.clone());
    let Ok(file) = parse_nom_base_str(&raw_nom) else {
        return Ok(PreparedStage::new(
            path_str.clone(),
            observed,
            PreparedExternalReconcile::InvalidateIndexedNom {
                existing_id: existing_id_at_path,
                relative_path: path_str,
                revision: Some(file_revision.into_string()),
            },
        )
        .with_dirty_scope(invalidate_scope));
    };

    let entity_id = file.entity.id.clone();
    let entity_directive = file.entity.directive.clone();
    if let (Some((existing_id, indexed_path)), Some(stored_revision)) =
        (&existing_indexed, existing_revision.as_deref())
    {
        if existing_id == &entity_id
            && indexed_path == &path_str
            && !stored_revision.is_empty()
            && stored_revision == file_revision.as_str()
            && !index.has_dirty_path(&path_str)
        {
            return Ok(PreparedStage::new(
                path_str,
                observed,
                PreparedExternalReconcile::Unchanged,
            ));
        }
    }
    let previous_path = index.find_relative_path(&entity_id)?;
    if let Some(ref old_path) = previous_path {
        if old_path != &effective_nom
            && has_distinct_live_duplicate_nom(files, old_path, &canonical_file, &entity_id)
        {
            return Ok(PreparedStage::new(
                path_str.clone(),
                observed,
                PreparedExternalReconcile::InvalidateIndexedNom {
                    existing_id: existing_id_at_path,
                    relative_path: path_str,
                    revision: Some(file_revision.into_string()),
                },
            )
            .with_dirty_scope(invalidate_scope));
        }
    }

    let replaced_entity = existing_indexed.filter(|(existing_id, _)| existing_id != &entity_id);
    let (dirty_scope, heal_scope) = match &previous_path {
        Some(old_path) if old_path != &effective_nom => {
            let pair_scope =
                DirtyLedgerScope::PairPaths(old_path.as_str().to_owned(), path_str.clone());
            let old_path_synced =
                match files.resolve_contained_nom_file_with_identity(old_path, &canonical_file) {
                    Err(CoreError::FileNotFound) => true,
                    Ok((_, same_physical)) => same_physical,
                    Err(_) => false,
                };
            let heal = if old_path_synced {
                pair_scope.clone()
            } else {
                DirtyLedgerScope::SinglePath(path_str.clone())
            };
            (pair_scope, heal)
        }
        _ => {
            let scope = match &replaced_entity {
                Some((_, replaced_path)) if replaced_path != &path_str => {
                    DirtyLedgerScope::PairPaths(replaced_path.clone(), path_str.clone())
                }
                _ => DirtyLedgerScope::SinglePath(path_str.clone()),
            };
            (scope.clone(), scope)
        }
    };

    Ok(PreparedStage::new(
        path_str,
        observed,
        PreparedExternalReconcile::UpsertNom {
            entity_directive,
            entity_id,
            file: Box::new(file),
            previous_path,
            relative_path: effective_nom,
            replaced_entity,
            revision: file_revision.into_string(),
            stat,
        },
    )
    .with_dirty_scope(dirty_scope)
    .with_heal_scope(heal_scope))
}

/// Inspects an externally modified path read-only and prepares the exact reconciliation plan.
fn prepare_external_reconcile(
    files: &FileStore,
    index: &IndexService,
    raw_relative_path: &str,
) -> Result<PreparedStage<PreparedExternalReconcile>, CoreError> {
    let validated = RelativeVaultPath::parse(raw_relative_path)?;
    if files.exclusions().is_file_excluded(validated.as_str()) {
        if has_nom_extension(validated.as_str()) {
            let path_str = validated.as_str().to_owned();
            let existing = index
                .find_entity_id_by_path(&path_str)?
                .map(|entity_id| (entity_id, path_str.clone()));
            return Ok(plan_missing_nom_reconcile(existing, path_str));
        }
        return Ok(PreparedStage::new(
            validated.as_str().to_owned(),
            ObservedRevision::absent(),
            PreparedExternalReconcile::Unchanged,
        ));
    }
    if has_nom_extension(validated.as_str()) {
        let nom_path = RelativeNomPath::parse(validated.as_str())?;
        return prepare_external_nom_reconcile(files, index, &nom_path);
    }

    let (change_kind, observed) = match files.resolve_contained_file(&validated) {
        Ok(_) => (
            VaultFileChangeKind::Modified,
            ObservedRevision::UncheckedExisting,
        ),
        Err(CoreError::FileNotFound) => (VaultFileChangeKind::Deleted, ObservedRevision::absent()),
        Err(
            CoreError::PathExcluded
            | CoreError::InvalidRelativeVaultPath
            | CoreError::InvalidRelativeNomPath,
        ) => {
            return Ok(PreparedStage::new(
                validated.as_str().to_owned(),
                ObservedRevision::absent(),
                PreparedExternalReconcile::Unchanged,
            ));
        }
        Err(error) => return Err(error),
    };
    let normalized = validated.as_str().to_owned();
    Ok(PreparedStage::new(
        normalized.clone(),
        observed,
        PreparedExternalReconcile::NonNomFileChanged {
            change_kind,
            relative_path: normalized,
        },
    ))
}

/// Resolved canonical relative path and existing `SQLite` identity for one `.nom` file on disk.
struct ResolvedNomIdentity {
    effective_path: RelativeNomPath,
    indexed_identity: Option<(String, String)>,
    indexed_revision: Option<String>,
}

/// Returns true when `io_error` represents a transient OS sharing or lock contention error
/// (for example Windows `ERROR_SHARING_VIOLATION` / `ERROR_LOCK_VIOLATION` during external saves).
fn is_transient_watch_io_error(io_error: &std::io::Error) -> bool {
    let kind_transient = matches!(
        io_error.kind(),
        ErrorKind::PermissionDenied | ErrorKind::WouldBlock | ErrorKind::Interrupted
    );
    #[cfg(windows)]
    {
        kind_transient || matches!(io_error.raw_os_error(), Some(32 | 33))
    }
    #[cfg(not(windows))]
    {
        kind_transient
    }
}

/// Accumulates one single-file reconciliation outcome into `report`.
fn record_reconcile_outcome(
    report: &mut ExternalVaultReconcileReport,
    outcome: &ExternalFileReconcileOutcome,
) {
    match outcome {
        ExternalFileReconcileOutcome::EntityCreated { .. } => {
            report.entities_created = report.entities_created.saturating_add(1);
        }
        ExternalFileReconcileOutcome::EntityDeleted { .. } => {
            report.entities_deleted = report.entities_deleted.saturating_add(1);
        }
        ExternalFileReconcileOutcome::EntityMoved { .. } => {
            report.entities_moved = report.entities_moved.saturating_add(1);
        }
        ExternalFileReconcileOutcome::EntityUpdated { .. } => {
            report.entities_updated = report.entities_updated.saturating_add(1);
        }
        ExternalFileReconcileOutcome::FileChanged { .. } => {
            report.files_changed = report.files_changed.saturating_add(1);
        }
        ExternalFileReconcileOutcome::Unchanged => {
            report.unchanged = report.unchanged.saturating_add(1);
        }
    }
}

/// Derives the effective vault-relative `.nom` path, any indexed `(entity_id, indexed_path)`
/// occupying the exact same physical file on disk as `canonical_file`, and its stored `SQLite`
/// `sha256:` revision when matched at the exact canonical relative path.
fn resolve_reconcile_nom_identity(
    files: &FileStore,
    index: &IndexService,
    requested_path: &RelativeNomPath,
    canonical_file: &Path,
) -> Result<ResolvedNomIdentity, CoreError> {
    let canonical_relative = files
        .canonical_relative_path(canonical_file)
        .unwrap_or_else(|| requested_path.as_str().to_owned());
    if let Some((entity_id, revision)) = index.find_entity_revision_by_path(&canonical_relative)? {
        let effective = RelativeNomPath::parse(&canonical_relative)?;
        return Ok(ResolvedNomIdentity {
            effective_path: effective,
            indexed_identity: Some((entity_id, canonical_relative)),
            indexed_revision: Some(revision),
        });
    }

    for (candidate_id, candidate_path) in
        index.find_entities_by_path_case_insensitive(&canonical_relative)?
    {
        if candidate_path.as_str() == canonical_relative {
            continue;
        }
        if matches!(
            files.resolve_contained_nom_file_with_identity(&candidate_path, canonical_file),
            Ok((_, true))
        ) {
            let indexed_path_str = candidate_path.as_str().to_owned();
            let use_indexed_path =
                cfg!(unix) && files.has_exact_on_disk_spelling(&indexed_path_str);
            let effective = if use_indexed_path {
                candidate_path
            } else {
                RelativeNomPath::parse(&canonical_relative)?
            };
            return Ok(ResolvedNomIdentity {
                effective_path: effective,
                indexed_identity: Some((candidate_id, indexed_path_str)),
                indexed_revision: None,
            });
        }
    }

    Ok(ResolvedNomIdentity {
        effective_path: RelativeNomPath::parse(&canonical_relative)?,
        indexed_identity: None,
        indexed_revision: None,
    })
}
