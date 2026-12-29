// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade for durable synchronization store inspection, conflict detail
//! retrieval, OCC-protected conflict resolution through [`crate::mutation::MutationCoordinator`],
//! plugin sync hook invocation, and `MutationOrigin::Sync` coordinator write helpers.
//!
//! Strictly imports only leaf `crate::sync::{conflict, error, remote, resolution, store}` modules
//! (never `sync::engine` or `sync::mod`) to preserve `stratomicon-core`'s acyclic module DAG.

use std::collections::BTreeMap;
use std::io::{Error as IoError, ErrorKind};

use stratomicon_library::nom_base::model::MAX_FILE_BYTES;
use stratomicon_library::nom_base::{parse_nom_base_str, FileNode, NomBaseErrorCode};
use stratomicon_library::NomUtcTimestamp;
use stratomicon_plugin::{
    has_nom_extension, PluginSyncReconcileRequest, ResolvedSyncRules, SyncDecision, SyncRuleSpec,
    SyncStrategy,
};

use crate::api::CoreApi;
use crate::error::CoreError;
use crate::events::{CoreEvent, MutationSource};
use crate::index_health::IndexHealthStatus;
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::mutation::{MutationOrigin, SyncWriteOutcome};
use crate::nom::EntityDetail;
use crate::revision::Revision;
use crate::runtime::{RelativeNomPath, RelativeVaultPath};
use crate::services::EventLogSink;
use crate::storage::files::MAX_VAULT_BINARY_BYTES;
use crate::sync::conflict::{ConflictKind, SyncConflictReport, SyncStatusSnapshot};
use crate::sync::error::SyncError;
use crate::sync::remote::RemoteEtag;
use crate::sync::resolution::{
    allowed_strategies_for_conflict, apply_nom_block_resolutions_with_baseline,
    build_side_snapshot, build_unique_conflict_copy_path, compute_nom_block_diffs,
    is_anchored_local_delete_conflict, is_valid_conflict_id, revision_matches_bytes,
    stamp_nom_monotonically, ResolveSyncConflictRequest, SyncConflictDetail,
    SyncConflictResolutionResult, SyncConflictResolutionStrategy,
};
use crate::sync::store::{PersistentBaselineEntry, PersistentBaselineState, SyncLocalStore};

/// Committed disk/index outcome produced by one conflict resolution strategy before baseline/store cleanup.
struct ResolvedMutationOutcome {
    conflict_copy_path: Option<String>,
    effective_path: String,
    entity_id: Option<String>,
    index_status: IndexHealthStatus,
    relocated_from_path: Option<String>,
    revision: Option<String>,
}

/// Shared verified inputs for executing one conflict resolution strategy.
struct ConflictExecutionContext<'a> {
    base_bytes: Option<&'a [u8]>,
    live_local_bytes: Option<&'a [u8]>,
    live_local_revision: Option<&'a Revision>,
    local_path: &'a str,
    now_utc: NomUtcTimestamp,
    remote_bytes: Option<&'a [u8]>,
    report: &'a SyncConflictReport,
    retention_days: i64,
    tab_width: usize,
}

/// Shared inputs for updating baseline state after `KeepLocal`, `ApplyManualMerge`, or `KeepBoth`.
struct KeepLocalBaselineUpdate<'a> {
    now_utc: NomUtcTimestamp,
    outcome: &'a ResolvedMutationOutcome,
    parsed_remote_etag: Option<RemoteEtag>,
    remote_bytes: Option<&'a [u8]>,
    report: &'a SyncConflictReport,
    strategy: SyncConflictResolutionStrategy,
}

/// Shared inputs for recording a superseded remote baseline entry after conflict resolution.
struct SupersededRemoteBaselineInput<'a> {
    inherited_prior_entry: Option<&'a PersistentBaselineEntry>,
    local_entity_id: Option<&'a str>,
    now_utc: NomUtcTimestamp,
    path: &'a str,
    remote_bytes: Option<&'a [u8]>,
    remote_etag: RemoteEtag,
    remote_revision: Option<&'a str>,
    resolved_remote_path: Option<&'a str>,
}

