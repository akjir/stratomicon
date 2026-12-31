// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Strategy execution helpers (`KeepLocal`, `KeepRemote`, `ApplyManualMerge`, `KeepBoth`) for
//! OCC-protected synchronization conflict resolution through [`crate::mutation::MutationCoordinator`].
//!
//! Leaf submodule of `crate::api::sync`: imports only leaf `crate::sync::{conflict, error,
//! resolution}` modules (never `sync::engine`, `sync::mod`, or `baseline_reconcile`).

use std::io::{Error as IoError, ErrorKind};

use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{parse_nom_base_str, NomBaseErrorCode};
use stratomicon_library::NomUtcTimestamp;
use stratomicon_plugin::has_nom_extension;

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::index_health::IndexHealthStatus;
use crate::mutation::MutationOrigin;
use crate::revision::Revision;
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
use crate::storage::files::MAX_VAULT_BINARY_BYTES;
use crate::sync::conflict::{ConflictKind, SyncConflictReport};
use crate::sync::error::SyncError;
use crate::sync::remote::is_allowed_shared_settings_remote_path;
use crate::sync::resolution::{
    apply_nom_block_resolutions_with_baseline, build_unique_conflict_copy_path,
    is_anchored_local_delete_conflict, stamp_nom_monotonically, ResolveSyncConflictRequest,
};

/// Shared verified inputs for executing one conflict resolution strategy.
pub(super) struct ConflictExecutionContext<'a> {
    pub(super) base_bytes: Option<&'a [u8]>,
    pub(super) live_local_bytes: Option<&'a [u8]>,
    pub(super) live_local_revision: Option<&'a Revision>,
    pub(super) local_path: &'a str,
    pub(super) now_utc: NomUtcTimestamp,
    pub(super) remote_bytes: Option<&'a [u8]>,
    pub(super) report: &'a SyncConflictReport,
    pub(super) retention_days: i64,
    pub(super) tab_width: usize,
}

/// Committed disk/index outcome produced by one conflict resolution strategy before baseline/store cleanup.
pub(super) struct ResolvedMutationOutcome {
    pub(super) conflict_copy_path: Option<String>,
    pub(super) effective_path: String,
    pub(super) entity_id: Option<String>,
    pub(super) index_status: IndexHealthStatus,
    pub(super) relocated_from_path: Option<String>,
    pub(super) revision: Option<String>,
}

