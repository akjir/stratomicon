// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade for durable synchronization store inspection, conflict detail
//! retrieval, OCC-protected conflict resolution through [`crate::mutation::MutationCoordinator`],
//! plugin sync hook invocation, and `MutationOrigin::Sync` coordinator write helpers.
//!
//! Strictly imports only leaf `crate::sync::{conflict, error, remote, resolution, store}` modules
//! (never `sync::engine` or `sync::mod`) to preserve `stratomicon-core`'s acyclic module DAG.

use std::collections::BTreeMap;

use stratomicon_library::nom_base::{parse_nom_base_str, FileNode};
use stratomicon_library::NomUtcTimestamp;
use stratomicon_plugin::{
    has_nom_extension, PluginSyncReconcileRequest, ResolvedSyncRules, SyncDecision,
};

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::events::{CoreEvent, MutationSource};
use crate::index_health::IndexHealthStatus;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::mutation::{MutationOrigin, SyncWriteOutcome};
use crate::nom::EntityDetail;
use crate::revision::Revision;
use crate::sync::conflict::{ConflictKind, SyncConflictReport, SyncStatusSnapshot};
use crate::sync::error::SyncError;
use crate::sync::remote::RemoteEtag;
use crate::sync::resolution::{
    allowed_strategies_for_conflict, apply_nom_block_resolutions, build_side_snapshot,
    build_unique_conflict_copy_path, compute_nom_block_diffs, is_valid_conflict_id,
    revision_matches_bytes, stamp_nom_monotonically, ResolveSyncConflictRequest,
    SyncConflictDetail, SyncConflictResolutionResult, SyncConflictResolutionStrategy,
};
use crate::sync::store::{PersistentBaselineEntry, SyncLocalStore};

/// Committed disk/index outcome produced by one conflict resolution strategy before baseline/store cleanup.
struct ResolvedMutationOutcome {
    conflict_copy_path: Option<String>,
    effective_path: String,
    entity_id: Option<String>,
    index_status: IndexHealthStatus,
    revision: Option<String>,
}

/// Shared verified inputs for executing one conflict resolution strategy.
struct ConflictExecutionContext<'a> {
    live_local_bytes: Option<&'a [u8]>,
    live_local_revision: Option<&'a Revision>,
    local_path: &'a str,
    now_utc: NomUtcTimestamp,
    remote_bytes: Option<&'a [u8]>,
    report: &'a SyncConflictReport,
    tab_width: usize,
}

impl CoreApi {
    /// Removes one resolved synchronization conflict by `conflict_id` from `.stratomicon/sync/conflicts.json`
    /// and emits [`CoreEvent::SyncConflictsChanged`] when a record was removed.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when no vault is open or updating the conflict store fails.
    pub fn clear_sync_conflict(&mut self, conflict_id: &str) -> Result<bool, SyncError> {
        let (removed, remaining_ids) = {
            let store = self.sync_store()?;
            store.clear_conflict(conflict_id)?
        };
        if removed {
            self.emit_sync_conflicts_changed(remaining_ids);
        }
        Ok(removed)
    }

