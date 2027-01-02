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
use stratomicon_ruleset::{validate, ValidationReport};

use crate::error::CoreError;
use crate::events::{CoreEvent, VaultFileChangeKind};
use crate::fs_util::FileStatSignature;
use crate::history::HistoryRetentionPolicy;
use crate::index_health::{DirtyLedgerScope, IndexHealthStatus};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::nom::{
    format_nom_base_source, reconcile_local_save, CreateEntityRequest, EntityDetail, IndexStats,
    NomDiagnostic, RawNomSaveResult,
};
use crate::revision::Revision;
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
use crate::settings::NomFormatOptions;
use crate::storage::file_tags::{
    delete_companion_sidecars_if_present, move_companion_sidecars_if_present,
};
use crate::storage::files::FileStore;
use crate::storage::index::IndexService;

use super::coordinator::MutationCoordinator;
use super::helpers::{
    assemble_entity_detail, assemble_entity_detail_degraded,
    assemble_entity_detail_degraded_with_revision, assemble_entity_detail_with_validation,
    canonicalize_target_nom_parent, collect_ruleset_authoring_errors,
    enforce_structured_ruleset_validation, log_sidecar_io_failure, resolve_effective_physical_path,
    resolve_live_nom_identity_path, validate_layer1_for_path, SidecarIoFailure,
};
use super::patch_ops::PatchExecutionOptions;
use super::types::{
    IndexHealthObserver, MutationKind, ObservedRevision, PersistedStage, PreparedHistoryCapture,
    PreparedStage, RevisionCheck, RevisionGuard, Stage4Outcome, WithIndexStatus,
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
    revision: String,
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
    MissingOrStale,
    Ready(Box<ReadySaveEntity>),
    UnparseableExisting(NomBaseError),
}

/// Persisted Stage 3 payload for [`MutationCoordinator::save_entity`].
struct PersistedSaveEntity {
    output_source: String,
    reconciled: FileNode,
    relative_path: RelativeNomPath,
    revision: String,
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
    MissingOrStale,
    Ready(Box<ReadySaveRawNom>),
}

/// Persisted Stage 3 payload for [`MutationCoordinator::save_raw_nom`].
struct PersistedSaveRawNom {
    final_file: FileNode,
    output_source: String,
    relative_path: RelativeNomPath,
    revision: String,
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
    revision: String,
    stat: FileStatSignature,
}

/// Completed Stage 4 output for [`MutationCoordinator::save_raw_nom_file`] carrying previous
/// entity identity so Stage 5 emits accurate `EntityDeleted` / `EntityCreated` / `EntityUpdated`.
struct SaveRawNomFileOutput {
    previous_id_at_path: Option<String>,
    result: RawNomSaveResult,
}

impl WithIndexStatus for SaveRawNomFileOutput {
    fn set_history_entry_id(&mut self, entry_id: Option<String>) {
        self.result.set_history_entry_id(entry_id);
    }

    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.result.set_index_status(status);
    }
}

/// Validated Stage 1 plan for [`MutationCoordinator::move_entity`].
enum PreparedMoveEntity {
    MissingOrStale,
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
        moved_sidecars: Vec<(String, String)>,
        old_relative: String,
        raw_nom: String,
        sidecar_failure: Option<SidecarIoFailure>,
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
    moved_sidecars: Vec<(String, String)>,
    old_relative_path: String,
    sidecar_failure: Option<SidecarIoFailure>,
}

impl WithIndexStatus for MovedEntityOutput {
    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.detail.set_index_status(status);
    }
}

/// Validated Stage 1 payload for [`MutationCoordinator::delete_entity`].
struct PreparedDeleteEntity {
    absolute_path: Option<PathBuf>,
    relative_path: RelativeNomPath,
}

/// Persisted Stage 3 payload for [`MutationCoordinator::delete_entity`].
struct PersistedDeleteEntity {
    deleted_sidecars: Vec<String>,
    relative_path: RelativeNomPath,
    sidecar_failure: Option<SidecarIoFailure>,
}

/// Completed Stage 4 output for [`MutationCoordinator::delete_entity`].
struct DeletedEntityOutput {
    deleted_sidecars: Vec<String>,
    relative_path: String,
    sidecar_failure: Option<SidecarIoFailure>,
    stats: IndexStats,
}

