// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! OCC-protected local version history restoration (`restore_document_version`) executed strictly
//! through [`MutationCoordinator`].

use std::path::PathBuf;

use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_plugin::has_nom_extension;

use crate::error::CoreError;
use crate::events::{CoreEvent, VaultFileChangeKind};
use crate::fs_util::FileStatSignature;
use crate::history::{
    HistoryRestoreRequest, HistoryRestoreResult, HistoryRetentionPolicy, MAX_HISTORY_SNAPSHOT_BYTES,
};
use crate::index_health::{DirtyLedgerScope, IndexHealthStatus};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::revision::Revision;
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
use crate::storage::files::FileStore;
use crate::storage::index::IndexService;

use super::coordinator::MutationCoordinator;
use super::helpers::{
    canonicalize_target_vault_parent, enforce_structured_ruleset_validation,
    has_live_duplicate_nom_on_disk, resolve_effective_physical_path,
    resolve_live_nom_identity_path,
};
use super::types::{
    IndexHealthObserver, MutationKind, ObservedRevision, PersistedStage, PreparedHistoryCapture,
    PreparedStage, RevisionCheck, RevisionGuard, Stage4Outcome, WithIndexStatus,
};

/// Validated content kind being restored in Stage 3 and indexed in Stage 4.
enum RestoredContentKind {
    /// Non-`.nom` UTF-8 text or binary vault file restored verbatim.
    BinaryOrText { bytes: Vec<u8> },
    /// Raw `.nom` file with Layer 1 syntax errors restored verbatim without indexing.
    NomInvalid {
        previous_id_at_path: Option<String>,
        raw_source: String,
    },
    /// Valid Layer 1 + Layer 2 `.nom` entity restored verbatim and re-indexed.
    NomValid {
        file: Box<FileNode>,
        raw_source: String,
        relative_nom: RelativeNomPath,
    },
}

/// Stage 1 inspection result describing the current on-disk state of a restore target.
struct InspectedRestoreTarget {
    effective_relative: String,
    existing_absolute: Option<PathBuf>,
    history_capture: Option<PreparedHistoryCapture>,
    observed_revision: ObservedRevision,
    previous_entity_id: Option<String>,
    previous_revision: Option<String>,
}

/// Validated Stage 1 plan for [`MutationCoordinator::restore_document_version`].
struct PreparedHistoryRestore {
    content: RestoredContentKind,
    existing_absolute: Option<PathBuf>,
    previous_entity_id: Option<String>,
    previous_revision: Option<String>,
    target_relative: String,
}

/// Persisted Stage 3 payload for [`MutationCoordinator::restore_document_version`].
struct PersistedHistoryRestore {
    content: RestoredContentKind,
    existed_before: bool,
    previous_entity_id: Option<String>,
    previous_revision: Option<String>,
    restored_revision: String,
    stat: FileStatSignature,
    target_relative: String,
}

/// Stage 4 output carrying event metadata alongside [`HistoryRestoreResult`].
struct RestoredEventOutput {
    entity_event: Option<RestoredEntityEventMeta>,
    existed_before: bool,
    result: HistoryRestoreResult,
}

/// Metadata required to emit `EntityDeleted`, `EntityCreated`, or `EntityUpdated` in Stage 5.
struct RestoredEntityEventMeta {
    block_count: usize,
    entity_directive: String,
    entity_id: String,
    modified: String,
    replaced_entity_id: Option<String>,
    same_entity_updated: bool,
    title: String,
}

impl WithIndexStatus for RestoredEventOutput {
    fn set_history_entry_id(&mut self, entry_id: Option<String>) {
        self.result.set_history_entry_id(entry_id);
    }

    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.result.set_index_status(status);
    }
}

