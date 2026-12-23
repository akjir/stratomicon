// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! External filesystem change reconciliation executed through [`MutationCoordinator`].
//!
//! External changes (from a local filesystem watcher or `WebDAV` sync) run Stage 1 (inspect and
//! classify), Stage 2 (revision check hook), an explicit Stage 3 no-op (never rewriting disk),
//! Stage 4 (`SQLite` index update), and Stage 5 (`EventBus` publication).

use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_plugin::has_nom_extension;

use crate::error::CoreError;
use crate::events::{CoreEvent, ExternalFileReconcileOutcome, VaultFileChangeKind};
use crate::fs_util::FileStatSignature;
use crate::index_health::{DirtyLedgerScope, IndexHealthStatus};
use crate::revision::Revision;
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
use crate::storage::files::FileStore;
use crate::storage::index::IndexService;

use super::coordinator::MutationCoordinator;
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
        previous_id_at_path: Option<String>,
        previous_path: Option<RelativeNomPath>,
        relative_path: RelativeNomPath,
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

/// Internal Stage 4 result pairing the public reconciliation outcome with observed delta metadata.
struct ReconciledExternalOutput {
    entity_delta: Option<ReconciledEntityDelta>,
    outcome: ExternalFileReconcileOutcome,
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
                        outcome: ExternalFileReconcileOutcome::Unchanged,
                        revision: None,
                    })
                }
                PreparedExternalReconcile::DeleteIndexedNom {
                    entity_id,
                    relative_path,
                } => match index.delete_entity(&entity_id) {
                    Ok(()) => Stage4Outcome::Synced(ReconciledExternalOutput {
                        entity_delta: None,
                        outcome: ExternalFileReconcileOutcome::EntityDeleted {
                            entity_id,
                            relative_path,
                        },
                        revision: None,
                    }),
                    Err(error) => Stage4Outcome::Failed(error),
                },
                PreparedExternalReconcile::InvalidateIndexedNom {
                    existing_id,
                    relative_path,
                    revision,
                } => {
                    if let Some(id) = existing_id {
                        if let Err(error) = index.delete_entity(&id) {
                            return Stage4Outcome::Failed(error);
                        }
                    }
                    Stage4Outcome::Synced(ReconciledExternalOutput {
                        entity_delta: None,
                        outcome: ExternalFileReconcileOutcome::FileChanged {
                            change_kind: VaultFileChangeKind::Modified,
                            relative_path,
                        },
                        revision,
                    })
                }
                PreparedExternalReconcile::NonNomFileChanged {
                    change_kind,
                    relative_path,
                } => Stage4Outcome::Synced(ReconciledExternalOutput {
                    entity_delta: None,
                    outcome: ExternalFileReconcileOutcome::FileChanged {
                        change_kind,
                        relative_path,
                    },
                    revision: None,
                }),
                PreparedExternalReconcile::UpsertNom {
                    entity_directive,
                    entity_id,
                    file,
                    previous_id_at_path,
                    previous_path,
                    relative_path,
                    revision,
                    stat,
                } => {
                    if let Some(old_id_at_path) = previous_id_at_path {
                        if old_id_at_path != entity_id {
                            if let Err(error) = index.delete_entity(&old_id_at_path) {
                                return Stage4Outcome::Failed(error);
                            }
                        }
                    }
                    if let Err(error) =
                        index.upsert_entity(&relative_path, &file, rulesets, stat, &revision)
                    {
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
                        outcome,
                        revision: Some(revision),
                    })
                }
            },
            |sink, reconciled| match &reconciled.outcome {
                ExternalFileReconcileOutcome::EntityCreated {
                    entity_directive,
                    entity_id,
                    relative_path,
                } => {
                    let delta = reconciled.entity_delta.as_ref();
                    sink.emit(CoreEvent::EntityCreated {
                        block_count: delta.and_then(|item| item.block_count),
                        entity_directive: entity_directive.clone(),
                        entity_id: entity_id.clone(),
                        modified: delta.and_then(|item| item.modified.clone()),
                        relative_path: relative_path.clone(),
                        revision: reconciled.revision.clone(),
                        title: delta.map(|item| item.title.clone()).unwrap_or_default(),
                    });
                }
                ExternalFileReconcileOutcome::EntityDeleted {
                    entity_id,
                    relative_path,
                } => {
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
                    let title = reconciled
                        .entity_delta
                        .as_ref()
                        .map(|item| item.title.clone())
                        .unwrap_or_default();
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
                    let delta = reconciled.entity_delta.as_ref();
                    sink.emit(CoreEvent::EntityUpdated {
                        block_count: delta.and_then(|item| item.block_count),
                        entity_directive: delta
                            .map(|item| item.entity_directive.clone())
                            .unwrap_or_default(),
                        entity_id: entity_id.clone(),
                        modified: delta.and_then(|item| item.modified.clone()),
                        relative_path: relative_path.clone(),
                        revision: reconciled.revision.clone(),
                        title: delta.map(|item| item.title.clone()).unwrap_or_default(),
                    });
                }
                ExternalFileReconcileOutcome::FileChanged {
                    change_kind,
                    relative_path,
                } => {
                    sink.emit(CoreEvent::VaultFileChanged {
                        change_kind: *change_kind,
                        relative_path: relative_path.clone(),
                        revision: reconciled.revision.clone(),
                    });
                }
                ExternalFileReconcileOutcome::Unchanged => {}
            },
        )?;
        Ok(result.outcome)
    }
}