    /// Loads detailed base/local/remote snapshots, `.nom` per-block diffs, live local OCC revision,
    /// and allowed resolution strategies for one persisted synchronization conflict.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::SyncConflictInvalidInput`] on a malformed `conflict_id`,
    /// [`CoreError::SyncConflictNotFound`] when absent, [`CoreError::VaultNotOpen`] when no vault
    /// is open, or [`CoreError::SyncStoreCorrupt`] / [`CoreError::Io`] on storage failure.
    pub fn get_sync_conflict(&self, conflict_id: &str) -> Result<SyncConflictDetail, CoreError> {
        if !is_valid_conflict_id(conflict_id) {
            return Err(CoreError::SyncConflictInvalidInput);
        }
        let report = self
            .sync_store()?
            .get_conflict(conflict_id)
            .map_err(SyncError::into_core_error)?
            .ok_or(CoreError::SyncConflictNotFound)?;

        let local_path = effective_local_path(&report);
        let live_local_bytes = read_optional_vault_bytes(self, local_path)?;
        let current_local_exists = live_local_bytes.is_some();
        let current_local_revision = live_local_bytes
            .as_deref()
            .map(|bytes| Revision::from_bytes(bytes).into_string());
        let local_changed_since_detection = current_local_revision != report.local_revision;

        let store = self.sync_store()?;
        let base_bytes = resolve_conflict_side_bytes(
            store,
            report.base_revision.as_deref(),
            report.base_excerpt.as_deref(),
        )?;
        let stored_local_bytes = if live_local_bytes.is_some() {
            None
        } else {
            resolve_conflict_side_bytes(
                store,
                report.local_revision.as_deref(),
                report.local_excerpt.as_deref(),
            )?
        };
        let remote_bytes = resolve_conflict_side_bytes(
            store,
            report.remote_revision.as_deref(),
            report.remote_excerpt.as_deref(),
        )?;

        let effective_local_bytes = live_local_bytes
            .as_deref()
            .or(stored_local_bytes.as_deref());
        let base = build_side_snapshot(
            report.base_revision.is_some(),
            Some(report.relative_path.clone()),
            report.base_revision.clone(),
            base_bytes.as_deref(),
            report.base_excerpt.as_deref(),
        );
        let local = build_side_snapshot(
            current_local_exists,
            Some(local_path.to_owned()),
            current_local_revision
                .clone()
                .or_else(|| report.local_revision.clone()),
            effective_local_bytes,
            if current_local_exists {
                report.local_excerpt.as_deref()
            } else {
                None
            },
        );
        let remote_path = report
            .remote_path
            .clone()
            .unwrap_or_else(|| report.relative_path.clone());
        let remote = build_side_snapshot(
            report.remote_revision.is_some(),
            Some(remote_path),
            report.remote_revision.clone(),
            remote_bytes.as_deref(),
            report.remote_excerpt.as_deref(),
        );

        let is_nom = has_nom_extension(&report.relative_path);
        let is_binary =
            report.kind == ConflictKind::BinaryConflict || local.is_binary || remote.is_binary;
        let block_diffs = compute_nom_block_diffs(
            &report,
            base_bytes.as_deref(),
            effective_local_bytes,
            remote_bytes.as_deref(),
        );
        let allowed_strategies = allowed_strategies_for_conflict(
            &report,
            remote_bytes.is_some(),
            current_local_exists,
            is_binary,
        );

        Ok(SyncConflictDetail {
            allowed_strategies,
            base,
            block_diffs,
            current_local_exists,
            current_local_revision,
            is_binary,
            is_nom,
            local,
            local_changed_since_detection,
            remote,
            report,
        })
    }

    /// Returns an aggregate [`SyncStatusSnapshot`] for the currently open vault's local sync store
    /// enriched with vault-local `WebDAV` configuration and runtime run status.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when no vault is open or reading `.stratomicon/sync/` fails.
    pub fn get_sync_status(&self) -> Result<SyncStatusSnapshot, SyncError> {
        let base = self.sync_store()?.status_snapshot()?;
        self.enrich_sync_status(base).map_err(SyncError::Core)
    }