impl<R: RevisionGuard, H: IndexHealthObserver> MutationCoordinator<'_, R, H> {
    /// Restores a previously captured local history snapshot (`request.entry_id`) through the
    /// authoritative five-stage pipeline.
    ///
    /// - When the target file currently exists on disk, `request.expected_revision` is strictly
    ///   required and verified in Stage 2 and Stage 3 (`CoreError::RevisionConflict` on absence or mismatch).
    /// - Before overwriting an existing file, the current on-disk bytes are captured as a new
    ///   `origin = restore` history snapshot so accidental restores remain reversible.
    /// - When recreating a previously deleted file, `request.expected_revision` must be `None`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the snapshot is missing/corrupt, `expected_revision` is invalid
    /// or stale, validation fails, or persistence fails.
    pub(crate) fn restore_document_version(
        &mut self,
        request: &HistoryRestoreRequest,
    ) -> Result<HistoryRestoreResult, CoreError> {
        let parsed_expected = Revision::parse_optional(request.expected_revision.as_deref())?;
        let snapshot = self
            .history()
            .get_snapshot_with_exclusions(&request.entry_id, self.files().exclusions())?;
        let restored_from_entry_id = snapshot.entry.entry_id.clone();

        // If the entity is currently indexed at a moved/renamed path, restore at its live path to
        // preserve entity identity without creating a duplicate ID; only fall back to the snapshot
        // path when the entity was genuinely deleted (`EntityNotFound`). When persisted snapshot
        // metadata lacks `entity_id` (for example captured while degraded or for an unindexed
        // duplicate copy), inspect valid `.nom` bytes so `IndexDegraded` still fails closed, while
        // preventing unindexed duplicate snapshots from hijacking an unrelated live entity.
        let (snapshot_entity_id, entity_id_from_bytes) =
            if let Some(entity_id) = snapshot.entry.entity_id.clone() {
                (Some(entity_id), false)
            } else {
                let fallback_id = if has_nom_extension(&snapshot.entry.path)
                    && snapshot.bytes.len() <= MAX_FILE_BYTES
                {
                    std::str::from_utf8(&snapshot.bytes)
                        .ok()
                        .and_then(|source| parse_nom_base_str(source).ok())
                        .map(|file| file.entity.id)
                } else {
                    None
                };
                (fallback_id, true)
            };
        let resolved_target_path = match snapshot_entity_id.as_deref() {
            Some(entity_id) => match self.index().require_relative_path(entity_id) {
                Ok(live_path) => {
                    let can_redirect = !entity_id_from_bytes
                        || live_path.as_str() == snapshot.entry.path
                        || should_redirect_fallback_entity_restore(
                            self.files(),
                            &snapshot.entry.path,
                            &live_path,
                            parsed_expected.as_ref(),
                        );
                    if can_redirect {
                        live_path.as_str().to_owned()
                    } else {
                        snapshot.entry.path.clone()
                    }
                }
                Err(CoreError::EntityNotFound) => snapshot.entry.path.clone(),
                Err(error) => return Err(error),
            },
            None => snapshot.entry.path.clone(),
        };
        self.files()
            .ensure_file_not_excluded(&resolved_target_path)?;

        let history_policy = self.history_policy().clone();
        let max_capture_bytes = usize::try_from(history_policy.max_total_bytes)
            .unwrap_or(MAX_HISTORY_SNAPSHOT_BYTES)
            .min(MAX_HISTORY_SNAPSHOT_BYTES);
        let check = RevisionCheck::ExactOrMustNotExist(parsed_expected.clone());
        let snapshot_bytes = snapshot.bytes;

        let output = self.run_five_stage_pipeline(
            MutationKind::HistoryRestore,
            &check,
            |files, index, rulesets| {
                let validated_vault_path = RelativeVaultPath::parse(&resolved_target_path)?;
                let is_nom = has_nom_extension(validated_vault_path.as_str());

                let inspected = inspect_existing_restore_target(
                    files,
                    index,
                    &validated_vault_path,
                    is_nom,
                    &history_policy,
                    max_capture_bytes,
                )?;
                let target_relative = inspected.effective_relative;

                let content = prepare_restored_content(
                    files,
                    index,
                    rulesets,
                    &target_relative,
                    is_nom,
                    inspected.previous_entity_id.clone(),
                    snapshot_bytes,
                )?;

                let dirty_scope = if is_nom {
                    DirtyLedgerScope::SinglePath(target_relative.clone())
                } else {
                    DirtyLedgerScope::None
                };
                Ok(PreparedStage::new(
                    target_relative.clone(),
                    inspected.observed_revision,
                    PreparedHistoryRestore {
                        content,
                        existing_absolute: inspected.existing_absolute,
                        previous_entity_id: inspected.previous_entity_id,
                        previous_revision: inspected.previous_revision,
                        target_relative,
                    },
                )
                .with_dirty_scope(dirty_scope)
                .with_history_capture(inspected.history_capture))
            },
            |files, prepared| {
                let PreparedHistoryRestore {
                    content,
                    existing_absolute,
                    previous_entity_id,
                    previous_revision,
                    target_relative,
                } = prepared;
                let restored_bytes = match &content {
                    RestoredContentKind::BinaryOrText { bytes } => bytes.as_slice(),
                    RestoredContentKind::NomInvalid { raw_source, .. }
                    | RestoredContentKind::NomValid { raw_source, .. } => raw_source.as_bytes(),
                };
                let restored_revision = Revision::from_bytes(restored_bytes).into_string();
                let (existed_before, stat) = match (existing_absolute, parsed_expected.as_ref()) {
                    (Some(absolute_path), Some(expected)) => {
                        let stat = match &content {
                            RestoredContentKind::NomValid { raw_source, .. }
                            | RestoredContentKind::NomInvalid { raw_source, .. } => files
                                .write_nom_atomically_checked(
                                    &absolute_path,
                                    &target_relative,
                                    raw_source,
                                    expected,
                                )?,
                            RestoredContentKind::BinaryOrText { bytes } => files
                                .write_bytes_atomically_checked(
                                    &absolute_path,
                                    &target_relative,
                                    bytes,
                                    expected,
                                )?,
                        };
                        (true, stat)
                    }
                    (Some(_), None) => {
                        return Err(CoreError::RevisionConflict {
                            current_revision: previous_revision,
                            expected_revision: String::new(),
                            target: target_relative,
                        });
                    }
                    (None, _) => {
                        let target_absolute =
                            files.prepare_create_target_for_write(&target_relative)?;
                        let stat = match &content {
                            RestoredContentKind::NomValid { raw_source, .. }
                            | RestoredContentKind::NomInvalid { raw_source, .. } => {
                                files.write_nom_atomically_new(&target_absolute, raw_source)?
                            }
                            RestoredContentKind::BinaryOrText { bytes } => {
                                files.write_copied_bytes_atomically_new(&target_absolute, bytes)?;
                                FileStatSignature::from_path(&target_absolute)
                            }
                        };
                        (false, stat)
                    }
                };
                Ok(PersistedStage::committed(PersistedHistoryRestore {
                    content,
                    existed_before,
                    previous_entity_id,
                    previous_revision,
                    restored_revision: restored_revision.clone(),
                    stat,
                    target_relative,
                })
                .with_resulting_revision(Some(restored_revision)))
            },
            |_files, index, rulesets, persisted| {
                let PersistedHistoryRestore {
                    content,
                    existed_before,
                    previous_entity_id,
                    previous_revision,
                    restored_revision,
                    stat,
                    target_relative,
                } = persisted;
                match content {
                    RestoredContentKind::NomValid {
                        file, relative_nom, ..
                    } => {
                        let entity_id = file.entity.id.clone();
                        let same_entity_updated =
                            previous_entity_id.as_deref() == Some(entity_id.as_str());
                        let replaced_entity_id =
                            previous_entity_id.filter(|previous_id| previous_id != &entity_id);
                        let meta = RestoredEntityEventMeta {
                            block_count: file.entity.blocks.len(),
                            entity_directive: file.entity.directive.clone(),
                            entity_id: entity_id.clone(),
                            modified: file.entity.modified.to_string(),
                            replaced_entity_id,
                            same_entity_updated,
                            title: relative_nom.title().to_owned(),
                        };
                        let write_result = index.upsert_entity(
                            &relative_nom,
                            &file,
                            rulesets,
                            stat,
                            &restored_revision,
                        );
                        let event_output = RestoredEventOutput {
                            entity_event: Some(meta),
                            existed_before,
                            result: HistoryRestoreResult {
                                backup_entry_id: None,
                                entity_id: Some(entity_id),
                                index_status: index.health_status(),
                                previous_revision,
                                relative_path: target_relative,
                                restored_from_entry_id: restored_from_entry_id.clone(),
                                revision: restored_revision,
                            },
                        };
                        match write_result {
                            Ok(()) => Stage4Outcome::Synced(event_output),
                            Err(error) => Stage4Outcome::CommittedWithIndexError {
                                error,
                                output: event_output,
                            },
                        }
                    }
                    RestoredContentKind::NomInvalid {
                        previous_id_at_path,
                        ..
                    } => {
                        let write_result = match previous_id_at_path {
                            Some(previous_id) => index.delete_entity(&previous_id),
                            None => Ok(()),
                        };
                        let event_output = RestoredEventOutput {
                            entity_event: None,
                            existed_before,
                            result: HistoryRestoreResult {
                                backup_entry_id: None,
                                entity_id: None,
                                index_status: index.health_status(),
                                previous_revision,
                                relative_path: target_relative,
                                restored_from_entry_id: restored_from_entry_id.clone(),
                                revision: restored_revision,
                            },
                        };
                        match write_result {
                            Ok(()) => Stage4Outcome::Synced(event_output),
                            Err(error) => Stage4Outcome::CommittedWithIndexError {
                                error,
                                output: event_output,
                            },
                        }
                    }
                    RestoredContentKind::BinaryOrText { .. } => {
                        Stage4Outcome::Synced(RestoredEventOutput {
                            entity_event: None,
                            existed_before,
                            result: HistoryRestoreResult {
                                backup_entry_id: None,
                                entity_id: None,
                                index_status: index.health_status(),
                                previous_revision,
                                relative_path: target_relative,
                                restored_from_entry_id: restored_from_entry_id.clone(),
                                revision: restored_revision,
                            },
                        })
                    }
                }
            },
            |sink, event_output| {
                let result = &event_output.result;
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "history.restore",
                    None,
                    |fields| {
                        fields.insert("entry_id".to_owned(), result.restored_from_entry_id.clone());
                        fields.insert("path".to_owned(), result.relative_path.clone());
                        if let Some(ref entity_id) = result.entity_id {
                            fields.insert("entity_id".to_owned(), entity_id.clone());
                        }
                        if let Some(ref backup_id) = result.backup_entry_id {
                            fields.insert("backup_entry_id".to_owned(), backup_id.clone());
                        }
                    },
                );
                if let Some(meta) = &event_output.entity_event {
                    if let Some(evicted_id) = &meta.replaced_entity_id {
                        sink.emit(CoreEvent::EntityDeleted {
                            entity_id: evicted_id.clone(),
                            relative_path: result.relative_path.clone(),
                        });
                    }
                    if meta.same_entity_updated {
                        sink.emit(CoreEvent::EntityUpdated {
                            block_count: Some(meta.block_count),
                            entity_directive: meta.entity_directive.clone(),
                            entity_id: meta.entity_id.clone(),
                            modified: Some(meta.modified.clone()),
                            relative_path: result.relative_path.clone(),
                            revision: Some(result.revision.clone()),
                            title: meta.title.clone(),
                        });
                    } else {
                        sink.emit(CoreEvent::EntityCreated {
                            block_count: Some(meta.block_count),
                            entity_directive: meta.entity_directive.clone(),
                            entity_id: meta.entity_id.clone(),
                            modified: Some(meta.modified.clone()),
                            relative_path: result.relative_path.clone(),
                            revision: Some(result.revision.clone()),
                            title: meta.title.clone(),
                        });
                    }
                } else {
                    let change_kind = if event_output.existed_before {
                        VaultFileChangeKind::Modified
                    } else {
                        VaultFileChangeKind::Created
                    };
                    sink.emit(CoreEvent::VaultFileChanged {
                        change_kind,
                        relative_path: result.relative_path.clone(),
                        revision: Some(result.revision.clone()),
                    });
                }
            },
        )?;
        Ok(output.result)
    }
}