impl CoreApi {
    /// Executes `KeepBoth`, preserving local state and creating a lossless conflict copy for remote.
    pub(super) fn execute_keep_both(
        &mut self,
        ctx: &ConflictExecutionContext<'_>,
    ) -> Result<ResolvedMutationOutcome, CoreError> {
        if is_allowed_shared_settings_remote_path(ctx.local_path) {
            return Err(CoreError::SyncConflictInvalidInput);
        }
        let local_bytes = ctx
            .live_local_bytes
            .ok_or(CoreError::SyncConflictInvalidInput)?;
        let remote_payload = ctx
            .remote_bytes
            .ok_or(CoreError::SyncConflictPayloadUnavailable)?;

        // Precompute monotonic local .nom bytes before creating any conflict copy on disk so
        // timestamp overflow never leaks an orphan conflict copy file or index row.
        let stamped_local_bytes = if has_nom_extension(ctx.local_path) {
            Some(
                match stamp_nom_monotonically(
                    local_bytes,
                    Some(remote_payload),
                    &ctx.report.block_ids,
                    ctx.now_utc,
                    ctx.tab_width,
                ) {
                    Ok(content) => content.into_bytes(),
                    Err(error @ CoreError::NomBase(nom_error))
                        if nom_error.code == NomBaseErrorCode::InvalidTimestamp =>
                    {
                        return Err(error);
                    }
                    Err(_) => local_bytes.to_vec(),
                },
            )
        } else {
            None
        };

        let reserved_local_entity_id = if has_nom_extension(ctx.local_path) {
            std::str::from_utf8(local_bytes)
                .ok()
                .and_then(|text| parse_nom_base_str(text).ok())
                .map(|parsed| parsed.entity.id)
                .or_else(|| ctx.report.entity_id.clone())
        } else {
            ctx.report.entity_id.clone()
        };

        let baseline = self
            .sync_store()?
            .load_baseline_state()
            .map_err(SyncError::into_core_error)?;
        let copy_path = {
            let open_vault = self.vault_session.open_vault_ref()?;
            let files = open_vault.files();
            let is_creatable = |candidate: &str| {
                RelativeVaultPath::parse(candidate).is_ok()
                    && (!has_nom_extension(candidate) || RelativeNomPath::parse(candidate).is_ok())
                    && matches!(
                        files.verify_create_target_parent_and_exists(candidate),
                        Ok(false)
                    )
            };
            let target_entity_id = reserved_local_entity_id
                .as_deref()
                .or(ctx.report.entity_id.as_deref());
            let preferred_remote_path = matches!(
                ctx.report.kind,
                ConflictKind::PathConflict | ConflictKind::DuplicateEntityId
            )
            .then_some(ctx.report.remote_path.as_deref())
            .flatten()
            .filter(|path| {
                let owned_by_other = baseline.entries.get(*path).is_some_and(|entry| {
                    entry.entity_id.as_deref() != target_entity_id
                        || entry.resolved_remote_path.is_some()
                });
                *path != ctx.local_path && !owned_by_other && is_creatable(path)
            });

            match preferred_remote_path {
                Some(path) => path.to_owned(),
                None => {
                    build_unique_conflict_copy_path(ctx.local_path, remote_payload, |candidate| {
                        baseline.entries.contains_key(candidate) || !is_creatable(candidate)
                    })?
                }
            }
        };

        // First persist the deterministic conflict copy through MutationCoordinator (allocating
        // a fresh unique entity ID when copying a colliding .nom document).
        let copy_outcome = {
            let mut coordinator = self.mutation_coordinator(MutationOrigin::Sync)?;
            coordinator.apply_sync_conflict_copy_write(
                &copy_path,
                remote_payload,
                ctx.tab_width,
                reserved_local_entity_id.as_deref(),
            )?
        };

        // Keep the local version intact (stamping .nom monotonically so the next sync cycle
        // publishes the preserved local state cleanly without re-raising the same conflict).
        let (effective_path, entity_id, revision, index_status) = if let Some(stamped) =
            stamped_local_bytes
        {
            let local_write =
                match self.apply_sync_write(ctx.local_path, &stamped, ctx.live_local_revision) {
                    Ok(outcome) => outcome,
                    Err(write_error) => {
                        let _ = self.apply_sync_delete_file(
                            &copy_outcome.relative_path,
                            Some(&copy_outcome.revision),
                        );
                        return Err(write_error);
                    }
                };
            (
                local_write.relative_path,
                local_write.entity_id,
                Some(local_write.revision.into_string()),
                local_write.index_status,
            )
        } else {
            (
                ctx.local_path.to_owned(),
                ctx.report.entity_id.clone(),
                ctx.live_local_revision.map(|rev| rev.as_str().to_owned()),
                copy_outcome.index_status,
            )
        };

        Ok(ResolvedMutationOutcome {
            conflict_copy_path: Some(copy_outcome.relative_path),
            effective_path,
            entity_id,
            index_status,
            relocated_from_path: None,
            revision,
        })
    }