impl WithIndexStatus for DeletedEntityOutput {
    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.stats.index_status = status;
    }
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
        let now = self.now_utc();
        self.run_five_stage_pipeline(
            MutationKind::StructuredNom,
            &check,
            |files, index, rulesets| {
                if !is_valid_directive_name(&request.directive) || request.directive == "deleted" {
                    return Err(CoreError::InvalidIdentifier);
                }
                let parsed_path = FileStore::resolve_create_nom_path(request)?;
                let relative_path = canonicalize_target_nom_parent(files, &parsed_path)?;
                let target_exists =
                    files.verify_create_target_parent_and_exists(relative_path.as_str())?;
                let observed = if target_exists {
                    ObservedRevision::UncheckedExisting
                } else {
                    ObservedRevision::absent()
                };

                let entity_id = index.allocate_unique_entity_id()?;
                let candidate = FileNode {
                    deleted: Vec::new(),
                    entity: EntityNode {
                        attributes: request.attributes.clone(),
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
                    target_path.clone(),
                    observed,
                    PreparedCreateEntity {
                        output_source,
                        reconciled,
                        relative_path,
                        validation,
                    },
                )
                .with_dirty_scope(DirtyLedgerScope::SinglePath(target_path)))
            },
            |files, prepared| {
                let absolute_path =
                    files.prepare_create_target_for_write(prepared.relative_path.as_str())?;
                let stat =
                    files.write_nom_atomically_new(&absolute_path, &prepared.output_source)?;
                let revision =
                    Revision::from_bytes(prepared.output_source.as_bytes()).into_string();
                Ok(PersistedStage::committed(PersistedCreateEntity {
                    output_source: prepared.output_source,
                    reconciled: prepared.reconciled,
                    relative_path: prepared.relative_path,
                    revision,
                    stat,
                    validation: prepared.validation,
                }))
            },
            |_files, index, rulesets, persisted| {
                let write_result = index.upsert_entity_with_validation(
                    &persisted.relative_path,
                    &persisted.reconciled,
                    rulesets,
                    persisted.stat,
                    persisted.revision.as_str(),
                    Some(&persisted.validation),
                );
                finish_committed_entity_detail(
                    index,
                    CommittedEntitySnapshot {
                        file: persisted.reconciled,
                        raw_nom: persisted.output_source,
                        relative_path: &persisted.relative_path,
                        revision: persisted.revision,
                        validation: persisted.validation,
                    },
                    write_result,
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
                    block_count: Some(detail.file.entity.blocks.len()),
                    entity_directive: detail.file.entity.directive.clone(),
                    entity_id: detail.file.entity.id.clone(),
                    modified: Some(detail.file.entity.modified.to_string()),
                    relative_path: detail.relative_path.clone(),
                    revision: Some(detail.revision.clone()),
                    title: detail.title.clone(),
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
        let history_policy = self.history_policy().clone();
        let check = RevisionCheck::OptionalExact(expected_revision.cloned());
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, index, _rulesets| {
                let relative_path = index.require_relative_path(entity_id)?;
                let target_path = relative_path.as_str().to_owned();
                let should_capture =
                    history_policy.enabled && !history_policy.is_path_excluded(&target_path);
                let (absolute_path, observed_revision, history_capture) = match files
                    .resolve_contained_nom_file(&relative_path)
                {
                    Ok(path) => {
                        if should_capture {
                            match FileStore::read_bounded_bytes(&path, MAX_FILE_BYTES) {
                                Ok(existing_bytes) => {
                                    let current_rev = Revision::from_bytes(&existing_bytes);
                                    let rev_str = current_rev.as_str().to_owned();
                                    let observed = ObservedRevision::present(current_rev);
                                    let capture = PreparedHistoryCapture {
                                        bytes: existing_bytes,
                                        change_group_id: None,
                                        entity_id: Some(entity_id_owned.clone()),
                                        operation: "delete_entity".to_owned(),
                                        path: target_path.clone(),
                                        previous_revision: rev_str,
                                    };
                                    (Some(path), observed, Some(capture))
                                }
                                Err(CoreError::RawTextFileTooLarge { length, max_length }) => {
                                    if expected_revision.is_some() {
                                        return Err(CoreError::NomFileTooLarge {
                                            length,
                                            max_length,
                                        });
                                    }
                                    (Some(path), ObservedRevision::UncheckedExisting, None)
                                }
                                Err(_) => {
                                    let observed = if expected_revision.is_some() {
                                        match FileStore::hash_nom_file_at(&path)? {
                                            Some(revision) => ObservedRevision::present(revision),
                                            None => ObservedRevision::absent(),
                                        }
                                    } else {
                                        ObservedRevision::UncheckedExisting
                                    };
                                    (Some(path), observed, None)
                                }
                            }
                        } else {
                            let observed = if expected_revision.is_some() {
                                match FileStore::hash_nom_file_at(&path)? {
                                    Some(revision) => ObservedRevision::present(revision),
                                    None => ObservedRevision::absent(),
                                }
                            } else {
                                ObservedRevision::UncheckedExisting
                            };
                            (Some(path), observed, None)
                        }
                    }
                    Err(CoreError::FileNotFound) => (None, ObservedRevision::absent(), None),
                    Err(error) => return Err(error),
                };
                Ok(PreparedStage::new(
                    target_path.clone(),
                    observed_revision,
                    PreparedDeleteEntity {
                        absolute_path,
                        relative_path,
                    },
                )
                .with_dirty_scope(DirtyLedgerScope::SinglePath(target_path))
                .with_history_capture(history_capture))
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
                    let sidecar_outcome = delete_companion_sidecars_if_present(
                        files,
                        prepared.relative_path.as_str(),
                    );
                    let sidecar_failure = sidecar_outcome.failure.as_ref().map(|error| {
                        SidecarIoFailure::from_error(
                            "delete",
                            prepared.relative_path.as_str(),
                            error,
                        )
                    });
                    Ok(PersistedStage::committed(PersistedDeleteEntity {
                        deleted_sidecars: sidecar_outcome.deleted,
                        relative_path: prepared.relative_path,
                        sidecar_failure,
                    }))
                } else {
                    Ok(PersistedStage::no_disk_commit(PersistedDeleteEntity {
                        deleted_sidecars: Vec::new(),
                        relative_path: prepared.relative_path,
                        sidecar_failure: None,
                    }))
                }
            },
            |_files, index, _rulesets, persisted| {
                let PersistedDeleteEntity {
                    deleted_sidecars,
                    relative_path,
                    sidecar_failure,
                } = persisted;
                let relative_path_str = relative_path.as_str().to_owned();
                match index
                    .delete_entity(&entity_id_owned)
                    .and_then(|()| index.get_stats())
                {
                    Ok(stats) => Stage4Outcome::Synced(DeletedEntityOutput {
                        deleted_sidecars,
                        relative_path: relative_path_str,
                        sidecar_failure,
                        stats,
                    }),
                    Err(error) => Stage4Outcome::CommittedWithIndexError {
                        error,
                        output: DeletedEntityOutput {
                            deleted_sidecars,
                            relative_path: relative_path_str,
                            sidecar_failure,
                            stats: IndexStats::default(),
                        },
                    },
                }
            },
            |sink, output| {
                if let Some(failure) = &output.sidecar_failure {
                    log_sidecar_io_failure(sink, failure);
                }
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Nom),
                    "entity.delete",
                    None,
                    |fields| {
                        fields.insert("id".to_owned(), entity_id_owned.clone());
                        fields.insert("path".to_owned(), output.relative_path.clone());
                        fields.insert("entities".to_owned(), output.stats.entity_count.to_string());
                    },
                );
                sink.emit(CoreEvent::EntityDeleted {
                    entity_id: entity_id_owned.clone(),
                    relative_path: output.relative_path.clone(),
                });
                for sidecar_path in &output.deleted_sidecars {
                    sink.emit(CoreEvent::VaultFileChanged {
                        change_kind: VaultFileChangeKind::Deleted,
                        relative_path: sidecar_path.clone(),
                        revision: None,
                    });
                }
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
        self.move_entity_inner(entity_id, None, new_relative_path, expected_revision)
    }

    /// Moves or renames an indexed `.nom` entity only when it currently resolves to
    /// `expected_source_path` and matches `expected_revision`, returning [`CoreError::RevisionConflict`]
    /// if the entity was concurrently moved or deleted off-lock.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when source/revision checks fail, target path is unsafe/occupied,
    /// or moving fails.
    pub(crate) fn move_entity_from(
        &mut self,
        entity_id: &str,
        expected_source_path: &str,
        new_relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<EntityDetail, CoreError> {
        self.move_entity_inner(
            entity_id,
            Some(expected_source_path),
            new_relative_path,
            expected_revision,
        )
    }

    /// Reconciles, validates (Layer 1 + `NOM Sync 1.0.0` + Layer 2 `Error` gate), persists
    /// atomically with Stage 2 and Stage 3 OCC verification, indexes, and emits
    /// [`CoreEvent::EntityUpdated`] for a structured [`FileNode`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on missing entity, identity mismatch, validation, revision conflict,
    /// persistence, or indexing failure.
    #[cfg(test)]
    pub(crate) fn save_entity(
        &mut self,
        file: &FileNode,
        expected_revision: &Revision,
        indent_width: usize,
        retention_days: i64,
    ) -> Result<EntityDetail, CoreError> {
        self.save_entity_with_options(
            file,
            expected_revision,
            PatchExecutionOptions {
                change_group_id: None,
                dry_run: false,
                indent_width,
                retention_days,
            },
        )
    }

    /// Reconciles, validates, verifies `expected_revision`, and either previews (when `dry_run`)
    /// or persists a structured [`FileNode`], tagging diagnostic logs with optional `change_group_id`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on missing entity, identity mismatch, validation, revision conflict,
    /// persistence, or indexing failure.
    pub(crate) fn save_entity_with_options(
        &mut self,
        file: &FileNode,
        expected_revision: &Revision,
        options: PatchExecutionOptions<'_>,
    ) -> Result<EntityDetail, CoreError> {
        let check = RevisionCheck::Exact(expected_revision.clone());
        let change_group_owned = options.change_group_id.map(str::to_owned);
        let source_label = self.origin().event_source().as_str();
        let now_utc = self.now_utc();
        if options.dry_run {
            return self.run_dry_run_stages_one_and_two(
                MutationKind::StructuredNom,
                &check,
                |files, index, rulesets| {
                    prepare_save_entity(
                        files,
                        index,
                        rulesets,
                        &SaveEntityPrepareRequest {
                            expected_revision,
                            file,
                            history_policy: None,
                            now_utc,
                            options,
                        },
                    )
                },
                |index, _rulesets, prepared| match prepared {
                    PreparedSaveEntity::MissingOrStale => Err(CoreError::FileNotFound),
                    PreparedSaveEntity::UnparseableExisting(nom_error) => {
                        Err(CoreError::NomBase(nom_error))
                    }
                    PreparedSaveEntity::Ready(ready) => {
                        let ReadySaveEntity {
                            output_source,
                            reconciled,
                            relative_path,
                            validation,
                            ..
                        } = *ready;
                        if index.is_degraded() {
                            Ok(assemble_entity_detail_degraded(
                                &relative_path,
                                output_source,
                                reconciled,
                                validation,
                                index.health_status(),
                            ))
                        } else {
                            assemble_entity_detail_with_validation(
                                index,
                                &relative_path,
                                output_source,
                                reconciled,
                                validation,
                            )
                        }
                    }
                },
            );
        }

        let history_policy = self.history_policy().clone();
        self.run_five_stage_pipeline(
            MutationKind::StructuredNom,
            &check,
            |files, index, rulesets| {
                prepare_save_entity(
                    files,
                    index,
                    rulesets,
                    &SaveEntityPrepareRequest {
                        expected_revision,
                        file,
                        history_policy: Some(&history_policy),
                        now_utc,
                        options,
                    },
                )
            },
            |files, prepared| match prepared {
                PreparedSaveEntity::MissingOrStale => Err(CoreError::FileNotFound),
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
                    let resulting_revision =
                        Revision::from_bytes(output_source.as_bytes()).into_string();
                    Ok(PersistedStage::committed(PersistedSaveEntity {
                        output_source,
                        reconciled,
                        relative_path,
                        revision: resulting_revision.clone(),
                        stat,
                        validation,
                    })
                    .with_resulting_revision(Some(resulting_revision)))
                }
            },
            |_files, index, rulesets, persisted| {
                let write_result = index.upsert_entity_with_validation(
                    &persisted.relative_path,
                    &persisted.reconciled,
                    rulesets,
                    persisted.stat,
                    persisted.revision.as_str(),
                    Some(&persisted.validation),
                );
                finish_committed_entity_detail(
                    index,
                    CommittedEntitySnapshot {
                        file: persisted.reconciled,
                        raw_nom: persisted.output_source,
                        relative_path: &persisted.relative_path,
                        revision: persisted.revision,
                        validation: persisted.validation,
                    },
                    write_result,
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
                        fields.insert("path".to_owned(), detail.relative_path.clone());
                        fields.insert("source".to_owned(), source_label.to_owned());
                        fields.insert(
                            "blocks".to_owned(),
                            detail.file.entity.blocks.len().to_string(),
                        );
                        if let Some(group_id) = &change_group_owned {
                            fields.insert("change_group_id".to_owned(), group_id.clone());
                        }
                    },
                );
                sink.emit(CoreEvent::EntityUpdated {
                    block_count: Some(detail.file.entity.blocks.len()),
                    entity_directive: detail.file.entity.directive.clone(),
                    entity_id: detail.file.entity.id.clone(),
                    modified: Some(detail.file.entity.modified.to_string()),
                    relative_path: detail.relative_path.clone(),
                    revision: Some(detail.revision.clone()),
                    title: detail.title.clone(),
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
        let history_policy = self.history_policy().clone();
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
                            PreparedSaveRawNom::MissingOrStale,
                        ));
                    }
                    Err(error) => return Err(error),
                };
                let existing_raw = match FileStore::read_bounded_nom_at(&absolute_path) {
                    Ok(raw) => raw,
                    Err(read_error) => {
                        if !matches!(read_error, CoreError::NomFileTooLarge { .. }) {
                            if let Ok(Some(current_rev)) =
                                FileStore::hash_nom_file_at(&absolute_path)
                            {
                                if &current_rev != expected_revision {
                                    return Ok(PreparedStage::new(
                                        target_path,
                                        ObservedRevision::present(current_rev),
                                        PreparedSaveRawNom::MissingOrStale,
                                    ));
                                }
                            }
                        }
                        return Err(read_error);
                    }
                };
                let current_rev = Revision::from_bytes(existing_raw.as_bytes());
                let should_capture =
                    history_policy.enabled && !history_policy.is_path_excluded(&target_path);
                let prev_rev_str = should_capture.then(|| current_rev.as_str().to_owned());
                let observed = ObservedRevision::present(current_rev.clone());
                if &current_rev != expected_revision {
                    return Ok(PreparedStage::new(
                        target_path,
                        observed,
                        PreparedSaveRawNom::MissingOrStale,
                    ));
                }
                if let Ok(existing_file) = parse_nom_base_str(&existing_raw) {
                    if existing_file.entity.id != entity_id {
                        return Err(CoreError::EntityIdMismatch);
                    }
                    if existing_file.entity.directive != parsed.entity.directive {
                        return Err(CoreError::EntityDirectiveMismatch);
                    }
                }
                let retained_existing_bytes = should_capture.then(|| existing_raw.into_bytes());
                let output_source = if indent_width == 4 && !raw_source.as_bytes().contains(&b'#') {
                    serialize_nom_base_with_indent(&parsed, indent_width)?
                } else {
                    format_nom_base_source(raw_source, indent_width)?
                };
                let final_file = if output_source == raw_source {
                    parsed
                } else {
                    parse_nom_base_str(&output_source)?
                };
                let history_capture = match (retained_existing_bytes, prev_rev_str) {
                    (Some(bytes), Some(previous_revision)) => Some(PreparedHistoryCapture {
                        bytes,
                        change_group_id: None,
                        entity_id: Some(final_file.entity.id.clone()),
                        operation: "save_raw_nom".to_owned(),
                        path: target_path.clone(),
                        previous_revision,
                    }),
                    _ => None,
                };
                Ok(PreparedStage::new(
                    target_path.clone(),
                    observed,
                    PreparedSaveRawNom::Ready(Box::new(ReadySaveRawNom {
                        absolute_path,
                        final_file,
                        output_source,
                        relative_path,
                    })),
                )
                .with_dirty_scope(DirtyLedgerScope::SinglePath(target_path))
                .with_history_capture(history_capture))
            },
            |files, prepared| match prepared {
                PreparedSaveRawNom::MissingOrStale => Err(CoreError::FileNotFound),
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
                    let resulting_revision =
                        Revision::from_bytes(output_source.as_bytes()).into_string();
                    Ok(PersistedStage::committed(PersistedSaveRawNom {
                        final_file,
                        output_source,
                        relative_path,
                        revision: resulting_revision.clone(),
                        stat,
                    })
                    .with_resulting_revision(Some(resulting_revision)))
                }
            },
            |_files, index, rulesets, persisted| {
                let validation = validate(&persisted.final_file, rulesets);
                let write_result = index.upsert_entity_with_validation(
                    &persisted.relative_path,
                    &persisted.final_file,
                    rulesets,
                    persisted.stat,
                    persisted.revision.as_str(),
                    Some(&validation),
                );
                finish_committed_entity_detail(
                    index,
                    CommittedEntitySnapshot {
                        file: persisted.final_file,
                        raw_nom: persisted.output_source,
                        relative_path: &persisted.relative_path,
                        revision: persisted.revision,
                        validation,
                    },
                    write_result,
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
                        fields.insert("path".to_owned(), detail.relative_path.clone());
                        fields.insert("bytes".to_owned(), raw_len.to_string());
                    },
                );
                sink.emit(CoreEvent::EntityUpdated {
                    block_count: Some(detail.file.entity.blocks.len()),
                    entity_directive: detail.file.entity.directive.clone(),
                    entity_id: detail.file.entity.id.clone(),
                    modified: Some(detail.file.entity.modified.to_string()),
                    relative_path: detail.relative_path.clone(),
                    revision: Some(detail.revision.clone()),
                    title: detail.title.clone(),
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
        let history_policy = self.history_policy().clone();
        let check = RevisionCheck::Exact(expected_revision.clone());
        let output = self.run_five_stage_pipeline(
            MutationKind::RawNomEdit,
            &check,
            |files, index, _rulesets| {
                let validated = RelativeNomPath::parse(relative_path)?;
                let requested_path = validated.as_str().to_owned();
                if raw_source.len() > MAX_FILE_BYTES {
                    return Err(CoreError::NomFileTooLarge {
                        length: raw_source.len(),
                        max_length: MAX_FILE_BYTES,
                    });
                }
                let resolved_path = match files.resolve_contained_nom_file(&validated) {
                    Ok(path) => path,
                    Err(CoreError::FileNotFound) => {
                        return Ok(PreparedStage::new(
                            requested_path,
                            ObservedRevision::absent(),
                            PreparedSaveRawNomFile::MissingOnDisk,
                        ));
                    }
                    Err(error) => return Err(error),
                };
                let validated_vault_path = RelativeVaultPath::parse(&requested_path)?;
                let (effective_relative, previous_id_at_path) = resolve_live_nom_identity_path(
                    files,
                    index,
                    &validated_vault_path,
                    &resolved_path,
                )?;
                let effective_nom = RelativeNomPath::parse(&effective_relative)?;
                let absolute_path = resolve_effective_physical_path(
                    files,
                    &requested_path,
                    effective_nom.as_str(),
                    resolved_path,
                )?;
                let target_path = effective_nom.as_str().to_owned();
                let should_capture =
                    history_policy.enabled && !history_policy.is_path_excluded(&target_path);
                let (observed, existing_bytes_opt, prev_rev_str) = if should_capture {
                    match FileStore::read_bounded_bytes(&absolute_path, MAX_FILE_BYTES) {
                        Ok(bytes) => {
                            let revision = Revision::from_bytes(&bytes);
                            let revision_string = revision.as_str().to_owned();
                            (
                                ObservedRevision::present(revision),
                                Some(bytes),
                                Some(revision_string),
                            )
                        }
                        Err(CoreError::RawTextFileTooLarge { length, max_length }) => {
                            return Err(CoreError::NomFileTooLarge { length, max_length });
                        }
                        Err(_) => match FileStore::hash_nom_file_at(&absolute_path)? {
                            Some(revision) => (ObservedRevision::present(revision), None, None),
                            None => {
                                return Ok(PreparedStage::new(
                                    target_path,
                                    ObservedRevision::absent(),
                                    PreparedSaveRawNomFile::MissingOnDisk,
                                ));
                            }
                        },
                    }
                } else {
                    match FileStore::hash_nom_file_at(&absolute_path)? {
                        Some(revision) => (ObservedRevision::present(revision), None, None),
                        None => {
                            return Ok(PreparedStage::new(
                                target_path,
                                ObservedRevision::absent(),
                                PreparedSaveRawNomFile::MissingOnDisk,
                            ));
                        }
                    }
                };
                let outcome =
                    match validate_layer1_for_path(files, index, Some(&effective_nom), raw_source)?
                    {
                        Ok(file) => {
                            let output_source = if format_options.auto_format {
                                if format_options.tab_width == 4
                                    && !raw_source.as_bytes().contains(&b'#')
                                {
                                    serialize_nom_base_with_indent(&file, format_options.tab_width)?
                                } else {
                                    format_nom_base_source(raw_source, format_options.tab_width)?
                                }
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
                let captured_entity_id = previous_id_at_path
                    .clone()
                    .or_else(|| {
                        let existing_text = existing_bytes_opt
                            .as_deref()
                            .and_then(|bytes| std::str::from_utf8(bytes).ok())?;
                        let parsed_existing = parse_nom_base_str(existing_text).ok()?;
                        // Only tag with the pre-write parsed entity ID when it is not indexed as
                        // a distinct live entity at another path (avoiding mis-tagging duplicate
                        // copies with another document's identity).
                        let belongs_elsewhere = matches!(
                            index.find_relative_path(&parsed_existing.entity.id),
                            Ok(Some(other_path)) if other_path != effective_nom
                        );
                        if belongs_elsewhere {
                            None
                        } else {
                            Some(parsed_existing.entity.id)
                        }
                    })
                    .or_else(|| match &outcome {
                        PreparedRawNomFileOutcome::Valid { final_file, .. } => {
                            Some(final_file.entity.id.clone())
                        }
                        PreparedRawNomFileOutcome::Invalid { .. } => None,
                    });
                let history_capture = match (existing_bytes_opt, prev_rev_str) {
                    (Some(bytes), Some(previous_revision)) => Some(PreparedHistoryCapture {
                        bytes,
                        change_group_id: None,
                        entity_id: captured_entity_id,
                        operation: "save_raw_nom_file".to_owned(),
                        path: target_path.clone(),
                        previous_revision,
                    }),
                    _ => None,
                };
                Ok(PreparedStage::new(
                    target_path.clone(),
                    observed,
                    PreparedSaveRawNomFile::Ready(Box::new(ReadySaveRawNomFile {
                        absolute_path,
                        outcome,
                        previous_id_at_path,
                        relative_path: effective_nom,
                    })),
                )
                .with_dirty_scope(DirtyLedgerScope::SinglePath(target_path))
                .with_history_capture(history_capture))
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
                    let resulting_revision =
                        Revision::from_bytes(content_to_write.as_bytes()).into_string();
                    Ok(PersistedStage::committed(PersistedSaveRawNomFile {
                        outcome,
                        previous_id_at_path,
                        relative_path,
                        revision: resulting_revision.clone(),
                        stat,
                    })
                    .with_resulting_revision(Some(resulting_revision)))
                }
            },
            |_files, index, rulesets, persisted| {
                let previous_id_at_path = persisted.previous_id_at_path;
                match persisted.outcome {
                    PreparedRawNomFileOutcome::Valid {
                        final_file,
                        output_source,
                    } => {
                        let validation = validate(&final_file, rulesets);
                        let write_result = index.upsert_entity_with_validation(
                            &persisted.relative_path,
                            &final_file,
                            rulesets,
                            persisted.stat,
                            persisted.revision.as_str(),
                            Some(&validation),
                        );
                        match finish_committed_entity_detail(
                            index,
                            CommittedEntitySnapshot {
                                file: final_file,
                                raw_nom: output_source,
                                relative_path: &persisted.relative_path,
                                revision: persisted.revision,
                                validation,
                            },
                            write_result,
                        ) {
                            Stage4Outcome::Synced(detail) => {
                                Stage4Outcome::Synced(SaveRawNomFileOutput {
                                    previous_id_at_path,
                                    result: RawNomSaveResult::Valid {
                                        detail: Box::new(detail),
                                    },
                                })
                            }
                            Stage4Outcome::CommittedWithIndexError { error, output } => {
                                Stage4Outcome::CommittedWithIndexError {
                                    error,
                                    output: SaveRawNomFileOutput {
                                        previous_id_at_path,
                                        result: RawNomSaveResult::Valid {
                                            detail: Box::new(output),
                                        },
                                    },
                                }
                            }
                            Stage4Outcome::Failed(error) => Stage4Outcome::Failed(error),
                        }
                    }
                    PreparedRawNomFileOutcome::Invalid {
                        diagnostic,
                        raw_source,
                    } => {
                        let revision = persisted.revision;
                        let index_result = (|| -> Result<IndexStats, CoreError> {
                            if let Some(ref previous_id) = previous_id_at_path {
                                index.delete_entity(previous_id)?;
                            }
                            index.get_stats()
                        })();
                        match index_result {
                            Ok(stats) => Stage4Outcome::Synced(SaveRawNomFileOutput {
                                previous_id_at_path,
                                result: RawNomSaveResult::Invalid {
                                    diagnostic: Box::new(diagnostic),
                                    raw_nom: raw_source,
                                    relative_path: persisted.relative_path.as_str().to_owned(),
                                    revision,
                                    stats: Box::new(stats),
                                    title: persisted.relative_path.title().to_owned(),
                                },
                            }),
                            Err(error) => Stage4Outcome::CommittedWithIndexError {
                                error,
                                output: SaveRawNomFileOutput {
                                    previous_id_at_path,
                                    result: RawNomSaveResult::Invalid {
                                        diagnostic: Box::new(diagnostic),
                                        raw_nom: raw_source,
                                        relative_path: persisted.relative_path.as_str().to_owned(),
                                        revision,
                                        stats: Box::new(IndexStats::default()),
                                        title: persisted.relative_path.title().to_owned(),
                                    },
                                },
                            },
                        }
                    }
                }
            },
            |sink, saved| match &saved.result {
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
                    if let Some(evicted_id) = saved
                        .previous_id_at_path
                        .as_ref()
                        .filter(|previous_id| *previous_id != &detail.file.entity.id)
                    {
                        sink.emit(CoreEvent::EntityDeleted {
                            entity_id: evicted_id.clone(),
                            relative_path: detail.relative_path.clone(),
                        });
                    }
                    if saved.previous_id_at_path.as_deref() == Some(detail.file.entity.id.as_str())
                    {
                        sink.emit(CoreEvent::EntityUpdated {
                            block_count: Some(detail.file.entity.blocks.len()),
                            entity_directive: detail.file.entity.directive.clone(),
                            entity_id: detail.file.entity.id.clone(),
                            modified: Some(detail.file.entity.modified.to_string()),
                            relative_path: detail.relative_path.clone(),
                            revision: Some(detail.revision.clone()),
                            title: detail.title.clone(),
                        });
                    } else {
                        sink.emit(CoreEvent::EntityCreated {
                            block_count: Some(detail.file.entity.blocks.len()),
                            entity_directive: detail.file.entity.directive.clone(),
                            entity_id: detail.file.entity.id.clone(),
                            modified: Some(detail.file.entity.modified.to_string()),
                            relative_path: detail.relative_path.clone(),
                            revision: Some(detail.revision.clone()),
                            title: detail.title.clone(),
                        });
                    }
                }
            },
        )?;
        Ok(output.result)
    }

    /// Shared five-stage implementation for [`Self::move_entity`] and [`Self::move_entity_from`].
    fn move_entity_inner(
        &mut self,
        entity_id: &str,
        expected_source_path: Option<&str>,
        new_relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<EntityDetail, CoreError> {
        let check = RevisionCheck::OptionalExact(expected_revision.cloned());
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, index, _rulesets| {
                let expected_source = expected_source_path
                    .map(RelativeNomPath::parse)
                    .transpose()?;
                let current_relative = match index.require_relative_path(entity_id) {
                    Ok(path) => path,
                    Err(CoreError::EntityNotFound)
                        if expected_source.is_some() && expected_revision.is_some() =>
                    {
                        let fallback_target = expected_source
                            .as_ref()
                            .map_or_else(|| entity_id.to_owned(), |path| path.as_str().to_owned());
                        return Ok(PreparedStage::new(
                            fallback_target,
                            ObservedRevision::absent(),
                            PreparedMoveEntity::MissingOrStale,
                        ));
                    }
                    Err(error) => return Err(error),
                };
                if let Some(ref required_source) = expected_source {
                    if current_relative != *required_source {
                        return Err(CoreError::RevisionConflict {
                            current_revision: None,
                            expected_revision: expected_revision
                                .map_or_default(|revision| revision.as_str().to_owned()),
                            target: required_source.as_str().to_owned(),
                        });
                    }
                }
                let parsed_target = RelativeNomPath::parse(new_relative_path)?;
                let target_relative = canonicalize_target_nom_parent(files, &parsed_target)?;
                let target_path = current_relative.as_str().to_owned();
                let canonical_source = match files.resolve_contained_nom_file(&current_relative) {
                    Ok(path) => path,
                    Err(CoreError::FileNotFound) if expected_revision.is_some() => {
                        return Ok(PreparedStage::new(
                            target_path,
                            ObservedRevision::absent(),
                            PreparedMoveEntity::MissingOrStale,
                        ));
                    }
                    Err(error) => return Err(error),
                };
                let raw_nom = match FileStore::read_bounded_nom_at(&canonical_source) {
                    Ok(raw) => raw,
                    Err(read_error) => {
                        if let Some(expected) = expected_revision {
                            if !matches!(read_error, CoreError::NomFileTooLarge { .. }) {
                                if let Ok(Some(current_rev)) =
                                    FileStore::hash_nom_file_at(&canonical_source)
                                {
                                    if &current_rev != expected {
                                        return Ok(PreparedStage::new(
                                            target_path,
                                            ObservedRevision::present(current_rev),
                                            PreparedMoveEntity::MissingOrStale,
                                        ));
                                    }
                                }
                            }
                        }
                        return Err(read_error);
                    }
                };
                let current_rev = Revision::from_bytes(raw_nom.as_bytes());
                let observed = ObservedRevision::present(current_rev.clone());
                if expected_revision.is_some_and(|expected| expected != &current_rev) {
                    return Ok(PreparedStage::new(
                        target_path,
                        observed,
                        PreparedMoveEntity::MissingOrStale,
                    ));
                }
                let file = parse_nom_base_str(&raw_nom)?;
                if file.entity.id != entity_id {
                    return Err(CoreError::EntityIdMismatch);
                }

                if current_relative == target_relative {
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
                let dirty_scope = DirtyLedgerScope::PairPaths(
                    current_relative.as_str().to_owned(),
                    target_relative.as_str().to_owned(),
                );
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
                )
                .with_dirty_scope(dirty_scope))
            },
            |files, prepared| match prepared {
                PreparedMoveEntity::MissingOrStale => Err(CoreError::FileNotFound),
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
                    let sidecar_outcome = move_companion_sidecars_if_present(
                        files,
                        current_relative.as_str(),
                        target_relative.as_str(),
                    );
                    let sidecar_failure = sidecar_outcome.failure.as_ref().map(|error| {
                        SidecarIoFailure::from_error("move", target_relative.as_str(), error)
                    });
                    Ok(PersistedStage::committed(PersistedMoveEntity::Moved {
                        file,
                        moved_sidecars: sidecar_outcome.moved,
                        old_relative: current_relative.as_str().to_owned(),
                        raw_nom,
                        sidecar_failure,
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
                    match assemble_entity_detail(index, &current_relative, raw_nom, file, rulesets)
                    {
                        Ok(detail) => Stage4Outcome::Synced(MovedEntityOutput {
                            detail,
                            moved_sidecars: Vec::new(),
                            old_relative_path,
                            sidecar_failure: None,
                        }),
                        Err(error) => Stage4Outcome::Failed(error),
                    }
                }
                PersistedMoveEntity::Moved {
                    file,
                    moved_sidecars,
                    old_relative,
                    raw_nom,
                    sidecar_failure,
                    stat,
                    target_relative,
                } => {
                    let validation = validate(&file, rulesets);
                    let revision = Revision::from_bytes(raw_nom.as_bytes()).into_string();
                    let write_result = index.upsert_entity_with_validation(
                        &target_relative,
                        &file,
                        rulesets,
                        stat,
                        revision.as_str(),
                        Some(&validation),
                    );
                    match finish_committed_entity_detail(
                        index,
                        CommittedEntitySnapshot {
                            file,
                            raw_nom,
                            relative_path: &target_relative,
                            revision,
                            validation,
                        },
                        write_result,
                    ) {
                        Stage4Outcome::Synced(detail) => Stage4Outcome::Synced(MovedEntityOutput {
                            detail,
                            moved_sidecars,
                            old_relative_path: old_relative,
                            sidecar_failure,
                        }),
                        Stage4Outcome::CommittedWithIndexError { error, output } => {
                            Stage4Outcome::CommittedWithIndexError {
                                error,
                                output: MovedEntityOutput {
                                    detail: output,
                                    moved_sidecars,
                                    old_relative_path: old_relative,
                                    sidecar_failure,
                                },
                            }
                        }
                        Stage4Outcome::Failed(error) => Stage4Outcome::Failed(error),
                    }
                }
            },
            |sink, output| {
                if let Some(failure) = &output.sidecar_failure {
                    log_sidecar_io_failure(sink, failure);
                }
                if output.old_relative_path != output.detail.relative_path {
                    sink.record_log_lazy(
                        LogLevel::Info,
                        &LogSource::CoreSubsystem(LogSubsystem::Nom),
                        "entity.move",
                        None,
                        |fields| {
                            fields.insert("id".to_owned(), output.detail.file.entity.id.clone());
                            fields.insert("old_path".to_owned(), output.old_relative_path.clone());
                            fields
                                .insert("new_path".to_owned(), output.detail.relative_path.clone());
                        },
                    );
                    sink.emit(CoreEvent::EntityMoved {
                        entity_id: output.detail.file.entity.id.clone(),
                        new_relative_path: output.detail.relative_path.clone(),
                        old_relative_path: output.old_relative_path.clone(),
                        title: output.detail.title.clone(),
                    });
                    for (old_sidecar, new_sidecar) in &output.moved_sidecars {
                        if old_sidecar != new_sidecar {
                            sink.emit(CoreEvent::VaultFileMoved {
                                new_relative_path: new_sidecar.clone(),
                                old_relative_path: old_sidecar.clone(),
                            });
                        }
                    }
                }
            },
        )?;
        Ok(output.detail)
    }
}

/// Committed entity payload assembled into [`EntityDetail`] during Stage 4.
struct CommittedEntitySnapshot<'a> {
    file: FileNode,
    raw_nom: String,
    relative_path: &'a RelativeNomPath,
    revision: String,
    validation: ValidationReport,
}

/// Assembles [`EntityDetail`] after a committed Stage 3 disk write, returning
/// [`Stage4Outcome::CommittedWithIndexError`] rather than failing the write if Stage 4 `SQLite`
/// indexing or link/stats queries fail.
fn finish_committed_entity_detail(
    index: &IndexService,
    snapshot: CommittedEntitySnapshot<'_>,
    stage4_write_result: Result<(), CoreError>,
) -> Stage4Outcome<EntityDetail> {
    let CommittedEntitySnapshot {
        file,
        raw_nom,
        relative_path,
        revision,
        validation,
    } = snapshot;
    let query_result = stage4_write_result.and_then(|()| {
        let backlinks = index.get_backlinks(&file.entity.id)?;
        let outgoing_links = index.get_outgoing_links(&file.entity.id)?;
        let stats = index.get_stats()?;
        Ok((backlinks, outgoing_links, stats))
    });
    match query_result {
        Ok((backlinks, outgoing_links, stats)) => {
            let index_status = stats.index_status;
            let ruleset_errors = collect_ruleset_authoring_errors(&file);
            Stage4Outcome::Synced(EntityDetail {
                backlinks,
                file,
                index_status,
                outgoing_links,
                raw_nom,
                relative_path: relative_path.as_str().to_owned(),
                revision,
                ruleset_errors,
                stats,
                title: relative_path.title().to_owned(),
                validation,
            })
        }
        Err(error) => Stage4Outcome::CommittedWithIndexError {
            error,
            output: assemble_entity_detail_degraded_with_revision(
                relative_path,
                raw_nom,
                revision,
                file,
                validation,
                IndexHealthStatus::Dirty,
            ),
        },
    }
}

/// Borrowed target and policy inputs for [`prepare_save_entity`].
struct SaveEntityPrepareRequest<'a> {
    expected_revision: &'a Revision,
    file: &'a FileNode,
    history_policy: Option<&'a HistoryRetentionPolicy>,
    now_utc: NomUtcTimestamp,
    options: PatchExecutionOptions<'a>,
}

