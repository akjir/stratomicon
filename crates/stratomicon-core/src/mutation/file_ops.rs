// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Raw non-`.nom` text edits and structural vault file/folder lifecycle operations executed
//! through [`MutationCoordinator`].

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use stratomicon_library::nom_base::{parse_nom_base_str, serialize_nom_base_with_indent, FileNode};
use stratomicon_library::{
    compose_renamed_folder_relative_path, is_valid_folder_name, rewrite_relative_path_prefix,
};
use stratomicon_plugin::{has_nom_extension, ResolvedSyncRules, MAX_RAW_TEXT_FILE_BYTES};
use stratomicon_ruleset::{validate, CompiledRegistry};

use crate::error::CoreError;
use crate::events::{CoreEvent, VaultFileChangeKind};
use crate::fs_util::FileStatSignature;
use crate::history::MAX_HISTORY_SNAPSHOT_BYTES;
use crate::index_health::{DirtyLedgerScope, IndexHealthStatus};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::nom::{EntityDetail, IndexStats};
use crate::revision::Revision;
use crate::runtime::{RelativeFolderPath, RelativeNomPath, RelativeVaultPath};
use crate::storage::files::{
    extract_file_name, CopiedFolder, DeletedFolder, FileStore, MovedVaultFile, RawTextFileDetail,
    RenamedFolder, VaultFileEntry, MAX_COPY_FOLDER_BYTES, MAX_VAULT_BINARY_BYTES,
};
use crate::storage::index::IndexService;

use super::coordinator::MutationCoordinator;
use super::helpers::{
    assemble_entity_detail_with_validation, canonicalize_target_vault_parent,
    has_distinct_live_duplicate_nom, resolve_live_nom_identity_path,
};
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
        source_path: String,
    },
    NomValid {
        directive: String,
        entity_id: String,
        parsed: Box<FileNode>,
        revision: String,
        source_path: String,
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
    copy_kind: &'static str,
    created_entity: Option<CopiedEntityMeta>,
    entry: VaultFileEntry,
    revision: String,
    source_path: String,
}

impl WithIndexStatus for CopiedFileOutput {
    fn set_index_status(&mut self, _status: IndexHealthStatus) {}
}

/// Validated Stage 1 entry for one file inside a recursive vault folder copy.
enum PreparedFolderCopyFile {
    Binary {
        bytes: Vec<u8>,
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
        target_nom: RelativeNomPath,
    },
}

/// Validated Stage 1 plan for recursively copying a vault folder.
struct PreparedFolderCopy {
    files: Vec<PreparedFolderCopyFile>,
    source_folder: RelativeFolderPath,
    subdirectories: Vec<RelativeFolderPath>,
    target_folder: RelativeFolderPath,
}

/// Persisted Stage 3 entry for one copied valid `.nom` file pending index upsert.
struct PersistedCopiedNomFile {
    directive: String,
    entity_id: String,
    parsed: Box<FileNode>,
    revision: String,
    stat: FileStatSignature,
    target_nom: RelativeNomPath,
}

/// Persisted Stage 3 payload for recursively copying a vault folder.
struct PersistedFolderCopy {
    copied_file_count: usize,
    created_non_nom_files: Vec<(String, String)>,
    created_subdirectories: Vec<String>,
    nom_files: Vec<PersistedCopiedNomFile>,
    source_folder: RelativeFolderPath,
    target_folder: RelativeFolderPath,
}

/// Completed Stage 4 output for recursively copying a vault folder.
struct CopiedFolderOutput {
    copied: CopiedFolder,
    created_entities: Vec<(String, String, CopiedEntityMeta)>,
    created_non_nom_files: Vec<(String, String)>,
    created_subdirectories: Vec<String>,
}

impl WithIndexStatus for CopiedFolderOutput {
    fn set_index_status(&mut self, status: IndexHealthStatus) {
        self.copied.index_status = status;
    }
}

/// Completed Stage 4 output for creating a new non-`.nom` binary vault file.
struct CreatedBinaryOutput {
    entry: VaultFileEntry,
    revision: String,
}

impl WithIndexStatus for CreatedBinaryOutput {
    fn set_index_status(&mut self, _status: IndexHealthStatus) {}
}

/// Completed Stage 4 output for creating a new contained vault folder.
struct CreatedFolderOutput {
    folder_path: String,
    folders: Vec<String>,
}

