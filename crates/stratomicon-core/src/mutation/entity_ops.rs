// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structured `.nom` entity mutations, deliberate raw `.nom` edits, and entity move/delete
//! operations executed through [`MutationCoordinator`].

use std::path::PathBuf;

use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{
    parse_nom_base_str, serialize_nom_base_with_indent, EntityNode, FileNode, NomBaseError,
    NOM_BASE_VERSION,
};
use stratomicon_library::{is_valid_directive_name, NomUtcTimestamp};
use stratomicon_ruleset::ValidationReport;

use crate::config::NomFormatOptions;
use crate::error::CoreError;
use crate::events::{CoreEvent, VaultFileChangeKind};
use crate::fs_util::FileStatSignature;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::nom::{
    format_nom_base_source, reconcile_local_save, CreateEntityRequest, EntityDetail, IndexStats,
    NomDiagnostic, RawNomSaveResult,
};
use crate::revision::Revision;
use crate::runtime::RelativeNomPath;
use crate::storage::files::FileStore;

use super::coordinator::MutationCoordinator;
use super::helpers::{
    assemble_entity_detail, assemble_entity_detail_with_validation,
    enforce_structured_ruleset_validation, validate_layer1_for_path,
};
use super::types::{
    IndexHealthObserver, MutationKind, ObservedRevision, PersistedStage, PreparedStage,
    RevisionCheck, RevisionGuard,
};

/// Validated Stage 1 payload for [`MutationCoordinator::create_entity`].
struct PreparedCreateEntity {
    output_source: String,
    reconciled: FileNode,
    relative_path: RelativeNomPath,
    validation: ValidationReport,
}

/// Persisted Stage 3 payload for [`MutationCoordinator::create_entity`].
struct PersistedCreateEntity {
    output_source: String,
    reconciled: FileNode,
    relative_path: RelativeNomPath,
    stat: FileStatSignature,
    validation: ValidationReport,
}

/// Validated Stage 1 ready state for [`MutationCoordinator::save_entity`].
struct ReadySaveEntity {
    absolute_path: PathBuf,
    output_source: String,
    reconciled: FileNode,
    relative_path: RelativeNomPath,
    validation: ValidationReport,
}

/// Validated Stage 1 payload for [`MutationCoordinator::save_entity`].
enum PreparedSaveEntity {
    MissingOnDisk,
    Ready(Box<ReadySaveEntity>),
    UnparseableExisting(NomBaseError),
}

/// Persisted Stage 3 payload for [`MutationCoordinator::save_entity`].
struct PersistedSaveEntity {
    output_source: String,
    reconciled: FileNode,
    relative_path: RelativeNomPath,
    stat: FileStatSignature,
    validation: ValidationReport,
}

/// Validated Stage 1 ready state for [`MutationCoordinator::save_raw_nom`].
struct ReadySaveRawNom {
    absolute_path: PathBuf,
    final_file: FileNode,
    output_source: String,
    relative_path: RelativeNomPath,
}

/// Validated Stage 1 payload for [`MutationCoordinator::save_raw_nom`].
enum PreparedSaveRawNom {
    MissingOnDisk,
    Ready(Box<ReadySaveRawNom>),
}

/// Persisted Stage 3 payload for [`MutationCoordinator::save_raw_nom`].
struct PersistedSaveRawNom {
    final_file: FileNode,
    output_source: String,
    relative_path: RelativeNomPath,
    stat: FileStatSignature,
}

/// Validated Stage 1 branch for [`MutationCoordinator::save_raw_nom_file`].
enum PreparedRawNomFileOutcome {
    Invalid {
        diagnostic: NomDiagnostic,
        raw_source: String,
    },
    Valid {
        final_file: FileNode,
        output_source: String,
    },
}

/// Validated Stage 1 ready state for [`MutationCoordinator::save_raw_nom_file`].
struct ReadySaveRawNomFile {
    absolute_path: PathBuf,
    outcome: PreparedRawNomFileOutcome,
    previous_id_at_path: Option<String>,
    relative_path: RelativeNomPath,
}

/// Validated Stage 1 payload for [`MutationCoordinator::save_raw_nom_file`].
enum PreparedSaveRawNomFile {
    MissingOnDisk,
    Ready(Box<ReadySaveRawNomFile>),
}