/// Inspects the current on-disk state of a restore target and prepares a pre-restore backup capture.
fn inspect_existing_restore_target(
    files: &FileStore,
    index: &IndexService,
    validated_vault_path: &RelativeVaultPath,
    is_nom: bool,
    history_policy: &HistoryRetentionPolicy,
    max_capture_bytes: usize,
) -> Result<InspectedRestoreTarget, CoreError> {
    let requested_relative = validated_vault_path.as_str();
    match files.resolve_contained_file(validated_vault_path) {
        Ok(absolute_path) => {
            let (effective_relative, current_entity_id) = if is_nom {
                resolve_live_nom_identity_path(files, index, validated_vault_path, &absolute_path)?
            } else {
                (requested_relative.to_owned(), None)
            };
            let target_absolute = resolve_effective_physical_path(
                files,
                requested_relative,
                &effective_relative,
                absolute_path,
            )?;
            let capture_enabled =
                history_policy.enabled && !history_policy.is_path_excluded(&effective_relative);

            if capture_enabled {
                let bound = if is_nom {
                    MAX_FILE_BYTES.min(max_capture_bytes)
                } else {
                    max_capture_bytes
                };
                if let Ok(existing_bytes) = FileStore::read_bounded_bytes(&target_absolute, bound) {
                    let revision = Revision::from_bytes(&existing_bytes);
                    let revision_string = revision.as_str().to_owned();
                    let capture = PreparedHistoryCapture {
                        bytes: existing_bytes,
                        change_group_id: None,
                        entity_id: current_entity_id.clone(),
                        operation: "restore_document_version".to_owned(),
                        path: effective_relative.clone(),
                        previous_revision: revision_string.clone(),
                    };
                    return Ok(InspectedRestoreTarget {
                        effective_relative,
                        existing_absolute: Some(target_absolute),
                        history_capture: Some(capture),
                        observed_revision: ObservedRevision::present(revision),
                        previous_entity_id: current_entity_id,
                        previous_revision: Some(revision_string),
                    });
                }
            }

            let maybe_revision = if is_nom {
                FileStore::hash_nom_file_at(&target_absolute)?
            } else {
                FileStore::hash_vault_file_at(&target_absolute)?
            };
            let Some(revision) = maybe_revision else {
                return Ok(InspectedRestoreTarget {
                    effective_relative,
                    existing_absolute: None,
                    history_capture: None,
                    observed_revision: ObservedRevision::absent(),
                    previous_entity_id: None,
                    previous_revision: None,
                });
            };
            let revision_string = revision.as_str().to_owned();
            Ok(InspectedRestoreTarget {
                effective_relative,
                existing_absolute: Some(target_absolute),
                history_capture: None,
                observed_revision: ObservedRevision::present(revision),
                previous_entity_id: current_entity_id,
                previous_revision: Some(revision_string),
            })
        }
        Err(CoreError::FileNotFound) => {
            let effective_path = canonicalize_target_vault_parent(files, validated_vault_path)?;
            let effective_relative = effective_path.as_str().to_owned();
            let _ = files.verify_create_target_parent_and_exists(&effective_relative)?;
            Ok(InspectedRestoreTarget {
                effective_relative,
                existing_absolute: None,
                history_capture: None,
                observed_revision: ObservedRevision::absent(),
                previous_entity_id: None,
                previous_revision: None,
            })
        }
        Err(error) => Err(error),
    }
}

