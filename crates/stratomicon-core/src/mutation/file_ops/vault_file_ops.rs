// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Structural vault file lifecycle operations (copy, binary creation, delete, and move) executed
//! through [`MutationCoordinator`].

use std::fs::File;
use std::path::{Path, PathBuf};

use stratomicon_library::nom_base::{parse_nom_base_str, serialize_nom_base_with_indent, FileNode};
use stratomicon_library::{
    is_taggable_media_path, is_xmp_sidecar_path, mime_type_for_path, resolve_paired_media_for_xmp,
};
use stratomicon_plugin::has_nom_extension;
use stratomicon_ruleset::{validate, CompiledRegistry};

use crate::error::CoreError;
use crate::events::{CoreEvent, VaultFileChangeKind};
use crate::fs_util::FileStatSignature;
use crate::history::MAX_HISTORY_SNAPSHOT_BYTES;
use crate::index_health::{DirtyLedgerScope, IndexHealthStatus};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::nom::{EntityDetail, IndexStats};
use crate::revision::Revision;
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
use crate::storage::file_tags::{
    copy_companion_sidecars_if_present, delete_companion_sidecars_if_present,
    inspect_vault_image_tags_on_disk, is_paired_xmp_sidecar_on_disk,
    move_companion_sidecars_if_present, persist_vault_image_tags, ImageTagStorageMode,
    PreparedVaultFileTags, VaultFileTagDetail,
};
use crate::storage::files::{
    extract_file_name, FileStore, MovedVaultFile, VaultFileEntry, MAX_VAULT_BINARY_BYTES,
};
use crate::storage::index::IndexService;

use super::super::coordinator::MutationCoordinator;
use super::super::helpers::{
    assemble_entity_detail_with_validation, canonicalize_target_vault_parent,
    has_distinct_live_duplicate_nom, log_sidecar_io_failure, resolve_live_nom_identity_path,
    SidecarIoFailure,
};
use super::super::types::{
    IndexHealthObserver, MutationKind, ObservedRevision, PersistedStage, PreparedHistoryCapture,
    PreparedStage, RevisionCheck, RevisionGuard, Stage4Outcome, WithIndexStatus,
};
use super::CopiedEntityMeta;

/// Completed Stage 4 output for copying a vault file.
struct CopiedFileOutput {
    copied_sidecars: Vec<(String, String)>,
    copy_kind: &'static str,
    created_entity: Option<CopiedEntityMeta>,
    entry: VaultFileEntry,
    revision: String,
    sidecar_failure: Option<SidecarIoFailure>,
    source_path: String,
}

impl WithIndexStatus for CopiedFileOutput {
    fn set_index_status(&mut self, _status: IndexHealthStatus) {}
}

/// Completed Stage 4 output for creating a new non-`.nom` binary vault file.
struct CreatedBinaryOutput {
    entry: VaultFileEntry,
    revision: String,
}

impl WithIndexStatus for CreatedBinaryOutput {
    fn set_index_status(&mut self, _status: IndexHealthStatus) {}
}

/// Completed Stage 4 output for deleting a vault file while propagating optional sidecar warnings.
struct DeletedVaultFileOutput {
    deleted_sidecars: Vec<String>,
    sidecar_failure: Option<SidecarIoFailure>,
    stats: IndexStats,
}

impl WithIndexStatus for DeletedVaultFileOutput {
    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.stats.index_status = status;
    }
}

/// Completed Stage 4 output for moving a vault file while propagating optional sidecar warnings.
struct MovedFileOutput {
    moved: MovedVaultFile,
    moved_sidecars: Vec<(String, String)>,
    sidecar_failure: Option<SidecarIoFailure>,
}

impl WithIndexStatus for MovedFileOutput {
    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.moved.index_status = status;
    }
}

/// Persisted Stage 3 payload for copying a vault file.
enum PersistedCopyFile {
    Binary {
        copied_sidecars: Vec<(String, String)>,
        entry: VaultFileEntry,
        revision: String,
        sidecar_failure: Option<SidecarIoFailure>,
        source_path: String,
    },
    NomRaw {
        copied_sidecars: Vec<(String, String)>,
        entry: VaultFileEntry,
        revision: String,
        sidecar_failure: Option<SidecarIoFailure>,
        source_path: String,
    },
    NomValid {
        copied_sidecars: Vec<(String, String)>,
        directive: String,
        entity_id: String,
        entry: VaultFileEntry,
        parsed: Box<FileNode>,
        revision: String,
        sidecar_failure: Option<SidecarIoFailure>,
        source_path: String,
        stat: FileStatSignature,
        target_nom: RelativeNomPath,
    },
}

/// Persisted Stage 3 payload for deleting a vault file along with companion `.xmp` results.
struct PersistedFileDelete {
    deleted_sidecars: Vec<String>,
    sidecar_failure: Option<SidecarIoFailure>,
}

/// Persisted Stage 3 payload for moving an unindexed `.nom` or non-`.nom` vault file.
struct PersistedFileMove {
    moved: MovedVaultFile,
    moved_sidecars: Vec<(String, String)>,
    sidecar_failure: Option<SidecarIoFailure>,
    stat: Option<FileStatSignature>,
    target_absolute: Option<PathBuf>,
}

/// Validated Stage 1 payload for copying a `.nom` or non-`.nom` vault file.
enum PreparedCopyFile {
    Binary {
        bytes: Vec<u8>,
        source: RelativeVaultPath,
        target: RelativeVaultPath,
    },
    NomRaw {
        raw_source: String,
        source: RelativeVaultPath,
        target: RelativeVaultPath,
    },
    NomValid {
        directive: String,
        entity_id: String,
        formatted: String,
        parsed: Box<FileNode>,
        source: RelativeVaultPath,
        target: RelativeVaultPath,
        target_nom: RelativeNomPath,
    },
}

/// Validated Stage 1 plan for moving an unindexed `.nom` or non-`.nom` vault file.
enum PreparedFileMove {
    MissingOnDisk,
    Move {
        is_nom: bool,
        source: RelativeVaultPath,
        source_absolute: PathBuf,
        target: RelativeVaultPath,
    },
    NoOp {
        is_nom: bool,
        size_bytes: u64,
        source: RelativeVaultPath,
        target: RelativeVaultPath,
    },
}