    /// Executes `KeepLocal` through `MutationCoordinator`, advancing `.nom` revisions monotonically.
    pub(super) fn execute_keep_local(
        &mut self,
        ctx: &ConflictExecutionContext<'_>,
    ) -> Result<ResolvedMutationOutcome, CoreError> {
        let is_anchored_local_delete =
            is_anchored_local_delete_conflict(ctx.report, ctx.local_path);
        let Some(local_bytes) = ctx.live_local_bytes.filter(|_| !is_anchored_local_delete) else {
            // Confirm local deletion (for example FileEditDeleteConflict deleted locally).
            let index_status = self.get_index_health()?.status;
            return Ok(ResolvedMutationOutcome {
                conflict_copy_path: None,
                effective_path: ctx.local_path.to_owned(),
                entity_id: ctx.report.entity_id.clone(),
                index_status,
                relocated_from_path: None,
                revision: None,
            });
        };

        let bytes_to_commit = if has_nom_extension(ctx.local_path) {
            let peer = if ctx.report.kind == ConflictKind::CorruptRemoteFile {
                None
            } else {
                ctx.remote_bytes
            };
            match stamp_nom_monotonically(
                local_bytes,
                peer,
                &ctx.report.block_ids,
                ctx.now_utc,
                ctx.tab_width,
            ) {
                Ok(stamped) => stamped.into_bytes(),
                Err(error @ CoreError::NomBase(nom_error))
                    if nom_error.code == NomBaseErrorCode::InvalidTimestamp =>
                {
                    return Err(error);
                }
                Err(_) => local_bytes.to_vec(),
            }
        } else {
            local_bytes.to_vec()
        };

        if is_allowed_shared_settings_remote_path(ctx.local_path) {
            let committed_revision = self.apply_synced_vault_shared_file_bytes(
                ctx.local_path,
                &bytes_to_commit,
                ctx.live_local_revision,
            )?;
            let index_status = self.get_index_health()?.status;
            return Ok(ResolvedMutationOutcome {
                conflict_copy_path: None,
                effective_path: ctx.local_path.to_owned(),
                entity_id: ctx.report.entity_id.clone(),
                index_status,
                relocated_from_path: None,
                revision: Some(committed_revision.into_string()),
            });
        }

        let write_outcome =
            self.apply_sync_write(ctx.local_path, &bytes_to_commit, ctx.live_local_revision)?;
        Ok(ResolvedMutationOutcome {
            conflict_copy_path: None,
            effective_path: write_outcome.relative_path,
            entity_id: write_outcome.entity_id,
            index_status: write_outcome.index_status,
            relocated_from_path: None,
            revision: Some(write_outcome.revision.into_string()),
        })
    }

