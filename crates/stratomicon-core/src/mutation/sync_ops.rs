// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! OCC-protected synchronization engine writes (`apply_sync_write`) executed exclusively through
//! [`MutationCoordinator`] with [`crate::mutation::MutationOrigin::Sync`].
//!
//! Enforces Layer 1 `NOM Base 1.0.0` validity and vault-wide `<entity_id>` uniqueness for `.nom`
//! writes while keeping Layer 2 ruleset diagnostics non-blocking (`NOM-SYNC-017` graceful
//! degradation for unknown plugin block types). Automatically captures pre-write local history
//! snapshots tagged `HistoryOrigin::Sync`, updates `IndexService`, and emits `MutationSource::Sync`
//! events on `EventBus`.

use std::io::{Error as IoError, ErrorKind};
use std::path::PathBuf;

use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{parse_nom_base_str, serialize_nom_base_with_indent, FileNode};
use stratomicon_plugin::has_nom_extension;
use stratomicon_ruleset::CompiledRegistry;

use crate::error::CoreError;
use crate::events::{CoreEvent, VaultFileChangeKind};
use crate::fs_util::FileStatSignature;
use crate::history::MAX_HISTORY_SNAPSHOT_BYTES;
use crate::index_health::{DirtyLedgerScope, IndexHealthStatus};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::revision::Revision;
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
use crate::storage::files::{FileStore, MAX_VAULT_BINARY_BYTES};
use crate::storage::index::IndexService;

use super::coordinator::MutationCoordinator;
use super::helpers::enforce_structured_ruleset_validation;
use super::types::{
    IndexHealthObserver, MutationKind, ObservedRevision, PersistedStage, PreparedHistoryCapture,
    PreparedStage, RevisionCheck, RevisionGuard, Stage4Outcome, WithIndexStatus,
};

/// Committed result returned by [`MutationCoordinator::apply_sync_write`].
#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct SyncWriteOutcome {
    /// Stable 10-character Base62 `<entity_id>` when a `.nom` entity was written.
    pub(crate) entity_id: Option<String>,
    /// True when an existing vault file was overwritten; false when a new file was created.
    pub(crate) existed_before: bool,
    /// Post-commit `SQLite` index health status.
    pub(crate) index_status: IndexHealthStatus,
    /// Normalized vault-relative path committed on disk.
    pub(crate) relative_path: String,
    /// Canonical `sha256:<64-lowercase-hex>` revision written on disk.
    pub(crate) revision: Revision,
}

/// Validated content kind staged in Stage 1 for [`MutationCoordinator::apply_sync_write`].
enum SyncWriteContent {
    /// Non-`.nom` binary or raw text vault file written verbatim.
    BinaryOrText { bytes: Vec<u8> },
    /// Layer-1-valid `.nom` entity written verbatim and indexed (Layer 2 non-blocking per `NOM-SYNC-017`).
    NomValid {
        file: Box<FileNode>,
        previous_id_at_path: Option<String>,
        raw_source: String,
        relative_nom: RelativeNomPath,
    },
}

/// Stage 1 inspection result for the target path on local disk.
struct InspectedSyncTarget {
    existing_absolute: Option<PathBuf>,
    history_capture: Option<PreparedHistoryCapture>,
    observed_revision: ObservedRevision,
    previous_revision: Option<String>,
}

/// Validated Stage 1 plan for [`MutationCoordinator::apply_sync_write`].
struct PreparedSyncWrite {
    content: SyncWriteContent,
    existing_absolute: Option<PathBuf>,
    previous_revision: Option<String>,
    target_relative: String,
}

/// Persisted Stage 3 result for [`MutationCoordinator::apply_sync_write`].
struct PersistedSyncWrite {
    content: SyncWriteContent,
    existed_before: bool,
    revision: Revision,
    stat: FileStatSignature,
    target_relative: String,
}

/// Entity event metadata carried from Stage 4 into Stage 5.
struct SyncEntityEventMeta {
    block_count: usize,
    entity_directive: String,
    entity_id: String,
    modified: String,
    title: String,
}

