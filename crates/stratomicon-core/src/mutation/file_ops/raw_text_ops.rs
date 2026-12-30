// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Raw non-`.nom` UTF-8 plain-text file creation and OCC-protected save operations executed
//! through [`MutationCoordinator`].

use std::path::PathBuf;

use stratomicon_library::{is_xmp_sidecar_path, resolve_paired_media_for_xmp};
use stratomicon_plugin::{has_nom_extension, ResolvedSyncRules, MAX_RAW_TEXT_FILE_BYTES};

use crate::error::CoreError;
use crate::events::{CoreEvent, VaultFileChangeKind};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::revision::Revision;
use crate::runtime::RelativeVaultPath;
use crate::storage::file_tags::inspect_vault_image_tags_on_disk;
use crate::storage::files::{extract_file_name, FileStore, RawTextFileDetail};

use super::super::coordinator::MutationCoordinator;
use super::super::helpers::canonicalize_target_vault_parent;
use super::super::types::{
    IndexHealthObserver, MutationKind, ObservedRevision, PersistedStage, PreparedHistoryCapture,
    PreparedStage, RevisionCheck, RevisionGuard, Stage4Outcome,
};

/// Validated Stage 1 payload for [`MutationCoordinator::save_raw_text_file`].
enum PreparedRawTextSave {
    MissingOnDisk,
    Ready {
        target_absolute: PathBuf,
        validated: RelativeVaultPath,
    },
}

impl<R: RevisionGuard, H: IndexHealthObserver> MutationCoordinator<'_, R, H> {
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
            |files, index, _rulesets, detail| {
                if !index.is_degraded() && is_xmp_sidecar_path(&detail.relative_path) {
                    if let Some(paired) =
                        resolve_paired_media_for_xmp(&detail.relative_path, |candidate| {
                            RelativeVaultPath::parse(candidate)
                                .ok()
                                .and_then(|rel| files.resolve_contained_file(&rel).ok())
                                .is_some()
                        })
                    {
                        if let Ok(prepared) = inspect_vault_image_tags_on_disk(files, &paired) {
                            let _ = index.upsert_vault_file_tags(&prepared);
                        }
                    }
                }
                Stage4Outcome::Synced(detail)
            },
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
            |files, index, _rulesets, detail| {
                if !index.is_degraded() && is_xmp_sidecar_path(&detail.relative_path) {
                    if let Some(paired) =
                        resolve_paired_media_for_xmp(&detail.relative_path, |candidate| {
                            RelativeVaultPath::parse(candidate)
                                .ok()
                                .and_then(|rel| files.resolve_contained_file(&rel).ok())
                                .is_some()
                        })
                    {
                        if let Ok(prepared) = inspect_vault_image_tags_on_disk(files, &paired) {
                            let _ = index.upsert_vault_file_tags(&prepared);
                        }
                    }
                }
                Stage4Outcome::Synced(detail)
            },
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
}