    /// Invokes an active plugin's byte-based `on_sync_conflict` hook under active trust/WASM policy.
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::Plugin`] when the plugin is missing, inactive, lacks `sync:rules`,
    /// lacks WASM approval, or sandboxed execution fails.
    pub fn invoke_plugin_sync_hook(
        &self,
        plugin_id: &str,
        request: PluginSyncReconcileRequest<'_>,
    ) -> Result<SyncDecision, CoreError> {
        self.plugins.reconcile_via_plugin(plugin_id, request)
    }

    /// Lists all unresolved [`SyncConflictReport`] records stored in `.stratomicon/sync/conflicts.json`.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when no vault is open or reading `.stratomicon/sync/conflicts.json` fails.
    pub fn list_sync_conflicts(&self) -> Result<Vec<SyncConflictReport>, SyncError> {
        let store = self.sync_store()?;
        store.list_conflicts()
    }

    /// Resolves one persisted synchronization conflict atomically through
    /// `MutationCoordinator` with strict OCC verification, updates local
    /// baseline state, removes the conflict from `.stratomicon/sync/conflicts.json`, and emits
    /// [`CoreEvent::SyncConflictsChanged`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::SyncConflictNotFound`] when `conflict_id` does not exist,
    /// [`CoreError::RevisionConflict`] when the local file changed concurrently,
    /// [`CoreError::SchemaValidationFailed`] / [`CoreError::NomBase`] when a manual `.nom` merge
    /// violates Layer 1 or Layer 2 rules (leaving disk, index, and conflict store unchanged),
    /// [`CoreError::SyncConflictPayloadUnavailable`] when required lossless remote bytes are
    /// absent, or [`CoreError::SyncConflictInvalidInput`] when request arguments are invalid.
    pub fn resolve_sync_conflict(
        &mut self,
        request: &ResolveSyncConflictRequest,
    ) -> Result<SyncConflictResolutionResult, CoreError> {
        if !is_valid_conflict_id(&request.conflict_id) {
            return Err(CoreError::SyncConflictInvalidInput);
        }
        let report = self
            .sync_store()?
            .get_conflict(&request.conflict_id)
            .map_err(SyncError::into_core_error)?
            .ok_or(CoreError::SyncConflictNotFound)?;

        let local_path = effective_local_path(&report).to_owned();
        let live_local_bytes = read_optional_vault_bytes(self, &local_path)?;
        let live_local_revision = live_local_bytes.as_deref().map(Revision::from_bytes);
        verify_conflict_occ(
            &local_path,
            request.expected_revision.as_deref(),
            live_local_revision.as_ref(),
        )?;

        let remote_bytes = {
            let store = self.sync_store()?;
            resolve_conflict_side_bytes(
                store,
                report.remote_revision.as_deref(),
                report.remote_excerpt.as_deref(),
            )?
        };
        let is_binary = detect_binary_conflict(
            &report,
            live_local_bytes.as_deref(),
            remote_bytes.as_deref(),
        );
        let allowed = allowed_strategies_for_conflict(
            &report,
            remote_bytes.is_some(),
            live_local_bytes.is_some(),
            is_binary,
        );
        if !allowed.contains(&request.strategy) {
            let missing_remote_payload = matches!(
                request.strategy,
                SyncConflictResolutionStrategy::KeepRemote
                    | SyncConflictResolutionStrategy::KeepBoth
            ) && report.remote_revision.is_some()
                && remote_bytes.is_none()
                && report.kind != ConflictKind::CorruptRemoteFile;
            return Err(if missing_remote_payload {
                CoreError::SyncConflictPayloadUnavailable
            } else {
                CoreError::SyncConflictInvalidInput
            });
        }

        let tab_width = self.config.editor_format_options().tab_width;
        let now_utc = self.now_utc();
        let execution = ConflictExecutionContext {
            live_local_bytes: live_local_bytes.as_deref(),
            live_local_revision: live_local_revision.as_ref(),
            local_path: &local_path,
            now_utc,
            remote_bytes: remote_bytes.as_deref(),
            report: &report,
            tab_width,
        };
        let outcome = match request.strategy {
            SyncConflictResolutionStrategy::KeepLocal => self.execute_keep_local(&execution)?,
            SyncConflictResolutionStrategy::KeepRemote => self.execute_keep_remote(&execution)?,
            SyncConflictResolutionStrategy::ApplyManualMerge => {
                self.execute_manual_merge(&execution, request)?
            }
            SyncConflictResolutionStrategy::KeepBoth => self.execute_keep_both(&execution)?,
        };

        self.update_baseline_after_resolution(
            &report,
            request.strategy,
            &outcome,
            remote_bytes.as_deref(),
            now_utc,
        )?;

        let (_, remaining_ids) = {
            let store = self.sync_store()?;
            store
                .clear_conflict(&request.conflict_id)
                .map_err(SyncError::into_core_error)?
        };
        let remaining_conflict_count = remaining_ids.len();
        self.emit_sync_conflicts_changed(remaining_ids);

        let mut log_fields = BTreeMap::new();
        log_fields.insert("conflict_id".to_owned(), request.conflict_id.clone());
        log_fields.insert("strategy".to_owned(), request.strategy.as_str().to_owned());
        log_fields.insert("path".to_owned(), outcome.effective_path.clone());
        if let Some(ref copy_path) = outcome.conflict_copy_path {
            log_fields.insert("conflict_copy_path".to_owned(), copy_path.clone());
        }
        self.record_sync_log(LogLevel::Info, "sync.conflict.resolved", None, &log_fields);

        Ok(SyncConflictResolutionResult {
            conflict_copy_path: outcome.conflict_copy_path,
            conflict_id: request.conflict_id.clone(),
            entity_id: outcome.entity_id,
            index_status: outcome.index_status,
            relative_path: outcome.effective_path,
            remaining_conflict_count,
            revision: outcome.revision,
            strategy: request.strategy,
        })
    }

    /// Deletes a local vault file through `MutationCoordinator` tagged with
    /// [`MutationOrigin::Sync`] and OCC `expected_revision`.
    pub(crate) fn apply_sync_delete_file(
        &mut self,
        relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<(), CoreError> {
        let mut coordinator = self.mutation_coordinator(MutationOrigin::Sync)?;
        let _ = coordinator.delete_vault_file(relative_path, expected_revision)?;
        Ok(())
    }

    /// Moves or renames an indexed `.nom` entity through [`crate::mutation::MutationCoordinator`]
    /// tagged with [`MutationOrigin::Sync`] and OCC `expected_revision`.
    pub(crate) fn apply_sync_move_entity(
        &mut self,
        entity_id: &str,
        new_relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<EntityDetail, CoreError> {
        let mut coordinator = self.mutation_coordinator(MutationOrigin::Sync)?;
        coordinator.move_entity(entity_id, new_relative_path, expected_revision)
    }

    /// Writes synchronized raw bytes to `relative_path` through [`crate::mutation::MutationCoordinator`]
    /// tagged with [`MutationOrigin::Sync`] and strict OCC `expected_revision`.
    pub(crate) fn apply_sync_write(
        &mut self,
        relative_path: &str,
        bytes: &[u8],
        expected_revision: Option<&Revision>,
    ) -> Result<SyncWriteOutcome, CoreError> {
        let mut coordinator = self.mutation_coordinator(MutationOrigin::Sync)?;
        coordinator.apply_sync_write(relative_path, bytes, expected_revision)
    }

    /// Emits [`CoreEvent::SyncConflictsChanged`] tagged with [`MutationSource::Sync`].
    pub(crate) fn emit_sync_conflicts_changed(&mut self, mut conflict_ids: Vec<String>) {
        conflict_ids.sort_unstable();
        conflict_ids.dedup();
        let unresolved_count = conflict_ids.len();
        let vault_epoch = self.vault_session.vault_epoch();
        self.events.emit_and_notify(
            vault_epoch,
            MutationSource::Sync,
            CoreEvent::SyncConflictsChanged {
                conflict_ids,
                unresolved_count,
            },
        );
    }

    /// Records a structured diagnostic log entry under [`LogSubsystem::Sync`].
    pub(crate) fn record_sync_log(
        &mut self,
        level: LogLevel,
        event: &str,
        detail: Option<&str>,
        fields: &BTreeMap<String, String>,
    ) {
        let source = LogSource::CoreSubsystem(LogSubsystem::Sync);
        let recorded = self
            .logging
            .store_mut()
            .record(level, &source, event, fields, detail);
        if recorded {
            let summary = self.logging.store_mut().summary_counts();
            let vault_epoch = self.vault_session.vault_epoch();
            self.events.emit_and_notify(
                vault_epoch,
                MutationSource::Sync,
                CoreEvent::LogsUpdated {
                    error_count: summary.error_count,
                    revision: summary.revision,
                    total_entries: summary.total_entries,
                    warning_count: summary.warning_count,
                },
            );
        }
    }

    /// Resolves declarative plugin sync rules (`sync_strategy`, `on_conflict`, owner plugin ID) for `path`.
    #[must_use]
    pub(crate) fn sync_rules_for_path(&self, normalized_path: &str) -> ResolvedSyncRules {
        self.plugins.sync_rules_for(normalized_path)
    }

    /// Borrows the open vault's encapsulated [`SyncLocalStore`].
    pub(crate) fn sync_store(&self) -> Result<&SyncLocalStore, CoreError> {
        Ok(self.vault_session.open_vault_ref()?.sync_store())
    }

    /// Executes `KeepLocal` through `MutationCoordinator`, advancing `.nom` revisions monotonically.
    fn execute_keep_local(
        &mut self,
        ctx: &ConflictExecutionContext<'_>,
    ) -> Result<ResolvedMutationOutcome, CoreError> {
        let Some(local_bytes) = ctx.live_local_bytes else {
            // Confirm local deletion (for example FileEditDeleteConflict deleted locally).
            let index_status = self.get_index_health()?.status;
            return Ok(ResolvedMutationOutcome {
                conflict_copy_path: None,
                effective_path: ctx.local_path.to_owned(),
                entity_id: ctx.report.entity_id.clone(),
                index_status,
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
                Err(_) => local_bytes.to_vec(),
            }
        } else {
            local_bytes.to_vec()
        };

        let write_outcome =
            self.apply_sync_write(ctx.local_path, &bytes_to_commit, ctx.live_local_revision)?;
        Ok(ResolvedMutationOutcome {
            conflict_copy_path: None,
            effective_path: write_outcome.relative_path,
            entity_id: write_outcome.entity_id,
            index_status: write_outcome.index_status,
            revision: Some(write_outcome.revision.into_string()),
        })
    }

    /// Executes `KeepRemote` through `MutationCoordinator` (applying remote bytes, path move, or remote deletion).
    fn execute_keep_remote(
        &mut self,
        ctx: &ConflictExecutionContext<'_>,
    ) -> Result<ResolvedMutationOutcome, CoreError> {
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
                    revision: None,
                });
            }
            let index_status = self.get_index_health()?.status;
            return Ok(ResolvedMutationOutcome {
                conflict_copy_path: None,
                effective_path: ctx.local_path.to_owned(),
                entity_id: ctx.report.entity_id.clone(),
                index_status,
                revision: None,
            });
        };

        let target_path = match ctx.report.kind {
            ConflictKind::PathConflict | ConflictKind::DuplicateEntityId => ctx
                .report
                .remote_path
                .as_deref()
                .unwrap_or(&ctx.report.relative_path),
            _ => ctx.report.relative_path.as_str(),
        };

        if target_path != ctx.local_path && ctx.live_local_bytes.is_some() {
            if self.resolve_vault_file_handle(target_path).is_ok() {
                return Err(CoreError::TargetPathExists);
            }
            if ctx.report.kind == ConflictKind::PathConflict {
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
                            revision: Some(moved_rev.into_string()),
                        });
                    }
                    let written =
                        self.apply_sync_write(target_path, remote_payload, Some(&moved_rev))?;
                    return Ok(ResolvedMutationOutcome {
                        conflict_copy_path: None,
                        effective_path: written.relative_path,
                        entity_id: written.entity_id,
                        index_status: written.index_status,
                        revision: Some(written.revision.into_string()),
                    });
                }
            }
            self.apply_sync_delete_file(ctx.local_path, ctx.live_local_revision)?;
            let written = self.apply_sync_write(target_path, remote_payload, None)?;
            return Ok(ResolvedMutationOutcome {
                conflict_copy_path: None,
                effective_path: written.relative_path,
                entity_id: written.entity_id,
                index_status: written.index_status,
                revision: Some(written.revision.into_string()),
            });
        }

        let written =
            self.apply_sync_write(target_path, remote_payload, ctx.live_local_revision)?;
        Ok(ResolvedMutationOutcome {
            conflict_copy_path: None,
            effective_path: written.relative_path,
            entity_id: written.entity_id,
            index_status: written.index_status,
            revision: Some(written.revision.into_string()),
        })
    }

    /// Executes `ApplyManualMerge` with full Stage 1 Layer 1 `NOM Base 1.0.0` + Layer 2 ruleset validation.
    fn execute_manual_merge(
        &mut self,
        ctx: &ConflictExecutionContext<'_>,
        request: &ResolveSyncConflictRequest,
    ) -> Result<ResolvedMutationOutcome, CoreError> {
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
                        if !may_change_entity_id && parsed.entity.id != *expected_entity_id {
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
                apply_nom_block_resolutions(
                    local_payload,
                    remote_payload,
                    choices,
                    ctx.now_utc,
                    ctx.tab_width,
                )?
            }
            (None, None) => return Err(CoreError::SyncConflictInvalidInput),
        };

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
            revision: Some(written.revision.into_string()),
        })
    }

    /// Executes `KeepBoth`, preserving local state and creating a lossless conflict copy for remote.
    fn execute_keep_both(
        &mut self,
        ctx: &ConflictExecutionContext<'_>,
    ) -> Result<ResolvedMutationOutcome, CoreError> {
        let remote_payload = ctx
            .remote_bytes
            .ok_or(CoreError::SyncConflictPayloadUnavailable)?;
        let preferred_remote_path = matches!(
            ctx.report.kind,
            ConflictKind::PathConflict | ConflictKind::DuplicateEntityId
        )
        .then_some(ctx.report.remote_path.as_deref())
        .flatten()
        .filter(|path| *path != ctx.local_path && self.resolve_vault_file_handle(path).is_err());

        let copy_path = match preferred_remote_path {
            Some(path) => path.to_owned(),
            None => build_unique_conflict_copy_path(ctx.local_path, remote_payload, |candidate| {
                self.resolve_vault_file_handle(candidate).is_ok()
            })?,
        };

        // First persist the deterministic conflict copy through MutationCoordinator (allocating
        // a fresh unique entity ID when copying a colliding .nom document).
        let copy_outcome = {
            let mut coordinator = self.mutation_coordinator(MutationOrigin::Sync)?;
            coordinator.apply_sync_conflict_copy_write(&copy_path, remote_payload, ctx.tab_width)?
        };

        // Keep the local version intact (stamping .nom monotonically so the next sync cycle
        // publishes the preserved local state cleanly without re-raising the same conflict).
        let (effective_path, entity_id, revision, index_status) =
            if let Some(local_bytes) = ctx.live_local_bytes {
                if has_nom_extension(ctx.local_path) {
                    let stamped = stamp_nom_monotonically(
                        local_bytes,
                        Some(remote_payload),
                        &ctx.report.block_ids,
                        ctx.now_utc,
                        ctx.tab_width,
                    )
                    .map_or_else(|_| local_bytes.to_vec(), String::into_bytes);
                    let local_write =
                        self.apply_sync_write(ctx.local_path, &stamped, ctx.live_local_revision)?;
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
                }
            } else {
                (
                    ctx.local_path.to_owned(),
                    copy_outcome.entity_id,
                    Some(copy_outcome.revision.into_string()),
                    copy_outcome.index_status,
                )
            };

        Ok(ResolvedMutationOutcome {
            conflict_copy_path: Some(copy_outcome.relative_path),
            effective_path,
            entity_id,
            index_status,
            revision,
        })
    }

    /// Updates `.stratomicon/sync/baseline.json` so subsequent sync cycles reflect the resolved decision.
    fn update_baseline_after_resolution(
        &mut self,
        report: &SyncConflictReport,
        strategy: SyncConflictResolutionStrategy,
        outcome: &ResolvedMutationOutcome,
        remote_bytes: Option<&[u8]>,
        now_utc: NomUtcTimestamp,
    ) -> Result<(), CoreError> {
        let store = self.sync_store()?;
        let mut baseline = store
            .load_baseline_state()
            .map_err(SyncError::into_core_error)?;
        let parsed_remote_etag = report.remote_etag.as_deref().and_then(RemoteEtag::new);
        let mut dirty = false;

        match strategy {
            SyncConflictResolutionStrategy::KeepRemote => {
                if report.relative_path != outcome.effective_path
                    && baseline.entries.remove(&report.relative_path).is_some()
                {
                    dirty = true;
                }
                if outcome.revision.is_none() {
                    if baseline.entries.remove(&outcome.effective_path).is_some() {
                        dirty = true;
                    }
                } else if let (Some(bytes), Some(etag)) = (remote_bytes, parsed_remote_etag) {
                    let digest = store
                        .write_baseline_blob(bytes)
                        .map_err(SyncError::into_core_error)?;
                    let previous = baseline.entries.get(&outcome.effective_path).cloned();
                    let (entity_id, entity_modified, max_block_modified) =
                        extract_nom_baseline_meta(&outcome.effective_path, bytes);
                    let mut entry = PersistentBaselineEntry {
                        byte_size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
                        entity_id,
                        entity_modified,
                        max_block_modified,
                        previous_remote_etags: Vec::new(),
                        relative_path: outcome.effective_path.clone(),
                        remote_etag: etag,
                        source_digest: digest,
                        sync_generation: baseline.last_sync_generation,
                        synced_at: now_utc,
                    };
                    if let Some(prev) = previous.as_ref() {
                        entry.inherit_prior_etags(prev);
                    }
                    baseline
                        .entries
                        .insert(outcome.effective_path.clone(), entry);
                    dirty = true;
                }
            }
            SyncConflictResolutionStrategy::KeepLocal
            | SyncConflictResolutionStrategy::ApplyManualMerge
            | SyncConflictResolutionStrategy::KeepBoth => {
                if (report.kind == ConflictKind::FileEditDeleteConflict
                    && report.remote_revision.is_none())
                    || (report.kind == ConflictKind::PathConflict
                        && report.relative_path != outcome.effective_path)
                {
                    if baseline.entries.remove(&report.relative_path).is_some() {
                        dirty = true;
                    }
                } else if let Some(etag) = parsed_remote_etag {
                    if let Some(entry) = baseline.entries.get_mut(&outcome.effective_path) {
                        if entry.remote_etag != etag {
                            let previous = entry.clone();
                            entry.remote_etag = etag;
                            entry.inherit_prior_etags(&previous);
                            dirty = true;
                        }
                    }
                }
            }
        }

        if dirty {
            let gc_warning = self
                .sync_store()?
                .save_baseline_state_reporting_gc_warning(&baseline)
                .map_err(SyncError::into_core_error)?;
            if let Some(warning) = gc_warning {
                self.record_sync_log(
                    LogLevel::Warn,
                    "sync.store.blob_gc_skipped",
                    Some(&warning),
                    &BTreeMap::new(),
                );
            }
        }
        Ok(())
    }
}