    /// Executes `KeepRemote` through `MutationCoordinator` (applying remote bytes, path move, or remote deletion).
    pub(super) fn execute_keep_remote(
        &mut self,
        ctx: &ConflictExecutionContext<'_>,
    ) -> Result<ResolvedMutationOutcome, CoreError> {
        if is_allowed_shared_settings_remote_path(ctx.local_path) {
            let index_status = self.get_index_health()?.status;
            let Some(remote_payload) = ctx.remote_bytes else {
                if ctx.report.remote_revision.is_some() {
                    return Err(CoreError::SyncConflictPayloadUnavailable);
                }
                if ctx.live_local_bytes.is_some() {
                    self.delete_synced_vault_shared_file_at(
                        ctx.local_path,
                        ctx.live_local_revision,
                    )?;
                }
                return Ok(ResolvedMutationOutcome {
                    conflict_copy_path: None,
                    effective_path: ctx.local_path.to_owned(),
                    entity_id: ctx.report.entity_id.clone(),
                    index_status,
                    relocated_from_path: None,
                    revision: None,
                });
            };
            let committed_revision = self.apply_synced_vault_shared_file_bytes(
                ctx.local_path,
                remote_payload,
                ctx.live_local_revision,
            )?;
            return Ok(ResolvedMutationOutcome {
                conflict_copy_path: None,
                effective_path: ctx.local_path.to_owned(),
                entity_id: ctx.report.entity_id.clone(),
                index_status,
                relocated_from_path: None,
                revision: Some(committed_revision.into_string()),
            });
        }

        let Some(remote_payload) = ctx.remote_bytes else {
            if ctx.report.remote_revision.is_some() {
                return Err(CoreError::SyncConflictPayloadUnavailable);
            }
            if ctx.live_local_bytes.is_some() {
                let mut coordinator = self.mutation_coordinator(MutationOrigin::Sync)?;
                let stats =
                    coordinator.delete_vault_file(ctx.local_path, ctx.live_local_revision)?;
                return Ok(ResolvedMutationOutcome {
                    conflict_copy_path: None,
                    effective_path: ctx.local_path.to_owned(),
                    entity_id: ctx.report.entity_id.clone(),
                    index_status: stats.index_status,
                    relocated_from_path: None,
                    revision: None,
                });
            }
            let index_status = self.get_index_health()?.status;
            return Ok(ResolvedMutationOutcome {
                conflict_copy_path: None,
                effective_path: ctx.local_path.to_owned(),
                entity_id: ctx.report.entity_id.clone(),
                index_status,
                relocated_from_path: None,
                revision: None,
            });
        };

        if is_anchored_local_delete_conflict(ctx.report, ctx.local_path) {
            if let Some(remote_path) = ctx.report.remote_path.as_deref() {
                let written = self.apply_sync_write(remote_path, remote_payload, None)?;
                return Ok(ResolvedMutationOutcome {
                    conflict_copy_path: None,
                    effective_path: written.relative_path,
                    entity_id: written.entity_id,
                    index_status: written.index_status,
                    relocated_from_path: None,
                    revision: Some(written.revision.into_string()),
                });
            }
        }

        let target_path = match ctx.report.kind {
            ConflictKind::PathConflict | ConflictKind::DuplicateEntityId => ctx
                .report
                .remote_path
                .as_deref()
                .unwrap_or(&ctx.report.relative_path),
            _ => match ctx.report.remote_path.as_deref() {
                Some(remote_path) if remote_path != ctx.local_path => {
                    let baseline = self
                        .sync_store()?
                        .load_baseline_state()
                        .map_err(SyncError::into_core_error)?;
                    let local_owned = |candidate: &str| {
                        baseline.entries.get(candidate).is_some_and(|entry| {
                            entry.resolved_remote_path.is_none()
                                && match ctx.report.entity_id.as_deref() {
                                    Some(entity_id) => {
                                        entry.entity_id.as_deref() == Some(entity_id)
                                    }
                                    None => true,
                                }
                        })
                    };
                    let remote_available = baseline.entries.get(remote_path).is_none_or(|entry| {
                        match ctx.report.entity_id.as_deref() {
                            Some(entity_id) => entry.entity_id.as_deref() == Some(entity_id),
                            None => false,
                        }
                    });
                    if (local_owned(ctx.local_path) || local_owned(&ctx.report.relative_path))
                        && remote_available
                    {
                        remote_path
                    } else {
                        ctx.local_path
                    }
                }
                _ => ctx.local_path,
            },
        };

        if target_path != ctx.local_path && ctx.live_local_bytes.is_some() {
            self.preflight_keep_remote_target(ctx.local_path, target_path, remote_payload)?;
            if ctx.report.kind != ConflictKind::DuplicateEntityId {
                if let Some(ref entity_id) = ctx.report.entity_id {
                    let moved = self.apply_sync_move_entity(
                        entity_id,
                        target_path,
                        ctx.live_local_revision,
                    )?;
                    let moved_rev = Revision::from_bytes(moved.raw_nom.as_bytes());
                    if moved.raw_nom.as_bytes() == remote_payload {
                        return Ok(ResolvedMutationOutcome {
                            conflict_copy_path: None,
                            effective_path: moved.relative_path,
                            entity_id: Some(moved.file.entity.id),
                            index_status: moved.index_status,
                            relocated_from_path: None,
                            revision: Some(moved_rev.into_string()),
                        });
                    }
                    let written = match self.apply_sync_write(
                        target_path,
                        remote_payload,
                        Some(&moved_rev),
                    ) {
                        Ok(outcome) => outcome,
                        Err(write_error) => {
                            let _ = self.apply_sync_move_entity(
                                &moved.file.entity.id,
                                ctx.local_path,
                                Some(&moved_rev),
                            );
                            return Err(write_error);
                        }
                    };
                    return Ok(ResolvedMutationOutcome {
                        conflict_copy_path: None,
                        effective_path: written.relative_path,
                        entity_id: written.entity_id,
                        index_status: written.index_status,
                        relocated_from_path: None,
                        revision: Some(written.revision.into_string()),
                    });
                }
            }
            self.apply_sync_delete_file(ctx.local_path, ctx.live_local_revision)?;
            let written = match self.apply_sync_write(target_path, remote_payload, None) {
                Ok(outcome) => outcome,
                Err(write_error) => {
                    if let Some(local_bytes) = ctx.live_local_bytes {
                        let _ = self.apply_sync_write(ctx.local_path, local_bytes, None);
                    }
                    return Err(write_error);
                }
            };
            return Ok(ResolvedMutationOutcome {
                conflict_copy_path: None,
                effective_path: written.relative_path,
                entity_id: written.entity_id,
                index_status: written.index_status,
                relocated_from_path: None,
                revision: Some(written.revision.into_string()),
            });
        }

        if ctx.report.kind == ConflictKind::PathConflict
            && target_path == ctx.local_path
            && has_nom_extension(target_path)
        {
            if let Some((remote_entity_id, old_path)) =
                self.find_same_path_remote_move_source(target_path, remote_payload)?
            {
                return self.execute_keep_remote_same_path_relocation(
                    ctx,
                    target_path,
                    &remote_entity_id,
                    &old_path,
                    remote_payload,
                );
            }
        }

        let written =
            self.apply_sync_write(target_path, remote_payload, ctx.live_local_revision)?;
        Ok(ResolvedMutationOutcome {
            conflict_copy_path: None,
            effective_path: written.relative_path,
            entity_id: written.entity_id,
            index_status: written.index_status,
            relocated_from_path: None,
            revision: Some(written.revision.into_string()),
        })
    }