impl<R: RevisionGuard, H: IndexHealthObserver> MutationCoordinator<'_, R, H> {
    /// Copies a `.nom` or non-`.nom` vault file through the five-stage pipeline without overwriting
    /// existing targets, assigning a fresh Base62 entity ID to Layer-1-valid `.nom` copies.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when paths are invalid/cross-kind, source is missing, target exists, or I/O fails.
    pub(crate) fn copy_vault_file(
        &mut self,
        source_relative_path: &str,
        target_relative_path: &str,
        indent_width: usize,
    ) -> Result<VaultFileEntry, CoreError> {
        let check = RevisionCheck::MustNotExist;
        let now_utc = self.now_utc();
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, index, _rulesets| {
                let source = RelativeVaultPath::parse(source_relative_path)?;
                let parsed_target = RelativeVaultPath::parse(target_relative_path)?;
                let target = canonicalize_target_vault_parent(files, &parsed_target)?;
                let source_is_nom = has_nom_extension(source.as_str());
                let target_is_nom = has_nom_extension(target.as_str());
                if source_is_nom != target_is_nom {
                    return Err(if source_is_nom {
                        CoreError::InvalidRelativeNomPath
                    } else {
                        CoreError::InvalidRelativeVaultPath
                    });
                }
                if source == target {
                    return Err(CoreError::TargetPathExists);
                }

                if source_is_nom {
                    let _source_nom = RelativeNomPath::parse(source.as_str())?;
                    let target_nom = RelativeNomPath::parse(target.as_str())?;
                    let source_absolute = files.resolve_contained_file(&source)?;
                    let target_exists =
                        files.verify_create_target_parent_and_exists(target.as_str())?;
                    let observed = if target_exists {
                        ObservedRevision::UncheckedExisting
                    } else {
                        ObservedRevision::absent()
                    };
                    let raw_source = FileStore::read_bounded_nom_at(&source_absolute)?;
                    let target_path = target.as_str().to_owned();

                    if let Ok(mut parsed) = parse_nom_base_str(&raw_source) {
                        let entity_id = index.allocate_unique_entity_id()?;
                        parsed.entity.id.clone_from(&entity_id);
                        parsed.entity.modified = now_utc;
                        let directive = parsed.entity.directive.clone();
                        let formatted = serialize_nom_base_with_indent(&parsed, indent_width)?;
                        return Ok(PreparedStage::new(
                            target_path.clone(),
                            observed,
                            PreparedCopyFile::NomValid {
                                directive,
                                entity_id,
                                formatted,
                                parsed: Box::new(parsed),
                                source,
                                target,
                                target_nom,
                            },
                        )
                        .with_dirty_scope(DirtyLedgerScope::SinglePath(target_path)));
                    }

                    return Ok(PreparedStage::new(
                        target_path,
                        observed,
                        PreparedCopyFile::NomRaw {
                            raw_source,
                            source,
                            target,
                        },
                    ));
                }

                let source_absolute = files.resolve_contained_file(&source)?;
                let target_exists =
                    files.verify_create_target_parent_and_exists(target.as_str())?;
                let observed = if target_exists {
                    ObservedRevision::UncheckedExisting
                } else {
                    ObservedRevision::absent()
                };
                let bytes =
                    FileStore::read_bounded_binary_bytes(&source_absolute, MAX_VAULT_BINARY_BYTES)?;
                let target_path = target.as_str().to_owned();
                let dirty_scope =
                    if is_taggable_media_path(&target_path) || is_xmp_sidecar_path(&target_path) {
                        DirtyLedgerScope::SinglePath(target_path.clone())
                    } else {
                        DirtyLedgerScope::None
                    };
                Ok(PreparedStage::new(
                    target_path,
                    observed,
                    PreparedCopyFile::Binary {
                        bytes,
                        source,
                        target,
                    },
                )
                .with_dirty_scope(dirty_scope))
            },
            |files, prepared| match prepared {
                PreparedCopyFile::NomValid {
                    directive,
                    entity_id,
                    formatted,
                    parsed,
                    source,
                    target,
                    target_nom,
                } => {
                    let target_absolute = files.prepare_create_target_for_write(target.as_str())?;
                    let stat = files.write_nom_atomically_new(&target_absolute, &formatted)?;
                    let sidecar_outcome =
                        copy_companion_sidecars_if_present(files, source.as_str(), target.as_str());
                    let sidecar_failure = sidecar_outcome
                        .failure
                        .as_ref()
                        .map(|error| SidecarIoFailure::from_error("copy", target.as_str(), error));
                    let revision = Revision::from_bytes(formatted.as_bytes()).into_string();
                    let entry = FileStore::build_file_entry(
                        &target_absolute,
                        target_nom.as_str(),
                        Some(entity_id.clone()),
                        Some(directive.clone()),
                    )
                    .unwrap_or_else(|_| {
                        build_fallback_vault_file_entry(
                            target_nom.as_str(),
                            Some(entity_id.clone()),
                            Some(directive.clone()),
                            u64::try_from(stat.size_bytes).unwrap_or_else(|_| {
                                u64::try_from(formatted.len()).unwrap_or(u64::MAX)
                            }),
                            (stat.mtime_ns > 0).then_some(stat.mtime_ns / 1_000_000),
                        )
                    });
                    Ok(PersistedStage::committed(PersistedCopyFile::NomValid {
                        copied_sidecars: sidecar_outcome.copied,
                        directive,
                        entity_id,
                        entry,
                        parsed,
                        revision,
                        sidecar_failure,
                        source_path: source.as_str().to_owned(),
                        stat,
                        target_nom,
                    }))
                }
                PreparedCopyFile::NomRaw {
                    raw_source,
                    source,
                    target,
                } => {
                    let target_absolute = files.prepare_create_target_for_write(target.as_str())?;
                    let stat = files.write_nom_atomically_new(&target_absolute, &raw_source)?;
                    let sidecar_outcome =
                        copy_companion_sidecars_if_present(files, source.as_str(), target.as_str());
                    let sidecar_failure = sidecar_outcome
                        .failure
                        .as_ref()
                        .map(|error| SidecarIoFailure::from_error("copy", target.as_str(), error));
                    let revision = Revision::from_bytes(raw_source.as_bytes()).into_string();
                    let entry =
                        FileStore::build_file_entry(&target_absolute, target.as_str(), None, None)
                            .unwrap_or_else(|_| {
                                build_fallback_vault_file_entry(
                                    target.as_str(),
                                    None,
                                    None,
                                    u64::try_from(stat.size_bytes).unwrap_or_else(|_| {
                                        u64::try_from(raw_source.len()).unwrap_or(u64::MAX)
                                    }),
                                    (stat.mtime_ns > 0).then_some(stat.mtime_ns / 1_000_000),
                                )
                            });
                    Ok(PersistedStage::committed(PersistedCopyFile::NomRaw {
                        copied_sidecars: sidecar_outcome.copied,
                        entry,
                        revision,
                        sidecar_failure,
                        source_path: source.as_str().to_owned(),
                    }))
                }
                PreparedCopyFile::Binary {
                    bytes,
                    source,
                    target,
                } => {
                    let target_absolute = files.prepare_create_target_for_write(target.as_str())?;
                    files.write_copied_bytes_atomically_new(&target_absolute, &bytes)?;
                    let sidecar_outcome =
                        copy_companion_sidecars_if_present(files, source.as_str(), target.as_str());
                    let sidecar_failure = sidecar_outcome
                        .failure
                        .as_ref()
                        .map(|error| SidecarIoFailure::from_error("copy", target.as_str(), error));
                    let revision = Revision::from_bytes(&bytes).into_string();
                    let mut entry =
                        FileStore::build_file_entry(&target_absolute, target.as_str(), None, None)
                            .unwrap_or_else(|_| {
                                build_fallback_vault_file_entry(
                                    target.as_str(),
                                    None,
                                    None,
                                    u64::try_from(bytes.len()).unwrap_or(u64::MAX),
                                    None,
                                )
                            });
                    entry.is_sidecar = is_paired_xmp_sidecar_on_disk(files, &entry.relative_path);
                    Ok(PersistedStage::committed(PersistedCopyFile::Binary {
                        copied_sidecars: sidecar_outcome.copied,
                        entry,
                        revision,
                        sidecar_failure,
                        source_path: source.as_str().to_owned(),
                    }))
                }
            },
            |files, index, rulesets, persisted| match persisted {
                PersistedCopyFile::NomValid {
                    copied_sidecars,
                    directive,
                    entity_id,
                    entry,
                    parsed,
                    revision,
                    sidecar_failure,
                    source_path,
                    stat,
                    target_nom,
                } => {
                    let output = CopiedFileOutput {
                        copied_sidecars,
                        copy_kind: "nom",
                        created_entity: Some(CopiedEntityMeta {
                            block_count: parsed.entity.blocks.len(),
                            entity_directive: directive,
                            entity_id,
                            modified: parsed.entity.modified.to_string(),
                            title: target_nom.title().to_owned(),
                        }),
                        entry,
                        revision,
                        sidecar_failure,
                        source_path,
                    };
                    match index.upsert_entity(
                        &target_nom,
                        &parsed,
                        rulesets,
                        stat,
                        &output.revision,
                    ) {
                        Ok(()) => Stage4Outcome::Synced(output),
                        Err(error) => Stage4Outcome::CommittedWithIndexError { error, output },
                    }
                }
                PersistedCopyFile::NomRaw {
                    copied_sidecars,
                    entry,
                    revision,
                    sidecar_failure,
                    source_path,
                } => Stage4Outcome::Synced(CopiedFileOutput {
                    copied_sidecars,
                    copy_kind: "nom_raw",
                    created_entity: None,
                    entry,
                    revision,
                    sidecar_failure,
                    source_path,
                }),
                PersistedCopyFile::Binary {
                    copied_sidecars,
                    entry,
                    revision,
                    sidecar_failure,
                    source_path,
                } => {
                    let output = CopiedFileOutput {
                        copied_sidecars,
                        copy_kind: "binary",
                        created_entity: None,
                        entry,
                        revision,
                        sidecar_failure,
                        source_path,
                    };
                    if !index.is_degraded() {
                        if is_taggable_media_path(&output.entry.relative_path) {
                            if let Ok(prepared) =
                                inspect_vault_image_tags_on_disk(files, &output.entry.relative_path)
                            {
                                if let Err(error) = index.upsert_vault_file_tags(&prepared) {
                                    return Stage4Outcome::CommittedWithIndexError {
                                        error,
                                        output,
                                    };
                                }
                            }
                        } else if is_xmp_sidecar_path(&output.entry.relative_path) {
                            if let Err(error) = reindex_images_for_sidecar_change(
                                files,
                                index,
                                &output.entry.relative_path,
                            ) {
                                return Stage4Outcome::CommittedWithIndexError { error, output };
                            }
                        }
                    }
                    Stage4Outcome::Synced(output)
                }
            },
            |sink, output| {
                if let Some(failure) = &output.sidecar_failure {
                    log_sidecar_io_failure(sink, failure);
                }
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "vault_file.copy",
                    None,
                    |fields| {
                        fields.insert("source_path".to_owned(), output.source_path.clone());
                        fields.insert("target_path".to_owned(), output.entry.relative_path.clone());
                        fields.insert("kind".to_owned(), output.copy_kind.to_owned());
                        if let Some(created_entity) = &output.created_entity {
                            fields.insert("entity_id".to_owned(), created_entity.entity_id.clone());
                        }
                    },
                );
                if let Some(created_entity) = &output.created_entity {
                    sink.emit(CoreEvent::EntityCreated {
                        block_count: Some(created_entity.block_count),
                        entity_directive: created_entity.entity_directive.clone(),
                        entity_id: created_entity.entity_id.clone(),
                        modified: Some(created_entity.modified.clone()),
                        relative_path: output.entry.relative_path.clone(),
                        revision: Some(output.revision.clone()),
                        title: created_entity.title.clone(),
                    });
                } else {
                    sink.emit(CoreEvent::VaultFileChanged {
                        change_kind: VaultFileChangeKind::Created,
                        relative_path: output.entry.relative_path.clone(),
                        revision: Some(output.revision.clone()),
                    });
                }
                for (sidecar_path, sidecar_revision) in &output.copied_sidecars {
                    sink.emit(CoreEvent::VaultFileChanged {
                        change_kind: VaultFileChangeKind::Created,
                        relative_path: sidecar_path.clone(),
                        revision: Some(sidecar_revision.clone()),
                    });
                }
            },
        )?;
        Ok(output.entry)
    }

    /// Creates a brand-new non-`.nom` binary vault file atomically through the five-stage
    /// pipeline without overwriting existing targets.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when targeting `.nom`, exceeding [`MAX_VAULT_BINARY_BYTES`],
    /// colliding with an existing file, or failing on I/O.
    pub(crate) fn create_binary_vault_file(
        &mut self,
        relative_path: &str,
        bytes: &[u8],
    ) -> Result<VaultFileEntry, CoreError> {
        let check = RevisionCheck::MustNotExist;
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, _index, _rulesets| {
                let parsed = RelativeVaultPath::parse(relative_path)?;
                if has_nom_extension(parsed.as_str()) {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
                let validated = canonicalize_target_vault_parent(files, &parsed)?;
                if bytes.len() > MAX_VAULT_BINARY_BYTES {
                    return Err(CoreError::BinaryFileTooLarge {
                        length: bytes.len(),
                        max_length: MAX_VAULT_BINARY_BYTES,
                    });
                }
                let target_exists =
                    files.verify_create_target_parent_and_exists(validated.as_str())?;
                let observed = if target_exists {
                    ObservedRevision::UncheckedExisting
                } else {
                    ObservedRevision::absent()
                };
                let target_path = validated.as_str().to_owned();
                let dirty_scope =
                    if is_taggable_media_path(&target_path) || is_xmp_sidecar_path(&target_path) {
                        DirtyLedgerScope::SinglePath(target_path.clone())
                    } else {
                        DirtyLedgerScope::None
                    };
                Ok(PreparedStage::new(target_path, observed, validated)
                    .with_dirty_scope(dirty_scope))
            },
            |files, validated| {
                let target_absolute = files.prepare_create_target_for_write(validated.as_str())?;
                files.write_copied_bytes_atomically_new(&target_absolute, bytes)?;
                let revision = Revision::from_bytes(bytes).into_string();
                let mut entry =
                    FileStore::build_file_entry(&target_absolute, validated.as_str(), None, None)
                        .unwrap_or_else(|_| {
                            build_fallback_vault_file_entry(
                                validated.as_str(),
                                None,
                                None,
                                u64::try_from(bytes.len()).unwrap_or(u64::MAX),
                                None,
                            )
                        });
                entry.is_sidecar = is_paired_xmp_sidecar_on_disk(files, &entry.relative_path);
                Ok(PersistedStage::committed(CreatedBinaryOutput {
                    entry,
                    revision: revision.clone(),
                })
                .with_resulting_revision(Some(revision)))
            },
            |files, index, _rulesets, persisted| {
                if !index.is_degraded() {
                    if is_taggable_media_path(&persisted.entry.relative_path) {
                        if let Ok(prepared) =
                            inspect_vault_image_tags_on_disk(files, &persisted.entry.relative_path)
                        {
                            if let Err(error) = index.upsert_vault_file_tags(&prepared) {
                                return Stage4Outcome::CommittedWithIndexError {
                                    error,
                                    output: persisted,
                                };
                            }
                        }
                    } else if is_xmp_sidecar_path(&persisted.entry.relative_path) {
                        if let Err(error) = reindex_images_for_sidecar_change(
                            files,
                            index,
                            &persisted.entry.relative_path,
                        ) {
                            return Stage4Outcome::CommittedWithIndexError {
                                error,
                                output: persisted,
                            };
                        }
                    }
                }
                Stage4Outcome::Synced(persisted)
            },
            |sink, created| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "vault_file.create_binary",
                    None,
                    |fields| {
                        fields.insert("path".to_owned(), created.entry.relative_path.clone());
                        fields.insert("bytes".to_owned(), created.entry.size_bytes.to_string());
                    },
                );
                sink.emit(CoreEvent::VaultFileChanged {
                    change_kind: VaultFileChangeKind::Created,
                    relative_path: created.entry.relative_path.clone(),
                    revision: Some(created.revision.clone()),
                });
            },
        )?;
        Ok(output.entry)
    }

    /// Streams an already-opened desktop regular file directly into a staged temp file inside the
    /// vault in bounded `64 KiB` chunks under [`MutationCoordinator`], enforcing `max_bytes`,
    /// `MustNotExist`, path exclusions, atomic commit, `SQLite`/XMP tag sync, and event/log emission.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when targeting `.nom`, path is invalid or excluded, streamed bytes
    /// exceed `max_bytes`, destination exists, or I/O fails.
    pub(crate) fn import_regular_file_streamed(
        &mut self,
        relative_path: &str,
        source_file: &mut File,
        max_bytes: u64,
    ) -> Result<VaultFileEntry, CoreError> {
        let check = RevisionCheck::MustNotExist;
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, _index, _rulesets| {
                let parsed = RelativeVaultPath::parse(relative_path)?;
                if has_nom_extension(parsed.as_str()) {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
                let validated = canonicalize_target_vault_parent(files, &parsed)?;
                files.ensure_file_not_excluded(validated.as_str())?;
                let target_exists =
                    files.verify_create_target_parent_and_exists(validated.as_str())?;
                let observed = if target_exists {
                    ObservedRevision::UncheckedExisting
                } else {
                    ObservedRevision::absent()
                };
                let target_path = validated.as_str().to_owned();
                let dirty_scope =
                    if is_taggable_media_path(&target_path) || is_xmp_sidecar_path(&target_path) {
                        DirtyLedgerScope::SinglePath(target_path.clone())
                    } else {
                        DirtyLedgerScope::None
                    };
                Ok(PreparedStage::new(target_path, observed, validated)
                    .with_dirty_scope(dirty_scope))
            },
            |files, validated| {
                let target_absolute = files.prepare_create_target_for_write(validated.as_str())?;
                let (size_bytes, revision) = files.write_streamed_file_atomically_new(
                    &target_absolute,
                    source_file,
                    max_bytes,
                )?;
                let revision_str = revision.into_string();
                let mut entry =
                    FileStore::build_file_entry(&target_absolute, validated.as_str(), None, None)
                        .unwrap_or_else(|_| {
                            build_fallback_vault_file_entry(
                                validated.as_str(),
                                None,
                                None,
                                size_bytes,
                                None,
                            )
                        });
                entry.is_sidecar = is_paired_xmp_sidecar_on_disk(files, &entry.relative_path);
                Ok(PersistedStage::committed(CreatedBinaryOutput {
                    entry,
                    revision: revision_str.clone(),
                })
                .with_resulting_revision(Some(revision_str)))
            },
            |files, index, _rulesets, persisted| {
                if !index.is_degraded() {
                    if is_taggable_media_path(&persisted.entry.relative_path) {
                        if let Ok(prepared) =
                            inspect_vault_image_tags_on_disk(files, &persisted.entry.relative_path)
                        {
                            if let Err(error) = index.upsert_vault_file_tags(&prepared) {
                                return Stage4Outcome::CommittedWithIndexError {
                                    error,
                                    output: persisted,
                                };
                            }
                        }
                    } else if is_xmp_sidecar_path(&persisted.entry.relative_path) {
                        if let Err(error) = reindex_images_for_sidecar_change(
                            files,
                            index,
                            &persisted.entry.relative_path,
                        ) {
                            return Stage4Outcome::CommittedWithIndexError {
                                error,
                                output: persisted,
                            };
                        }
                    }
                }
                Stage4Outcome::Synced(persisted)
            },
            |sink, created| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "vault_file.create_binary",
                    None,
                    |fields| {
                        fields.insert("bytes".to_owned(), created.entry.size_bytes.to_string());
                        fields.insert("path".to_owned(), created.entry.relative_path.clone());
                        fields.insert("streamed".to_owned(), "true".to_owned());
                    },
                );
                sink.emit(CoreEvent::VaultFileChanged {
                    change_kind: VaultFileChangeKind::Created,
                    relative_path: created.entry.relative_path.clone(),
                    revision: Some(created.revision.clone()),
                });
            },
        )?;
        Ok(output.entry)
    }

    /// Deletes a `.nom` or non-`.nom` vault file through the five-stage pipeline.
    ///
    /// Indexed `.nom` files execute via [`Self::delete_entity`] so the `SQLite` index stays in sync.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is invalid, missing, fails revision check, symlinked, or deletion fails.
    pub(crate) fn delete_vault_file(
        &mut self,
        relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<IndexStats, CoreError> {
        let mut validated = RelativeVaultPath::parse(relative_path)?;
        let is_nom = has_nom_extension(validated.as_str());
        if is_nom {
            match self.index().find_entity_id_by_path(validated.as_str()) {
                Ok(Some(entity_id)) => return self.delete_entity(&entity_id, expected_revision),
                Ok(None) => {
                    if let Ok(canonical_absolute) = self.files().resolve_contained_file(&validated)
                    {
                        let (canonical_relative, indexed_id) = resolve_live_nom_identity_path(
                            self.files(),
                            self.index(),
                            &validated,
                            &canonical_absolute,
                        )?;
                        if let Some(entity_id) = indexed_id {
                            return self.delete_entity(&entity_id, expected_revision);
                        }
                        if canonical_relative != validated.as_str() {
                            validated = RelativeVaultPath::parse(&canonical_relative)?;
                        }
                    }
                }
                Err(CoreError::IndexDegraded) => {}
                Err(error) => return Err(error),
            }
        }
        let target_path = validated.as_str().to_owned();
        let history_policy = self.history_policy().clone();
        let max_capture_bytes = usize::try_from(history_policy.max_total_bytes)
            .unwrap_or(MAX_HISTORY_SNAPSHOT_BYTES)
            .min(MAX_HISTORY_SNAPSHOT_BYTES);
        let should_capture =
            history_policy.enabled && !history_policy.is_path_excluded(&target_path);
        let dirty_scope = if is_nom
            || is_taggable_media_path(&target_path)
            || is_xmp_sidecar_path(&target_path)
        {
            DirtyLedgerScope::SinglePath(target_path.clone())
        } else {
            DirtyLedgerScope::None
        };
        let check = RevisionCheck::OptionalExact(expected_revision.cloned());
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, _index, _rulesets| {
                let (observed, history_capture) = match files.resolve_contained_file(&validated) {
                    Ok(absolute) => {
                        if should_capture {
                            if let Ok(existing_bytes) =
                                FileStore::read_bounded_bytes(&absolute, max_capture_bytes)
                            {
                                let current_rev = Revision::from_bytes(&existing_bytes);
                                let rev_str = current_rev.as_str().to_owned();
                                let capture = PreparedHistoryCapture {
                                    bytes: existing_bytes,
                                    change_group_id: None,
                                    entity_id: None,
                                    operation: "delete_vault_file".to_owned(),
                                    path: target_path.clone(),
                                    previous_revision: rev_str,
                                };
                                (ObservedRevision::present(current_rev), Some(capture))
                            } else {
                                let observed = if expected_revision.is_some() {
                                    let maybe_revision = if is_nom {
                                        FileStore::hash_nom_file_at(&absolute)?
                                    } else {
                                        FileStore::hash_vault_file_at(&absolute)?
                                    };
                                    match maybe_revision {
                                        Some(revision) => ObservedRevision::present(revision),
                                        None => ObservedRevision::absent(),
                                    }
                                } else {
                                    ObservedRevision::UncheckedExisting
                                };
                                (observed, None)
                            }
                        } else if expected_revision.is_some() {
                            let maybe_revision = if is_nom {
                                FileStore::hash_nom_file_at(&absolute)?
                            } else {
                                FileStore::hash_vault_file_at(&absolute)?
                            };
                            match maybe_revision {
                                Some(revision) => (ObservedRevision::present(revision), None),
                                None => (ObservedRevision::absent(), None),
                            }
                        } else {
                            (ObservedRevision::UncheckedExisting, None)
                        }
                    }
                    Err(CoreError::FileNotFound) if expected_revision.is_some() => {
                        (ObservedRevision::absent(), None)
                    }
                    Err(error) => return Err(error),
                };
                Ok(
                    PreparedStage::new(target_path.clone(), observed, validated.clone())
                        .with_dirty_scope(dirty_scope.clone())
                        .with_history_capture(history_capture),
                )
            },
            |files, target| {
                files.delete_contained_file_checked(&target, expected_revision)?;
                let sidecar_outcome = delete_companion_sidecars_if_present(files, target.as_str());
                let sidecar_failure = sidecar_outcome
                    .failure
                    .as_ref()
                    .map(|error| SidecarIoFailure::from_error("delete", target.as_str(), error));
                Ok(PersistedStage::committed(PersistedFileDelete {
                    deleted_sidecars: sidecar_outcome.deleted,
                    sidecar_failure,
                }))
            },
            |files, index, _rulesets, persisted| {
                let PersistedFileDelete {
                    deleted_sidecars,
                    sidecar_failure,
                } = persisted;
                if !is_nom && !index.is_degraded() {
                    if is_taggable_media_path(&target_path) {
                        if let Err(error) = index.delete_vault_file_tags(&target_path) {
                            return Stage4Outcome::CommittedWithIndexError {
                                error,
                                output: DeletedVaultFileOutput {
                                    deleted_sidecars,
                                    sidecar_failure,
                                    stats: IndexStats::default(),
                                },
                            };
                        }
                    } else if is_xmp_sidecar_path(&target_path) {
                        if let Err(error) =
                            reindex_images_for_sidecar_change(files, index, &target_path)
                        {
                            return Stage4Outcome::CommittedWithIndexError {
                                error,
                                output: DeletedVaultFileOutput {
                                    deleted_sidecars,
                                    sidecar_failure,
                                    stats: IndexStats::default(),
                                },
                            };
                        }
                    }
                }
                if !is_nom && index.is_degraded() {
                    return Stage4Outcome::Synced(DeletedVaultFileOutput {
                        deleted_sidecars,
                        sidecar_failure,
                        stats: IndexStats {
                            index_status: index.health_status(),
                            ..IndexStats::default()
                        },
                    });
                }
                match index.get_stats() {
                    Ok(stats) => Stage4Outcome::Synced(DeletedVaultFileOutput {
                        deleted_sidecars,
                        sidecar_failure,
                        stats,
                    }),
                    Err(error) => Stage4Outcome::CommittedWithIndexError {
                        error,
                        output: DeletedVaultFileOutput {
                            deleted_sidecars,
                            sidecar_failure,
                            stats: IndexStats::default(),
                        },
                    },
                }
            },
            |sink, deleted| {
                if let Some(failure) = &deleted.sidecar_failure {
                    log_sidecar_io_failure(sink, failure);
                }
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "vault_file.delete",
                    None,
                    |fields| {
                        fields.insert("path".to_owned(), target_path.clone());
                    },
                );
                sink.emit(CoreEvent::VaultFileChanged {
                    change_kind: VaultFileChangeKind::Deleted,
                    relative_path: target_path.clone(),
                    revision: None,
                });
                for sidecar_path in &deleted.deleted_sidecars {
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

    /// Moves or renames any `.nom` or non-`.nom` vault file through the five-stage pipeline.
    ///
    /// Indexed `.nom` files execute via [`Self::move_entity`] to preserve entity IDs and update `SQLite`.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid/cross-kind path, missing source, revision conflict,
    /// collision, or I/O failure.
    pub(crate) fn move_vault_file(
        &mut self,
        source_relative_path: &str,
        target_relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<MovedVaultFile, CoreError> {
        let mut source = RelativeVaultPath::parse(source_relative_path)?;
        let target = RelativeVaultPath::parse(target_relative_path)?;
        let source_is_nom = has_nom_extension(source.as_str());
        let target_is_nom = has_nom_extension(target.as_str());

        if source_is_nom {
            if !target_is_nom {
                return Err(CoreError::InvalidRelativeNomPath);
            }
            let resolved_indexed = match self.index().find_entity_id_by_path(source.as_str()) {
                Ok(Some(entity_id)) => Some((source.as_str().to_owned(), entity_id)),
                Ok(None) => {
                    if let Ok(canonical_absolute) = self.files().resolve_contained_file(&source) {
                        let (canonical_relative, indexed_id) = resolve_live_nom_identity_path(
                            self.files(),
                            self.index(),
                            &source,
                            &canonical_absolute,
                        )?;
                        if let Some(entity_id) = indexed_id {
                            Some((canonical_relative, entity_id))
                        } else {
                            if canonical_relative != source.as_str() {
                                source = RelativeVaultPath::parse(&canonical_relative)?;
                            }
                            None
                        }
                    } else {
                        None
                    }
                }
                Err(CoreError::IndexDegraded) => None,
                Err(error) => return Err(error),
            };
            if let Some((effective_source, entity_id)) = resolved_indexed {
                let detail = self.move_entity(&entity_id, target.as_str(), expected_revision)?;
                let size_bytes = u64::try_from(detail.raw_nom.len()).unwrap_or(u64::MAX);
                let index_status = detail.index_status;
                return Ok(MovedVaultFile {
                    entity_id: Some(detail.file.entity.id.clone()),
                    file_name: extract_file_name(&detail.relative_path),
                    index_status,
                    is_nom: true,
                    new_relative_path: detail.relative_path.clone(),
                    old_relative_path: effective_source,
                    size_bytes,
                    entity: Some(Box::new(detail)),
                });
            }
        } else if target_is_nom {
            return Err(CoreError::InvalidRelativeVaultPath);
        }

        let is_nom = source_is_nom;
        let check = RevisionCheck::OptionalExact(expected_revision.cloned());
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, _index, _rulesets| {
                let effective_target = canonicalize_target_vault_parent(files, &target)?;
                let source_absolute = match files.resolve_contained_file(&source) {
                    Ok(path) => path,
                    Err(CoreError::FileNotFound) if expected_revision.is_some() => {
                        return Ok(PreparedStage::new(
                            source.as_str().to_owned(),
                            ObservedRevision::absent(),
                            PreparedFileMove::MissingOnDisk,
                        ));
                    }
                    Err(error) => return Err(error),
                };
                let effective_source = match files.canonical_relative_path(&source_absolute) {
                    Some(canonical) if canonical != source.as_str() => {
                        let parsed = RelativeVaultPath::parse(&canonical)?;
                        canonicalize_target_vault_parent(files, &parsed)?
                    }
                    _ => canonicalize_target_vault_parent(files, &source)?,
                };
                let observed = if expected_revision.is_some() {
                    let maybe_revision = if is_nom {
                        FileStore::hash_nom_file_at(&source_absolute)?
                    } else {
                        FileStore::hash_vault_file_at(&source_absolute)?
                    };
                    match maybe_revision {
                        Some(revision) => ObservedRevision::present(revision),
                        None => {
                            return Ok(PreparedStage::new(
                                effective_source.as_str().to_owned(),
                                ObservedRevision::absent(),
                                PreparedFileMove::MissingOnDisk,
                            ));
                        }
                    }
                } else {
                    ObservedRevision::UncheckedExisting
                };
                let target_path = effective_source.as_str().to_owned();
                if effective_source == effective_target {
                    let size_bytes = FileStore::file_size_bytes_at(&source_absolute)?;
                    return Ok(PreparedStage::new(
                        target_path,
                        observed,
                        PreparedFileMove::NoOp {
                            is_nom,
                            size_bytes,
                            source: effective_source,
                            target: effective_target,
                        },
                    ));
                }
                files.verify_move_target_preconditions(
                    &source_absolute,
                    effective_source.as_str(),
                    effective_target.as_str(),
                )?;
                let dirty_scope = if is_nom
                    || is_taggable_media_path(effective_source.as_str())
                    || is_taggable_media_path(effective_target.as_str())
                    || is_xmp_sidecar_path(effective_source.as_str())
                    || is_xmp_sidecar_path(effective_target.as_str())
                {
                    DirtyLedgerScope::PairPaths(
                        effective_source.as_str().to_owned(),
                        effective_target.as_str().to_owned(),
                    )
                } else {
                    DirtyLedgerScope::None
                };
                Ok(PreparedStage::new(
                    target_path,
                    observed,
                    PreparedFileMove::Move {
                        is_nom,
                        source: effective_source,
                        source_absolute,
                        target: effective_target,
                    },
                )
                .with_dirty_scope(dirty_scope))
            },
            |files, prepared| match prepared {
                PreparedFileMove::MissingOnDisk => Err(CoreError::FileNotFound),
                PreparedFileMove::NoOp {
                    is_nom,
                    size_bytes,
                    source,
                    target,
                } => Ok(PersistedStage::no_disk_commit(PersistedFileMove {
                    moved: MovedVaultFile {
                        entity: None,
                        entity_id: None,
                        file_name: extract_file_name(target.as_str()),
                        index_status: IndexHealthStatus::Current,
                        is_nom,
                        new_relative_path: target.as_str().to_owned(),
                        old_relative_path: source.as_str().to_owned(),
                        size_bytes,
                    },
                    moved_sidecars: Vec::new(),
                    sidecar_failure: None,
                    stat: None,
                    target_absolute: None,
                })),
                PreparedFileMove::Move {
                    is_nom,
                    source,
                    source_absolute,
                    target,
                } => {
                    let target_absolute = files.prepare_move_target_for_write(
                        &source_absolute,
                        source.as_str(),
                        target.as_str(),
                    )?;
                    let stat = files.rename_file_checked(
                        &source_absolute,
                        source.as_str(),
                        &target_absolute,
                        expected_revision,
                    )?;
                    let sidecar_outcome =
                        move_companion_sidecars_if_present(files, source.as_str(), target.as_str());
                    let sidecar_failure = sidecar_outcome
                        .failure
                        .as_ref()
                        .map(|error| SidecarIoFailure::from_error("move", target.as_str(), error));
                    let size_bytes = FileStore::file_size_bytes_at(&target_absolute)?;
                    Ok(PersistedStage::committed(PersistedFileMove {
                        moved: MovedVaultFile {
                            entity: None,
                            entity_id: None,
                            file_name: extract_file_name(target.as_str()),
                            index_status: IndexHealthStatus::Current,
                            is_nom,
                            new_relative_path: target.as_str().to_owned(),
                            old_relative_path: source.as_str().to_owned(),
                            size_bytes,
                        },
                        moved_sidecars: sidecar_outcome.moved,
                        sidecar_failure,
                        stat: Some(stat),
                        target_absolute: Some(target_absolute),
                    }))
                }
            },
            |files, index, rulesets, persisted| {
                let PersistedFileMove {
                    mut moved,
                    moved_sidecars,
                    sidecar_failure,
                    stat,
                    target_absolute,
                } = persisted;
                if !moved.is_nom {
                    if moved.old_relative_path != moved.new_relative_path && !index.is_degraded() {
                        if is_taggable_media_path(&moved.old_relative_path) {
                            if let Err(error) =
                                index.delete_vault_file_tags(&moved.old_relative_path)
                            {
                                return Stage4Outcome::CommittedWithIndexError {
                                    error,
                                    output: MovedFileOutput {
                                        moved,
                                        moved_sidecars,
                                        sidecar_failure,
                                    },
                                };
                            }
                        } else if is_xmp_sidecar_path(&moved.old_relative_path) {
                            if let Err(error) = reindex_images_for_sidecar_change(
                                files,
                                index,
                                &moved.old_relative_path,
                            ) {
                                return Stage4Outcome::CommittedWithIndexError {
                                    error,
                                    output: MovedFileOutput {
                                        moved,
                                        moved_sidecars,
                                        sidecar_failure,
                                    },
                                };
                            }
                        }
                        if is_taggable_media_path(&moved.new_relative_path) {
                            if let Ok(prepared) =
                                inspect_vault_image_tags_on_disk(files, &moved.new_relative_path)
                            {
                                if let Err(error) = index.upsert_vault_file_tags(&prepared) {
                                    return Stage4Outcome::CommittedWithIndexError {
                                        error,
                                        output: MovedFileOutput {
                                            moved,
                                            moved_sidecars,
                                            sidecar_failure,
                                        },
                                    };
                                }
                            }
                        } else if is_xmp_sidecar_path(&moved.new_relative_path) {
                            if let Err(error) = reindex_images_for_sidecar_change(
                                files,
                                index,
                                &moved.new_relative_path,
                            ) {
                                return Stage4Outcome::CommittedWithIndexError {
                                    error,
                                    output: MovedFileOutput {
                                        moved,
                                        moved_sidecars,
                                        sidecar_failure,
                                    },
                                };
                            }
                        }
                    }
                    return Stage4Outcome::Synced(MovedFileOutput {
                        moved,
                        moved_sidecars,
                        sidecar_failure,
                    });
                }
                if moved.old_relative_path == moved.new_relative_path {
                    return Stage4Outcome::Synced(MovedFileOutput {
                        moved,
                        moved_sidecars,
                        sidecar_failure,
                    });
                }
                if index.is_degraded() {
                    return Stage4Outcome::CommittedWithIndexError {
                        error: CoreError::IndexDegraded,
                        output: MovedFileOutput {
                            moved,
                            moved_sidecars,
                            sidecar_failure,
                        },
                    };
                }
                let (Some(target_path), Some(stat_signature)) = (target_absolute, stat) else {
                    return Stage4Outcome::Synced(MovedFileOutput {
                        moved,
                        moved_sidecars,
                        sidecar_failure,
                    });
                };
                match reconcile_moved_unindexed_nom(
                    files,
                    index,
                    rulesets,
                    &target_path,
                    &moved.old_relative_path,
                    &moved.new_relative_path,
                    stat_signature,
                ) {
                    Ok(Some(detail)) => {
                        moved.entity_id = Some(detail.file.entity.id.clone());
                        moved.entity = Some(Box::new(detail));
                        Stage4Outcome::Synced(MovedFileOutput {
                            moved,
                            moved_sidecars,
                            sidecar_failure,
                        })
                    }
                    Ok(None) => Stage4Outcome::Synced(MovedFileOutput {
                        moved,
                        moved_sidecars,
                        sidecar_failure,
                    }),
                    Err(error) => Stage4Outcome::CommittedWithIndexError {
                        error,
                        output: MovedFileOutput {
                            moved,
                            moved_sidecars,
                            sidecar_failure,
                        },
                    },
                }
            },
            |sink, output| {
                if let Some(failure) = &output.sidecar_failure {
                    log_sidecar_io_failure(sink, failure);
                }
                let moved = &output.moved;
                if moved.old_relative_path == moved.new_relative_path {
                    return;
                }
                if let Some(detail) = &moved.entity {
                    sink.record_log_lazy(
                        LogLevel::Info,
                        &LogSource::CoreSubsystem(LogSubsystem::Nom),
                        "entity.move",
                        None,
                        |fields| {
                            fields.insert("id".to_owned(), detail.file.entity.id.clone());
                            fields.insert("old_path".to_owned(), moved.old_relative_path.clone());
                            fields.insert("new_path".to_owned(), detail.relative_path.clone());
                        },
                    );
                    sink.emit(CoreEvent::EntityMoved {
                        entity_id: detail.file.entity.id.clone(),
                        new_relative_path: detail.relative_path.clone(),
                        old_relative_path: moved.old_relative_path.clone(),
                        title: detail.title.clone(),
                    });
                } else {
                    sink.record_log_lazy(
                        LogLevel::Info,
                        &LogSource::CoreSubsystem(LogSubsystem::Core),
                        "vault_file.move",
                        None,
                        |fields| {
                            fields.insert("old_path".to_owned(), moved.old_relative_path.clone());
                            fields.insert("new_path".to_owned(), moved.new_relative_path.clone());
                            fields.insert("is_nom".to_owned(), moved.is_nom.to_string());
                        },
                    );
                    sink.emit(CoreEvent::VaultFileMoved {
                        new_relative_path: moved.new_relative_path.clone(),
                        old_relative_path: moved.old_relative_path.clone(),
                    });
                }
                for (old_sidecar, new_sidecar) in &output.moved_sidecars {
                    if old_sidecar != new_sidecar {
                        sink.emit(CoreEvent::VaultFileMoved {
                            new_relative_path: new_sidecar.clone(),
                            old_relative_path: old_sidecar.clone(),
                        });
                    }
                }
            },
        )?;
        Ok(output.moved)
    }

    /// Replaces hierarchical XMP tags on a single vault image through the five-stage mutation
    /// pipeline, updating `SQLite` and emitting [`CoreEvent::VaultFileTagsUpdated`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the path is invalid, excluded, non-image, missing, any tag is
    /// invalid, or disk persistence fails.
    pub(crate) fn set_vault_file_tags(
        &mut self,
        relative_path: &str,
        raw_tags: &[String],
        storage_mode: ImageTagStorageMode,
    ) -> Result<VaultFileTagDetail, CoreError> {
        let check = RevisionCheck::OptionalExact(None);
        let detail = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, _index, _rulesets| {
                let validated = RelativeVaultPath::parse(relative_path)?;
                files.ensure_file_not_excluded(validated.as_str())?;
                if !is_taggable_media_path(validated.as_str()) {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
                let _ = files.resolve_contained_file(&validated)?;
                let target_path = validated.as_str().to_owned();
                Ok(PreparedStage::new(
                    target_path.clone(),
                    ObservedRevision::UncheckedExisting,
                    validated,
                )
                .with_dirty_scope(DirtyLedgerScope::SinglePath(target_path)))
            },
            |files, validated| {
                let prepared =
                    persist_vault_image_tags(files, validated.as_str(), raw_tags, storage_mode)?;
                Ok(PersistedStage::committed(prepared))
            },
            |_files, index, _rulesets, prepared: PreparedVaultFileTags| {
                let detail = prepared.to_detail();
                if index.is_degraded() {
                    return Stage4Outcome::Synced(detail);
                }
                match index.upsert_vault_file_tags(&prepared) {
                    Ok(()) => Stage4Outcome::Synced(detail),
                    Err(error) => Stage4Outcome::CommittedWithIndexError {
                        error,
                        output: detail,
                    },
                }
            },
            |sink, detail| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "vault_file.tags.update",
                    None,
                    |fields| {
                        fields.insert("path".to_owned(), detail.relative_path.clone());
                        fields.insert("source".to_owned(), detail.source.as_str().to_owned());
                        fields.insert("tag_count".to_owned(), detail.tags.len().to_string());
                    },
                );
                sink.emit(CoreEvent::VaultFileTagsUpdated {
                    relative_path: detail.relative_path.clone(),
                    sidecar_path: detail.sidecar_path.clone(),
                    source: detail.source,
                    tags: detail.tags.clone(),
                });
            },
        )?;
        Ok(detail)
    }
}