/// Returns the vault-relative local path governed by `report` (`local_path` for path/ID conflicts).
fn effective_local_path(report: &SyncConflictReport) -> &str {
    match report.kind {
        ConflictKind::PathConflict | ConflictKind::DuplicateEntityId => report
            .local_path
            .as_deref()
            .unwrap_or(&report.relative_path),
        _ => report.relative_path.as_str(),
    }
}

/// Resolves lossless side bytes from `.stratomicon/sync/blobs/` with exact-digest fallback to excerpt.
fn resolve_conflict_side_bytes(
    store: &SyncLocalStore,
    revision: Option<&str>,
    excerpt: Option<&str>,
) -> Result<Option<Vec<u8>>, CoreError> {
    let Some(rev) = revision else {
        return Ok(None);
    };
    if let Some(blob) = store
        .read_blob_by_revision(rev)
        .map_err(SyncError::into_core_error)?
    {
        return Ok(Some(blob));
    }
    if let Some(text) = excerpt {
        if revision_matches_bytes(rev, text.as_bytes()) {
            return Ok(Some(text.as_bytes().to_vec()));
        }
    }
    Ok(None)
}

/// Reads bounded bytes from a local vault file if present, returning `Ok(None)` when missing.
fn read_optional_vault_bytes(
    core: &CoreApi,
    relative_path: &str,
) -> Result<Option<Vec<u8>>, CoreError> {
    match core.resolve_vault_file_handle(relative_path) {
        Ok(handle) => handle.read_bounded_bytes().map(Some),
        Err(CoreError::FileNotFound) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Verifies caller-supplied `expected_revision` strictly against the live on-disk revision.
fn verify_conflict_occ(
    local_path: &str,
    expected_revision: Option<&str>,
    live_local_revision: Option<&Revision>,
) -> Result<(), CoreError> {
    let parsed_expected = match expected_revision {
        Some(raw) => Some(Revision::parse(raw)?),
        None => None,
    };
    match (parsed_expected, live_local_revision) {
        (Some(expected), Some(live)) if &expected == live => Ok(()),
        (None, None) => Ok(()),
        (expected, Some(live)) => Err(CoreError::RevisionConflict {
            current_revision: Some(live.as_str().to_owned()),
            expected_revision: expected.map_or_default(Revision::into_string),
            target: local_path.to_owned(),
        }),
        (Some(expected), None) => Err(CoreError::RevisionConflict {
            current_revision: None,
            expected_revision: expected.into_string(),
            target: local_path.to_owned(),
        }),
    }
}

/// Returns `true` when `report` or either available side payload represents opaque non-UTF-8 binary data.
fn detect_binary_conflict(
    report: &SyncConflictReport,
    local_bytes: Option<&[u8]>,
    remote_bytes: Option<&[u8]>,
) -> bool {
    if report.kind == ConflictKind::BinaryConflict {
        return true;
    }
    let local_binary = local_bytes.is_some_and(|bytes| std::str::from_utf8(bytes).is_err());
    let remote_binary = remote_bytes.is_some_and(|bytes| std::str::from_utf8(bytes).is_err());
    local_binary || remote_binary
}

/// Extracts optional `.nom` baseline metadata `(entity_id, entity_modified, max_block_modified)`.
fn extract_nom_baseline_meta(
    path: &str,
    bytes: &[u8],
) -> (
    Option<String>,
    Option<NomUtcTimestamp>,
    Option<NomUtcTimestamp>,
) {
    if !has_nom_extension(path) {
        return (None, None, None);
    }
    let Some(parsed) = std::str::from_utf8(bytes)
        .ok()
        .and_then(|source| parse_nom_base_str(source).ok())
    else {
        return (None, None, None);
    };
    let entity_id = Some(parsed.entity.id.clone());
    let entity_modified = Some(parsed.entity.modified);
    let max_block_modified = Some(compute_max_nom_ts(&parsed));
    (entity_id, entity_modified, max_block_modified)
}

/// Computes the highest UTC timestamp present in a parsed `.nom` [`FileNode`].
fn compute_max_nom_ts(file: &FileNode) -> NomUtcTimestamp {
    let mut highest = file.entity.modified;
    for block in &file.entity.blocks {
        if let Some(modified) = block.modified {
            if modified > highest {
                highest = modified;
            }
        }
    }
    for tombstone in &file.deleted {
        if tombstone.deleted_at > highest {
            highest = tombstone.deleted_at;
        }
    }
    highest
}