    /// Executes `ApplyManualMerge` with full Stage 1 Layer 1 `NOM Base 1.0.0` + Layer 2 ruleset validation.
    pub(super) fn execute_manual_merge(
        &mut self,
        ctx: &ConflictExecutionContext<'_>,
        request: &ResolveSyncConflictRequest,
    ) -> Result<ResolvedMutationOutcome, CoreError> {
        if is_anchored_local_delete_conflict(ctx.report, ctx.local_path) {
            return Err(CoreError::SyncConflictInvalidInput);
        }
        let merged_source = match (&request.merged_content, &request.block_resolutions) {
            (Some(raw), _) => {
                if raw.contains('\0') {
                    return Err(CoreError::SyncConflictInvalidInput);
                }
                if has_nom_extension(ctx.local_path) {
                    let parsed = parse_nom_base_str(raw)?;
                    if let Some(ref expected_entity_id) = ctx.report.entity_id {
                        let may_change_entity_id = matches!(
                            ctx.report.kind,
                            ConflictKind::EntityMismatch | ConflictKind::DuplicateEntityId
                        );
                        let matches_live_local_same_path_conflict = ctx.report.kind
                            == ConflictKind::PathConflict
                            && ctx.report.relative_path == ctx.local_path
                            && ctx
                                .live_local_bytes
                                .and_then(|bytes| std::str::from_utf8(bytes).ok())
                                .and_then(|text| parse_nom_base_str(text).ok())
                                .is_some_and(|local_file| local_file.entity.id == parsed.entity.id);
                        if !may_change_entity_id
                            && parsed.entity.id != *expected_entity_id
                            && !matches_live_local_same_path_conflict
                        {
                            return Err(CoreError::EntityIdMismatch);
                        }
                    }
                    let peer = if ctx.report.kind == ConflictKind::CorruptRemoteFile {
                        None
                    } else {
                        ctx.remote_bytes
                    };
                    stamp_nom_monotonically(
                        raw.as_bytes(),
                        peer,
                        &ctx.report.block_ids,
                        ctx.now_utc,
                        ctx.tab_width,
                    )?
                } else {
                    raw.clone()
                }
            }
            (None, Some(choices)) => {
                if !has_nom_extension(ctx.local_path) {
                    return Err(CoreError::SyncConflictInvalidInput);
                }
                let local_payload = ctx
                    .live_local_bytes
                    .ok_or(CoreError::SyncConflictInvalidInput)?;
                let remote_payload = ctx
                    .remote_bytes
                    .ok_or(CoreError::SyncConflictPayloadUnavailable)?;
                apply_nom_block_resolutions_with_baseline(
                    ctx.base_bytes,
                    local_payload,
                    remote_payload,
                    choices,
                    ctx.now_utc,
                    ctx.retention_days,
                    ctx.tab_width,
                )?
            }
            (None, None) => return Err(CoreError::SyncConflictInvalidInput),
        };

        if is_allowed_shared_settings_remote_path(ctx.local_path) {
            let committed_revision = self.apply_synced_vault_shared_file_bytes(
                ctx.local_path,
                merged_source.as_bytes(),
                ctx.live_local_revision,
            )?;
            let index_status = self.get_index_health()?.status;
            return Ok(ResolvedMutationOutcome {
                conflict_copy_path: None,
                effective_path: ctx.local_path.to_owned(),
                entity_id: ctx.report.entity_id.clone(),
                index_status,
                relocated_from_path: None,
                revision: Some(committed_revision.into_string()),
            });
        }

        let mut coordinator = self.mutation_coordinator(MutationOrigin::Sync)?;
        let written = coordinator.apply_sync_conflict_resolution_write(
            ctx.local_path,
            merged_source.as_bytes(),
            ctx.live_local_revision,
        )?;
        Ok(ResolvedMutationOutcome {
            conflict_copy_path: None,
            effective_path: written.relative_path,
            entity_id: written.entity_id,
            index_status: written.index_status,
            relocated_from_path: None,
            revision: Some(written.revision.into_string()),
        })
    }