/// Persisted Stage 3 payload for [`MutationCoordinator::save_raw_nom_file`].
struct PersistedSaveRawNomFile {
    outcome: PreparedRawNomFileOutcome,
    previous_id_at_path: Option<String>,
    relative_path: RelativeNomPath,
    stat: FileStatSignature,
}

/// Validated Stage 1 plan for [`MutationCoordinator::move_entity`].
enum PreparedMoveEntity {
    MissingOnDisk,
    Move {
        canonical_source: PathBuf,
        current_relative: RelativeNomPath,
        file: FileNode,
        raw_nom: String,
        source_absolute: PathBuf,
        target_relative: RelativeNomPath,
    },
    NoOp {
        current_relative: RelativeNomPath,
        file: FileNode,
        raw_nom: String,
    },
}

/// Persisted Stage 3 result for [`MutationCoordinator::move_entity`].
enum PersistedMoveEntity {
    Moved {
        file: FileNode,
        old_relative: String,
        raw_nom: String,
        stat: FileStatSignature,
        target_relative: RelativeNomPath,
    },
    NoOp {
        current_relative: RelativeNomPath,
        file: FileNode,
        raw_nom: String,
    },
}

/// Completed Stage 4 output for [`MutationCoordinator::move_entity`].
struct MovedEntityOutput {
    detail: EntityDetail,
    old_relative_path: String,
}

/// Validated Stage 1 payload for [`MutationCoordinator::delete_entity`].
struct PreparedDeleteEntity {
    absolute_path: Option<PathBuf>,
    relative_path: RelativeNomPath,
}

/// Completed Stage 4 output for [`MutationCoordinator::delete_entity`].
struct DeletedEntityOutput {
    relative_path: String,
    stats: IndexStats,
}