impl WithIndexStatus for VaultFileTagDetail {
    fn set_index_status(&mut self, _status: IndexHealthStatus) {}
}

/// Re-indexes any vault images paired with `sidecar_path` when the sidecar is deleted or moved,
/// propagating `SQLite` index errors so Stage 4 records dirty recovery state cleanly.
fn reindex_images_for_sidecar_change(
    files: &FileStore,
    index: &mut IndexService,
    sidecar_path: &str,
) -> Result<(), CoreError> {
    let mut affected = index.find_image_paths_referencing_sidecar(sidecar_path)?;
    if let Some(paired) = resolve_paired_media_for_xmp(sidecar_path, |candidate| {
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
            index.upsert_vault_file_tags(&prepared)?;
        }
    }
    Ok(())
}

/// Builds a fallback [`VaultFileEntry`] when post-commit metadata lookup fails after Stage 3
/// already wrote the file to disk, preserving the five-stage commit invariant.
fn build_fallback_vault_file_entry(
    normalized_relative_path: &str,
    entity_id: Option<String>,
    entity_directive: Option<String>,
    size_bytes: u64,
    modified_at_ms: Option<i64>,
) -> VaultFileEntry {
    let is_nom = has_nom_extension(normalized_relative_path);
    let is_hidden = normalized_relative_path
        .split('/')
        .any(|segment| segment.starts_with('.'));
    VaultFileEntry {
        created_at_ms: modified_at_ms,
        entity_directive,
        entity_id,
        file_name: extract_file_name(normalized_relative_path),
        is_hidden,
        is_nom,
        is_sidecar: false,
        mime_type: mime_type_for_path(normalized_relative_path).to_owned(),
        modified_at_ms,
        relative_path: normalized_relative_path.to_owned(),
        size_bytes,
    }
}

