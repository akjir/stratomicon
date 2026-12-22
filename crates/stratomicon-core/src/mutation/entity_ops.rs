// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structured `.nom` entity mutations, deliberate raw `.nom` edits, and entity move/delete
//! operations executed through [`MutationCoordinator`].

use std::path::PathBuf;

use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{
    parse_nom_base_str, serialize_nom_base_with_indent, EntityNode, FileNode, NOM_BASE_VERSION,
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
use crate::runtime::RelativeNomPath;
use crate::storage::files::FileStore;

use super::coordinator::MutationCoordinator;
use super::helpers::{
    assemble_entity_detail, assemble_entity_detail_with_validation,
    enforce_structured_ruleset_validation, validate_layer1_for_path,
};
use super::types::{
    IndexHealthObserver, MutationKind, ObservedRevision, PersistedStage, PreparedStage,
    RevisionGuard,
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

/// Validated Stage 1 payload for [`MutationCoordinator::save_entity`].
struct PreparedSaveEntity {
    absolute_path: PathBuf,
    output_source: String,
    reconciled: FileNode,
    relative_path: RelativeNomPath,
    validation: ValidationReport,
}

/// Persisted Stage 3 payload for [`MutationCoordinator::save_entity`].
struct PersistedSaveEntity {
    output_source: String,
    reconciled: FileNode,
    relative_path: RelativeNomPath,
    stat: FileStatSignature,
    validation: ValidationReport,
}

/// Validated Stage 1 payload for [`MutationCoordinator::save_raw_nom`].
struct PreparedSaveRawNom {
    absolute_path: PathBuf,
    final_file: FileNode,
    output_source: String,
    relative_path: RelativeNomPath,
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

/// Validated Stage 1 payload for [`MutationCoordinator::save_raw_nom_file`].
struct PreparedSaveRawNomFile {
    absolute_path: PathBuf,
    outcome: PreparedRawNomFileOutcome,
    previous_id_at_path: Option<String>,
    relative_path: RelativeNomPath,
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
        self.run_five_stage_pipeline(
            MutationKind::StructuredNom,
            |files, index, rulesets| {
                if !is_valid_directive_name(&request.directive) || request.directive == "deleted" {
                    return Err(CoreError::InvalidIdentifier);
                }
                let relative_path = files.resolve_create_nom_path(request)?;
                files.verify_create_target_preconditions(relative_path.as_str())?;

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
                    ObservedRevision::absent(),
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
                let stat = files.write_nom_atomically(&absolute_path, &prepared.output_source)?;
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
                });
            },
        )
    }

    /// Deletes a `.nom` entity from disk and `SQLite` through the five-stage pipeline and emits
    /// [`CoreEvent::EntityDeleted`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the entity is missing, symlinked, or deletion/indexing fails.
    pub(crate) fn delete_entity(&mut self, entity_id: &str) -> Result<IndexStats, CoreError> {
        let entity_id_owned = entity_id.to_owned();
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            |files, index, _rulesets| {
                let relative_path = index.require_relative_path(entity_id)?;
                let (absolute_path, observed_revision) =
                    match files.resolve_contained_nom_file(&relative_path) {
                        Ok(path) => {
                            let stat = FileStore::stat_signature_at(&path);
                            (
                                Some(path),
                                ObservedRevision::present(stat.to_revision_token()),
                            )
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
                    files.remove_resolved_file(&path)?;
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
    /// Returns [`CoreError`] when the entity is missing, target path is unsafe/occupied, or moving fails.
    pub(crate) fn move_entity(
        &mut self,
        entity_id: &str,
        new_relative_path: &str,
    ) -> Result<EntityDetail, CoreError> {
        let entity_id_owned = entity_id.to_owned();
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            |files, index, _rulesets| {
                let current_relative = index.require_relative_path(entity_id)?;
                let target_relative = RelativeNomPath::parse(new_relative_path)?;
                let canonical_source = files.resolve_contained_nom_file(&current_relative)?;
                let raw_nom = FileStore::read_bounded_nom_at(&canonical_source)?;
                let file = parse_nom_base_str(&raw_nom)?;
                let observed = ObservedRevision::present(file.entity.modified.to_string());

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
                let target_path = target_relative.as_str().to_owned();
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
                    let stat = files.rename_file(&source_absolute, &target_absolute)?;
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
    /// atomically, indexes, and emits [`CoreEvent::EntityUpdated`] for a structured [`FileNode`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on missing entity, identity mismatch, validation, revision check,
    /// persistence, or indexing failure.
    pub(crate) fn save_entity(
        &mut self,
        file: &FileNode,
        indent_width: usize,
        retention_days: i64,
    ) -> Result<EntityDetail, CoreError> {
        self.run_five_stage_pipeline(
            MutationKind::StructuredNom,
            |files, index, rulesets| {
                let relative_path = index.require_relative_path(&file.entity.id)?;
                let absolute_path = files.resolve_contained_nom_file(&relative_path)?;
                let existing_raw = FileStore::read_bounded_nom_at(&absolute_path)?;
                let existing_file = parse_nom_base_str(&existing_raw)?;
                let observed = ObservedRevision::present(existing_file.entity.modified.to_string());

                let reconciled = reconcile_local_save(
                    Some(&existing_file),
                    file.clone(),
                    NomUtcTimestamp::now(),
                    retention_days,
                )?;
                let output_source = serialize_nom_base_with_indent(&reconciled, indent_width)?;
                let validation = enforce_structured_ruleset_validation(&reconciled, rulesets)?;
                let target_path = relative_path.as_str().to_owned();
                Ok(PreparedStage::new(
                    target_path,
                    observed,
                    PreparedSaveEntity {
                        absolute_path,
                        output_source,
                        reconciled,
                        relative_path,
                        validation,
                    },
                ))
            },
            |files, prepared| {
                let stat =
                    files.write_nom_atomically(&prepared.absolute_path, &prepared.output_source)?;
                Ok(PersistedStage::committed(PersistedSaveEntity {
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
                });
            },
        )
    }

    /// Parses and saves raw `.nom` text by entity ID through the five-stage pipeline (Layer-1-gated
    /// with ID/directive immutability, non-blocking on Layer 2).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on bounds, Layer 1 syntax, ID/directive mismatch, revision check, or I/O failure.
    pub(crate) fn save_raw_nom(
        &mut self,
        entity_id: &str,
        raw_source: &str,
        indent_width: usize,
    ) -> Result<EntityDetail, CoreError> {
        let raw_len = raw_source.len();
        self.run_five_stage_pipeline(
            MutationKind::RawNomEdit,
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
                let absolute_path = files.resolve_contained_nom_file(&relative_path)?;
                let existing_raw = FileStore::read_bounded_nom_at(&absolute_path)?;
                let observed = if let Ok(existing_file) = parse_nom_base_str(&existing_raw) {
                    if existing_file.entity.directive != parsed.entity.directive {
                        return Err(CoreError::EntityDirectiveMismatch);
                    }
                    ObservedRevision::present(existing_file.entity.modified.to_string())
                } else {
                    ObservedRevision::present(
                        FileStore::stat_signature_at(&absolute_path).to_revision_token(),
                    )
                };
                let output_source = format_nom_base_source(raw_source, indent_width)?;
                let final_file = if output_source == raw_source {
                    parsed
                } else {
                    parse_nom_base_str(&output_source)?
                };
                let target_path = relative_path.as_str().to_owned();
                Ok(PreparedStage::new(
                    target_path,
                    observed,
                    PreparedSaveRawNom {
                        absolute_path,
                        final_file,
                        output_source,
                        relative_path,
                    },
                ))
            },
            |files, prepared| {
                let stat =
                    files.write_nom_atomically(&prepared.absolute_path, &prepared.output_source)?;
                Ok(PersistedStage::committed(PersistedSaveRawNom {
                    final_file: prepared.final_file,
                    output_source: prepared.output_source,
                    relative_path: prepared.relative_path,
                    stat,
                }))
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
                });
            },
        )
    }

    /// Saves raw `.nom` text by relative path through the five-stage pipeline, tolerating Layer 1
    /// syntax errors while updating `SQLite` and emitting matching domain events.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is invalid/missing, exceeds size bounds, fails revision
    /// verification, or fails disk/index persistence.
    pub(crate) fn save_raw_nom_file(
        &mut self,
        relative_path: &str,
        raw_source: &str,
        format_options: NomFormatOptions,
    ) -> Result<RawNomSaveResult, CoreError> {
        let raw_len = raw_source.len();
        self.run_five_stage_pipeline(
            MutationKind::RawNomEdit,
            |files, index, _rulesets| {
                let validated = RelativeNomPath::parse(relative_path)?;
                let absolute_path = files.resolve_contained_nom_file(&validated)?;
                if raw_source.len() > MAX_FILE_BYTES {
                    return Err(CoreError::NomFileTooLarge {
                        length: raw_source.len(),
                        max_length: MAX_FILE_BYTES,
                    });
                }
                let observed = ObservedRevision::present(
                    FileStore::stat_signature_at(&absolute_path).to_revision_token(),
                );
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
                let target_path = validated.as_str().to_owned();
                Ok(PreparedStage::new(
                    target_path,
                    observed,
                    PreparedSaveRawNomFile {
                        absolute_path,
                        outcome,
                        previous_id_at_path,
                        relative_path: validated,
                    },
                ))
            },
            |files, prepared| {
                let content_to_write = match &prepared.outcome {
                    PreparedRawNomFileOutcome::Valid { output_source, .. } => {
                        output_source.as_str()
                    }
                    PreparedRawNomFileOutcome::Invalid { raw_source, .. } => raw_source.as_str(),
                };
                let stat = files.write_nom_atomically(&prepared.absolute_path, content_to_write)?;
                Ok(PersistedStage::committed(PersistedSaveRawNomFile {
                    outcome: prepared.outcome,
                    previous_id_at_path: prepared.previous_id_at_path,
                    relative_path: prepared.relative_path,
                    stat,
                }))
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
                    Ok(RawNomSaveResult::Invalid {
                        diagnostic: Box::new(diagnostic),
                        raw_nom: raw_source,
                        relative_path: persisted.relative_path.as_str().to_owned(),
                        stats: Box::new(stats),
                        title: persisted.relative_path.title().to_owned(),
                    })
                }
            },
            |sink, outcome| match outcome {
                RawNomSaveResult::Invalid {
                    diagnostic,
                    relative_path: saved_path,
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
                    });
                }
            },
        )
    }
}
