// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Raw non-`.nom` text edits and structural vault file/folder lifecycle operations executed
//! through [`MutationCoordinator`].

use std::path::PathBuf;

use stratomicon_library::nom_base::{parse_nom_base_str, serialize_nom_base_with_indent, FileNode};
use stratomicon_library::{compose_renamed_folder_relative_path, is_valid_folder_name};
use stratomicon_plugin::{has_nom_extension, ResolvedSyncRules, MAX_RAW_TEXT_FILE_BYTES};

use crate::error::CoreError;
use crate::events::{CoreEvent, VaultFileChangeKind};
use crate::fs_util::FileStatSignature;
use crate::history::MAX_HISTORY_SNAPSHOT_BYTES;
use crate::index_health::{DirtyLedgerScope, IndexHealthStatus};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::nom::IndexStats;
use crate::revision::Revision;
use crate::runtime::{RelativeFolderPath, RelativeNomPath, RelativeVaultPath};
use crate::storage::files::{
    extract_file_name, DeletedFolder, FileStore, MovedVaultFile, RawTextFileDetail, RenamedFolder,
    VaultFileEntry, MAX_VAULT_BINARY_BYTES,
};

use super::coordinator::MutationCoordinator;
use super::types::{
    IndexHealthObserver, MutationKind, ObservedRevision, PersistedStage, PreparedHistoryCapture,
    PreparedStage, RevisionCheck, RevisionGuard, Stage4Outcome, WithIndexStatus,
};

/// Validated Stage 1 payload for copying a `.nom` or non-`.nom` vault file.
enum PreparedCopyFile {
    Binary {
        bytes: Vec<u8>,
        source: RelativeVaultPath,
        target: RelativeVaultPath,
    },
    NomRaw {
        raw_source: String,
        target: RelativeVaultPath,
    },
    NomValid {
        directive: String,
        entity_id: String,
        formatted: String,
        parsed: Box<FileNode>,
        target: RelativeVaultPath,
        target_nom: RelativeNomPath,
    },
}

/// Persisted Stage 3 payload for copying a vault file.
enum PersistedCopyFile {
    Binary {
        entry: VaultFileEntry,
        revision: String,
        source_path: String,
    },
    NomRaw {
        entry: VaultFileEntry,
        revision: String,
    },
    NomValid {
        directive: String,
        entity_id: String,
        parsed: Box<FileNode>,
        revision: String,
        stat: FileStatSignature,
        target_absolute: PathBuf,
        target_nom: RelativeNomPath,
    },
}

/// Minimal entity summary metadata emitted when copying a valid `.nom` file.
struct CopiedEntityMeta {
    block_count: usize,
    entity_directive: String,
    entity_id: String,
    modified: String,
    title: String,
}