/// Stage 4 output carrying event metadata alongside [`SyncWriteOutcome`].
struct SyncWriteEventOutput {
    entity_event: Option<SyncEntityEventMeta>,
    outcome: SyncWriteOutcome,
}

impl WithIndexStatus for SyncWriteEventOutput {
    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.outcome.index_status = status;
    }
}

impl<R: RevisionGuard, H: IndexHealthObserver> MutationCoordinator<'_, R, H> {
    /// Writes reconciled or pulled sync bytes to `relative_path` through the authoritative
    /// five-stage mutation pipeline enforcing OCC (`expected_revision`), `FileStore` atomic writes,
    /// `HistoryOrigin::Sync` capture, `IndexService` re-indexing, and `EventBus` notification.
    ///
    /// - When the file currently exists on disk, `expected_revision` MUST be `Some(rev)` matching
    ///   the live on-disk revision; otherwise Stage 2 or Stage 3 returns [`CoreError::RevisionConflict`]
    ///   so concurrent local editor edits are never overwritten.
    /// - When creating a new file, `expected_revision` MUST be `None`; if a concurrent local file
    ///   appeared first, Stage 2 returns [`CoreError::RevisionConflict`] (or Stage 3 returns
    ///   [`CoreError::TargetPathExists`]).
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation, Layer 1 `.nom` validation, duplicate entity ID
    /// checks, OCC revision matching, or persistence fails.
    pub(crate) fn apply_sync_write(
        &mut self,
        relative_path: &str,
        bytes: &[u8],
        expected_revision: Option<&Revision>,
    ) -> Result<SyncWriteOutcome, CoreError> {
        self.apply_sync_write_inner(relative_path, bytes, expected_revision, false)
    }

    /// Writes a manually merged conflict resolution payload to `relative_path` through the
    /// five-stage mutation pipeline, enforcing BOTH Layer 1 `NOM Base 1.0.0` AND strict Layer 2
    /// `STRAT-RULESET 0.5.0` validation (`schema_validation_failed`) in Stage 1 alongside OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation, Layer 1 `.nom` parsing, Layer 2 ruleset
    /// validation, OCC revision verification, or persistence fails.
    pub(crate) fn apply_sync_conflict_resolution_write(
        &mut self,
        relative_path: &str,
        bytes: &[u8],
        expected_revision: Option<&Revision>,
    ) -> Result<SyncWriteOutcome, CoreError> {
        self.apply_sync_write_inner(relative_path, bytes, expected_revision, true)
    }

    /// Creates a new deterministic conflict copy file (`MustNotExist`) through the five-stage
    /// mutation pipeline, allocating a fresh unique Base62 `<entity_id>` when copying a `.nom`
    /// document whose entity ID collides with an existing indexed entity.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when path validation, `.nom` parsing, target existence, or I/O fails.
    pub(crate) fn apply_sync_conflict_copy_write(
        &mut self,
        relative_path: &str,
        bytes: &[u8],
        indent_width: usize,
    ) -> Result<SyncWriteOutcome, CoreError> {
        let check = RevisionCheck::ExactOrMustNotExist(None);
        let payload_bytes = bytes.to_vec();
        let now_utc = self.now_utc();
        let output = self.run_five_stage_pipeline(
            MutationKind::SyncWrite,
            &check,
            |files, index, _rulesets| {
                let validated_vault_path = RelativeVaultPath::parse(relative_path)?;
                let target_relative = validated_vault_path.as_str().to_owned();
                let is_nom = has_nom_extension(&target_relative);
                let target_exists =
                    files.verify_create_target_parent_and_exists(&target_relative)?;
                let observed_revision = if target_exists {
                    ObservedRevision::UncheckedExisting
                } else {
                    ObservedRevision::absent()
                };

                let content = if is_nom {
                    let relative_nom = RelativeNomPath::parse(&target_relative)?;
                    if payload_bytes.len() > MAX_FILE_BYTES {
                        return Err(CoreError::NomFileTooLarge {
                            length: payload_bytes.len(),
                            max_length: MAX_FILE_BYTES,
                        });
                    }
                    let raw_source = String::from_utf8(payload_bytes).map_err(|_| {
                        CoreError::Io(IoError::new(
                            ErrorKind::InvalidData,
                            "Synchronized .nom conflict copy payload is not valid UTF-8.",
                        ))
                    })?;
                    let mut file = parse_nom_base_str(&raw_source)?;
                    let id_collides = match index.find_relative_path(&file.entity.id) {
                        Ok(Some(_)) => true,
                        Ok(None) | Err(CoreError::IndexDegraded) => false,
                        Err(error) => return Err(error),
                    };
                    let formatted = if id_collides {
                        let fresh_id = index.allocate_unique_entity_id()?;
                        file.entity.id = fresh_id;
                        file.entity.modified = now_utc;
                        serialize_nom_base_with_indent(&file, indent_width)?
                    } else {
                        raw_source
                    };
                    SyncWriteContent::NomValid {
                        file: Box::new(file),
                        previous_id_at_path: None,
                        raw_source: formatted,
                        relative_nom,
                    }
                } else {
                    if payload_bytes.len() > MAX_VAULT_BINARY_BYTES {
                        return Err(CoreError::Io(IoError::new(
                            ErrorKind::InvalidInput,
                            "Synchronized binary conflict copy exceeds maximum vault binary size.",
                        )));
                    }
                    SyncWriteContent::BinaryOrText {
                        bytes: payload_bytes,
                    }
                };

                let dirty_scope = if is_nom {
                    DirtyLedgerScope::SinglePath(target_relative.clone())
                } else {
                    DirtyLedgerScope::None
                };
                Ok(PreparedStage::new(
                    target_relative.clone(),
                    observed_revision,
                    PreparedSyncWrite {
                        content,
                        existing_absolute: None,
                        previous_revision: None,
                        target_relative,
                    },
                )
                .with_dirty_scope(dirty_scope))
            },
            |files, prepared| {
                let PreparedSyncWrite {
                    content,
                    target_relative,
                    ..
                } = prepared;
                let written_bytes = match &content {
                    SyncWriteContent::BinaryOrText { bytes } => bytes.as_slice(),
                    SyncWriteContent::NomValid { raw_source, .. } => raw_source.as_bytes(),
                };
                let revision = Revision::from_bytes(written_bytes);
                let revision_string = revision.as_str().to_owned();
                let target_absolute = files.prepare_create_target_for_write(&target_relative)?;
                let stat = match &content {
                    SyncWriteContent::NomValid { raw_source, .. } => {
                        files.write_nom_atomically_new(&target_absolute, raw_source)?
                    }
                    SyncWriteContent::BinaryOrText { bytes } => {
                        files.write_copied_bytes_atomically_new(&target_absolute, bytes)?;
                        FileStatSignature::from_path(&target_absolute)
                    }
                };
                Ok(PersistedStage::committed(PersistedSyncWrite {
                    content,
                    existed_before: false,
                    revision,
                    stat,
                    target_relative,
                })
                .with_resulting_revision(Some(revision_string)))
            },
            |_files, index, rulesets, persisted| {
                apply_sync_stage4_index_update(index, rulesets, persisted)
            },
            emit_sync_stage5_events,
        )?;
        Ok(output.outcome)
    }

    /// Shared implementation for [`Self::apply_sync_write`] and [`Self::apply_sync_conflict_resolution_write`].
    fn apply_sync_write_inner(
        &mut self,
        relative_path: &str,
        bytes: &[u8],
        expected_revision: Option<&Revision>,
        enforce_ruleset: bool,
    ) -> Result<SyncWriteOutcome, CoreError> {
        let check = RevisionCheck::ExactOrMustNotExist(expected_revision.cloned());
        let payload_bytes = bytes.to_vec();
        let max_capture_bytes = usize::try_from(self.history_policy().max_total_bytes)
            .unwrap_or(MAX_HISTORY_SNAPSHOT_BYTES)
            .min(MAX_HISTORY_SNAPSHOT_BYTES);
        let history_policy = self.history_policy().clone();

        let output = self.run_five_stage_pipeline(
            MutationKind::SyncWrite,
            &check,
            |files, index, rulesets| {
                let validated_vault_path = RelativeVaultPath::parse(relative_path)?;
                let target_relative = validated_vault_path.as_str().to_owned();
                let is_nom = has_nom_extension(&target_relative);
                let capture_enabled =
                    history_policy.enabled && !history_policy.is_path_excluded(&target_relative);

                let inspected = inspect_existing_sync_target(
                    files,
                    index,
                    &validated_vault_path,
                    is_nom,
                    capture_enabled,
                    max_capture_bytes,
                )?;
                let content = prepare_sync_content(
                    index,
                    rulesets,
                    &target_relative,
                    is_nom,
                    payload_bytes,
                    enforce_ruleset,
                )?;
                let dirty_scope = if is_nom {
                    DirtyLedgerScope::SinglePath(target_relative.clone())
                } else {
                    DirtyLedgerScope::None
                };

                Ok(PreparedStage::new(
                    target_relative.clone(),
                    inspected.observed_revision,
                    PreparedSyncWrite {
                        content,
                        existing_absolute: inspected.existing_absolute,
                        previous_revision: inspected.previous_revision,
                        target_relative,
                    },
                )
                .with_dirty_scope(dirty_scope)
                .with_history_capture(inspected.history_capture))
            },
            |files, prepared| {
                let PreparedSyncWrite {
                    content,
                    existing_absolute,
                    previous_revision,
                    target_relative,
                } = prepared;
                let written_bytes = match &content {
                    SyncWriteContent::BinaryOrText { bytes } => bytes.as_slice(),
                    SyncWriteContent::NomValid { raw_source, .. } => raw_source.as_bytes(),
                };
                let revision = Revision::from_bytes(written_bytes);
                let revision_string = revision.as_str().to_owned();
                let (existed_before, stat) = match (existing_absolute, expected_revision) {
                    (Some(absolute_path), Some(expected)) => {
                        let stat = match &content {
                            SyncWriteContent::NomValid { raw_source, .. } => files
                                .write_nom_atomically_checked(
                                    &absolute_path,
                                    &target_relative,
                                    raw_source,
                                    expected,
                                )?,
                            SyncWriteContent::BinaryOrText { bytes } => files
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
                            SyncWriteContent::NomValid { raw_source, .. } => {
                                files.write_nom_atomically_new(&target_absolute, raw_source)?
                            }
                            SyncWriteContent::BinaryOrText { bytes } => {
                                files.write_copied_bytes_atomically_new(&target_absolute, bytes)?;
                                FileStatSignature::from_path(&target_absolute)
                            }
                        };
                        (false, stat)
                    }
                };
                Ok(PersistedStage::committed(PersistedSyncWrite {
                    content,
                    existed_before,
                    revision,
                    stat,
                    target_relative,
                })
                .with_resulting_revision(Some(revision_string)))
            },
            |_files, index, rulesets, persisted| {
                apply_sync_stage4_index_update(index, rulesets, persisted)
            },
            emit_sync_stage5_events,
        )?;
        Ok(output.outcome)
    }
}