    /// Relocates a baseline-tracked local source entity `old_path` onto an occupied same-path
    /// `PathConflict` target `target_path` for `KeepRemote`, rolling back atomically on error.
    fn execute_keep_remote_same_path_relocation(
        &mut self,
        context: &ConflictExecutionContext<'_>,
        target_path: &str,
        remote_entity_id: &str,
        old_path: &str,
        remote_payload: &[u8],
    ) -> Result<ResolvedMutationOutcome, CoreError> {
        let _ = RelativeVaultPath::parse(target_path)?;
        let _ = RelativeNomPath::parse(target_path)?;
        let Some(old_live_bytes) = read_optional_vault_bytes(self, old_path)? else {
            return Err(CoreError::FileNotFound);
        };
        let old_live_revision = Revision::from_bytes(&old_live_bytes);

        if context.live_local_bytes.is_some() {
            self.apply_sync_delete_file(context.local_path, context.live_local_revision)?;
        }
        let moved = match self.apply_sync_move_entity_from(
            remote_entity_id,
            old_path,
            target_path,
            Some(&old_live_revision),
        ) {
            Ok(detail) => detail,
            Err(move_error) => {
                if let Some(local_bytes) = context.live_local_bytes {
                    let _ = self.apply_sync_write(context.local_path, local_bytes, None);
                }
                return Err(move_error);
            }
        };
        let moved_revision = Revision::from_bytes(moved.raw_nom.as_bytes());
        if moved.raw_nom.as_bytes() == remote_payload {
            return Ok(ResolvedMutationOutcome {
                conflict_copy_path: None,
                effective_path: moved.relative_path,
                entity_id: Some(moved.file.entity.id),
                index_status: moved.index_status,
                relocated_from_path: Some(old_path.to_owned()),
                revision: Some(moved_revision.into_string()),
            });
        }
        let written =
            match self.apply_sync_write(target_path, remote_payload, Some(&moved_revision)) {
                Ok(outcome) => outcome,
                Err(write_error) => {
                    let _ = self.apply_sync_move_entity_from(
                        &moved.file.entity.id,
                        target_path,
                        old_path,
                        Some(&moved_revision),
                    );
                    if let Some(local_bytes) = context.live_local_bytes {
                        let _ = self.apply_sync_write(context.local_path, local_bytes, None);
                    }
                    return Err(write_error);
                }
            };
        Ok(ResolvedMutationOutcome {
            conflict_copy_path: None,
            effective_path: written.relative_path,
            entity_id: written.entity_id,
            index_status: written.index_status,
            relocated_from_path: Some(old_path.to_owned()),
            revision: Some(written.revision.into_string()),
        })
    }

