// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Thin [`CoreApi`] facade for durable synchronization store inspection, conflict detail
//! retrieval, OCC-protected conflict resolution through [`crate::mutation::MutationCoordinator`],
//! plugin sync hook invocation, and `MutationOrigin::Sync` coordinator write helpers.
//!
//! Strictly imports only leaf `crate::sync::{conflict, error, remote, resolution, store}` modules
//! (never `sync::engine` or `sync::mod`) to preserve `stratomicon-core`'s acyclic module DAG.

mod baseline_reconcile;
mod strategy_exec;

use std::collections::BTreeMap;
use std::fmt::{Debug, Formatter, Result as FmtResult};
use std::sync::Arc;

use stratomicon_library::PathExclusionSet;
use stratomicon_plugin::{
    has_nom_extension, PluginSyncReconcileRequest, ResolvedSyncRules, SyncDecision, SyncRuleSpec,
    SyncStrategy,
};

use crate::api::webdav_sync::SyncStatusEnrichmentInputs;
use crate::api::CoreApi;
use crate::error::CoreError;
use crate::events::{CoreEvent, MutationSource};
use crate::logging::{LogLevel, LogSource, LogSubsystem};
use crate::mutation::{MutationOrigin, SyncWriteOutcome};
use crate::nom::EntityDetail;
use crate::revision::Revision;
use crate::services::EventLogSink;
use crate::sync::conflict::{ConflictKind, SyncConflictReport, SyncStatusSnapshot};
use crate::sync::error::SyncError;
use crate::sync::resolution::{
    allowed_strategies_for_conflict, build_side_snapshot, compute_nom_block_diffs,
    is_anchored_local_delete_conflict, is_valid_conflict_id, revision_matches_bytes,
    ResolveSyncConflictRequest, SyncConflictDetail, SyncConflictResolutionResult,
    SyncConflictResolutionStrategy,
};
use crate::sync::store::{extract_nom_baseline_metadata, SyncLocalStore};

use self::strategy_exec::{read_optional_vault_bytes, ConflictExecutionContext};

/// Prepared off-lock sync status handle executing baseline/conflict manifest reads and OS keyring
/// availability probing outside `Mutex<CoreApi>`.
pub struct PreparedSyncStatusRead {
    enrichment: SyncStatusEnrichmentInputs,
    exclusions: Arc<PathExclusionSet>,
    sync_store: SyncLocalStore,
}

impl PreparedSyncStatusRead {
    /// Reads `baseline.json`/`conflicts.json` and probes `WebDAV` credentials completely off-lock.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when loading persisted sync manifests fails.
    pub fn execute_off_lock(self) -> Result<SyncStatusSnapshot, SyncError> {
        let mut status = self.sync_store.status_snapshot(&self.exclusions)?;
        let configured = !self.enrichment.config.endpoint_url.trim().is_empty();
        let has_credentials = self
            .enrichment
            .sync_credentials
            .has_credentials_with_probe(&self.enrichment.vault_key, configured)
            .unwrap_or(false);
        status.configured = configured;
        status.credential_storage = self
            .enrichment
            .sync_credentials
            .storage_status(&self.enrichment.vault_key);
        status.enabled = self.enrichment.config.enabled;
        status.has_credentials = has_credentials;
        status.last_error = self.enrichment.last_error;
        status.sync_in_progress = self.enrichment.sync_in_progress;
        status.sync_interval_seconds = self.enrichment.config.sync_interval_seconds;
        status.sync_mode = self.enrichment.config.sync_mode;
        Ok(status)
    }
}

