// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Fine-grained block- and field-level structured `.nom` mutations (`append_block`,
//! `insert_block_after`, `update_block`, `move_block`, `delete_block`, `set_entity_field`,
//! `remove_entity_field`) routed strictly through [`MutationCoordinator`].

use std::path::PathBuf;

use stratomicon_library::nom_base::{
    parse_nom_base_str, serialize_nom_base_with_indent, FileNode, NomBaseError,
};
use stratomicon_library::NomUtcTimestamp;
use stratomicon_ruleset::ValidationReport;

use crate::error::CoreError;
use crate::events::CoreEvent;
use crate::fs_util::FileStatSignature;
use crate::history::HistoryRetentionPolicy;
use crate::index_health::DirtyLedgerScope;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::nom::{
    apply_entity_patch, reconcile_local_save, validate_patch_input, EntityMutationResult,
    EntityPatchKind,
};
use crate::revision::Revision;
use crate::runtime::RelativeNomPath;
use crate::storage::files::FileStore;

use super::coordinator::MutationCoordinator;
use super::helpers::enforce_structured_ruleset_validation;
use super::types::{
    IndexHealthObserver, MutationKind, ObservedRevision, PersistedStage, PreparedHistoryCapture,
    PreparedStage, RevisionCheck, RevisionGuard, Stage4Outcome,
};

/// Execution configuration passed into [`MutationCoordinator::apply_entity_patch`].
#[derive(Clone, Copy, Debug)]
pub(crate) struct PatchExecutionOptions<'a> {
    pub(crate) change_group_id: Option<&'a str>,
    pub(crate) dry_run: bool,
    pub(crate) indent_width: usize,
    pub(crate) retention_days: i64,
}

/// Borrowed target and policy inputs for [`prepare_entity_patch`].
struct PatchPrepareRequest<'a> {
    entity_id: &'a str,
    expected_revision: &'a Revision,
    history_policy: Option<&'a HistoryRetentionPolicy>,
    now_utc: NomUtcTimestamp,
    options: PatchExecutionOptions<'a>,
    patch: &'a EntityPatchKind,
}

/// Validated Stage 1 ready state for [`MutationCoordinator::apply_entity_patch`].
struct ReadyEntityPatch {
    absolute_path: PathBuf,
    affected_block_id: Option<String>,
    affected_field_name: Option<String>,
    output_source: String,
    previous_revision: String,
    reconciled: FileNode,
    relative_path: RelativeNomPath,
    validation: ValidationReport,
}

/// Validated Stage 1 payload for [`MutationCoordinator::apply_entity_patch`].
enum PreparedEntityPatch {
    /// Target file did not exist or changed before Stage 2; Stage 2 surfaces `RevisionConflict`.
    MissingOrStale,
    /// Validated patch ready for Stage 2 and (unless `dry_run`) Stages 3-5.
    Ready(Box<ReadyEntityPatch>),
    /// Existing on-disk `.nom` file failed Layer 1 parsing after matching `expected_revision`.
    UnparseableExisting(NomBaseError),
}

/// Persisted Stage 3 payload for [`MutationCoordinator::apply_entity_patch`].
struct PersistedEntityPatch {
    affected_block_id: Option<String>,
    affected_field_name: Option<String>,
    previous_revision: String,
    reconciled: FileNode,
    relative_path: RelativeNomPath,
    revision: String,
    stat: FileStatSignature,
    validation: ValidationReport,
}

/// Output bundled for Stage 5 event emission while returning compact [`EntityMutationResult`].
struct PatchPipelineOutput {
    entity_directive: String,
    result: EntityMutationResult,
    title: String,
}

impl super::types::WithIndexStatus for PatchPipelineOutput {
    fn set_index_status(&mut self, status: crate::index_health::IndexHealthStatus) {
        self.result.index_status = status;
    }
}