impl CoreApi {
    /// Removes one resolved synchronization conflict by `conflict_id` from `.stratomicon/sync/conflicts.json`
    /// and emits [`CoreEvent::SyncConflictsChanged`] when a record was removed.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when no vault is open, a sync cycle is currently running
    /// ([`CoreError::SyncInProgress`]), or updating the conflict store fails.
    pub fn clear_sync_conflict(&mut self, conflict_id: &str) -> Result<bool, SyncError> {
        let exclusions = self
            .vault_session
            .open_vault_ref()?
            .files()
            .exclusions_arc();
        if self.sync_in_progress {
            return Err(SyncError::Core(CoreError::SyncInProgress));
        }
        let target_is_excluded = self
            .sync_store()?
            .get_conflict(conflict_id)?
            .is_some_and(|report| report.matches_exclusions(&exclusions));
        if target_is_excluded {
            return Ok(false);
        }
        let removed = {
            let store = self.sync_store()?;
            let (was_removed, _) = store.clear_conflict(conflict_id)?;
            was_removed
        };
        if removed {
            let remaining_ids = self.visible_sync_conflict_ids()?;
            let remaining_count = remaining_ids.len();
            self.emit_sync_conflicts_changed(remaining_ids);
            self.record_sync_log_lazy(LogLevel::Info, "sync.conflict.cleared", None, |fields| {
                fields.insert("conflict_id".to_owned(), conflict_id.to_owned());
                fields.insert("remaining_count".to_owned(), remaining_count.to_string());
            });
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
        let exclusions = self
            .vault_session
            .open_vault_ref()?
            .files()
            .exclusions_arc();
        let report = self
            .sync_store()?
            .get_conflict(conflict_id)
            .map_err(SyncError::into_core_error)?
            .filter(|candidate| !candidate.matches_exclusions(&exclusions))
            .ok_or(CoreError::SyncConflictNotFound)?;

        let local_path = effective_local_path(&report);
        let live_local_bytes = if is_anchored_local_delete_conflict(&report, local_path) {
            None
        } else {
            read_optional_vault_bytes(self, local_path)?
        };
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
        let exclusions = self
            .vault_session
            .open_vault_ref()?
            .files()
            .exclusions_arc();
        let base = self.sync_store()?.status_snapshot(&exclusions)?;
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
        let exclusions = self
            .vault_session
            .open_vault_ref()?
            .files()
            .exclusions_arc();
        let store = self.sync_store()?;
        let conflicts = store.list_conflicts()?;
        if exclusions.is_empty() {
            return Ok(conflicts);
        }
        Ok(conflicts
            .into_iter()
            .filter(|report| !report.matches_exclusions(&exclusions))
            .collect())
    }

    /// Resolves one persisted synchronization conflict atomically through
    /// `MutationCoordinator` with strict OCC verification, updates local
    /// baseline state, removes the conflict from `.stratomicon/sync/conflicts.json`, and emits
    /// [`CoreEvent::SyncConflictsChanged`].
    ///
    /// # Errors
    ///
    /// Returns [`CoreError::SyncConflictNotFound`] when `conflict_id` does not exist,
    /// [`CoreError::SyncInProgress`] when a sync cycle is actively running,
    /// [`CoreError::RevisionConflict`] when the local file changed concurrently,
    /// [`CoreError::SchemaValidationFailed`] / [`CoreError::NomBase`] when a manual `.nom` merge
    /// violates Layer 1 or Layer 2 rules (leaving disk, index, and conflict store unchanged),
    /// [`CoreError::SyncConflictPayloadUnavailable`] when required lossless remote bytes are
    /// absent, or [`CoreError::SyncConflictInvalidInput`] when request arguments are invalid.
    pub fn resolve_sync_conflict(
        &mut self,
        request: &ResolveSyncConflictRequest,
    ) -> Result<SyncConflictResolutionResult, CoreError> {
        match self.resolve_sync_conflict_inner(request) {
            Ok(result) => Ok(result),
            Err(error) => {
                self.record_sync_log_lazy(
                    LogLevel::Warn,
                    "sync.conflict.resolve_failed",
                    Some(error.public_message()),
                    |fields| {
                        fields.insert("conflict_id".to_owned(), request.conflict_id.clone());
                        fields.insert("strategy".to_owned(), request.strategy.as_str().to_owned());
                        fields.insert("error_code".to_owned(), error.code().to_owned());
                    },
                );
                Err(error)
            }
        }
    }

    /// Executes conflict resolution validation, OCC checks, strategy mutation, baseline updates, and store cleanup.
    fn resolve_sync_conflict_inner(
        &mut self,
        request: &ResolveSyncConflictRequest,
    ) -> Result<SyncConflictResolutionResult, CoreError> {
        if !is_valid_conflict_id(&request.conflict_id) {
            return Err(CoreError::SyncConflictInvalidInput);
        }
        let exclusions = self
            .vault_session
            .open_vault_ref()?
            .files()
            .exclusions_arc();
        if self.sync_in_progress {
            return Err(CoreError::SyncInProgress);
        }
        let report = self
            .sync_store()?
            .get_conflict(&request.conflict_id)
            .map_err(SyncError::into_core_error)?
            .filter(|candidate| !candidate.matches_exclusions(&exclusions))
            .ok_or(CoreError::SyncConflictNotFound)?;

        let local_path = effective_local_path(&report).to_owned();
        let live_local_bytes = if is_anchored_local_delete_conflict(&report, &local_path) {
            None
        } else {
            read_optional_vault_bytes(self, &local_path)?
        };
        let displaced_local_entity_id = live_local_bytes
            .as_deref()
            .and_then(|bytes| extract_nom_baseline_meta(&local_path, bytes).0);
        let live_local_revision = live_local_bytes.as_deref().map(Revision::from_bytes);
        verify_conflict_occ(
            &local_path,
            request.expected_revision.as_deref(),
            live_local_revision.as_ref(),
        )?;

        let (base_bytes, remote_bytes) = {
            let store = self.sync_store()?;
            let base = resolve_conflict_side_bytes(
                store,
                report.base_revision.as_deref(),
                report.base_excerpt.as_deref(),
            )?;
            let remote = resolve_conflict_side_bytes(
                store,
                report.remote_revision.as_deref(),
                report.remote_excerpt.as_deref(),
            )?;
            (base, remote)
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

        let retention_days = self.config.tombstone_retention_days();
        let tab_width = self.config.editor_format_options().tab_width;
        let now_utc = self.now_utc();
        let execution = ConflictExecutionContext {
            base_bytes: base_bytes.as_deref(),
            live_local_bytes: live_local_bytes.as_deref(),
            live_local_revision: live_local_revision.as_ref(),
            local_path: &local_path,
            now_utc,
            remote_bytes: remote_bytes.as_deref(),
            report: &report,
            retention_days,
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
            displaced_local_entity_id.as_deref(),
            remote_bytes.as_deref(),
            now_utc,
        )?;

        {
            let store = self.sync_store()?;
            let _ = store
                .clear_conflict(&request.conflict_id)
                .map_err(SyncError::into_core_error)?;
        }
        let remaining_ids = self
            .visible_sync_conflict_ids()
            .map_err(SyncError::into_core_error)?;
        let remaining_conflict_count = remaining_ids.len();
        self.emit_sync_conflicts_changed(remaining_ids);

        self.record_sync_log_lazy(LogLevel::Info, "sync.conflict.resolved", None, |fields| {
            fields.insert("conflict_id".to_owned(), request.conflict_id.clone());
            fields.insert("strategy".to_owned(), request.strategy.as_str().to_owned());
            fields.insert("path".to_owned(), outcome.effective_path.clone());
            if let Some(ref copy_path) = outcome.conflict_copy_path {
                fields.insert("conflict_copy_path".to_owned(), copy_path.clone());
            }
        });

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

    /// Moves or renames an indexed `.nom` entity only when it currently resolves to
    /// `expected_source_path`, tagged with [`MutationOrigin::Sync`] and OCC `expected_revision`.
    pub(crate) fn apply_sync_move_entity_from(
        &mut self,
        entity_id: &str,
        expected_source_path: &str,
        new_relative_path: &str,
        expected_revision: Option<&Revision>,
    ) -> Result<EntityDetail, CoreError> {
        let mut coordinator = self.mutation_coordinator(MutationOrigin::Sync)?;
        coordinator.move_entity_from(
            entity_id,
            expected_source_path,
            new_relative_path,
            expected_revision,
        )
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

    /// Records a structured diagnostic log entry under [`LogSubsystem::Sync`] lazily with zero
    /// allocations when diagnostic logging is disabled or filtered below `level`.
    pub(crate) fn record_sync_log_lazy<F>(
        &mut self,
        level: LogLevel,
        event: &str,
        detail: Option<&str>,
        build_fields: F,
    ) where
        F: FnOnce(&mut BTreeMap<String, String>),
    {
        let vault_epoch = self.vault_session.vault_epoch();
        let mut sink = EventLogSink::new(
            &mut self.events,
            self.logging.store_mut(),
            vault_epoch,
            MutationSource::Sync,
        );
        let _ = sink.record_log_lazy(
            level,
            &LogSource::CoreSubsystem(LogSubsystem::Sync),
            event,
            detail,
            build_fields,
        );
    }

    /// Emits [`CoreEvent::SyncConflictsChanged`] with visible conflict IDs when a vault has
    /// persisted sync conflicts and active path exclusions just changed.
    pub(crate) fn notify_visible_sync_conflicts_if_present(&mut self) {
        let Ok(exclusions) = self
            .vault_session
            .open_vault_ref()
            .map(|vault| vault.files().exclusions_arc())
        else {
            return;
        };
        let Ok(conflicts) = self
            .sync_store()
            .and_then(|store| store.list_conflicts().map_err(SyncError::into_core_error))
        else {
            return;
        };
        if conflicts.is_empty() {
            return;
        }
        let visible_ids: Vec<String> = conflicts
            .into_iter()
            .filter(|report| !report.matches_exclusions(&exclusions))
            .map(|report| report.conflict_id)
            .collect();
        self.emit_sync_conflicts_changed(visible_ids);
    }

    /// Resolves declarative plugin sync rules (`sync_strategy`, `on_conflict`, owner plugin ID) for `path`,
    /// enforcing vault-level path exclusions as [`SyncStrategy::Ignore`].
    #[must_use]
    pub(crate) fn sync_rules_for_path(&self, normalized_path: &str) -> ResolvedSyncRules {
        if self.is_path_excluded(normalized_path) {
            return ResolvedSyncRules {
                plugin_id: None,
                rules: SyncRuleSpec {
                    strategy: SyncStrategy::Ignore,
                    ..SyncRuleSpec::default_binary()
                },
            };
        }
        self.plugins.sync_rules_for(normalized_path)
    }

    /// Returns sorted conflict IDs for unresolved conflicts not hidden by active vault exclusions.
    pub(crate) fn visible_sync_conflict_ids(&self) -> Result<Vec<String>, SyncError> {
        Ok(self
            .list_sync_conflicts()?
            .into_iter()
            .map(|report| report.conflict_id)
            .collect())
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

    /// Executes `ApplyManualMerge` with full Stage 1 Layer 1 `NOM Base 1.0.0` + Layer 2 ruleset validation.
    fn execute_manual_merge(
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

    /// Executes `KeepBoth`, preserving local state and creating a lossless conflict copy for remote.
    fn execute_keep_both(
        &mut self,
        ctx: &ConflictExecutionContext<'_>,
    ) -> Result<ResolvedMutationOutcome, CoreError> {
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

    /// Updates `.stratomicon/sync/baseline.json` so subsequent sync cycles reflect the resolved decision.
    fn update_baseline_after_resolution(
        &mut self,
        report: &SyncConflictReport,
        strategy: SyncConflictResolutionStrategy,
        outcome: &ResolvedMutationOutcome,
        displaced_local_entity_id: Option<&str>,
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
                let target_entity_id = outcome.entity_id.as_deref().or(report.entity_id.as_deref());
                let remote_baseline_target: Option<(String, Option<String>)> = report
                    .remote_path
                    .as_deref()
                    .filter(|remote_path| *remote_path != outcome.effective_path)
                    .and_then(|remote_path| {
                        let direct_match = match target_entity_id {
                            Some(entity_id) => {
                                let remote_owned =
                                    baseline.entries.get(remote_path).is_some_and(|entry| {
                                        entry.entity_id.as_deref() == Some(entity_id)
                                    });
                                let effective_owned =
                                    baseline.entries.get(&outcome.effective_path).is_some_and(
                                        |entry| entry.entity_id.as_deref() == Some(entity_id),
                                    );
                                remote_owned && !effective_owned
                            }
                            None => {
                                baseline.entries.contains_key(remote_path)
                                    && !baseline.entries.contains_key(&outcome.effective_path)
                            }
                        };
                        if direct_match {
                            return Some((remote_path.to_owned(), None));
                        }
                        let entity_id = target_entity_id?;
                        let anchor_path = baseline
                            .entries
                            .iter()
                            .find(|(_, entry)| {
                                entry.entity_id.as_deref() == Some(entity_id)
                                    && entry.resolved_remote_path.as_deref() == Some(remote_path)
                            })
                            .map(|(path, _)| path.clone())?;
                        Some((anchor_path, Some(remote_path.to_owned())))
                    });

                if let Some((baseline_path, resolved_remote_path)) = remote_baseline_target {
                    // Local moved the file while remote stayed at `remote_path`; update the
                    // tracked baseline entry (direct or anchored) without creating a duplicate.
                    if let (Some(bytes), Some(etag)) = (remote_bytes, parsed_remote_etag) {
                        let digest = store
                            .write_baseline_blob(bytes)
                            .map_err(SyncError::into_core_error)?;
                        let previous = baseline.entries.get(&baseline_path).cloned();
                        let (entity_id, entity_modified, max_block_modified) =
                            extract_nom_baseline_meta(&baseline_path, bytes);
                        let mut entry = PersistentBaselineEntry {
                            byte_size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
                            entity_id,
                            entity_modified,
                            max_block_modified,
                            previous_remote_etags: Vec::new(),
                            relative_path: baseline_path.clone(),
                            remote_etag: etag,
                            resolved_remote_path,
                            source_digest: digest,
                            sync_generation: baseline.last_sync_generation,
                            synced_at: now_utc,
                        };
                        if let Some(prev) = previous.as_ref() {
                            entry.inherit_prior_etags(prev);
                        }
                        baseline.entries.insert(baseline_path, entry);
                        dirty = true;
                    }
                } else {
                    let removed_previous =
                        if let Some(ref relocated_from) = outcome.relocated_from_path {
                            baseline.entries.remove(relocated_from)
                        } else if report.relative_path == outcome.effective_path {
                            None
                        } else {
                            remove_matching_baseline_entry(
                                &mut baseline,
                                &report.relative_path,
                                report.entity_id.as_deref(),
                                false,
                            )
                        };
                    if removed_previous.is_some() {
                        dirty = true;
                    }
                    let local_entity_id_at_path = |relative_path: &str| {
                        read_optional_vault_bytes(self, relative_path)
                            .ok()
                            .flatten()
                            .and_then(|bytes| extract_nom_baseline_meta(relative_path, &bytes).0)
                    };
                    if reconcile_keep_remote_baseline_move_sources(
                        &mut baseline,
                        report,
                        outcome,
                        displaced_local_entity_id,
                        &local_entity_id_at_path,
                    ) {
                        dirty = true;
                    }
                    if outcome.revision.is_none() {
                        if remove_matching_baseline_entry(
                            &mut baseline,
                            &outcome.effective_path,
                            report.entity_id.as_deref(),
                            true,
                        )
                        .is_some()
                        {
                            dirty = true;
                        }
                    } else if let (Some(bytes), Some(etag)) = (remote_bytes, parsed_remote_etag) {
                        let digest = store
                            .write_baseline_blob(bytes)
                            .map_err(SyncError::into_core_error)?;
                        let (entity_id, entity_modified, max_block_modified) =
                            extract_nom_baseline_meta(&outcome.effective_path, bytes);
                        let target_owned_by_other = entity_id.as_deref().is_some()
                            && baseline
                                .entries
                                .get(&outcome.effective_path)
                                .is_some_and(|existing| existing.entity_id != entity_id);
                        let (insert_path, resolved_remote_path, mut previous) =
                            if target_owned_by_other
                                && report.relative_path != outcome.effective_path
                                && baseline
                                    .entries
                                    .get(&report.relative_path)
                                    .is_none_or(|existing| existing.entity_id == entity_id)
                            {
                                let prior = baseline
                                    .entries
                                    .get(&report.relative_path)
                                    .cloned()
                                    .or(removed_previous);
                                (
                                    report.relative_path.clone(),
                                    Some(outcome.effective_path.clone()),
                                    prior,
                                )
                            } else {
                                let existing_same = baseline
                                    .entries
                                    .get(&outcome.effective_path)
                                    .filter(|existing| {
                                        entity_id.is_none() || existing.entity_id == entity_id
                                    })
                                    .cloned();
                                (
                                    outcome.effective_path.clone(),
                                    None,
                                    existing_same.or(removed_previous),
                                )
                            };
                        if report.kind != ConflictKind::DuplicateEntityId {
                            if let Some(ref tracked_id) = entity_id {
                                let (_, inherited_dup) = reconcile_duplicate_entity_baselines(
                                    &mut baseline,
                                    tracked_id,
                                    &insert_path,
                                    &local_entity_id_at_path,
                                );
                                if previous.is_none() {
                                    previous = inherited_dup;
                                }
                            }
                        }
                        let mut entry = PersistentBaselineEntry {
                            byte_size: u64::try_from(bytes.len()).unwrap_or(u64::MAX),
                            entity_id,
                            entity_modified,
                            max_block_modified,
                            previous_remote_etags: Vec::new(),
                            relative_path: insert_path.clone(),
                            remote_etag: etag,
                            resolved_remote_path,
                            source_digest: digest,
                            sync_generation: baseline.last_sync_generation,
                            synced_at: now_utc,
                        };
                        if let Some(prev) = previous.as_ref() {
                            entry.inherit_prior_etags(prev);
                        }
                        baseline.entries.insert(insert_path, entry);
                        dirty = true;
                    }
                }
            }
            SyncConflictResolutionStrategy::KeepLocal
            | SyncConflictResolutionStrategy::ApplyManualMerge
            | SyncConflictResolutionStrategy::KeepBoth => {
                dirty = update_baseline_after_keep_local_or_merge(
                    store,
                    &mut baseline,
                    KeepLocalBaselineUpdate {
                        now_utc,
                        outcome,
                        parsed_remote_etag,
                        remote_bytes,
                        report,
                        strategy,
                    },
                    |relative_path| {
                        read_optional_vault_bytes(self, relative_path)
                            .ok()
                            .flatten()
                            .and_then(|bytes| extract_nom_baseline_meta(relative_path, &bytes).0)
                    },
                )?;
            }
        }

        if dirty {
            let gc_warning = self
                .sync_store()?
                .save_baseline_state_reporting_gc_warning(&baseline)
                .map_err(SyncError::into_core_error)?;
            if let Some(warning) = gc_warning {
                self.record_sync_log_lazy(
                    LogLevel::Warn,
                    "sync.store.blob_gc_skipped",
                    Some(&warning),
                    |_| {},
                );
            }
        }
        Ok(())
    }
}

/// Updates `baseline` after `KeepLocal`, `ApplyManualMerge`, or `KeepBoth`, returning `true` when
/// `baseline` changed and must be persisted.
fn update_baseline_after_keep_local_or_merge(
    store: &SyncLocalStore,
    baseline: &mut PersistentBaselineState,
    update: KeepLocalBaselineUpdate<'_>,
    local_entity_id_at_path: impl Fn(&str) -> Option<String>,
) -> Result<bool, CoreError> {
    let KeepLocalBaselineUpdate {
        now_utc,
        outcome,
        parsed_remote_etag,
        remote_bytes,
        report,
        strategy,
    } = update;
    let remote_target_path = report
        .remote_path
        .as_deref()
        .unwrap_or(&report.relative_path);

    if matches!(
        report.kind,
        ConflictKind::FileEditDeleteConflict | ConflictKind::SyncGenerationRollback
    ) && report.remote_revision.is_none()
    {
        return Ok(remove_matching_baseline_entry(
            baseline,
            &report.relative_path,
            report.entity_id.as_deref(),
            true,
        )
        .is_some());
    }

    let is_cross_path_conflict = report.kind == ConflictKind::DuplicateEntityId
        || (report.kind == ConflictKind::PathConflict
            && report.relative_path != outcome.effective_path);
    if is_cross_path_conflict {
        let target_entity_id = outcome.entity_id.as_deref().or(report.entity_id.as_deref());
        let remote_path_owned_by_other = report.kind == ConflictKind::PathConflict
            && target_entity_id.is_some()
            && baseline
                .entries
                .get(remote_target_path)
                .is_some_and(|entry| entry.entity_id.as_deref() != target_entity_id);
        if remote_path_owned_by_other {
            // Preserve the unrelated entity's baseline at `remote_target_path` so peer deletions
            // and sibling move conflicts stay intact; keep this entity anchored at
            // `report.relative_path` with `resolved_remote_path` pointing to `remote_target_path`.
            let Some(etag) = parsed_remote_etag else {
                return Ok(false);
            };
            let tracked_local_entity_id =
                outcome.revision.as_ref().and(outcome.entity_id.as_deref());
            let seeded = seed_superseded_remote_baseline(
                store,
                baseline,
                SupersededRemoteBaselineInput {
                    inherited_prior_entry: None,
                    local_entity_id: tracked_local_entity_id,
                    now_utc,
                    path: &report.relative_path,
                    remote_bytes,
                    remote_etag: etag,
                    remote_revision: report.remote_revision.as_deref(),
                    resolved_remote_path: Some(remote_target_path),
                },
            )?;
            return Ok(seeded);
        }

        let removed_old_entry = if report.kind == ConflictKind::PathConflict {
            remove_matching_baseline_entry(baseline, &report.relative_path, target_entity_id, false)
        } else {
            None
        };
        let removed_old = removed_old_entry.is_some();
        // Never overwrite `outcome.effective_path`'s baseline entry with the distinct remote path's
        // ETag. Seed `remote_target_path` when `KeepBoth` wrote the fresh-ID conflict copy there,
        // or when divergent `PathConflict` resolved via `KeepLocal`, `ApplyManualMerge`, or a
        // fallback `KeepBoth` sibling copy so the next sync executes a single-sided local move
        // instead of duplicating the entity on remote.
        let seeded_remote = match parsed_remote_etag {
            Some(etag)
                if strategy == SyncConflictResolutionStrategy::KeepBoth
                    && outcome.conflict_copy_path.as_deref() == Some(remote_target_path) =>
            {
                seed_superseded_remote_baseline(
                    store,
                    baseline,
                    SupersededRemoteBaselineInput {
                        inherited_prior_entry: removed_old_entry.as_ref(),
                        local_entity_id: None,
                        now_utc,
                        path: remote_target_path,
                        remote_bytes,
                        remote_etag: etag,
                        remote_revision: report.remote_revision.as_deref(),
                        resolved_remote_path: None,
                    },
                )?
            }
            Some(etag)
                if report.kind == ConflictKind::PathConflict
                    && matches!(
                        strategy,
                        SyncConflictResolutionStrategy::KeepLocal
                            | SyncConflictResolutionStrategy::ApplyManualMerge
                            | SyncConflictResolutionStrategy::KeepBoth
                    ) =>
            {
                let tracked_local_entity_id =
                    outcome.revision.as_ref().and(outcome.entity_id.as_deref());
                seed_superseded_remote_baseline(
                    store,
                    baseline,
                    SupersededRemoteBaselineInput {
                        inherited_prior_entry: removed_old_entry.as_ref(),
                        local_entity_id: tracked_local_entity_id,
                        now_utc,
                        path: remote_target_path,
                        remote_bytes,
                        remote_etag: etag,
                        remote_revision: report.remote_revision.as_deref(),
                        resolved_remote_path: None,
                    },
                )?
            }
            _ => false,
        };
        return Ok(removed_old || seeded_remote);
    }

    let Some(etag) = parsed_remote_etag else {
        return Ok(false);
    };

    if remote_target_path == outcome.effective_path {
        let updated_tracked_move_source = reconcile_same_path_conflict_move_source(
            baseline,
            report,
            &outcome.effective_path,
            outcome.entity_id.as_deref(),
            &local_entity_id_at_path,
        );

        if outcome.revision.is_none() {
            let updated_target = if baseline.entries.contains_key(&outcome.effective_path)
                && report.kind != ConflictKind::SyncGenerationRollback
            {
                advance_baseline_entry_etag(baseline, &outcome.effective_path, etag)
            } else {
                seed_superseded_remote_baseline(
                    store,
                    baseline,
                    SupersededRemoteBaselineInput {
                        inherited_prior_entry: None,
                        local_entity_id: None,
                        now_utc,
                        path: &outcome.effective_path,
                        remote_bytes,
                        remote_etag: etag,
                        remote_revision: report.remote_revision.as_deref(),
                        resolved_remote_path: None,
                    },
                )?
            };
            return Ok(updated_tracked_move_source || updated_target);
        }

        let seeded = seed_superseded_remote_baseline(
            store,
            baseline,
            SupersededRemoteBaselineInput {
                inherited_prior_entry: None,
                local_entity_id: outcome.entity_id.as_deref(),
                now_utc,
                path: &outcome.effective_path,
                remote_bytes,
                remote_etag: etag,
                remote_revision: report.remote_revision.as_deref(),
                resolved_remote_path: None,
            },
        )?;
        return Ok(updated_tracked_move_source || seeded);
    }

    let target_entity_id = outcome.entity_id.as_deref().or(report.entity_id.as_deref());

    if report.kind == ConflictKind::SyncGenerationRollback
        || (report.kind == ConflictKind::EntityMismatch
            && !baseline.entries.contains_key(remote_target_path))
    {
        let tracked_local_entity_id = outcome.revision.as_ref().and(outcome.entity_id.as_deref());
        let remote_path_owned_by_other =
            baseline
                .entries
                .get(remote_target_path)
                .is_some_and(|entry| match target_entity_id {
                    Some(entity_id) => entry.entity_id.as_deref() != Some(entity_id),
                    None => {
                        entry.entity_id.is_some()
                            || entry
                                .resolved_remote_path
                                .as_deref()
                                .is_some_and(|path| path != remote_target_path)
                    }
                });
        if remote_path_owned_by_other {
            let seed_path = find_baseline_key_for_entity(
                baseline,
                &[
                    outcome.effective_path.as_str(),
                    report.relative_path.as_str(),
                ],
                target_entity_id,
                remote_target_path,
            )
            .unwrap_or_else(|| outcome.effective_path.clone());
            let seeded = seed_superseded_remote_baseline(
                store,
                baseline,
                SupersededRemoteBaselineInput {
                    inherited_prior_entry: None,
                    local_entity_id: tracked_local_entity_id,
                    now_utc,
                    path: &seed_path,
                    remote_bytes,
                    remote_etag: etag,
                    remote_revision: report.remote_revision.as_deref(),
                    resolved_remote_path: Some(remote_target_path),
                },
            )?;
            return Ok(seeded);
        }

        let mut removed_local_entry = if baseline
            .entries
            .get(&outcome.effective_path)
            .is_some_and(|entry| entry.entity_id.as_deref() == target_entity_id)
        {
            baseline.entries.remove(&outcome.effective_path)
        } else {
            None
        };
        if report.relative_path != outcome.effective_path
            && baseline
                .entries
                .get(&report.relative_path)
                .is_some_and(|entry| entry.entity_id.as_deref() == target_entity_id)
        {
            let removed_anchor = baseline.entries.remove(&report.relative_path);
            if removed_local_entry.is_none() {
                removed_local_entry = removed_anchor;
            }
        }
        if let Some(entity_id) = target_entity_id {
            if let Some(anchored_key) = baseline
                .entries
                .iter()
                .find(|(path, entry)| {
                    path.as_str() != remote_target_path
                        && entry.entity_id.as_deref() == Some(entity_id)
                })
                .map(|(path, _)| path.clone())
            {
                let removed_anchor = baseline.entries.remove(&anchored_key);
                if removed_local_entry.is_none() {
                    removed_local_entry = removed_anchor;
                }
            }
        }
        let seeded = seed_superseded_remote_baseline(
            store,
            baseline,
            SupersededRemoteBaselineInput {
                inherited_prior_entry: removed_local_entry.as_ref(),
                local_entity_id: tracked_local_entity_id,
                now_utc,
                path: remote_target_path,
                remote_bytes,
                remote_etag: etag,
                remote_revision: report.remote_revision.as_deref(),
                resolved_remote_path: None,
            },
        )?;
        return Ok(removed_local_entry.is_some() || seeded);
    }

    // Single-entity move-plus-merge conflict (`handle_remote_move`, `handle_local_move`, or
    // anchored `FileEditDeleteConflict`): advance the tracked baseline entry owned by
    // `target_entity_id` (including anchored entries) without clobbering sibling ETag history.
    let target_key = find_baseline_key_for_entity(
        baseline,
        &[
            outcome.effective_path.as_str(),
            remote_target_path,
            report.relative_path.as_str(),
        ],
        target_entity_id,
        remote_target_path,
    );
    Ok(target_key.is_some_and(|key| advance_baseline_entry_etag(baseline, &key, etag)))
}

/// Reconciles distinct source baseline entries after `KeepRemote` so entity-ID uniqueness is
/// preserved without triggering unintended deletions of a replaced move source or false rollbacks.
fn reconcile_keep_remote_baseline_move_sources(
    baseline: &mut PersistentBaselineState,
    report: &SyncConflictReport,
    outcome: &ResolvedMutationOutcome,
    displaced_local_entity_id: Option<&str>,
    local_entity_id_at_path: &impl Fn(&str) -> Option<String>,
) -> bool {
    if report.kind == ConflictKind::DuplicateEntityId {
        let Some(local_path) = report
            .local_path
            .as_deref()
            .filter(|path| *path != outcome.effective_path.as_str())
        else {
            return false;
        };
        let Some(tracked_entity_id) = outcome.entity_id.as_deref().or(report.entity_id.as_deref())
        else {
            return false;
        };
        let Some(entry) = baseline.entries.get_mut(local_path) else {
            return false;
        };
        if entry.entity_id.as_deref() != Some(tracked_entity_id) {
            return false;
        }
        entry.entity_id = None;
        return true;
    }

    if report.relative_path != outcome.effective_path {
        return false;
    }

    if report.kind == ConflictKind::PathConflict {
        let Some(tracked_entity_id) = displaced_local_entity_id.or(report.entity_id.as_deref())
        else {
            return false;
        };
        if outcome.entity_id.as_deref() == Some(tracked_entity_id) {
            return false;
        }
        let stale_source_path = baseline
            .entries
            .iter()
            .find(|(path, entry)| {
                path.as_str() != outcome.effective_path
                    && entry.entity_id.as_deref() == Some(tracked_entity_id)
            })
            .map(|(path, _)| path.clone());
        return stale_source_path
            .is_some_and(|old_path| baseline.entries.remove(&old_path).is_some());
    }

    if outcome.relocated_from_path.is_some() {
        return false;
    }

    if report.kind == ConflictKind::SyncGenerationRollback {
        return reconcile_same_path_conflict_move_source(
            baseline,
            report,
            &outcome.effective_path,
            outcome.entity_id.as_deref(),
            local_entity_id_at_path,
        );
    }

    false
}

/// Enforces the single-owner baseline invariant for `tracked_entity_id` before writing a baseline
/// entry at `owner_path`: removes duplicate entries referencing `owner_path` or the same live
/// local entity, and demotes distinct orphaned remote copies to unowned pending-delete entries
/// (`entity_id = None`) while returning one prior entry for `ETag` history inheritance.
fn reconcile_duplicate_entity_baselines(
    baseline: &mut PersistentBaselineState,
    tracked_entity_id: &str,
    owner_path: &str,
    local_entity_id_at_path: &impl Fn(&str) -> Option<String>,
) -> (bool, Option<PersistentBaselineEntry>) {
    let duplicate_keys: Vec<String> = baseline
        .entries
        .iter()
        .filter(|(path, entry)| {
            path.as_str() != owner_path && entry.entity_id.as_deref() == Some(tracked_entity_id)
        })
        .map(|(path, _)| path.clone())
        .collect();
    if duplicate_keys.is_empty() {
        return (false, None);
    }
    let mut changed = false;
    let mut inherited_prior: Option<PersistentBaselineEntry> = None;
    for old_path in duplicate_keys {
        if let Some(remote_path) = baseline
            .entries
            .get(&old_path)
            .and_then(|entry| entry.resolved_remote_path.clone())
        {
            if remote_path == owner_path {
                if let Some(removed) = baseline.entries.remove(&old_path) {
                    if inherited_prior.is_none() {
                        inherited_prior = Some(removed);
                    }
                    changed = true;
                }
                continue;
            }
            if !baseline.entries.contains_key(&remote_path) {
                if let Some(mut moved_entry) = baseline.entries.remove(&old_path) {
                    if inherited_prior.is_none() {
                        inherited_prior = Some(moved_entry.clone());
                    }
                    if local_entity_id_at_path(&remote_path).as_deref() != Some(tracked_entity_id) {
                        moved_entry.relative_path.clone_from(&remote_path);
                        moved_entry.resolved_remote_path = None;
                        moved_entry.entity_id = None;
                        baseline.entries.insert(remote_path, moved_entry);
                    }
                    changed = true;
                }
                continue;
            }
            if let Some(entry) = baseline.entries.get_mut(&old_path) {
                if inherited_prior.is_none() {
                    inherited_prior = Some(entry.clone());
                }
                entry.entity_id = None;
                changed = true;
            }
            continue;
        }
        if local_entity_id_at_path(&old_path).as_deref() == Some(tracked_entity_id) {
            if let Some(removed) = baseline.entries.remove(&old_path) {
                if inherited_prior.is_none() {
                    inherited_prior = Some(removed);
                }
                changed = true;
            }
        } else if let Some(entry) = baseline.entries.get_mut(&old_path) {
            if inherited_prior.is_none() {
                inherited_prior = Some(entry.clone());
            }
            entry.entity_id = None;
            changed = true;
        }
    }
    (changed, inherited_prior)
}

/// Updates or removes a distinct baseline source entry tracked under `report.entity_id` (or
/// `outcome_entity_id`) after resolving a same-path conflict at a local move destination.
fn reconcile_same_path_conflict_move_source(
    baseline: &mut PersistentBaselineState,
    report: &SyncConflictReport,
    effective_path: &str,
    outcome_entity_id: Option<&str>,
    local_entity_id_at_path: &impl Fn(&str) -> Option<String>,
) -> bool {
    if !matches!(
        report.kind,
        ConflictKind::PathConflict
            | ConflictKind::SyncGenerationRollback
            | ConflictKind::CorruptRemoteFile
            | ConflictKind::DeletionConflict
            | ConflictKind::BlockContentConflict
            | ConflictKind::ExpiredTombstone
    ) {
        return false;
    }
    let Some(tracked_entity_id) = report.entity_id.as_deref().or(outcome_entity_id) else {
        return false;
    };
    reconcile_duplicate_entity_baselines(
        baseline,
        tracked_entity_id,
        effective_path,
        local_entity_id_at_path,
    )
    .0
}

/// Locates the baseline map key owned by `target_entity_id` across preferred `candidates` and any
/// anchored `resolved_remote_path` entry matching `remote_target_path`.
fn find_baseline_key_for_entity(
    baseline: &PersistentBaselineState,
    candidates: &[&str],
    target_entity_id: Option<&str>,
    remote_target_path: &str,
) -> Option<String> {
    if let Some(entity_id) = target_entity_id {
        if let Some(found) = candidates.iter().find(|candidate| {
            baseline
                .entries
                .get(**candidate)
                .is_some_and(|entry| entry.entity_id.as_deref() == Some(entity_id))
        }) {
            return Some((*found).to_owned());
        }
        if let Some((path, _)) = baseline.entries.iter().find(|(_, entry)| {
            entry.entity_id.as_deref() == Some(entity_id)
                && entry.resolved_remote_path.as_deref() == Some(remote_target_path)
        }) {
            return Some(path.clone());
        }
        return baseline
            .entries
            .iter()
            .find(|(_, entry)| entry.entity_id.as_deref() == Some(entity_id))
            .map(|(path, _)| path.clone());
    }
    if let Some(found) = candidates.iter().find(|candidate| {
        baseline
            .entries
            .get(**candidate)
            .is_some_and(|entry| entry.resolved_remote_path.as_deref() == Some(remote_target_path))
    }) {
        return Some((*found).to_owned());
    }
    candidates
        .iter()
        .find(|candidate| baseline.entries.contains_key(**candidate))
        .map(|candidate| (*candidate).to_owned())
}

/// Advances an existing baseline entry's `remote_etag` while recording its prior `ETag` history.
fn advance_baseline_entry_etag(
    baseline: &mut PersistentBaselineState,
    key: &str,
    etag: RemoteEtag,
) -> bool {
    let Some(entry) = baseline.entries.get_mut(key) else {
        return false;
    };
    if entry.remote_etag == etag {
        return false;
    }
    let previous = entry.clone();
    entry.remote_etag = etag;
    entry.inherit_prior_etags(&previous);
    true
}

/// Removes `baseline.entries[path]` only when it belongs to `expected_entity_id` (or when
/// `allow_unowned_placeholder` permits clearing an unowned `entity_id: None` superseded-remote
/// placeholder, or when `expected_entity_id` is `None`), preventing cross-entity clobbering.
fn remove_matching_baseline_entry(
    baseline: &mut PersistentBaselineState,
    path: &str,
    expected_entity_id: Option<&str>,
    allow_unowned_placeholder: bool,
) -> Option<PersistentBaselineEntry> {
    let owned_by_expected =
        baseline
            .entries
            .get(path)
            .is_some_and(|entry| match expected_entity_id {
                Some(entity_id) => {
                    entry.entity_id.as_deref() == Some(entity_id)
                        || (allow_unowned_placeholder
                            && entry.entity_id.is_none()
                            && entry.resolved_remote_path.is_none())
                }
                None => true,
            });
    if owned_by_expected {
        baseline.entries.remove(path)
    } else {
        None
    }
}

/// Inserts or updates a baseline entry recording the superseded remote object's `ETag` and
/// content digest so the next `sync_once` sees `local_changed = true && remote_changed = false`
/// whenever local content differs from remote and publishes cleanly via `PUT If-Match`.
fn seed_superseded_remote_baseline(
    store: &SyncLocalStore,
    baseline: &mut PersistentBaselineState,
    input: SupersededRemoteBaselineInput<'_>,
) -> Result<bool, CoreError> {
    let previous = baseline.entries.get(input.path).cloned();
    let (digest, byte_size, remote_meta) = if let Some(bytes) = input.remote_bytes {
        let written_digest = store
            .write_baseline_blob(bytes)
            .map_err(SyncError::into_core_error)?;
        let size = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
        (
            written_digest,
            size,
            extract_nom_baseline_meta(input.path, bytes),
        )
    } else if let Some(parsed_revision) = input
        .remote_revision
        .and_then(|raw| Revision::parse(raw).ok())
    {
        let size = previous.as_ref().map_or(0, |entry| entry.byte_size);
        (parsed_revision, size, (None, None, None))
    } else {
        if let Some(entry) = baseline.entries.get_mut(input.path) {
            let next_resolved = input.resolved_remote_path.map(ToOwned::to_owned);
            let changed = entry.remote_etag != input.remote_etag
                || entry.resolved_remote_path != next_resolved;
            if changed {
                let prior = entry.clone();
                entry.remote_etag = input.remote_etag;
                entry.resolved_remote_path = next_resolved;
                entry.inherit_prior_etags(&prior);
                return Ok(true);
            }
        }
        return Ok(false);
    };

    // Only preserve `.nom` entity identity metadata when remote and local share the same entity ID
    // so `reconcile_entity_moves` never misinterprets an EntityMismatch or KeepBoth copy as a move.
    let (entity_id, entity_modified, max_block_modified) =
        match (input.local_entity_id, remote_meta.0.as_deref()) {
            (Some(local_id), Some(remote_id)) if local_id == remote_id => remote_meta,
            _ => (None, None, None),
        };

    let mut entry = PersistentBaselineEntry {
        byte_size,
        entity_id,
        entity_modified,
        max_block_modified,
        previous_remote_etags: Vec::new(),
        relative_path: input.path.to_owned(),
        remote_etag: input.remote_etag,
        resolved_remote_path: input.resolved_remote_path.map(ToOwned::to_owned),
        source_digest: digest,
        sync_generation: baseline.last_sync_generation,
        synced_at: input.now_utc,
    };
    let matching_previous = previous.as_ref().filter(|prev| {
        match (entry.entity_id.as_deref(), prev.entity_id.as_deref()) {
            (Some(next_id), Some(prev_id)) => next_id == prev_id,
            (None, Some(_)) => false,
            _ => true,
        }
    });
    if let Some(prior) = matching_previous.or(input.inherited_prior_entry) {
        entry.inherit_prior_etags(prior);
    }
    baseline.entries.insert(input.path.to_owned(), entry);
    Ok(true)
}

/// Returns the vault-relative local path governed by `report` (`local_path` when specified).
fn effective_local_path(report: &SyncConflictReport) -> &str {
    report
        .local_path
        .as_deref()
        .unwrap_or(&report.relative_path)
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

/// Computes the highest live UTC revision timestamp present in a parsed `.nom` [`FileNode`]
/// (entity and surviving Top-Level Blocks only; prunable `deleted` tombstones are excluded per
/// `NOM-SYNC-008` #3).
fn compute_max_nom_ts(file: &FileNode) -> NomUtcTimestamp {
    let mut highest = file.entity.modified;
    for block in &file.entity.blocks {
        if let Some(modified) = block.modified {
            if modified > highest {
                highest = modified;
            }
        }
    }
    highest
}

#[cfg(test)]
mod tests {
    #[cfg(unix)]
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    #[cfg(unix)]
    use std::process;
    #[cfg(unix)]
    use std::sync::atomic::{AtomicU64, Ordering};

    #[cfg(unix)]
    use crate::nom::CreateEntityRequest;
    #[cfg(unix)]
    use crate::runtime::RuntimeMode;

    #[cfg(unix)]
    use super::*;

    #[cfg(unix)]
    static SYNC_API_TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    #[cfg(unix)]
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
            .configure_config_path(&app_dir.join("config.nom"))
            .expect("configure config path");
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