impl Debug for PreparedSyncStatusRead {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> FmtResult {
        formatter
            .debug_struct("PreparedSyncStatusRead")
            .field("sync_in_progress", &self.enrichment.sync_in_progress)
            .field("vault_key", &self.enrichment.vault_key)
            .finish_non_exhaustive()
    }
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
        let mut conflicts = self.sync_store()?.load_conflict_map()?;
        let Some(target) = conflicts.get(conflict_id) else {
            return Ok(false);
        };
        if target.matches_exclusions(&exclusions) {
            return Ok(false);
        }
        let _ = conflicts.remove(conflict_id);
        let gc_warning = self
            .sync_store()?
            .save_conflict_map_reporting_gc_warning(&conflicts)?;
        if let Some(warning) = gc_warning {
            self.record_sync_log_lazy(
                LogLevel::Warn,
                "sync.store.blob_gc_skipped",
                Some(&warning),
                |_| {},
            );
        }
        let remaining_ids: Vec<String> = conflicts
            .values()
            .filter(|report| !report.matches_exclusions(&exclusions))
            .map(|report| report.conflict_id.clone())
            .collect();
        let remaining_count = remaining_ids.len();
        self.emit_sync_conflicts_changed(remaining_ids);
        self.record_sync_log_lazy(LogLevel::Info, "sync.conflict.cleared", None, |fields| {
            fields.insert("conflict_id".to_owned(), conflict_id.to_owned());
            fields.insert("remaining_count".to_owned(), remaining_count.to_string());
        });
        Ok(true)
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
        self.prepare_get_sync_status()?.execute_off_lock()
    }

    /// Captures lightweight store/config/credential handles under a brief read lock so transport
    /// bridges can read sync manifests and probe OS keyring status completely off `Mutex<CoreApi>`.
    ///
    /// # Errors
    ///
    /// Returns [`SyncError`] when no vault is open.
    pub fn prepare_get_sync_status(&self) -> Result<PreparedSyncStatusRead, SyncError> {
        let exclusions = self
            .vault_session
            .open_vault_ref()?
            .files()
            .exclusions_arc();
        let sync_store = self.sync_store()?.clone();
        let enrichment = self
            .capture_sync_status_enrichment_inputs()
            .map_err(SyncError::Core)?;
        Ok(PreparedSyncStatusRead {
            enrichment,
            exclusions,
            sync_store,
        })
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

    /// Borrows the open vault's encapsulated [`SyncLocalStore`].
    pub(crate) fn sync_store(&self) -> Result<&SyncLocalStore, CoreError> {
        Ok(self.vault_session.open_vault_ref()?.sync_store())
    }

    /// Executes conflict resolution validation, OCC checks, strategy mutation, baseline updates,
    /// and unified single-pass store persistence + blob garbage collection.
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
        let mut conflicts = self
            .sync_store()?
            .load_conflict_map()
            .map_err(SyncError::into_core_error)?;
        let report = conflicts
            .get(&request.conflict_id)
            .filter(|candidate| !candidate.matches_exclusions(&exclusions))
            .cloned()
            .ok_or(CoreError::SyncConflictNotFound)?;

        let local_path = effective_local_path(&report).to_owned();
        let live_local_bytes = if is_anchored_local_delete_conflict(&report, &local_path) {
            None
        } else {
            read_optional_vault_bytes(self, &local_path)?
        };
        let displaced_local_entity_id = live_local_bytes
            .as_deref()
            .and_then(|bytes| extract_nom_baseline_metadata(&local_path, bytes).0);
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

        let retention_days = self.effective_tombstone_retention_days();
        let tab_width = self.settings.editor_format_options().tab_width;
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

        let (baseline, baseline_dirty) = self.update_baseline_after_resolution(
            &report,
            request.strategy,
            &outcome,
            displaced_local_entity_id.as_deref(),
            remote_bytes.as_deref(),
            now_utc,
        )?;
        let _ = conflicts.remove(&request.conflict_id);
        self.sync_store()?
            .commit_conflict_resolution_store(&conflicts, &baseline, baseline_dirty)
            .map_err(SyncError::into_core_error)?;

        let remaining_ids: Vec<String> = conflicts
            .values()
            .filter(|candidate| !candidate.matches_exclusions(&exclusions))
            .map(|candidate| candidate.conflict_id.clone())
            .collect();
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