impl<R: RevisionGuard, H: IndexHealthObserver> MutationCoordinator<'_, R, H> {
    /// Executes one fine-grained block or entity-field mutation through the five-stage pipeline
    /// (or Stages 1-2 only when `dry_run` is `true`) enforcing mandatory `expected_revision` OCC,
    /// `NOM Sync 1.0.0` timestamp/tombstone reconciliation, and Layer 2 ruleset write gating.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid patch syntax, missing entity/block/field, stale
    /// `expected_revision` ([`CoreError::RevisionConflict`]), Layer 1/Layer 2 validation failure,
    /// or persistence failure.
    pub(crate) fn apply_entity_patch(
        &mut self,
        entity_id: &str,
        patch: &EntityPatchKind,
        expected_revision: &Revision,
        options: PatchExecutionOptions<'_>,
    ) -> Result<EntityMutationResult, CoreError> {
        let operation_name = patch.operation_name();
        let change_group_owned = options.change_group_id.map(str::to_owned);
        let source_label = self.origin().event_source().as_str();
        let history_policy = self.history_policy().clone();
        let now_utc = self.now_utc();
        let check = RevisionCheck::Exact(expected_revision.clone());

        if options.dry_run {
            return self.run_dry_run_stages_one_and_two(
                MutationKind::StructuredNom,
                &check,
                |files, index, rulesets| {
                    prepare_entity_patch(
                        files,
                        index,
                        rulesets,
                        &PatchPrepareRequest {
                            entity_id,
                            expected_revision,
                            history_policy: None,
                            now_utc,
                            options,
                            patch,
                        },
                    )
                },
                |index, _rulesets, prepared| match prepared {
                    PreparedEntityPatch::MissingOrStale => Err(CoreError::FileNotFound),
                    PreparedEntityPatch::UnparseableExisting(nom_error) => {
                        Err(CoreError::NomBase(nom_error))
                    }
                    PreparedEntityPatch::Ready(ready) => Ok(build_mutation_result(
                        *ready,
                        operation_name,
                        true,
                        change_group_owned.clone(),
                        index.health_status(),
                    )),
                },
            );
        }

        let output = self.run_five_stage_pipeline(
            MutationKind::StructuredNom,
            &check,
            |files, index, rulesets| {
                prepare_entity_patch(
                    files,
                    index,
                    rulesets,
                    &PatchPrepareRequest {
                        entity_id,
                        expected_revision,
                        history_policy: Some(&history_policy),
                        now_utc,
                        options,
                        patch,
                    },
                )
            },
            |files, prepared| match prepared {
                PreparedEntityPatch::MissingOrStale => Err(CoreError::FileNotFound),
                PreparedEntityPatch::UnparseableExisting(nom_error) => {
                    Err(CoreError::NomBase(nom_error))
                }
                PreparedEntityPatch::Ready(ready) => {
                    let ReadyEntityPatch {
                        absolute_path,
                        affected_block_id,
                        affected_field_name,
                        output_source,
                        previous_revision,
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
                    Ok(PersistedStage::committed(PersistedEntityPatch {
                        affected_block_id,
                        affected_field_name,
                        previous_revision,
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
                let entity_directive = persisted.reconciled.entity.directive.clone();
                let title = persisted.relative_path.title().to_owned();
                let result = build_mutation_result_from_persisted(
                    persisted,
                    operation_name,
                    false,
                    change_group_owned.clone(),
                    index.health_status(),
                );
                let pipeline_output = PatchPipelineOutput {
                    entity_directive,
                    result,
                    title,
                };
                match write_result {
                    Ok(()) => Stage4Outcome::Synced(pipeline_output),
                    Err(error) => Stage4Outcome::CommittedWithIndexError {
                        error,
                        output: pipeline_output,
                    },
                }
            },
            |sink, pipeline_output| {
                let result = &pipeline_output.result;
                let log_event = format!("entity.{operation_name}");
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Nom),
                    &log_event,
                    None,
                    |fields| {
                        fields.insert("id".to_owned(), result.entity_id.clone());
                        fields.insert("path".to_owned(), result.relative_path.clone());
                        fields.insert("operation".to_owned(), result.operation.clone());
                        fields.insert("source".to_owned(), source_label.to_owned());
                        fields.insert("blocks".to_owned(), result.block_count.to_string());
                        if let Some(block_id) = &result.affected_block_id {
                            fields.insert("block_id".to_owned(), block_id.clone());
                        }
                        if let Some(field_name) = &result.affected_field_name {
                            fields.insert("field".to_owned(), field_name.clone());
                        }
                        if let Some(group_id) = &result.change_group_id {
                            fields.insert("change_group_id".to_owned(), group_id.clone());
                        }
                    },
                );
                sink.emit(CoreEvent::EntityUpdated {
                    block_count: Some(result.block_count),
                    entity_directive: pipeline_output.entity_directive.clone(),
                    entity_id: result.entity_id.clone(),
                    modified: Some(result.modified.to_string()),
                    relative_path: result.relative_path.clone(),
                    revision: Some(result.revision.clone()),
                    title: pipeline_output.title.clone(),
                });
            },
        )?;
        Ok(output.result)
    }
}

/// Runs read-only Stage 1 preparation and validation for one entity patch operation.
///
/// When the live on-disk revision differs from `expected_revision`, defers failure to Stage 2
/// (`OptimisticRevisionGuard`) so callers reliably receive [`CoreError::RevisionConflict`] rather
/// than a misleading [`CoreError::BlockNotFound`] caused by a concurrent edit.
fn prepare_entity_patch(
    files: &FileStore,
    index: &crate::storage::index::IndexService,
    rulesets: &stratomicon_ruleset::CompiledRegistry,
    request: &PatchPrepareRequest<'_>,
) -> Result<PreparedStage<PreparedEntityPatch>, CoreError> {
    let entity_id = request.entity_id;
    let patch = request.patch;
    let expected_revision = request.expected_revision;
    let options = request.options;
    let history_policy = request.history_policy;
    validate_patch_input(patch)?;
    let relative_path = index.require_relative_path(entity_id)?;
    let target_path = relative_path.as_str().to_owned();
    let absolute_path = match files.resolve_contained_nom_file(&relative_path) {
        Ok(resolved_path) => resolved_path,
        Err(CoreError::FileNotFound) => {
            return Ok(PreparedStage::new(
                target_path,
                ObservedRevision::absent(),
                PreparedEntityPatch::MissingOrStale,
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
                            PreparedEntityPatch::MissingOrStale,
                        ));
                    }
                }
            }
            return Err(read_error);
        }
    };

    let current_rev = Revision::from_bytes(existing_raw.as_bytes());
    let observed = ObservedRevision::present(current_rev.clone());
    if &current_rev != expected_revision {
        return Ok(PreparedStage::new(
            target_path,
            observed,
            PreparedEntityPatch::MissingOrStale,
        ));
    }

    let existing_file = match parse_nom_base_str(&existing_raw) {
        Ok(parsed) => parsed,
        Err(nom_error) => {
            return Ok(PreparedStage::new(
                target_path,
                observed,
                PreparedEntityPatch::UnparseableExisting(nom_error),
            ));
        }
    };
    if existing_file.entity.id != entity_id {
        return Err(CoreError::EntityIdMismatch);
    }

    let applied = apply_entity_patch(&existing_file, patch)?;
    let reconciled = reconcile_local_save(
        Some(&existing_file),
        applied.candidate,
        request.now_utc,
        options.retention_days,
    )?;
    let output_source = serialize_nom_base_with_indent(&reconciled, options.indent_width)?;
    let validation = enforce_structured_ruleset_validation(&reconciled, rulesets)?;
    let previous_revision = current_rev.into_string();
    let history_capture = history_policy
        .filter(|policy| policy.enabled && !policy.is_path_excluded(&target_path))
        .map(|_| PreparedHistoryCapture {
            bytes: existing_raw.into_bytes(),
            change_group_id: options.change_group_id.map(str::to_owned),
            entity_id: Some(reconciled.entity.id.clone()),
            operation: patch.operation_name().to_owned(),
            path: target_path.clone(),
            previous_revision: previous_revision.clone(),
        });

    Ok(PreparedStage::new(
        target_path.clone(),
        observed,
        PreparedEntityPatch::Ready(Box::new(ReadyEntityPatch {
            absolute_path,
            affected_block_id: applied.affected_block_id,
            affected_field_name: applied.affected_field_name,
            output_source,
            previous_revision,
            reconciled,
            relative_path,
            validation,
        })),
    )
    .with_dirty_scope(DirtyLedgerScope::SinglePath(target_path))
    .with_history_capture(history_capture))
}