/// Completed Stage 4 output for copying a vault file.
struct CopiedFileOutput {
    created_entity: Option<CopiedEntityMeta>,
    entry: VaultFileEntry,
    non_nom_source: Option<String>,
    revision: String,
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

/// Validated Stage 1 payload for [`MutationCoordinator::save_raw_text_file`].
enum PreparedRawTextSave {
    MissingOnDisk,
    Ready {
        target_absolute: PathBuf,
        validated: RelativeVaultPath,
    },
}

/// Validated Stage 1 plan for renaming or moving a vault folder.
enum PreparedFolderRelocation {
    NoOp {
        folders: Vec<String>,
        source_folder: RelativeFolderPath,
        target_folder: RelativeFolderPath,
    },
    Relocate {
        is_move: bool,
        planned_updates: Vec<(String, RelativeNomPath)>,
        source_folder: RelativeFolderPath,
        target_folder: RelativeFolderPath,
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
                let target = RelativeVaultPath::parse(target_relative_path)?;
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
                                target,
                                target_nom,
                            },
                        )
                        .with_dirty_scope(DirtyLedgerScope::SinglePath(target_path)));
                    }

                    return Ok(PreparedStage::new(
                        target_path,
                        observed,
                        PreparedCopyFile::NomRaw { raw_source, target },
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
                    FileStore::read_bounded_bytes(&source_absolute, MAX_VAULT_BINARY_BYTES)?;
                let target_path = target.as_str().to_owned();
                Ok(PreparedStage::new(
                    target_path,
                    observed,
                    PreparedCopyFile::Binary {
                        bytes,
                        source,
                        target,
                    },
                ))
            },
            |files, prepared| match prepared {
                PreparedCopyFile::NomValid {
                    directive,
                    entity_id,
                    formatted,
                    parsed,
                    target,
                    target_nom,
                } => {
                    let target_absolute = files.prepare_create_target_for_write(target.as_str())?;
                    let stat = files.write_nom_atomically_new(&target_absolute, &formatted)?;
                    let revision = Revision::from_bytes(formatted.as_bytes()).into_string();
                    Ok(PersistedStage::committed(PersistedCopyFile::NomValid {
                        directive,
                        entity_id,
                        parsed,
                        revision,
                        stat,
                        target_absolute,
                        target_nom,
                    }))
                }
                PreparedCopyFile::NomRaw { raw_source, target } => {
                    let target_absolute = files.prepare_create_target_for_write(target.as_str())?;
                    let _ = files.write_nom_atomically_new(&target_absolute, &raw_source)?;
                    let revision = Revision::from_bytes(raw_source.as_bytes()).into_string();
                    let entry =
                        FileStore::build_file_entry(&target_absolute, target.as_str(), None, None)?;
                    Ok(PersistedStage::committed(PersistedCopyFile::NomRaw {
                        entry,
                        revision,
                    }))
                }
                PreparedCopyFile::Binary {
                    bytes,
                    source,
                    target,
                } => {
                    let target_absolute = files.prepare_create_target_for_write(target.as_str())?;
                    files.write_copied_bytes_atomically_new(&target_absolute, &bytes)?;
                    let revision = Revision::from_bytes(&bytes).into_string();
                    let entry =
                        FileStore::build_file_entry(&target_absolute, target.as_str(), None, None)?;
                    Ok(PersistedStage::committed(PersistedCopyFile::Binary {
                        entry,
                        revision,
                        source_path: source.as_str().to_owned(),
                    }))
                }
            },
            |_files, index, rulesets, persisted| match persisted {
                PersistedCopyFile::NomValid {
                    directive,
                    entity_id,
                    parsed,
                    revision,
                    stat,
                    target_absolute,
                    target_nom,
                } => {
                    let entry = match FileStore::build_file_entry(
                        &target_absolute,
                        target_nom.as_str(),
                        Some(entity_id.clone()),
                        Some(directive.clone()),
                    ) {
                        Ok(entry) => entry,
                        Err(error) => return Stage4Outcome::Failed(error),
                    };
                    let output = CopiedFileOutput {
                        created_entity: Some(CopiedEntityMeta {
                            block_count: parsed.entity.blocks.len(),
                            entity_directive: directive,
                            entity_id,
                            modified: parsed.entity.modified.to_string(),
                            title: target_nom.title().to_owned(),
                        }),
                        entry,
                        non_nom_source: None,
                        revision,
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
                PersistedCopyFile::NomRaw { entry, revision } => {
                    Stage4Outcome::Synced(CopiedFileOutput {
                        created_entity: None,
                        entry,
                        non_nom_source: None,
                        revision,
                    })
                }
                PersistedCopyFile::Binary {
                    entry,
                    revision,
                    source_path,
                } => Stage4Outcome::Synced(CopiedFileOutput {
                    created_entity: None,
                    entry,
                    non_nom_source: Some(source_path),
                    revision,
                }),
            },
            |sink, output| {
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
                    return;
                }
                if let Some(source_path) = &output.non_nom_source {
                    sink.record_log_lazy(
                        LogLevel::Info,
                        &LogSource::CoreSubsystem(LogSubsystem::Core),
                        "vault_file.copy",
                        None,
                        |fields| {
                            fields.insert("source_path".to_owned(), source_path.clone());
                            fields.insert(
                                "target_path".to_owned(),
                                output.entry.relative_path.clone(),
                            );
                        },
                    );
                }
                sink.emit(CoreEvent::VaultFileChanged {
                    change_kind: VaultFileChangeKind::Created,
                    relative_path: output.entry.relative_path.clone(),
                    revision: Some(output.revision.clone()),
                });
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
                let validated = RelativeVaultPath::parse(relative_path)?;
                if has_nom_extension(validated.as_str()) {
                    return Err(CoreError::InvalidRelativeVaultPath);
                }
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
                Ok(PreparedStage::new(
                    validated.as_str().to_owned(),
                    observed,
                    validated,
                ))
            },
            |files, validated| {
                let target_absolute = files.prepare_create_target_for_write(validated.as_str())?;
                files.write_copied_bytes_atomically_new(&target_absolute, bytes)?;
                let revision = Revision::from_bytes(bytes).into_string();
                let entry =
                    FileStore::build_file_entry(&target_absolute, validated.as_str(), None, None)?;
                Ok(PersistedStage::committed(CreatedBinaryOutput {
                    entry,
                    revision: revision.clone(),
                })
                .with_resulting_revision(Some(revision)))
            },
            |_files, _index, _rulesets, persisted| Stage4Outcome::Synced(persisted),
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

    /// Creates a brand-new non-`.nom` UTF-8 plain-text file atomically through the five-stage
    /// pipeline without overwriting existing targets.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when targeting `.nom`, exceeding size bounds, containing NUL bytes,
    /// colliding with an existing file, or failing on I/O.
    pub(crate) fn create_raw_text_file(
        &mut self,
        relative_path: &str,
        content: &str,
        sync_rules: ResolvedSyncRules,
    ) -> Result<RawTextFileDetail, CoreError> {
        let check = RevisionCheck::MustNotExist;
        self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, _index, _rulesets| {
                let validated = RelativeVaultPath::parse(relative_path)?;
                if has_nom_extension(validated.as_str()) {
                    return Err(CoreError::InvalidRawTextPath);
                }
                let max_bytes = usize::try_from(MAX_RAW_TEXT_FILE_BYTES).unwrap_or(2 * 1024 * 1024);
                if content.len() > max_bytes {
                    return Err(CoreError::RawTextFileTooLarge {
                        length: content.len(),
                        max_length: max_bytes,
                    });
                }
                if content.as_bytes().contains(&0) {
                    return Err(CoreError::RawTextInvalidContent);
                }
                let target_exists =
                    files.verify_create_target_parent_and_exists(validated.as_str())?;
                let observed = if target_exists {
                    ObservedRevision::UncheckedExisting
                } else {
                    ObservedRevision::absent()
                };
                Ok(PreparedStage::new(
                    validated.as_str().to_owned(),
                    observed,
                    validated,
                ))
            },
            |files, validated| {
                let target_absolute = files.prepare_create_target_for_write(validated.as_str())?;
                files.write_copied_bytes_atomically_new(&target_absolute, content.as_bytes())?;
                let revision = Revision::from_bytes(content.as_bytes()).into_string();
                Ok(PersistedStage::committed(RawTextFileDetail {
                    content: content.to_owned(),
                    file_name: extract_file_name(validated.as_str()),
                    relative_path: validated.as_str().to_owned(),
                    revision: revision.clone(),
                    size_bytes: u64::try_from(content.len()).unwrap_or(u64::MAX),
                    sync_rules,
                })
                .with_resulting_revision(Some(revision)))
            },
            |_files, _index, _rulesets, detail| Stage4Outcome::Synced(detail),
            |sink, detail| {
                sink.emit(CoreEvent::VaultFileChanged {
                    change_kind: VaultFileChangeKind::Created,
                    relative_path: detail.relative_path.clone(),
                    revision: Some(detail.revision.clone()),
                });
            },
        )
    }

    /// Creates a new non-hidden folder inside the open vault through the five-stage pipeline.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the folder path is unsafe, symlinked, already exists, or creation fails.
    pub(crate) fn create_folder(&mut self, relative_path: &str) -> Result<Vec<String>, CoreError> {
        let normalized_folder = RelativeFolderPath::parse(relative_path)?;
        let folder_str = normalized_folder.as_str().to_owned();
        let check = RevisionCheck::MustNotExist;
        self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, _index, _rulesets| {
                let exists = files.verify_create_folder_parent_and_exists(&normalized_folder)?;
                let observed = if exists {
                    ObservedRevision::ExistingNonRegular
                } else {
                    ObservedRevision::absent()
                };
                Ok(PreparedStage::new(
                    folder_str.clone(),
                    observed,
                    normalized_folder.clone(),
                ))
            },
            |files, folder_path| {
                files.create_folder(&folder_path)?;
                Ok(PersistedStage::committed(()))
            },
            |files, _index, _rulesets, ()| match files.discover_folders() {
                Ok(folders) => Stage4Outcome::Synced(folders),
                Err(error) => Stage4Outcome::Failed(error),
            },
            |sink, _folders| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "folder.create",
                    None,
                    |fields| {
                        fields.insert("path".to_owned(), folder_str.clone());
                    },
                );
                sink.emit(CoreEvent::FolderCreated {
                    relative_path: folder_str.clone(),
                });
            },
        )
    }

    /// Deletes a contained folder inside the open vault through the five-stage pipeline, cleaning up
    /// indexed descendant `.nom` entities and emitting [`CoreEvent::FolderDeleted`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when the folder is invalid, missing, non-empty (when `!recursive`), or fails.
    pub(crate) fn delete_folder(
        &mut self,
        relative_path: &str,
        recursive: bool,
    ) -> Result<DeletedFolder, CoreError> {
        let check = RevisionCheck::FolderMutation;
        self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, _index, _rulesets| {
                let folder = RelativeFolderPath::parse(relative_path)?;
                files.verify_delete_folder_preconditions(&folder, recursive)?;
                let target_path = folder.as_str().to_owned();
                Ok(PreparedStage::new(
                    target_path.clone(),
                    ObservedRevision::ExistingNonRegular,
                    folder,
                )
                .with_dirty_scope(DirtyLedgerScope::FolderPrefix(target_path)))
            },
            |files, folder| {
                files.delete_folder(&folder, recursive)?;
                Ok(PersistedStage::committed(folder))
            },
            |files, index, _rulesets, folder| {
                let folders = match files.discover_folders() {
                    Ok(folders) => folders,
                    Err(error) => return Stage4Outcome::Failed(error),
                };
                let relative_path = folder.as_str().to_owned();
                match index.delete_entities_in_folder(folder.as_str()) {
                    Ok(deleted_entity_count) => Stage4Outcome::Synced(DeletedFolder {
                        deleted_entity_count,
                        folders,
                        index_status: index.health_status(),
                        relative_path,
                    }),
                    Err(error) => Stage4Outcome::CommittedWithIndexError {
                        error,
                        output: DeletedFolder {
                            deleted_entity_count: 0,
                            folders,
                            index_status: IndexHealthStatus::Dirty,
                            relative_path,
                        },
                    },
                }
            },
            |sink, deleted| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "folder.delete",
                    None,
                    |fields| {
                        fields.insert("path".to_owned(), deleted.relative_path.clone());
                        fields.insert("recursive".to_owned(), recursive.to_string());
                        fields.insert(
                            "deleted_entities".to_owned(),
                            deleted.deleted_entity_count.to_string(),
                        );
                    },
                );
                sink.emit(CoreEvent::FolderDeleted {
                    relative_path: deleted.relative_path.clone(),
                });
            },
        )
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
        let validated = RelativeVaultPath::parse(relative_path)?;
        let is_nom = has_nom_extension(validated.as_str());
        if is_nom {
            match self.index().find_entity_id_by_path(validated.as_str()) {
                Ok(Some(entity_id)) => return self.delete_entity(&entity_id, expected_revision),
                Ok(None) | Err(CoreError::IndexDegraded) => {}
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
        let dirty_scope = if is_nom {
            DirtyLedgerScope::SinglePath(target_path.clone())
        } else {
            DirtyLedgerScope::None
        };
        let check = RevisionCheck::OptionalExact(expected_revision.cloned());
        self.run_five_stage_pipeline(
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
                                    match FileStore::hash_regular_file_at(&absolute)? {
                                        Some(revision) => ObservedRevision::present(revision),
                                        None => ObservedRevision::absent(),
                                    }
                                } else {
                                    ObservedRevision::UncheckedExisting
                                };
                                (observed, None)
                            }
                        } else if expected_revision.is_some() {
                            match FileStore::hash_regular_file_at(&absolute)? {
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
                Ok(PersistedStage::committed(()))
            },
            |_files, index, _rulesets, ()| match index.get_stats() {
                Ok(stats) => Stage4Outcome::Synced(stats),
                Err(error) => Stage4Outcome::CommittedWithIndexError {
                    error,
                    output: IndexStats::default(),
                },
            },
            |sink, _stats| {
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
            },
        )
    }

    /// Moves a vault folder to `new_relative_path` through the five-stage pipeline, updating indexed
    /// descendant `.nom` paths atomically with disk rollback on index failure.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid path, move into self, collision, or disk/index failure.
    pub(crate) fn move_folder(
        &mut self,
        old_relative_path: &str,
        new_relative_path: &str,
    ) -> Result<RenamedFolder, CoreError> {
        let source_folder = RelativeFolderPath::parse(old_relative_path)?;
        let target_folder = RelativeFolderPath::parse(new_relative_path)?;
        self.relocate_folder(&source_folder, &target_folder, true, "folder.move")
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
        let source = RelativeVaultPath::parse(source_relative_path)?;
        let target = RelativeVaultPath::parse(target_relative_path)?;
        let source_is_nom = has_nom_extension(source.as_str());
        let target_is_nom = has_nom_extension(target.as_str());

        if source_is_nom {
            if !target_is_nom {
                return Err(CoreError::InvalidRelativeNomPath);
            }
            match self.index().find_entity_id_by_path(source.as_str()) {
                Ok(Some(entity_id)) => {
                    let detail =
                        self.move_entity(&entity_id, target.as_str(), expected_revision)?;
                    let size_bytes = u64::try_from(detail.raw_nom.len()).unwrap_or(u64::MAX);
                    let index_status = detail.index_status;
                    return Ok(MovedVaultFile {
                        entity_id: Some(detail.file.entity.id.clone()),
                        file_name: extract_file_name(&detail.relative_path),
                        index_status,
                        is_nom: true,
                        new_relative_path: detail.relative_path.clone(),
                        old_relative_path: source.as_str().to_owned(),
                        size_bytes,
                        entity: Some(Box::new(detail)),
                    });
                }
                Ok(None) | Err(CoreError::IndexDegraded) => {}
                Err(error) => return Err(error),
            }
        } else if target_is_nom {
            return Err(CoreError::InvalidRelativeVaultPath);
        }

        let is_nom = source_is_nom;
        let check = RevisionCheck::OptionalExact(expected_revision.cloned());
        self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, _index, _rulesets| {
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
                let observed = if expected_revision.is_some() {
                    match FileStore::hash_regular_file_at(&source_absolute)? {
                        Some(revision) => ObservedRevision::present(revision),
                        None => {
                            return Ok(PreparedStage::new(
                                source.as_str().to_owned(),
                                ObservedRevision::absent(),
                                PreparedFileMove::MissingOnDisk,
                            ));
                        }
                    }
                } else {
                    ObservedRevision::UncheckedExisting
                };
                let target_path = source.as_str().to_owned();
                if source == target {
                    let size_bytes = FileStore::file_size_bytes_at(&source_absolute)?;
                    return Ok(PreparedStage::new(
                        target_path,
                        observed,
                        PreparedFileMove::NoOp {
                            is_nom,
                            size_bytes,
                            source: source.clone(),
                            target: target.clone(),
                        },
                    ));
                }
                files.verify_move_target_preconditions(
                    &source_absolute,
                    source.as_str(),
                    target.as_str(),
                )?;
                let dirty_scope = if is_nom {
                    DirtyLedgerScope::PairPaths(
                        source.as_str().to_owned(),
                        target.as_str().to_owned(),
                    )
                } else {
                    DirtyLedgerScope::None
                };
                Ok(PreparedStage::new(
                    target_path,
                    observed,
                    PreparedFileMove::Move {
                        is_nom,
                        source: source.clone(),
                        source_absolute,
                        target: target.clone(),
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
                } => Ok(PersistedStage::no_disk_commit(MovedVaultFile {
                    entity: None,
                    entity_id: None,
                    file_name: extract_file_name(target.as_str()),
                    index_status: IndexHealthStatus::Current,
                    is_nom,
                    new_relative_path: target.as_str().to_owned(),
                    old_relative_path: source.as_str().to_owned(),
                    size_bytes,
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
                    let _ = files.rename_file_checked(
                        &source_absolute,
                        source.as_str(),
                        &target_absolute,
                        expected_revision,
                    )?;
                    let size_bytes = FileStore::file_size_bytes_at(&target_absolute)?;
                    Ok(PersistedStage::committed(MovedVaultFile {
                        entity: None,
                        entity_id: None,
                        file_name: extract_file_name(target.as_str()),
                        index_status: IndexHealthStatus::Current,
                        is_nom,
                        new_relative_path: target.as_str().to_owned(),
                        old_relative_path: source.as_str().to_owned(),
                        size_bytes,
                    }))
                }
            },
            |_files, index, _rulesets, moved| {
                if moved.is_nom
                    && moved.old_relative_path != moved.new_relative_path
                    && index.is_degraded()
                {
                    return Stage4Outcome::CommittedWithIndexError {
                        error: CoreError::IndexDegraded,
                        output: moved,
                    };
                }
                Stage4Outcome::Synced(moved)
            },
            |sink, moved| {
                if moved.old_relative_path == moved.new_relative_path {
                    return;
                }
                if !moved.is_nom {
                    sink.record_log_lazy(
                        LogLevel::Info,
                        &LogSource::CoreSubsystem(LogSubsystem::Core),
                        "vault_file.move",
                        None,
                        |fields| {
                            fields.insert("old_path".to_owned(), moved.old_relative_path.clone());
                            fields.insert("new_path".to_owned(), moved.new_relative_path.clone());
                        },
                    );
                }
                sink.emit(CoreEvent::VaultFileMoved {
                    new_relative_path: moved.new_relative_path.clone(),
                    old_relative_path: moved.old_relative_path.clone(),
                });
            },
        )
    }

    /// Renames a folder in place inside the open vault through the five-stage pipeline, updating
    /// indexed descendant `.nom` paths atomically with disk rollback on index failure.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] on invalid folder path/name, collision, or disk/index failure.
    pub(crate) fn rename_folder(
        &mut self,
        old_relative_path: &str,
        new_name: &str,
    ) -> Result<RenamedFolder, CoreError> {
        let source_folder = RelativeFolderPath::parse(old_relative_path)?;
        let trimmed_name = new_name.trim();
        if !is_valid_folder_name(trimmed_name) {
            return Err(CoreError::InvalidFolderName);
        }
        let target_raw = compose_renamed_folder_relative_path(source_folder.as_str(), trimmed_name)
            .ok_or(CoreError::InvalidFolderName)?;
        let target_folder =
            RelativeFolderPath::parse(&target_raw).map_err(|_| CoreError::InvalidFolderName)?;
        self.relocate_folder(&source_folder, &target_folder, false, "folder.rename")
    }

    /// Writes an unmodified non-`.nom` UTF-8 plain-text file atomically through the five-stage
    /// pipeline without altering line endings or formatting, enforcing Stage 2 and Stage 3 OCC.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when targeting `.nom`, exceeding size bounds, containing NUL bytes,
    /// failing revision check, or I/O failure.
    pub(crate) fn save_raw_text_file(
        &mut self,
        relative_path: &str,
        content: &str,
        expected_revision: &Revision,
        sync_rules: ResolvedSyncRules,
    ) -> Result<RawTextFileDetail, CoreError> {
        let history_policy = self.history_policy().clone();
        let check = RevisionCheck::Exact(expected_revision.clone());
        self.run_five_stage_pipeline(
            MutationKind::RawTextEdit,
            &check,
            |files, _index, _rulesets| {
                let validated = RelativeVaultPath::parse(relative_path)?;
                if has_nom_extension(validated.as_str()) {
                    return Err(CoreError::InvalidRawTextPath);
                }
                let max_bytes = usize::try_from(MAX_RAW_TEXT_FILE_BYTES).unwrap_or(2 * 1024 * 1024);
                if content.len() > max_bytes {
                    return Err(CoreError::RawTextFileTooLarge {
                        length: content.len(),
                        max_length: max_bytes,
                    });
                }
                if content.as_bytes().contains(&0) {
                    return Err(CoreError::RawTextInvalidContent);
                }
                let target_path = validated.as_str().to_owned();
                let target_absolute = match files.resolve_contained_file(&validated) {
                    Ok(path) => path,
                    Err(CoreError::FileNotFound) => {
                        return Ok(PreparedStage::new(
                            target_path,
                            ObservedRevision::absent(),
                            PreparedRawTextSave::MissingOnDisk,
                        ));
                    }
                    Err(error) => return Err(error),
                };
                let should_capture =
                    history_policy.enabled && !history_policy.is_path_excluded(&target_path);
                let (observed, history_capture) = if should_capture {
                    if let Ok(existing_bytes) =
                        FileStore::read_bounded_bytes(&target_absolute, max_bytes)
                    {
                        let rev = Revision::from_bytes(&existing_bytes);
                        let rev_str = rev.as_str().to_owned();
                        let capture = PreparedHistoryCapture {
                            bytes: existing_bytes,
                            change_group_id: None,
                            entity_id: None,
                            operation: "save_raw_text_file".to_owned(),
                            path: target_path.clone(),
                            previous_revision: rev_str,
                        };
                        (ObservedRevision::present(rev), Some(capture))
                    } else {
                        match FileStore::hash_regular_file_at(&target_absolute)? {
                            Some(revision) => (ObservedRevision::present(revision), None),
                            None => {
                                return Ok(PreparedStage::new(
                                    target_path,
                                    ObservedRevision::absent(),
                                    PreparedRawTextSave::MissingOnDisk,
                                ));
                            }
                        }
                    }
                } else {
                    match FileStore::hash_regular_file_at(&target_absolute)? {
                        Some(revision) => (ObservedRevision::present(revision), None),
                        None => {
                            return Ok(PreparedStage::new(
                                target_path,
                                ObservedRevision::absent(),
                                PreparedRawTextSave::MissingOnDisk,
                            ));
                        }
                    }
                };
                Ok(PreparedStage::new(
                    target_path,
                    observed,
                    PreparedRawTextSave::Ready {
                        target_absolute,
                        validated,
                    },
                )
                .with_history_capture(history_capture))
            },
            |files, prepared| match prepared {
                PreparedRawTextSave::MissingOnDisk => Err(CoreError::FileNotFound),
                PreparedRawTextSave::Ready {
                    target_absolute,
                    validated,
                } => {
                    let _ = files.write_raw_text_atomically_checked(
                        &target_absolute,
                        validated.as_str(),
                        content,
                        expected_revision,
                    )?;
                    let revision = Revision::from_bytes(content.as_bytes()).into_string();
                    Ok(PersistedStage::committed(RawTextFileDetail {
                        content: content.to_owned(),
                        file_name: extract_file_name(validated.as_str()),
                        relative_path: validated.as_str().to_owned(),
                        revision: revision.clone(),
                        size_bytes: u64::try_from(content.len()).unwrap_or(u64::MAX),
                        sync_rules,
                    })
                    .with_resulting_revision(Some(revision)))
                }
            },
            |_files, _index, _rulesets, detail| Stage4Outcome::Synced(detail),
            |sink, detail| {
                sink.emit(CoreEvent::VaultFileChanged {
                    change_kind: VaultFileChangeKind::Modified,
                    relative_path: detail.relative_path.clone(),
                    revision: Some(detail.revision.clone()),
                });
            },
        )
    }

    /// Shared five-stage folder move/rename implementation preserving the Stage 3 disk commit point
    /// and recording both folder prefixes in the recovery ledger if `SQLite` updates fail.
    fn relocate_folder(
        &mut self,
        source_folder: &RelativeFolderPath,
        target_folder: &RelativeFolderPath,
        is_move: bool,
        log_event_name: &'static str,
    ) -> Result<RenamedFolder, CoreError> {
        let check = RevisionCheck::FolderMutation;
        self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, index, _rulesets| {
                if is_move {
                    files.verify_folder_move_preconditions(source_folder, target_folder)?;
                } else {
                    let _ = files.prepare_folder_rename(source_folder, target_folder)?;
                }
                let target_path = target_folder.as_str().to_owned();
                if source_folder == target_folder {
                    let folders = files.discover_folders()?;
                    return Ok(PreparedStage::new(
                        target_path,
                        ObservedRevision::ExistingNonRegular,
                        PreparedFolderRelocation::NoOp {
                            folders,
                            source_folder: source_folder.clone(),
                            target_folder: target_folder.clone(),
                        },
                    ));
                }

                let current_folders = files.discover_folders()?;
                FileStore::validate_descendant_folder_paths(
                    &current_folders,
                    source_folder.as_str(),
                    target_folder.as_str(),
                )?;
                let planned_updates = match index
                    .plan_folder_prefix_rename(source_folder.as_str(), target_folder.as_str())
                {
                    Ok(updates) => updates,
                    Err(CoreError::IndexDegraded) => Vec::new(),
                    Err(error) => return Err(error),
                };
                let dirty_scope = DirtyLedgerScope::FolderPrefixes(
                    source_folder.as_str().to_owned(),
                    target_folder.as_str().to_owned(),
                );
                Ok(PreparedStage::new(
                    target_path,
                    ObservedRevision::ExistingNonRegular,
                    PreparedFolderRelocation::Relocate {
                        is_move,
                        planned_updates,
                        source_folder: source_folder.clone(),
                        target_folder: target_folder.clone(),
                    },
                )
                .with_dirty_scope(dirty_scope))
            },
            |files, prepared| match prepared {
                PreparedFolderRelocation::NoOp {
                    folders,
                    source_folder,
                    target_folder,
                } => Ok(PersistedStage::no_disk_commit((
                    Vec::new(),
                    Some(folders),
                    source_folder,
                    target_folder,
                ))),
                PreparedFolderRelocation::Relocate {
                    is_move,
                    planned_updates,
                    source_folder,
                    target_folder,
                } => {
                    let resolved = if is_move {
                        files.prepare_folder_move_for_write(&source_folder, &target_folder)?
                    } else {
                        files.prepare_folder_rename(&source_folder, &target_folder)?
                    };
                    files.rename_folder_on_disk(&resolved)?;
                    Ok(PersistedStage::committed((
                        planned_updates,
                        None,
                        source_folder,
                        target_folder,
                    )))
                }
            },
            |files,
             index,
             _rulesets,
             (planned_updates, noop_folders, source_folder, target_folder)| {
                if let Some(folders) = noop_folders {
                    return Stage4Outcome::Synced(RenamedFolder {
                        folders,
                        index_status: index.health_status(),
                        moved_entity_count: 0,
                        new_relative_path: target_folder.as_str().to_owned(),
                        old_relative_path: source_folder.as_str().to_owned(),
                    });
                }
                let folders = match files.discover_folders() {
                    Ok(folders) => folders,
                    Err(error) => return Stage4Outcome::Failed(error),
                };
                if index.is_degraded() {
                    return Stage4Outcome::CommittedWithIndexError {
                        error: CoreError::IndexDegraded,
                        output: RenamedFolder {
                            folders,
                            index_status: IndexHealthStatus::Degraded,
                            moved_entity_count: 0,
                            new_relative_path: target_folder.as_str().to_owned(),
                            old_relative_path: source_folder.as_str().to_owned(),
                        },
                    };
                }
                match index.apply_folder_prefix_rename(&planned_updates) {
                    Ok(()) => Stage4Outcome::Synced(RenamedFolder {
                        folders,
                        index_status: index.health_status(),
                        moved_entity_count: planned_updates.len(),
                        new_relative_path: target_folder.as_str().to_owned(),
                        old_relative_path: source_folder.as_str().to_owned(),
                    }),
                    Err(error) => Stage4Outcome::CommittedWithIndexError {
                        error,
                        output: RenamedFolder {
                            folders,
                            index_status: IndexHealthStatus::Dirty,
                            moved_entity_count: 0,
                            new_relative_path: target_folder.as_str().to_owned(),
                            old_relative_path: source_folder.as_str().to_owned(),
                        },
                    },
                }
            },
            |sink, renamed| {
                if renamed.old_relative_path == renamed.new_relative_path {
                    return;
                }
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    log_event_name,
                    None,
                    |fields| {
                        fields.insert("old_path".to_owned(), renamed.old_relative_path.clone());
                        fields.insert("new_path".to_owned(), renamed.new_relative_path.clone());
                        fields.insert(
                            "moved_entities".to_owned(),
                            renamed.moved_entity_count.to_string(),
                        );
                    },
                );
                sink.emit(CoreEvent::FolderRenamed {
                    new_relative_path: renamed.new_relative_path.clone(),
                    old_relative_path: renamed.old_relative_path.clone(),
                });
            },
        )
    }
}