    /// Detects whether `remote_payload` for a same-path `.nom` `PathConflict` belongs to a
    /// baseline-tracked local entity still located at a distinct `old_path`.
    fn find_same_path_remote_move_source(
        &self,
        target_path: &str,
        remote_payload: &[u8],
    ) -> Result<Option<(String, String)>, CoreError> {
        if remote_payload.len() > MAX_FILE_BYTES {
            return Err(CoreError::NomFileTooLarge {
                length: remote_payload.len(),
                max_length: MAX_FILE_BYTES,
            });
        }
        let raw_source = std::str::from_utf8(remote_payload).map_err(|_| {
            CoreError::Io(IoError::new(
                ErrorKind::InvalidData,
                "Synchronized .nom payload is not valid UTF-8.",
            ))
        })?;
        let parsed = parse_nom_base_str(raw_source)?;
        let open_vault = self.vault_session.open_vault_ref()?;
        let old_path = match open_vault.index().find_relative_path(&parsed.entity.id) {
            Ok(Some(existing_path)) if existing_path.as_str() != target_path => {
                existing_path.as_str().to_owned()
            }
            Ok(_) | Err(CoreError::IndexDegraded) => return Ok(None),
            Err(error) => return Err(error),
        };
        let baseline = self
            .sync_store()?
            .load_baseline_state()
            .map_err(SyncError::into_core_error)?;
        let matches_baseline_source = baseline
            .entries
            .get(&old_path)
            .is_some_and(|entry| entry.entity_id.as_deref() == Some(parsed.entity.id.as_str()));
        if matches_baseline_source {
            Ok(Some((parsed.entity.id, old_path)))
        } else {
            Ok(None)
        }
    }

    /// Pre-validates `target_path` parent containment, non-existence (permitting leaf case-only
    /// renames of `local_path` itself on case-insensitive filesystems while rejecting distinct
    /// files, directories, and symlinks), and `remote_payload` bounds/Layer 1 `.nom` validity
    /// BEFORE deleting or moving `local_path` during a cross-path `KeepRemote` resolution.
    fn preflight_keep_remote_target(
        &self,
        local_path: &str,
        target_path: &str,
        remote_payload: &[u8],
    ) -> Result<(), CoreError> {
        let validated_local = RelativeVaultPath::parse(local_path)?;
        let validated_target = RelativeVaultPath::parse(target_path)?;
        let target_relative = validated_target.as_str();
        let open_vault = self.vault_session.open_vault_ref()?;
        let canonical_local = open_vault
            .files()
            .resolve_contained_file(&validated_local)?;
        open_vault.files().verify_move_target_preconditions(
            &canonical_local,
            validated_local.as_str(),
            target_relative,
        )?;
        if has_nom_extension(target_relative) {
            let _ = RelativeNomPath::parse(target_relative)?;
            if remote_payload.len() > MAX_FILE_BYTES {
                return Err(CoreError::NomFileTooLarge {
                    length: remote_payload.len(),
                    max_length: MAX_FILE_BYTES,
                });
            }
            let raw_source = std::str::from_utf8(remote_payload).map_err(|_| {
                CoreError::Io(IoError::new(
                    ErrorKind::InvalidData,
                    "Synchronized .nom payload is not valid UTF-8.",
                ))
            })?;
            let parsed = parse_nom_base_str(raw_source)?;
            match open_vault.index().find_relative_path(&parsed.entity.id) {
                Ok(Some(existing_path))
                    if existing_path.as_str() != target_relative
                        && existing_path.as_str() != local_path =>
                {
                    return Err(CoreError::DuplicateEntityId);
                }
                Ok(_) | Err(CoreError::IndexDegraded) => {}
                Err(error) => return Err(error),
            }
        } else if remote_payload.len() > MAX_VAULT_BINARY_BYTES {
            return Err(CoreError::Io(IoError::new(
                ErrorKind::InvalidInput,
                "Synchronized binary payload exceeds maximum vault binary size.",
            )));
        }
        Ok(())
    }
}