impl WithIndexStatus for CreatedFolderOutput {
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

/// Persisted Stage 3 payload for moving an unindexed `.nom` or non-`.nom` vault file.
struct PersistedFileMove {
    moved: MovedVaultFile,
    stat: Option<FileStatSignature>,
    target_absolute: Option<PathBuf>,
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
        current_folders: Vec<String>,
        is_move: bool,
        planned_updates: Vec<(String, RelativeNomPath)>,
        source_folder: RelativeFolderPath,
        target_folder: RelativeFolderPath,
    },
}

/// Persisted Stage 3 payload for renaming or moving a vault folder.
struct PersistedFolderRelocation {
    noop_folders: Option<Vec<String>>,
    planned_updates: Vec<(String, RelativeNomPath)>,
    previous_folders: Vec<String>,
    source_folder: RelativeFolderPath,
    target_folder: RelativeFolderPath,
}

impl<R: RevisionGuard, H: IndexHealthObserver> MutationCoordinator<'_, R, H> {
    /// Recursively copies a vault folder to `target_relative_path` through the five-stage pipeline,
    /// allocating fresh Base62 entity IDs for every Layer-1-valid `.nom` file and indexing them.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError`] when paths are invalid/excluded, copying into self/descendant, source
    /// is missing, target collides, symlinks appear, bounds are exceeded, or I/O fails.
    pub(crate) fn copy_folder(
        &mut self,
        source_relative_path: &str,
        target_relative_path: &str,
        indent_width: usize,
    ) -> Result<CopiedFolder, CoreError> {
        let check = RevisionCheck::FolderMutation;
        let now_utc = self.now_utc();
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, index, _rulesets| {
                let parsed_source = RelativeFolderPath::parse(source_relative_path)?;
                let parsed_target = RelativeFolderPath::parse(target_relative_path)?;
                let source_folder = files.resolve_canonical_folder_relative_path(&parsed_source)?;
                let target_folder =
                    files.canonicalize_existing_target_folder_parent(&parsed_target)?;
                files.verify_folder_copy_preconditions(&source_folder, &target_folder)?;

                let discovered = files.collect_folder_copy_plan(&source_folder, &target_folder)?;
                let mut subdirectories = Vec::with_capacity(discovered.subdirectories.len());
                for subdir in discovered.subdirectories {
                    subdirectories.push(RelativeFolderPath::parse(&subdir)?);
                }

                let mut prepared_files = Vec::with_capacity(discovered.files.len());
                let mut allocated_ids: BTreeSet<String> = BTreeSet::new();
                let mut cumulative_bytes: u64 = 0;

                for entry in discovered.files {
                    let target_vault = RelativeVaultPath::parse(&entry.target_relative)?;
                    if has_nom_extension(target_vault.as_str()) {
                        let target_nom = RelativeNomPath::parse(target_vault.as_str())?;
                        let raw_source = FileStore::read_bounded_nom_at(&entry.source_absolute)?;
                        cumulative_bytes = cumulative_bytes
                            .saturating_add(u64::try_from(raw_source.len()).unwrap_or(u64::MAX));
                        ensure_copy_folder_byte_budget(cumulative_bytes)?;

                        if let Ok(mut parsed) = parse_nom_base_str(&raw_source) {
                            let entity_id =
                                allocate_batch_unique_entity_id(index, &mut allocated_ids)?;
                            parsed.entity.id.clone_from(&entity_id);
                            parsed.entity.modified = now_utc;
                            let directive = parsed.entity.directive.clone();
                            let formatted = serialize_nom_base_with_indent(&parsed, indent_width)?;
                            prepared_files.push(PreparedFolderCopyFile::NomValid {
                                directive,
                                entity_id,
                                formatted,
                                parsed: Box::new(parsed),
                                target_nom,
                            });
                        } else {
                            prepared_files.push(PreparedFolderCopyFile::NomRaw {
                                raw_source,
                                target: target_vault,
                            });
                        }
                    } else {
                        let bytes = FileStore::read_bounded_binary_bytes(
                            &entry.source_absolute,
                            MAX_VAULT_BINARY_BYTES,
                        )?;
                        cumulative_bytes = cumulative_bytes
                            .saturating_add(u64::try_from(bytes.len()).unwrap_or(u64::MAX));
                        ensure_copy_folder_byte_budget(cumulative_bytes)?;
                        prepared_files.push(PreparedFolderCopyFile::Binary {
                            bytes,
                            target: target_vault,
                        });
                    }
                }

                let target_path = target_folder.as_str().to_owned();
                Ok(PreparedStage::new(
                    target_path.clone(),
                    ObservedRevision::ExistingNonRegular,
                    PreparedFolderCopy {
                        files: prepared_files,
                        source_folder,
                        subdirectories,
                        target_folder,
                    },
                )
                .with_dirty_scope(DirtyLedgerScope::FolderPrefix(target_path)))
            },
            |files, prepared| {
                let PreparedFolderCopy {
                    files: planned_files,
                    source_folder,
                    subdirectories,
                    target_folder,
                } = prepared;
                files.prepare_folder_copy_for_write(&source_folder, &target_folder)?;
                files.create_folder(&target_folder)?;

                let write_result = persist_copied_folder_contents(
                    files,
                    &subdirectories,
                    planned_files,
                    source_folder,
                    target_folder.clone(),
                );
                match write_result {
                    Ok(persisted) => Ok(PersistedStage::committed(persisted)),
                    Err(error) => {
                        let _ = files.delete_folder(&target_folder, true);
                        Err(error)
                    }
                }
            },
            |files, index, rulesets, persisted| {
                let PersistedFolderCopy {
                    copied_file_count,
                    created_non_nom_files,
                    created_subdirectories,
                    nom_files,
                    source_folder,
                    target_folder,
                } = persisted;
                let mut copied_entity_count: usize = 0;
                let mut created_entities = Vec::with_capacity(nom_files.len());
                let mut index_error: Option<CoreError> = None;

                for nom_file in nom_files {
                    let meta = CopiedEntityMeta {
                        block_count: nom_file.parsed.entity.blocks.len(),
                        entity_directive: nom_file.directive,
                        entity_id: nom_file.entity_id,
                        modified: nom_file.parsed.entity.modified.to_string(),
                        title: nom_file.target_nom.title().to_owned(),
                    };
                    if index_error.is_none() {
                        match index.upsert_entity(
                            &nom_file.target_nom,
                            &nom_file.parsed,
                            rulesets,
                            nom_file.stat,
                            &nom_file.revision,
                        ) {
                            Ok(()) => {
                                copied_entity_count = copied_entity_count.saturating_add(1);
                            }
                            Err(error) => {
                                index_error = Some(error);
                            }
                        }
                    }
                    created_entities.push((
                        nom_file.target_nom.as_str().to_owned(),
                        nom_file.revision,
                        meta,
                    ));
                }

                let folders = files.discover_folders().unwrap_or_else(|_| {
                    best_effort_folders_with_created(files, target_folder.as_str())
                });
                let copied = CopiedFolder {
                    copied_entity_count,
                    copied_file_count,
                    folders,
                    index_status: if let Some(ref error) = index_error {
                        if matches!(error, CoreError::IndexDegraded) {
                            IndexHealthStatus::Degraded
                        } else {
                            IndexHealthStatus::Dirty
                        }
                    } else {
                        index.health_status()
                    },
                    new_relative_path: target_folder.as_str().to_owned(),
                    old_relative_path: source_folder.as_str().to_owned(),
                };
                let stage_output = CopiedFolderOutput {
                    copied,
                    created_entities,
                    created_non_nom_files,
                    created_subdirectories,
                };
                match index_error {
                    None => Stage4Outcome::Synced(stage_output),
                    Some(error) => Stage4Outcome::CommittedWithIndexError {
                        error,
                        output: stage_output,
                    },
                }
            },
            |sink, output| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "folder.copy",
                    None,
                    |fields| {
                        fields.insert(
                            "source_path".to_owned(),
                            output.copied.old_relative_path.clone(),
                        );
                        fields.insert(
                            "target_path".to_owned(),
                            output.copied.new_relative_path.clone(),
                        );
                        fields.insert(
                            "copied_files".to_owned(),
                            output.copied.copied_file_count.to_string(),
                        );
                        fields.insert(
                            "copied_entities".to_owned(),
                            output.copied.copied_entity_count.to_string(),
                        );
                    },
                );
                sink.emit(CoreEvent::FolderCreated {
                    relative_path: output.copied.new_relative_path.clone(),
                });
                for subdir in &output.created_subdirectories {
                    sink.emit(CoreEvent::FolderCreated {
                        relative_path: subdir.clone(),
                    });
                }
                for (relative_path, revision, meta) in &output.created_entities {
                    sink.emit(CoreEvent::EntityCreated {
                        block_count: Some(meta.block_count),
                        entity_directive: meta.entity_directive.clone(),
                        entity_id: meta.entity_id.clone(),
                        modified: Some(meta.modified.clone()),
                        relative_path: relative_path.clone(),
                        revision: Some(revision.clone()),
                        title: meta.title.clone(),
                    });
                }
                for (relative_path, revision) in &output.created_non_nom_files {
                    sink.emit(CoreEvent::VaultFileChanged {
                        change_kind: VaultFileChangeKind::Created,
                        relative_path: relative_path.clone(),
                        revision: Some(revision.clone()),
                    });
                }
            },
        )?;
        Ok(output.copied)
    }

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
                    source,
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
                        source_path: source.as_str().to_owned(),
                        stat,
                        target_absolute,
                        target_nom,
                    }))
                }
                PreparedCopyFile::NomRaw {
                    raw_source,
                    source,
                    target,
                } => {
                    let target_absolute = files.prepare_create_target_for_write(target.as_str())?;
                    let _ = files.write_nom_atomically_new(&target_absolute, &raw_source)?;
                    let revision = Revision::from_bytes(raw_source.as_bytes()).into_string();
                    let entry =
                        FileStore::build_file_entry(&target_absolute, target.as_str(), None, None)?;
                    Ok(PersistedStage::committed(PersistedCopyFile::NomRaw {
                        entry,
                        revision,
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
                    source_path,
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
                    entry,
                    revision,
                    source_path,
                } => Stage4Outcome::Synced(CopiedFileOutput {
                    copy_kind: "nom_raw",
                    created_entity: None,
                    entry,
                    revision,
                    source_path,
                }),
                PersistedCopyFile::Binary {
                    entry,
                    revision,
                    source_path,
                } => Stage4Outcome::Synced(CopiedFileOutput {
                    copy_kind: "binary",
                    created_entity: None,
                    entry,
                    revision,
                    source_path,
                }),
            },
            |sink, output| {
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
                    return;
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
                let parsed = RelativeVaultPath::parse(relative_path)?;
                if has_nom_extension(parsed.as_str()) {
                    return Err(CoreError::InvalidRawTextPath);
                }
                let validated = canonicalize_target_vault_parent(files, &parsed)?;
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
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "vault_file.create_raw_text",
                    None,
                    |fields| {
                        fields.insert("path".to_owned(), detail.relative_path.clone());
                        fields.insert("bytes".to_owned(), detail.size_bytes.to_string());
                    },
                );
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
        let parsed_folder = RelativeFolderPath::parse(relative_path)?;
        let check = RevisionCheck::MustNotExist;
        let output = self.run_five_stage_pipeline(
            MutationKind::StructuralPathOperation,
            &check,
            |files, _index, _rulesets| {
                let normalized_folder =
                    files.canonicalize_existing_target_folder_parent(&parsed_folder)?;
                let exists = files.verify_create_folder_parent_and_exists(&normalized_folder)?;
                let observed = if exists {
                    ObservedRevision::ExistingNonRegular
                } else {
                    ObservedRevision::absent()
                };
                Ok(PreparedStage::new(
                    normalized_folder.as_str().to_owned(),
                    observed,
                    normalized_folder,
                ))
            },
            |files, folder_path| {
                files.create_folder(&folder_path)?;
                Ok(PersistedStage::committed(folder_path))
            },
            |files, _index, _rulesets, folder_path| {
                let folder_str = folder_path.as_str().to_owned();
                let folders = files
                    .discover_folders()
                    .unwrap_or_else(|_| best_effort_folders_with_created(files, &folder_str));
                Stage4Outcome::Synced(CreatedFolderOutput {
                    folder_path: folder_str,
                    folders,
                })
            },
            |sink, created| {
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "folder.create",
                    None,
                    |fields| {
                        fields.insert("path".to_owned(), created.folder_path.clone());
                    },
                );
                sink.emit(CoreEvent::FolderCreated {
                    relative_path: created.folder_path.clone(),
                });
            },
        )?;
        Ok(output.folders)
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
                let requested_folder = RelativeFolderPath::parse(relative_path)?;
                let folder = files.resolve_canonical_folder_relative_path(&requested_folder)?;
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
                let relative_path = folder.as_str().to_owned();
                let delete_result = index.delete_entities_in_folder(folder.as_str());
                let folders = files
                    .discover_folders()
                    .unwrap_or_else(|_| files.discover_folders_best_effort());
                match delete_result {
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
        self.run_five_stage_pipeline(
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
                let dirty_scope = if is_nom {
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
                        stat: Some(stat),
                        target_absolute: Some(target_absolute),
                    }))
                }
            },
            |files, index, rulesets, persisted| {
                let PersistedFileMove {
                    mut moved,
                    stat,
                    target_absolute,
                } = persisted;
                if !moved.is_nom || moved.old_relative_path == moved.new_relative_path {
                    return Stage4Outcome::Synced(moved);
                }
                if index.is_degraded() {
                    return Stage4Outcome::CommittedWithIndexError {
                        error: CoreError::IndexDegraded,
                        output: moved,
                    };
                }
                let (Some(target_path), Some(stat_signature)) = (target_absolute, stat) else {
                    return Stage4Outcome::Synced(moved);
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
                        Stage4Outcome::Synced(moved)
                    }
                    Ok(None) => Stage4Outcome::Synced(moved),
                    Err(error) => Stage4Outcome::CommittedWithIndexError {
                        error,
                        output: moved,
                    },
                }
            },
            |sink, moved| {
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
                    return;
                }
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
        let requested_source = RelativeFolderPath::parse(old_relative_path)?;
        let trimmed_name = new_name.trim();
        if !is_valid_folder_name(trimmed_name) {
            return Err(CoreError::InvalidFolderName);
        }
        let source_folder = match self
            .files()
            .resolve_canonical_folder_relative_path(&requested_source)
        {
            Ok(resolved) => resolved,
            Err(CoreError::FolderNotFound) => requested_source,
            Err(error) => return Err(error),
        };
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
                let parsed = RelativeVaultPath::parse(relative_path)?;
                if has_nom_extension(parsed.as_str()) {
                    return Err(CoreError::InvalidRawTextPath);
                }
                let validated = canonicalize_target_vault_parent(files, &parsed)?;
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
                    match FileStore::read_bounded_bytes(&target_absolute, max_bytes) {
                        Ok(existing_bytes) => {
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
                        }
                        Err(error @ CoreError::RawTextFileTooLarge { .. }) => return Err(error),
                        Err(_) => match FileStore::hash_raw_text_file_at(&target_absolute)? {
                            Some(revision) => (ObservedRevision::present(revision), None),
                            None => {
                                return Ok(PreparedStage::new(
                                    target_path,
                                    ObservedRevision::absent(),
                                    PreparedRawTextSave::MissingOnDisk,
                                ));
                            }
                        },
                    }
                } else {
                    match FileStore::hash_raw_text_file_at(&target_absolute)? {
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
                sink.record_log_lazy(
                    LogLevel::Info,
                    &LogSource::CoreSubsystem(LogSubsystem::Core),
                    "vault_file.save_raw_text",
                    None,
                    |fields| {
                        fields.insert("path".to_owned(), detail.relative_path.clone());
                        fields.insert("bytes".to_owned(), detail.size_bytes.to_string());
                    },
                );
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
                let effective_source =
                    match files.resolve_canonical_folder_relative_path(source_folder) {
                        Ok(resolved) => resolved,
                        Err(CoreError::FolderNotFound) => source_folder.clone(),
                        Err(error) => return Err(error),
                    };
                let effective_target = if is_move {
                    files.canonicalize_existing_target_folder_parent(target_folder)?
                } else {
                    target_folder.clone()
                };
                if is_move {
                    files.verify_folder_move_preconditions(&effective_source, &effective_target)?;
                } else {
                    let _ = files.prepare_folder_rename(&effective_source, &effective_target)?;
                }
                let target_path = effective_target.as_str().to_owned();
                if effective_source == effective_target {
                    let folders = files.discover_folders()?;
                    return Ok(PreparedStage::new(
                        target_path,
                        ObservedRevision::ExistingNonRegular,
                        PreparedFolderRelocation::NoOp {
                            folders,
                            source_folder: effective_source,
                            target_folder: effective_target,
                        },
                    ));
                }

                let current_folders = files.discover_folders()?;
                FileStore::validate_descendant_folder_paths(
                    &current_folders,
                    effective_source.as_str(),
                    effective_target.as_str(),
                )?;
                let planned_updates = match index
                    .plan_folder_prefix_rename(effective_source.as_str(), effective_target.as_str())
                {
                    Ok(updates) => updates,
                    Err(CoreError::IndexDegraded) => Vec::new(),
                    Err(error) => return Err(error),
                };
                let dirty_scope = DirtyLedgerScope::FolderPrefixes(
                    effective_source.as_str().to_owned(),
                    effective_target.as_str().to_owned(),
                );
                Ok(PreparedStage::new(
                    target_path,
                    ObservedRevision::ExistingNonRegular,
                    PreparedFolderRelocation::Relocate {
                        current_folders,
                        is_move,
                        planned_updates,
                        source_folder: effective_source,
                        target_folder: effective_target,
                    },
                )
                .with_dirty_scope(dirty_scope))
            },
            |files, prepared| match prepared {
                PreparedFolderRelocation::NoOp {
                    folders,
                    source_folder,
                    target_folder,
                } => Ok(PersistedStage::no_disk_commit(PersistedFolderRelocation {
                    noop_folders: Some(folders),
                    planned_updates: Vec::new(),
                    previous_folders: Vec::new(),
                    source_folder,
                    target_folder,
                })),
                PreparedFolderRelocation::Relocate {
                    current_folders,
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
                    Ok(PersistedStage::committed(PersistedFolderRelocation {
                        noop_folders: None,
                        planned_updates,
                        previous_folders: current_folders,
                        source_folder,
                        target_folder,
                    }))
                }
            },
            |files, index, rulesets, persisted| {
                let PersistedFolderRelocation {
                    noop_folders,
                    planned_updates,
                    previous_folders,
                    source_folder,
                    target_folder,
                } = persisted;
                if let Some(folders) = noop_folders {
                    return Stage4Outcome::Synced(RenamedFolder {
                        folders,
                        index_status: index.health_status(),
                        moved_entity_count: 0,
                        new_relative_path: target_folder.as_str().to_owned(),
                        old_relative_path: source_folder.as_str().to_owned(),
                    });
                }
                let index_update_result = if index.is_degraded() {
                    Err(CoreError::IndexDegraded)
                } else if index.has_dirty_overlap_for_folder_relocation(
                    source_folder.as_str(),
                    target_folder.as_str(),
                ) {
                    index.reconcile_folder_relocation(&source_folder, &target_folder, rulesets)
                } else {
                    index
                        .apply_folder_prefix_rename(&planned_updates)
                        .map(|()| planned_updates.len())
                };
                let folders = files.discover_folders().unwrap_or_else(|_| {
                    derive_relocated_folders(
                        &previous_folders,
                        source_folder.as_str(),
                        target_folder.as_str(),
                    )
                });
                match index_update_result {
                    Ok(moved_entity_count) => Stage4Outcome::Synced(RenamedFolder {
                        folders,
                        index_status: index.health_status(),
                        moved_entity_count,
                        new_relative_path: target_folder.as_str().to_owned(),
                        old_relative_path: source_folder.as_str().to_owned(),
                    }),
                    Err(error) => {
                        let status = if matches!(error, CoreError::IndexDegraded) {
                            IndexHealthStatus::Degraded
                        } else {
                            IndexHealthStatus::Dirty
                        };
                        Stage4Outcome::CommittedWithIndexError {
                            error,
                            output: RenamedFolder {
                                folders,
                                index_status: status,
                                moved_entity_count: 0,
                                new_relative_path: target_folder.as_str().to_owned(),
                                old_relative_path: source_folder.as_str().to_owned(),
                            },
                        }
                    }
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

/// Allocates a Base62 entity ID unique against both `SQLite` and already-allocated IDs in this batch.
fn allocate_batch_unique_entity_id(
    index: &IndexService,
    allocated_ids: &mut BTreeSet<String>,
) -> Result<String, CoreError> {
    for _ in 0..32 {
        let candidate = index.allocate_unique_entity_id()?;
        if allocated_ids.insert(candidate.clone()) {
            return Ok(candidate);
        }
    }
    Err(CoreError::DuplicateEntityId)
}

/// Enforces [`MAX_COPY_FOLDER_BYTES`] on cumulative read bytes during recursive folder copying.
fn ensure_copy_folder_byte_budget(total_bytes: u64) -> Result<(), CoreError> {
    if total_bytes > MAX_COPY_FOLDER_BYTES {
        return Err(CoreError::BinaryFileTooLarge {
            length: usize::try_from(total_bytes).unwrap_or(usize::MAX),
            max_length: usize::try_from(MAX_COPY_FOLDER_BYTES).unwrap_or(usize::MAX),
        });
    }
    Ok(())
}

/// Writes planned subdirectories and files for a recursive folder copy into an empty target folder.
fn persist_copied_folder_contents(
    files: &FileStore,
    subdirectories: &[RelativeFolderPath],
    planned_files: Vec<PreparedFolderCopyFile>,
    source_folder: RelativeFolderPath,
    target_folder: RelativeFolderPath,
) -> Result<PersistedFolderCopy, CoreError> {
    let mut created_subdirectories = Vec::with_capacity(subdirectories.len());
    for subdir in subdirectories {
        files.create_folder(subdir)?;
        created_subdirectories.push(subdir.as_str().to_owned());
    }

    let copied_file_count = planned_files.len();
    let mut nom_files = Vec::new();
    let mut created_non_nom_files = Vec::new();
    for file_plan in planned_files {
        match file_plan {
            PreparedFolderCopyFile::NomValid {
                directive,
                entity_id,
                formatted,
                parsed,
                target_nom,
            } => {
                let target_absolute = files.prepare_create_target_for_write(target_nom.as_str())?;
                let stat = files.write_nom_atomically_new(&target_absolute, &formatted)?;
                let revision = Revision::from_bytes(formatted.as_bytes()).into_string();
                nom_files.push(PersistedCopiedNomFile {
                    directive,
                    entity_id,
                    parsed,
                    revision,
                    stat,
                    target_nom,
                });
            }
            PreparedFolderCopyFile::NomRaw { raw_source, target } => {
                let target_absolute = files.prepare_create_target_for_write(target.as_str())?;
                let _ = files.write_nom_atomically_new(&target_absolute, &raw_source)?;
                let revision = Revision::from_bytes(raw_source.as_bytes()).into_string();
                created_non_nom_files.push((target.as_str().to_owned(), revision));
            }
            PreparedFolderCopyFile::Binary { bytes, target } => {
                let target_absolute = files.prepare_create_target_for_write(target.as_str())?;
                files.write_copied_bytes_atomically_new(&target_absolute, &bytes)?;
                let revision = Revision::from_bytes(&bytes).into_string();
                created_non_nom_files.push((target.as_str().to_owned(), revision));
            }
        }
    }

    Ok(PersistedFolderCopy {
        copied_file_count,
        created_non_nom_files,
        created_subdirectories,
        nom_files,
        source_folder,
        target_folder,
    })
}

/// Builds a best-effort sorted folder list guaranteeing `created_folder` and its ancestor prefixes
/// appear when full folder discovery failed after Stage 3 already created the directory on disk.
fn best_effort_folders_with_created(files: &FileStore, created_folder: &str) -> Vec<String> {
    let mut folders: BTreeSet<String> = files.discover_folders_best_effort().into_iter().collect();
    insert_folder_and_ancestors(&mut folders, created_folder);
    folders.into_iter().collect()
}

/// Derives the post-relocation sorted folder list from Stage 1's snapshot when post-commit
/// `discover_folders()` fails (for example due to unrelated unreadable dirs or folder bounds).
fn derive_relocated_folders(
    previous_folders: &[String],
    source_folder: &str,
    target_folder: &str,
) -> Vec<String> {
    let mut derived = BTreeSet::new();
    for folder in previous_folders {
        if let Some(rewritten) = rewrite_relative_path_prefix(folder, source_folder, target_folder)
        {
            derived.insert(rewritten);
        } else {
            derived.insert(folder.clone());
        }
    }
    insert_folder_and_ancestors(&mut derived, target_folder);
    derived.into_iter().collect()
}

/// Inserts `folder_path` and every non-empty ancestor folder prefix into `target`.
fn insert_folder_and_ancestors(target: &mut BTreeSet<String>, folder_path: &str) {
    let mut prefix = String::new();
    for segment in folder_path.split('/') {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(segment);
        target.insert(prefix.clone());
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