/// Runs read-only Stage 1 preparation and validation for `save_entity`.
fn prepare_save_entity(
    files: &FileStore,
    index: &IndexService,
    rulesets: &stratomicon_ruleset::CompiledRegistry,
    request: &SaveEntityPrepareRequest<'_>,
) -> Result<PreparedStage<PreparedSaveEntity>, CoreError> {
    let expected_revision = request.expected_revision;
    let file = request.file;
    let history_policy = request.history_policy;
    let options = request.options;
    let relative_path = index.require_relative_path(&file.entity.id)?;
    let target_path = relative_path.as_str().to_owned();
    let absolute_path = match files.resolve_contained_nom_file(&relative_path) {
        Ok(path) => path,
        Err(CoreError::FileNotFound) => {
            return Ok(PreparedStage::new(
                target_path,
                ObservedRevision::absent(),
                PreparedSaveEntity::MissingOrStale,
            ));
        }
        Err(error) => return Err(error),
    };
    let existing_raw = match FileStore::read_bounded_nom_at(&absolute_path) {
        Ok(raw) => raw,
        Err(read_error) => {
            if !matches!(read_error, CoreError::NomFileTooLarge { .. }) {
                if let Ok(Some(current_rev)) = FileStore::hash_nom_file_at(&absolute_path) {
                    if &current_rev != expected_revision {
                        return Ok(PreparedStage::new(
                            target_path,
                            ObservedRevision::present(current_rev),
                            PreparedSaveEntity::MissingOrStale,
                        ));
                    }
                }
            }
            return Err(read_error);
        }
    };
    let current_rev = Revision::from_bytes(existing_raw.as_bytes());
    let should_capture_history = history_policy
        .is_some_and(|policy| policy.enabled && !policy.is_path_excluded(&target_path));
    let prev_rev_str = should_capture_history.then(|| current_rev.as_str().to_owned());
    let observed = ObservedRevision::present(current_rev.clone());
    if &current_rev != expected_revision {
        return Ok(PreparedStage::new(
            target_path,
            observed,
            PreparedSaveEntity::MissingOrStale,
        ));
    }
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
    let retained_existing_bytes = should_capture_history.then(|| existing_raw.into_bytes());

    let reconciled = reconcile_local_save(
        Some(&existing_file),
        file.clone(),
        request.now_utc,
        options.retention_days,
    )?;
    drop(existing_file);
    let output_source = serialize_nom_base_with_indent(&reconciled, options.indent_width)?;
    let validation = enforce_structured_ruleset_validation(&reconciled, rulesets)?;
    let history_capture = match (retained_existing_bytes, prev_rev_str) {
        (Some(bytes), Some(previous_revision)) => Some(PreparedHistoryCapture {
            bytes,
            change_group_id: options.change_group_id.map(str::to_owned),
            entity_id: Some(reconciled.entity.id.clone()),
            operation: "save_entity".to_owned(),
            path: target_path.clone(),
            previous_revision,
        }),
        _ => None,
    };
    Ok(PreparedStage::new(
        target_path.clone(),
        observed,
        PreparedSaveEntity::Ready(Box::new(ReadySaveEntity {
            absolute_path,
            output_source,
            reconciled,
            relative_path,
            validation,
        })),
    )
    .with_dirty_scope(DirtyLedgerScope::SinglePath(target_path))
    .with_history_capture(history_capture))
}