/// Reads bounded bytes from a local vault file if present, returning `Ok(None)` when missing.
pub(super) fn read_optional_vault_bytes(
    core: &CoreApi,
    relative_path: &str,
) -> Result<Option<Vec<u8>>, CoreError> {
    if is_allowed_shared_settings_remote_path(relative_path) {
        return core.read_vault_shared_file_bytes(relative_path);
    }
    match core.resolve_vault_file_handle(relative_path) {
        Ok(handle) => handle.read_bounded_bytes().map(Some),
        Err(CoreError::FileNotFound) => Ok(None),
        Err(error) => Err(error),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::os::unix::fs::symlink;
    use std::process;
    use std::sync::atomic::{AtomicU64, Ordering};

    use crate::nom::CreateEntityRequest;
    use crate::runtime::RuntimeMode;

    use super::*;

    static SYNC_API_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    #[test]
    fn preflight_keep_remote_target_allows_case_only_same_file_and_rejects_distinct_and_symlinks() {
        let sequence = SYNC_API_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let root = std::env::temp_dir().join(format!(
            "stratomicon-sync-api-preflight-{}-{sequence}",
            process::id()
        ));
        let _ = fs::remove_dir_all(&root);
        let vault_dir = root.join("vault");
        let app_dir = root.join("app");
        fs::create_dir_all(&vault_dir).expect("create vault dir");
        fs::create_dir_all(&app_dir).expect("create app dir");

        let mut core = CoreApi::new(RuntimeMode::LocalVault);
        let _ = core
            .configure_settings_path(&app_dir.join("settings.json"))
            .expect("configure settings path");
        let _ = core
            .open_vault(vault_dir.to_str().expect("utf8 vault path"), false)
            .expect("open vault");

        let created = core
            .create_entity(&CreateEntityRequest {
                attributes: BTreeMap::new(),
                blocks: Vec::new(),
                directive: "document".to_owned(),
                fields: Vec::new(),
                relative_path: Some("notes/plan.nom".to_owned()),
                title: String::new(),
            })
            .expect("create notes/plan.nom");
        let payload = created.raw_nom.as_bytes();

        // Simulate NTFS / Android FUSE case-insensitive lookup via same-inode hard link.
        fs::hard_link(
            vault_dir.join("notes/plan.nom"),
            vault_dir.join("notes/Plan.nom"),
        )
        .expect("hard-link simulated case alias");

        // On case-sensitive Unix (simulation off), coexisting hard link must still fail.
        let sensitive_result =
            core.preflight_keep_remote_target("notes/plan.nom", "notes/Plan.nom", payload);
        assert!(
            matches!(sensitive_result, Err(CoreError::TargetPathExists)),
            "coexisting hard link on case-sensitive Unix must fail with TargetPathExists, got {sensitive_result:?}"
        );

        // Under simulated case-insensitive mount (NTFS / Android FUSE), same-file case-only rename must pass.
        core.vault_session
            .open_vault_ref()
            .expect("open vault")
            .files()
            .set_simulate_case_insensitive_mount(true);
        let case_insensitive_result =
            core.preflight_keep_remote_target("notes/plan.nom", "notes/Plan.nom", payload);
        assert!(
            case_insensitive_result.is_ok(),
            "case-only rename of same physical file must pass preflight on case-insensitive mounts, got {case_insensitive_result:?}"
        );

        // Distinct files, directories, and symlinks must remain rejected.
        fs::write(vault_dir.join("notes/Other.nom"), payload).expect("write distinct file");
        let distinct_result =
            core.preflight_keep_remote_target("notes/plan.nom", "notes/Other.nom", payload);
        assert!(
            matches!(distinct_result, Err(CoreError::TargetPathExists)),
            "distinct file must fail with TargetPathExists, got {distinct_result:?}"
        );

        fs::create_dir_all(vault_dir.join("notes/Folder.nom")).expect("create colliding dir");
        let directory_result =
            core.preflight_keep_remote_target("notes/plan.nom", "notes/Folder.nom", payload);
        assert!(
            matches!(directory_result, Err(CoreError::TargetPathExists)),
            "directory at target_path must fail with TargetPathExists, got {directory_result:?}"
        );

        let outside = root.join("outside.nom");
        fs::write(&outside, payload).expect("write outside file");
        symlink(&outside, vault_dir.join("notes/Link.nom")).expect("create target symlink");
        let symlink_result =
            core.preflight_keep_remote_target("notes/plan.nom", "notes/Link.nom", payload);
        assert!(
            matches!(symlink_result, Err(CoreError::InvalidRelativeVaultPath)),
            "symlink target must fail with InvalidRelativeVaultPath, got {symlink_result:?}"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