/// Validates restored bytes according to `.nom` vs non-`.nom` ruleset and identity invariants.
fn prepare_restored_content(
    files: &FileStore,
    index: &IndexService,
    rulesets: &stratomicon_ruleset::CompiledRegistry,
    target_relative: &str,
    is_nom: bool,
    previous_entity_id: Option<String>,
    snapshot_bytes: Vec<u8>,
) -> Result<RestoredContentKind, CoreError> {
    if !is_nom {
        return Ok(RestoredContentKind::BinaryOrText {
            bytes: snapshot_bytes,
        });
    }
    let relative_nom = RelativeNomPath::parse(target_relative)?;
    if snapshot_bytes.len() > MAX_FILE_BYTES {
        return Err(CoreError::NomFileTooLarge {
            length: snapshot_bytes.len(),
            max_length: MAX_FILE_BYTES,
        });
    }
    let raw_source =
        String::from_utf8(snapshot_bytes).map_err(|_| CoreError::HistorySnapshotCorrupt)?;
    if let Ok(file) = parse_nom_base_str(&raw_source) {
        match index.find_relative_path(&file.entity.id) {
            Ok(Some(existing_path))
                if existing_path != relative_nom
                    && has_live_duplicate_nom_on_disk(
                        files,
                        &existing_path,
                        Some(&relative_nom),
                        &file.entity.id,
                    ) =>
            {
                return Err(CoreError::DuplicateEntityId);
            }
            Ok(_) => {}
            Err(error) => return Err(error),
        }
        let _ = enforce_structured_ruleset_validation(&file, rulesets)?;
        Ok(RestoredContentKind::NomValid {
            file: Box::new(file),
            raw_source,
            relative_nom,
        })
    } else {
        let previous_id_at_path = match previous_entity_id {
            Some(existing_id) => Some(existing_id),
            None => match index.find_entity_id_by_path(relative_nom.as_str()) {
                Ok(id) => id,
                Err(CoreError::IndexDegraded) => None,
                Err(error) => return Err(error),
            },
        };
        Ok(RestoredContentKind::NomInvalid {
            previous_id_at_path,
            raw_source,
        })
    }
}

/// Determines whether a restore snapshot whose entity ID came only from fallback byte parsing
/// (rather than persisted snapshot metadata) may redirect from `snapshot_path` to `live_path`.
///
/// Redirects only when the caller expects an existing file (`parsed_expected.is_some()`) and
/// `snapshot_path` is either absent on disk (moved/deleted degraded capture) or resolves to
/// the exact same physical file as `live_path` (case-alias normalization on Windows/Android).
fn should_redirect_fallback_entity_restore(
    files: &FileStore,
    snapshot_path: &str,
    live_path: &RelativeNomPath,
    parsed_expected: Option<&Revision>,
) -> bool {
    if parsed_expected.is_none() {
        return false;
    }
    let Ok(snapshot_vault_path) = RelativeVaultPath::parse(snapshot_path) else {
        return false;
    };
    match files.resolve_contained_file(&snapshot_vault_path) {
        Ok(snapshot_absolute) => matches!(
            files.resolve_contained_nom_file_with_identity(live_path, &snapshot_absolute),
            Ok((_, true))
        ),
        Err(CoreError::FileNotFound) => true,
        Err(_) => false,
    }
}