/// Inspects an externally modified path read-only and prepares the exact reconciliation plan.
fn prepare_external_reconcile(
    files: &FileStore,
    index: &IndexService,
    raw_relative_path: &str,
) -> Result<PreparedStage<PreparedExternalReconcile>, CoreError> {
    let validated = RelativeVaultPath::parse(raw_relative_path)?;
    if has_nom_extension(validated.as_str()) {
        let nom_path = RelativeNomPath::parse(validated.as_str())?;
        return prepare_external_nom_reconcile(files, index, nom_path);
    }

    let (change_kind, observed) = match files.resolve_contained_file(&validated) {
        Ok(_) => (
            VaultFileChangeKind::Modified,
            ObservedRevision::UncheckedExisting,
        ),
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

/// Inspects an externally changed `.nom` file read-only without following symlinks.
fn prepare_external_nom_reconcile(
    files: &FileStore,
    index: &IndexService,
    relative_path: RelativeNomPath,
) -> Result<PreparedStage<PreparedExternalReconcile>, CoreError> {
    let path_str = relative_path.as_str().to_owned();
    let canonical_file = match files.resolve_contained_nom_file(&relative_path) {
        Ok(path) => path,
        Err(CoreError::FileNotFound) => {
            if let Some(existing_id) = index.find_entity_id_by_path(&path_str)? {
                return Ok(PreparedStage::new(
                    path_str.clone(),
                    ObservedRevision::absent(),
                    PreparedExternalReconcile::DeleteIndexedNom {
                        entity_id: existing_id,
                        relative_path: path_str.clone(),
                    },
                )
                .with_dirty_scope(DirtyLedgerScope::SinglePath(path_str)));
            }
            return Ok(PreparedStage::new(
                path_str,
                ObservedRevision::absent(),
                PreparedExternalReconcile::Unchanged,
            ));
        }
        Err(_) => {
            if let Some(existing_id) = index.find_entity_id_by_path(&path_str)? {
                return Ok(PreparedStage::new(
                    path_str.clone(),
                    ObservedRevision::absent(),
                    PreparedExternalReconcile::InvalidateIndexedNom {
                        existing_id: Some(existing_id),
                        relative_path: path_str.clone(),
                        revision: None,
                    },
                )
                .with_dirty_scope(DirtyLedgerScope::SinglePath(path_str)));
            }
            return Ok(PreparedStage::new(
                path_str,
                ObservedRevision::absent(),
                PreparedExternalReconcile::Unchanged,
            ));
        }
    };

    let stat = FileStore::stat_signature_at(&canonical_file);
    let existing_id_at_path = index.find_entity_id_by_path(&path_str)?;

    let Ok(raw_nom) = FileStore::read_bounded_nom_at(&canonical_file) else {
        return Ok(PreparedStage::new(
            path_str.clone(),
            ObservedRevision::UncheckedExisting,
            PreparedExternalReconcile::InvalidateIndexedNom {
                existing_id: existing_id_at_path,
                relative_path: path_str,
                revision: None,
            },
        ));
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
        ));
    };

    let entity_id = file.entity.id.clone();
    let entity_directive = file.entity.directive.clone();
    let previous_path = index.find_relative_path(&entity_id)?;
    if let Some(ref old_path) = previous_path {
        if old_path != &relative_path && files.resolve_contained_nom_file(old_path).is_ok() {
            return Ok(PreparedStage::new(
                path_str.clone(),
                observed,
                PreparedExternalReconcile::InvalidateIndexedNom {
                    existing_id: existing_id_at_path,
                    relative_path: path_str,
                    revision: Some(file_revision.into_string()),
                },
            ));
        }
    }

    let dirty_scope = match &previous_path {
        Some(old_path) if old_path != &relative_path => {
            DirtyLedgerScope::PairPaths(old_path.as_str().to_owned(), path_str.clone())
        }
        _ => DirtyLedgerScope::SinglePath(path_str.clone()),
    };

    Ok(PreparedStage::new(
        path_str,
        observed,
        PreparedExternalReconcile::UpsertNom {
            entity_directive,
            entity_id,
            file: Box::new(file),
            previous_id_at_path: existing_id_at_path,
            previous_path,
            relative_path,
            revision: file_revision.into_string(),
            stat,
        },
    )
    .with_dirty_scope(dirty_scope))
}