/// Reconciles `SQLite` after moving a previously unindexed or dirty `.nom` file so `PairPaths`
/// recovery-ledger healing never drops valid moved entities or leaves stale target ghost rows.
fn reconcile_moved_unindexed_nom(
    files: &FileStore,
    index: &mut IndexService,
    rulesets: &CompiledRegistry,
    target_absolute: &Path,
    old_relative_path: &str,
    new_relative_path: &str,
    stat: FileStatSignature,
) -> Result<Option<EntityDetail>, CoreError> {
    let target_nom = RelativeNomPath::parse(new_relative_path)?;
    if let Some(stale_source_id) = index.find_entity_id_by_path(old_relative_path)? {
        index.delete_entity(&stale_source_id)?;
    }

    let Ok(raw_nom) = FileStore::read_bounded_nom_at(target_absolute) else {
        if let Some(ghost_id) = index.find_entity_id_by_path(target_nom.as_str())? {
            index.delete_entity(&ghost_id)?;
        }
        return Ok(None);
    };
    let Ok(file) = parse_nom_base_str(&raw_nom) else {
        if let Some(ghost_id) = index.find_entity_id_by_path(target_nom.as_str())? {
            index.delete_entity(&ghost_id)?;
        }
        return Ok(None);
    };

    if let Some(other_path) = index
        .find_relative_path(&file.entity.id)?
        .filter(|existing| existing != &target_nom)
    {
        if has_distinct_live_duplicate_nom(files, &other_path, target_absolute, &file.entity.id) {
            if let Some(ghost_id) = index.find_entity_id_by_path(target_nom.as_str())? {
                index.delete_entity(&ghost_id)?;
            }
            return Ok(None);
        }
    }

    let validation = validate(&file, rulesets);
    let revision = Revision::from_bytes(raw_nom.as_bytes()).into_string();
    index.upsert_entity_with_validation(
        &target_nom,
        &file,
        rulesets,
        stat,
        revision.as_str(),
        Some(&validation),
    )?;
    let detail =
        assemble_entity_detail_with_validation(index, &target_nom, raw_nom, file, validation)?;
    Ok(Some(detail))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use rusqlite::Connection;
    use stratomicon_ruleset::CompiledRegistry;

    use crate::events::{
        CoreEvent, CoreEventEnvelope, EventBus, EventReplay, MutationSource, VaultFileChangeKind,
    };
    use crate::index_health::{IndexHealthStatus, INDEX_RECOVERY_LEDGER_FILE_NAME};
    use crate::logging::{LogLevel, LogStore};
    use crate::nom::CreateEntityRequest;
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
            "stratomicon-vault-file-ops-{label}-{}-{nanos}-{sequence}",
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
    fn copy_vault_file_preserves_stage3_commit_and_entry_when_stage4_index_upsert_fails() {
        let vault_dir = unique_temp_vault("copy-stage4-resilience");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();

        let source = MutationCoordinator::new(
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
                relative_path: Some("Notes/Source.nom".to_owned()),
                title: "Source".to_owned(),
            },
            4,
            30,
        )
        .expect("create Notes/Source.nom");
        let seq_before = events.current_seq();

        let connection =
            Connection::open(open_vault.db_dir().join("index.sqlite3")).expect("open sqlite");
        connection
            .execute_batch(
                "CREATE TRIGGER fail_copy_stage4 BEFORE INSERT ON entities \
                 BEGIN SELECT RAISE(ABORT, 'injected_copy_stage4_failure'); END;",
            )
            .expect("install stage4 trigger");
        drop(connection);

        let copied = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .copy_vault_file("Notes/Source.nom", "Notes/Copied.nom", 4)
        .expect("copy_vault_file must preserve Stage 3 commit despite Stage 4 failure");

        assert_eq!(copied.relative_path, "Notes/Copied.nom");
        assert_eq!(copied.entity_directive.as_deref(), Some("document"));
        let copied_id = copied.entity_id.as_deref().expect("assigned fresh id");
        assert_ne!(copied_id, source.file.entity.id);
        assert!(copied.size_bytes > 0);

        let copied_disk =
            fs::read_to_string(vault_dir.join("Notes/Copied.nom")).expect("read copied file");
        assert!(copied_disk.contains(copied_id));

        let health = open_vault.index().health_snapshot();
        assert_eq!(health.status, IndexHealthStatus::Dirty);
        assert!(health
            .dirty_paths
            .iter()
            .any(|path| path == "Notes/Copied.nom"));

        let ledger = fs::read_to_string(open_vault.db_dir().join(INDEX_RECOVERY_LEDGER_FILE_NAME))
            .expect("read recovery ledger");
        assert!(ledger.contains("Notes/Copied.nom"));

        let emitted = events_since(&events, seq_before).expect("event replay without resync");
        assert!(emitted.iter().any(|env| matches!(
            &env.event,
            CoreEvent::EntityCreated {
                entity_id,
                relative_path,
                ..
            } if entity_id == copied_id && relative_path == "Notes/Copied.nom"
        )));
        assert!(emitted.iter().any(|env| matches!(
            &env.event,
            CoreEvent::IndexHealthChanged { health }
                if health.status == IndexHealthStatus::Dirty
        )));

        let _ = fs::remove_dir_all(&vault_dir);
    }

    #[test]
    fn delete_non_nom_vault_file_while_degraded_skips_stats_without_stage4_failure_log() {
        let vault_dir = unique_temp_vault("delete-binary-degraded");
        let rulesets = CompiledRegistry::empty();
        let (mut open_vault, _) =
            OpenVault::open(vault_dir.to_str().expect("utf8"), &[], &rulesets).expect("open vault");
        let mut events = EventBus::new();
        let mut logger = LogStore::new();
        logger.configure_from_settings(true, LogLevel::Debug, true);

        fs::write(vault_dir.join("photo.bin"), b"binary-payload").expect("write photo.bin");
        let _ = open_vault
            .index_mut()
            .mark_degraded("simulated degraded index".to_owned());
        assert_eq!(
            open_vault.index().health_status(),
            IndexHealthStatus::Degraded
        );

        let seq_before = events.current_seq();
        let stats = MutationCoordinator::new(
            &mut open_vault,
            &rulesets,
            &mut events,
            &mut logger,
            1,
            MutationOrigin::InternalApi(MutationSource::Ui),
        )
        .delete_vault_file("photo.bin", None)
        .expect("non-.nom delete must succeed cleanly while degraded");

        assert_eq!(stats.index_status, IndexHealthStatus::Degraded);
        assert!(!vault_dir.join("photo.bin").exists());

        let snapshot = logger.snapshot();
        assert!(
            !snapshot
                .lines
                .iter()
                .any(|line| line.event.as_deref() == Some("index.stage4_update_failed")),
            "non-.nom delete while degraded must not emit spurious index.stage4_update_failed"
        );

        let emitted = events_since(&events, seq_before).expect("event replay without resync");
        assert!(emitted.iter().any(|env| matches!(
            &env.event,
            CoreEvent::VaultFileChanged {
                change_kind: VaultFileChangeKind::Deleted,
                relative_path,
                revision: None,
            } if relative_path == "photo.bin"
        )));

        let _ = fs::remove_dir_all(&vault_dir);
    }
}
