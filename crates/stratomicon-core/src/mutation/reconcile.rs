// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! External filesystem change reconciliation executed through [`MutationCoordinator`].
//!
//! External changes (from a local filesystem watcher or `WebDAV` sync) run Stage 1 (inspect and
//! classify), Stage 2 (revision check hook), an explicit Stage 3 no-op (never rewriting disk),
//! Stage 4 (`SQLite` index update), and Stage 5 (`EventBus` publication).

use std::io::ErrorKind;
use std::path::Path;

use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_plugin::has_nom_extension;

use crate::error::CoreError;
use crate::events::{CoreEvent, ExternalFileReconcileOutcome, VaultFileChangeKind};
use crate::fs_util::FileStatSignature;
use crate::index_health::{DirtyLedgerScope, IndexHealthStatus};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::revision::Revision;
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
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
}

impl WithIndexStatus for ReconciledExternalOutput {
    fn set_index_status(&mut self, _status: IndexHealthStatus) {}
}

impl<R: RevisionGuard, H: IndexHealthObserver> MutationCoordinator<'_, R, H> {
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
            |_files, index, rulesets, plan| match plan {
                PreparedExternalReconcile::Unchanged => {
                    Stage4Outcome::Synced(ReconciledExternalOutput {
                        entity_delta: None,
                        invalidated_nom: None,
                        outcome: ExternalFileReconcileOutcome::Unchanged,
                        replaced_entity: None,
                        revision: None,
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
                    })
                }
                PreparedExternalReconcile::NonNomFileChanged {
                    change_kind,
                    relative_path,
                } => Stage4Outcome::Synced(ReconciledExternalOutput {
                    entity_delta: None,
                    invalidated_nom: None,
                    outcome: ExternalFileReconcileOutcome::FileChanged {
                        change_kind,
                        relative_path,
                    },
                    replaced_entity: None,
                    revision: None,
                }),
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
                    }
                    ExternalFileReconcileOutcome::Unchanged => {}
                }
            },
        )?;
        Ok(result.outcome)
    }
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
    let (effective_nom, existing_indexed) =
        resolve_reconcile_nom_identity(files, index, relative_path, &canonical_file)?;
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
        Err(CoreError::PathExcluded) => {
            return Ok(PreparedStage::new(
                validated.as_str().to_owned(),
                ObservedRevision::absent(),
                PreparedExternalReconcile::Unchanged,
            ));
        }
        Err(_) => (VaultFileChangeKind::Deleted, ObservedRevision::absent()),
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

/// Derives the effective vault-relative `.nom` path and any indexed `(entity_id, indexed_path)`
/// occupying the exact same physical file on disk as `canonical_file`.
fn resolve_reconcile_nom_identity(
    files: &FileStore,
    index: &IndexService,
    requested_path: &RelativeNomPath,
    canonical_file: &Path,
) -> Result<(RelativeNomPath, Option<(String, String)>), CoreError> {
    let canonical_relative = files
        .canonical_relative_path(canonical_file)
        .unwrap_or_else(|| requested_path.as_str().to_owned());
    if let Some(entity_id) = index.find_entity_id_by_path(&canonical_relative)? {
        let effective = RelativeNomPath::parse(&canonical_relative)?;
        return Ok((effective, Some((entity_id, canonical_relative))));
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
            return Ok((effective, Some((candidate_id, indexed_path_str))));
        }
    }

    Ok((RelativeNomPath::parse(&canonical_relative)?, None))
}