/// Builds an [`EntityMutationResult`] from a dry-run [`ReadyEntityPatch`].
fn build_mutation_result(
    ready: ReadyEntityPatch,
    operation: &str,
    dry_run: bool,
    change_group_id: Option<String>,
    index_status: crate::index_health::IndexHealthStatus,
) -> EntityMutationResult {
    let revision = Revision::from_bytes(ready.output_source.as_bytes()).into_string();
    let affected_block = ready.affected_block_id.as_deref().and_then(|block_id| {
        ready
            .reconciled
            .entity
            .blocks
            .iter()
            .find(|block| block.id == block_id)
            .cloned()
    });
    let affected_field = ready.affected_field_name.as_deref().and_then(|field_name| {
        ready
            .reconciled
            .entity
            .fields
            .iter()
            .find(|field| field.name == field_name)
            .cloned()
    });
    EntityMutationResult {
        affected_block,
        affected_block_id: ready.affected_block_id,
        affected_field,
        affected_field_name: ready.affected_field_name,
        block_count: ready.reconciled.entity.blocks.len(),
        change_group_id,
        dry_run,
        entity_id: ready.reconciled.entity.id,
        index_status,
        modified: ready.reconciled.entity.modified,
        operation: operation.to_owned(),
        previous_revision: ready.previous_revision,
        relative_path: ready.relative_path.as_str().to_owned(),
        revision,
        validation: ready.validation,
    }
}

/// Builds an [`EntityMutationResult`] from a committed [`PersistedEntityPatch`].
fn build_mutation_result_from_persisted(
    persisted: PersistedEntityPatch,
    operation: &str,
    dry_run: bool,
    change_group_id: Option<String>,
    index_status: crate::index_health::IndexHealthStatus,
) -> EntityMutationResult {
    let affected_block = persisted.affected_block_id.as_deref().and_then(|block_id| {
        persisted
            .reconciled
            .entity
            .blocks
            .iter()
            .find(|block| block.id == block_id)
            .cloned()
    });
    let affected_field = persisted
        .affected_field_name
        .as_deref()
        .and_then(|field_name| {
            persisted
                .reconciled
                .entity
                .fields
                .iter()
                .find(|field| field.name == field_name)
                .cloned()
        });
    EntityMutationResult {
        affected_block,
        affected_block_id: persisted.affected_block_id,
        affected_field,
        affected_field_name: persisted.affected_field_name,
        block_count: persisted.reconciled.entity.blocks.len(),
        change_group_id,
        dry_run,
        entity_id: persisted.reconciled.entity.id,
        index_status,
        modified: persisted.reconciled.entity.modified,
        operation: operation.to_owned(),
        previous_revision: persisted.previous_revision,
        relative_path: persisted.relative_path.as_str().to_owned(),
        revision: persisted.revision,
        validation: persisted.validation,
    }
}