impl<R: RevisionGuard, H: IndexHealthObserver> MutationCoordinator<'_, R, H> {
    /// Creates a new Layer-1-valid `.nom` entity through the five-stage pipeline, enforcing Layer 2
    /// `Error` validation when matched, persisting atomically, indexing, and emitting [`CoreEvent::EntityCreated`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on validation, revision check, persistence, or indexing failure.
    pub(crate) fn create_entity(
        &mut self,
        request: &CreateEntityRequest,
        indent_width: usize,
        retention_days: i64,
    ) -> Result<EntityDetail, CoreError> {
        let check = RevisionCheck::MustNotExist;
        self.run_five_stage_pipeline(
            MutationKind::StructuredNom,
            &check,
            |files, index, rulesets| {
                if !is_valid_directive_name(&request.directive) || request.directive == "deleted" {
                    return Err(CoreError::InvalidIdentifier);
                }
                let relative_path = FileStore::resolve_create_nom_path(request)?;
                let target_exists =
                    files.verify_create_target_parent_and_exists(relative_path.as_str())?;
                let observed = if target_exists {
                    ObservedRevision::UncheckedExisting
                } else {
                    ObservedRevision::absent()
                };

                let entity_id = index.allocate_unique_entity_id()?;
                let now = NomUtcTimestamp::now();
                let candidate = FileNode {
                    deleted: Vec::new(),
                    entity: EntityNode {
                        blocks: request.blocks.clone(),
                        directive: request.directive.clone(),
                        fields: request.fields.clone(),
                        id: entity_id,
                        modified: now,
                        span: None,
                    },
                    nom_version: NOM_BASE_VERSION.to_owned(),
                };
                let reconciled = reconcile_local_save(None, candidate, now, retention_days)?;
                let output_source = serialize_nom_base_with_indent(&reconciled, indent_width)?;
                let validation = enforce_structured_ruleset_validation(&reconciled, rulesets)?;
                let target_path = relative_path.as_str().to_owned();
                Ok(PreparedStage::new(
                    target_path,
                    observed,
                    PreparedCreateEntity {
                        output_source,
                        reconciled,
                        relative_path,
                        validation,
                    },
                ))
            },
            |files, prepared| {
                let absolute_path =
                    files.prepare_create_target_for_write(prepared.relative_path.as_str())?;
                let stat =
                    files.write_nom_atomically_new(&absolute_path, &prepared.output_source)?;
                Ok(PersistedStage::committed(PersistedCreateEntity {
                    output_source: prepared.output_source,
                    reconciled: prepared.reconciled,
                    relative_path: prepared.relative_path,
                    stat,
                    validation: prepared.validation,
                }))
            },
            |_files, index, rulesets, persisted| {
                index.upsert_entity(
                    &persisted.relative_path,
                    &persisted.reconciled,
                    rulesets,
                    persisted.stat,
                )?;
                assemble_entity_detail_with_validation(
                    index,
                    &persisted.relative_path,
                    persisted.output_source,
                    persisted.reconciled,
                    persisted.validation,
                )
            },
            |sink, detail| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Nom),
                    "entity.create",
                    None,
                    |fields| {
                        fields.insert("id".to_owned(), detail.file.entity.id.clone());
                        fields.insert("path".to_owned(), detail.relative_path.clone());
                        fields.insert("directive".to_owned(), detail.file.entity.directive.clone());
                    },
                );
                sink.emit(CoreEvent::EntityCreated {
                    entity_directive: detail.file.entity.directive.clone(),
                    entity_id: detail.file.entity.id.clone(),
                    relative_path: detail.relative_path.clone(),
                    revision: Some(detail.revision.clone()),
                });
            },
        )
    }

    /// Deletes a `.nom` entity from disk and `SQLite` through the five-stage pipeline and emits
    /// [`CoreEvent::EntityDeleted`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the entity is missing, revision check fails, symlinked, or deletion/indexing fails.
    pub(crate) fn delete_entity(
        &mut self,
        entity_id: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<IndexStats, CoreError> {
        let entity_id_owned = entity_id.to_owned();
        let check = RevisionCheck::OptionalExact(expected_revision.cloned());
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, index, _rulesets| {
                let relative_path = index.require_relative_path(entity_id)?;
                let (absolute_path, observed_revision) =
                    match files.resolve_contained_nom_file(&relative_path) {
                        Ok(path) => {
                            let observed = if expected_revision.is_some() {
                                match FileStore::hash_regular_file_at(&path)? {
                                    Some(revision) => ObservedRevision::present(revision),
                                    None => ObservedRevision::absent(),
                                }
                            } else {
                                ObservedRevision::UncheckedExisting
                            };
                            (Some(path), observed)
                        }
                        Err(CoreError::FileNotFound) => (None, ObservedRevision::absent()),
                        Err(error) => return Err(error),
                    };
                let target_path = relative_path.as_str().to_owned();
                Ok(PreparedStage::new(
                    target_path,
                    observed_revision,
                    PreparedDeleteEntity {
                        absolute_path,
                        relative_path,
                    },
                ))
            },
            |files, prepared| {
                let committed = if let Some(path) = prepared.absolute_path {
                    files.remove_resolved_file_checked(
                        &path,
                        prepared.relative_path.as_str(),
                        expected_revision,
                    )?;
                    true
                } else {
                    false
                };
                if committed {
                    Ok(PersistedStage::committed(prepared.relative_path))
                } else {
                    Ok(PersistedStage::no_disk_commit(prepared.relative_path))
                }
            },
            |_files, index, _rulesets, relative_path| {
                index.delete_entity(&entity_id_owned)?;
                let stats = index.get_stats()?;
                Ok(DeletedEntityOutput {
                    relative_path: relative_path.as_str().to_owned(),
                    stats,
                })
            },
            |sink, output| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Nom),
                    "entity.delete",
                    None,
                    |fields| {
                        fields.insert("id".to_owned(), entity_id_owned.clone());
                        fields.insert("entities".to_owned(), output.stats.entity_count.to_string());
                    },
                );
                sink.emit(CoreEvent::EntityDeleted {
                    entity_id: entity_id_owned.clone(),
                    relative_path: output.relative_path.clone(),
                });
            },
        )?;
        Ok(output.stats)
    }

    /// Moves or renames a `.nom` file through the five-stage pipeline while preserving its stable
    /// Base62 entity ID, updating `SQLite` in place and emitting [`CoreEvent::EntityMoved`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the entity is missing, revision check fails, target path is
    /// unsafe/occupied, or moving fails.
    pub(crate) fn move_entity(
        &mut self,
        entity_id: &str,
        new_relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<EntityDetail, CoreError> {
        let entity_id_owned = entity_id.to_owned();
        let check = RevisionCheck::OptionalExact(expected_revision.cloned());
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, index, _rulesets| {
                let current_relative = index.require_relative_path(entity_id)?;
                let target_relative = RelativeNomPath::parse(new_relative_path)?;
                let canonical_source = match files.resolve_contained_nom_file(&current_relative) {
                    Ok(path) => path,
                    Err(CoreError::FileNotFound) if expected_revision.is_some() => {
                        return Ok(PreparedStage::new(
                            current_relative.as_str().to_owned(),
                            ObservedRevision::absent(),
                            PreparedMoveEntity::MissingOnDisk,
                        ));
                    }
                    Err(error) => return Err(error),
                };
                let raw_nom = FileStore::read_bounded_nom_at(&canonical_source)?;
                let observed = ObservedRevision::present(Revision::from_bytes(raw_nom.as_bytes()));
                let file = parse_nom_base_str(&raw_nom)?;

                if current_relative == target_relative {
                    let target_path = current_relative.as_str().to_owned();
                    return Ok(PreparedStage::new(
                        target_path,
                        observed,
                        PreparedMoveEntity::NoOp {
                            current_relative,
                            file,
                            raw_nom,
                        },
                    ));
                }

                files.verify_move_target_preconditions(
                    &canonical_source,
                    current_relative.as_str(),
                    target_relative.as_str(),
                )?;
                let source_absolute = files.absolute_path_for_nom(&current_relative);
                let target_path = current_relative.as_str().to_owned();
                Ok(PreparedStage::new(
                    target_path,
                    observed,
                    PreparedMoveEntity::Move {
                        canonical_source,
                        current_relative,
                        file,
                        raw_nom,
                        source_absolute,
                        target_relative,
                    },
                ))
            },
            |files, prepared| match prepared {
                PreparedMoveEntity::MissingOnDisk => Err(CoreError::FileNotFound),
                PreparedMoveEntity::NoOp {
                    current_relative,
                    file,
                    raw_nom,
                } => Ok(PersistedStage::no_disk_commit(PersistedMoveEntity::NoOp {
                    current_relative,
                    file,
                    raw_nom,
                })),
                PreparedMoveEntity::Move {
                    canonical_source,
                    current_relative,
                    file,
                    raw_nom,
                    source_absolute,
                    target_relative,
                } => {
                    let target_absolute = files.prepare_move_target_for_write(
                        &canonical_source,
                        current_relative.as_str(),
                        target_relative.as_str(),
                    )?;
                    let stat = files.rename_file_checked(
                        &source_absolute,
                        current_relative.as_str(),
                        &target_absolute,
                        expected_revision,
                    )?;
                    Ok(PersistedStage::committed(PersistedMoveEntity::Moved {
                        file,
                        old_relative: current_relative.as_str().to_owned(),
                        raw_nom,
                        stat,
                        target_relative,
                    }))
                }
            },
            |_files, index, rulesets, persisted| match persisted {
                PersistedMoveEntity::NoOp {
                    current_relative,
                    file,
                    raw_nom,
                } => {
                    let old_relative_path = current_relative.as_str().to_owned();
                    let detail =
                        assemble_entity_detail(index, &current_relative, raw_nom, file, rulesets)?;
                    Ok(MovedEntityOutput {
                        detail,
                        old_relative_path,
                    })
                }
                PersistedMoveEntity::Moved {
                    file,
                    old_relative,
                    raw_nom,
                    stat,
                    target_relative,
                } => {
                    index.update_entity_path(&entity_id_owned, &target_relative, stat)?;
                    let detail =
                        assemble_entity_detail(index, &target_relative, raw_nom, file, rulesets)?;
                    Ok(MovedEntityOutput {
                        detail,
                        old_relative_path: old_relative,
                    })
                }
            },
            |sink, output| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Nom),
                    "entity.move",
                    None,
                    |fields| {
                        fields.insert("id".to_owned(), output.detail.file.entity.id.clone());
                        fields.insert("path".to_owned(), output.detail.relative_path.clone());
                    },
                );
                if output.old_relative_path != output.detail.relative_path {
                    sink.emit(CoreEvent::EntityMoved {
                        entity_id: output.detail.file.entity.id.clone(),
                        new_relative_path: output.detail.relative_path.clone(),
                        old_relative_path: output.old_relative_path.clone(),
                    });
                }
            },
        )?;
        Ok(output.detail)
    }

    /// Reconciles, validates (Layer 1 + `NOM Sync 1.0.0` + Layer 2 `Error` gate), persists
    /// atomically with Stage 2 and Stage 3 OCC verification, indexes, and emits
    /// [`CoreEvent::EntityUpdated`] for a structured [`FileNode`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on missing entity, identity mismatch, validation, revision conflict,
    /// persistence, or indexing failure.
    pub(crate) fn save_entity(
        &mut self,
        file: &FileNode,
        expected_revision: &Revision,
        indent_width: usize,
        retention_days: i64,
    ) -> Result<EntityDetail, CoreError> {
        let check = RevisionCheck::Exact(expected_revision.clone());
        self.run_five_stage_pipeline(
            MutationKind::StructuredNom,
            &check,
            |files, index, rulesets| {
                let relative_path = index.require_relative_path(&file.entity.id)?;
                let target_path = relative_path.as_str().to_owned();
                let absolute_path = match files.resolve_contained_nom_file(&relative_path) {
                    Ok(path) => path,
                    Err(CoreError::FileNotFound) => {
                        return Ok(PreparedStage::new(
                            target_path,
                            ObservedRevision::absent(),
                            PreparedSaveEntity::MissingOnDisk,
                        ));
                    }
                    Err(error) => return Err(error),
                };
                let existing_raw = match FileStore::read_bounded_nom_at(&absolute_path) {
                    Ok(raw) => raw,
                    Err(read_error) => {
                        if let Ok(Some(current_rev)) =
                            FileStore::hash_regular_file_at(&absolute_path)
                        {
                            if &current_rev != expected_revision {
                                return Ok(PreparedStage::new(
                                    target_path,
                                    ObservedRevision::present(current_rev),
                                    PreparedSaveEntity::MissingOnDisk,
                                ));
                            }
                        }
                        return Err(read_error);
                    }
                };
                let observed =
                    ObservedRevision::present(Revision::from_bytes(existing_raw.as_bytes()));
                let existing_file = match parse_nom_base_str(&existing_raw) {
                    Ok(parsed) => parsed,
                    Err(nom_error) => {
                        return Ok(PreparedStage::new(
                            target_path,
                            observed,
                            PreparedSaveEntity::UnparseableExisting(nom_error),
                        ));
                    }
                };

                let reconciled = reconcile_local_save(
                    Some(&existing_file),
                    file.clone(),
                    NomUtcTimestamp::now(),
                    retention_days,
                )?;
                let output_source = serialize_nom_base_with_indent(&reconciled, indent_width)?;
                let validation = enforce_structured_ruleset_validation(&reconciled, rulesets)?;
                Ok(PreparedStage::new(
                    target_path,
                    observed,
                    PreparedSaveEntity::Ready(Box::new(ReadySaveEntity {
                        absolute_path,
                        output_source,
                        reconciled,
                        relative_path,
                        validation,
                    })),
                ))
            },
            |files, prepared| match prepared {
                PreparedSaveEntity::MissingOnDisk => Err(CoreError::FileNotFound),
                PreparedSaveEntity::UnparseableExisting(nom_error) => {
                    Err(CoreError::NomBase(nom_error))
                }
                PreparedSaveEntity::Ready(ready) => {
                    let ReadySaveEntity {
                        absolute_path,
                        output_source,
                        reconciled,
                        relative_path,
                        validation,
                    } = *ready;
                    let stat = files.write_nom_atomically_checked(
                        &absolute_path,
                        relative_path.as_str(),
                        &output_source,
                        expected_revision,
                    )?;
                    Ok(PersistedStage::committed(PersistedSaveEntity {
                        output_source,
                        reconciled,
                        relative_path,
                        stat,
                        validation,
                    }))
                }
            },
            |_files, index, rulesets, persisted| {
                index.upsert_entity(
                    &persisted.relative_path,
                    &persisted.reconciled,
                    rulesets,
                    persisted.stat,
                )?;
                assemble_entity_detail_with_validation(
                    index,
                    &persisted.relative_path,
                    persisted.output_source,
                    persisted.reconciled,
                    persisted.validation,
                )
            },
            |sink, detail| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Nom),
                    "entity.save",
                    None,
                    |fields| {
                        fields.insert("id".to_owned(), detail.file.entity.id.clone());
                        fields.insert(
                            "blocks".to_owned(),
                            detail.file.entity.blocks.len().to_string(),
                        );
                    },
                );
                sink.emit(CoreEvent::EntityUpdated {
                    entity_id: detail.file.entity.id.clone(),
                    relative_path: detail.relative_path.clone(),
                    revision: Some(detail.revision.clone()),
                });
            },
        )
    }

    /// Parses and saves raw `.nom` text by entity ID through the five-stage pipeline (Layer-1-gated
    /// with ID/directive immutability, non-blocking on Layer 2, strict OCC verification).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on bounds, Layer 1 syntax, ID/directive mismatch, revision conflict,
    /// or I/O failure.
    pub(crate) fn save_raw_nom(
        &mut self,
        entity_id: &str,
        raw_source: &str,
        expected_revision: &Revision,
        indent_width: usize,
    ) -> Result<EntityDetail, CoreError> {
        let raw_len = raw_source.len();
        let check = RevisionCheck::Exact(expected_revision.clone());
        self.run_five_stage_pipeline(
            MutationKind::RawNomEdit,
            &check,
            |files, index, _rulesets| {
                if raw_source.len() > MAX_FILE_BYTES {
                    return Err(CoreError::NomFileTooLarge {
                        length: raw_source.len(),
                        max_length: MAX_FILE_BYTES,
                    });
                }
                let parsed = parse_nom_base_str(raw_source)?;
                if parsed.entity.id != entity_id {
                    return Err(CoreError::EntityIdMismatch);
                }
                let relative_path = index.require_relative_path(entity_id)?;
                let target_path = relative_path.as_str().to_owned();
                let absolute_path = match files.resolve_contained_nom_file(&relative_path) {
                    Ok(path) => path,
                    Err(CoreError::FileNotFound) => {
                        return Ok(PreparedStage::new(
                            target_path,
                            ObservedRevision::absent(),
                            PreparedSaveRawNom::MissingOnDisk,
                        ));
                    }
                    Err(error) => return Err(error),
                };
                let existing_raw = match FileStore::read_bounded_nom_at(&absolute_path) {
                    Ok(raw) => raw,
                    Err(read_error) => {
                        if let Ok(Some(current_rev)) =
                            FileStore::hash_regular_file_at(&absolute_path)
                        {
                            if &current_rev != expected_revision {
                                return Ok(PreparedStage::new(
                                    target_path,
                                    ObservedRevision::present(current_rev),
                                    PreparedSaveRawNom::MissingOnDisk,
                                ));
                            }
                        }
                        return Err(read_error);
                    }
                };
                let observed =
                    ObservedRevision::present(Revision::from_bytes(existing_raw.as_bytes()));
                if let Ok(existing_file) = parse_nom_base_str(&existing_raw) {
                    if existing_file.entity.directive != parsed.entity.directive {
                        return Err(CoreError::EntityDirectiveMismatch);
                    }
                }
                let output_source = format_nom_base_source(raw_source, indent_width)?;
                let final_file = if output_source == raw_source {
                    parsed
                } else {
                    parse_nom_base_str(&output_source)?
                };
                Ok(PreparedStage::new(
                    target_path,
                    observed,
                    PreparedSaveRawNom::Ready(Box::new(ReadySaveRawNom {
                        absolute_path,
                        final_file,
                        output_source,
                        relative_path,
                    })),
                ))
            },
            |files, prepared| match prepared {
                PreparedSaveRawNom::MissingOnDisk => Err(CoreError::FileNotFound),
                PreparedSaveRawNom::Ready(ready) => {
                    let ReadySaveRawNom {
                        absolute_path,
                        final_file,
                        output_source,
                        relative_path,
                    } = *ready;
                    let stat = files.write_nom_atomically_checked(
                        &absolute_path,
                        relative_path.as_str(),
                        &output_source,
                        expected_revision,
                    )?;
                    Ok(PersistedStage::committed(PersistedSaveRawNom {
                        final_file,
                        output_source,
                        relative_path,
                        stat,
                    }))
                }
            },
            |_files, index, rulesets, persisted| {
                index.upsert_entity(
                    &persisted.relative_path,
                    &persisted.final_file,
                    rulesets,
                    persisted.stat,
                )?;
                assemble_entity_detail(
                    index,
                    &persisted.relative_path,
                    persisted.output_source,
                    persisted.final_file,
                    rulesets,
                )
            },
            |sink, detail| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Nom),
                    "entity.save_raw",
                    None,
                    |fields| {
                        fields.insert("id".to_owned(), detail.file.entity.id.clone());
                        fields.insert("bytes".to_owned(), raw_len.to_string());
                    },
                );
                sink.emit(CoreEvent::EntityUpdated {
                    entity_id: detail.file.entity.id.clone(),
                    relative_path: detail.relative_path.clone(),
                    revision: Some(detail.revision.clone()),
                });
            },
        )
    }

    /// Saves raw `.nom` text by relative path through the five-stage pipeline, tolerating Layer 1
    /// syntax errors while enforcing strict OCC verification, updating `SQLite`, and emitting
    /// matching domain events.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is invalid, exceeds size bounds, fails revision
    /// verification, or fails disk/index persistence.
    pub(crate) fn save_raw_nom_file(
        &mut self,
        relative_path: &str,
        raw_source: &str,
        expected_revision: &Revision,
        format_options: NomFormatOptions,
    ) -> Result<RawNomSaveResult, CoreError> {
        let raw_len = raw_source.len();
        let check = RevisionCheck::Exact(expected_revision.clone());
        self.run_five_stage_pipeline(
            MutationKind::RawNomEdit,
            &check,
            |files, index, _rulesets| {
                let validated = RelativeNomPath::parse(relative_path)?;
                let target_path = validated.as_str().to_owned();
                if raw_source.len() > MAX_FILE_BYTES {
                    return Err(CoreError::NomFileTooLarge {
                        length: raw_source.len(),
                        max_length: MAX_FILE_BYTES,
                    });
                }
                let absolute_path = match files.resolve_contained_nom_file(&validated) {
                    Ok(path) => path,
                    Err(CoreError::FileNotFound) => {
                        return Ok(PreparedStage::new(
                            target_path,
                            ObservedRevision::absent(),
                            PreparedSaveRawNomFile::MissingOnDisk,
                        ));
                    }
                    Err(error) => return Err(error),
                };
                let observed = match FileStore::hash_regular_file_at(&absolute_path)? {
                    Some(revision) => ObservedRevision::present(revision),
                    None => {
                        return Ok(PreparedStage::new(
                            target_path,
                            ObservedRevision::absent(),
                            PreparedSaveRawNomFile::MissingOnDisk,
                        ));
                    }
                };
                let previous_id_at_path = index.find_entity_id_by_path(validated.as_str())?;
                let outcome = match validate_layer1_for_path(index, Some(&validated), raw_source)? {
                    Ok(file) => {
                        let output_source = if format_options.auto_format {
                            format_nom_base_source(raw_source, format_options.tab_width)?
                        } else {
                            raw_source.to_owned()
                        };
                        let final_file = if output_source == raw_source {
                            file
                        } else {
                            parse_nom_base_str(&output_source)?
                        };
                        PreparedRawNomFileOutcome::Valid {
                            final_file,
                            output_source,
                        }
                    }
                    Err(diagnostic) => PreparedRawNomFileOutcome::Invalid {
                        diagnostic,
                        raw_source: raw_source.to_owned(),
                    },
                };
                Ok(PreparedStage::new(
                    target_path,
                    observed,
                    PreparedSaveRawNomFile::Ready(Box::new(ReadySaveRawNomFile {
                        absolute_path,
                        outcome,
                        previous_id_at_path,
                        relative_path: validated,
                    })),
                ))
            },
            |files, prepared| match prepared {
                PreparedSaveRawNomFile::MissingOnDisk => Err(CoreError::FileNotFound),
                PreparedSaveRawNomFile::Ready(ready) => {
                    let ReadySaveRawNomFile {
                        absolute_path,
                        outcome,
                        previous_id_at_path,
                        relative_path,
                    } = *ready;
                    let content_to_write = match &outcome {
                        PreparedRawNomFileOutcome::Valid { output_source, .. } => {
                            output_source.as_str()
                        }
                        PreparedRawNomFileOutcome::Invalid { raw_source, .. } => {
                            raw_source.as_str()
                        }
                    };
                    let stat = files.write_nom_atomically_checked(
                        &absolute_path,
                        relative_path.as_str(),
                        content_to_write,
                        expected_revision,
                    )?;
                    Ok(PersistedStage::committed(PersistedSaveRawNomFile {
                        outcome,
                        previous_id_at_path,
                        relative_path,
                        stat,
                    }))
                }
            },
            |_files, index, rulesets, persisted| match persisted.outcome {
                PreparedRawNomFileOutcome::Valid {
                    final_file,
                    output_source,
                } => {
                    if let Some(previous_id) = persisted.previous_id_at_path {
                        if previous_id != final_file.entity.id {
                            index.delete_entity(&previous_id)?;
                        }
                    }
                    index.upsert_entity(
                        &persisted.relative_path,
                        &final_file,
                        rulesets,
                        persisted.stat,
                    )?;
                    let detail = assemble_entity_detail(
                        index,
                        &persisted.relative_path,
                        output_source,
                        final_file,
                        rulesets,
                    )?;
                    Ok(RawNomSaveResult::Valid {
                        detail: Box::new(detail),
                    })
                }
                PreparedRawNomFileOutcome::Invalid {
                    diagnostic,
                    raw_source,
                } => {
                    if let Some(previous_id) = persisted.previous_id_at_path {
                        index.delete_entity(&previous_id)?;
                    }
                    let stats = index.get_stats()?;
                    let revision = Revision::from_bytes(raw_source.as_bytes()).into_string();
                    Ok(RawNomSaveResult::Invalid {
                        diagnostic: Box::new(diagnostic),
                        raw_nom: raw_source,
                        relative_path: persisted.relative_path.as_str().to_owned(),
                        revision,
                        stats: Box::new(stats),
                        title: persisted.relative_path.title().to_owned(),
                    })
                }
            },
            |sink, outcome| match outcome {
                RawNomSaveResult::Invalid {
                    diagnostic,
                    relative_path: saved_path,
                    revision,
                    ..
                } => {
                    sink.record_log_lazy(
                        LogLevel::Warn,
                        &LogSource::CoreSubsystem(LogSubsystem::Nom),
                        "entity.save_raw_invalid",
                        None,
                        |fields| {
                            fields.insert("path".to_owned(), saved_path.clone());
                            fields.insert("code".to_owned(), diagnostic.code.clone());
                            fields.insert("line".to_owned(), diagnostic.start_line.to_string());
                            fields.insert("bytes".to_owned(), raw_len.to_string());
                        },
                    );
                    sink.emit(CoreEvent::VaultFileChanged {
                        change_kind: VaultFileChangeKind::Modified,
                        relative_path: saved_path.clone(),
                        revision: Some(revision.clone()),
                    });
                }
                RawNomSaveResult::Valid { detail } => {
                    sink.record_log_lazy(
                        LogLevel::Info,
                        &LogSource::CoreSubsystem(LogSubsystem::Nom),
                        "entity.save_raw",
                        None,
                        |fields| {
                            fields.insert("id".to_owned(), detail.file.entity.id.clone());
                            fields.insert("path".to_owned(), detail.relative_path.clone());
                            fields.insert("bytes".to_owned(), detail.raw_nom.len().to_string());
                            fields.insert(
                                "auto_format".to_owned(),
                                format_options.auto_format.to_string(),
                            );
                            fields.insert(
                                "tab_width".to_owned(),
                                format_options.tab_width.to_string(),
                            );
                        },
                    );
                    sink.emit(CoreEvent::EntityUpdated {
                        entity_id: detail.file.entity.id.clone(),
                        relative_path: detail.relative_path.clone(),
                        revision: Some(detail.revision.clone()),
                    });
                }
            },
        )
    }
}