/// Applies Stage 4 `SQLite` indexing for a committed sync or conflict-resolution write.
fn apply_sync_stage4_index_update(
    index: &mut IndexService,
    rulesets: &CompiledRegistry,
    persisted: PersistedSyncWrite,
) -> Stage4Outcome<SyncWriteEventOutput> {
    let PersistedSyncWrite {
        content,
        existed_before,
        revision,
        stat,
        target_relative,
    } = persisted;
    match content {
        SyncWriteContent::NomValid {
            file,
            previous_id_at_path,
            relative_nom,
            ..
        } => {
            let entity_id = file.entity.id.clone();
            let meta = SyncEntityEventMeta {
                block_count: file.entity.blocks.len(),
                entity_directive: file.entity.directive.clone(),
                entity_id: entity_id.clone(),
                modified: file.entity.modified.to_string(),
                title: relative_nom.title().to_owned(),
            };
            let write_result = (|| -> Result<(), CoreError> {
                if let Some(previous_id) = previous_id_at_path {
                    if previous_id != entity_id {
                        index.delete_entity(&previous_id)?;
                    }
                }
                index.upsert_entity(&relative_nom, &file, rulesets, stat, revision.as_str())
            })();
            let event_output = SyncWriteEventOutput {
                entity_event: Some(meta),
                outcome: SyncWriteOutcome {
                    entity_id: Some(entity_id),
                    existed_before,
                    index_status: index.health_status(),
                    relative_path: target_relative,
                    revision,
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
        SyncWriteContent::BinaryOrText { .. } => Stage4Outcome::Synced(SyncWriteEventOutput {
            entity_event: None,
            outcome: SyncWriteOutcome {
                entity_id: None,
                existed_before,
                index_status: index.health_status(),
                relative_path: target_relative,
                revision,
            },
        }),
    }
}

/// Emits Stage 5 diagnostic logs and domain events for a committed sync write.
fn emit_sync_stage5_events(
    sink: &mut crate::services::telemetry::EventLogSink<'_>,
    event_output: &SyncWriteEventOutput,
) {
    let outcome = &event_output.outcome;
    sink.record_log_lazy(
        LogLevel::Info,
        &LogSource::CoreSubsystem(LogSubsystem::Sync),
        "sync.write",
        None,
        |fields| {
            fields.insert("path".to_owned(), outcome.relative_path.clone());
            fields.insert(
                "existed_before".to_owned(),
                outcome.existed_before.to_string(),
            );
            if let Some(ref entity_id) = outcome.entity_id {
                fields.insert("entity_id".to_owned(), entity_id.clone());
            }
        },
    );
    if let Some(meta) = &event_output.entity_event {
        if outcome.existed_before {
            sink.emit(CoreEvent::EntityUpdated {
                block_count: Some(meta.block_count),
                entity_directive: meta.entity_directive.clone(),
                entity_id: meta.entity_id.clone(),
                modified: Some(meta.modified.clone()),
                relative_path: outcome.relative_path.clone(),
                revision: Some(outcome.revision.as_str().to_owned()),
                title: meta.title.clone(),
            });
        } else {
            sink.emit(CoreEvent::EntityCreated {
                block_count: Some(meta.block_count),
                entity_directive: meta.entity_directive.clone(),
                entity_id: meta.entity_id.clone(),
                modified: Some(meta.modified.clone()),
                relative_path: outcome.relative_path.clone(),
                revision: Some(outcome.revision.as_str().to_owned()),
                title: meta.title.clone(),
            });
        }
    } else {
        let change_kind = if outcome.existed_before {
            VaultFileChangeKind::Modified
        } else {
            VaultFileChangeKind::Created
        };
        sink.emit(CoreEvent::VaultFileChanged {
            change_kind,
            relative_path: outcome.relative_path.clone(),
            revision: Some(outcome.revision.as_str().to_owned()),
        });
    }
}

/// Inspects the live on-disk state of a sync write target and stages a `HistoryOrigin::Sync` capture.
fn inspect_existing_sync_target(
    files: &FileStore,
    index: &IndexService,
    validated_vault_path: &RelativeVaultPath,
    is_nom: bool,
    capture_enabled: bool,
    max_capture_bytes: usize,
) -> Result<InspectedSyncTarget, CoreError> {
    let target_relative = validated_vault_path.as_str();
    match files.resolve_contained_file(validated_vault_path) {
        Ok(absolute_path) => {
            let current_entity_id = if is_nom {
                match index.find_entity_id_by_path(target_relative) {
                    Ok(id) => id,
                    Err(CoreError::IndexDegraded) => None,
                    Err(error) => return Err(error),
                }
            } else {
                None
            };

            if capture_enabled {
                let bound = if is_nom {
                    MAX_FILE_BYTES.min(max_capture_bytes)
                } else {
                    max_capture_bytes
                };
                if let Ok(existing_bytes) = FileStore::read_bounded_bytes(&absolute_path, bound) {
                    let revision = Revision::from_bytes(&existing_bytes);
                    let rev_string = revision.as_str().to_owned();
                    let capture = PreparedHistoryCapture {
                        bytes: existing_bytes,
                        change_group_id: None,
                        entity_id: current_entity_id,
                        operation: "sync_write".to_owned(),
                        path: target_relative.to_owned(),
                        previous_revision: rev_string.clone(),
                    };
                    return Ok(InspectedSyncTarget {
                        existing_absolute: Some(absolute_path),
                        history_capture: Some(capture),
                        observed_revision: ObservedRevision::present(revision),
                        previous_revision: Some(rev_string),
                    });
                }
            }

            let Some(revision) = FileStore::hash_regular_file_at(&absolute_path)? else {
                return Ok(InspectedSyncTarget {
                    existing_absolute: None,
                    history_capture: None,
                    observed_revision: ObservedRevision::absent(),
                    previous_revision: None,
                });
            };
            let rev_string = revision.as_str().to_owned();
            Ok(InspectedSyncTarget {
                existing_absolute: Some(absolute_path),
                history_capture: None,
                observed_revision: ObservedRevision::present(revision),
                previous_revision: Some(rev_string),
            })
        }
        Err(CoreError::FileNotFound) => {
            let _ = files.verify_create_target_parent_and_exists(target_relative)?;
            Ok(InspectedSyncTarget {
                existing_absolute: None,
                history_capture: None,
                observed_revision: ObservedRevision::absent(),
                previous_revision: None,
            })
        }
        Err(error) => Err(error),
    }
}

/// Validates sync payload bytes enforcing Layer 1 `NOM Base 1.0.0` + unique entity ID for `.nom`
/// files, and optionally strict Layer 2 `STRAT-RULESET 0.5.0` validation for manual conflict merges.
fn prepare_sync_content(
    index: &IndexService,
    rulesets: &CompiledRegistry,
    target_relative: &str,
    is_nom: bool,
    payload_bytes: Vec<u8>,
    enforce_ruleset: bool,
) -> Result<SyncWriteContent, CoreError> {
    if !is_nom {
        if payload_bytes.len() > MAX_VAULT_BINARY_BYTES {
            return Err(CoreError::Io(IoError::new(
                ErrorKind::InvalidInput,
                "Synchronized binary payload exceeds maximum vault binary size.",
            )));
        }
        return Ok(SyncWriteContent::BinaryOrText {
            bytes: payload_bytes,
        });
    }

    let relative_nom = RelativeNomPath::parse(target_relative)?;
    if payload_bytes.len() > MAX_FILE_BYTES {
        return Err(CoreError::NomFileTooLarge {
            length: payload_bytes.len(),
            max_length: MAX_FILE_BYTES,
        });
    }
    let raw_source = String::from_utf8(payload_bytes).map_err(|_| {
        CoreError::Io(IoError::new(
            ErrorKind::InvalidData,
            "Synchronized .nom payload is not valid UTF-8.",
        ))
    })?;
    let file = parse_nom_base_str(&raw_source)?;
    if enforce_ruleset {
        let _ = enforce_structured_ruleset_validation(&file, rulesets)?;
    }

    match index.find_relative_path(&file.entity.id) {
        Ok(Some(existing_path)) if existing_path != relative_nom => {
            return Err(CoreError::DuplicateEntityId);
        }
        Ok(_) | Err(CoreError::IndexDegraded) => {}
        Err(error) => return Err(error),
    }

    let previous_id_at_path = match index.find_entity_id_by_path(relative_nom.as_str()) {
        Ok(id) => id,
        Err(CoreError::IndexDegraded) => None,
        Err(error) => return Err(error),
    };

    Ok(SyncWriteContent::NomValid {
        file: Box::new(file),
        previous_id_at_path,
        raw_source,
        relative_nom,
    })
}
